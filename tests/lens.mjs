import {test} from 'node:test';
import assert from 'node:assert/strict';
import {lensAmount,lensGuide,lensScale,lensRenderer} from '../web/lens.js';

test('the circular guide tracks the same region on the source, paused and peak frames',()=>{
  for(const [w,h] of [[500,500],[960,540],[360,640]]){
    for(const style of ['fisheye','bulge','pinch']){
      const settings={center:[.32,.67],style,strength:.85,radius:.75,zoom:1.6};
      const radius=settings.radius*Math.min(w,h);
      for(const amount of [0,.1,.5,.95,1]){
        const g=lensGuide(w,h,settings,amount);
        assert.equal(g.x*w-.5,settings.center[0]*(w-1));
        assert.ok(Math.abs(g.y*h-.5-settings.center[1]*(h-1))<1e-8);
        assert.ok(Math.abs(g.width*w-g.height*h)<1e-8);
        const r=g.width*w/2;
        const source=r*lensScale(style,r/radius,settings.strength*amount)/(1+(settings.zoom-1)*amount);
        assert.ok(Math.abs(source-radius/settings.zoom)<.01);
      }
    }
  }
});

test('the lens returns to the source, or stays at full magnification on push in',()=>{
  for(const motion of ['return','in','double']){
    const values=Array.from({length:101},(_,i)=>lensAmount(motion,i/100));
    assert.equal(values[0],0);
    assert.equal(Math.max(...values),1);
    assert.equal(values.at(-1),motion==='in'?1:0);
    assert.ok(values.every(v=>v>=0&&v<=1));
  }
  assert.equal(lensAmount('double',.4),0);
  assert.ok(lensAmount('double',.2)>0);
});

test('the radial map is continuous at the rim and never folds over',()=>{
  for(const style of ['fisheye','bulge','pinch']){
    for(const strength of [.1,.65,1]){
      let previous=0;
      assert.ok(Number.isFinite(lensScale(style,0,strength)));
      for(let i=1;i<=1000;i++){
        const r=i/1000;
        const source=r*lensScale(style,r,strength);
        assert.ok(source>previous);
        previous=source;
      }
      assert.equal(previous,1);
    }
  }
});

test('unit zoom preserves the surroundings and handles transparent edges without black fringes',()=>{
  const w=43,h=31;
  const pixels=new Uint8ClampedArray(w*h*4);
  for(let i=0;i<w*h;i++)if(i%w<17)pixels.set([211,137,72,255],i*4);
  const render=lensRenderer(pixels,w,h);
  for(const style of ['fisheye','bulge','pinch']){
    const options={style,center:[.25,.5],radius:.37,strength:.8,zoom:1};
    assert.deepEqual(render(options,0),pixels);
    const out=render(options,1);
    assert.notDeepEqual(out,pixels);
    let partial=0;
    for(let i=0;i<w*h;i++){
      const k=i*4;
      if(Math.hypot(i%w-10.5,Math.floor(i/w)-15)>h*options.radius)
        assert.deepEqual(out.subarray(k,k+4),pixels.subarray(k,k+4));
      if(out[k+3]&&out[k+3]<255){
        partial++;
        assert.deepEqual([...out.subarray(k,k+3)],[211,137,72]);
      }
    }
    assert.ok(partial);
    assert.deepEqual(render(options,0),pixels);
  }
});
