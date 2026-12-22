// Exercise the real DOM workers and SQLite writes. Only the initial HTTP
// response is synthetic. All resources are inline and the private fixture
// address prevents any optional favicon request from leaving the machine.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/index.js';
import { createStore } from '../server/store.js';
import { createCaptureProcessor } from '../server/capture-pool.js';

const directory = mkdtempSync(join(tmpdir(),'voicesite-capture-check-'));
const text = 'A walk through a forest starts with the scent of pine. Look closely and you can see the patterns of sunlight on the path. ';
const source = '<!doctype html><title>Field notes</title><style>article{font:20px serif}</style><article><h1>Field notes</h1>' +
  Array.from({length:150},(_,i) => '<p>Stop '+(i+1)+'. '+text.repeat(4)+'</p>').join('') + '</article>';
const visited = [];
const processor = createCaptureProcessor({fetcher:async url => {
  visited.push(url);
  return {url,type:'text/html',body:Buffer.from(source)};
}});
const store = createStore(join(directory,'archive.sqlite3'));
const app = createApp({store,speechDirectory:join(directory,'speech'),adminPassword:'',capturePage:processor.capture});
const server = app.listen(0,'127.0.0.1');
let timer;
try {
  await once(server,'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const ids = new Map();
  let failures = 0;
  const health = [], probes = new Set();
  async function checkHealth() {
    const start = performance.now();
    const res = await fetch(origin+'/healthz');
    if (!res.ok || !(await res.json()).ok) failures++;
    health.push(performance.now()-start);
  }
  async function save(n) {
    const url = 'https://127.0.0.1/field-notes/' + n;
    const res = await fetch(origin+'/api/capture',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({url,mode:n%2 ? 'html' : 'auto',fresh:true}),
    });
    const doc = await res.json();
    assert.equal(res.status,200,doc.error);
    assert.ok(doc.wordCount > 10_000);
    if (ids.has(url)) assert.equal(doc.id,ids.get(url));
    ids.set(url,doc.id);
  }
  const start = performance.now();
  timer = setInterval(() => {
    const probe = checkHealth().catch(() => failures++).finally(() => probes.delete(probe));
    probes.add(probe);
  },25);
  const pages = 8, copies = 4;
  await Promise.all(Array.from({length:pages*copies},(_,i) => save(i%pages)));
  clearInterval(timer);
  await Promise.all(probes);
  assert.equal(ids.size,pages);
  assert.equal(visited.length,pages);
  assert.equal(store.list().length,pages);
  assert.equal(failures,0);
  assert.ok(health.length);
  health.sort((a,b) => a-b);
  console.log(JSON.stringify({
    requests:pages*copies, distinctPages:pages, extractions:visited.length,
    totalMs:Math.round(performance.now()-start),healthChecks:health.length,healthFailures:failures,
    healthP95ms:Number(health[Math.ceil(health.length*.95)-1].toFixed(1)),
  },null,2));
} finally {
  clearInterval(timer);
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await app.locals.shutdown();
  await processor.close();
  rmSync(directory,{recursive:true,force:true});
}
