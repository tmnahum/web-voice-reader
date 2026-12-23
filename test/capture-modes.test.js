import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {createApp} from '../server/index.js';
import {installReplay} from '../server/replay.js';
import {createStore} from '../server/store.js';

test('capture modes validate input, retry empty cached snapshots, and enforce frozen replay CSP', async t => {
  const url = 'https://example.com/';
  const store = createStore(':memory:');
  const baseDoc = {url,finalUrl:url,title:'Article',originalHtml:'<p>Loaded content</p>',text:'Loaded content',blocks:[],readerHtml:'<p>Loaded content</p>',wordCount:0,capturedAt:new Date().toISOString()};
  store.save(baseDoc);
  const modes = [];
  const server = createApp({store,capturePage:async (_url,_fetcher,{mode}) => {modes.push(mode); return {...baseDoc,wordCount:2,scriptsDisabled:mode !== 'auto'};}}).listen(0,'127.0.0.1');
  await new Promise(resolve => server.once('listening',resolve));
  t.after(async () => {await new Promise(resolve => server.close(resolve)); store.close();});
  const origin = `http://127.0.0.1:${server.address().port}`;
  const capture = mode => fetch(origin+'/api/capture',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({url,mode})});
  assert.equal((await capture('unsupported')).status,400);
  assert.equal((await capture('auto')).status,200);
  assert.deepEqual(modes,['auto']);
  assert.equal((await capture('auto')).status,200);
  assert.deepEqual(modes,['auto']);
  const frozen = await (await capture('html')).json();
  assert.deepEqual(modes,['auto','html']);
  const replay = await fetch(`${origin}/snapshots/${frozen.id}/original`);
  const csp = replay.headers.get('content-security-policy');
  const scriptPolicy = csp.match(/script-src ([^;]+)/)[1];
  assert.match(scriptPolicy,/^'nonce-[^']+'$/);
  const nonce = scriptPolicy.slice(7,-1);
  assert.ok((await replay.text()).includes(`<script nonce="${nonce}">`));
});

test('the sandbox path fallback only serves the matching script-enabled article in a frame', async t => {
  const doc = {
    id:'saved',url:'https://publisher.example/redirect',finalUrl:'https://publication.example/p/article?edition=3',
    originalHtml:'<!doctype html><html><head><script>window.loaded=true</script></head><body>Saved</body></html>',
  };
  const pages = new Map([
    [doc.id,doc],
    ['frozen',{...doc,id:'frozen',scriptsDisabled:true}],
    ['api',{...doc,id:'api',finalUrl:'https://publication.example/api/admin'}],
    ['host',{...doc,id:'host',finalUrl:'https://publication.example//other.example/path'}],
  ]);
  const app = express();
  installReplay(app,id => pages.get(id));
  const server = app.listen(0,'127.0.0.1');
  await new Promise(resolve => server.once('listening',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const frame = path => fetch(origin + path,{headers:{'Sec-Fetch-Dest':'iframe'}});
  const path = '/p/article?__voicesite_replay=saved';
  const response = await frame(path);
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store');
  const policy = response.headers.get('content-security-policy');
  assert.match(policy,/sandbox allow-scripts/);
  assert.doesNotMatch(policy,/allow-same-origin/);
  assert.equal((await response.text()).match(/<\/script>/gi).length,1);
  assert.equal((await fetch(origin + path)).status,404);
  for (const denied of ['/redirect?__voicesite_replay=saved','/p/article?__voicesite_replay=frozen',
    '/api/admin?__voicesite_replay=api','//other.example/path?__voicesite_replay=host',path + '&other=1']) {
    assert.equal((await frame(denied)).status,404,denied);
  }
});
