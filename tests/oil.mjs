import {test} from 'node:test';
import assert from 'node:assert/strict';
import {oilPlan,oilSurface,oilTimeline} from '../web/oil.js';

const width=87,height=63;
const rgba=new Uint8ClampedArray(width*height*4);
for(let i=0;i<width*height;i++){
  const x=i%width,y=Math.floor(i/width);
  rgba.set([x*3,y*4,(x^y)*2,x<9?0:255],i*4);
}
const input={rgba,width,height,detail:60,seed:10,style:'classic'};

test('progressive painting and rewinding produce the same pixels as a single pass',()=>{
  for(const style of ['classic','impasto','impression','knife','dry']){
    const plan=oilPlan({...input,style});
    const frames=oilTimeline(plan.passes,100);
    const canvas=oilSurface(plan,117,85);
    const end=plan.passes.at(-1);
    assert.equal(frames[0].position,0);
    assert.equal(frames.at(-1).position,end);
    canvas.advance(end,55);
    const reference=canvas.pixels.slice();
    canvas.advance(0,55);
    assert.notDeepEqual(canvas.pixels,reference);
    for(const frame of frames)canvas.advance(frame.position,55);
    assert.deepEqual(canvas.pixels,reference);
    canvas.advance(frames[39].position,55);
    canvas.advance(end,55);
    assert.deepEqual(canvas.pixels,reference);
    canvas.advance(end,0);
    assert.notDeepEqual(canvas.pixels,reference);
    canvas.advance(end,55);
    assert.deepEqual(canvas.pixels,reference);
  }
});

test('the seed fixes the brush path independently of playback duration',()=>{
  const plan=oilPlan(input);
  assert.deepEqual(oilPlan(input),plan);
  assert.notDeepEqual(oilPlan({...input,seed:11}).marks,plan.marks);
  for(const count of [50,300,1500]){
    const frames=oilTimeline(plan.passes,count);
    assert.equal(frames.length,count);
    assert.ok(frames.every((f,i)=>!i||f.position>=frames[i-1].position));
    assert.equal(frames.at(-1).position,plan.passes.at(-1));
  }
});
