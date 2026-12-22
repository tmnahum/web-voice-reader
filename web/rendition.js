async function request(url, body) {
  const options = body === undefined ? {} : {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify(body),
  };
  const response = await fetch(url, options);
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || 'Speech request failed. Please retry.');
  return value;
}

// One rendition belongs to a fixed page, word sequence and voice. A view switch
// can keep it alive. Changing voice or page retires it, including pending polls.
export function createRendition({snapshot, voice, view, words}, render, showError) {
  let data, registration, poll;
  let disposed = false, saving = false, saveError;
  const url = () => `/api/speech-renditions/${data.id}`;

  function stopPolling() {
    clearTimeout(poll);
    poll = undefined;
  }

  function watch() {
    stopPolling();
    if (!data || disposed || saving || data.status === 'complete') return;
    const timer = setTimeout(async () => {
      try {
        const next = await request(url());
        if (timer !== poll) return;
        data = next;
        render();
        if (data.status === 'generating') watch();
      } catch {
        if (timer === poll) watch();
      }
    }, 1500);
    poll = timer;
  }

  // A click can prioritize a word while initial registration is in flight.
  // Both requests reference the same immutable rendition. Only the latest
  // registration may publish its status.
  async function register(playbackWord) {
    if (data) return data;
    if (registration && playbackWord === undefined) return registration;
    const pending = request(`/api/snapshots/${encodeURIComponent(snapshot)}/speech-renditions`, {
      voice, view, words, playbackWord,
    });
    registration = pending;
    try {
      const result = await pending;
      if (!disposed && pending === registration && !data) {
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
      const saved = await register();
      if (disposed) return;
      data = await request(`/api/speech-renditions/${saved.id}/generate`, {});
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

  async function chunk(index, playback) {
    const result = await request(`${url()}/chunks/${index}`, {playback});
    if (!disposed) {
      const part = data.chunks[index];
      part.ready = true;
      if (Number.isFinite(result.duration)) part.duration = result.duration;
      watch();
    }
    return result;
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
      stopPolling();
    },
  };
}
