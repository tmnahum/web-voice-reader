// Optional end-to-end check against the configured local speech environments.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadEnvFile } from 'node:process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSpeech, voices } from '../server/speech.js';
import { createRenditions } from '../server/renditions.js';
import { renderEffects } from '../server/effects.js';
import { presets, studioWords } from '../web/studio-text.js';

try { loadEnvFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; }

function validate(clip, count) {
  const bytes = Buffer.from(clip.audio,'base64');
  assert.equal(bytes.toString('ascii',0,4),'RIFF');
  assert.equal(bytes.toString('ascii',8,12),'WAVE');
  assert.equal(bytes.readUInt32LE(24),24_000);
  assert.ok(Math.abs((bytes.length-44)/48_000-clip.duration) < .001);
  assert.ok(clip.duration > 0 && clip.duration < 24);
  assert.deepEqual(clip.words.map(w => w.index),Array.from({length:count},(_,i) => i));
  assert.ok(clip.words.every((w,i) => w.start >= 0 && w.start < w.end && w.end <= clip.duration+.001 &&
    (!i || clip.words[i-1].start <= w.start)));
}

test('local voices, script changes, PCM audio, word alignment and processed timings',async t => {
  const speech = createSpeech();
  t.after(() => speech.close());
  const directory = mkdtempSync(join(tmpdir(),'voicesite-real-speech-'));
  let manager = createRenditions({speech,directory});
  t.after(() => { manager.close(); rmSync(directory,{recursive:true,force:true}); });
  const saved = new Map();
  for (const voice of voices) {
    const text = 'The first ferry crosses the bay at dawn.';
    const job = manager.ensure('example',{voice,view:'reader',words:text.split(' ').map(text => ({text,sentence:0}))});
    const source = await manager.chunk(job.id,0);
    saved.set(job.id,source);
    validate(source,8);
    if (voice === voices[0]) {
      const words = studioWords('The first *ferry* crosses the bay at dawn.');
      const rendered = await renderEffects({words,voice,source,settings:presets.expressive});
      validate(rendered,8);
      assert.ok(rendered.duration > source.duration);
    }
  }
  manager.close();
  manager = createRenditions({directory,speech:{generate:() => assert.fail('Saved clips should survive restart')}});
  for (const [id,source] of saved) {
    assert.equal(manager.status(id).status,'complete');
    assert.deepEqual(await manager.chunk(id,0),source);
  }
  const text = 'This is a garden. هذه حديقة جميلة. The moon is bright. 今天晚上的月亮非常明亮。 Спасибо за помощь. The end.';
  validate(await speech.generate({voice:voices[0],text}),text.split(' ').length);
});
