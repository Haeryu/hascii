import {test} from 'node:test';
import assert from 'node:assert/strict';
import {firstPhrase,sortVoice,extendSound} from '../web/voice.js';
import {algorithms,sortFrames,sortTiming} from '../web/sorting.js';

test('Auto allows fixed strips with the original speed or additional time',()=>{
  const normal=sortTiming(500,8,120,1730,{fixed:true,replayMs:1730});
  assert.deepEqual(normal,{durationMs:3460,allDurationMs:51900,slices:120,allSlices:120});
  const extended=sortTiming(500,8,120,1730,{fixed:true,extend:true,replayMs:1730});
  assert.deepEqual(extended,{durationMs:11730,allDurationMs:175950,slices:120,allSlices:120});
  assert.equal(sortTiming(500,8,20,4000,{fixed:true,extend:true}).durationMs,4000);
});

test('first phrase ends in the first long pause and skips lead-in silence',()=>{
  const voice=new Float32Array(1730);
  voice.fill(.6,100,670);
  voice.fill(.95,890);
  assert.deepEqual(firstPhrase(voice,1000),[80,690]);
  assert.deepEqual(firstPhrase(voice.subarray(100,250),1000),[0,150]);
});

test('each audible frame starts on the highlighted strip even with multiple comparisons',()=>{
  for(const [algorithm] of algorithms){
    const frames=sortFrames(algorithm,96,2.3,317,650);
    for(const frame of frames){
      if(frame.notes)assert.equal(frame.notes[0],frame.order[frame.first]);
    }
    assert.equal(frames.length,58);
  }
});

test('selected interval is cut by strip ID and each chapter restores the untouched full voice',()=>{
  const input=Float32Array.from({length:100},(_,i)=>i+1);
  const output=new Float32Array(280);
  const order=[2,0,3,1];
  const first=[{order,first:0},{order,first:3},{replay:true}];
  const second=[{order,first:2},{order,first:1},{replay:true}];
  sortVoice(input,output,1000,{frames:[...first,...second],partFrames:3,voice:{from:10,to:90}});
  for(const [i,rank] of [[0,2],[20,1],[140,3],[160,0]]){
    assert.deepEqual(output.subarray(i+2,i+18),input.subarray(12+rank*20,28+rank*20));
  }
  for(const i of [40,180])assert.deepEqual(output.subarray(i,i+100),input);
});

test('extending a slice never borrows sound outside its boundaries',()=>{
  const input=Float32Array.of(1,.3,.3,.3,.3,1);
  const output=new Float32Array(200);
  extendSound(input,output,48000,1,5);
  assert.ok(output.every(v=>v===input[1]));
});
