import { archiveLinks } from './archive-links.js';
import { verifyCapture } from './verification.js';
import { setFavicon } from './favicon.js';
import { createPlayer } from './player.js';
import { createSiteCookies } from './site-cookies.js';
import { setupLibrary, savedDate, snapshotPath } from './library.js';
import { setupSamples } from './samples.js';
import { setupTheme, preference, setPreference, requestJSON, notify, dismissNotice } from './common.js';

const $ = id => document.getElementById(id);
const homeTitle = document.title;
let current = null, mode = 'original', activeScreen, routeController;
let releaseArchiveLinks, retry, darkMode, switchingView = false;

// A static iframe can be restored by browser history before the viewer opens,
// leaving the saved page without layout even after the frame becomes visible.
// Let setMode load the chosen snapshot into a fresh frame instead.
const originalFrame = $('original-frame');
originalFrame.replaceWith(originalFrame.content);
const siteCookies = createSiteCookies();

function setOriginalSource(src = null) {
  const frame = $('original');
  if ((frame.getAttribute('src')?.split('?')[0] ?? null) === src) return;
  siteCookies.disconnect();
  // Navigating an attached iframe adds its own Back entries, including the
  // blank page between articles. Start a fresh context with the same listeners.
  frame.remove();
  if (src) frame.src = src + (current.scriptsDisabled ? '' : siteCookies.connect(frame,current.finalUrl));
  else frame.removeAttribute('src');
  $('viewer').append(frame);
}

function syncPageTheme() {
  $('original').contentWindow?.postMessage({voicesite:true, type:'theme', dark:darkMode}, '*');
}
setupTheme(dark => { darkMode = dark; syncPageTheme(); });
$('original').addEventListener('load', syncPageTheme);
window.addEventListener('message', event => {
  if (!current || activeScreen !== 'viewer' || mode !== 'original' ||
      event.source !== $('original').contentWindow || !event.data?.voicesite) return;
  if (event.data.type === 'ready') syncPageTheme();
  const path = event.data.path;
  if (event.data.type === 'navigate' && typeof path === 'string' && /^\/https?:\/\//.test(path)) navigate(path);
});

// Reading and navigation remain available if a browser cannot initialize audio.
function initializePlayer() {
  try { return createPlayer(() => {
    if (!current || mode === 'reader') return;
    setMode('reader');
    notify('Switched to Reader to load the page text.');
  },library.saveProgress); }
  catch {
    document.querySelector('.control-bubble').hidden = true;
    return {setSnapshot() {}, setMode() {}, capturePosition() {}};
  }
}
const library = setupLibrary();
const player = initializePlayer();
let stopSamples;
$('domain').textContent = location.host;
for (const button of document.querySelectorAll('[data-help]')) button.onclick = () => $('help').showModal();
for (const button of document.querySelectorAll('[data-close]')) button.onclick = () => button.closest('dialog').close();

function closeOptions(focus = false) {
  $('page-options').hidden = true;
  $('page-menu').setAttribute('aria-expanded','false');
  if (focus) $('page-menu').focus();
}
$('page-menu').onclick = () => {
  if (!$('page-options').hidden) return closeOptions();
  $('keep-page').hidden = library.contains(current.id);
  $('clear-site-cookies').hidden = !siteCookies.has(current.finalUrl);
  $('page-options').hidden = false;
  $('page-menu').setAttribute('aria-expanded','true');
};
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('page-options').hidden) closeOptions(true);
});
document.addEventListener('click', e => { if (!e.target.closest('.page-tools')) closeOptions(); });
document.addEventListener('focusin', e => { if (!e.target.closest('.page-tools')) closeOptions(); });
window.addEventListener('blur', () => { if (document.activeElement === $('original')) closeOptions(); });
$('keep-page').onclick = () => {
  if (!current) return;
  library.remember(current);
  closeOptions(true);
  notify('Added to your archive in this browser.');
};
$('clear-site-cookies').onclick = () => {
  if (!current) return;
  siteCookies.clear(current.finalUrl);
  closeOptions(true);
  notify('Cleared saved site cookies for ' + new URL(current.finalUrl).hostname + '.');
};
$('copy-link').onclick = async () => {
  const url = new URL(snapshotPath(current.url, current.id), location.origin).href;
  try {
    await navigator.clipboard.writeText(url);
    closeOptions(true);
    notify('Version link copied.');
  } catch {
    $('share-url').value = url;
    $('share').showModal();
    $('share-url').select();
  }
};

function beginRoute() {
  routeController?.abort();
  routeController = new AbortController();
  retry = null;
  dismissNotice();
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  return routeController.signal;
}
function screen(name) {
  if (name === 'home') stopSamples ??= setupSamples($('sample-list'),$('transcript'));
  else stopSamples?.();
  if (name !== 'admin') {
    library.lockAdmin();
    $('admin-password').value = '';
    $('admin-library').hidden = $('admin-logout').hidden = $('admin-count').hidden = true;
  }
  if (name !== 'viewer' && current) {
    closeOptions();
    closeUrlEditor();
    releaseArchiveLinks?.();
    releaseArchiveLinks = null;
    player.setSnapshot(null);
    setOriginalSource();
    $('reader-content').replaceChildren();
    setFavicon();
    current = null;
  }
  document.body.classList.toggle('viewing', name === 'viewer');
  document.body.classList.toggle('original-view', name === 'viewer' && mode === 'original');
  for (const id of ['home','admin','viewer','loading','error']) $(id).hidden = id !== name;
  if (activeScreen && activeScreen !== name) {
    window.scrollTo(0,0);
    $(name === 'home' ? 'main' : name).focus({preventScroll:true});
  }
  activeScreen = name;
}
function loading(saving = false) {
  $('loading-title').textContent = saving ? 'Saving your page…' : 'Opening your page…';
  $('loading-message').textContent = saving ? 'We’re saving the text and layout. Some sites take a minute or two.' : 'Loading the saved copy.';
  document.title = (saving ? 'Saving' : 'Opening') + ' — Voicesite';
  screen('loading');
}
function fail(error, action, title = 'We couldn’t open that page') {
  retry = action;
  $('retry').hidden = !action;
  $('error-title').textContent = title;
  $('error-message').textContent = error.message;
  document.title = 'Page unavailable — Voicesite';
  screen('error');
}
function navigate(path) {
  if (location.pathname + location.search + location.hash !== path) history.pushState(null, '', path);
  return route();
}

function mountReader() {
  if (releaseArchiveLinks || !current) return;
  const template = document.createElement('template');
  template.innerHTML = current.readerHtml;
  const article = template.content;
  // Old snapshots predate stricter reader extraction. Keep their identifiers,
  // styling and controls from interfering with the surrounding application.
  if (!((current.readerVersion ?? current.captureVersion) >= 6)) {
    article.querySelectorAll('script,style,base,meta,link,form,iframe,object,embed,svg,math,template,dialog,button,textarea,select,input').forEach(el => el.remove());
    for (const el of article.querySelectorAll('*')) {
      for (const name of el.getAttributeNames()) {
        if (/^(on|data-)|^(id|name|class|style|autofocus|accesskey|tabindex|popover|contenteditable|ping)$/i.test(name)) el.removeAttribute(name);
      }
    }
  }
  const first = article.querySelector('h1,h2,p');
  if (first?.matches('h1,h2') && first.textContent.trim() === current.title.trim()) first.remove();
  for (const image of article.querySelectorAll('img')) {
    image.loading = 'lazy';
    image.decoding = 'async';
    image.referrerPolicy = 'no-referrer';
  }
  $('reader-content').replaceChildren(article);
  releaseArchiveLinks = archiveLinks($('reader-content'),current.finalUrl,location.origin,navigate,() => player.stopFollowing?.());
}

function setMode(next) {
  mode = next;
  const reader = next === 'reader';
  if (reader) mountReader();
  document.body.classList.toggle('original-view', !reader);
  $('reader').hidden = !reader;
  $('original').hidden = reader;
  $('reader-mode').setAttribute('aria-pressed', String(reader));
  $('reader-mode').title = reader ? 'Show saved original' : 'Show reader view';
  if (!reader && current) setOriginalSource('/snapshots/' + encodeURIComponent(current.id) + '/original');
  player.setMode(next);
}

function displayVersions(versions) {
  const doc = current;
  if (!versions.some(v => v.id === doc.id)) versions = [doc, ...versions];
  $('versions').replaceChildren(...versions.map(v => {
    const option = document.createElement('option');
    option.value = v.id;
    option.textContent = savedDate(v.capturedAt,true);
    option.title = new Date(v.capturedAt).toString();
    option.selected = v.id === doc.id;
    return option;
  }));
  $('versions').disabled = versions.length < 2;
  $('versions').title = 'Saved ' + new Date(doc.capturedAt).toString();
}
function loadVersionHistory(doc,signal) {
  const versions = [], size = 50;
  const more = $('older-versions');
  displayVersions([doc]);
  more.hidden = true;
  async function load() {
    const query = new URLSearchParams({url:doc.url,limit:size+1});
    if (versions.length) query.set('before',versions.at(-1).id);
    more.disabled = true;
    more.textContent = 'Loading versions…';
    try {
      const rows = await requestJSON('/api/snapshots?' + query,{signal});
      if (signal.aborted || current !== doc) return;
      versions.push(...rows.slice(0,size));
      displayVersions(versions);
      more.hidden = rows.length <= size;
      more.textContent = 'Load older versions';
      if (!$('page-options').hidden && versions.length > size) $('versions').focus();
    } catch {
      if (signal.aborted || current !== doc) return;
      more.hidden = false;
      more.textContent = 'Retry loading versions';
      notify('Other versions are temporarily unavailable.');
    } finally {
      if (current === doc) more.disabled = false;
    }
  }
  more.onclick = load;
  void load();
}

async function showSnapshot(id, signal, preserveView = false) {
  const doc = await requestJSON('/api/snapshots/' + encodeURIComponent(id) + '?view=reader', {signal});
  if (signal.aborted) return;
  doc.finalUrl ||= doc.url;
  doc.title ||= new URL(doc.finalUrl).hostname;
  doc.wordCount ||= 0;
  const samePage = current?.id === doc.id;
  const progress = library.progress(doc.id);
  const next = preserveView ? mode : progress?.view || 'original';
  current = doc;
  document.title = doc.title + ' — Voicesite';
  $('header-title').textContent = doc.title;
  $('header-title').title = doc.title + ' — click to open another URL';
  $('header-title').setAttribute('aria-label', doc.title + '. Enter another page URL');
  $('source-name').textContent = new URL(doc.finalUrl).hostname;
  $('header-live-link').href = doc.finalUrl;
  $('asset-note').hidden = !doc.assets?.missing;
  $('asset-note').textContent = doc.assets?.missing ? 'Some styles still depend on the live site. Switch to Reader if the layout looks incomplete.' : '';
  closeUrlEditor();
  closeOptions();
  if (!samePage) {
    // A source may depend on the color scheme of the browser that captured it.
    $('original').style.colorScheme = ['light','dark'].includes(doc.capturedColorScheme) ? doc.capturedColorScheme : 'normal';
    player.setSnapshot(doc.id,progress);
    if (next === 'reader') setOriginalSource();
    $('reader-title').textContent = doc.title;
    $('article-meta').textContent = [doc.byline || new URL(doc.finalUrl).hostname,
      Math.max(1, Math.ceil(doc.wordCount / 220)) + ' min read', doc.wordCount.toLocaleString() + ' words'].join(' · ');
    releaseArchiveLinks?.();
    releaseArchiveLinks = null;
    $('reader-content').replaceChildren();
    screen('viewer');
    setMode(next);
    void setFavicon(doc.id);
  }
  // History is independent so even a failed lookup cannot block reading.
  loadVersionHistory(doc,signal);
}

async function capture(url, fresh, method, signal) {
  const options = {body:{url, fresh, mode:method}, signal, timeout:180_000};
  let signedIn = false, verified = false;
  for (;;) {
    try { return await requestJSON('/api/capture', options); }
    catch (error) {
      if (signal.aborted) throw error;
      if (error.status === 401 && error.requiresAdmin && !signedIn) {
        signedIn = true;
        await verifyCapture(null, signal);
      } else if (error.status === 409 && error.verificationId && !verified) {
        verified = true;
        await verifyCapture(error.verificationId, signal);
      } else throw error;
    }
  }
}
async function saveUrl(url, fresh = false, replace = false, method = 'auto') {
  const signal = beginRoute();
  loading(true);
  try {
    const result = await capture(url, fresh, method, signal);
    if (signal.aborted) return;
    library.remember(result);
    await showSnapshot(result.id, signal);
    if (!signal.aborted) history[replace ? 'replaceState' : 'pushState'](null, '', snapshotPath(current.url));
  } catch (error) {
    if (signal.aborted) return;
    if (error.name === 'AbortError') return $('cancel-loading').click();
    $('url-input').value = url;
    fail(error, () => saveUrl(url, fresh, replace, method), 'We couldn’t save that page');
  }
}

const urlAdvice = 'Enter a public web address, such as example.com/article.';
function pageUrl(raw) {
  const value = raw.trim();
  if (!value || value.length > 8192 || /[\n\r\t]/.test(value)) throw new Error(urlAdvice);
  let url;
  try { url = new URL(/^[a-z][a-z\d+.-]*:/i.test(value) ? value : 'https://' + value); }
  catch { throw new Error(urlAdvice); }
  if (url.origin === location.origin) {
    if (!url.username && !url.password && /^\/(?:archive\/|https?:\/\/)/i.test(url.pathname)) return url;
    throw new Error(urlAdvice);
  }
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password ||
      !url.hostname.includes('.') || url.port) throw new Error(urlAdvice);
  url.hash = '';
  return url;
}
function submitUrl(input, method) {
  try {
    const url = pageUrl(input.value);
    if (url.origin === location.origin) return navigate(url.pathname + url.search + url.hash);
    closeUrlEditor();
    saveUrl(url.href, false, false, method);
  } catch (error) {
    if (input === $('url-input')) {
      $('url-error').textContent = error.message;
      $('url-error').hidden = false;
      input.setAttribute('aria-invalid','true');
    } else notify(error.message);
    input.focus();
  }
}
$('url-input').oninput = () => {
  $('url-error').hidden = true;
  $('url-input').removeAttribute('aria-invalid');
};
$('capture-form').onsubmit = e => { e.preventDefault(); submitUrl($('url-input'), $('capture-mode').value); };
$('capture-form').querySelector('button').disabled = false;

async function route() {
  const path = location.pathname;
  if (path === '/' || path === '/index.html') {
    beginRoute();
    screen('home');
    document.title = homeTitle;
    library.render();
    if (location.hash === '#archive') {
      $('archive').focus({preventScroll:true});
      $('archive').scrollIntoView({block:'start'});
    }
    return;
  }
  const signal = beginRoute();
  if (path === '/admin/recently-archived') {
    screen('admin');
    document.title = 'Admin archive — Voicesite';
    return loadAdmin(signal);
  }
  try {
    const selected = path.startsWith('/archive/') ? path.slice(9) : new URLSearchParams(location.hash.slice(1)).get('snapshot');
    if (selected) {
      loading();
      await showSnapshot(selected, signal);
      if (!signal.aborted) history.replaceState(null, '', snapshotPath(current.url, current.id));
    } else {
      let source = path.slice(1) + location.search;
      if (/^https?%3a/i.test(source)) source = decodeURIComponent(source);
      const url = pageUrl(source);
      if (url.origin === location.origin) throw new Error(urlAdvice);
      await saveUrl(url.href, false, true);
    }
  } catch (error) {
    if (!signal.aborted) fail(error, error.status === 404 || error.message === urlAdvice ? null : route);
  }
}
$('retry').onclick = () => retry?.();
$('cancel-loading').onclick = $('dismiss-error').onclick = () => {
  if (location.pathname !== '/') history.replaceState(null,'','/');
  route();
  $('url-input').focus({preventScroll:true});
};
$('versions').onchange = event => navigate(snapshotPath(current.url, event.target.value));
$('recapture').onclick = async () => {
  if (!current || $('recapture').disabled) return;
  const signal = routeController.signal;
  const button = $('recapture');
  button.disabled = true;
  button.classList.add('saving');
  button.setAttribute('aria-label', 'Saving page');
  notify('Saving a fresh copy…');
  try {
    const result = await capture(current.url, true, $('recapture-mode').value, signal);
    if (signal.aborted) return;
    library.remember(result);
    await showSnapshot(result.id, signal, true);
    if (signal.aborted) return;
    history.replaceState(null, '', snapshotPath(current.url));
    notify(result.unchanged ? 'Page unchanged. Saved time updated.' : 'New version saved.');
  } catch (error) {
    if (!signal.aborted) notify(error.name === 'AbortError' ? 'Capture cancelled.' : error.message);
  } finally {
    button.disabled = false;
    button.classList.remove('saving');
    button.setAttribute('aria-label', 'Resave page');
  }
};
$('reader-mode').onclick = async () => {
  if (switchingView) return;
  switchingView = true;
  const page = current;
  try {
    await player.capturePosition();
    if (page === current && page) setMode(mode === 'reader' ? 'original' : 'reader');
  } finally { switchingView = false; }
};

function closeUrlEditor(focus = false) {
  $('header-url-form').hidden = true;
  $('header-title').hidden = false;
  $('header-title').setAttribute('aria-expanded','false');
  document.querySelector('.archive-header').classList.remove('editing-url');
  if (focus) $('header-title').focus();
}
$('header-title').onclick = () => {
  $('header-title').hidden = true;
  $('header-title').setAttribute('aria-expanded','true');
  $('header-url-form').hidden = false;
  document.querySelector('.archive-header').classList.add('editing-url');
  $('header-url').value = current?.url || '';
  $('header-url').focus();
  $('header-url').select();
};
$('header-url-form').onsubmit = event => { event.preventDefault(); submitUrl($('header-url'), 'auto'); };
$('header-url').onkeydown = event => {
  if (event.key === 'Escape') { event.preventDefault(); closeUrlEditor(true); }
};
$('cancel-url').onclick = () => closeUrlEditor(true);
document.addEventListener('pointerdown', e => {
  if (!$('header-url-form').hidden && !e.target.closest('#header-url-form')) closeUrlEditor();
});
$('header-url-form').addEventListener('focusout', event => {
  if (event.relatedTarget && !$('header-url-form').contains(event.relatedTarget)) closeUrlEditor();
});
function setReaderSize(size) {
  const px = Math.max(16, Math.min(32, Number(size) || 21));
  $('viewer').style.setProperty('--reader-size', px + 'px');
  $('smaller').disabled = px === 16;
  $('larger').disabled = px === 32;
  $('smaller').onclick = () => { setPreference('readerSize', px - 1); setReaderSize(px - 1); };
  $('larger').onclick = () => { setPreference('readerSize', px + 1); setReaderSize(px + 1); };
}
setReaderSize(preference('readerSize', 21));

function showLogin() {
  library.lockAdmin();
  $('admin-library').hidden = $('admin-logout').hidden = $('admin-count').hidden = true;
  $('admin-login').hidden = false;
}
async function loadAdmin(signal) {
  $('admin-message').textContent = 'Checking access…';
  try {
    const rows = await requestJSON('/api/admin/snapshots', {signal});
    if (signal.aborted) return;
    $('admin-login').hidden = true;
    $('admin-library').hidden = $('admin-logout').hidden = $('admin-count').hidden = false;
    $('admin-message').textContent = '';
    library.showAdmin(rows);
  } catch (error) {
    if (signal.aborted) return;
    showLogin();
    $('admin-message').textContent = error.status === 401 ? '' : error.message;
  }
}
$('admin-login').onsubmit = async e => {
  e.preventDefault();
  const signal = routeController.signal;
  const button = e.target.querySelector('button');
  button.disabled = true;
  try {
    await requestJSON('/api/admin/login', {body:{password:$('admin-password').value},signal});
    if (!signal.aborted) await loadAdmin(signal);
  } catch (error) { if (!signal.aborted) $('admin-message').textContent = error.message; }
  finally { $('admin-password').value = ''; button.disabled = false; }
};
$('admin-logout').onclick = async () => {
  const signal = routeController.signal;
  try {
    await requestJSON('/api/admin/logout', {method:'POST', signal});
    if (signal.aborted) return;
    showLogin();
    $('admin-message').textContent = 'Signed out.';
  } catch (error) { if (!signal.aborted) $('admin-message').textContent = error.message; }
};
window.addEventListener('popstate', route);
window.addEventListener('pageshow', e => { if (e.persisted && activeScreen === 'admin') route(); });
window.addEventListener('pagehide', () => { if (activeScreen === 'admin') showLogin(); });
document.addEventListener('click', e => {
  const a = e.target.closest('a');
  if (e.defaultPrevented || !a || a.origin !== location.origin || a.target || a.hasAttribute('download') ||
      e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  if (a.getAttribute('href') === '#main') {
    e.preventDefault();
    $('main').focus();
    return;
  }
  // Only routes owned by this document should be handled here. The studio
  // has its own HTML and JavaScript and needs normal browser navigation.
  if (a.pathname !== '/' && a.pathname !== '/admin/recently-archived' && !/^\/(?:archive\/|https?:\/\/)/.test(a.pathname)) return;
  e.preventDefault();
  navigate(a.pathname + a.search + a.hash);
});
route();
$('startup-error')?.remove();
