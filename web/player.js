import { readingSurface, readingProgress, formatReadingTime, mapReadingWords } from './reading.js';
import { addLinkEcho } from './link-audio.js';
const $ = id => document.getElementById(id);
async function api(url, body) {
  const response = await fetch(url, body === undefined ? {} : {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || 'Speech request failed. Please retry.');
  return value;
}
export function createPlayer() {
  let preparation = 0, preparing = false, position = null, completed = false;
  let snapshot, mode = 'original', surface, words = [], index = 0, generation = 0, context = 0;
  let running = false, paused = false, speed = 1, audio, frame, objectUrl, poll;
  let rendition, loadingRendition, clip = 0, currentWords = [], pending = new Map();
  let following = true, viewWords = [], toView = [], fromView = [], speechMode = mode;
  let queuedImages = null, imageProgress = '', enrichedBuild = false, enriched = null;
  let imageCache = Object.create(null);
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
  function viewRead(at) { const mapped = fromView[at]; if (mapped >= 0) start(mapped); }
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
    $('generate-speech').textContent = 'Retry speech';
    $('generate-speech').disabled = false;
    $('generate-speech').title = text;
    $('toast').textContent = text; $('toast').classList.add('visible');
    setTimeout(() => $('toast').classList.remove('visible'), 4000);
  }
  function highlight(i) {
    i = i < 0 ? -1 : (toView[i] ?? -1);
    if (mode === 'reader') surface?.highlight(i, 'word');
    else $('original').contentWindow?.postMessage({voicesite:true,type:'highlight',index:i,mode:'word'}, '*');
  }
  function button() { $('play').textContent = running && !paused ? 'Ⅱ' : '▶'; $('play').setAttribute('aria-label', running && !paused ? 'Pause reading' : 'Read aloud'); }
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
    estimate.title = progress.estimated
      ? 'Audio position / estimated total. Ungenerated chunks use 180 words per minute; earlier estimates may also affect the position.'
      : 'Audio position / total duration';
  }

  function renderSaved() {
    renderReadTime();
    $('play').disabled = preparing && !words.length;
    if (imageProgress) { $('generate-speech').disabled = true; $('generate-speech').textContent = imageProgress; $('generate-speech').setAttribute('aria-busy', 'true'); return; }
    if (preparing) { $('generate-speech').disabled = true; $('generate-speech').textContent = 'Loading page text…'; $('generate-speech').setAttribute('aria-busy', 'true'); return; }
    if (speechMode === mode && queuedImages?.length && rendition?.status === 'complete') {
      const urls = queuedImages;
      queuedImages = null;
      prepareImages(urls, preparation);
      return;
    }
    const state = rendition?.status;
    $('generate-speech').disabled = !words.length || rendition?.fullGeneration && state === 'generating' || state === 'complete';
    $('generate-speech').textContent = state === 'complete' ? '✓ Speech saved' : state === 'generating' ? `Saving ${rendition.ready}/${rendition.total}` : state === 'error' ? 'Retry generation' : rendition?.ready ? `Generate speech · ${rendition.ready}/${rendition.total}` : 'Generate speech';
    $('generate-speech').title = state === 'complete' ? 'Saved on the server for this page version and voice' : rendition?.error || 'Generate and save the entire page in this voice';
    $('generate-speech').setAttribute('aria-busy', String(state === 'generating'));
  }
  function watchSaved() {
    clearTimeout(poll);
    if (!rendition) return;
    const id = rendition.id, token = context;
    poll = setTimeout(async () => {
      try {
        const value = await api(`/api/speech-renditions/${id}`);
        if (token !== context || rendition?.id !== id) return;
        rendition = value; renderSaved();
        if (value.status === 'generating' || running) watchSaved();
      } catch { if (token === context) watchSaved(); }
    }, 1500);
  }
  async function ensure() {
    if (rendition) return rendition;
    if (preparing && !words.length) throw new Error('Page text is loading. Please try again shortly.');
    if (!snapshot || !words.length) throw new Error('Page is loading. Please try again shortly.');
    if (!loadingRendition) {
      const token = context;
      loadingRendition = api(`/api/snapshots/${encodeURIComponent(snapshot)}/speech-renditions`, {voice:$('voice').value,view:speechMode,words}).then(value => {
        if (token !== context) throw new Error('Reading view changed.');
        rendition = value; renderSaved(); watchSaved(); return value;
      }).finally(() => { if (token === context) loadingRendition = null; });
    }
    return loadingRendition;
  }
  function reset() {
    closeSpeeds(); generation++; audio?.pause(); audio = null; cancelAnimationFrame(frame); clearTimeout(poll);
    if (objectUrl) URL.revokeObjectURL(objectUrl); objectUrl = null;
    running = paused = false; pending.clear(); highlight(-1); button(); followChanged(true);
  }
  function invalidate() { position = null; completed = false; context++; rendition = loadingRendition = null; clearTimeout(poll); pending.clear(); }
  function acceptWords(value) {
    preparing = false;
    viewWords = value;
    if (enrichedBuild) {
      enrichedBuild = false;
      if (value.length && speechMode === mode) {
        enriched = {words:value, mode};
        if (!running) activateEnriched();
      }
    }
    if (!value.length && !words.length && queuedImages?.length) {
      const urls = queuedImages;
      queuedImages = null;
      speechMode = mode;
      prepareImages(urls, preparation);
      return;
    }
    if (!words.length) { words = value; speechMode = mode; }
    toView = mapReadingWords(words, value);
    fromView = mapReadingWords(value, words);
    restoreView(); renderSaved();
    const token = context;
    if (words.length) ensure().catch(error => { if (token === context) showError(error.message); });
  }
  function activateEnriched() {
    if (!enriched) return;
    const next = enriched;
    enriched = null;
    index = Math.max(0, mapReadingWords(words, next.words)[index] ?? 0);
    invalidate();
    words = next.words;
    speechMode = next.mode;
    toView = mapReadingWords(words, viewWords);
    fromView = mapReadingWords(viewWords, words);
    const token = context;
    ensure().then(async saved => {
      if (token !== context || saved.status === 'complete') return;
      const value = await api(`/api/speech-renditions/${saved.id}/generate`, {});
      if (token === context) { rendition = value; renderSaved(); watchSaved(); }
    }).catch(error => { if (token === context) showError(error.message); });
  }
  async function prepareImages(urls, token) {
    if (token !== preparation) return;
    const page = snapshot, imageText = Object.create(null);
    let failed = 0, cursor = 0;
    imageProgress = `Reading images 0/${urls.length}…`; renderSaved();
    // Bound browser concurrency; the server serializes local inference.
    await Promise.all(Array.from({length:2}, async () => {
      while (cursor < urls.length && token === preparation) {
        const url = urls[cursor++];
        if (Object.hasOwn(imageCache, url)) { imageText[url] = imageCache[url]; continue; }
        try {
          const result = await api(`/api/snapshots/${encodeURIComponent(page)}/image-reading`, {url});
          imageText[url] = result;
          if (page === snapshot) imageCache[url] = result;
        } catch { failed++; imageText[url] = 'Image description unavailable.'; }
        if (token === preparation) { imageProgress = `Reading images ${Object.keys(imageText).length}/${urls.length}…`; renderSaved(); }
      }
    }));
    if (token !== preparation) return;
    imageProgress = ''; enrichedBuild = true; preparing = false;
    if (mode === 'reader') surface?.build(imageText);
    else $('original').contentWindow?.postMessage({voicesite:true,type:'build',imageText,token}, '*');
    renderSaved();
    if (failed) {
      $('toast').textContent = `${failed} image${failed === 1 ? '' : 's'} could not be read. Text playback is available; switch views to retry.`;
      $('toast').classList.add('visible');
      setTimeout(() => $('toast').classList.remove('visible'), 6000);
    }
  }
  function prepare() {
    if (!snapshot) return;
    const token = ++preparation;
    queuedImages = null; imageProgress = ''; enrichedBuild = false; preparing = true; renderSaved();
    surface?.destroy(); surface = null;
    if (mode === 'reader') {
      surface = readingSurface($('reader'), acceptWords, viewRead, followChanged);
      queuedImages = surface.images();
      surface.build();
    } else $('original').contentWindow?.postMessage({voicesite:true,type:'images',token}, '*');
  }
  function request(n) {
    if (n >= rendition.chunks.length || pending.has(n)) return;
    const promise = api(`/api/speech-renditions/${rendition.id}/chunks/${n}`, {});
    promise.catch(() => {}); pending.set(n,promise);
  }
  function tick() {
    if (!audio || !running) return;
    const word = currentWords.find(w => audio.currentTime >= w.start && audio.currentTime < w.end);
    if (word) { index = rendition.chunks[clip].start + word.index; highlight(index); }
    else if (!paused) highlight(-1);
    position = {chunk:clip, time:audio.currentTime};
    renderReadTime();
    frame = requestAnimationFrame(tick);
  }
  async function playChunk(n, token, seekIndex) {
    if (token !== generation) return;
    if (n >= rendition.chunks.length) { reset(); activateEnriched(); completed = true; index = 0; renderSaved(); watchSaved(); return; }
    audio?.pause(); audio = null;
    clip = n;
    if (seekIndex === undefined) position = {chunk:n, time:0};
    renderReadTime();
    try {
      {
        if (!rendition.chunks[n].ready) {
          $('generate-speech').textContent = `Saving ${rendition.ready}/${rendition.total}`;
          $('generate-speech').setAttribute('aria-busy','true');
        }
        const value = await api(`/api/speech-renditions/${rendition.id}/prioritize`, {index:n});
        if (token !== generation) return;
        rendition = value; renderSaved(); watchSaved();
      }
      request(n); request(n + 1); request(n + 2);
      const result = await pending.get(n);
      if (token !== generation) return;
      pending.delete(n); rendition.chunks[n].ready = true;
      if (Number.isFinite(result.duration)) rendition.chunks[n].duration = result.duration;
      audio?.pause();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      const bytes = Uint8Array.from(atob(result.audio), c => c.charCodeAt(0));
      objectUrl = URL.createObjectURL(new Blob([addLinkEcho(bytes, result.words, words, rendition.chunks[n].start)], {type:'audio/wav'}));
      const nextAudio = new Audio(); audio = nextAudio; currentWords = result.words;
      const syncPlayback = () => {
        // End-of-clip pauses must not prevent the next chunk from playing.
        if (token !== generation || audio !== nextAudio || nextAudio.ended) return;
        paused = nextAudio.paused;
        button();
      };
      nextAudio.onplay = syncPlayback;
      nextAudio.onpause = syncPlayback;
      await new Promise((resolve,reject) => { nextAudio.onloadedmetadata = resolve; nextAudio.onerror = () => reject(new Error('Saved audio could not load. Please retry.')); nextAudio.src = objectUrl; });
      if (token !== generation) return;
      rendition.chunks[n].duration = audio.duration;
      audio.playbackRate = speed;
      if (seekIndex !== undefined) {
        const local = seekIndex - rendition.chunks[n].start;
        const timing = result.words.find(w => w.index >= local);
        if (timing) audio.currentTime = timing.start;
      }
      audio.onended = () => { cancelAnimationFrame(frame); playChunk(n + 1,token); };
      audio.onerror = () => { if (token === generation) { reset(); showError('Audio could not play. Press Read to retry.'); } };
      if (!paused) {
        try { await audio.play(); }
        catch { if (token !== generation) return; paused = true; button(); showError('Press Read to play saved audio'); }
      }
      if (token !== generation) return;
      cancelAnimationFrame(frame); tick(); watchSaved();
    } catch (error) {
      if (token !== generation) return;
      reset(); showError(error.message || 'Speech failed. Please retry.');
    }
  }
  async function start(at = 0) {
    reset();
    completed = false; position = null; index = at; running = true; button(); followNarration(); highlight(at); renderReadTime();
    const token = generation;
    try {
      await ensure();
      if (token !== generation) return;
      let n = rendition.chunks.findIndex((c,i,all) => c.start <= at && (!all[i + 1] || all[i + 1].start > at));
      if (n < 0) n = 0;
      await playChunk(n,token,at);
    } catch (error) { if (token === generation) { reset(); showError(error.message); } }
  }
  $('play').onclick = async () => {
    if (!running) { start(index); return; }
    paused = !paused; button();
    if (paused) { audio?.pause(); }
    else if (audio?.src) { try { await audio.play(); } catch { paused = true; button(); showError('Press Read to resume audio.'); } }
  };
  $('generate-speech').onclick = async () => {
    const token = context;
    $('generate-speech').disabled = true;
    try {
      const saved = await ensure();
      if (token !== context) return;
      const value = await api(`/api/speech-renditions/${saved.id}/generate`, {});
      if (token !== context) return;
      rendition = value; renderSaved(); watchSaved();
    } catch (error) { if (token === context) { renderSaved(); showError(error.message); } }
  };
  $('voice').onchange = () => {
    const resume = running && !paused;
    reset(); invalidate();
    if (imageProgress || enrichedBuild) prepare();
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
    if (event.data.type === 'images' && event.data.token === preparation && Array.isArray(event.data.urls)) {
      queuedImages = [...new Set(event.data.urls.filter(url => typeof url === 'string'))];
      send({type:'build', token:preparation});
    }
    if (event.data.type === 'words' && event.data.token === preparation && Array.isArray(event.data.words)) acceptWords(event.data.words.filter(w => typeof w.text === 'string' && Number.isInteger(w.sentence)));
    if (event.data.type === 'read' && Number.isInteger(event.data.index) && viewWords[event.data.index]) viewRead(event.data.index);
  });
  $('original').addEventListener('load', () => { if (mode === 'original') prepare(); });
  return {reset, capturePosition, setSnapshot(id) {
    preparation++; queuedImages = null; enrichedBuild = false; imageProgress = ''; preparing = false; snapshot = id; enriched = null; words = []; viewWords = []; toView = []; fromView = [];
    savedAnchor = null; imageCache = Object.create(null); index = 0; surface?.destroy(); surface = null; invalidate();
  }, setMode(next) {
    preparation++; queuedImages = null; enrichedBuild = false; imageProgress = ''; preparing = false; mode = next;
    surface?.destroy(); surface = null;
    viewWords = []; toView = []; fromView = [];
    renderSaved(); requestAnimationFrame(prepare);
  }};
}
