import { Worker } from 'node:worker_threads';
import { createPageFetcher } from './browser-capture.js';
import { diagnosticContext } from './diagnostics.js';

// The admission queue bounds active captures. Reuse one worker per active
// parsing task, so large DOMs do not block audio playback or other readers.
export function createCaptureProcessor({fetcher, browser, idleMs = 60_000, timeoutMs = 65_000} = {}) {
  const workers = new Set();
  let closed = false;
  function retire(slot) {
    clearTimeout(slot.idle);
    workers.delete(slot);
    return slot.worker.terminate();
  }
  function createSlot() {
    const worker = new Worker(new URL('./capture-worker.js',import.meta.url), {
      execArgv:[],
    });
    const slot = {worker};
    workers.add(slot);
    worker.on('message', ({result,error}) => {
      if (slot.finish) slot.finish(error ? new Error(error) : null, result);
    });
    const stopped = () => {
      workers.delete(slot);
      clearTimeout(slot.idle);
      slot.finish?.(new Error('The page processor stopped. Try saving the page again.'));
    };
    worker.on('error',stopped);
    worker.on('exit',stopped);
    return slot;
  }
  function processPage(message, signal) {
    return new Promise((resolve,reject) => {
      signal?.throwIfAborted();
      if (closed) throw new Error('Capture is shutting down.');
      const slot = [...workers].find(slot => !slot.finish) || createSlot();
      clearTimeout(slot.idle);
      const stop = error => {
        void retire(slot);
        slot.finish(error);
      };
      const cancel = () => stop(signal.reason);
      const timer = setTimeout(() => stop(new Error('Processing this page timed out. Try a simpler page.')),timeoutMs);
      slot.finish = (error,result) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort',cancel);
        slot.finish = null;
        if (workers.has(slot)) {
          slot.worker.unref();
          slot.idle = setTimeout(() => void retire(slot), idleMs);
          slot.idle.unref();
        }
        if (error) reject(error);
        else resolve(result);
      };
      signal?.addEventListener('abort',cancel,{once:true});
      slot.worker.ref();
      try { slot.worker.postMessage({...message,context:diagnosticContext()}); }
      catch (error) { stop(error); }
    });
  }
  const fetchPage = createPageFetcher({fetcher, browser, inspect:(response,signal) => processPage({type:'inspect', response},signal)});
  return {
    reader({url,finalUrl,originalHtml},signal) {
      return processPage({type:'reader',doc:{url,finalUrl,originalHtml}},signal);
    },
    icons({url,finalUrl,originalHtml},signal) {
      return processPage({type:'icons',doc:{url,finalUrl,originalHtml}},signal);
    },
    async capture(url, _unused, {mode = 'auto', signal, interactive = false} = {}) {
      const response = await fetchPage(url, interactive ? Infinity : 16_000_000, mode, {interactive,signal});
      if (!/\b(text\/html|application\/xhtml\+xml)\b/i.test(response.type)) throw new Error('This URL is not an HTML page. Try a web article instead.');
      return processPage({type:'capture',url,response,mode}, signal);
    },
    async close() {
      closed = true;
      await Promise.all([...workers].map(retire));
    },
  };
}
