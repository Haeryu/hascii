import {frameMs} from './frames.js';
import {outputSize} from './vector.js';

// The worker runs every generation, retaining a subset for playback.
// Early generations get more screen time than later ones.
export function checkpoints(total,pixels){
  const limit=Math.max(24,Math.min(96,Math.floor(22000000/pixels)));
  const points=new Set([0,total]);
  for(let i=1;i<=total;i*=10)points.add(i);
  for(let i=1;i<Math.min(total,limit);i++){
    points.add(total<=limit?i:Math.round(Math.expm1(Math.log1p(total)*i/limit)));
  }
  return [...points].sort((a,b)=>a-b);
}

export function decayTimeline(points,durationMs){
  const count=Math.max(2,Math.round(durationMs/frameMs));
  const total=points.at(-1);
  let at=0;
  const frames=Array.from({length:count},(_,i)=>{
    const t=Math.max(0,Math.min(1,(i/(count-1)-.04)/.86));
    const generation=Math.expm1(Math.log1p(total)*t);
    while(at+1<points.length&&generation>=(points[at]+points[at+1])/2)at++;
    return {generation:points[at],at};
  });
  // A short video can jump straight from 96 to 110. Reserve one frame
  // for each power of ten without sacrificing either endpoint.
  let previous=0;
  for(let n=1;n<total;n*=10){
    const i=frames.findIndex(frame=>frame.generation>=n);
    if(frames[i].generation===n)previous=i;
    else if(i-1>previous){
      previous=i-1;
      frames[previous]={generation:n,at:points.indexOf(n)};
    }
  }
  return frames;
}

function render(image,settings,signal,progress){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./decay-worker.js',import.meta.url),{type:'module'});
    function finish(error,result){
      worker.terminate();
      signal.removeEventListener('abort',cancel);
      if(error)reject(error);
      else resolve(result);
    }
    const cancel=()=>finish(signal.reason);
    signal.addEventListener('abort',cancel,{once:true});
    worker.onmessage=({data})=>{
      if(data.error)finish(Error(data.error));
      else if(data.snapshots)finish(null,data.snapshots);
      else progress(data.generation);
    };
    worker.onerror=()=>finish(Error('Unable to render the generations. Try a smaller width.'));
    try{worker.postMessage({image,...settings},[image])}
    catch(e){image.close();finish(e)}
  });
}

async function load(snapshot){
  if(snapshot.image)return snapshot;
  const image=new Image();
  const url=URL.createObjectURL(snapshot.blob);
  try{
    await new Promise((resolve,reject)=>{
      image.onload=resolve;
      image.onerror=()=>reject(Error('Could not load a generation.'));
      image.src=url;
    });
    return {image,x:snapshot.x,y:snapshot.y};
  }finally{URL.revokeObjectURL(url)}
}

export async function decayClip(source,width,settings,signal,progress){
  const {height}=outputSize(source,width);
  const points=checkpoints(settings.generations,width*height);
  const image=await createImageBitmap(source,{resizeWidth:width,resizeHeight:height,resizeQuality:'high'});
  if(signal.aborted){image.close();signal.throwIfAborted()}
  const snapshots=await render(image,{...settings,points},signal,progress);
  const close=()=>{for(const s of snapshots)s.image?.close()};
  let copies;
  try{
    copies=await Promise.all(snapshots.map(load));
    signal.throwIfAborted();
  }catch(e){close();throw e}
  const ctx=new OffscreenCanvas(width,height).getContext('2d');
  function paint(target,index){
    const {at,generation}=clip.frames[index];
    const copy=copies[at];
    target.drawImage(copy.image,copy.x,copy.y,width,height,0,0,width,height);
    if(!clip.counter)return;
    const size=Math.max(1,Math.round(Math.min(width/12,Math.min(width,height)/22)));
    const pad=Math.round(size*.55);
    const label='Generation '+generation;
    target.font='bold '+size+'px monospace';
    const y=settings.status!=='off'&&generation?height-size-2*pad:pad;
    target.fillStyle='rgba(0,0,0,.8)';
    target.fillRect(pad,y,Math.ceil(target.measureText(label).width)+2*pad,size+pad);
    target.fillStyle='white';
    target.textBaseline='middle';
    target.fillText(label,pad*2,y+(size+pad)/2);
  }
  const clip={
    width,height,loops:0,paint,close,
    configure(durationMs,counter){
      const frames=decayTimeline(points,durationMs);
      Object.assign(clip,{frames,durationMs,count:frames.length,counter});
    },
    duration(i){
      const step=clip.durationMs/clip.count;
      return Math.max(1,Math.round((i+1)*step)-Math.round(i*step));
    },
    bitmap(index){paint(ctx,index);return ctx.canvas.transferToImageBitmap()}
  };
  return clip;
}
