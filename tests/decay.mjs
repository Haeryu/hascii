import {test} from 'node:test';
import assert from 'node:assert/strict';
import {checkpoints,decayTimeline} from '../web/decay.js';
import {phoneStatus} from '../web/phone.js';

test('mixed status bars change between captures but are repeatable for the same remix',()=>{
  const series=Array.from({length:4},(_,i)=>phoneStatus('mixed',i,31));
  assert.equal(new Set(series.map(s=>s.style)).size,4);
  for(const [index,status] of series.entries()){
    assert.deepEqual(status,phoneStatus('mixed',index,31));
    assert.notEqual(status.style,phoneStatus('mixed',index,32).style);
    assert.match(status.time,/^(?:[01]?\d|2[0-3]):[0-5]\d$/);
    assert.ok(status.battery>0&&status.battery<=100);
    assert.equal(phoneStatus('island',index,31).style,'island');
  }
});

test('the timeline holds the original and last generation and never moves backwards',()=>{
  for(const total of [1,10,100,1000]){
    const points=checkpoints(total,500*500);
    assert.equal(points[0],0);
    assert.equal(points.at(-1),total);
    assert.ok(points.length<110);
    const frames=decayTimeline(points,8000);
    assert.equal(frames.length,200);
    assert.equal(frames[0].generation,0);
    assert.equal(frames.at(-1).generation,total);
    for(let i=1;i<=total;i*=10)assert.ok(frames.some(f=>f.generation===i));
    for(const [i,frame] of frames.entries()){
      assert.equal(points[frame.at],frame.generation);
      if(i)assert.ok(frame.generation>=frames[i-1].generation);
    }
    assert.deepEqual(decayTimeline(points,1).map(f=>f.generation),[0,total]);
  }
});

test('short videos retain numbered milestones across different snapshot budgets',()=>{
  for(const side of [256,500,960,1920]){
    const points=checkpoints(1000,side*side);
    for(const ms of [2000,3305,8000]){
      const frames=decayTimeline(points,ms);
      for(const n of [0,1,10,100,1000])assert.ok(frames.some(f=>f.generation===n&&points[f.at]===n));
      assert.ok(frames.every((f,i)=>!i||f.generation>=frames[i-1].generation));
    }
  }
});
