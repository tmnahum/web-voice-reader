import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { voices } from './speech.js';
import { disconnectSignal } from './work.js';

export function validateEffects(body) {
  if (!Array.isArray(body?.words) || !body.words.length || body.words.length > 300) throw new Error('Enter some text (up to 600 characters).');
  const words = body.words.map(w => {
    if (typeof w?.text !== 'string' || !w.text || /\s/u.test(w.text)) throw new Error('Invalid word.');
    return {text:w.text, italic:w.italic === true, caps:w.caps === true, link:w.link === true};
  });
  if (words.map(w => w.text).join(' ').length > 600) throw new Error('Keep this listening sample to 600 characters.');
  const settings = {};
  for (const kind of ['italic','caps','link']) {
    const value = body.settings?.[kind];
    if (!value || typeof value.enabled !== 'boolean') throw new Error('Invalid effect settings.');
    settings[kind] = {enabled:value.enabled};
    for (const [key, min, max] of [['pitch',-4,4],['gain',-6,6],['stretch',1,1.4],['echo',0,.6]]) {
      if (!Number.isFinite(value[key]) || value[key] < min || value[key] > max) throw new Error(`Invalid ${key} setting.`);
      settings[kind][key] = value[key];
    }
  }
  if (!voices.includes(body.voice)) throw new Error('Choose an available voice.');
  return {words, settings, voice:body.voice};
}

export function renderEffects(input, signal) {
  return new Promise((resolve,reject) => {
    signal?.throwIfAborted();
    const python = process.env.EFFECTS_PYTHON || fileURLToPath(new URL('../.venv-effects/bin/python', import.meta.url));
    const child = spawn(python, [fileURLToPath(new URL('./effects-worker.py', import.meta.url))], {stdio:['pipe','pipe','inherit']});
    let output = '', done = false;
    function finish(error, result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',cancel);
      if (error) {
        child.kill('SIGKILL');
        reject(error);
      } else resolve(result);
    }
    const cancel = () => finish(signal.reason);
    const failed = () => finish(new Error('Audio processing failed. Please try again.'));
    const timer = setTimeout(() => finish(new Error('Audio processing timed out.')),30_000);
    signal?.addEventListener('abort',cancel,{once:true});
    child.stdout.on('data', data => {
      output += data;
      if (output.length > 20_000_000) failed();
    });
    child.stdout.on('error',failed);
    child.on('error', () => finish(Object.assign(new Error('Audio effects are temporarily unavailable.'),{status:503})));
    child.stdin.on('error',failed);
    child.on('close', code => {
      if (done) return;
      try {
        const result = JSON.parse(output);
        if (code || result.error || !result.audio || !Array.isArray(result.words)) return failed();
        finish(null,result);
      } catch { failed(); }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

export function installEffects(app, speech, render = renderEffects) {
  let active = 0;
  app.post('/api/effect-studio/render', async (req, res) => {
    if (req.headers['sec-fetch-site'] === 'cross-site' || (req.headers.origin && ![`http://${req.headers.host}`, `https://${req.headers.host}`].includes(req.headers.origin))) return res.status(403).json({error:'Cross-origin processing is not allowed.'});
    let input;
    try { input = validateEffects(req.body); }
    catch (error) { return res.status(400).json({error:error.message}); }
    if (active >= 2) return res.set('Retry-After','5').status(429).json({error:'The studio is busy. Try again in a moment.'});
    const signal = disconnectSignal(res);
    active++;
    try {
      const source = await speech.generate({text:input.words.map(w => w.text).join(' '), voice:input.voice},signal);
      signal.throwIfAborted();
      const processed = await render({...input, source},signal);
      signal.throwIfAborted();
      res.set('Cache-Control','no-store').json({original:source, processed});
    } catch (error) {
      if (signal.aborted) return;
      if ([429,503].includes(error.status)) res.set('Retry-After','5');
      res.status(error.status || 422).json({error:error.message});
    }
    finally { active--; }
  });
}
