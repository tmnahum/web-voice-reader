import { allowedPageRequest } from './extension-origin.js';
import { normalizeUrl } from './fetch.js';
import { captureDiagnostics } from './diagnostics.js';
import { createCaptureQueue, createBudget, disconnectSignal } from './work.js';

function captureMessage(error) {
  const code = String(error.cause?.code ?? error.code ?? '');
  if (code.startsWith('ERR_SQLITE')) return 'The page could not be saved. Please try again.';
  if (['ENOTFOUND','EAI_AGAIN','ENODATA'].includes(code)) return 'We couldn’t find this site. Check the address and try again.';
  if (error.name === 'TimeoutError' || code === 'ETIMEDOUT' || code.endsWith('_TIMEOUT')) {
    return 'The site took too long to respond. Try again in a moment.';
  }
  if (error.name === 'AbortError') return 'The capture was interrupted. Please try again.';
  if (error instanceof TypeError || /^(ECONN|ENET|EHOST|UND_ERR_|ERR_TLS_|CERT_)/.test(code)) {
    return 'We couldn’t reach this page. Check that the link opens in your browser and try again.';
  }
  return error.message || 'This page could not be captured.';
}

export function installCapture(app, {store, capturePage, isAdmin, limits = {}}) {
  const queue = createCaptureQueue(limits);
  const budget = createBudget({burst:12,perMinute:20,...limits.budget});
  app.post('/api/capture', (req,res,next) => {
    if (!allowedPageRequest(req)) return res.status(403).json({error:'Cross-origin captures are not allowed.'});
    let url;
    try { url = normalizeUrl(req.body?.url); }
    catch (error) { return res.status(400).json({error:error.message}); }
    const mode = req.body.mode ?? 'auto';
    if (!['auto','html','browser'].includes(mode)) return res.status(400).json({error:'Invalid capture mode.'});
    if (req.body.fresh !== undefined && typeof req.body.fresh !== 'boolean') return res.status(400).json({error:'Invalid refresh option.'});
    if (!req.body.fresh && mode === 'auto') {
      const existing = store.latest ? store.latest(url) : store.list(url)[0];
      if (existing?.wordCount > 0) return res.json(existing);
    }
    const interactive = isAdmin(req);
    if (mode === 'browser' && !interactive) return res.status(401).json({
      error:'Sign in as an administrator to use interactive capture.', requiresAdmin:true,
    });
    const key = JSON.stringify([url,mode,interactive]);
    res.locals.capture = {key,url,mode,interactive};
    if (queue.has(key)) return next();
    return budget(req,res,next);
  }, async (req,res) => {
    const {key,url,mode,interactive} = res.locals.capture;
    try {
      const doc = await queue.submit(key, signal => captureDiagnostics(url, async () => {
        const page = await capturePage(url, undefined, {mode,interactive,signal});
        signal.throwIfAborted();
        return store.save(page);
      }), disconnectSignal(res));
      if (res.destroyed) return;
      res.json({id:doc.id, unchanged:doc.unchanged, capturedAt:doc.capturedAt, url:doc.url,
        finalUrl:doc.finalUrl, title:doc.title, wordCount:doc.wordCount});
    } catch (error) {
      if (res.destroyed) return;
      if (error.status === 429) res.set('Retry-After','5');
      if (error.verificationId && interactive) return res.status(409).json({error:error.message, verificationId:error.verificationId});
      return res.status(error.status === 429 ? 429 : 422).json({error:captureMessage(error)});
    }
  });
  return queue;
}
