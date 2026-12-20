import {sampleImage,rgbaBitmap} from './raster.js';
import {outputSize} from './vector.js';
import {Geometry,compute,SvgText,coordinates,hex,svgDocument} from './geometry.js';

const rect=fill=>`<rect width="100%" height="100%" fill="${fill}"/>`;
const inkLine=(data,ink)=>`<path fill="${ink}" fill-rule="evenodd" opacity=".86" d="${data.path()}"/>`;

function poly(data,count,{stroke}){
  const paths=[];
  for(let i=0;i<count;i++){
    const color=hex(data.next()), start=data.index;
    data.index+=6;
    paths.push(`<path fill="${color}" stroke="${stroke?'#202331':color}" d="M${data.data.subarray(start,data.index).join(' ')}Z"/>`);
  }
  return `<g transform="scale(.1)" stroke-linejoin="round" stroke-width="${stroke||4}">${paths.join('')}</g>`;
}

function sketch(data,count,{tool,original}){
  const [ink,paper,alpha]=[
    ['#373332','#faf7f0',.48],['#102f85','#fdfcf9',.85],['#282522','#eee8da',.59]
  ][tool];
  const parts=new SvgText();
  for(let i=0;i<count;i++){
    const color=data.next(), x=data.next(), y=data.next();
    parts.push('<path');
    if(original)parts.push(' fill="',hex(color),'"');
    parts.push(' d="M',x,' ',y,'Q',data.next(),' ',data.next(),' ',
      data.next(),' ',data.next(),'Q',data.next(),' ',
      data.next(),' ',x,' ',y,'Z"/>');
  }
  return rect(paper)+`<g transform="scale(.1)" fill="${ink}" fill-opacity="${alpha}">${parts.finish()}</g>`+inkLine(data,ink);
}

// A shared path works for one ink. Coloured dots need their original paint order.
function dots(values,original,screen=false){
  const parts=new SvgText();
  for(let i=0;i<values.length;i+=4){
    const x=values[i], y=values[i+1], radius=values[i+2];
    if(screen&&!original){
      parts.push('M',x-radius,' ',y,'a',radius,' ',radius,' 0 1 0 ',2*radius,' 0a',
        radius,' ',radius,' 0 1 0 ',-2*radius,' 0Z');
    }else{
      parts.push('<circle cx="',x,'" cy="',y,'" r="',radius,'"');
      if(original)parts.push(' fill="',hex(values[i+3]),'"');
      parts.push('/>');
    }
  }
  const body=parts.finish();
  return screen&&!original?'<path d="'+body+'"/>':body;
}

function stipple(data,count,{ink}){
  return rect(ink?'#fffdf6':'#fff8ec')+`<g transform="scale(.1)" fill="#191c26">${dots(data.data.subarray(data.index),!ink)}</g>`;
}

function halftone(data,count,{screen},w,h){
  const inks=['#00aedc','#e6006e','#ffdf13','#171a21'];
  let body=rect('#fffdf6');
  while(data.index<data.data.length){
    const i=data.next(),angle=data.next();
    body+=`<g id="${'CMYK'[i]}" fill="${inks[i]}" style="mix-blend-mode:multiply" transform="scale(.1) translate(${5*w} ${5*h}) rotate(${angle})">${dots(data.section(),screen===2,true)}</g>`;
  }
  return body;
}

function engraving(data,count,{ink:palette}){
  const ink=['#124b39','#172e53','#583c2d','#201e22','#124b39'][palette];
  const paths=[];
  for(let i=0;i<count;i++){
    const pass=data.next(), n=data.next();
    let fill='';
    if(n){
      const stops=[];
      for(let k=0;k<n;k++)stops.push(`<stop offset="${(k/(n-1)).toFixed(4)}" stop-color="${hex(data.next())}"/>`);
      paths.push(`<linearGradient id="ink${i}" x2="${pass?0:1}" y2="${pass?1:0}">${stops.join('')}</linearGradient>`);
      fill=` fill="url(#ink${i})"`;
    }
    paths.push(`<path${fill} d="M${coordinates(data.section())}Z"/>`);
  }
  return rect(palette===1?'#ecf3f5':'#f9f4df')+`<g fill="${ink}" transform="scale(.1)">${paths.join('')}</g>`;
}

function mix(a,b,t){
  let color=0;
  for(const shift of [0,8,16])color|=Math.round((a>>shift&255)*(1-t)+(b>>shift&255)*t)<<shift;
  return color;
}
function sample(ramp,t){
  const at=Math.min(1,Math.max(0,t))*(ramp.length-1);
  const i=Math.min(ramp.length-2,Math.floor(at));
  return mix(ramp[i],ramp[i+1],at-i);
}

function paper(data,count,{depth,palette},w,h){
  const ramp=[
    [0xfff2c4,0xf8945e,0x95354e,0x2e193e],[0xf5f7d5,0x7bcfc1,0x266d97,0x0f2045],
    [0xfff4cf,0xa1bd71,0x287765,0x0c2e36],[0xfff6de,0xecb7a5,0xa4718c,0x3b3464],
    [0xfaf6ea,0xbeb7ab,0x696865,0x211d20]
  ][palette];
  const n=data.next(), colors=Array.from({length:n},(_,i)=>hex(ramp?sample(ramp,i/(n-1)):data.next()));
  const shadow=depth*Math.min(w,h)/1000;
  let body=depth?`<defs><filter id="lift" x="-30%" y="-30%" width="160%" height="160%" color-interpolation-filters="sRGB"><feDropShadow dx="${(shadow*.45).toFixed(2)}" dy="${shadow.toFixed(2)}" stdDeviation="${(shadow*.74).toFixed(2)}" flood-color="#22182a" flood-opacity=".44"/></filter></defs>`:'';
  for(let i=0;i<n;i++){
    const filter=i&&depth?' filter="url(#lift)"':'';
    body+=`<g id="layer-${i+1}" fill="${colors[i]}"${filter}>${i?'<path d="'+data.path()+'"/>':rect(colors[0])}</g>`;
  }
  return body;
}

function foil(data,count,{depth,metal,light},w,h){
  const ramp=[
    [0x1e1009,0x6b370b,0xd28b21,0xfed670,0xfffeeb],[0x0a0e1a,0x354252,0x8190a4,0xcbdae8,0xffffff],
    [0x220b15,0x7b2e27,0xcd6f5f,0xfcb29a,0xfff6eb],[0x120e38,0x2d53a5,0xde7bca,0x8cefe8,0xffffdb]
  ][metal];
  const lift=depth*Math.min(w,h)/6000;
  const n=data.next(), colors=ramp?null:Array.from({length:n},()=>data.next());
  let defs='',body=rect('url(#foil0)');
  const sheen=light?[[0,.78],[3,.55],[12,.23],[27,-.08],[40,.08],[70,-.12],[100,0]]:
    [[0,-.1],[21,.02],[34,.15],[54,0],[72,-.12],[91,.1],[100,-.02]];
  const gradient=light?'radialGradient':'linearGradient';
  const position=light?`cx="${light[0]*w}" cy="${light[1]*h}" r="${Math.hypot(w,h)*.7}"`:`x2="${w}" y2="${h}"`;
  for(let i=0;i<n;i++){
    defs+=`<${gradient} id="foil${i}" gradientUnits="userSpaceOnUse" ${position}>`;
    for(const [offset,bias] of sheen){
      const color=ramp?sample(ramp,1-(i+.45)/n+bias):mix(colors[i],bias>0?0xffffff:0,Math.abs(bias));
      defs+=`<stop offset="${offset}%" stop-color="${hex(color)}"/>`;
    }
    defs+='</'+gradient+'>';
    if(!i)continue;
    defs+=`<path id="band${i}" d="${data.path()}"/>`;
    if(lift){
      body+=`<use href="#band${i}" stroke="#fffef4" stroke-opacity=".88" stroke-width="${(lift*1.6).toFixed(2)}" y="-${lift.toFixed(2)}"/>`;
      body+=`<use href="#band${i}" stroke="#0b0816" stroke-opacity=".58" stroke-width="${(lift*1.8).toFixed(2)}" y="${(lift*1.3).toFixed(2)}"/>`;
    }
    body+=`<use href="#band${i}" fill="url(#foil${i})"/>`;
  }
  return `<defs>${defs}</defs><g fill="none" stroke-linejoin="round">${body}</g>`+inkLine(data,hex(ramp?sample(ramp,.02):colors[n-1]));
}

function pop(data,count,{palette,pitch,offset},w,h,clip){
  const palettes=[
    [0xffe457,0xff8291,0xf23358,0x2479c5,0x151024],[0xfff0cb,0xffb539,0xf85536,0x067d89,0x13243b],
    [0x61ece0,0xfdec85,0xff67b2,0x8149cf,0x201148],[0xffacc9,0xffea81,0x58d97e,0x1475b7,0x241144]
  ];
  const n=data.next(), copies=palette===3?4:1;
  if(palette===4)palettes.push(Array.from({length:n},()=>data.next()));
  let body=`<defs><pattern id="screen" patternUnits="userSpaceOnUse" width="${pitch}" height="${pitch}" patternTransform="rotate(30)"><circle cx="${pitch/2}" cy="${pitch/2}" r="${(pitch*.245).toFixed(2)}" fill="#231430"/></pattern>`;
  for(let i=1;i<n;i++)body+=`<path id="plate${i}" d="${data.path()}"/>`;
  body+=`<path id="keyline" d="${data.path()}"/></defs>`;
  for(let j=0;j<copies;j++){
    const colors=palettes[copies===4?j:palette].map(hex);
    let print=rect(colors[0]);
    for(let i=1;i<n;i++){
      print+=`<use href="#plate${i}" fill="${colors[i]}" x="${i===1?offset/2:i===2?-offset/2:0}"/>`;
      if(i%2)print+=`<use href="#plate${i}" fill="url(#screen)" opacity=".63"/>`;
    }
    print+=`<use href="#keyline" fill="${colors[n-1]}"/>`;
    body+=copies===4?`<svg x="${j%2*50}%" y="${(j>>1)*50}%" width="50%" height="50%" viewBox="0 0 ${w} ${h}">${clip(print)}</svg>`:clip(print);
  }
  return body;
}

// Exclude display-only options so changing a material reuses the traced paths.
const styles={
  poly:[poly,'triangles',s=>[s.points,0,s.palette]],
  paper:[paper,'layers',s=>[s.layers,0,0,s.palette===5]],
  stipple:[stipple,'dots',s=>[s.dots,s.radius,s.ink]],
  engraving:[engraving,'lines',s=>[s.spacing,s.density,0,s.ink===4]],
  halftone:[halftone,'dots',s=>[s.pitch,s.gain,s.screen]],
  pop:[pop,'paths',s=>[s.palette===4?s.colors:5,0,0,s.palette===4]],
  foil:[foil,'paths',s=>[s.bands,0,0,s.metal===4]],
  sketch:[sketch,'strokes',s=>[s.density,s.pressure,s.tool,s.original]]
};

export function artwork(wasm,w,h,dimensions,mode,options,image){
  const [draw,unit,args]=styles[mode];
  const ptr=compute(wasm,image,wasm.artwork,w,h,Object.keys(styles).indexOf(mode),...args(options));
  if(!ptr)throw Error('Could not render this image.');
  const data=new Geometry(wasm,ptr);
  const clipped=data.data[0]!==-1;
  const outline=clipped?`<clipPath id="outline"><path clip-rule="evenodd" d="${data.path()}"/></clipPath>`:'';
  if(!clipped)data.next();
  const clip=body=>clipped?`<g clip-path="url(#outline)">${body}</g>`:body;
  const count=wasm.pathCount();
  const body=draw(data,count,options,w,h,clip);
  const layered=['paper','foil','pop'].includes(mode);
  const xml=svgDocument(dimensions,w,h,outline+(mode==='pop'?body:clip(body)),layered);
  return {xml,count:mode==='pop'&&options.palette===3?4*count:count,unit};
}

export function toneImage(wasm,image,kind){
  const scale=Math.min(1,Math.sqrt(16*1024*1024/(image.width*image.height)),16384/Math.max(image.width,image.height));
  const w=Math.max(1,Math.floor(image.width*scale));
  const h=Math.max(1,Math.floor(image.height*scale));
  const ptr=sampleImage(wasm,image,w,h);
  if(!wasm.applyTone(w,h,kind))throw Error('Cannot apply this tone.');
  return rgbaBitmap(wasm,ptr,w,h);
}

export function effect(wasm,image,job) {
  const {mode,artOptions}=job;
  // Keep the sampling grid independent of export size.
  const area=1000000;
  const scale=Math.min(1440/Math.max(image.width,image.height),Math.sqrt(area/(image.width*image.height)),4);
  const width=Math.max(1,Math.round(image.width*scale)),height=Math.max(1,Math.round(image.height*scale));
  const dimensions=outputSize(image,job.artWidth);
  const {xml,count,unit}=artwork(wasm,width,height,dimensions,mode,artOptions,image);
  return {mode,...dimensions,svg:new Blob([xml],{type:'image/svg+xml'}),count,unit};
}
