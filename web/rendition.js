import { requestJSON } from './common.js';

function waitForRetry(ms,signal) {
  return new Promise((resolve,reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {signal.removeEventListener('abort',cancel);resolve();},ms);
    function cancel() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener('abort',cancel,{once:true});
  });
}

// One rendition belongs to a fixed page, word sequence and voice. A view switch
// can keep it alive. Changing voice or page retires it, including pending polls.
export function createRendition({snapshot, voice, view, words}, render, showError) {
  let data, registration, poll;
  let disposed = false, saving = false, saveError;
  const url = () => `/api/speech-renditions/${data.id}`;
  const controller = new AbortController();
  let failures = 0, expired = false;

  function stopPolling() {
    clearTimeout(poll);
    poll = undefined;
  }

  function watch() {
    stopPolling();
    if (!data || disposed || saving || data.status === 'complete') return;
    const timer = setTimeout(async () => {
      try {
        const next = await requestJSON(url(), {signal:controller.signal});
        if (timer !== poll) return;
        failures = 0;
        data = next;
        render();
        if (data.status === 'generating') watch();
      } catch (error) {
        if (timer !== poll) return;
        if (error.status === 404) {
          // Keep the current clip's offsets while it plays. Re-register on
          // the next user action if a server restart lost the manifest.
          expired = true;
          data = {...data,fullGeneration:false,status:'error',error:'Saved audio is unavailable. Try saving it again.'};
          render();
          return;
        }
        failures++;
        watch();
      }
    }, Math.min(30_000, 1500 * 2 ** failures));
    poll = timer;
  }

  // A click can prioritize a word while initial registration is in flight.
  // Both requests reference the same immutable rendition. Only the latest
  // registration may publish its status.
  async function register(playbackWord) {
    if (data && !expired) return data;
    if (registration && playbackWord === undefined) return registration;
    const pending = requestJSON(`/api/snapshots/${encodeURIComponent(snapshot)}/speech-renditions`, {
      body:{voice, view, words:words.map(({text,sentence}) => ({text,sentence})), playbackWord},
      signal:controller.signal,
    });
    registration = pending;
    try {
      const result = await pending;
      if (!disposed && pending === registration && (!data || expired)) {
        expired = false;
        data = result;
        render();
        if (data.status === 'generating') watch();
      }
      return result;
    } finally {
      if (pending === registration) registration = null;
    }
  }

  async function save() {
    if (saving || disposed) return;
    saving = true;
    saveError = null;
    stopPolling();
    render();
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const saved = await register();
        if (disposed) return;
        try {
          data = await requestJSON(`/api/speech-renditions/${saved.id}/generate`, {body:{},signal:controller.signal});
          expired = false;
          break;
        } catch (error) {
          if (disposed || attempt || error.status !== 404) throw error;
          // A restart can remove the manifest between opening and saving.
          expired = true;
        }
      }
    } catch (error) {
      if (disposed) return;
      saveError = error.message;
      showError(saveError);
    } finally {
      saving = false;
      if (!disposed) {
        render();
        watch();
      }
    }
  }

  async function chunk(index, playback, signal) {
    const lifetime = AbortSignal.any([signal,controller.signal]);
    const word = data.chunks[index].start;
    for (let attempt = 0; ; attempt++) {
      lifetime.throwIfAborted();
      if (expired) await register(word);
      try {
        const result = await requestJSON(`${url()}/chunks/${index}`, {
          body:{playback},signal:lifetime,timeout:150_000,
        });
        lifetime.throwIfAborted();
        const part = data.chunks[index];
        part.ready = true;
        if (Number.isFinite(result.duration)) part.duration = result.duration;
        watch();
        return result;
      } catch (error) {
        if (lifetime.aborted || attempt >= 2) throw error;
        if (error.status === 404 && attempt === 0) {
          expired = true;
          continue;
        }
        if (![429,502,503,504].includes(error.status) || error.retryAfter > 10_000) throw error;
        await waitForRetry(error.retryAfter || 1000 * 2 ** attempt,lifetime);
      }
    }
  }

  return {
    get data() { return data; },
    get saving() { return saving; },
    get saveError() { return saveError; },
    preload() {
      register().catch(error => { if (!disposed && !data) showError(error.message); });
    },
    register, save, chunk,
    dispose() {
      disposed = true;
      controller.abort();
      stopPolling();
    },
  };
}
