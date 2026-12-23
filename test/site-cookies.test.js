import test from 'node:test';
import assert from 'node:assert/strict';
import { cookieJar, createSiteCookies } from '../web/site-cookies.js';

const source = 'https://edition.example.org/p/story?edition=1';

test('script cookies have synchronous reads, path boundaries, replacement and deletion', () => {
  const jar = cookieJar(source);
  jar.set('banner=seen; Domain=.EXAMPLE.org; Path=/; Secure; SameSite=Lax');
  jar.set('banner=article=2');
  jar.set('other=private; Path=/post');
  assert.equal(jar.get(),'banner=article=2; banner=seen');
  assert.equal(cookieJar('https://edition.example.org/p',jar.entries()).get(),jar.get());
  assert.equal(cookieJar('https://edition.example.org/posts',jar.entries()).get(),'banner=seen');
  jar.set('banner=updated; path=/p');
  assert.equal(jar.get(),'banner=updated; banner=seen');
  jar.set('banner=; Max-Age=0');
  assert.equal(jar.get(),'banner=seen');
  jar.set('banner=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  assert.equal(jar.get(),'');
  assert.equal(cookieJar('https://edition.example.org/post/x',jar.entries()).get(),'other=private');
});

test('expiry is capped, Max-Age overrides Expires and session cookies stay distinct', t => {
  const now = Date.UTC(2026,1,1);
  t.mock.timers.enable({apis:['Date'],now});
  const jar = cookieJar(source);
  jar.set('session=1');
  jar.set('long=2; Max-age=31536000');
  jar.set('short=3; max-age=2; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  jar.set('gone=4; max-age=-1; Expires=Fri, 01 Jan 2100 00:00:00 GMT');
  assert.equal(jar.entries().find(row => row.name === 'session').expires,null);
  assert.equal(jar.entries().find(row => row.name === 'long').expires,now + 30*86400*1000);
  assert.equal(jar.get(),'session=1; long=2; short=3');
  t.mock.timers.tick(2000);
  assert.equal(jar.get(),'session=1; long=2');
  t.mock.timers.tick(30*86400*1000);
  assert.equal(jar.get(),'session=1');
});

test('unrelated domains, unsupported privileges, unsafe names and oversized assignments are ignored', () => {
  const writes = [];
  const jar = cookieJar(source,[],line => writes.push(line));
  for (const bad of [
    null, {}, true, '', 'bogus', '=no', 'bad name=no', 'a=x\r\ny=z', 'a=' + 'b'.repeat(4096),
    'a=1; DOMAIN=other.example.org', 'a=1; domain=ample.org', 'a=1; Domain=',
    'b=1; HttpOnly', '__Http-test=1; Secure', '__Host-Http-test=1; Secure; Path=/',
    '__Host-test=1; Secure', '__Host-test=1; Path=/; Secure; Domain=edition.example.org',
    '__Secure-test=1', 'c=1; SameSite=None', 'd=1; Partitioned',
  ]) assert.equal(jar.set(bad),false);
  assert.deepEqual(writes,[]);
  assert.equal(jar.get(),'');
  assert.equal(cookieJar('http://edition.example.org/').set('a=1; Secure'),false);
  assert.equal(jar.set('__Host-test=ok; Secure; Path=/'),true);
  assert.deepEqual(writes,['__Host-test=ok; Secure; Path=/']);
  assert.equal(jar.get(),'__Host-test=ok');
});

test('invalid stored data is discarded and writes have a bounded per-site budget', () => {
  const jar = cookieJar(source,[null,{name:'a',value:'v;invalid',path:'/',expires:null},
    {name:'b',value:'v',path:{},expires:null},{name:'c',value:'v',path:'/',expires:'bad'}]);
  assert.equal(jar.get(),'');
  for (let i = 0; i < 55; i++) jar.set('pref' + i + '=seen');
  assert.equal(jar.entries().length,32);
  for (let i = 0; i < 10; i++) jar.set('big' + i + '=' + 'x'.repeat(4000));
  assert.ok(JSON.stringify(jar.entries()).length <= 16384);
  assert.equal(jar.entries().at(-1).name,'big9');
});

// Model the browser's message delivery so the sender, trust bit, ticket and
// in-flight deliveries can be varied independently of a live navigation.
function viewer(storage) {
  const listeners = new Map();
  const view = {
    MessageChannel, crypto,
    get localStorage() { if (storage) return storage.local; throw new Error('storage unavailable'); },
    get sessionStorage() { if (storage) return storage.session; throw new Error('storage unavailable'); },
    addEventListener(type,fn) { listeners.set(type,fn); },
    removeEventListener(type,fn) { if (listeners.get(type) === fn) listeners.delete(type); },
  };
  const cookies = createSiteCookies(view);
  const frame = {contentWindow:{}};
  function connect(url) {
    const ticket = cookies.connect(frame,url).split('#')[1];
    const sent = [];
    const port = {postMessage:rows => sent.push(rows),close() { this.closed = true; }};
    const event = {source:frame.contentWindow, origin:'null', isTrusted:true,
      data:{type:'site-cookies',ticket}, ports:[port]};
    const send = overrides => listeners.get('message')?.({...event,...overrides});
    return {send,event,port,sent};
  }
  return {cookies,frame,connect};
}

test('only one trusted current frame can use a ticket and an old port loses write access on navigation', () => {
  const {cookies,frame,connect} = viewer();
  for (const url of ['javascript:alert(1)','data:,test','https://u:p@example.org','invalid']) {
    assert.equal(cookies.connect(frame,url),'');
  }
  const first = connect(source);
  first.send({source:{}});
  first.send({origin:'https://edition.example.org'});
  first.send({isTrusted:false});
  first.send({ports:[]});
  first.send({data:{...first.event.data,ticket:'forged'}});
  assert.deepEqual(first.sent,[]);
  first.send();
  first.send();
  assert.deepEqual(first.sent,[[]]);
  first.port.onmessage({data:'a=ok; Max-Age=3600; Path=/; Domain=.example.org'});
  first.port.onmessage({data:{source:'https://other.example.org/',cookie:'bad=true'}});
  const next = connect('https://other.example.org/p/story');
  assert.ok(first.port.closed);
  first.port.onmessage({data:'stale=1'});
  first.send();
  next.send();
  assert.deepEqual(next.sent,[[]]);
  next.port.onmessage({data:'b=2; Path=/'});
  const again = connect(source);
  again.send();
  assert.equal(cookieJar(source,again.sent[0]).get(),'a=ok');
  cookies.clear(source);
  again.port.onmessage({data:'stale=1'});
  assert.equal(cookies.has(source),false);
  assert.equal(cookies.has('https://other.example.org/'),true);
  assert.equal(cookies.has('http://other.example.org/'),false);
  assert.equal(cookies.has('https://other.example.org:8080/'),false);
});

class Storage {
  getItem(key) { return this[key] ?? null; }
  setItem(key,value) { this[key] = value; }
  removeItem(key) { delete this[key]; }
}

test('expired sites release storage and replacement moves a preference between the tab and the profile', t => {
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,1,1)});
  const storage = {local:new Storage(),session:new Storage()};
  storage.local.setItem('voicesite.recentlyArchived.v1','library');
  const first = viewer(storage).connect(source);
  first.send();
  first.port.onmessage({data:'banner=hidden; Max-Age=5'});
  assert.equal(Object.keys(storage.local).length,2);
  first.port.onmessage({data:'banner=visible'});
  assert.deepEqual(Object.keys(storage.local),['voicesite.recentlyArchived.v1']);
  assert.equal(Object.keys(storage.session).length,1);
  first.port.onmessage({data:'banner=hidden; Max-Age=5'});
  assert.equal(Object.keys(storage.session).length,0);
  t.mock.timers.tick(5001);
  viewer(storage).connect('https://example.net/elsewhere');
  assert.deepEqual(Object.keys(storage.local),['voicesite.recentlyArchived.v1']);
  assert.equal(storage.local.getItem('voicesite.recentlyArchived.v1'),'library');
});

test('the site limit preserves earlier sites and unrelated settings, with overflow only in memory', () => {
  const storage = {local:new Storage(),session:new Storage()};
  storage.local.setItem('voicesite.darkMode','true');
  const {connect,cookies} = viewer(storage);
  for (let i=0; i<65; i++) {
    const frame = connect('https://site' + i + '.example.org/');
    frame.send();
    frame.port.onmessage({data:'banner=hidden; Max-Age=500'});
  }
  assert.equal(Object.keys(storage.local).length,65);
  assert.ok(cookies.has('https://site64.example.org/'));
  const reopened = viewer(storage);
  assert.ok(reopened.cookies.has('https://site0.example.org/'));
  assert.ok(!reopened.cookies.has('https://site64.example.org/'));
  assert.equal(storage.local.getItem('voicesite.darkMode'),'true');
});
