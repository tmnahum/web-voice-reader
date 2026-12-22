import { readingSurface, wordAtTime, readingProgress, formatReadingTime, mapReadingWords } from './reading.js';
import { createPlayback } from './playback.js';
import { createRendition } from './rendition.js';

const $ = id => document.getElementById(id);

export function createPlayer() {
  // Narration stays fixed across view switches. Only the word mapping changes.
  let snapshot, rendition, words = [], speechMode = 'original';
  let mode = 'original', surface, preparation = 0, preparing = false;
  let viewWords = [], toView = [], fromView = [], lastHighlight, following = true;
  let playback, frame, speed = 1, index = 0, clip = 0, currentWords = [];
  let position = null, completed = false;
  let savedAnchor = null, anchorRequest = null, anchorToken = 0;
  const send = data => $('original').contentWindow?.postMessage({voicesite:true,...data}, '*');

  function mappedAnchor(anchor) {
    if (!anchor) return null;
    let mapped = fromView[anchor.index] ?? -1;
    for (let i = anchor.index; mapped < 0 && i < fromView.length; i++) mapped = fromView[i];
    return mapped >= 0 ? {...anchor, index:mapped, top:anchor.top + (mode === 'original' ? $('original').getBoundingClientRect().top : 0)} : null;
  }
  async function capturePosition() {
    if (!viewWords.length) return;
    if (mode === 'reader') savedAnchor = mappedAnchor(surface?.anchor());
    else savedAnchor = await new Promise(resolve => {
      const token = ++anchorToken;
      const timeout = setTimeout(() => { anchorRequest = null; resolve(null); }, 250);
      anchorRequest = value => { clearTimeout(timeout); anchorRequest = null; resolve(mappedAnchor(value)); };
      send({type:'anchor', token});
    });
  }

  function viewRead(at) {
    if (fromView[at] >= 0) return start(fromView[at]);
    // A word exclusive to the displayed view needs that view's rendition.
    selectNarration(viewWords);
    fromView = toView = words.map((_, i) => i);
    start(at);
  }

  function restoreView() {
    const anchor = savedAnchor || (playback && following ? {index, top:window.innerHeight * .4} : null);
    if (mode === 'reader') surface?.setFollowing(following);
    else send({type:'follow', enabled:following});
    if (anchor) {
      let mapped = toView[anchor.index] ?? -1;
      for (let offset = 1; mapped < 0 && offset < toView.length; offset++) {
        mapped = toView[anchor.index + offset] ?? -1;
        if (mapped < 0) mapped = toView[anchor.index - offset] ?? -1;
      }
      const target = {...anchor, index:mapped, top:anchor.top - (mode === 'original' ? $('original').getBoundingClientRect().top : 0)};
      if (mode === 'reader') surface?.restore(target); else send({type:'restore', anchor:target});
    }
    if (playback) highlight(index);
  }

  function followChanged(value) {
    following = value;
    $('follow-narration').hidden = !playback || following;
  }

  function followNarration() {
    followChanged(true);
    if (mode === 'reader') surface?.setFollowing(true);
    else send({type:'follow', enabled:true});
  }
  $('follow-narration').onclick = () => { highlight(index); followNarration(); };
  function showError(text) {
    $('toast').textContent = text; $('toast').classList.add('visible');
    setTimeout(() => $('toast').classList.remove('visible'), 4000);
  }

  function highlight(i) {
    i = i < 0 ? -1 : (toView[i] ?? -1);
    if (i === lastHighlight) return;
    lastHighlight = i;
    if (mode === 'reader') surface?.highlight(i, 'word');
    else send({type:'highlight', index:i, mode:'word'});
  }

  function renderPlay() {
    const play = $('play');
    const active = Boolean(playback && !playback.paused);
    play.textContent = active ? (playback.ready ? 'Ⅱ Pause' : 'Pause') : '▶ Play';
    play.setAttribute('aria-label', active ? 'Pause reading' : 'Read aloud');
    play.title = active ? 'Pause reading' : 'Read aloud from here. Audio is generated as you listen.';
    play.setAttribute('aria-busy', String(active && !playback.ready));
  }

  function renderReadTime() {
    const estimate = $('read-time');
    if (!words.length) {
      estimate.textContent = '0:00 / --:--';
      estimate.title = 'Preparing audio timeline';
      return;
    }
    const progress = readingProgress(words.length, rendition?.data?.chunks, index, position, completed);
    const label = `${formatReadingTime(progress.current)} / ${progress.estimated ? '≈' : ''}${formatReadingTime(progress.total)}`;
    if (estimate.textContent !== label) estimate.textContent = label;
    const title = progress.estimated
      ? 'Audio position / estimated total. Ungenerated chunks use 180 words per minute; earlier estimates may also affect the position.'
      : 'Audio position / total duration';
    if (estimate.title !== title) estimate.title = title;
  }

  function renderSaved() {
    renderReadTime();
    $('play').disabled = !words.length && !preparing;
    const save = $('generate-speech');
    const {data, saving = false, saveError} = rendition || {};
    const {status, fullGeneration, ready, total, error} = data || {};
    const generating = Boolean(fullGeneration && status === 'generating');
    const complete = status === 'complete';
    const busy = preparing || saving || generating;
    save.disabled = !words.length || busy || complete;
    save.setAttribute('aria-busy', String(busy));
    save.title = 'Prepare the entire page in this voice for replay on Voicesite. You can press Play anytime.';
    if (preparing) save.textContent = 'Loading text…';
    else if (!words.length) save.textContent = 'No readable text';
    else if (complete) {
      save.textContent = '✓ Audio saved';
      save.title = 'The entire page is saved in this voice on Voicesite.';
    } else if (saving) save.textContent = 'Starting…';
    else if (generating) save.textContent = `Saving ${ready}/${total}`;
    else if (saveError || status === 'error') {
      save.textContent = 'Retry full save';
      save.title = saveError || error || save.title;
    } else save.textContent = 'Save full audio';
  }

  function selectNarration(value, view = mode) {
    rendition?.dispose();
    words = value;
    speechMode = view;
    position = null;
    completed = false;
    rendition = words.length ? createRendition({
      snapshot, voice: $('voice').value, view: speechMode, words,
    }, renderSaved, showError) : null;
  }

  function reset() {
    closeSpeeds();
    playback?.close();
    playback = null;
    cancelAnimationFrame(frame);
    highlight(-1);
    renderPlay();
    followChanged(true);
  }

  function acceptWords(value) {
    preparing = false;
    lastHighlight = undefined;
    viewWords = value;
    const waiting = playback && !words.length;
    if (!words.length) selectNarration(value);
    toView = mapReadingWords(words, value);
    fromView = mapReadingWords(value, words);
    restoreView();
    renderSaved();
    if (waiting) beginPlayback(playback, index);
    else rendition?.preload();
  }

  function prepare() {
    if (!snapshot) return;
    const token = ++preparation;
    preparing = true;
    renderSaved();
    surface?.destroy();
    surface = null;
    if (mode === 'reader') {
      surface = readingSurface($('reader'), acceptWords, viewRead, followChanged);
      surface.build();
    } else send({type:'build', token});
  }

  function tick() {
    cancelAnimationFrame(frame);
    if (!playback?.ready || playback.paused) return;
    const time = playback.currentTime;
    const word = wordAtTime(currentWords, time);
    if (word) {
      index = rendition.data.chunks[clip].start + word.index;
      highlight(index);
    } else highlight(-1);
    const updateTime = !position || position.chunk !== clip || Math.abs(position.time - time) >= .1;
    if (updateTime) {
      position = {chunk:clip, time};
      renderReadTime();
    }
    frame = requestAnimationFrame(tick);
  }

  function playbackChanged() {
    renderPlay();
    tick();
  }

  function start(at) {
    reset();
    index = at;
    position = null;
    completed = false;
    playback = createPlayback(speed, playbackChanged, showError);
    renderPlay();
    followNarration();
    highlight(index);
    renderReadTime();
    if (words.length || !preparing) beginPlayback(playback, at);
  }

  // Only the active session may advance the timeline. A seek, voice change
  // or navigation replaces it, even if an old request is still completing.
  async function beginPlayback(session, at) {
    try {
      if (!rendition) throw new Error('This page has no readable text.');
      const source = rendition;
      const registered = !!source.data;
      const {chunks} = await source.register(at);
      const first = chunks.findLastIndex(chunk => chunk.start <= at);
      for (let n = first; n < chunks.length; n++) {
        if (session !== playback) return;
        clip = n;
        if (n !== first) position = {chunk:n, time:0};
        playbackChanged();
        renderReadTime();
        // Registration already prioritized the first clip on a cold start.
        const result = await source.chunk(n, registered || n !== first);
        if (session !== playback) return;
        currentWords = result.words;
        await session.playClip(result, words, source.data.chunks[n], n === first ? at : undefined);
      }
      if (session !== playback) return;
      reset();
      completed = true;
      index = 0;
      renderSaved();
    } catch (error) {
      if (session !== playback) return;
      reset();
      showError(error.message || 'Speech failed. Please retry.');
    }
  }

  $('play').onclick = () => playback ? playback.toggle() : start(index);
  $('generate-speech').onclick = () => rendition?.save();
  $('voice').onchange = () => {
    const resume = Boolean(playback && !playback.paused);
    if (!resume) reset();
    selectNarration(words, speechMode);
    renderSaved();
    if (resume) start(index);
    else rendition?.preload();
  };

  const presets = $('speed-presets');
  function closeSpeeds() {
    presets.hidden = true;
    $('speed').setAttribute('aria-expanded', 'false');
  }

  function setSpeed(value) {
    speed = Math.max(.25, Math.min(3, Math.round(value * 100) / 100));
    $('speed').textContent = `${speed}×`;
    $('speed').setAttribute('aria-label', `Reading speed ${speed}×. Choose a preset`);
    $('slower').disabled = speed <= .25; $('faster').disabled = speed >= 3;
    presets.querySelectorAll('button').forEach(button => button.setAttribute('aria-pressed',String(Number(button.dataset.speed) === speed)));
    if (playback) playback.playbackRate = speed;
    renderReadTime();
  }
  $('slower').onclick = () => setSpeed(speed - .1);
  $('faster').onclick = () => setSpeed(speed + .1);
  $('speed').onclick = () => {
    const open = presets.hidden;
    presets.hidden = !open; $('speed').setAttribute('aria-expanded',String(open));
    if (open) (presets.querySelector('[aria-pressed="true"]') || presets.querySelector('button'))?.focus();
  };
  presets.onclick = event => {
    const button = event.target.closest('[data-speed]');
    if (button) { setSpeed(Number(button.dataset.speed)); closeSpeeds(); $('speed').focus(); }
  };
  document.addEventListener('click', event => { if (!event.target.closest('.speed-picker')) closeSpeeds(); });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !presets.hidden) { closeSpeeds(); $('speed').focus(); } });
  window.addEventListener('blur', closeSpeeds);
  setSpeed(1);

  window.addEventListener('message', event => {
    const data = event.data;
    if (mode !== 'original' || event.source !== $('original').contentWindow || !data?.voicesite) return;
    if (data.type === 'anchor' && data.token === anchorToken) anchorRequest?.(data.anchor);
    if (data.type === 'follow' && typeof data.enabled === 'boolean') followChanged(data.enabled);
    if (data.type === 'ready') prepare();
    if (data.type === 'words' && data.token === preparation && Array.isArray(data.words)) {
      acceptWords(data.words.filter(w => typeof w?.text === 'string' && Number.isInteger(w.sentence)));
    }
    if (data.type === 'read' && Number.isInteger(data.index) && viewWords[data.index]) viewRead(data.index);
  });
  $('original').addEventListener('load', () => { if (mode === 'original') prepare(); });

  function clearView() {
    preparation++;
    surface?.destroy();
    surface = null;
    viewWords = [];
    toView = [];
    fromView = [];
  }

  function setSnapshot(id) {
    reset();
    clearView();
    snapshot = id;
    preparing = false;
    savedAnchor = null;
    index = 0;
    selectNarration([]);
  }

  function setMode(next) {
    clearView();
    mode = next;
    preparing = !!snapshot;
    renderSaved();
    const token = preparation;
    requestAnimationFrame(() => { if (token === preparation) prepare(); });
  }

  return {reset, capturePosition, setSnapshot, setMode};
}
