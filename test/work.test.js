import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBudget, createCaptureQueue } from '../server/work.js';
import { createStore } from '../server/store.js';
import { createApp } from '../server/index.js';
import { createCaptureProcessor } from '../server/capture-pool.js';

function temporary(t) {
  const directory = mkdtempSync(join(tmpdir(),'voicesite-work-'));
  t.after(() => rmSync(directory,{recursive:true,force:true}));
  return directory;
}

function article(url,title = 'A walk') {
  return {url,title,wordCount:8,capturedAt:new Date().toISOString(),originalHtml:'<p>' + title + '</p>',readerHtml:'<p>A walk.</p>',blocks:[],text:'A walk.',favicons:[]};
}

test('the capture queue shares one result, admits new work in order, and enforces capacity',async () => {
  const queue = createCaptureQueue({capacity:2,concurrency:1});
  const started = [], gate = Promise.withResolvers(), first = new AbortController();
  const a = queue.submit('a', signal => {
    started.push('a');
    signal.addEventListener('abort',() => assert.fail('The other listener is still waiting'));
    return gate.promise;
  }, first.signal);
  const b = queue.submit('b',() => started.push('b'));
  const c = queue.submit('c',() => started.push('c'));
  const shared = queue.submit('a',() => assert.fail('Duplicate work'));
  first.abort();
  await assert.rejects(a,{name:'AbortError'});
  await assert.rejects(queue.submit('d',() => {}),{status:429});
  assert.equal(queue.active,1);
  assert.equal(queue.queued,2);
  gate.resolve(77);
  assert.equal(await shared,77);
  await Promise.all([b,c]);
  assert.deepEqual(started,['a','b','c']);
  queue.close();
  await assert.rejects(queue.submit('d',() => {}),{status:429});
});

test('the last listener cancels running and queued work, and waiting has a deadline',async () => {
  const queue = createCaptureQueue({concurrency:1,waitMs:15});
  const first = new AbortController(), second = new AbortController();
  let active;
  const a = queue.submit('a',signal => {
    active = signal;
    return new Promise((_,reject) => signal.addEventListener('abort',() => reject(signal.reason)));
  },first.signal);
  const b = queue.submit('b',() => assert.fail('Cancelled job ran'),second.signal);
  second.abort();
  await assert.rejects(b,{name:'AbortError'});
  await assert.rejects(queue.submit('c',() => assert.fail('Expired job ran')),{status:429});
  assert.equal(queue.queued,0);
  first.abort();
  await assert.rejects(a,{name:'AbortError'});
  assert.equal(active.aborted,true);
  assert.equal(await queue.submit('a',() => 'new'),'new');
  queue.close();
});

test('a limited client gets an accurate retry time without affecting another address',() => {
  let time = 0;
  const budget = createBudget({burst:2,perMinute:6,now:() => time});
  const res = {
    set(name,value) { assert.equal(name,'Retry-After'); this.retry = value; return this; },
    status(value) { assert.equal(value,429); return this; }, json() {return this.retry;},
  };
  const request = ip => budget({ip},res,() => 'ok');
  assert.deepEqual([request('a'),request('a'),request('a'),request('b')],['ok','ok','10','ok']);
  time += 5500;
  assert.equal(request('a'),'5');
  time += 4500;
  assert.equal(request('a'),'ok');
});

test('capture limits protect uncached work while cached pages, health, and assets remain available',async t => {
  const directory = temporary(t);
  const store = createStore(':memory:');
  let calls = 0;
  const app = createApp({store,speechDirectory:directory,adminPassword:'test',
    captureLimits:{budget:{burst:1,perMinute:1}},trustedProxies:false,
    capturePage:async (url,_,options) => {
      assert.equal(options.interactive,false); calls++;
      return article(url);
    },
  });
  const server = app.listen(0,'127.0.0.1');
  await new Promise(resolve => server.once('listening',resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await app.locals.shutdown();
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = (body,headers) => fetch(origin + '/api/capture',{
    method:'POST',headers:{'Content-Type':'application/json',...headers},body:typeof body === 'string' ? body : JSON.stringify(body),
  });
  const url = 'https://example.org/story';
  const manual = await post({url,mode:'browser'});
  assert.equal(manual.status,401);
  assert.equal((await manual.json()).requiresAdmin,true);
  assert.equal(calls,0);
  assert.equal((await post({url,mode:'mystery'})).status,400);
  assert.equal((await post({url,fresh:'false'})).status,400);
  const malformed = await post('{"url":"private-fragment"');
  assert.equal(malformed.status,400);
  assert.doesNotMatch(await malformed.text(),/private-fragment/);
  assert.equal((await post({url,data:'a'.repeat(20_000)})).status,413);
  const saved = await (await post({url})).json();
  assert.equal((await (await post({url})).json()).id,saved.id);
  const limited = await post({url,fresh:true},{'x-forwarded-for':'192.0.2.10'});
  assert.equal(limited.status,429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal(calls,1);
  assert.deepEqual(await (await fetch(origin+'/healthz')).json(),{ok:true});
  const page = await fetch(origin+'/');
  assert.equal(page.headers.get('cache-control'),'no-store');
  const prefix = (await page.text()).match(/\/assets\/[a-f0-9]{16}/)[0];
  const audio = await fetch(origin+prefix+'/media/coast.mp3',{headers:{Range:'bytes=12-31','Accept-Encoding':'gzip'}});
  assert.equal(audio.status,206);
  assert.equal((await audio.arrayBuffer()).byteLength,20);
  assert.match(audio.headers.get('cache-control'),/immutable/);
  assert.equal(audio.headers.get('content-encoding'),null);
  const reader = await (await fetch(origin+'/api/snapshots/'+saved.id+'?view=reader')).json();
  assert.equal(reader.readerHtml,article(url).readerHtml);
  for (const key of ['text','blocks','favicons','originalHtml']) assert.ok(!(key in reader));
});

test('capture reports actionable network, timeout and storage errors without internal details',async t => {
  const failures = [
    [new DOMException('internal detail','TimeoutError'),/too long/],
    [new DOMException('internal detail','AbortError'),/interrupted/],
    [Object.assign(new Error('internal detail'),{code:'ENOTFOUND'}),/address/],
    [new TypeError('internal detail',{cause:{code:'ECONNRESET'}}),/reach/],
    [Object.assign(new Error('internal detail'),{code:'ERR_SQLITE_ERROR'}),/saved/],
  ];
  let error;
  const app = createApp({store:createStore(':memory:'),speechDirectory:temporary(t),capturePage:async () => { throw error; }});
  const server = app.listen(0,'127.0.0.1');
  await new Promise(resolve => server.once('listening',resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await app.locals.shutdown();
  });
  for (const [failure,expected] of failures) {
    error = failure;
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/capture',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url:'https://example.org/'}),
    });
    assert.equal(response.status,422);
    const {error:message} = await response.json();
    assert.match(message,expected);
    assert.doesNotMatch(message,/internal detail/);
  }
});

test('legacy history is indexed lazily and cached reads notice changes by a second connection',t => {
  const dir = temporary(t);
  const path = join(dir,'archive.db');
  const url = 'https://example.org/story', old = article(url);
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE snapshots(id TEXT PRIMARY KEY,url TEXT NOT NULL,captured_at TEXT NOT NULL,document TEXT NOT NULL)');
  db.prepare('INSERT INTO snapshots VALUES(?,?,?,?)').run('old',url,old.capturedAt,JSON.stringify(old));
  const store = createStore(path);
  try {
    const count = () => db.prepare('SELECT COUNT(*) AS n FROM snapshot_summaries').get().n;
    assert.equal(count(),0);
    assert.equal(store.latest(url).id,'old');
    assert.equal(count(),1);
    assert.ok(!('readerHtml' in store.list(url)[0]));
    const copy = store.get('old');
    copy.title = 'Modified';
    assert.equal(store.read('old').title,'A walk');
    db.prepare('UPDATE snapshots SET document=? WHERE id=?').run(JSON.stringify({...old,title:'A changed title'}),'old');
    assert.equal(count(),0);
    assert.equal(store.read('old').title,'A changed title');
    assert.equal(store.latest(url).title,'A changed title');
    assert.equal(store.has('old'),true);
    assert.equal(store.has('absent'),false);
  } finally {store.close();db.close();}
});

test('worker processes HTML and survives a failed page without using any external site',async t => {
  const page = url => url.endsWith('/empty') ? '<p>Loading…</p>' :
    '<title>Morning walk</title><main><h1>Morning walk</h1><p>' + 'The sun has risen, the morning is quiet and the air is cool. '.repeat(20) + '</p></main>';
  // A private IP makes the real resource fetcher reject the optional favicon before connecting.
  const processor = createCaptureProcessor({fetcher:async url => ({url,type:'text/html',body:Buffer.from(page(url))})});
  t.after(() => processor.close());
  const url = 'https://127.0.0.1/story';
  await assert.rejects(processor.capture('https://127.0.0.1/empty',undefined,{mode:'html'}),/no readable content/);
  const doc = await processor.capture(url);
  assert.equal(doc.title,'Morning walk');
  assert.match(doc.readerHtml,/sun has risen/);
  assert.ok(doc.wordCount > 200);
  assert.ok(!doc.scriptsDisabled);
  const icon = 'data:image/png;base64,aWNvbg==';
  assert.deepEqual(await processor.icons({url,originalHtml:'<link rel="icon" href="' + icon + '">'}),[icon]);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(processor.capture(url,undefined,{signal:controller.signal}),{name:'AbortError'});
});
