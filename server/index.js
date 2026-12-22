import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import compression from 'compression';
import express from 'express';
import { installAdmin } from './admin.js';
import { installAssets } from './assets.js';
import { closeCaptureBrowser } from './browser-capture.js';
import { installVerification } from './browser-verification.js';
import { createCaptureProcessor } from './capture-pool.js';
import { installCapture } from './capture-service.js';
import { logEvent } from './diagnostics.js';
import { installEffects } from './effects.js';
import { allowedPageRequest } from './extension-origin.js';
import { normalizeUrl } from './fetch.js';
import { createRenditions, installRenditions } from './renditions.js';
import { installReplay } from './replay.js';
import { createSpeech } from './speech.js';
import { createStore } from './store.js';
import { createBudget, createCaptureQueue, disconnectSignal } from './work.js';

try { loadEnvFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; }

function needsReaderAnchors(doc) {
  if (doc.captureVersion >= 7 || !doc.originalHtml || !doc.readerHtml?.includes('#')) return false;
  // Earlier captures resolved even bare fragments against the page URL.
  // Avoid parsing an entire snapshot for hashes on links to other pages.
  const source = (doc.finalUrl || doc.url).split('#')[0].replaceAll('&','&amp;');
  for (const [,href] of doc.readerHtml.matchAll(/\bhref=["']([^"'<>#]*)#[^"'<>]+["']/gi)) {
    if (!href || href === source) return true;
  }
  return false;
}

export function createApp({
  verificationManager, store = createStore(process.env.ARCHIVE_DB || 'data/archive.sqlite3'),
  capturePage, captureLimits, faviconLoader, adminPassword = process.env.ADMIN_PASSWORD,
  speech = createSpeech(), speechDirectory, resumeSpeech = false, imageReading, renderEffects,
  trustedProxies = process.env.TRUSTED_PROXIES,
} = {}) {
  const app = express();
  app.disable('x-powered-by');
  if (trustedProxies) app.set('trust proxy', trustedProxies);
  const read = id => store.read ? store.read(id) : store.get(id);
  const processor = createCaptureProcessor();
  const renditions = createRenditions({speech, directory:speechDirectory, resume:resumeSpeech});
  let closing = false;

  app.use((req,res,next) => {
    res.set({'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
    next();
  });
  app.get('/healthz', (_req,res) => res.set('Cache-Control','no-store').status(closing ? 503 : 200).json({ok:!closing}));
  app.use(compression({threshold:1024,level:4,filter:(req,res) => {
    if (req.path.startsWith('/api/admin/') || req.headers.range) return false;
    return compression.filter(req,res);
  }}));
  app.use('/api', (req,res,next) => {
    res.set('Cache-Control','no-store');
    if (closing) return res.set('Retry-After','5').status(503).json({error:'The service is restarting. Try again shortly.'});
    next();
  });
  const speechBudget = createBudget({burst:60,perMinute:120});
  app.post(['/api/speech','/api/snapshots/:id/speech-renditions','/api/speech-renditions/:id/{*action}'],speechBudget);
  app.post(['/api/effect-studio/render','/api/snapshots/:id/image-reading'],createBudget({burst:8,perMinute:12}));
  app.use('/api/snapshots/:id/speech-renditions',express.json({limit:'8mb'}));
  app.use('/api/snapshots/:id/image-reading',express.json({limit:'8mb'}));
  app.use('/api/effect-studio/render',express.json({limit:'64kb'}));
  app.use(express.json({limit:'16kb'}));

  installRenditions(app,store,renditions);
  app.post('/api/snapshots/:id/image-reading',async (req,res) => {
    if (!imageReading) return res.status(503).json({error:'Image reading is turned off.'});
    if (req.headers['sec-fetch-site'] === 'cross-site' || (req.headers.origin && ![`http://${req.headers.host}`,`https://${req.headers.host}`].includes(req.headers.origin))) return res.status(403).json({error:'Cross-origin image analysis is not allowed.'});
    if (!(store.has ? store.has(req.params.id) : read(req.params.id))) return res.status(404).json({error:'Snapshot not found.'});
    try { res.json(await imageReading.read(req.params.id,req.body?.url)); }
    catch (error) { res.status(422).json({error:error.message}); }
  });
  app.post('/api/speech',async (req,res) => {
    if (!allowedPageRequest(req)) return res.status(403).json({error:'Cross-origin speech is not allowed.'});
    try {
      const result = await speech.generate(req.body,disconnectSignal(res));
      if (!res.destroyed) res.json(result);
    } catch (error) {
      if ([429,503].includes(error.status)) res.set('Retry-After','5');
      if (!res.destroyed) res.status(error.status || 422).json({error:error.message});
    }
  });
  installEffects(app,speech,renderEffects);
  const requireAdmin = installAdmin(app,adminPassword);
  installVerification(app,requireAdmin,verificationManager);
  app.get('/api/admin/snapshots',requireAdmin,(_req,res) => res.json(store.list()));
  app.get('/api/snapshots',(req,res,next) => {
    if (typeof req.query.url === 'string' && req.query.url.trim()) {
      let url;
      try { url = normalizeUrl(req.query.url); }
      catch (error) { return res.status(400).json({error:error.message}); }
      const limit = Number(req.query.limit ?? 100);
      const before = req.query.before;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
          (before !== undefined && (typeof before !== 'string' || !before || before.length > 128))) {
        return res.status(400).json({error:'Invalid version range.'});
      }
      return res.json(store.list(url,{limit,before}));
    }
    requireAdmin(req,res,next);
  },(_req,res) => res.json(store.list()));
  const queue = installCapture(app,{
    store, capturePage:capturePage || processor.capture, isAdmin:requireAdmin.authorized, limits:captureLimits,
  });

  // Only pre-icon archives require another parse. Keep this optional work
  // off the HTTP thread, share it per snapshot and back off missing sources.
  const iconQueue = createCaptureQueue({concurrency:1,capacity:4,waitMs:5000});
  const missingIcons = new Map();
  const recoverIcons = faviconLoader || processor.icons;
  app.get('/api/snapshots/:id/favicons',async (req,res) => {
    const doc = read(req.params.id);
    if (!doc) return res.status(404).json({error:'Snapshot not found.'});
    let icons = doc.favicons ?? store.recoveredFavicons(doc.id);
    if (!icons && !(missingIcons.get(doc.id) > Date.now())) {
      icons = await iconQueue.submit(doc.id,async signal => {
        const result = await recoverIcons(doc,signal);
        signal.throwIfAborted();
        missingIcons.delete(doc.id);
        if (result.length) store.saveRecoveredFavicons(doc.id,result);
        else {
          missingIcons.set(doc.id,Date.now() + 300_000);
          if (missingIcons.size > 1000) missingIcons.delete(missingIcons.keys().next().value);
        }
        return result;
      },disconnectSignal(res)).catch(() => []);
    }
    if (!res.destroyed) res.set('Cache-Control',icons?.length ? 'private, max-age=3600' : 'private, max-age=300').json({icons:icons || []});
  });
  // Older Reader copies lost their fragment targets during sanitization.
  // Re-extract only affected pages off the HTTP thread. Cache alongside the
  // bounded document cache, leaving the immutable saved version untouched.
  const readerQueue = createCaptureQueue({concurrency:1,capacity:4,waitMs:5000});
  const readers = new WeakMap();
  app.get('/api/snapshots/:id',async (req,res) => {
    const doc = read(req.params.id);
    if (!doc) return res.status(404).json({error:'Snapshot not found.'});
    const {originalHtml, favicons, ...data} = doc;
    if (needsReaderAnchors(doc)) {
      if (!readers.has(doc)) {
        try {
          const reader = await readerQueue.submit(doc.id,signal => processor.reader(doc,signal),disconnectSignal(res));
          readers.set(doc,reader);
        } catch { /* Retain the stored Reader if recovery is busy or unavailable. */ }
      }
      if (res.destroyed) return;
      Object.assign(data,readers.get(doc));
    }
    if (req.query.view === 'reader') { delete data.blocks; delete data.text; }
    res.json(data);
  });
  installReplay(app,read);
  installAssets(app);
  app.use((error,req,res,next) => {
    if (res.headersSent) return next(error);
    if (res.destroyed) return;
    if (error.type === 'entity.too.large') return res.status(413).json({error:'This request is too large.'});
    if (error.status >= 400 && error.status < 500) return res.status(error.status).json({error:'Invalid request.'});
    logEvent('request.failed',{code:error.code,errorType:error.name});
    res.status(500).json({error:'The request could not be completed. Please try again.'});
  });

  app.locals.shutdown = async () => {
    if (closing) return;
    closing = true;
    queue.close();
    iconQueue.close();
    readerQueue.close();
    renditions.close();
    speech.close?.();
    await processor.close();
    store.close?.();
  };
  return app;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 28767);
  const app = createApp({resumeSpeech:true});
  const server = app.listen(port,process.env.HOST || '127.0.0.1', () => {
    console.log(`Voicesite is running at http://localhost:${server.address().port}`);
  });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    const closed = new Promise(resolve => server.close(resolve));
    const deadline = setTimeout(() => server.closeAllConnections(),10_000);
    deadline.unref();
    await closed;
    clearTimeout(deadline);
    await Promise.all([app.locals.shutdown(), closeCaptureBrowser()]);
  };
  for (const signal of ['SIGTERM','SIGINT']) process.once(signal,stop);
}
