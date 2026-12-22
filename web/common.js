// Treat browser timeouts, offline failures, and non-JSON proxy errors separately.
export async function requestJSON(url, {body, signal, timeout = 30_000, ...options} = {}) {
  const deadline = AbortSignal.timeout(timeout);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const init = {...options, signal:combined};
  if (body !== undefined) {
    init.method = 'POST';
    init.headers = {'Content-Type':'application/json', ...options.headers};
    init.body = JSON.stringify(body);
  }
  try {
    const response = await fetch(url, init);
    let result;
    try { result = await response.json(); }
    catch (error) { if (combined.aborted || error.name !== 'SyntaxError') throw error; }
    if (!response.ok || result == null) {
      const fallback = response.status === 429 ? 'The service is busy. Please try again shortly.'
        : response.status === 413 ? 'The request is too large. Try a shorter page.'
        : 'Voicesite couldn’t complete this request. Please try again.';
      const error = new Error(typeof result?.error === 'string' ? result.error : fallback);
      error.status = response.status;
      const wait = Number(response.headers?.get?.('Retry-After'));
      if (Number.isFinite(wait) && wait > 0) error.retryAfter = wait * 1000;
      error.verificationId = result?.verificationId;
      error.requiresAdmin = result?.requiresAdmin === true;
      throw error;
    }
    return result;
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (deadline.aborted) throw new Error('The request took too long. Please try again.');
    if (error instanceof TypeError && !error.status) throw new Error('Can’t reach Voicesite. Check your connection and try again.');
    throw error;
  }
}

export function preference(key, fallback = '') {
  try { return localStorage.getItem('voicesite.' + key) ?? fallback; }
  catch { return fallback; }
}
export function setPreference(key, value) {
  try { localStorage.setItem('voicesite.' + key, value); }
  catch { /* Settings stay in memory when browser storage is blocked. */ }
}

export function setupTheme(onChange = () => {}) {
  let dark = preference('darkMode') === 'true';
  const buttons = document.querySelectorAll('[data-theme]');
  function apply() {
    document.documentElement.classList.toggle('dark-mode', dark);
    document.body.classList.toggle('dark-mode', dark);
    for (const button of buttons) {
      button.setAttribute('aria-pressed', String(dark));
      button.title = dark ? 'Turn off dark mode' : 'Turn on dark mode';
    }
    onChange(dark);
  }
  for (const button of buttons) button.onclick = () => {
    dark = !dark;
    setPreference('darkMode', dark);
    apply();
  };
  window.addEventListener('storage', e => {
    if (e.key === 'voicesite.darkMode' || !e.key) {
      dark = preference('darkMode') === 'true';
      apply();
    }
  });
  apply();
}

let toastTimer;
export function dismissNotice() {
  clearTimeout(toastTimer);
  const toast = document.getElementById('toast');
  toast.classList.remove('visible');
  toast.replaceChildren();
}
export function notify(message, action) {
  dismissNotice();
  const toast = document.getElementById('toast');
  toast.textContent = message;
  if (action) {
    const button = document.createElement('button');
    button.textContent = action.label;
    button.onclick = () => { dismissNotice(); action.run(); };
    toast.append(button);
  }
  toast.classList.add('visible');
  toastTimer = setTimeout(dismissNotice, action ? 10_000 : 5_000);
}

// Point to the same revision as the calling module, including during a deployment.
export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', new URL('./icons.svg#' + name, import.meta.url).href);
  svg.append(use);
  return svg;
}

export function decodeAudio(base64) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(base64);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
