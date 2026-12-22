import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createPlayer } from '../web/player.js';

async function setup(t, {audioContext, earlyPlay, seekDuringRegistration, timings, status = 'complete'} = {}) {
  const dom = new JSDOM(`<article id="reader">Title Hello world</article><iframe id="original"></iframe>${['play', 'follow-narration', 'generate-speech', 'toast', 'read-time', 'voice', 'speed-presets', 'speed', 'slower', 'faster'].map(id => `<button id="${id}"></button>`).join('')}`);
  if (audioContext) dom.window.AudioContext = class { constructor() { return audioContext; } };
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
  const rendition = {id:'test', status, chunks:[{start:0, ready:true}, {start:1, ready:true}]};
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
  const player = createPlayer();
  player.setSnapshot('page');
  const original = dom.window.document.getElementById('original');
  original.dispatchEvent(new dom.window.Event('load'));
  const message = data => dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
    source:original.contentWindow, data:{voicesite:true, token:2, ...data},
  }));
  await flush();
  const button = dom.window.document.getElementById('play');
  if (earlyPlay) button.click();
  message({type:'words', words:[{text:'Hello', sentence:0}, {text:'world', sentence:0}]});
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
      callbacks.forEach(callback => callback());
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
  assert.equal(button.textContent, '▶ Play');
  assert.equal(button.getAttribute('aria-label'), 'Read aloud');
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
  await button.onclick();
  pending.resolve({ok:true, json:async () => ({audio:'', words:[], duration:1})});
  await flush();
  assertPaused(button);
  assert.equal(clips[1].paused, true);
  assert.equal(frames.size, 0);
  await button.onclick();
  assert.equal(clips[1].paused, false);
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
