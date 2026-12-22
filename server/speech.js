import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const voices = ['af_bella', 'am_michael', 'af_nicole', 'am_eric'];
const script = fileURLToPath(new URL('./speech-worker.py', import.meta.url));
const keyOf = ({voice,text}) => JSON.stringify({voice,text});
const unavailable = () => Object.assign(new Error('Narration is temporarily unavailable. Try again shortly.'), {status:503});
const busy = () => Object.assign(new Error('Speech queue is full. Please retry shortly.'), {status:429});

// A worker handles one inference at a time. Requests for the same utterance
// share it, but each listener can leave without interrupting the others.
export function createSpeech({spawnWorker = spawn, timeoutMs = 120_000, capacity = 12, cacheBytes = 32 * 1024 * 1024} = {}) {
  let worker, active, closed = false, cachedBytes = 0;
  const queue = [], cache = new Map(), jobs = new Map();

  function finish(job, error, result) {
    clearTimeout(job.timer);
    jobs.delete(job.key);
    for (const listener of job.listeners) {
      listener.signal?.removeEventListener('abort',listener.cancel);
      if (error) listener.reject(error);
      else listener.resolve(result);
    }
    job.listeners.clear();
  }

  function stop(error) {
    const child = worker;
    worker = null;
    if (active) finish(active,error);
    active = null;
    for (const job of queue.splice(0)) finish(job,error);
    child?.kill('SIGKILL');
  }

  function launch() {
    const child = spawnWorker(process.env.KOKORO_PYTHON || 'python3', [script], {stdio:['pipe','pipe','inherit']});
    worker = child;
    const fail = () => { if (worker === child) stop(unavailable()); };
    child.on('error', fail);
    child.on('exit', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    createInterface({input:child.stdout}).on('line', line => {
      if (!active || child !== worker) return;
      const job = active;
      active = null;
      try {
        const result = JSON.parse(line);
        if (result.error || typeof result.audio !== 'string' || !result.audio || !Array.isArray(result.words)) {
          throw new Error('Invalid audio');
        }
        const bytes = Buffer.byteLength(line);
        if (bytes <= cacheBytes) {
          cache.set(job.key,{result,bytes});
          cachedBytes += bytes;
          while (cache.size > 20 || cachedBytes > cacheBytes) {
            const oldest = cache.keys().next().value;
            cachedBytes -= cache.get(oldest).bytes;
            cache.delete(oldest);
          }
        }
        finish(job,null,result);
      } catch {
        finish(job,new Error('This passage could not be narrated. Try another voice or passage.'));
      }
      pump();
    });
  }

  function promote(job,priority,playback) {
    job.priority = Math.max(job.priority,priority);
    // Once a listener needs this clip, a later prefetch cannot displace it.
    job.playback ||= playback;
  }

  function pump() {
    if (active || !queue.length || closed) return;
    // Serve listeners waiting for playback before speculative or full-page
    // work. Preserve the starvation guard among requests of equal urgency.
    const playback = queue.filter(job => job.playback);
    const cutoff = Date.now() - 30_000;
    const next = (playback.length ? playback : queue).reduce((a,b) => {
      if (a.created <= cutoff || b.created <= cutoff) return a.created <= b.created ? a : b;
      return a.priority >= b.priority ? a : b;
    });
    queue.splice(queue.indexOf(next),1);
    active = next;
    try {
      if (!worker) launch();
      next.timer = setTimeout(() => stop(unavailable()),timeoutMs);
      worker.stdin.write(next.key + '\n');
    } catch { stop(unavailable()); }
  }

  return {
    generate(input, signal, priority = 0, playback = true) {
      if (closed) return Promise.reject(unavailable());
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (!voices.includes(input?.voice) || typeof input.text !== 'string' || !input.text.trim() || input.text.length > 600) {
        return Promise.reject(new Error('Choose a curated voice and supply 1–600 characters.'));
      }
      const key = keyOf(input);
      if (cache.has(key)) return Promise.resolve(cache.get(key).result);
      let job = jobs.get(key);
      if (!job) {
        if (queue.length >= capacity && active) {
          // Reclaim only queued background work. Full saves retry on 429.
          const spare = playback && queue.filter(item => !item.playback)
            .sort((a,b) => a.priority - b.priority)[0];
          if (!spare) return Promise.reject(busy());
          queue.splice(queue.indexOf(spare),1);
          finish(spare,busy());
        }
        job = {key, priority, playback, created:Date.now(), listeners:new Set()};
        jobs.set(key,job);
        queue.push(job);
      }
      promote(job,priority,playback);
      return new Promise((resolve,reject) => {
        const listener = {resolve,reject,signal,cancel() {
          job.listeners.delete(listener);
          reject(signal.reason);
          // Keep the active worker warm. A second reader can still join it.
          if (!job.listeners.size && job !== active) {
            queue.splice(queue.indexOf(job),1);
            jobs.delete(job.key);
          }
        }};
        job.listeners.add(listener);
        signal?.addEventListener('abort',listener.cancel,{once:true});
        pump();
      });
    },
    prioritize(input, priority, playback = true) {
      const job = jobs.get(keyOf(input));
      if (job) promote(job,priority,playback);
    },
    releasePlayback(input) {
      const job = jobs.get(keyOf(input));
      if (job && job !== active && job.listeners.size === 1) job.playback = false;
    },
    close() { closed = true; stop(unavailable()); cache.clear(); cachedBytes = 0; },
  };
}
