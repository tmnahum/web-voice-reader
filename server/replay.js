import { randomBytes } from 'node:crypto';
import { archiveTheme } from './archive-theme.js';
import { archiveLinks } from '../web/archive-links.js';
import { readingSurface } from '../web/reading.js';

export function installReplay(app, read) {
  app.get('/snapshots/:id/original', (req, res) => {
    const doc = read(req.params.id); if (!doc) return res.status(404).send('Snapshot not found.');
    const nonce = randomBytes(18).toString('base64');
    const scripts = doc.scriptsDisabled ? `'nonce-${nonce}'` : "https: http: data: blob: 'unsafe-inline' 'unsafe-eval'";
    res.set('Content-Security-Policy', `default-src https: http: data: blob:; script-src ${scripts}; style-src https: http: data: 'unsafe-inline'; img-src https: http: data: blob:; font-src https: http: data:; connect-src https: http: wss: ws:; object-src 'none'; frame-ancestors 'self'; base-uri https: http:; form-action https: http:; sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads`);
    res.set('Cache-Control', 'no-store');
    const bridge = `<script nonce="${nonce}">(() => {
      const send = (type, payload) => parent.postMessage({voicesite: true, type, ...payload}, '*');
      const setTheme = (${archiveTheme.toString()})(document);
      // Theme messages must work even when the saved page cannot initialize speech.
      addEventListener('message', event => {
        if (event.source !== parent || !event.data?.voicesite || event.data.type !== 'theme') return;
        setTheme(event.data.dark === true);
      });
      (${archiveLinks.toString()})(document, document.baseURI, location.origin, path => send('navigate', {path}));
      let buildToken, pendingBuild;
      const surface = (${readingSurface.toString()})(document.body, (words,limited) => send('words', {words,limited,token:buildToken}), index => send('read', {index}), enabled => send('follow', {enabled}), 100000);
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
        if (event.data.type === 'highlight') surface.highlight(event.data.index, event.data.mode);
        if (event.data.type === 'follow') surface.setFollowing(event.data.enabled === true);
      });
      send('ready', {});
    })();</script>`;
    res.type('html').send(doc.originalHtml + bridge);
  });
}
