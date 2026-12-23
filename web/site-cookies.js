// Also serialized into an opaque replay frame. These are script preferences
// only. No HTTP cookies, browser cookie APIs or network requests are involved.
export function cookieJar(source, initial = [], changed = () => {}) {
  const url = new URL(source);
  const lifetime = 30 * 24 * 60 * 60 * 1000;
  const secure = url.protocol === 'https:';
  const directory = url.pathname.slice(0,url.pathname.lastIndexOf('/')) || '/';
  const validName = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i;
  const invalid = /[;\x00-\x1f\x7f]/;
  const matches = path => url.pathname === path || url.pathname.startsWith(path.endsWith('/') ? path : path + '/');
  let rows = [];

  function entries() {
    const now = Date.now();
    rows = rows.filter(row => row.expires === null || row.expires > now);
    return rows;
  }
  function trim() {
    while (rows.length > 32 || JSON.stringify(rows).length > 16384) rows.shift();
  }
  function reset(values) {
    rows = [];
    if (!Array.isArray(values)) return;
    for (const row of values.slice(-32)) {
      if (!row || typeof row.name !== 'string' || !validName.test(row.name) ||
          typeof row.value !== 'string' || invalid.test(row.value) ||
          typeof row.path !== 'string' || !row.path.startsWith('/') || invalid.test(row.path) ||
          row.name.length + row.value.length + row.path.length > 4096 ||
          (row.expires !== null && (!Number.isFinite(row.expires) || row.expires <= Date.now() ||
            row.expires > Date.now() + lifetime))) continue;
      rows.push({name:row.name,value:row.value,path:row.path,expires:row.expires});
    }
    trim();
  }
  function visible() {
    return entries().filter(row => matches(row.path)).sort((a,b) => b.path.length-a.path.length);
  }
  function get() {
    return visible().map(({name,value}) => name + '=' + value).join('; ');
  }
  function set(input) {
    if (typeof input !== 'string' || input.length > 4096 || /[\r\n\0]/.test(input)) return false;
    const [pair,...attributes] = input.split(';');
    const equal = pair.indexOf('=');
    if (equal < 1) return false;
    const name = pair.slice(0,equal).trim(), value = pair.slice(equal+1).trim();
    if (!validName.test(name) || invalid.test(value) || /^__(?:Host-)?Http-/i.test(name)) return false;
    const attrs = new Map();
    for (const attr of attributes) {
      const i = attr.indexOf('=');
      const key = (i < 0 ? attr : attr.slice(0,i)).trim().toLowerCase();
      attrs.set(key,i < 0 ? '' : attr.slice(i+1).trim());
    }
    if (attrs.has('httponly') || (attrs.has('secure') && !secure)) return false;
    if (!attrs.has('secure') && (/^__(?:Secure|Host)-/i.test(name) || attrs.has('partitioned') ||
        attrs.get('samesite')?.toLowerCase() === 'none')) return false;
    if (/^__Host-/i.test(name) && (attrs.has('domain') || attrs.get('path') !== '/')) return false;
    // Accept a site's parent-domain preference, but never widen its storage
    // scope to another host (including another publication on the same service).
    if (attrs.has('domain')) {
      const domain = attrs.get('domain').toLowerCase().replace(/^\./,'');
      if (!domain || (domain !== url.hostname && !url.hostname.endsWith('.' + domain))) return false;
    }
    const path = attrs.get('path')?.startsWith('/') ? attrs.get('path') : directory;
    if (invalid.test(path) || name.length + value.length + path.length > 4096) return false;
    const age = attrs.get('max-age'), now = Date.now();
    let expires = Date.parse(attrs.get('expires'));
    if (/^-?\d+$/.test(age)) expires = now + Number(age)*1000;
    expires = Number.isNaN(expires) ? null : Math.min(expires,now+lifetime);
    rows = entries().filter(row => row.name !== name || row.path !== path);
    if (expires === null || expires > now) rows.push({name,value,path,expires});
    trim();
    changed(input);
    return true;
  }
  reset(initial);
  return {get,set,entries,visible,reset};
}

// Only the viewer can touch storage. The archived page never supplies the
// origin, storage key, or list of cookies to save.
export function createSiteCookies(view = window) {
  const prefix = 'voicesite.siteCookies.v1.';
  const fallback = new Map();
  let active, pruned = false;

  function siteKey(source) {
    try {
      const url = new URL(source);
      if (['https:','http:'].includes(url.protocol) && !url.username && !url.password) return prefix + url.origin;
    } catch { /* A malformed legacy source gets no storage. */ }
  }

  function read(area,key) {
    let raw = fallback.get(area + key);
    try {
      raw ??= view[area].getItem(key);
      if (!raw || raw.length > 16384) return [];
      const rows = JSON.parse(raw);
      return Array.isArray(rows) ? rows.filter(row => (row?.expires === null) === (area === 'sessionStorage')) : [];
    } catch { return []; }
  }
  function write(area,key,rows) {
    const raw = rows.length ? JSON.stringify(rows) : '';
    try {
      const storage = view[area];
      if (!raw) storage.removeItem(key);
      else if (storage.getItem(key) !== raw) {
        // Keep other viewer settings and archive entries safe from a site
        // filling storage. Don't evict a different site's preferences.
        if (storage.getItem(key) === null && Object.keys(storage).filter(k => k.startsWith(prefix)).length >= 64)
          throw new Error('Site storage full');
        storage.setItem(key,raw);
      }
      fallback.delete(area + key);
    } catch {
      // Private browsing or a full quota should not break the saved page.
      fallback.set(area + key,raw);
      if (fallback.size > 128) fallback.delete(fallback.keys().next().value);
    }
  }
  function save(key,rows) {
    write('localStorage',key,rows.filter(row => row.expires !== null));
    write('sessionStorage',key,rows.filter(row => row.expires === null));
  }
  function load(source,key) {
    const rows = [...read('localStorage',key),...read('sessionStorage',key)];
    const jar = cookieJar(source,rows);
    if (jar.entries().length !== rows.length) save(key,jar.entries());
    return jar;
  }
  // Reclaim expired entries even for sites that the reader never revisits.
  // Limit this scan to the first script-enabled page in a viewer session.
  function pruneExpired() {
    if (pruned) return;
    pruned = true;
    try {
      for (const key of Object.keys(view.localStorage)) {
        if (!key.startsWith(prefix)) continue;
        const rows = read('localStorage',key);
        const live = rows.filter(row => Number.isFinite(row?.expires) && row.expires > Date.now());
        if (live.length !== rows.length || !live.length) write('localStorage',key,live);
      }
    } catch { /* Storage is optional. */ }
  }

  function disconnect() {
    if (!active) return;
    view.removeEventListener('message',active.receive);
    active.port?.close();
    active = null;
  }
  function connect(frame,source) {
    disconnect();
    const key = siteKey(source);
    if (!key || !view.MessageChannel || !view.crypto?.getRandomValues) return '';
    pruneExpired();
    // This single-use capability is only in the fragment. It never goes to
    // the server. The trusted loader consumes it before parsing saved markup.
    const ticket = view.crypto.getRandomValues(new Uint32Array(4)).join('-');
    const binding = active = {key,source,receive};
    function receive(event) {
      if (active !== binding || !event.isTrusted || event.origin !== 'null' ||
          !frame.contentWindow || event.source !== frame.contentWindow ||
          event.data?.type !== 'site-cookies' || event.data.ticket !== ticket || event.ports.length !== 1) return;
      view.removeEventListener('message',receive);
      const port = binding.port = event.ports[0];
      // Reply only to this document, even if the frame has since navigated.
      port.postMessage(load(source,key).visible());
      let start = Date.now(), count = 0;
      port.onmessage = ({data}) => {
        if (active !== binding || typeof data !== 'string' || data.length > 4096) return;
        if (Date.now() - start >= 1000) { start = Date.now(); count = 0; }
        if (++count > 120) return;
        const jar = load(source,key);
        if (jar.set(data)) save(key,jar.entries());
      };
    }
    view.addEventListener('message',receive);
    return '?cookies=1#' + ticket;
  }
  function refresh() {
    if (active?.port) active.port.postMessage(load(active.source,active.key).visible());
  }
  view.addEventListener('storage', event => {
    if (event.key === null) fallback.clear();
    else fallback.delete('localStorage' + event.key);
    if (event.key === null || event.key === active?.key) refresh();
  });
  view.addEventListener('pageshow', event => { if (event.persisted) refresh(); });
  function has(source) {
    const key = siteKey(source);
    return !!key && load(source,key).entries().length > 0;
  }
  function clear(source) {
    const key = siteKey(source);
    if (!key) return;
    if (active?.key === key && active.port) {
      active.port.postMessage([]);
      disconnect();
    }
    save(key,[]);
  }
  return {connect,disconnect,has,clear};
}
