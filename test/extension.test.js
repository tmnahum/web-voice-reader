import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createApp} from '../server/index.js';
import {createStore} from '../server/store.js';
import {extensionOrigin} from '../server/extension-origin.js';

test('packaged extension identity matches the server allowlist and requests only explicit activation', () => {
  const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json',import.meta.url)));
  const id = [...createHash('sha256').update(Buffer.from(manifest.key,'base64')).digest().subarray(0,16)].map(b=>String.fromCharCode(97+(b>>4),97+(b&15))).join('');
  assert.equal(extensionOrigin, 'chrome-extension://'+id);
  assert.deepEqual(manifest.permissions, ['activeTab','scripting','storage']);
  assert.equal(manifest.content_scripts, undefined);
});

test('speech and capture accept the packaged extension but reject foreign origins and extensions', async t => {
  const store = createStore(':memory:');
  const app = createApp({store,speech:{generate:async () => ({audio:'ok',words:[]})},capturePage:async url => {throw new Error('capture reached '+url);}});
  const server = app.listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));
  t.after(() => {server.closeAllConnections();server.close();store.close();});
  for (const path of ['/api/speech','/api/capture']) {
    const request = origin => fetch(`http://127.0.0.1:${server.address().port}${path}`,{method:'POST',headers:{origin,'sec-fetch-site':'cross-site','content-type':'application/json'},body:JSON.stringify({url:'https://example.com',voice:'af_bella',text:'Hello'})});
    for (const origin of ['https://evil.example','chrome-extension://'+'a'.repeat(32),extensionOrigin+'.evil']) assert.equal((await request(origin)).status,403);
    const response = await request(extensionOrigin);
    assert.equal(response.status,path === '/api/speech' ? 200 : 422);
    if (path === '/api/capture') assert.match((await response.json()).error,/capture reached/);
  }
});

test('worker restricts actions and destinations, uses the browser page URL, and omits credentials',async t => {
  const previousChrome = globalThis.chrome, previousFetch = globalThis.fetch;
  globalThis.chrome = {runtime:{id:'test',onMessage:{addListener(){}}},storage:{local:{get:async()=>({server:'http://localhost:28767'})}},action:{onClicked:{addListener(){}}}};
  t.after(()=>{globalThis.chrome=previousChrome;globalThis.fetch=previousFetch;});
  const {handleMessage} = await import('../extension/background.js');
  const calls=[];
  globalThis.fetch=async (url,options)=>{calls.push({url,options});return {ok:true,json:async()=>({id:'saved'})};};
  const sender={id:'test',tab:{id:1},frameId:0,url:'https://example.com/article#part'};
  const result=await handleMessage({type:'save',url:'https://evil.example'},sender);
  assert.equal(result.url,'http://localhost:28767/archive/saved');
  assert.deepEqual(JSON.parse(calls[0].options.body),{url:'https://example.com/article'});
  assert.equal(calls[0].options.credentials,'omit');
  await assert.rejects(handleMessage({type:'fetch',url:'http://internal'},sender),/Unknown/);
  await assert.rejects(handleMessage({type:'speech',text:'x'.repeat(601),voice:'af_bella'},sender),/Invalid/);
  await assert.rejects(handleMessage({type:'save'},{...sender,frameId:1}),/web page/);
  assert.equal(calls.length,1);
});

test('on-page player pauses, resumes, rejects stale speech, refreshes and cleans up', async t => {
  const {JSDOM} = await import('jsdom');
  const {readingSurface,splitReading} = await import('../web/reading.js');
  const {footnoteIndex,narrationSequence} = await import('../web/footnotes.js');
  const dom = new JSDOM('<article><p>Hello world.</p></article>',{runScripts:'outside-only',url:'https://example.com',pretendToBeVisual:true});
  t.after(()=>dom.window.close());
  const w=dom.window;
  w.Element.prototype.getClientRects=()=>[{left:0,right:100,top:100,bottom:120}];
  w.Range.prototype.getBoundingClientRect=()=>({left:0,right:100,top:100,bottom:120,width:100,height:20});
  w.CSS={highlights:new Map()}; w.scrollBy=()=>{}; w.matchMedia=()=>({matches:true});
  let ui;
  const attach=w.Element.prototype.attachShadow;
  w.Element.prototype.attachShadow=function(options){ui=attach.call(this,options);return ui;};
  const sources=[];let audio;
  w.AudioContext=class {
    currentTime=0;state='running';destination={};
    constructor(){audio=this;}
    async resume(){this.state='running';}
    async suspend(){this.state='suspended';}
    async close(){this.state='closed';}
    async decodeAudioData(){return {};}
    createBufferSource(){const node={playbackRate:{value:1},connect(){},start(){this.started=true;},stop(){this.stopped=true;}};sources.push(node);return node;}
  };
  let reply,spoken;
  const settings={};
  w.chrome={runtime:{sendMessage:body=>new Promise(resolve=>{spoken=body.text;reply=resolve;})},
    storage:{local:{get:async()=>({...settings}),set:async value=>Object.assign(settings,value)}}};
  const code=`(() => {const footnoteIndex=${footnoteIndex};const narrationSequence=${narrationSequence};const readingSurface=${readingSurface};const splitReading=${splitReading};${readFileSync(new URL('../extension/content.js',import.meta.url),'utf8')}\n})()`;
  const flush=async()=>{for(let i=0;i<20;i++)await Promise.resolve();};
  const clip={ok:true,value:{audio:'AA==',words:[{index:0,start:0,end:1}]}};
  w.eval(code);
  await ui.getElementById('play').onclick();reply(clip);await flush();
  assert.equal(sources.length,1);assert.equal(sources[0].started,true);
  await ui.getElementById('play').onclick();assert.equal(audio.state,'suspended');
  await ui.getElementById('play').onclick();assert.equal(audio.state,'running');
  ui.getElementById('refresh').click();assert.equal(sources[0].stopped,true);
  await ui.getElementById('play').onclick();
  ui.getElementById('refresh').click();reply(clip);await flush();assert.equal(sources.length,1);
  w.document.querySelector('p').textContent='Changed text.';await flush();assert.equal(ui.getElementById('play').disabled,true);
  ui.getElementById('refresh').click();assert.equal(ui.getElementById('play').disabled,false);
  w.history.replaceState(null,'','#section');
  w.document.querySelector('article').innerHTML='<p>Story.<a id="footnote-anchor-1" href="https://example.com/#footnote-1">1</a> End.</p><div class="footnote"><a id="footnote-1" href="#footnote-anchor-1">1</a><p>Extra detail.</p></div>';
  await flush();
  ui.getElementById('refresh').click();
  await ui.getElementById('play').onclick();
  assert.equal(spoken,'Story. End.');
  ui.getElementById('read-footnotes').click();
  await flush();
  assert.equal(spoken,'Story. Footnote: Extra detail. End.');
  assert.equal(settings.readFootnotes,true);
  ui.getElementById('close').click();assert.equal(audio.state,'closed');assert.equal(w.__voicesitePlayer,undefined);
  assert.equal(w.document.querySelectorAll('style').length,0);
  w.eval(code);assert.equal(typeof w.__voicesitePlayer,'function');
  await flush();assert.equal(ui.getElementById('read-footnotes').checked,true);
  w.eval(code);assert.equal(w.__voicesitePlayer,undefined);
});
