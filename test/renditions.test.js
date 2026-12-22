import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { speechFixture, tone } from './audio-fixture.js';
import { createRenditions } from '../server/renditions.js';

const words = Array.from({length:160}, (_,i) => ({text:`word${i}.`,sentence:Math.floor(i/10)}));
const input = {voice:'af_bella',view:'reader',words};
const result = tone({text:'Hello'},.5);
async function until(check) {
  for (let i=0;i<100;i++) { if (check()) return; await new Promise(r=>setTimeout(r,5)); }
  assert.fail('Generation did not reach the expected state');
}
function fixture() { const directory = mkdtempSync(join(tmpdir(),'voicesite-speech-')); return {directory,cleanup:()=>rmSync(directory,{recursive:true,force:true})}; }

test('full-page generation saves in order, survives restart, and reuses every clip without inference', async () => {
  const f = fixture(), calls = [];
  let manager = createRenditions({directory:f.directory,speech:{generate:async args=>{calls.push(args);return result;}}});
  try {
    const job = manager.ensure('snapshot-1',input);
    assert.ok(job.total > 1);
    assert.ok(job.chunks.every(c => c.duration === null));
    manager.generate(job.id);
    await until(()=>manager.status(job.id).status === 'complete');
    assert.equal(calls.length,job.total);
    assert.equal(calls.map(c=>c.text).join(' '),words.map(w=>w.text).join(' '));
    manager.close();
    manager = createRenditions({directory:f.directory,speech:{generate:()=>assert.fail('Saved audio must not regenerate')}});
    assert.equal(manager.ensure('snapshot-1',input).id,job.id);
    assert.equal(manager.status(job.id).status,'complete');
    assert.ok(manager.status(job.id).chunks.every(c => c.duration === result.duration));
    for(let i=0;i<job.total;i++) assert.deepEqual(await manager.chunk(job.id,i),result);
    const otherVersion = manager.ensure('snapshot-2',input);
    assert.notEqual(otherVersion.id,job.id);
    assert.equal(otherVersion.status,'complete'); // Identical text can share immutable clips.
    assert.equal(manager.ensure('snapshot-1',{...input,voice:'am_eric'}).ready,0);
  } finally { manager.close(); f.cleanup(); }
});

test('concurrent word clicks and full generation share one inference; incomplete work resumes', async () => {
  const f = fixture(); let release, calls = 0;
  let manager = createRenditions({directory:f.directory,speech:{generate:async ()=>{calls++; await new Promise(r=>{release=r;}); return result;}}});
  try {
    const job = manager.ensure('snapshot',input);
    const first = manager.chunk(job.id,0), second = manager.chunk(job.id,0);
    manager.generate(job.id);
    assert.equal(calls,1);
    manager.close(); release(); await Promise.all([first,second]);
    manager = createRenditions({directory:f.directory,speech:{generate:async ()=>{calls++;return result;}}});
    await until(()=>manager.status(job.id).status==='complete');
    assert.equal(calls,job.total);
  } finally { manager.close(); f.cleanup(); }
});

test('failed full-page jobs are retryable without discarding completed audio', async () => {
  const f = fixture(); let calls=0, fail=true;
  const manager = createRenditions({directory:f.directory,speech:{generate:async ()=>{calls++;if(calls===2 && fail)throw new Error('Model offline');return result;}}});
  try {
    const job = manager.ensure('snapshot',input);
    manager.generate(job.id);
    await until(()=>manager.status(job.id).status==='error');
    assert.equal(manager.status(job.id).ready,1);
    fail=false;manager.generate(job.id);
    await until(()=>manager.status(job.id).status==='complete');
    assert.equal(calls,job.total+1);
    assert.throws(()=>manager.status('../escape'),/not found/);
    assert.throws(()=>manager.ensure('snapshot',{...input,voice:'unlisted'}),/Invalid/);
  } finally {manager.close();f.cleanup();}
});

test('click-to-read advertises saving, promotes the clicked chunk and its successors', async () => {
  const f=fixture(), calls=[], promotions=[], releases=[];
  const manager=createRenditions({directory:f.directory,speech:{
    generate:async (input,signal,priority)=>{calls.push({input,priority});await new Promise(r=>releases.push(r));return result;},
    prioritize:(input,priority)=>promotions.push({input,priority}),
  }});
  try {
    const job=manager.ensure('snapshot',input);
    const last=job.total-1;
    const state=manager.ensure('snapshot',{...input,playbackWord:words.length-1});
    assert.ok(calls[0].input.text.endsWith(words.at(-1).text));
    assert.equal(state.status,'generating');
    assert.equal(state.fullGeneration,false);
    assert.equal(calls.length,1);
    const higher=manager.prioritize(job.id,last);
    assert.equal(higher.status,'generating');
    assert.equal(calls.length,1);
    assert.ok(promotions.at(-1).priority>calls[0].priority);
    const work=manager.chunk(job.id,last);
    releases.splice(0).forEach(r=>r());await work;
    assert.equal(manager.status(job.id).ready,1);
    assert.equal(manager.status(job.id).status,'idle');
    const cached=manager.prioritize(job.id,last);
    assert.equal(cached.status,'idle');
    assert.equal(calls.length,1);
  } finally {manager.close(); releases.forEach(r=>r()); f.cleanup();}
});

for (const scenario of ['aged lookahead','a full queue']) {
  test(`clicking ahead during a full save gets the next worker slot even with ${scenario}`, async t => {
    const f = fixture();
    const {speech,started,finish} = speechFixture({capacity:scenario === 'a full queue' ? 2 : 12});
    const manager = createRenditions({directory:f.directory,speech,resume:false});
    t.after(() => { manager.close(); speech.close(); f.cleanup(); });
    const job = manager.ensure('snapshot',input);
    const last = job.total - 1;
    assert.ok(last > 2);
    manager.generate(job.id);
    manager.prioritize(job.id,0);
    if (scenario === 'aged lookahead') {
      const later = Date.now() + 32_000;
      t.mock.method(Date,'now',() => later);
    }
    manager.prioritize(job.id,last);
    assert.equal(started.length,1);
    finish(result);
    await until(() => started.length === 2);
    assert.equal(started[1].text.split(' ')[0],words[job.chunks[last].start].text);
    // The full save must still finish, including any displaced lookahead.
    for (let i = 1; i < job.total; i++) {
      await until(() => started.length === i + 1);
      finish(result);
    }
    await until(() => manager.status(job.id).status === 'complete');
    assert.equal(started.length,job.total);
    assert.equal(new Set(started.map(job => job.text)).size,job.total);
  });
}

test('rapid seeks release abandoned playback priority without displacing another reader',async t => {
  const f = fixture();
  const {speech,started,finish} = speechFixture({capacity:1});
  const manager = createRenditions({directory:f.directory,speech,resume:false});
  t.after(() => { manager.close(); speech.close(); f.cleanup(); });
  const job = manager.ensure('snapshot',input);
  const last = job.total - 1;
  const first = manager.chunk(job.id,0);
  manager.prioritize(job.id,1);
  const a = new AbortController(), b = new AbortController();
  const readers = [a,b].map(({signal}) => manager.chunk(job.id,1,{signal}));
  a.abort();
  manager.prioritize(job.id,last);
  await assert.rejects(manager.chunk(job.id,last),{status:429});
  assert.equal(started.length,1);
  b.abort();
  manager.prioritize(job.id,last);
  await Promise.all(readers.map(pending => assert.rejects(pending,{status:429})));
  const latest = manager.chunk(job.id,last);
  finish(result);
  await first;
  assert.ok(started[1].text.endsWith(words.at(-1).text));
  finish(result);
  await latest;
  assert.equal(manager.status(job.id).ready,2);
});

test('an interrupted clip and damaged legacy metadata do not prevent loading or repairing a page',async () => {
  const {readFileSync,readdirSync,writeFileSync} = await import('node:fs');
  const f = fixture();
  let calls = 0;
  const speech = {generate:async () => { calls++; return result; }};
  let manager = createRenditions({directory:f.directory,speech,resume:false});
  try {
    const job = manager.ensure('repair',input);
    await manager.chunk(job.id,0);
    const clips = join(f.directory,'clips');
    writeFileSync(join(clips,readdirSync(clips)[0]),'{');
    writeFileSync(join(f.directory,'renditions','f'.repeat(64)+'.json'),'broken');
    manager.close();
    manager = createRenditions({directory:f.directory,speech});
    assert.equal(manager.status(job.id).ready,0);
    assert.deepEqual(await manager.chunk(job.id,0),result);
    assert.equal(calls,2);
    assert.equal(manager.status(job.id).ready,1);
    for (const audio of ['invalid',result.audio.slice(0,-4)]) {
      writeFileSync(join(clips,readdirSync(clips)[0]),JSON.stringify({...result,audio}));
      assert.deepEqual(await manager.chunk(job.id,0),result);
    }
    assert.equal(calls,4);
    manager.close();
    const path = join(clips,readdirSync(clips)[0]);
    writeFileSync(path,readFileSync(path,'utf8').slice(0,-10));
    manager = createRenditions({directory:f.directory,speech});
    assert.equal(manager.status(job.id).ready,0);
    assert.deepEqual(await manager.chunk(job.id,0),result);
    assert.equal(calls,5);
    assert.throws(() => manager.status('f'.repeat(64)),{status:404});
    manager.close();
    writeFileSync(join(f.directory,'renditions',job.id+'.json'),'{');
    manager = createRenditions({directory:f.directory,speech});
    assert.equal(manager.ensure('repair',input).ready,1);
  } finally { manager.close();f.cleanup(); }
});

test('full generation is bounded, idempotent and recoverable after shutdown during inference',async () => {
  const f = fixture(), gate = Promise.withResolvers();
  const manager = createRenditions({directory:f.directory,capacity:1,speech:{generate:() => gate.promise}});
  try {
    const job = manager.ensure('first',input);
    const other = manager.ensure('second',input);
    assert.ok(manager.generate(job.id).fullGeneration);
    assert.ok(manager.generate(job.id).fullGeneration);
    assert.throws(() => manager.generate(other.id),{status:429});
    manager.close();
    gate.reject(new Error('Worker stopped'));
    await new Promise(resolve => setImmediate(resolve));
    const restarted = createRenditions({directory:f.directory,speech:{generate:async()=>result}});
    try {
      await until(() => restarted.status(job.id).status === 'complete');
      assert.equal(restarted.status(other.id).fullGeneration,false);
    } finally { restarted.close(); }
  } finally { manager.close();f.cleanup(); }
});
