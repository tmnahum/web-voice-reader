import { readingSurface, readingProgress, formatReadingTime, mapReadingWords } from './reading.js';
import { addLinkEcho } from './link-audio.js';
const $ = id => document.getElementById(id);
async function api(url, body) {
  const response = await fetch(url, body === undefined ? {} : {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || 'Speech request failed. Please retry.');
  return value;
}
// Used when a browser blocks media-element play after the speech request.
function bufferedClip(context, buffer, offset, rate, onended) {
  let source, startedAt;
  const time = () => Math.min(buffer.duration, offset + (source ? (context.currentTime - startedAt) * rate : 0));
  return {
    get currentTime() { return time(); },
    set playbackRate(value) {
      offset = time();
      startedAt = context.currentTime;
      rate = value;
      if (source) source.playbackRate.value = rate;
    },
    play() {
      if (source) return;
      source = context.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = rate;
      source.connect(context.destination);
      source.onended = onended;
      startedAt = context.currentTime;
      source.start(0, offset);
    },
    pause() {
      if (!source) return;
      offset = time();
      source.onended = null;
      source.stop();
      source.disconnect();
      source = null;
    },
  };
}
export function createPlayer() {
  let preparation = 0, preparing = false, waitingForWords = false, position = null, completed = false;
  let snapshot, mode = 'original', surface, words = [], index = 0, generation = 0, context = 0;
  let running = false, paused = false, speed = 1, audio, playbackContext, frame, objectUrl, poll;
  let rendition, loadingRendition, clip = 0, currentWords = [];
  let lastHighlight, saving = false, saveError, pollVersion = 0;
  let following = true, viewWords = [], toView = [], fromView = [], speechMode = mode;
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
    invalidate();
    words = viewWords; speechMode = mode;
    fromView = toView = words.map((_, i) => i);
    start(at);
  }
  function restoreView() {
    const anchor = savedAnchor || (running && following ? {index, top:window.innerHeight * .4} : null);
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
    if (running) highlight(index);
  }
  function followChanged(value) { following = value; $('follow-narration').hidden = !running || following; }
  function followNarration() {
    followChanged(true);
    if (mode === 'reader') surface?.setFollowing(true);
    else $('original').contentWindow?.postMessage({voicesite:true,type:'follow',enabled:true}, '*');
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
    else $('original').contentWindow?.postMessage({voicesite:true,type:'highlight',index:i,mode:'word'}, '*');
  }
  function button() {
    const play = $('play');
    const active = running && !paused;
    play.textContent = active ? (audio ? 'Ⅱ Pause' : 'Pause') : '▶ Play';
    play.setAttribute('aria-label', active ? 'Pause reading' : 'Read aloud');
    play.title = active ? 'Pause reading' : 'Read aloud from here. Audio is generated as you listen.';
    play.setAttribute('aria-busy', String(active && !audio));
  }
  function renderReadTime() {
    const estimate = $('read-time');
    if (!words.length) {
      estimate.textContent = '0:00 / --:--';
      estimate.title = 'Preparing audio timeline';
      return;
    }
    const progress = readingProgress(words.length, rendition?.chunks, index, position, completed);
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
    const {status, fullGeneration, ready, total, error} = rendition || {};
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
  function watchSaved() {
    clearTimeout(poll);
    const version = ++pollVersion;
    if (!rendition || rendition.status === 'complete' || saving) return;
    const id = rendition.id, token = context;
    poll = setTimeout(async () => {
      try {
        const value = await api(`/api/speech-renditions/${id}`);
        if (version !== pollVersion || token !== context || rendition?.id !== id) return;
        rendition = value; renderSaved();
        if (value.status === 'generating') watchSaved();
      } catch { if (version === pollVersion && token === context) watchSaved(); }
    }, 1500);
  }
  async function ensure(playbackWord) {
    if (rendition) return rendition;
    if (preparing && !words.length) throw new Error('Page text is loading. Please try again shortly.');
    if (!snapshot || !words.length) throw new Error('Page is loading. Please try again shortly.');
    if (!loadingRendition || playbackWord !== undefined) {
      const token = context;
      const request = api(`/api/snapshots/${encodeURIComponent(snapshot)}/speech-renditions`, {voice:$('voice').value,view:speechMode,words,playbackWord}).then(value => {
        if (token !== context) throw new Error('Reading view changed.');
        if (request === loadingRendition) { rendition = value; renderSaved(); watchSaved(); }
        return value;
      }).finally(() => { if (request === loadingRendition) loadingRendition = null; });
      loadingRendition = request;
    }
    return loadingRendition;
  }
  function reset() {
    closeSpeeds(); generation++; audio?.pause(); audio = null;
    if (playbackContext) { playbackContext.close().catch(() => {}); playbackContext = null; }
    cancelAnimationFrame(frame);
    if (objectUrl) URL.revokeObjectURL(objectUrl); objectUrl = null;
    waitingForWords = running = paused = false; highlight(-1); button(); followChanged(true);
  }
  function invalidate() { saving = false; saveError = null; position = null; completed = false; context++; rendition = loadingRendition = null; clearTimeout(poll); }
  function acceptWords(value) {
    preparing = false;
    lastHighlight = undefined;
    viewWords = value;
    if (!words.length) { words = value; speechMode = mode; }
    toView = mapReadingWords(words, value);
    fromView = mapReadingWords(value, words);
    restoreView(); renderSaved();
    const token = context;
    if (waitingForWords) {
      waitingForWords = false;
      if (words.length) beginPlayback(index, generation);
      else { reset(); showError('This page has no readable text.'); }
    } else if (words.length) ensure().catch(error => { if (token === context) showError(error.message); });
  }
  function prepare() {
    if (!snapshot) return;
    const token = ++preparation;
    preparing = true; renderSaved();
    surface?.destroy(); surface = null;
    if (mode === 'reader') {
      surface = readingSurface($('reader'), acceptWords, viewRead, followChanged);
      surface.build();
    } else $('original').contentWindow?.postMessage({voicesite:true,type:'build',token}, '*');
  }
  function tick() {
    cancelAnimationFrame(frame);
    if (!audio || !running || paused) return;
    // Sample the media clock once. A seek or a slow frame may skip several words.
    const time = audio.currentTime;
    let low = 0, high = currentWords.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (currentWords[mid].start <= time) low = mid + 1;
      else high = mid;
    }
    const word = currentWords[low - 1];
    if (word && time < word.end) {
      index = rendition.chunks[clip].start + word.index;
      highlight(index);
    } else highlight(-1);
    const updateTime = !position || position.chunk !== clip || Math.abs(position.time - time) >= .1;
    if (updateTime) {
      position = {chunk:clip, time};
      renderReadTime();
    }
    frame = requestAnimationFrame(tick);
  }
  async function playChunk(n, token, seekIndex, prioritize = true) {
    if (token !== generation) return;
    if (n >= rendition.chunks.length) { reset(); completed = true; index = 0; renderSaved(); watchSaved(); return; }
    audio?.pause(); audio = null;
    button();
    clip = n;
    if (seekIndex === undefined) position = {chunk:n, time:0};
    renderReadTime();
    try {
      const result = await api(`/api/speech-renditions/${rendition.id}/chunks/${n}`, {playback:prioritize});
      if (token !== generation) return;
      rendition.chunks[n].ready = true;
      if (Number.isFinite(result.duration)) rendition.chunks[n].duration = result.duration;
      audio?.pause();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      const bytes = Uint8Array.from(atob(result.audio), c => c.charCodeAt(0));
      const wav = new Blob([addLinkEcho(bytes, result.words, words, rendition.chunks[n].start)], {type:'audio/wav'});
      objectUrl = URL.createObjectURL(wav);
      const nextAudio = new Audio(); audio = nextAudio; currentWords = result.words;
      const syncPlayback = () => {
        // End-of-clip pauses must not prevent the next chunk from playing.
        if (token !== generation || audio !== nextAudio || nextAudio.ended) return;
        paused = nextAudio.paused;
        button(); tick();
      };
      await new Promise((resolve,reject) => { nextAudio.onloadedmetadata = resolve; nextAudio.onerror = () => reject(new Error('Saved audio could not load. Please retry.')); nextAudio.src = objectUrl; });
      if (token !== generation) return;
      nextAudio.onplay = syncPlayback;
      nextAudio.onpause = syncPlayback;
      rendition.chunks[n].duration = audio.duration;
      audio.playbackRate = speed;
      if (seekIndex !== undefined) {
        const local = seekIndex - rendition.chunks[n].start;
        const timing = result.words.find(w => w.index >= local);
        if (timing) audio.currentTime = timing.start;
      }
      audio.onended = () => {
        if (token !== generation || clip !== n) return;
        cancelAnimationFrame(frame);
        playChunk(n + 1,token);
      };
      audio.onerror = () => { if (token === generation) { reset(); showError('Audio could not play. Press Play to retry.'); } };
      if (!paused) {
        try { await audio.play(); }
        catch (error) {
          if (token !== generation) return;
          if (error.name === 'NotAllowedError' && playbackContext?.state === 'running') {
            // Keep pause/resume clicks as intent while the buffer is decoding.
            audio = null;
            const ctx = playbackContext;
            const buffer = await ctx.decodeAudioData(await wav.arrayBuffer());
            if (token !== generation) return;
            audio = bufferedClip(ctx, buffer, nextAudio.currentTime, speed, nextAudio.onended);
            if (!paused) await audio.play();
          } else {
            paused = true; button(); showError('Press Play to play saved audio');
          }
        }
      }
      if (token !== generation) return;
      button(); tick(); watchSaved();
    } catch (error) {
      if (token !== generation) return;
      reset(); showError(error.message || 'Speech failed. Please retry.');
    }
  }
  async function start(at = 0) {
    reset();
    // Firefox can require a fresh gesture after slow speech generation.
    // Unlock Web Audio while the initiating click is still active.
    if (window.AudioContext) {
      try {
        playbackContext = new window.AudioContext();
        playbackContext.resume().catch(() => {});
      } catch { /* Native media playback remains available. */ }
    }
    completed = false; position = null; index = at; running = true; button(); followNarration(); highlight(at); renderReadTime();
    if (!words.length && preparing) { waitingForWords = true; return; }
    await beginPlayback(at, generation);
  }
  async function beginPlayback(at, token) {
    try {
      const registered = !!rendition;
      if (!registered) await ensure(at);
      if (token !== generation) return;
      let n = rendition.chunks.findIndex((c,i,all) => c.start <= at && (!all[i + 1] || all[i + 1].start > at));
      if (n < 0) n = 0;
      await playChunk(n,token,at,registered);
    } catch (error) { if (token === generation) { reset(); showError(error.message); } }
  }
  $('play').onclick = async () => {
    if (!running) { start(index); return; }
    paused = !paused; button();
    const token = generation;
    if (paused) { audio?.pause(); cancelAnimationFrame(frame); }
    else if (audio) {
      try { await audio.play(); if (token === generation) tick(); }
      catch { if (token === generation) { paused = true; button(); showError('Press Play to resume audio.'); } }
    }
  };
  $('generate-speech').onclick = async () => {
    const token = context;
    if (saving) return;
    saving = true; saveError = null;
    pollVersion++; clearTimeout(poll);
    renderSaved();
    try {
      const saved = await ensure();
      if (token !== context) return;
      const value = await api(`/api/speech-renditions/${saved.id}/generate`, {});
      if (token !== context) return;
      rendition = value;
    } catch (error) {
      if (token === context) { saveError = error.message; showError(error.message); }
    } finally {
      if (token === context) { saving = false; renderSaved(); watchSaved(); }
    }
  };
  $('voice').onchange = () => {
    const resume = running && !paused;
    reset(); invalidate();
    renderSaved();
    if (resume) start(index); else { const token = context; ensure().catch(error => { if (token === context) showError(error.message); }); }
  };
  function closeSpeeds() { $('speed-presets').hidden = true; $('speed').setAttribute('aria-expanded','false'); }
  function setSpeed(value) {
    speed = Math.max(.25, Math.min(3, Math.round(value * 100) / 100));
    $('speed').textContent = `${speed}×`;
    $('speed').setAttribute('aria-label', `Reading speed ${speed}×. Choose a preset`);
    $('slower').disabled = speed <= .25; $('faster').disabled = speed >= 3;
    $('speed-presets').querySelectorAll('button').forEach(button => button.setAttribute('aria-pressed',String(Number(button.dataset.speed) === speed)));
    if (audio) audio.playbackRate = speed;
    renderReadTime();
  }
  $('slower').onclick = () => setSpeed(speed - .1);
  $('faster').onclick = () => setSpeed(speed + .1);
  $('speed').onclick = () => {
    const open = $('speed-presets').hidden;
    $('speed-presets').hidden = !open; $('speed').setAttribute('aria-expanded',String(open));
    if (open) ($('speed-presets').querySelector('[aria-pressed="true"]') || $('speed-presets').querySelector('button')).focus();
  };
  $('speed-presets').onclick = event => {
    const button = event.target.closest('[data-speed]');
    if (button) { setSpeed(Number(button.dataset.speed)); closeSpeeds(); $('speed').focus(); }
  };
  document.addEventListener('click', event => { if (!event.target.closest('.speed-picker')) closeSpeeds(); });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !$('speed-presets').hidden) { closeSpeeds(); $('speed').focus(); } });
  window.addEventListener('blur', closeSpeeds);
  setSpeed(1);
  window.addEventListener('message', event => {
    if (event.source !== $('original').contentWindow || !event.data?.voicesite || mode !== 'original') return;
    if (event.data.type === 'anchor' && event.data.token === anchorToken) anchorRequest?.(event.data.anchor);
    if (event.data.type === 'follow' && typeof event.data.enabled === 'boolean') followChanged(event.data.enabled);
    if (event.data.type === 'ready') prepare();
    if (event.data.type === 'words' && event.data.token === preparation && Array.isArray(event.data.words)) acceptWords(event.data.words.filter(w => typeof w.text === 'string' && Number.isInteger(w.sentence)));
    if (event.data.type === 'read' && Number.isInteger(event.data.index) && viewWords[event.data.index]) viewRead(event.data.index);
  });
  $('original').addEventListener('load', () => { if (mode === 'original') prepare(); });
  return {reset, capturePosition, setSnapshot(id) {
    preparation++; preparing = false; snapshot = id; words = []; viewWords = []; toView = []; fromView = [];
    savedAnchor = null; index = 0; surface?.destroy(); surface = null; invalidate();
  }, setMode(next) {
    preparation++; preparing = !!snapshot; mode = next;
    surface?.destroy(); surface = null;
    viewWords = []; toView = []; fromView = [];
    renderSaved(); requestAnimationFrame(prepare);
  }};
}
