import { randomBytes } from 'node:crypto';
import { archiveTheme } from './archive-theme.js';
import { archiveLinks } from '../web/archive-links.js';
import { footnoteIndex } from '../web/footnotes.js';
import { readingSurface } from '../web/reading.js';
import { cookieJar } from '../web/site-cookies.js';

// Run before the saved page's scripts, including inline startup code.
function preparePage(source, jar, alternate) {
  document.currentScript?.remove();
  if (window === parent) return;
  // A <base> resolves resources, but client-side routers read location. Keep
  // the frame on this origin and the viewer on its saved version.
  try {
    const url = new URL(source);
    history.replaceState(history.state, '', location.origin + url.pathname + url.search);
  } catch {
    // WebKit locks down path changes. Navigate before requesting any
    // preferences so only the new document can receive the private port.
    if (alternate) {
      location.replace(location.origin + alternate + location.hash);
      return false;
    }
    try { history.replaceState(null,'',location.href.split('#')[0]); } catch {}
  }
  // Native cookie access still throws in the opaque sandbox. Only intercept
  // this document's JS property, never the browser's actual cookie store.
  Object.defineProperty(document, 'cookie', {
    configurable:true, get:jar?.get || (() => ''), set:jar?.set || (() => {}),
  });
}

// In the viewer, wait for this document's private port before parsing any
// untrusted markup. Even the first inline script may read a saved preference.
function startReplay(html, source, makeJar, prepare, alternate) {
  addEventListener('DOMContentLoaded', () => {
    const ticket = location.hash.slice(1);
    const channel = parent !== window && ticket && window.MessageChannel ? new MessageChannel() : null;
    const port = channel?.port1;
    const jar = makeJar(source, [], port?.postMessage.bind(port));
    document.open();
    if (prepare(source,jar,alternate) === false) return;
    function render() {
      if (!html) return;
      document.write(html);
      html = null;
      document.close();
    }
    if (!channel) return render();
    const timer = setTimeout(() => { port.close(); render(); }, 1500);
    port.onmessage = event => {
      clearTimeout(timer);
      jar.reset(event.data);
      render();
    };
    parent.postMessage({type:'site-cookies', ticket}, location.origin, [channel.port2]);
  }, {once:true});
}

function alternatePath(doc) {
  const {pathname} = new URL(doc.finalUrl || doc.url);
  // A captured URL must never select an API, another snapshot or a host.
  if (pathname.length > 4096 || !/^\/[\w~-]/.test(pathname) ||
      /^\/(?:api|assets|snapshots|healthz)(?:\/|$)/i.test(pathname) || /%2f|%5c/i.test(pathname)) return null;
  return pathname + '?__voicesite_replay=' + encodeURIComponent(doc.id);
}

export function installReplay(app, read) {
  app.get('/snapshots/:id/original', (req, res) => {
    const doc = read(req.params.id); if (!doc) return res.status(404).send('Snapshot not found.');
    const withCookies = !doc.scriptsDisabled && !!(doc.finalUrl || doc.url) && req.query.cookies === '1';
    const alternate = withCookies && req.get('Sec-Fetch-Dest') === 'iframe' ? alternatePath(doc) : null;
    replay(doc,res,withCookies,alternate);
  });
  app.use((req,res,next) => {
    if (req.method !== 'GET' || req.get('Sec-Fetch-Dest') !== 'iframe' ||
        !req.url.includes('?__voicesite_replay=')) return next();
    const id = req.query.__voicesite_replay;
    const doc = typeof id === 'string' && id.length <= 128 && read(id);
    if (!doc || doc.scriptsDisabled || alternatePath(doc) !== req.url) return res.sendStatus(404);
    replay(doc,res,true,null);
  });
  function replay(doc,res,withCookies,alternate) {
    const nonce = randomBytes(18).toString('base64');
    const scripts = doc.scriptsDisabled ? `'nonce-${nonce}'` : "https: http: data: blob: 'unsafe-inline' 'unsafe-eval'";
    res.set('Content-Security-Policy', `default-src https: http: data: blob:; script-src ${scripts}; style-src https: http: data: 'unsafe-inline'; img-src https: http: data: blob:; font-src https: http: data:; connect-src https: http: wss: ws:; object-src 'none'; frame-ancestors 'self'; base-uri https: http:; form-action https: http:; sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads`);
    res.set('Cache-Control', 'no-store');
    const source = doc.finalUrl || doc.url || '';
    const encoded = JSON.stringify(source).replaceAll('<','\\u003c');
    let html = doc.originalHtml;
    if (!doc.scriptsDisabled && source && !withCookies) {
      const setup = `<script>(${preparePage.toString()})(${encoded});</script>`;
      // Captures are serialized HTML with an explicit head, even when the
      // source omitted it. Leave the doctype and document attributes intact.
      html = html.replace(/<head(?:\s(?:[^">]|"[^"]*")*)?>/i, head => head + setup);
    }
    const bridge = `<script nonce="${nonce}">(() => {
      const send = (type, payload) => parent.postMessage({voicesite: true, type, ...payload}, '*');
      const setTheme = (${archiveTheme.toString()})(document);
      // Theme messages must work even when the saved page cannot initialize speech.
      addEventListener('message', event => {
        if (event.source !== parent || !event.data?.voicesite || event.data.type !== 'theme') return;
        setTheme(event.data.dark === true);
      });
      let buildToken, pendingBuild, surface;
      const source = ${encoded} || document.baseURI;
      (${archiveLinks.toString()})(document, source, location.origin, path => send('navigate', {path}), () => surface?.setFollowing(false), document.baseURI);
      surface = (${readingSurface.toString()})(document.body, (words,limited) => send('words', {words,limited,token:buildToken}), index => send('read', {index}), enabled => send('follow', {enabled}), 100000, ${footnoteIndex.toString()});
      // A frame can finish loading before its parent gives it a viewport.
      // Scanning then would report an empty page and replace valid mappings.
      function buildWhenVisible() {
        if (!pendingBuild || !innerWidth || !innerHeight) return;
        const {token, imageText} = pendingBuild;
        pendingBuild = null;
        buildToken = token;
        surface.build(imageText);
      }
      addEventListener('resize', buildWhenVisible);
      addEventListener('pageshow', buildWhenVisible);
      document.addEventListener('visibilitychange', buildWhenVisible);
      addEventListener('message', event => {
        if (event.source !== parent || !event.data?.voicesite) return;
        if (event.data.type === 'images') send('images', {urls:surface.images(), token:event.data.token});
        if (event.data.type === 'build') { pendingBuild = event.data; buildWhenVisible(); }
        if (event.data.type === 'anchor') send('anchor', {anchor:surface.anchor(), token:event.data.token});
        if (event.data.type === 'restore') surface.restore(event.data.anchor);
        if (event.data.type === 'highlight') surface.highlight(event.data.index, event.data.mode, event.data.rebuild === true);
        if (event.data.type === 'follow') surface.setFollowing(event.data.enabled === true);
      });
      send('ready', {});
    })();</script>`;
    if (withCookies) {
      // Encode the entire saved document as data. In particular a literal
      // </script> in the capture must never end the trusted loader early.
      const payload = JSON.stringify(html + bridge).replaceAll('<','\\u003c');
      const route = JSON.stringify(alternate).replaceAll('<','\\u003c');
      return res.type('html').send(`<!doctype html><meta charset="utf-8"><script>(${startReplay.toString()})(${payload},${encoded},${cookieJar.toString()},${preparePage.toString()},${route});</script>`);
    }
    res.type('html').send(html + bridge);
  }
}
