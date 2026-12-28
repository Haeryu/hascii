import {test} from 'node:test';
import assert from 'node:assert/strict';
import {algorithms,sortFrames,sortTiming} from '../web/sorting.js';
import {frameMs} from '../web/frames.js';

test('audio fits the single sort or the entire sequence, with strip count per chapter',()=>{
  assert.deepEqual(sortTiming(500,8,96,7325),{
    durationMs:7325,allDurationMs:7325,slices:88,allSlices:6
  });
  assert.deepEqual(sortTiming(500,4,79,null),{
    durationMs:4000,allDurationMs:60000,slices:79,allSlices:79
  });
  assert.equal(sortTiming(180,8,96,65000).slices,180);
  assert.equal(sortTiming(900,8,96,65000).slices,512);
  assert.equal(sortTiming(500,8,96,65000).allSlices,52);
  for(const [id] of algorithms){
    const short=sortFrames(id,4,.25/15,81);
    assert.equal(short.length,3);
    if(id!=='bogo')assert.ok(short.at(-1).complete);
  }
});

test('full video follows the 15 Sorting Algorithms in 6 Minutes running order',()=>{
  assert.deepEqual(algorithms.map(([id])=>id),[
    'selection','insertion','quick','merge','heap','radix-lsd','radix-msd',
    'intro','adaptive','shell','bubble','cocktail','gnome','bitonic','bogo'
  ]);
});

for(const [algorithm] of algorithms){
  if(algorithm==='bogo')continue;
  test(algorithm+' keeps every strip while sorting and holds an exact final image',()=>{
    const metric=algorithm.startsWith('radix-')?'placements':'comparisons';
    for(const n of [2,7,17,96,511,512]){
      const frames=sortFrames(algorithm,n,2,913);
      const sorted=Uint16Array.from({length:n},(_,i)=>i);
      assert.equal(frames.length*frameMs,2000);
      assert.notDeepEqual(frames[0].order,sorted);
      let steps=0,writes=0;
      for(const frame of frames){
        assert.deepEqual(frame.order.slice().sort(),sorted);
        assert.ok(frame[metric]>=steps&&frame.writes>=writes);
        if(frame.first!=null)assert.ok(frame.first<n&&frame.first>=0);
        if(frame.second!=null)assert.notEqual(frame.first,frame.second);
        if(frame.checking)assert.deepEqual(frame.order,sorted);
        steps=frame[metric];
        writes=frame.writes;
      }
      assert.deepEqual(frames.at(-1).order,sorted);
      assert.equal(frames.at(-1).first,undefined);
      assert.ok(steps>0&&writes>0);
      if(algorithm==='selection')assert.equal(steps,n*(n-1)/2);
      if(algorithm==='radix-lsd')assert.equal(steps,n*Math.ceil(Math.log2(n)/2));
    }
  });
}

test('Bogo stops at the time limit without a false check sweep, or holds a lucky result',()=>{
  const frames=sortFrames('bogo',96,2,42);
  assert.equal(frames.length*frameMs,2000);
  const sorted=Uint16Array.from({length:96},(_,i)=>i);
  for(const frame of frames){
    assert.deepEqual(frame.order.slice().sort(),sorted);
    assert.ok(!frame.checking&&!frame.complete);
  }
  assert.notDeepEqual(frames.at(-1).order,sorted);
  assert.deepEqual(frames,sortFrames('bogo',96,2,42));
  const lucky=sortFrames('bogo',2,2,42);
  assert.ok(lucky.at(-1).complete);
  assert.deepEqual(lucky.at(-1).order,Uint16Array.of(0,1));
});

test('same shuffle across sorts and durations, different intermediate orders',()=>{
  const clips=algorithms.map(([id])=>sortFrames(id,64,8,42));
  const start=clips[0][0].order;
  for(const clip of clips)assert.deepEqual(clip[0].order,start);
  assert.equal(new Set(clips.map(clip=>clip[60].order.join())).size,algorithms.length);
  assert.deepEqual(sortFrames('quick',64,30,42)[0].order,start);
  assert.notDeepEqual(sortFrames('quick',64,8,43)[0].order,start);
});
