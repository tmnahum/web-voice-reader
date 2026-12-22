import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, openSync, readSync, closeSync, fstatSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { voices } from './speech.js';
import { splitReading } from '../web/reading.js';
import { logEvent } from './diagnostics.js';
import { disconnectSignal } from './work.js';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validId = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
const parse = path => JSON.parse(readFileSync(path,'utf8'));
function save(path, value) {
  writeFileSync(path + '.tmp',JSON.stringify(value));
  renameSync(path + '.tmp',path);
}
const notFound = () => Object.assign(new Error('Saved speech not found.'),{status:404});
const busy = () => Object.assign(new Error('Audio generation is busy. Please try again shortly.'),{status:429});
const unavailable = () => Object.assign(new Error('Saved audio is temporarily unavailable. Try again shortly.'),{status:503});
function waveSize(audio) {
  const header = Buffer.from(audio.slice(0,16),'base64');
  if (header.length !== 12 || header.toString('latin1',0,4) !== 'RIFF' || header.toString('latin1',8,12) !== 'WAVE') return 0;
  const bytes = header.readUInt32LE(4) + 8;
  return bytes > 44 ? bytes : 0;
}

function validClip(clip) {
  if (typeof clip?.audio !== 'string' || !Array.isArray(clip.words)) return false;
  const size = waveSize(clip.audio);
  return size > 0 && size === Buffer.byteLength(clip.audio,'base64') && clip.words.every(word =>
    Number.isInteger(word?.index) && word.index >= 0 && Number.isFinite(word.start) && Number.isFinite(word.end));
}

// New files put duration first. A status request needs only a small header,
// even for a complete book. Legacy clips are still valid in their old order.
function clipDuration(path) {
  let fd;
  try {
    fd = openSync(path,'r');
    const header = Buffer.allocUnsafe(128);
    const length = readSync(fd,header,0,header.length,0);
    const match = header.toString('utf8',0,length).match(/^\{"duration":(null|[\d.eE+-]+),"audio":"([^"]{16})/);
    if (match) {
      const bytes = waveSize(match[2]);
      const duration = match[1] === 'null' ? null : Number(match[1]);
      if (!bytes || (duration !== null && !(Number.isFinite(duration) && duration > 0))) return;
      // Detect partial writes without reading the entire base64 payload.
      const end = fstatSync(fd).size - 1;
      if (end < match[0].length - 16 + Math.ceil(bytes/3) * 4) return;
      if (readSync(fd,header,0,1,end) === 1 && header[0] === 125) return duration;
      return;
    }
    const clip = parse(path);
    if (validClip(clip)) return Number.isFinite(clip.duration) ? clip.duration : null;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw unavailable();
  } finally { if (fd !== undefined) closeSync(fd); }
}

// Immutable snapshot/view/voice/text manifests share clips by voice and text.
// The queue file indexes only requested full narrations, so normal restarts
// no longer read every previously registered page.
export function createRenditions({speech, directory = process.env.SPEECH_DIR || 'data/speech', resume = true, capacity = 12}) {
  const root = resolve(directory), manifests = join(root,'renditions'), clips = join(root,'clips');
  const queuePath = join(root,'queue.json');
  mkdirSync(manifests,{recursive:true});
  mkdirSync(clips,{recursive:true});
  const jobs = new Map(), pending = new Map(), durations = new Map(), background = new Map();
  const manifestPath = id => join(manifests,id + '.json');
  const clipPath = id => join(clips,id + '.json');
  let pumping = false, closed = false, priority = 0, characters = 0, retry;

  function remember(job) {
    if (jobs.has(job.id)) jobs.delete(job.id);
    else characters += job.size;
    jobs.set(job.id,job);
    while (jobs.size > 1 && (jobs.size > 64 || characters > 8_000_000)) {
      const [id,old] = jobs.entries().next().value;
      jobs.delete(id);
      characters -= old.size;
    }
    return job;
  }

  function get(id) {
    if (!validId(id)) throw notFound();
    if (jobs.has(id)) return remember(jobs.get(id));
    try {
      const job = parse(manifestPath(id));
      if (job?.id !== id || !voices.includes(job.voice) || !Array.isArray(job.chunks) || !job.chunks.length ||
          job.chunks.some(c => !validId(c?.key) || !Number.isInteger(c.start) || typeof c.text !== 'string')) throw notFound();
      // Bookkeeping is kept out of serialized manifests.
      Object.defineProperty(job,'size',{value:job.chunks.reduce((n,c) => n + c.text.length + 100,0)});
      return remember(job);
    } catch (error) {
      if (error.code && error.code !== 'ENOENT') throw unavailable();
      throw notFound();
    }
  }

  function record(key,value) {
    durations.delete(key);
    durations.set(key,{value, expires:Date.now() + 30_000});
    if (durations.size > 16_384) durations.delete(durations.keys().next().value);
    return value;
  }
  function duration(key) {
    const cached = durations.get(key);
    if (cached && cached.expires > Date.now()) return cached.value;
    return record(key,clipDuration(clipPath(key)));
  }
  function describe(job) {
    let ready = 0, generating = false;
    const chunks = job.chunks.map(({start,key}) => {
      const seconds = duration(key);
      if (seconds !== undefined) ready++;
      else if (pending.has(key)) generating = true;
      return {start,ready:seconds !== undefined,duration:seconds ?? null};
    });
    const complete = ready === chunks.length;
    const fullGeneration = background.has(job.id) && !complete;
    const error = complete ? null : job.error || null;
    return {id:job.id,voice:job.voice,view:job.view,chunks,ready,total:chunks.length,fullGeneration,
      status:complete ? 'complete' : error ? 'error' : fullGeneration || generating ? 'generating' : 'idle',error};
  }

  async function loadOrGenerate(part, input, priority, playback) {
    const file = clipPath(part.key);
    if (duration(part.key) !== undefined) {
      try {
        const clip = JSON.parse(await readFile(file,'utf8'));
        if (validClip(clip)) return clip;
      } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw unavailable();
      }
      // Recover missing or interrupted files on demand.
      record(part.key,undefined);
    }
    const result = await speech.generate(input,undefined,priority,playback);
    if (!validClip(result)) throw new Error('This passage could not be narrated. Please retry.');
    const seconds = Number.isFinite(result.duration) && result.duration >= 0 ? result.duration : null;
    try { save(file,{duration:seconds,audio:result.audio,words:result.words}); }
    catch { throw unavailable(); }
    record(part.key,seconds);
    return result;
  }

  async function chunk(id,index,{priority = 0,playback = true,signal} = {}) {
    const job = get(id), part = job.chunks[index];
    if (!Number.isInteger(index) || !part) throw new Error('Speech chunk not found.');
    const input = {voice:job.voice,text:part.text};
    let entry = pending.get(part.key);
    if (entry) {
      speech.prioritize?.(input,priority,playback);
    } else {
      const work = loadOrGenerate(part,input,priority,playback).finally(() => pending.delete(part.key));
      entry = {work,readers:0};
      pending.set(part.key,entry);
    }
    if (!signal) return entry.work;
    // Seeking aborts the old HTTP request. Only give up its place in the
    // playback queue when no other reader is waiting for this same clip.
    entry.readers++;
    function leave() {
      if (--entry.readers === 0 && pending.get(part.key) === entry) speech.releasePlayback?.(input);
    }
    if (signal.aborted) leave();
    else signal.addEventListener('abort',leave,{once:true});
    try { return await entry.work; }
    finally { signal.removeEventListener('abort',leave); }
  }

  function saveQueue() {
    try { save(queuePath,[...background.keys()]); }
    catch { throw unavailable(); }
  }
  function restoreQueue() {
    try {
      const ids = parse(queuePath);
      if (Array.isArray(ids) && ids.every(validId)) {
        for (const id of ids) background.set(id,0);
        return;
      }
    } catch (error) {
      if (error.code && error.code !== 'ENOENT') throw unavailable();
    }
    // One-time migration for archives written before the queue index.
    for (const file of readdirSync(manifests)) {
      const id = file.slice(0,-5);
      if (!file.endsWith('.json') || !validId(id)) continue;
      try { if (get(id).generateAll) background.set(id,0); }
      catch (error) { if (error.status !== 404) throw error; }
    }
    saveQueue();
  }

  async function pump() {
    if (pumping || closed || retry) return;
    pumping = true;
    try {
      while (!closed && background.size) {
        // Rotate after one clip, resuming from each job's previous position.
        const [id,from] = background.entries().next().value;
        let job;
        try { job = get(id); }
        catch (error) {
          if (error.status !== 404) throw error;
          background.delete(id);
          saveQueue();
          continue;
        }
        let index = from;
        while (index < job.chunks.length && duration(job.chunks[index].key) !== undefined) index++;
        if (index < job.chunks.length) {
          try {
            await chunk(id,index,{playback:false});
            if (closed) return;
            background.delete(id);
            background.set(id,index+1);
            continue;
          } catch (error) {
            if (closed) return;
            if (error.status === 429) {
              retry = setTimeout(() => { retry = null; void pump(); },2000);
              retry.unref();
              return;
            }
            job.error = error.message;
          }
        }
        job.generateAll = false;
        save(manifestPath(id),job);
        background.delete(id);
        saveQueue();
      }
    } catch (error) {
      logEvent('speech.queue_failed',{code:error.code,errorType:error.name});
      for (const id of background.keys()) {
        const job = jobs.get(id);
        if (job) job.error = unavailable().message;
      }
      background.clear();
    } finally { pumping = false; }
  }

  if (resume) {
    restoreQueue();
    queueMicrotask(pump);
  }
  return {
    ensure(snapshot,{voice,view,words,playbackWord}) {
      if (!voices.includes(voice) || !['reader','original'].includes(view) || !Array.isArray(words) || !words.length ||
          words.length > 100_000 || words.some(w => typeof w?.text !== 'string' || !w.text.trim() ||
            /\s/u.test(w.text) || w.text.length > 600 || !Number.isInteger(w.sentence))) throw new Error('Invalid page text or voice.');
      if (playbackWord !== undefined && (!Number.isInteger(playbackWord) || playbackWord < 0 || playbackWord >= words.length)) throw new Error('Invalid playback word.');
      words = words.map(({text,sentence}) => ({text,sentence}));
      const id = hash({version:1,snapshot,voice,view,words});
      let job;
      try { job = get(id); }
      catch (error) {
        if (error.status !== 404) throw error;
        const chunks = splitReading(words,0,450,100).map(c => ({...c,key:hash({version:1,voice,text:c.text})}));
        try { save(manifestPath(id),{id,snapshot,voice,view,chunks,generateAll:false}); }
        catch { throw unavailable(); }
        job = get(id);
      }
      if (playbackWord !== undefined) {
        this.prioritize(id,job.chunks.findLastIndex(chunk => chunk.start <= playbackWord),false);
      }
      return describe(job);
    },
    status(id) { return describe(get(id)); },
    generate(id) {
      const job = get(id);
      if (!background.has(id)) {
        if (background.size >= capacity) throw busy();
        delete job.error;
        job.generateAll = true;
        background.set(id,0);
        try {
          save(manifestPath(id),job);
          saveQueue();
        } catch {
          background.delete(id);
          job.generateAll = false;
          throw unavailable();
        }
      }
      void pump();
      return describe(job);
    },
    prioritize(id,index,includeStatus = true) {
      const job = get(id);
      if (!Number.isInteger(index) || !job.chunks[index]) throw new Error('Speech chunk not found.');
      delete job.error;
      const batch = ++priority * 4;
      for (let n = index; n < Math.min(index+3,job.chunks.length); n++) {
        if (duration(job.chunks[n].key) !== undefined) continue;
        void chunk(id,n,{priority:batch + 3 - (n-index),playback:n === index}).catch(error => {
          if (!closed && n === index && error.status !== 429) job.error = error.message;
        });
      }
      if (includeStatus) return describe(job);
    },
    chunk,
    close() { closed = true; clearTimeout(retry); },
  };
}

export function installRenditions(app,store,renditions) {
  const sameOrigin = (req,res,next) => {
    if (req.headers['sec-fetch-site'] === 'cross-site' || (req.headers.origin && ![`http://${req.headers.host}`,`https://${req.headers.host}`].includes(req.headers.origin))) return res.status(403).json({error:'Cross-origin speech is not allowed.'});
    next();
  };
  function fail(res,error,status) {
    if (res.destroyed) return;
    if ([429,503].includes(error.status)) res.set('Retry-After','5');
    res.status(error.status || status).json({error:error.message});
  }
  app.post('/api/snapshots/:id/speech-renditions',sameOrigin,(req,res) => {
    if (!(store.has ? store.has(req.params.id) : store.get(req.params.id))) return res.status(404).json({error:'Snapshot not found.'});
    try { res.json(renditions.ensure(req.params.id,req.body || {})); }
    catch (error) { fail(res,error,400); }
  });
  app.get('/api/speech-renditions/:id',(req,res) => {
    try { res.set('Cache-Control','no-store').json(renditions.status(req.params.id)); }
    catch (error) { fail(res,error,404); }
  });
  app.post('/api/speech-renditions/:id/prioritize',sameOrigin,(req,res) => {
    try { res.json(renditions.prioritize(req.params.id,req.body?.index)); }
    catch (error) { fail(res,error,400); }
  });
  app.post('/api/speech-renditions/:id/generate',sameOrigin,(req,res) => {
    try { res.json(renditions.generate(req.params.id)); }
    catch (error) { fail(res,error,404); }
  });
  app.post('/api/speech-renditions/:id/chunks/:index',sameOrigin,async (req,res) => {
    try {
      const index = Number(req.params.index);
      if (req.body?.playback === true) renditions.prioritize(req.params.id,index,false);
      const result = await renditions.chunk(req.params.id,index,{signal:disconnectSignal(res)});
      if (!res.destroyed) res.json(result);
    } catch (error) { fail(res,error,422); }
  });
}
