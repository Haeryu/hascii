import {capturePhone} from './phone.js';

function canvas(width,height){
  const ctx=new OffscreenCanvas(width,height).getContext('2d',{alpha:false,willReadFrequently:true});
  if(!ctx)throw Error('Unable to allocate the canvas. Reduce the width.');
  return ctx;
}

// Change the origin of the 8x8 block grid without moving the subject.
// Recompressing with identical blocks and quantization tends to converge.
async function jpeg(ctx,padded,quality,x,y){
  const src=ctx.canvas,w=src.width,h=src.height;
  padded.drawImage(src,x,y);
  if(x)padded.drawImage(src,0,0,1,h,0,y,x,h);
  padded.drawImage(src,w-1,0,1,h,w+x,y,8-x,h);
  if(y)padded.drawImage(padded.canvas,0,y,w+8,1,0,0,w+8,y);
  padded.drawImage(padded.canvas,0,h+y-1,w+8,1,0,h+y,w+8,8-y);
  const blob=await padded.canvas.convertToBlob({type:'image/jpeg',quality});
  if(blob.type!=='image/jpeg')throw Error('JPEG encoding is unavailable in this browser.');
  const decoded=await createImageBitmap(blob);
  try{ctx.drawImage(decoded,-x,-y)}finally{decoded.close()}
  return {blob,x,y};
}

function resize(ctx,scratch,amount){
  const {width:w,height:h}=ctx.canvas;
  const sw=Math.max(1,Math.round(w*amount)),sh=Math.max(1,Math.round(h*amount));
  scratch.drawImage(ctx.canvas,0,0,sw,sh);
  ctx.drawImage(scratch.canvas,0,0,sw,sh,0,0,w,h);
}

// Colour drift and faint column bands on older chat screenshots. Apply
// these to the displayed copy only, so checkpoint density cannot affect
// the compression history or cause a colour channel to collapse to zero.
function weathered(ctx,scratch,wear){
  const {width:w,height:h}=ctx.canvas;
  const pixels=ctx.getImageData(0,0,w,h),data=pixels.data;
  const green=Math.max(0,Math.min(1,(wear-.45)*1.85));
  const redGain=1-.115*wear-.15*green;
  const blueGain=1-.14*wear-.235*green;
  const contrast=1+.15*green;
  const columns=new Float32Array(w);
  const period=Math.max(4,Math.round(w/70));
  for(let x=0;x<w;x++){
    const band=x%period;
    columns[x]=green*((band===0?-14:band===1?7:0)+2*Math.sin(x*1.28));
  }
  for(let y=0,i=0;y<h;y++){
    for(let x=0;x<w;x++,i+=4){
      const v=(data[i]+2*data[i+1]+data[i+2])*.25;
      const edge=x+1<w?data[i+5]-data[i+1]:0;
      const bias=(v-160)*(contrast-1)+columns[x]+wear*((x*7+y*13)%5-2);
      data[i]=data[i]*redGain+bias-.14*wear*edge;
      data[i+1]=data[i+1]*(1-.026*wear)+bias+green*(19-v*.12)+wear*3;
      data[i+2]=data[i+2]*blueGain+bias+.09*wear*edge;
    }
  }
  scratch.putImageData(pixels,0,0);
}

function screenshot(ctx,scratch,scale,angle,dx,dy){
  const {width:w,height:h}=ctx.canvas;
  scratch.drawImage(ctx.canvas,0,0);
  ctx.fillStyle='#0b0b0b';
  ctx.fillRect(0,0,w,h);
  ctx.save();
  ctx.translate(w/2+dx,h/2+dy);
  ctx.rotate(angle);
  ctx.scale(scale,scale);
  ctx.drawImage(scratch.canvas,0,0,w,h,-w/2,-h/2,w,h);
  ctx.restore();
}

function filter(ctx,fried,amount,random){
  const {width:w,height:h}=ctx.canvas;
  const pixels=ctx.getImageData(0,0,w,h),data=pixels.data;
  if(fried){
    const contrast=1+.085*amount,saturation=1+.10*amount;
    for(let i=0;i<data.length;i+=4){
      const luma=(data[i]+data[i+1]*2+data[i+2])*.25;
      const level=(luma-128)*contrast+128;
      const grain=(random()-.5)*amount*73;
      data[i]=Math.min(255,Math.max(0,level+(data[i]-luma)*saturation+amount*5))+grain;
      data[i+1]=Math.min(255,Math.max(0,level+(data[i+1]-luma)*saturation))+grain;
      data[i+2]=Math.min(255,Math.max(0,level+(data[i+2]-luma)*saturation-amount*6))+grain;
    }
  }else{
    // Keep the original rows needed by the four-neighbour sharpen kernel.
    const stride=w*4,above=data.slice(0,stride),left=new Uint8ClampedArray(3);
    for(let y=1;y<h-1;y++){
      const row=y*stride;
      left.set(data.subarray(row,row+3));
      for(let x=4;x<stride-4;x+=4){
        for(let c=0;c<3;c++){
          const k=row+x+c,v=data[k];
          const delta=4*v-left[c]-data[k+4]-above[x+c]-data[k+stride];
          left[c]=above[x+c]=v;
          data[k]=v+Math.max(-15,Math.min(15,delta*amount*.032));
        }
      }
    }
  }
  ctx.putImageData(pixels,0,0);
}

function watermark(ctx,number,random,stamps){
  const {width:w,height:h}=ctx.canvas;
  const size=Math.max(1,Math.round(Math.min(w,h)*(.038+.025*random())));
  const y=number%3===2?size*3.4:h-size*(.9+random()*2);
  const tilt=(random()-.5)*.15;
  if(!stamps.length)return; // Keep subsequent generations on the same random sequence.
  const label=stamps[number%stamps.length];
  ctx.save();
  ctx.font='bold '+size+'px Arial, sans-serif';
  const length=Math.min(Math.ceil(ctx.measureText(label).width),Math.max(1,w-2*size));
  const x=number%2?w-length-size:size;
  // Keep the far end of a long custom caption inside the image.
  const angle=tilt*Math.min(1,h/Math.max(1,length));
  const rise=length*Math.sin(angle);
  const baseline=Math.max(size*1.1-Math.min(0,rise),Math.min(y,h-size*.5-Math.max(0,rise)));
  ctx.translate(x,baseline);
  ctx.rotate(angle);
  ctx.globalAlpha=.80;
  if(number%3===0){
    ctx.fillStyle=number%2?'#cf2910':'#161616';
    ctx.fillRect(-size*.33,-size,length+size*.66,size*1.3);
  }
  ctx.lineWidth=Math.max(1,size*.13);
  ctx.strokeStyle='#151515';
  ctx.strokeText(label,0,0,length);
  ctx.fillStyle=number%3===1?'#ffe535':'white';
  ctx.fillText(label,0,0,length);
  ctx.restore();
}

async function run({image,points,style,generations,intensity,watermarks,status,seed}){
  const {width:w,height:h}=image;
  const ctx=canvas(w,h),scratch=canvas(w+8,h+8);
  ctx.fillStyle='white';
  ctx.fillRect(0,0,w,h);
  ctx.drawImage(image,0,0);
  image.close();
  const snapshots=[],transfer=[];
  const direct=w*h*points.length*4<=96*1024*1024;
  const random=()=>{
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return seed/4294967296;
  };
  const strength=intensity/100;
  const phoneSeed=seed;
  let captures=0;
  const aged=style==='weathered';
  let gridX=0,gridY=0;
  let nextStamp=3,stamp=0,lastUpdate=0;
  for(let generation=0;generation<=generations;generation++){
    let encoded;
    if(generation){
      const age=Math.log10(generation+1)/3;
      const wear=strength*(.45+.85*age);
      const repost=style==='repost';
      const roll=random();
      const effect=repost?(roll<.32?'resize':roll<.55?'sharpen':roll<.73?'screenshot':roll<.81?'fried':'jpeg'):style;
      if(aged){
        // Repeated thumbnail captures introduce resampling and broken
        // strokes. Between captures leave the JPEG block grid aligned.
        if([2,8,32,128,512].includes(generation)){
          scratch.imageSmoothingEnabled=generation!==8&&generation!==128;
          resize(ctx,scratch,1-strength*(.19+.28*age));
          scratch.imageSmoothingEnabled=true;
          filter(ctx,false,strength*4,random);
          gridX=Math.floor(random()*8);
          gridY=Math.floor(random()*8);
        }
        const quality=Math.max(.14,.93-strength*(.18+.85*age+.055*random()));
        await jpeg(ctx,scratch,quality,gridX,gridY);
      }else if(effect==='resize'){
        const ratio=1-wear*(.55+.5*random())*(repost?0.8:1);
        resize(ctx,scratch,Math.max(.06,ratio));
      }else if(effect==='sharpen'||effect==='fried'){
        filter(ctx,effect==='fried',wear*(repost?0.8:1),random);
      }else if(effect==='screenshot'){
        const scale=1+wear*((random()-.62)*.046);
        const angle=wear*(random()-.5)*.034;
        const shift=Math.min(w,h)*wear*.014;
        screenshot(ctx,scratch,scale,angle,(random()-.5)*shift,(random()-.5)*shift);
      }
      if(repost&&generation===nextStamp){
        if(stamp%3===0)screenshot(ctx,scratch,1-.12*strength,0,0,h*.014*strength);
        watermark(ctx,stamp,random,watermarks);
        nextStamp=Math.ceil(nextStamp*1.7)+1;
        stamp++;
      }
      if(repost||style==='jpeg'||style==='fried'){
        const quality=Math.max(.035,.97-strength*(.17+.9*age+.19*random()));
        encoded=await jpeg(ctx,scratch,quality,Math.floor(random()*8),Math.floor(random()*8));
      }
      if(status!=='off'&&[1,10,100,1000].includes(generation)){
        capturePhone(ctx,scratch,status,captures++,phoneSeed);
        encoded=null;
      }
    }
    if(generation===points[snapshots.length]){
      let frame=ctx.canvas;
      if(aged&&generation){
        weathered(ctx,scratch,Math.min(1.2,strength*Math.log1p(generation)/Math.log(101)));
        frame=scratch.canvas;
      }
      if(encoded)snapshots.push(encoded);
      else if(direct){
        const image=await createImageBitmap(frame,0,0,w,h);
        transfer.push(image);
        snapshots.push({image,x:0,y:0});
      }else snapshots.push({blob:await frame.convertToBlob(),x:0,y:0});
    }
    const now=performance.now();
    if(now-lastUpdate>100){self.postMessage({generation});lastUpdate=now}
  }
  self.postMessage({snapshots},transfer);
}

self.onmessage=({data})=>run(data).catch(e=>self.postMessage({error:e.message||String(e)}));
