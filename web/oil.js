import {frameMs} from './frames.js';

// A stroke is a curved ribbon. Coordinates, half length and radius are in
// planning pixels. Replaying at a larger scale keeps the composition intact.
const stride=11;
const clamp=(x,lo,hi)=>Math.max(lo,Math.min(hi,x));
function random(seed){
  return ()=>{
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return seed/4294967296;
  };
}

// Reuse one field of bristle heights along the length of each brush mark.
const noise=random(817);
const bristles=Float32Array.from({length:4096},()=>noise()-.5);
const ground=[236,225,205];
function prime(paint){
  for(let i=0;i<paint.length;i+=3){
    paint[i]=ground[0];
    paint[i+1]=ground[1];
    paint[i+2]=ground[2];
  }
}

function stroke(surface,marks,i,scale,from=-1,to=1){
  const {width,height,paint,depth,style}=surface;
  const cx=marks[i]*scale,cy=marks[i+1]*scale,dx=marks[i+2],dy=marks[i+3];
  const radius=marks[i+4]*scale,length=marks[i+5]*scale,bend=marks[i+6];
  const red=marks[i+7],green=marks[i+8],blue=marks[i+9],offset=marks[i+10];
  const knife=style==='knife',dry=style==='dry',thick=style==='impasto';
  const span=radius*(1.15+Math.abs(bend));
  const rx=Math.abs(dx)*length+Math.abs(dy)*span;
  const ry=Math.abs(dy)*length+Math.abs(dx)*span;
  const left=Math.max(0,Math.floor(cx-rx)),right=Math.min(width,Math.ceil(cx+rx));
  const top=Math.max(0,Math.floor(cy-ry)),bottom=Math.min(height,Math.ceil(cy+ry));
  const density=marks[i+4]*1.35+2;
  const pressure=(thick?2.5:knife?2:dry?0.65:1.25)*Math.min(2,Math.sqrt(marks[i+4]));
  const coverage=dry?0.82:knife?0.98:0.94;
  for(let y=top;y<bottom;y++){
    const py=y+.5-cy;
    for(let x=left,p=y*width+x;x<right;x++,p++){
      const px=x+.5-cx,u=(px*dx+py*dy)/length;
      if(u<from||u>=to)continue;
      const v=(py*dx-px*dy)/radius-bend*u*u;
      const lane=offset+Math.floor((v+.045*u)*density);
      const bristle=bristles[lane&4095],tuft=bristles[(lane>>2)&4095];
      const edge=knife?1-Math.max(Math.abs(u+.09*v),Math.abs(v)):
        1-u*u*u*u-v*v*(.96+.14*u)-.12*u*u;
      const mask=edge+(bristle+.5*tuft)*(dry?0.52:knife?0.06:0.19);
      if(mask<=0)continue;
      const ridge=knife?0.16*bristle+.18*v:bristle+.56*tuft;
      const alpha=Math.min(1,mask*(knife?22:6))*coverage*
        (dry?clamp(.57+ridge*1.45,0,1):Math.min(1,.97+.24*ridge));
      const tint=ridge*(dry?25:13)+u*2;
      const k=p*3;
      paint[k]+=(red+tint-paint[k])*alpha;
      paint[k+1]+=(green+tint-paint[k+1])*alpha;
      paint[k+2]+=(blue+tint-paint[k+2])*alpha;
      if(depth){
        const lip=Math.max(0,1-Math.abs(mask-.14)*5);
        const deposit=pressure*(.59+.48*ridge+.19*edge+lip*(knife?0.64:0.27));
        depth[p]+=alpha*(deposit-.63*depth[p]);
      }
    }
  }
  if(!depth)return;
  surface.x0=Math.min(surface.x0,left);
  surface.y0=Math.min(surface.y0,top);
  surface.x1=Math.max(surface.x1,right);
  surface.y1=Math.max(surface.y1,bottom);
}

// Summed areas let every brush size sample the local colour and gradient
// without building a blurred full-size image per pass.
function sampler(rgba,width,height){
  const pitch=(width+1)*3,area=new Uint32Array(pitch*(height+1));
  for(let y=0;y<height;y++){
    let r=0,g=0,b=0;
    for(let x=0;x<width;x++){
      const i=(y*width+x)*4,a=rgba[i+3]/255,k=(y+1)*pitch+(x+1)*3;
      r+=Math.round(rgba[i]*a+ground[0]*(1-a));
      g+=Math.round(rgba[i+1]*a+ground[1]*(1-a));
      b+=Math.round(rgba[i+2]*a+ground[2]*(1-a));
      area[k]=area[k-pitch]+r;
      area[k+1]=area[k+1-pitch]+g;
      area[k+2]=area[k+2-pitch]+b;
    }
  }
  return (x,y,r,result)=>{
    const x0=clamp(Math.floor(x-r),0,width-1),x1=clamp(Math.ceil(x+r),x0+1,width);
    const y0=clamp(Math.floor(y-r),0,height-1),y1=clamp(Math.ceil(y+r),y0+1,height);
    const count=(x1-x0)*(y1-y0);
    for(let c=0;c<3;c++){
      const l=x0*3+c,h=x1*3+c;
      result[c]=(area[y1*pitch+h]-area[y1*pitch+l]-area[y0*pitch+h]+area[y0*pitch+l])/count;
    }
  };
}

// Plan against the paint already laid down. Only the stroke list is sent
// out of the worker, not a stack of rendered animation frames.
export function oilPlan({rgba,width,height,style,detail,seed}){
  const sample=sampler(rgba,width,height);
  const paint=new Uint8ClampedArray(width*height*3);
  prime(paint);
  const surface={width,height,style,paint};
  const marks=[],passes=[],rand=random(seed);
  const colour=[0,0,0],probe=[0,0,0],east=[],west=[],north=[],south=[];
  const impression=style==='impression',knife=style==='knife';
  const size=Math.sqrt(width*height);
  const fine=Math.max(.85,size/(140+detail*3.5));
  const coarse=Math.max(fine*1.5,size/15);
  function direction(x,y,r){
    sample(x+r,y,r*.68,east);
    sample(x-r,y,r*.68,west);
    sample(x,y+r,r*.68,south);
    sample(x,y-r,r*.68,north);
    let gx=0,gy=0,strength=0;
    for(let c=0;c<3;c++){
      const u=east[c]-west[c],v=south[c]-north[c];
      if(u*u+v*v>strength){gx=u;gy=v;strength=u*u+v*v}
    }
    if(strength>28)return Math.atan2(gx,-gy);
    return -.72+.42*Math.sin(x*12/size)+.67*Math.cos((x+y)*7/size);
  }
  for(let pass=0;pass<6;pass++){
    const radius=coarse*(fine/coarse)**(pass/5);
    const step=Math.max(1,Math.round(radius*(impression?1.04:1.24)));
    const blur=Math.max(.16,radius*(pass<2?0.66:0.38));
    const threshold=[0,11,16,19,22,25][pass]*(1.3-detail*.005);
    const cols=Math.ceil(width/step),rows=Math.ceil(height/step);
    // Short back-and-forth passes keep the brush in the same neighbourhood
    // as it adds finer details, even with many marks in a single frame.
    const bandSize=Math.max(1,Math.round(size/(step*7)));
    for(let i=0;i<rows*cols;i++){
      const band=Math.floor(i/(bandSize*cols)),start=band*bandSize;
      const span=Math.min(bandSize,rows-start),local=i-start*cols;
      const col=Math.floor(local/span);
      const row=start+(col%2?span-1-local%span:local%span);
      const x0=((band+pass)%2?cols-1-col:col)*step;
      const y0=(pass%2?rows-1-row:row)*step;
      let x,y,best=-1;
      for(let j=0;j<6;j++){
        const px=Math.min(width-1,x0+Math.floor(step*rand()));
        const py=Math.min(height-1,y0+Math.floor(step*rand()));
        sample(px+.5,py+.5,blur,probe);
        const k=(py*width+px)*3;
        const difference=Math.max(Math.abs(probe[0]-paint[k]),Math.abs(probe[1]-paint[k+1]),Math.abs(probe[2]-paint[k+2]));
        if(difference<=best)continue;
        best=difference;x=px+.5;y=py+.5;
        for(let c=0;c<3;c++)colour[c]=probe[c];
      }
      if(pass>0&&best<threshold)continue;
      const r=radius*(.77+.44*rand());
      const angle=direction(x,y,r)+(rand()-.5)*(impression?0.94:knife?0.65:0.29);
      const dx=Math.cos(angle),dy=Math.sin(angle);
      let length=r*(impression?1.42:knife?2.45:2.15+rand()*1.6);
      // Shorten marks at colour boundaries to preserve small features.
      for(const sign of [-1,1]){
        for(let t=r;t<length;t+=r*.7){
          sample(x+sign*t*dx,y+sign*t*dy,blur,probe);
          const diff=Math.max(Math.abs(probe[0]-colour[0]),Math.abs(probe[1]-colour[1]),Math.abs(probe[2]-colour[2]));
          if(diff>39+pass*2){length=t;break}
        }
      }
      const a=direction(x+dx*length*.68,y+dy*length*.68,r);
      const b=direction(x-dx*length*.68,y-dy*length*.68,r);
      const bend=knife?0:Math.sin(2*(a-b))*.28+(rand()-.5)*.19;
      const luma=(colour[0]+2*colour[1]+colour[2])*.25;
      const variation=(rand()-.5)*(impression?30:pass<3?15:7);
      const saturation=impression?1.45:1.17;
      for(let c=0;c<3;c++){
        const pigment=luma+(colour[c]-luma)*saturation+variation;
        colour[c]=clamp(pigment*(.979-.013*c)+3-c+(rand()-.5)*(impression?24:5),3,253);
      }
      marks.push(x,y,dx,dy,r,length,bend,...colour,Math.floor(rand()*4096));
      stroke(surface,marks,marks.length-stride,1);
    }
    passes.push(marks.length/stride);
  }
  return {marks:Float32Array.from(marks),passes,width,height,style};
}

// The paint and height buffers are persistent. Rewind by replaying marks,
// and relight only the changed area plus the adjacent normal samples.
export function oilSurface(plan,width,height){
  const scale=Math.max(width,height)/Math.max(plan.width,plan.height);
  const paint=new Uint8ClampedArray(width*height*3);
  const depth=new Float32Array(width*height);
  const surface={width,height,paint,depth,style:plan.style};
  const pixels=new Uint8ClampedArray(width*height*4);
  let cursor=-1,previousRelief;
  function advance(position,relief){
    const relight=previousRelief!==relief;
    if(position===cursor&&!relight)return null;
    const light=relief*.012*Math.sqrt(scale);
    previousRelief=relief;
    if(cursor<0||position<cursor){
      prime(paint);
      depth.fill(0);
      cursor=0;
    }
    if(!cursor||relight){
      surface.x0=surface.y0=0;
      surface.x1=width;surface.y1=height;
    }else{
      surface.x0=width;surface.y0=height;
      surface.x1=surface.y1=0;
    }
    while(cursor<position){
      const index=Math.floor(cursor),end=Math.min(index+1,position);
      stroke(surface,plan.marks,index*stride,scale,(cursor-index)*2-1,(end-index)*2-1);
      cursor=end;
    }
    const left=Math.max(0,surface.x0-1),right=Math.min(width,surface.x1+1);
    const top=Math.max(0,surface.y0-1),bottom=Math.min(height,surface.y1+1);
    for(let y=top;y<bottom;y++)for(let x=left,p=y*width+x;x<right;x++,p++){
      const h=depth[p];
      const dx=(x+1<width?depth[p+1]:h)-(x?depth[p-1]:h);
      const dy=(y+1<height?depth[p+width]:h)-(y?depth[p-width]:h);
      const slope=(dx*.58+dy*.82)*light;
      const shine=clamp(slope*.6-.21,0,1);
      const weave=((x+y)%2?1:-1)*1.8+bristles[(x*67+y*103)&4095]*5;
      const shade=clamp(slope,-1.5,1.4)*15+shine*shine*34+weave/(1+h);
      pixels[p*4]=paint[p*3]+shade;
      pixels[p*4+1]=paint[p*3+1]+shade;
      pixels[p*4+2]=paint[p*3+2]+shade;
      pixels[p*4+3]=255;
    }
    return [left,top,right-left,bottom-top];
  }
  return {advance,pixels,scale};
}

const stages=['Underpainting','Blocking in','Form','Modelling','Details','Finishing'];
export function oilTimeline(passes,count){
  let start=0,total=0;
  const layers=[];
  for(const [i,end] of passes.entries()){
    if(end===start)continue;
    // Coarse strokes cover more area and need more time per stroke.
    const weight=(end-start)**.1;
    total+=weight;
    layers.push({start,end,weight,name:stages[i]});
    start=end;
  }
  const finish=count-Math.min(Math.floor(count*.12),26);
  return Array.from({length:count},(_,index)=>{
    let time=index/finish*total;
    for(const layer of layers){
      if(time<layer.weight&&index<finish)return {
        position:layer.start+(layer.end-layer.start)*time/layer.weight,stage:layer.name
      };
      time-=layer.weight;
    }
    return {position:start,stage:'Complete'};
  });
}

function drawBrush(ctx,marks,frames,index,scale){
  const k=Math.floor(frames[index].position)*stride,r=marks[k+4];
  let x=0,y=0,sum=0;
  for(let i=Math.max(0,index-2);i<=Math.min(frames.length-1,index+2);i++){
    const p=frames[i].position,j=Math.floor(p)*stride;
    if(j>=marks.length)break;
    const weight=3-Math.abs(index-i),t=p%1*2-1;
    const u=t*marks[j+5],v=marks[j+4]*t*t*marks[j+6];
    x+=(marks[j]+u*marks[j+2]-v*marks[j+3])*weight;
    y+=(marks[j+1]+u*marks[j+3]+v*marks[j+2])*weight;
    sum+=weight;
  }
  const width=clamp(r*1.8*scale,ctx.canvas.width*.018,ctx.canvas.width*.09);
  ctx.save();
  ctx.translate(x*scale/sum,y*scale/sum);
  ctx.rotate(-.6);
  ctx.scale(width,width);
  function part(d,colours){
    const gradient=ctx.createLinearGradient(-.5,0,.5,0);
    colours.forEach((colour,i)=>gradient.addColorStop(i/(colours.length-1),colour));
    ctx.fillStyle=gradient;
    ctx.fill(new Path2D(d));
  }
  part('M-.34 3 Q-.3 6 -.12 100 H.12 Q.3 6 .34 3Z',['#311b12','#ba6130','#74371c','#27120b']);
  part('M-.45 1.65 Q-.65 -.5 .08 0 Q.63 .12 .45 1.65Z',['#523323','#ddae71','#a26831','#472d1d']);
  part('M-.49 1.44 L-.36 3.3 H.36 L.49 1.44Z',['#323334','#ddd8c9','#fff','#8f8880','#444','#c0c0b5']);
  ctx.fillStyle='rgb('+marks[k+7]+','+marks[k+8]+','+marks[k+9]+')';
  ctx.fill(new Path2D('M-.48 .53 Q-.55 -.1 .08 0 Q.51 .09 .49 .69 L.18 .56 L0 .72 L-.1 .5Z'));
  ctx.restore();
}

export function oilClip(plan,width,height){
  const layer=new OffscreenCanvas(width,height).getContext('2d');
  const surface=oilSurface(plan,width,height);
  const image=new ImageData(surface.pixels,width,height);
  const preview=new OffscreenCanvas(width,height).getContext('2d');
  function paint(target,index){
    const {position}=clip.frames[index];
    const dirty=surface.advance(position,clip.relief);
    if(dirty)layer.putImageData(image,0,0,...dirty);
    target.drawImage(layer.canvas,0,0);
    if(clip.brush&&position>0&&position<plan.passes.at(-1))drawBrush(target,plan.marks,clip.frames,index,surface.scale);
  }
  const clip={
    width,height,paint,loops:0,duration:()=>frameMs,
    configure(count,relief,brush){
      if(count!==clip.count)clip.frames=oilTimeline(plan.passes,count);
      Object.assign(clip,{count,relief,brush,durationMs:count*frameMs});
    },
    bitmap(index){paint(preview,index);return preview.canvas.transferToImageBitmap()},
    finalPNG(){paint(preview,clip.count-1);return preview.canvas.convertToBlob()}
  };
  return clip;
}
