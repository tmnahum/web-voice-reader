// A bounded FIFO for distinct captures. Each URL/mode has one owner and any
// number of listeners. Leaving a page only cancels work the last listener left.
export function createCaptureQueue({concurrency = 2, capacity = 8, waitMs = 20_000, maxListeners = 100} = {}) {
  const jobs = new Map(), waiting = [];
  let running = 0, closed = false;
  const busy = () => Object.assign(new Error('Page capture is busy. Please try again shortly.'), {status:429});
  function discard(job) {
    if (jobs.get(job.key) === job) jobs.delete(job.key);
    clearTimeout(job.timer);
    const index = waiting.indexOf(job);
    if (index >= 0) waiting.splice(index,1);
  }
  function settle(job, error, value) {
    discard(job);
    for (const listener of job.listeners) {
      listener.signal?.removeEventListener('abort',listener.cancel);
      if (error) listener.reject(error);
      else listener.resolve(value);
    }
    job.listeners.clear();
  }
  function start() {
    while (!closed && waiting.length && running < concurrency) {
      const job = waiting.shift();
      clearTimeout(job.timer);
      running++;
      Promise.resolve().then(() => {
        job.controller.signal.throwIfAborted();
        return job.run(job.controller.signal);
      })
        .then(value => settle(job,null,value), error => settle(job,error))
        .finally(() => { running--; start(); });
    }
  }
  return {
    get active() { return running; },
    get queued() { return waiting.length; },
    has(key) { return jobs.has(key); },
    submit(key, run, signal) {
      if (closed || signal?.aborted) return Promise.reject(signal?.reason || busy());
      let job = jobs.get(key);
      if (job?.listeners.size >= maxListeners) return Promise.reject(busy());
      if (!job) {
        if (running >= concurrency && waiting.length >= capacity) return Promise.reject(busy());
        job = {key,run,controller:new AbortController(),listeners:new Set()};
        job.timer = setTimeout(() => settle(job,busy()), waitMs);
        jobs.set(key,job);
        waiting.push(job);
      }
      return new Promise((resolve,reject) => {
        const listener = {signal,resolve,reject,cancel() {
          job.listeners.delete(listener);
          reject(signal.reason);
          if (!job.listeners.size) {
            discard(job);
            job.controller.abort();
          }
        }};
        job.listeners.add(listener);
        signal?.addEventListener('abort',listener.cancel,{once:true});
        start();
      });
    },
    close() {
      closed = true;
      for (const job of jobs.values()) {
        job.controller.abort();
        settle(job,busy());
      }
    },
  };
}

// Local token bucket for expensive operations. Keys use the connection address
// unless the operator has explicitly configured trusted reverse proxies.
export function createBudget({burst, perMinute, maxClients = 10_000, now = Date.now}) {
  const clients = new Map();
  const rate = perMinute / 60_000;
  return (req,res,next) => {
    const key = req.ip || req.socket.remoteAddress;
    const time = now();
    const bucket = clients.get(key) || {tokens:burst, time};
    bucket.tokens = Math.min(burst, bucket.tokens + Math.max(0,time-bucket.time) * rate);
    bucket.time = time;
    clients.delete(key);
    clients.set(key,bucket);
    if (clients.size > maxClients) clients.delete(clients.keys().next().value);
    if (bucket.tokens < 1) {
      const seconds = Math.max(1, Math.ceil((1 - bucket.tokens) / rate / 1000));
      return res.set('Retry-After',String(seconds)).status(429).json({error:'Too many requests. Please try again shortly.'});
    }
    bucket.tokens--;
    return next();
  };
}

export function disconnectSignal(res) {
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  return controller.signal;
}
