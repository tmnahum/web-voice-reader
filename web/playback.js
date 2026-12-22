import { addLinkEcho } from './link-audio.js';
import { decodeAudio } from './common.js';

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

// One session lasts from a Play or seek gesture through all subsequent clips.
// Pause is user intent, including while a request or audio decode is pending.
export function createPlayback(speed, onChange, showError) {
  const controller = new AbortController();
  let context, audio, finishClip, wordStart = 0;
  let paused = false, closed = false;

  // Firefox may require user activation before a slow speech request completes.
  if (window.AudioContext) {
    try {
      context = new window.AudioContext();
      context.resume().catch(() => {});
    } catch { /* Native media playback remains available. */ }
  }

  async function toggle() {
    paused = !paused;
    onChange();
    if (!audio) return;
    if (paused) return audio.pause();
    const current = audio;
    try {
      await current.play();
    } catch {
      if (current !== audio || closed) return;
      paused = true;
      onChange();
      showError('Press Play to resume audio.');
    }
  }

  async function startMedia(media, wav, onended) {
    try {
      await media.play();
    } catch (error) {
      if (closed || paused) return;
      if (error.name === 'NotSupportedError') throw new Error('This audio format could not be played. Try another browser.');
      if (error.name !== 'NotAllowedError' || context?.state !== 'running') {
        paused = true;
        showError('Press Play to resume audio.');
        return;
      }
      audio = null;
      const buffer = await context.decodeAudioData(await wav.arrayBuffer());
      if (closed) return;
      audio = bufferedClip(context, buffer, media.currentTime, speed, onended);
      if (!paused) audio.play();
    }
  }

  async function playClip(result, words, chunk, seekIndex, seekFraction) {
    const bytes = decodeAudio(result.audio);
    const wav = new Blob([addLinkEcho(bytes, result.words, words, chunk.start)], {type:'audio/wav'});
    const url = URL.createObjectURL(wav);
    const media = new Audio();
    const loaded = Promise.withResolvers();
    const ended = Promise.withResolvers();
    finishClip = () => {
      loaded.resolve();
      ended.resolve();
    };
    media.onloadedmetadata = loaded.resolve;
    media.onerror = () => loaded.reject(new Error('Saved audio could not load. Please retry.'));
    try {
      media.src = url;
      await loaded.promise;
      if (closed) return;
      chunk.duration = media.duration;
      media.playbackRate = speed;
      wordStart = 0;
      if (Number.isFinite(seekFraction)) {
        media.currentTime = Math.min(seekFraction * media.duration, Math.max(0,media.duration - .01));
      } else if (seekIndex !== undefined) {
        const timing = result.words.find(word => word.index >= seekIndex - chunk.start);
        if (timing) {
          wordStart = timing.start;
          media.currentTime = wordStart;
        }
      }
      media.onplay = media.onpause = () => {
        if (audio !== media || media.ended || closed) return;
        paused = media.paused;
        onChange();
      };
      // Hidden tabs may suspend animation frames while audio keeps playing.
      media.ontimeupdate = () => {
        if (document.hidden && audio === media && !closed && !paused) onChange();
      };
      media.onended = ended.resolve;
      media.onerror = () => ended.resolve(new Error('Audio could not play. Press Play to retry.'));
      audio = media;
      if (!paused) await startMedia(media, wav, ended.resolve);
      if (closed) return;
      onChange();
      const failure = await ended.promise;
      if (failure instanceof Error) throw failure;
    } finally {
      media.onplay = media.onpause = media.onended = media.onerror = media.ontimeupdate = null;
      audio?.pause();
      audio = null;
      finishClip = null;
      URL.revokeObjectURL(url);
    }
  }

  return {
    signal:controller.signal,
    get paused() { return paused; },
    get ready() { return !!audio; },
    // Browsers can round the seek time down into the previous word.
    get currentTime() { return audio ? Math.max(wordStart,audio.currentTime) : undefined; },
    set playbackRate(value) {
      speed = value;
      if (audio) audio.playbackRate = speed;
    },
    toggle, playClip,
    close() {
      closed = true;
      controller.abort();
      audio?.pause();
      finishClip?.();
      context?.close().catch(() => {});
    },
  };
}
