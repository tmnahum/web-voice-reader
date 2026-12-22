import {parentPort} from 'node:worker_threads';
import {captureDocument, PageContentError} from './capture.js';
import {loadFavicons} from './favicons.js';
import {needsRendering} from './page-readiness.js';
import {recoverReader} from './reader.js';
import {withDiagnosticContext} from './diagnostics.js';

// No browser handles or database connections cross the worker boundary.
parentPort.on('message', ({type, url, mode, response, doc, context}) => {
  void withDiagnosticContext(context, async () => {
    try {
      if (type === 'reader') {
        parentPort.postMessage({result:recoverReader(doc)});
        return;
      }
      if (type === 'icons') {
        parentPort.postMessage({result:await loadFavicons(doc)});
        return;
      }
      response.body = Buffer.from(response.body.buffer, response.body.byteOffset, response.body.byteLength);
      const result = type === 'inspect' ? needsRendering(response) : await captureDocument(url,response,mode);
      parentPort.postMessage({result});
    } catch (error) {
      // A parser exception may contain source markup or internal file paths.
      parentPort.postMessage({error:error instanceof PageContentError ? error.message : 'We couldn’t read this page. Try another article.'});
    }
  });
});
