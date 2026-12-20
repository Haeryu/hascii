import {maxZipEntries,zip} from './zip.js';
import {checkPlayerSize,maxPlayerFrames,playerFormats,redstonePlayer} from './schematic.js';

const little16=n=>[n&255,n>>8&255];
const little24=n=>[...little16(n),n>>16&255];
const little32=n=>Uint8Array.of(...little24(n),n>>>24);

function gif(width,height,loops,parts){
  const header=Uint8Array.of(...little16(width),...little16(height),0x70,0,0);
  const repeat=loops===1?[]:[Uint8Array.of(0x21,0xff,11),'NETSCAPE2.0',Uint8Array.of(3,1,...little16(Math.min(65535,Math.max(0,loops-1))),0)];
  return new Blob(['GIF89a',header,...repeat,...parts,Uint8Array.of(0x3b)],{type:'image/gif'});
}

function chunk(tag,body){
  return new Blob([tag,little32(body.size),body,new Uint8Array(body.size&1)]);
}
async function webpFrame(blob,width,height,duration){
  if(blob.type!=='image/webp')throw Error('WebP encoding unavailable in this browser.');
  const bytes=new Uint8Array(await blob.arrayBuffer());
  const view=new DataView(bytes.buffer);
  const chunks=[];
  for(let pos=12;pos+8<=bytes.length;){
    const kind=String.fromCharCode(...bytes.subarray(pos,pos+4));
    const size=view.getUint32(pos+4,true);
    const end=pos+8+size+(size&1);
    if(['ALPH','VP8 ','VP8L'].includes(kind))chunks.push(bytes.subarray(pos,end));
    pos=end;
  }
  const replaceFrame = 2;
  const control=Uint8Array.of(0,0,0,0,0,0,...little24(width-1),...little24(height-1),...little24(duration),replaceFrame);
  return chunk('ANMF',new Blob([control,...chunks]));
}
function webp(width,height,loops,parts){
  const header=Uint8Array.of(0x12,0,0,0,...little24(width-1),...little24(height-1));
  const animation=Uint8Array.of(0,0,0,0,...little16(Math.min(loops,65535)));
  const body=new Blob(['WEBP',chunk('VP8X',new Blob([header])),chunk('ANIM',new Blob([animation])),...parts]);
  if(body.size>0xffffffff)throw Error('Animation exceeds the WebP file size limit.');
  return new Blob(['RIFF',little32(body.size),body],{type:'image/webp'});
}

function animatedSVG(width,height,frames,durations,loops){
  const total=durations.reduce((sum,n)=>sum+n,0);
  let elapsed=0;
  const groups=frames.map((xml,index)=>{
    // Isolate paint IDs so one SVG frame cannot reference another.
    const frame=xml.replace(/(id="|href="#|url\(#)/g,'$1f'+index+'-');
    const start=elapsed/total;
    elapsed+=durations[index];
    const end=elapsed/total;
    const times=[0],values=[index?'hidden':'visible'];
    if(start){times.push(start);values.push('visible')}
    if(end<1){times.push(end);values.push('hidden')}
    times.push(1);
    values.push(index===frames.length-1?'visible':'hidden');
    return `<g visibility="${values[0]}"><animate attributeName="visibility" calcMode="discrete" values="${values.join(';')}" keyTimes="${times.join(';')}" dur="${total}ms" repeatCount="${loops||'indefinite'}" fill="freeze"/>${frame}</g>`;
  });
  return new Blob([`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,...groups,'</svg>'],{type:'image/svg+xml'});
}

async function paint(ctx,frame){
  const {width,height}=ctx.canvas;
  ctx.clearRect(0,0,width,height);
  if(frame.bitmap){
    ctx.drawImage(frame.bitmap,0,0,width,height);
    return;
  }
  const image=new Image();
  image.src=URL.createObjectURL(frame.svg);
  try{await image.decode();ctx.drawImage(image,0,0,width,height)}
  finally{URL.revokeObjectURL(image.src)}
}

export async function encodeMovie(format,source,render,signal,compress,build){
  signal.throwIfAborted();
  const parts=[],durations=[];
  const archive=format.endsWith('Frames')?zip():null;
  // timing.json also occupies a ZIP directory entry.
  if(archive && source.count+1>maxZipEntries)throw Error('Archive exceeds ZIP32 capacity.');
  const player=playerFormats[format];
  if(player && source.count>maxPlayerFrames)throw Error('Animation exceeds the schematic dimensions.');
  // Undecoded frames still require at least one tick. Check exact timing again at export.
  if(player==='nbt' && build)checkPlayerSize(build,source.count);
  let ctx,width,height,first;
  for(let index=0;index<source.count;index++){
    signal.throwIfAborted();
    const frame=await render(index);
    try{
      signal.throwIfAborted();
      const duration=source.duration(index);
      durations.push(duration);
      const name='frame-'+String(index+1).padStart(5,'0');
      if(player){
        first??=frame.build;
        parts.push(frame.build.indices);
        continue;
      }
      width??=frame.bitmap?.width??frame.width;
      height??=frame.bitmap?.height??frame.height;
      if(format==='animated')parts.push(await frame.svg.text());
      else if(format==='svgFrames')await archive.add(name+'.svg',frame.svg);
      else{
        ctx??=new OffscreenCanvas(width,height).getContext('2d',{willReadFrequently:format==='gif'});
        await paint(ctx,frame);
        signal.throwIfAborted();
        if(format==='pngFrames')await archive.add(name+'.png',await ctx.canvas.convertToBlob());
        if(format==='webp'){
          const blob=await ctx.canvas.convertToBlob({type:'image/webp',quality:0.96});
          parts.push(await webpFrame(blob,width,height,duration));
        }
        if(format==='gif'){
          const delay=Math.max(1,Math.min(65535,Math.round(duration/10)));
          const control=Uint8Array.of(0x21,0xf9,4,9,...little16(delay),0,0,0x2c,0,0,0,0,...little16(width),...little16(height),0x87);
          const rgba=ctx.getImageData(0,0,width,height).data;
          parts.push(control,await compress({width,height,rgba}));
        }
      }
    }finally{frame.bitmap?.close()}
  }
  signal.throwIfAborted();
  const loops=source.loops??0;
  if(archive){
    await archive.add('timing.json',new Blob([JSON.stringify({loops,durations_ms:durations})]));
    signal.throwIfAborted();
    return archive.finish();
  }
  if(player)return redstonePlayer(first,parts,durations,player);
  if(format==='animated')return animatedSVG(width,height,parts,durations,loops);
  return format==='gif'?gif(width,height,loops,parts):webp(width,height,loops,parts);
}
