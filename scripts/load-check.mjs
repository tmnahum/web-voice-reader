// Repeatable, local-only read workload. This deliberately does not contact a
// source website, synthesize speech, or connect to a running Voicesite service.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'undici';
import { createStore } from '../server/store.js';

const concurrency = Number(process.env.LOAD_CLIENTS || 32);
const requests = Number(process.env.LOAD_REQUESTS || 4800);
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 128 ||
    !Number.isInteger(requests) || requests < concurrency || requests > 250_000) {
  throw new Error('Use 1–128 clients and at least one request per client, up to 250,000 requests.');
}
const dir = mkdtempSync(join(tmpdir(),'voicesite-load-'));
const database = join(dir,'test.sqlite3');
const pages = [];
function seed() {
  const store = createStore(database);
  try {
    const text = 'On the last day of summer the tide came in early. The harbor was full of boats. '.repeat(175);
    const css = Array.from({length:3000},(_,i) => '.source-' + i + '{line-height:1.6;font-size:18px}').join('');
    for (let i=0; i<96; i++) {
      const url = 'https://127.0.0.1/article/' + i;
      const readerHtml = '<article><h2>At the harbor</h2><p>' + text + '</p></article>';
      const {id} = store.save({
        url,finalUrl:url,readerHtml,text,originalHtml:'<!doctype html><html><head><style>'+css+'</style></head><body>'+readerHtml+'</body></html>',
        title:'The harbor, chapter ' + i,wordCount:3000,capturedAt:new Date().toISOString(),scriptsDisabled:true,
        blocks:[{id:'source-1',text}],assets:{saved:1,missing:0,bytes:css.length},favicons:[],
      });
      pages.push({id,url});
    }
  } finally { store.close(); }
}

let server, stopped, pool;
try {
  seed();
  const script = fileURLToPath(new URL('../server/index.js',import.meta.url));
  server = spawn(process.execPath,[script],{cwd:dir,stdio:['ignore','pipe','inherit'],env:{
    ...process.env,NODE_ENV:'production',PORT:'0',HOST:'127.0.0.1',BROWSER_CAPTURE:'0',
    ARCHIVE_DB:database,ADMIN_PASSWORD:'',SPEECH_DIR:join(dir,'speech'),BROWSER_STATE_DIR:join(dir,'profiles'),
  }});
  stopped = once(server,'exit');
  const [message] = await Promise.race([once(server.stdout,'data'),stopped.then(() => { throw new Error('Server did not start.'); })]);
  const origin = 'http://127.0.0.1:' + message.toString().match(/localhost:(\d+)/)[1];
  pool = new Pool(origin,{connections:concurrency,pipelining:1});
  const home = await pool.request({path:'/',method:'GET'});
  const prefix = (await home.body.text()).match(/\/assets\/[a-f0-9]{16}/)[0];
  async function workload(total) {
    let index = 0, bytes = 0, failures = 0;
    const latencies = [];
    async function client() {
      while (index < total) {
        const n = index++;
        // Each group includes both frequently and infrequently read pages.
        const group = Math.floor(n/6);
        const {id,url} = pages[group % 3 ? group % 8 : Math.floor(group/3) % pages.length];
        const path = ['/',prefix+'/app.js','/api/capture','/api/snapshots?url='+encodeURIComponent(url),
          '/api/snapshots/'+id+'?view=reader','/snapshots/'+id+'/original'][n%6];
        const headers = {'accept-encoding':'gzip'};
        const request = {path,headers,method:'GET'};
        if (path === '/api/capture') {
          request.method = 'POST';
          headers['content-type'] = 'application/json';
          request.body = JSON.stringify({url});
        }
        const start = performance.now();
        try {
          const {statusCode,body} = await pool.request(request);
          const size = (await body.arrayBuffer()).byteLength;
          if (statusCode !== 200 || !size) failures++;
          bytes += size;
        } catch { failures++; }
        latencies.push(performance.now()-start);
      }
    }
    const start = performance.now();
    await Promise.all(Array.from({length:concurrency},client));
    const seconds = (performance.now()-start)/1000;
    latencies.sort((a,b) => a-b);
    const percentile = p => Number(latencies[Math.ceil(total*p)-1].toFixed(1));
    return {concurrency,requests:total,failures,requestsPerSecond:Math.round(total/seconds),
      p50ms:percentile(.50),p95ms:percentile(.95),p99ms:percentile(.99),bytes};
  }
  const warmup = await workload(concurrency*6);
  if (warmup.failures) throw new Error('One or more warmup requests failed.');
  const results = await workload(requests);
  console.log(JSON.stringify(results,null,2));
  if (results.failures) process.exitCode = 1;
} finally {
  await pool?.close();
  if (server) {
    server.kill('SIGTERM');
    const timeout = setTimeout(() => server.kill('SIGKILL'),15_000);
    const [code] = await stopped;
    clearTimeout(timeout);
    if (code !== 0) process.exitCode = 1;
  }
  rmSync(dir,{recursive:true,force:true});
}
