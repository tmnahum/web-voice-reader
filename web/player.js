import { readingSurface, wordAtTime, readingProgress, seekPoint, formatReadingTime, mapReadingWords } from './reading.js';
import { footnoteIndex, narrationSequence } from './footnotes.js';
import { createPlayback } from './playback.js';
import { createRendition } from './rendition.js';
import { createMediaControls } from './media-session.js';
import { notify, preference, setPreference } from './common.js';

const $ = id => document.getElementById(id);

export function createPlayer(openReader, saveProgress = () => {}) {
  // Narration stays fixed across view switches. Only the word mapping changes.
  let snapshot, rendition, words = [], speechMode = 'original';
  // Surface indices include notes so highlights, clicks and bookmarks remain
  // stable when the audio sequence omits them.
  let sourceWords = [], sequence;
  const readFootnotes = $('read-footnotes');
  readFootnotes.checked = preference('readFootnotes') === 'true';
  let mode = 'original', surface, preparation = 0, preparing = false;
  let tooLong = false, viewWords = [], toView = [], fromView = [], lastHighlight, following = true;
  let playback, frame, speed = 1, index = 0, clip = 0, currentWords = [];
  let position = null, completed = false;
  let savedAnchor = null, anchorRequest = null, anchorToken = 0;
  let loadingTimer, pendingSeek, scrubbing = false;
  let bookmark, lastSavedWord = -1, lastSavedView, lastSavedTime = 0, hasPosition = false;
  function rememberPosition() {
    if (!snapshot || !words.length || !hasPosition || (index === lastSavedWord && mode === lastSavedView)) return;
    lastSavedWord = index;
    lastSavedView = mode;
    lastSavedTime = Date.now();
    const at = sequence.toSource[index];
    const point = mode !== speechMode && toView[at] >= 0
      ? {view:mode,index:toView[at],length:viewWords.length}
      : {view:speechMode,index:at,length:sourceWords.length};
    saveProgress(snapshot,index > 0 && !completed ? point : null);
  }
  function prepareMissingOriginal() {
    if (mode === 'original' && !preparing && !tooLong && !viewWords.length) prepare();
  }
  function resumeHighlight() {
    if (!snapshot || document.hidden) return;
    prepareMissingOriginal();
    // The tab can be frozen between audio events. Re-read the current clock
    // and replace any suspended animation frame without touching playback.
    if (playback?.ready && !playback.paused) {
      lastHighlight = undefined;
      tick();
    }
  }
  window.addEventListener('pagehide',rememberPosition);
  window.addEventListener('pageshow',event => { if (event.persisted) resumeHighlight(); });
  document.addEventListener('visibilitychange',() => {
    if (document.hidden) rememberPosition();
    else resumeHighlight();
  });
  function startOver() {
    const playing = playback && !playback.paused;
    reset();
    index = 0;
    position = pendingSeek = null;
    completed = false;
    rememberPosition();
    if (mode === 'reader') surface?.restore({atTop:true});
    else send({type:'restore',anchor:{atTop:true}});
    if (playing) start(0);
    else renderSaved();
  }
  const seek = $('seek');
  const voice = $('voice');
  function mediaSeek(seconds) {
    if (!seek || seek.disabled || !Number.isFinite(seconds)) return;
    seek.value = seconds;
    seek.onchange();
  }
  const media = createMediaControls({
    play:() => { if (!playback || playback.paused) $('play').click(); },
    pause:() => { if (playback && !playback.paused) playback.toggle(); },
    stop:() => { rememberPosition(); reset(); },
    seekto:({seekTime}) => mediaSeek(seekTime),
    seekbackward:({seekOffset = 10}) => mediaSeek(Number(seek.value) - seekOffset),
    seekforward:({seekOffset = 10}) => mediaSeek(Number(seek.value) + seekOffset),
  });
  const savedVoice = preference('voice');
  if ([...voice.options || []].some(item => item.value === savedVoice)) voice.value = savedVoice;
  const send = data => $('original').contentWindow?.postMessage({voicesite:true,...data}, '*');

  function mappedAnchor(anchor) {
    if (!anchor) return null;
    if (anchor.atTop) return {index:0, atTop:true, top:0};
    if (!Number.isInteger(anchor.index) || anchor.index < 0 || !Number.isFinite(anchor.top)) return null;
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
    if (viewWords[at].footnote && !readFootnotes.checked) {
      notify('Turn on Read footnotes in Reading settings to hear this note.');
      return;
    }
    pendingSeek = null;
    const spoken = sequence.fromSource[fromView[at]];
    if (spoken >= 0) return start(spoken);
    // A word exclusive to the displayed view needs that view's rendition.
    selectNarration(viewWords);
    mapView();
    start(sequence.fromSource[at]);
  }

  function restoreView() {
    const anchor = savedAnchor || (playback && following ? {index:sequence.toSource[index], top:window.innerHeight * .4} : null);
    savedAnchor = null;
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
    if (playback || pendingSeek != null) highlight(index);
  }

  function followChanged(value) {
    following = value;
    $('follow-narration').hidden = following || (!playback && pendingSeek == null);
  }

  function followNarration(enabled = true) {
    followChanged(enabled);
    if (mode === 'reader') surface?.setFollowing(enabled);
    else send({type:'follow', enabled});
  }
  $('follow-narration').onclick = () => {
    // The audio can outlive both the animation loop and the page's word ranges.
    tick(true);
    followNarration();
  };
  const showError = text => notify(text);

  function highlight(i, rebuild = false) {
    i = i < 0 ? -1 : (toView[sequence.toSource[i]] ?? -1);
    if (!rebuild && i === lastHighlight) return;
    lastHighlight = i;
    if (mode === 'reader') surface?.highlight(i, 'word', rebuild);
    else send({type:'highlight', index:i, mode:'word', rebuild});
  }

  function renderPlay() {
    const play = $('play');
    const active = Boolean(playback && !playback.paused);
    const waiting = active && !playback.ready;
    media.playing(active);
    play.querySelector('span').textContent = waiting ? 'Generating…' : active ? 'Pause' : 'Play';
    play.toggleAttribute('data-playing', active);
    play.setAttribute('aria-label', waiting ? 'Generating audio. Pause reading' : active ? 'Pause reading' : 'Play narration');
    play.title = active ? 'Pause reading' : 'Read aloud from here. Audio is generated as you listen.';
    play.setAttribute('aria-busy', String(waiting));
  }

  function renderReadTime() {
    const estimate = $('read-time');
    if (scrubbing) return;
    if (!words.length) {
      if (seek) {
        seek.disabled = true;
        seek.value = 0;
        seek.style.setProperty('--played', '0%');
      }
      estimate.textContent = '0:00 / --:--';
      estimate.title = 'Preparing audio timeline';
      return;
    }
    const progress = readingProgress(words.length, rendition?.data?.chunks, index, position, completed);
    media.position(progress,speed);
    if (seek) {
      seek.max = Math.max(.1,progress.total);
      seek.value = progress.current;
      seek.disabled = preparing || !progress.total || !rendition?.data?.chunks?.length;
      seek.style.setProperty('--played', 100 * progress.current / (progress.total || 1) + '%');
      seek.setAttribute('aria-valuetext', formatReadingTime(progress.current) + ' of ' + formatReadingTime(progress.total));
    }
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
    else if (!words.length) save.textContent = tooLong ? 'Text too long' : 'No readable text';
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
    sourceWords = value;
    sequence = narrationSequence(value,readFootnotes.checked);
    words = sequence.words;
    speechMode = view;
    position = null;
    pendingSeek = null;
    completed = false;
    rendition = words.length ? createRendition({
      snapshot, voice: $('voice').value, view: speechMode, words,
    }, renderSaved, showError) : null;
  }

  function mapView() {
    // View changes must also map notes that the listener is reading silently.
    toView = mapReadingWords(sourceWords,viewWords);
    fromView = sourceWords === viewWords ? toView : mapReadingWords(viewWords,sourceWords);
  }

  function reset(keepControls = false) {
    if (!keepControls) media.clear();
    closeSpeeds();
    playback?.close();
    playback = null;
    scrubbing = false;
    cancelAnimationFrame(frame);
    highlight(-1);
    renderPlay();
    followChanged(true);
  }

  function acceptWords(value,limited = false) {
    tooLong = limited;
    clearTimeout(loadingTimer);
    preparing = false;
    lastHighlight = undefined;
    viewWords = value;
    const waiting = playback && !words.length;
    if (!words.length || (!playback && !position && !index && !rendition?.saving && !rendition?.data?.fullGeneration && value.length && mode !== speechMode)) {
      selectNarration(value);
    }
    if (bookmark && value.length) {
      if (bookmark.view === mode && bookmark.length === value.length) {
        index = lastSavedWord = Math.min(sequence.nextSpoken(bookmark.index),Math.max(0,words.length - 1));
        lastSavedView = mode;
        hasPosition = true;
        savedAnchor = {index:sequence.toSource[index],top:window.innerHeight*.4};
        if (!waiting) notify('Your listening position is saved.',{label:'Start over',run:startOver});
      }
      bookmark = null;
    }
    mapView();
    restoreView();
    renderSaved();
    if (waiting && !words.length && mode === 'original' && openReader) return openReader();
    if (limited && !words.length) {
      if (waiting) reset();
      notify('Narration supports up to 100,000 words per view.' + (mode === 'original' ? ' Try Reader for just the article.' : ''));
      return;
    }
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
      surface = readingSurface($('reader'), acceptWords, viewRead, followChanged, 100_000, footnoteIndex);
      surface.build();
    } else {
      clearTimeout(loadingTimer);
      loadingTimer = setTimeout(() => {
        if (preparation !== token || !preparing) return;
        preparing = false;
        renderSaved();
        if (!words.length && playback && openReader) openReader();
        else if (!words.length) notify('Text is unavailable in this layout. Try Reader.');
      }, 10_000);
      send({type:'build', token});
    }
  }

  function tick(rebuild = false) {
    cancelAnimationFrame(frame);
    if (!playback?.ready) {
      if (rebuild) highlight(index, true);
      return;
    }
    if (playback.paused && !rebuild) return;
    const time = playback.currentTime;
    const word = wordAtTime(currentWords, time);
    if (word) {
      index = rendition.data.chunks[clip].start + word.index;
      hasPosition = true;
      if (Date.now()-lastSavedTime >= 15_000) rememberPosition();
    }
    // Between timed words, Follow can still return to the last spoken word.
    highlight(word || rebuild ? index : -1, rebuild);
    const updateTime = !position || position.chunk !== clip || Math.abs(position.time - time) >= .1;
    if (updateTime) {
      position = {chunk:clip, time};
      renderReadTime();
    }
    if (!playback.paused) frame = requestAnimationFrame(() => tick());
  }

  function playbackChanged() {
    if (playback?.paused) rememberPosition();
    renderPlay();
    renderReadTime();
    tick();
  }

  function start(at, fraction, follow = true) {
    reset(true);
    media.connect($('header-title').textContent || document.title, voice.selectedOptions[0]?.textContent || 'Narration');
    index = at;
    if (!Number.isFinite(fraction)) position = null;
    pendingSeek = null;
    completed = false;
    playback = createPlayback(speed, playbackChanged, showError);
    renderPlay();
    followNarration(follow);
    highlight(index);
    renderReadTime();
    if (words.length || !preparing) beginPlayback(playback, at, fraction);
  }

  // Only the active session may advance the timeline. A seek, voice change
  // or navigation replaces it, even if an old request is still completing.
  async function beginPlayback(session, at, fraction) {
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
        const result = await source.chunk(n, registered || n !== first, session.signal);
        if (session !== playback) return;
        currentWords = result.words;
        await session.playClip(result, words, source.data.chunks[n], n === first ? at : undefined, n === first ? fraction : undefined);
      }
      if (session !== playback) return;
      reset();
      completed = true;
      index = 0;
      rememberPosition();
      renderSaved();
    } catch (error) {
      if (session !== playback) return;
      reset();
      showError(error.message || 'Speech failed. Please retry.');
    }
  }

  if (seek) {
    seek.oninput = () => {
      scrubbing = true;
      const value = Number(seek.value), total = Number(seek.max);
      seek.style.setProperty('--played', 100 * value / total + '%');
      seek.setAttribute('aria-valuetext', formatReadingTime(value) + ' of ' + formatReadingTime(total));
      $('read-time').textContent = formatReadingTime(value) + ' / ' + formatReadingTime(total);
    };
    seek.onpointercancel = () => { scrubbing = false; renderReadTime(); };
    seek.onchange = () => {
      scrubbing = false;
      if (!words.length) return;
      const resume = playback && !playback.paused;
      const target = seekPoint(words.length, rendition?.data?.chunks, Number(seek.value));
      index = target.index;
      position = target.position;
      completed = false;
      hasPosition = true;
      rememberPosition();
      if (resume) start(index, target.fraction);
      else {
        const wasFollowing = following;
        reset(true);
        pendingSeek = target.fraction;
        followChanged(wasFollowing);
        highlight(index);
        renderReadTime();
      }
    };
  }
  $('play').onclick = () => playback ? playback.toggle() : start(index,pendingSeek);
  $('generate-speech').onclick = () => rendition?.save();
  $('voice').onchange = () => {
    setPreference('voice', voice.value);
    const resume = Boolean(playback && !playback.paused);
    if (!resume) reset();
    selectNarration(sourceWords, speechMode);
    renderSaved();
    if (resume) start(index);
    else rendition?.preload();
  };

  const settings = $('reading-settings'), options = $('reading-options');
  function closeSettings(focus = false) {
    if (options.hidden) return;
    options.hidden = true;
    settings.setAttribute('aria-expanded','false');
    if (focus) settings.focus();
  }
  settings.onclick = () => {
    if (!options.hidden) return closeSettings();
    closeSpeeds();
    options.hidden = false;
    settings.setAttribute('aria-expanded','true');
    readFootnotes.focus();
  };
  readFootnotes.onchange = () => {
    setPreference('readFootnotes',readFootnotes.checked);
    if (!sourceWords.some(word => word.footnote)) return;
    const resume = playback && !playback.paused;
    const inProgress = playback || hasPosition || pendingSeek != null;
    const at = sequence.toSource[index] ?? 0;
    const wasFollowing = following;
    reset(resume);
    selectNarration(sourceWords,speechMode);
    index = inProgress ? sequence.nextSpoken(at) : 0;
    if (index >= words.length) {
      index = 0;
      completed = !!words.length;
    }
    rememberPosition();
    renderSaved();
    if (resume && words.length && !completed) start(index,undefined,wasFollowing);
    else {
      if (!wasFollowing) followNarration(false);
      if (inProgress && !completed) highlight(index);
      rendition?.preload();
    }
  };
  for (const type of ['click','focusin']) document.addEventListener(type,event => {
    if (!event.target.closest('#reading-options,#reading-settings')) closeSettings();
  });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !options.hidden) closeSettings(true); });
  window.addEventListener('blur', () => closeSettings());

  const presets = $('speed-presets');
  for (let step = 1; step <= 12; step++) {
    const option = document.createElement('button');
    option.type = 'button';
    option.dataset.speed = step / 4;
    option.textContent = step / 4 + '×';
    presets.append(option);
  }
  function closeSpeeds() {
    presets.hidden = true;
    $('speed').setAttribute('aria-expanded', 'false');
  }

  function setSpeed(value, persist = true) {
    speed = Math.max(.25, Math.min(3, Math.round(value * 100) / 100));
    if (persist) setPreference('speed', speed);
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
  setSpeed(Number(preference('speed',1)) || 1, false);

  window.addEventListener('message', event => {
    const data = event.data;
    if (!snapshot || mode !== 'original' || event.source !== $('original').contentWindow || !data?.voicesite) return;
    if (data.type === 'anchor' && data.token === anchorToken) anchorRequest?.(data.anchor);
    if (data.type === 'follow' && typeof data.enabled === 'boolean') followChanged(data.enabled);
    // A reload creates a fresh frame with no ranges, even while the parent
    // still has the previous document's words and is playing its audio.
    if (data.type === 'ready') prepare();
    if (data.type === 'words' && data.token === preparation && Array.isArray(data.words)) {
      if (data.words.length > 100_000 || data.words.some(w => typeof w?.text !== 'string' || !w.text || w.text.length > 600 || /\s/u.test(w.text) || !Number.isInteger(w.sentence))) return;
      acceptWords(data.words,data.limited === true);
    }
    if (data.type === 'read' && Number.isInteger(data.index) && viewWords[data.index]) viewRead(data.index);
  });
  $('original').addEventListener('load', prepareMissingOriginal);

  function clearView() {
    clearTimeout(loadingTimer);
    preparation++;
    surface?.destroy();
    surface = null;
    viewWords = [];
    toView = [];
    fromView = [];
  }

  function setSnapshot(id,saved) {
    rememberPosition();
    closeSettings();
    bookmark = saved;
    lastSavedWord = -1;
    lastSavedView = null;
    lastSavedTime = 0;
    hasPosition = false;
    reset();
    clearView();
    snapshot = id;
    tooLong = false;
    preparing = false;
    savedAnchor = null;
    anchorRequest?.(null);
    currentWords = [];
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

  return {reset, capturePosition, setSnapshot, setMode, stopFollowing:() => followNarration(false)};
}
