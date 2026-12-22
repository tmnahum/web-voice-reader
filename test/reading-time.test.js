import test from 'node:test';
import assert from 'node:assert/strict';
import {readingProgress, formatReadingTime, seekPoint} from '../web/reading.js';

test('timeline combines saved durations with estimates and follows seeks and playback', () => {
  const chunks = [{start:0,duration:20},{start:60,duration:null},{start:120,duration:30}];
  assert.deepEqual(readingProgress(180,chunks),{current:0,total:70,estimated:true});
  assert.deepEqual(readingProgress(180,chunks,90),{current:30,total:70,estimated:true});
  assert.deepEqual(readingProgress(180,chunks,0,{chunk:2,time:8}),{current:48,total:70,estimated:true});
  chunks[1].duration=25;
  assert.deepEqual(readingProgress(180,chunks,0,{chunk:2,time:8}),{current:53,total:75,estimated:false});
  assert.deepEqual(readingProgress(180,chunks,0,null,true),{current:75,total:75,estimated:false});
  assert.deepEqual(readingProgress(180,null,90),{current:30,total:60,estimated:true});
});

test('timeline formats seconds, minute boundaries, and long recordings', () => {
  assert.equal(formatReadingTime(0),'0:00');
  assert.equal(formatReadingTime(59.9),'0:59');
  assert.equal(formatReadingTime(83),'1:23');
  assert.equal(formatReadingTime(3661),'1:01:01');
});

test('seeking handles estimates, exact boundaries, zero-length clips and the end of a page',() => {
  const parts = [{start:0,duration:10},{start:20,duration:0},{start:21,duration:null},{start:51,duration:6}];
  assert.deepEqual(seekPoint(60,parts,-1),{index:0,fraction:0,position:{chunk:0,time:0}});
  assert.deepEqual(seekPoint(60,parts,10),{index:21,fraction:0,position:{chunk:2,time:0}});
  assert.deepEqual(seekPoint(60,parts,15),{index:36,fraction:.5,position:{chunk:2,time:5}});
  assert.deepEqual(seekPoint(60,parts,99),{index:59,fraction:1,position:{chunk:3,time:6}});
});
