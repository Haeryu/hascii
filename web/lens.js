import {frameMs} from './frames.js';
import {outputSize} from './vector.js';

const clamp=x=>Math.max(0,Math.min(1,x));
function ease(t){
  const x=clamp(t);
  return x*x*(3-2*x);
}

export function lensAmount(motion,t){
  if(motion==='in')return ease((t-.06)/.78);
  if(motion==='double'){
    if(t<.4)return .65*ease((t-.03)/.17)*ease((.4-t)/.17);
    t=(t-.4)/.6;
  }
  return ease((t-.045)/.32)*ease((.95-t)/.32);
}

// Inverse radial projection. The tangent maps a fisheye ray back onto the
// source plane. Blend into the unwarped image near the circular boundary.
export function lensScale(style,distance,amount){
  if(distance>=1||!amount)return 1;
  if(style==='fisheye'){
    const angle=1.36*Math.sqrt(amount);
    const ray=distance?Math.tan(angle*distance)/distance:angle;
    return 1+(ray/Math.tan(angle)-1)*ease((1-distance)*4);
  }
  const curve=amount*(1-distance*distance)**2;
  return style==='pinch'?1+curve:1/(1+2.5*curve);
}

function geometry(w,h,{center,radius,zoom},amount){
  return {
    cx:center[0]*(w-1),cy:center[1]*(h-1),
    r:radius*Math.min(w,h),magnification:1+(zoom-1)*amount
  };
}

// At peak zoom the edge of the lens samples the source at r / zoom.
// Map that footprint into the current frame, in fractions of the image.
export function lensGuide(w,h,settings,amount){
  const {cx,cy,r,magnification}=geometry(w,h,settings,amount);
  const edge=magnification/settings.zoom;
  let fraction=edge;
  if(edge<1&&amount>0&&settings.strength){
    // A paused, partially distorted frame needs the inverse of the
    // renderer's sampling curve to put the guide on the same source pixels.
    let low=0,high=1;
    for(let i=0;i<18;i++){
      fraction=(low+high)/2;
      if(fraction*lensScale(settings.style,fraction,settings.strength*amount)<edge)low=fraction;
      else high=fraction;
    }
  }
  const diameter=2*r*fraction;
  return {x:(cx+.5)/w,y:(cy+.5)/h,width:diameter/w,height:diameter/h};
}

// Cache radius samples rather than a full coordinate map for each frame.
// A zoom of 1 leaves every pixel outside the lens exactly as it was.
export function lensRenderer(source,w,h){
  const table=new Float32Array(16385);
  const output=new Uint8ClampedArray(source.length);
  let transparent=false;
  for(let i=3;i<source.length;i+=4)if(source[i]!==255){transparent=true;break}

  return (settings,amount)=>{
    const {style,strength,zoom}=settings;
    if(!amount||(!strength&&zoom===1)){
      output.set(source);
      return output;
    }
    const {cx,cy,r,magnification}=geometry(w,h,settings,amount);
    const factor=(table.length-1)/(r*r);
    const base=1/magnification;
    const power=strength*amount;
    for(let i=0;i<table.length;i++){
      table[i]=base*lensScale(style,Math.sqrt(i/(table.length-1)),power);
    }
    let x0=0,y0=0,x1=w,y1=h;
    if(base===1){
      output.set(source);
      x0=Math.max(0,Math.floor(cx-r));x1=Math.min(w,Math.ceil(cx+r));
      y0=Math.max(0,Math.floor(cy-r));y1=Math.min(h,Math.ceil(cy+r));
    }
    for(let y=y0;y<y1;y++){
      const dy=y-cy;
      for(let x=x0,p=(y*w+x0)*4;x<x1;x++,p+=4){
        const dx=x-cx,idx=(dx*dx+dy*dy)*factor;
        const scale=idx>=table.length-1?base:table[Math.round(idx)];
        const u=Math.max(0,Math.min(w-1,cx+dx*scale));
        const v=Math.max(0,Math.min(h-1,cy+dy*scale));
        const ix=u|0,iy=v|0,tx=u-ix,ty=v-iy;
        const a=(iy*w+ix)*4,b=ix<w-1?a+4:a,c=iy<h-1?a+4*w:a,d=c+b-a;
        let wa=(1-tx)*(1-ty),wb=tx*(1-ty),wc=(1-tx)*ty,wd=tx*ty;
        if(transparent){
          // Weight by alpha before interpolation to avoid dark fringes.
          wa*=source[a+3];wb*=source[b+3];wc*=source[c+3];wd*=source[d+3];
          const alpha=wa+wb+wc+wd;
          output[p+3]=alpha;
          if(alpha){wa/=alpha;wb/=alpha;wc/=alpha;wd/=alpha}
        }else output[p+3]=255;
        for(let k=0;k<3;k++)output[p+k]=wa*source[a+k]+wb*source[b+k]+wc*source[c+k]+wd*source[d+k];
      }
    }
    return output;
  };
}

export function lensClip(source,width){
  const {height}=outputSize(source,width);
  const ctx=new OffscreenCanvas(width,height).getContext('2d');
  ctx.imageSmoothingQuality='high';
  ctx.drawImage(source,0,0,width,height);
  const render=lensRenderer(ctx.getImageData(0,0,width,height).data,width,height);
  let settings,previousAmount,pixels;
  function paint(target,index){
    const {amount}=clip.frames[index];
    if(amount!==previousAmount){
      const data=render(settings,amount);
      pixels??=new ImageData(data,width,height);
      previousAmount=amount;
    }
    target.putImageData(pixels,0,0);
  }
  const clip={
    width,height,loops:0,paint,
    setCenter(center){
      settings.center=center;
      previousAmount=undefined;
    },
    configure(options,durationMs){
      settings=options;
      previousAmount=undefined;
      const count=Math.max(3,Math.round(durationMs/frameMs));
      const frames=Array.from({length:count},(_,i)=>({amount:lensAmount(options.motion,i/(count-1))}));
      const previewIndex=frames.reduce((peak,f,i)=>f.amount>frames[peak].amount?i:peak,0);
      Object.assign(clip,{frames,count,durationMs,previewIndex});
    },
    duration(i){
      const step=clip.durationMs/clip.count;
      return Math.max(1,Math.round((i+1)*step)-Math.round(i*step));
    },
    bitmap(index){paint(ctx,index);return ctx.canvas.transferToImageBitmap()},
    peakPNG(){paint(ctx,clip.previewIndex);return ctx.canvas.convertToBlob()}
  };
  return clip;
}
