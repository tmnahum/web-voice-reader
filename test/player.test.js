import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { createPlayer } from '../web/player.js';

async function setup(t, {audioContext, mediaSession, saveProgress, earlyPlay, seekDuringRegistration, timings, chunks, sourceWords, status = 'complete'} = {}) {
  const dom = new JSDOM(readFileSync(new URL('../web/index.html',import.meta.url),'utf8'));
  const template = dom.window.document.getElementById('original-frame');
  template.replaceWith(template.content);
  dom.window.document.getElementById('viewer').hidden = false;
  dom.window.document.getElementById('reader').hidden = false;
  dom.window.document.getElementById('reader').textContent = 'Title Hello world';
  if (audioContext) dom.window.AudioContext = class { constructor() { return audioContext; } };
  if (mediaSession) {
    Object.defineProperty(dom.window.navigator,'mediaSession',{value:mediaSession});
    dom.window.MediaMetadata = class { constructor(value) { Object.assign(this,value); } };
    dom.window.document.getElementById('header-title').textContent = 'Seaside';
  }
  const clips = [], frames = new Map(), requests = [];
  let finishRegistration;
  let frameId = 0;
  const timers = new Set();
  dom.window.Element.prototype.getClientRects = () => [{}];
  dom.window.Range.prototype.getBoundingClientRect = () => ({top:300,bottom:320,width:40,height:20});
  dom.window.scrollBy = () => {};
  class Audio {
    paused = true;
    ended = false;
    currentTime = 0;
    duration = 1;
    constructor() { clips.push(this); }
    set src(value) { this.source = value; queueMicrotask(() => this.onloadedmetadata?.()); }
    get src() { return this.source; }
    async play() {
      if (audioContext) throw new DOMException('User activation expired', 'NotAllowedError');
      this.paused = false; this.onplay?.();
    }
    pause() {
      if (this.paused) return;
      this.paused = true;
      // Real media events are queued, including events from retired elements.
      queueMicrotask(() => this.onpause?.());
    }
    finish() { this.ended = true; this.pause(); queueMicrotask(() => this.onended?.()); }
  }
  const rendition = {id:'test', status, chunks:chunks ?? [{start:0, ready:true}, {start:1, ready:true}]};
  const globals = {
    window:dom.window, document:dom.window.document, Audio,
    NodeFilter:dom.window.NodeFilter, CSS:{highlights:new Map()},
    getComputedStyle:dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame:callback => { frames.set(++frameId, callback); return frameId; },
    cancelAnimationFrame:id => frames.delete(id),
    setTimeout:callback => { timers.add(callback); return callback; },
    clearTimeout:callback => timers.delete(callback),
    fetch:async (url, options) => {
      const body = JSON.parse(options.body || '{}');
      requests.push({url, body});
      if (seekDuringRegistration && url.endsWith('/speech-renditions') && body.playbackWord === undefined) {
        await new Promise(resolve => { finishRegistration = resolve; });
      }
      return {ok:true, json:async () => url.includes('/chunks/')
        ? {audio:'', duration:1, words:timings ?? [{index:0, start:0, end:1}]}
        : structuredClone(rendition)};
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {configurable:true, writable:true, value});
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  t.after(() => dom.window.close());
  const player = createPlayer(undefined,saveProgress);
  player.setSnapshot('page');
  const original = dom.window.document.getElementById('original');
  original.dispatchEvent(new dom.window.Event('load'));
  const message = data => dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
    source:original.contentWindow, data:{voicesite:true, token:2, ...data},
  }));
  await flush();
  const button = dom.window.document.getElementById('play');
  if (earlyPlay) button.click();
  message({type:'words', words:sourceWords ?? [{text:'Hello', sentence:0}, {text:'world', sentence:0}]});
  await flush();
  if (seekDuringRegistration) {
    message({type:'read', index:1});
    assert.equal(requests.at(-1).body.playbackWord, 1);
    finishRegistration();
  } else if (!earlyPlay) await button.onclick();
  await flush();
  assert.equal(clips.length, 1);
  assert.equal(button.getAttribute('aria-label'), 'Pause reading');
  return {
    player, clips, button, message, requests, frames, timers,
    follow:dom.window.document.getElementById('follow-narration'),
    runFrame() {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach(callback => callback(dom.window.performance.now()));
    },
    runTimer() {
      const [callback] = timers;
      timers.delete(callback);
      return callback();
    },
  };
}

async function flush() { for (let i = 0; i < 30; i++) await Promise.resolve(); }

function assertPaused(button) {
  assert.equal(button.textContent.trim(), 'Play');
  assert.equal(button.getAttribute('aria-label'), 'Play narration');
  assert.equal(button.getAttribute('aria-busy'),'false');
}

test('external pause and resume synchronize the button and its next action', async t => {
  const {clips, button} = await setup(t);
  clips[0].pause();
  await flush();
  assertPaused(button);
  await button.onclick();
  assert.equal(clips[0].paused, false);
  assert.equal(button.getAttribute('aria-label'), 'Pause reading');
  clips[0].pause();
  await flush();
  await clips[0].play();
  assert.equal(button.getAttribute('aria-label'), 'Pause reading');
  await button.onclick();
  assert.equal(clips[0].paused, true);
  assertPaused(button);
});

test('device media controls seek across clips, handle pause and release the page on navigation',async t => {
  const actions = {};
  const mediaSession = {
    setActionHandler(action,handler) {
      if (action === 'stop') throw new Error('unsupported');
      actions[action] = handler;
    },
    setPositionState(value) { this.position = value; },
  };
  const {player,clips,button,requests} = await setup(t,{mediaSession});
  assert.equal(mediaSession.metadata.title,'Seaside');
  assert.match(mediaSession.metadata.artist,/Bella/);
  assert.equal(mediaSession.playbackState,'playing');
  assert.equal(mediaSession.position.duration,1 + 1/3);
  actions.pause();
  await flush();
  assertPaused(button);
  assert.equal(mediaSession.playbackState,'paused');
  actions.seekto({seekTime:1.2});
  assert.equal(clips.length,1);
  actions.play();
  await flush();
  assert.equal(clips.length,2);
  assert.equal(clips[1].paused,false);
  assert.match(requests.at(-1).url,/chunks\/1$/);
  document.getElementById('faster').click();
  assert.equal(mediaSession.position.playbackRate,1.1);
  actions.seekbackward({seekOffset:10});
  await flush();
  assert.match(requests.at(-1).url,/chunks\/0$/);
  player.setSnapshot(null);
  assert.equal(mediaSession.metadata,null);
  assert.equal(mediaSession.playbackState,'none');
  assert.equal(mediaSession.position,undefined);
  assert.ok(Object.values(actions).every(action => action === null));
});

test('hidden tabs keep time and remember the next clip without animation frames',async t => {
  const bookmarks = [];
  const {clips,button} = await setup(t,{saveProgress:(id,point) => bookmarks.push({id,point})});
  Object.defineProperty(document,'hidden',{value:true});
  clips[0].finish();
  await flush();
  clips[1].currentTime = .6;
  clips[1].ontimeupdate();
  assert.equal(document.getElementById('seek').value,'1.6');
  await button.onclick();
  assert.deepEqual(bookmarks.at(-1),{id:'page',point:{view:'original',index:1,length:2}});
});

test('returning to a frozen page recovers the current word and one animation loop, respecting pause',async t => {
  const timings = [{index:0,start:0,end:.5},{index:1,start:.5,end:1}];
  const {clips,button,frames,requests,runFrame} = await setup(t,{timings});
  const highlights = [];
  document.getElementById('original').contentWindow.postMessage = data => {
    if (data.type === 'highlight') highlights.push(data.index);
  };
  const before = requests.length;
  frames.clear();
  clips[0].currentTime = .75;
  Object.defineProperty(document,'hidden',{value:false});
  document.dispatchEvent(new window.Event('visibilitychange'));
  assert.deepEqual(highlights,[1]);
  assert.equal(frames.size,1);
  frames.clear();
  clips[0].currentTime = .2;
  window.dispatchEvent(new window.PageTransitionEvent('pageshow',{persisted:true}));
  assert.equal(highlights.at(-1),0);
  assert.equal(frames.size,1);
  document.dispatchEvent(new window.Event('visibilitychange'));
  runFrame();
  assert.equal(frames.size,1);
  await button.onclick();
  await flush();
  document.dispatchEvent(new window.Event('visibilitychange'));
  assertPaused(button);
  assert.equal(frames.size,0);
  assert.equal(clips.length,1);
  assert.equal(requests.length,before);
});

test('ending a chunk continues playback and ignores events from the old clip', async t => {
  const {clips, button} = await setup(t);
  clips[0].finish();
  await flush();
  assert.equal(clips.length, 2);
  assert.equal(clips[1].paused, false);
  clips[1].pause();
  await flush();
  clips[0].ended = false;
  await clips[0].play();
  assertPaused(button);
});

test('reset ignores queued playback events from the previous session', async t => {
  const {player, clips, button} = await setup(t);
  player.reset();
  await flush();
  await clips[0].play();
  assertPaused(button);
});


test('follow button reflects manual scrolling and resumes following in archived pages', async t => {
  const {player, message, follow} = await setup(t);
  assert.equal(follow.hidden, true);
  message({type:'follow', enabled:false});
  assert.equal(follow.hidden, false);
  follow.onclick();
  assert.equal(follow.hidden, true);
  message({type:'follow', enabled:false});
  player.reset();
  assert.equal(follow.hidden, true);
});

test('Follow narration catches up to the audio clock and restores just one highlight loop', async t => {
  const timings = [{index:0,start:0,end:.5},{index:1,start:.5,end:1}];
  const {clips,button,frames,follow,message,requests,runFrame} = await setup(t,{timings,chunks:[{start:0,ready:true}]});
  const highlights = [];
  document.getElementById('original').contentWindow.postMessage = data => {
    if (data.type === 'highlight') highlights.push(data.index);
  };
  const before = requests.length;
  frames.clear();
  clips[0].currentTime = .75;
  message({type:'follow',enabled:false});
  follow.click();
  assert.deepEqual(highlights,[1]);
  assert.equal(frames.size,1);
  runFrame();
  assert.deepEqual(highlights,[1]);
  assert.equal(frames.size,1);
  await button.onclick();
  await flush();
  message({type:'follow',enabled:false});
  follow.click();
  assert.deepEqual(highlights,[1,1]);
  assertPaused(button);
  assert.equal(frames.size,0);
  assert.equal(clips.length,1);
  assert.equal(clips[0].currentTime,.75);
  assert.equal(requests.length,before);
});

for (const paused of [false, true]) {
  test(`reader toggle preserves the same audio and time while ${paused ? 'paused' : 'playing'}`, async t => {
    const {player, clips, button, message, runFrame} = await setup(t);
    clips[0].currentTime = .45;
    if (paused) await button.onclick();
    player.setMode('reader'); runFrame(); await flush();
    assert.equal(clips.length, 1);
    assert.equal(clips[0].currentTime, .45);
    assert.equal(clips[0].paused, paused);
    assert.equal(button.disabled, false);
    player.setMode('original'); runFrame(); await flush();
    message({type:'words', token:6, words:[{text:'Hello', sentence:0}, {text:'world', sentence:0}]});
    await flush();
    assert.equal(clips.length, 1);
    assert.equal(clips[0].currentTime, .45);
    assert.equal(clips[0].paused, paused);
    if (paused) await button.onclick();
    clips[0].finish(); await flush();
    assert.equal(clips.length, 2);
    assert.equal(clips[1].paused, false);
  });
}

test('a view switch transfers the visible text anchor and preserves manual follow mode', async t => {
  const {player, message, runFrame, follow} = await setup(t);
  const original = document.getElementById('original');
  const sent = [];
  original.contentWindow.postMessage = data => sent.push(data);
  message({type:'follow', enabled:false});
  const capture = player.capturePosition();
  const request = sent.find(data => data.type === 'anchor');
  message({type:'anchor', token:request.token, anchor:{index:1, top:125}});
  await capture;
  const scrolls = [];
  window.scrollBy = options => scrolls.push(options);
  player.setMode('reader'); runFrame(); await flush();
  assert.deepEqual(scrolls.at(-1), {top:175, behavior:'instant'});
  assert.equal(follow.hidden, false);
});

test('blocked media playback uses the click-activated audio context across chunks', async t => {
  const sources = [];
  const ctx = {
    currentTime:0, state:'suspended',
    async resume() { this.state = 'running'; },
    async close() { this.state = 'closed'; },
    async decodeAudioData() { return {duration:1}; },
    createBufferSource() {
      const source = {playbackRate:{}, connect() {}, disconnect() {}, stop() {}, start(_, offset) { this.offset = offset; }};
      sources.push(source);
      return source;
    },
  };
  const {player, button} = await setup(t, {audioContext:ctx});
  assert.equal(sources[0].offset, 0);
  ctx.currentTime = .25;
  await button.onclick();
  assertPaused(button);
  ctx.currentTime = 2;
  await button.onclick();
  assert.equal(sources[1].offset, .25);
  sources[1].onended();
  await flush();
  assert.equal(sources[2].offset, 0);
  player.reset();
  assert.equal(ctx.state, 'closed');
});

test('Play during text preparation requests generation as soon as words arrive', async t => {
  const {requests} = await setup(t, {earlyPlay:true});
  assert.equal(requests[0].body.playbackWord, 0);
  assert.match(requests[1].url, /chunks\/0$/);
});

test('clicking a word starts generation while page registration is pending', async t => {
  const {requests} = await setup(t, {seekDuringRegistration:true});
  assert.match(requests.at(-1).url, /chunks\/1$/);
});

test('a rounded media clock never highlights the word before a click',async t => {
  const timings = [{index:0,start:0,end:2/3},{index:1,start:2/3,end:1}];
  const {clips,message,runFrame} = await setup(t,{timings,chunks:[{start:0,ready:true}]});
  const highlights = [];
  document.getElementById('original').contentWindow.postMessage = data => {
    if (data.type === 'highlight' && data.index >= 0) highlights.push(data.index);
  };
  message({type:'read',index:1});
  await flush();
  assert.equal(clips[1].currentTime,2/3);
  clips[1].currentTime = .666666;
  runFrame();
  clips[1].currentTime = .7;
  runFrame();
  assert.deepEqual(highlights,[1]);
});

test('highlights follow the audio clock across jumps and gaps without repeating frames', async t => {
  const timings = [{index:0, start:0, end:.3}, {index:1, start:.4, end:.8}];
  const {clips, button, frames, runFrame} = await setup(t, {timings});
  const highlights = [];
  document.getElementById('original').contentWindow.postMessage = data => {
    if (data.type === 'highlight') highlights.push(data.index);
  };
  for (const time of [.05, .1, .3, .35, .4, .75, .15, .65]) {
    clips[0].currentTime = time;
    runFrame();
  }
  assert.deepEqual(highlights, [-1, 1, 0, 1]);
  await button.onclick();
  await flush();
  assert.equal(frames.size, 0);
  clips[0].currentTime = .2;
  await button.onclick();
  assert.equal(frames.size, 1);
  assert.equal(highlights.at(-1), 0);
});

test('playback failure leaves saved audio status intact', async t => {
  const {clips, button} = await setup(t);
  clips[0].onerror();
  await flush();
  assertPaused(button);
  const save = document.getElementById('generate-speech');
  assert.equal(save.textContent, '✓ Audio saved');
  assert.equal(save.disabled, true);
  assert.match(document.getElementById('toast').textContent, /Play/);
});

test('automatic lookahead leaves full save optional, with independent progress and retry', async t => {
  const {button, clips, requests} = await setup(t, {status:'generating'});
  const save = document.getElementById('generate-speech');
  assert.equal(save.textContent, 'Save full audio');
  assert.equal(save.disabled, false);
  assert.ok(!requests.some(r => r.url.endsWith('/generate')));
  let attempts = 0;
  globalThis.fetch = async url => {
    assert.match(url, /\/generate$/);
    attempts++;
    return {ok:attempts > 1, json:async () => attempts === 1 ? {error:'Offline'} :
      {id:'test', fullGeneration:true, status:'generating', ready:1, total:4, chunks:[{start:0}]}};
  };
  save.click();
  save.click();
  assert.equal(save.disabled, true);
  await flush();
  assert.equal(attempts, 1);
  assert.equal(save.textContent, 'Retry full save');
  assert.equal(save.disabled, false);
  await save.onclick();
  assert.equal(save.textContent, 'Saving 1/4');
  assert.equal(save.disabled, true);
  assert.equal(clips[0].paused, false);
  assert.equal(button.textContent.trim(),'Pause');
  await button.onclick();
  assert.equal(save.textContent, 'Saving 1/4');
});

test('a delayed full save cannot replace the new voice or restart playback', async t => {
  const {clips, button} = await setup(t, {status:'idle'});
  const save = document.getElementById('generate-speech');
  const voice = document.getElementById('voice');
  const pending = Promise.withResolvers();
  const request = globalThis.fetch;
  globalThis.fetch = (url, options) => url.endsWith('/generate') ? pending.promise : request(url, options);

  save.click();
  await flush();
  voice.value = 'am_eric';
  voice.onchange();
  await flush();
  pending.resolve({ok:true, json:async () => ({id:'old', status:'complete'})});
  await flush();
  assert.equal(save.textContent, 'Save full audio');
  assert.equal(clips.length, 2);
  assert.equal(clips[0].paused, true);
  assert.equal(clips[1].paused, false);
  assert.equal(button.getAttribute('aria-label'), 'Pause reading');
});

test('leaving a page while the next clip loads retires its playback', async t => {
  const {clips, player, frames, button} = await setup(t);
  const pending = Promise.withResolvers();
  globalThis.fetch = () => pending.promise;
  clips[0].finish();
  await flush();
  player.setSnapshot('another-page');
  pending.resolve({ok:true, json:async () => ({audio:'', words:[], duration:1})});
  await flush();
  assertPaused(button);
  assert.equal(clips.length, 1);
  assert.equal(frames.size, 0);
});

test('pause during a slow clip request is honored when the clip arrives', async t => {
  const {clips, button, frames} = await setup(t);
  const pending = Promise.withResolvers();
  globalThis.fetch = () => pending.promise;
  clips[0].finish();
  await flush();
  assert.equal(button.textContent.trim(),'Generating…');
  assert.equal(button.getAttribute('aria-busy'),'true');
  assert.match(button.getAttribute('aria-label'),/Generating.*Pause/);
  assert.equal(button.disabled,false);
  await button.onclick();
  assertPaused(button);
  await button.onclick();
  assert.equal(button.textContent.trim(),'Generating…');
  await button.onclick();
  pending.resolve({ok:true, json:async () => ({audio:'', words:[], duration:1})});
  await flush();
  assertPaused(button);
  assert.equal(clips[1].paused, true);
  assert.equal(frames.size, 0);
  await button.onclick();
  assert.equal(clips[1].paused, false);
  assert.equal(button.textContent.trim(),'Pause');
  assert.equal(button.getAttribute('aria-busy'),'false');
});

test('late polling cannot undo a save and polling stops at completion', async t => {
  const {runTimer, timers} = await setup(t, {status:'idle'});
  const save = document.getElementById('generate-speech');
  const stale = Promise.withResolvers();
  const response = status => ({
    ok:true,
    json:async () => ({
      id:'test', status, fullGeneration:true, ready:1, total:2, chunks:[{start:0}, {start:1}],
    }),
  });

  globalThis.fetch = () => stale.promise;
  const oldPoll = runTimer();
  globalThis.fetch = async url => response(url.endsWith('/generate') ? 'generating' : 'complete');
  await save.onclick();
  stale.resolve(response('idle'));
  await oldPoll;
  assert.equal(save.textContent, 'Saving 1/2');
  assert.equal(timers.size, 1);
  await runTimer();
  assert.equal(save.textContent, '✓ Audio saved');
  assert.equal(timers.size, 0);
});

test('a full save re-registers a missing rendition once without interrupting playback',async t => {
  const {clips,requests} = await setup(t,{status:'idle'});
  const send = globalThis.fetch;
  const save = document.getElementById('generate-speech');
  const attempts = [];
  globalThis.fetch = (url,options) => {
    attempts.push(url);
    if (!url.endsWith('/generate')) return send(url,options);
    if (attempts.length === 1) return {ok:false,status:404,json:async () => ({error:'Saved speech not found.'})};
    return {ok:true,json:async () => ({id:'test',status:'complete',chunks:[{start:0},{start:1}]})};
  };
  await save.onclick();
  assert.deepEqual(attempts,['/api/speech-renditions/test/generate','/api/snapshots/page/speech-renditions','/api/speech-renditions/test/generate']);
  assert.equal(requests.at(-1).body.view,'original');
  assert.equal(save.textContent,'✓ Audio saved');
  assert.equal(clips.length,1);
  assert.equal(clips[0].paused,false);
});

test('a missing rendition is registered again at the next clip without losing playback', async t => {
  const {button,clips,requests} = await setup(t);
  const send = globalThis.fetch;
  let lost = true;
  globalThis.fetch = (url,options) => {
    if (lost && url.endsWith('/chunks/1')) {
      lost = false;
      return {ok:false,status:404,json:async () => ({error:'Saved speech not found.'})};
    }
    return send(url,options);
  };
  clips[0].finish();
  await flush();
  assert.equal(requests.at(-2).body.playbackWord,1);
  assert.equal(clips.length,2);
  assert.equal(clips[1].paused,false);
  assert.equal(button.getAttribute('aria-label'),'Pause reading');
});

test('temporary speech overload respects retry and leaving cancels a pending retry',async t => {
  const {clips,player,runTimer,timers,message} = await setup(t);
  const send = globalThis.fetch;
  let delayed = 0;
  globalThis.fetch = (url,options) => {
    if (url.endsWith('/chunks/1') && ++delayed !== 2) {
      return {ok:false,status:429,headers:{get:()=> '5'},json:async () => ({error:'Busy'})};
    }
    return send(url,options);
  };
  clips[0].finish();
  await flush();
  assert.equal(delayed,1);
  assert.equal(timers.size,1);
  runTimer();
  await flush();
  assert.equal(delayed,2);
  assert.equal(clips.length,2);
  message({type:'read',index:1});
  await flush();
  assert.equal(delayed,3);
  assert.equal(timers.size,1);
  player.setSnapshot(null);
  await flush();
  assert.equal(timers.size,0);
  assert.equal(clips.length,2);
});

test('paused seeking changes position without starting a clip and active seeking resumes immediately',async t => {
  const {button,clips,follow,message} = await setup(t);
  const seek = document.getElementById('seek');
  const move = fraction => {
    seek.value = Number(seek.max)*fraction;
    seek.oninput();
    seek.onchange();
  };
  await button.onclick();
  message({type:'follow',enabled:false});
  move(.5);
  await flush();
  assert.equal(follow.hidden,false);
  follow.click();
  assert.equal(follow.hidden,true);
  assertPaused(button);
  assert.equal(clips.length,1);
  button.click();
  await flush();
  assert.ok(Math.abs(clips[1].currentTime - 2/3) < .01);
  move(.25);
  await flush();
  assert.equal(clips[1].paused,true);
  assert.ok(!clips[2].paused);
  assert.ok(Math.abs(clips[2].currentTime - 1/3) < .01);
});

test('footnote preference keeps the same article word, skips a note in progress and respects pause',async t => {
  const sourceWords = ['Claim.','Footnote:','Explanation.','Continue.','Final.'].map((text,i) =>
    ({text,sentence:i,footnote:i === 1 || i === 2}));
  const timings = sourceWords.map((_,index) => ({index,start:index/5,end:(index+1)/5}));
  const progress = [];
  const {clips,button,message,requests,runFrame,follow} = await setup(t,{
    sourceWords,timings,chunks:[{start:0,ready:true}],saveProgress:(id,point) => progress.push(point),
  });
  const toggle = document.getElementById('read-footnotes');
  const lastRegistration = () => requests.findLast(r => r.url.endsWith('/speech-renditions')).body;
  const text = () => lastRegistration().words.map(w => w.text).join(' ');
  const highlights = [];
  document.getElementById('original').contentWindow.postMessage = data => {
    if (data.type === 'highlight') highlights.push(data.index);
  };
  assert.equal(text(),'Claim. Continue. Final.');
  clips[0].currentTime = .25;
  runFrame();
  assert.equal(highlights.at(-1),3);
  message({type:'follow',enabled:false});
  toggle.click();
  await flush();
  assert.equal(text(),'Claim. Footnote: Explanation. Continue. Final.');
  assert.equal(lastRegistration().playbackWord,3);
  assert.equal(clips[1].currentTime,.6);
  assert.equal(follow.hidden,false);
  message({type:'read',index:2});
  await flush();
  assert.equal(clips[2].currentTime,.4);
  toggle.click();
  await flush();
  assert.equal(text(),'Claim. Continue. Final.');
  assert.equal(lastRegistration().playbackWord,1);
  assert.equal(clips[3].currentTime,.2);
  assert.equal(highlights.at(-1),3);
  await button.onclick();
  await flush();
  assert.deepEqual(progress.at(-1),{view:'original',index:3,length:5});
  toggle.click();
  await flush();
  assertPaused(button);
  assert.equal(clips.length,4);
  assert.equal(highlights.at(-1),3);
  await button.onclick();
  await flush();
  assert.equal(clips[4].currentTime,.6);
});

test('changing footnote settings on a page without notes leaves the current audio alone',async t => {
  const {clips,requests} = await setup(t);
  const before = requests.length;
  document.getElementById('read-footnotes').click();
  await flush();
  assert.equal(clips.length,1);
  assert.equal(clips[0].paused,false);
  assert.equal(requests.length,before);
});
