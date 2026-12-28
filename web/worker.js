import {effect,toneImage} from './artwork.js';
import {sampleImage,maxSide,scaledHeight} from './raster.js';
import {pixelArt,indexedPNG,cssArt} from './pixel.js';
import {trimRows,discordMessage} from './text.js';
import {characterGroup} from './characters.js';
import {trace,outputSize} from './vector.js';
import {hex} from './geometry.js';
import {playerFormats} from './schematic.js';
import {buildMosaic} from './minecraft.js';
import {createGPU,releaseGPU} from './gpu.js';
import {matchGPU} from './color-gpu.js';
import { loadFont, prepare } from './font.js';

const runtime = WebAssembly.instantiateStreaming(fetch('./hascii.wasm'), {});
let font, atlas, layout, image, last, gpu, previousMode;

function maskImage(canvas,image){
  const ctx=canvas.getContext('2d');
  ctx.save();
  ctx.resetTransform();
  ctx.globalCompositeOperation='destination-in';
  ctx.imageSmoothingQuality='high';
  ctx.drawImage(image,0,0,canvas.width,canvas.height);
  ctx.restore();
}

let brush;
function painter(width,height,line,size,scale,aa,compact) {
  const key=[font.family,line,size,scale,aa,compact].join('/');
  const rows=line*aa, baseline=aa*(font.ascent*size/64+(line-font.height*size/64)/2);
  if(brush?.key!==key) {
    const ctx=new OffscreenCanvas(1,rows).getContext('2d',{willReadFrequently:true});
    brush={key,ctx,masks:new Map()};
  }
  const {ctx,masks}=brush;
  const pixels=new ImageData(width,height);
  const dst=new Uint32Array(pixels.data.buffer);
  if(compact) dst.fill(0xffffffff);
  function stamp(text,g,w) {
    const id=g?.cp??text;
    if(masks.has(id))return masks.get(id);
    if(ctx.canvas.width<w)ctx.canvas.width=w;
    ctx.resetTransform();
    ctx.clearRect(0,0,w,rows);
    ctx.font=(compact?size:64)+'px '+font.family+', monospace';
    ctx.fontKerning='none';
    if(compact){
      ctx.textAlign='center';
      ctx.fillText(text,w/2,baseline,w);
    }else{
      ctx.setTransform(aa*size/64*g.sx,0,0,aa*size/64,aa*scale*g.offset,baseline);
      ctx.fillText(text,0,0);
    }
    const alpha=ctx.getImageData(0,0,w,rows).data;
    if(compact){
      const pixels=new Uint32Array(alpha.buffer);
      for(let i=0;i<pixels.length;i++)pixels[i]=0xffffffff-(pixels[i]>>>24)*0x010101;
      masks.set(id,pixels);
      return pixels;
    }
    masks.set(id,alpha);
    return alpha;
  }
  function put(text,x,y,w,fg,bg,g) {
    const stride=compact?w:aa*Math.ceil(scale*g.width);
    const mask=text[0]===' '||text==='⠀'?null:stamp(text,g,stride);
    if(compact) {
      if(mask)for(let j=0,pos=y*width+x;j<rows;j++,pos+=width)
        for(let k=0;k<w;k++)dst[pos+k]=mask[j*w+k];
      return;
    }
    const r=bg>>16, green=bg>>8&255, b=bg&255;
    const dr=(fg>>16)-r, dg=(fg>>8&255)-green, db=(fg&255)-b;
    const base=0xff000000|b<<16|green<<8|r;
    for(let j=0,pos=y*width+x;j<rows;j++,pos+=width){
      if(!mask){dst.fill(base,pos,pos+w);continue;}
      for(let k=0;k<w;k++){
        const a=mask[4*(j*stride+k)+3];
        dst[pos+k]=a?0xff000000|(b*255+db*a+127)/255<<16|(green*255+dg*a+127)/255<<8|(r*255+dr*a+127)/255:base;
      }
    }
  }
  function finish(alpha){
    const canvas=new OffscreenCanvas(width,height);
    canvas.getContext('2d',{alpha:!!alpha}).putImageData(pixels,0,0);
    return canvas;
  }
  return {put,finish};
}

async function matchText(wasm,atlas,image,width,rows,mode='color') {
  const compact=mode!=='color';
  if(!compact){
    gpu??=createGPU();
    const context=await gpu;
    if(context){
      try{return await matchGPU(context,wasm,atlas,image,width,rows)}
      catch(e){console.warn('WebGPU text:',e.message)}
    }
  }
  const alpha=sampleImage(wasm,image,width,rows*16,{text:compact});
  const count=compact?wasm.renderText(width/8,mode==='braille'):wasm.render(width);
  if(!count)throw Error('Could not fit the selected glyphs to this width.');
  if(alpha)wasm.markEmpty(width,count);
  return {count,alpha,backend:'SIMD'};
}

function ansiBlob(wasm,columns,rows,pixel) {
  const ptr=wasm.terminal(columns,rows,pixel);
  if(!ptr)throw Error('Could not create terminal output.');
  return new Blob([new Uint8Array(wasm.memory.buffer,ptr,wasm.resultLength())],
    {type:'text/plain;charset=utf-8'});
}

// ANSI needs a fixed-width atlas independent of the preview font.
async function colorANS(module,columns) {
  let rows=Math.max(1,Math.round(image.height*columns/(image.width*2)));
  if(columns===1)rows=Math.min(rows,1024);
  const width=columns*8;
  if(!Number.isInteger(columns)||columns<1||columns>1024||width*rows>1024*1024||rows>1024)
    throw Error('Reduce the number of terminal columns.');
  if(!font.terminal){
    const wasm=new WebAssembly.Instance(module).exports;
    // Wide characters shift subsequent cells in a terminal.
    const list=font.list.filter(g=>g.cp===32 || (g.cp<0x2e80 && font.advance(g)<=12 &&
      !/[\p{C}\p{Z}\p{M}\p{Emoji_Presentation}\p{Default_Ignorable_Code_Point}\u0590-\u08ff\u1100-\u11ff\u2329\u232a]/u.test(g.text)));
    if(!list.length)throw Error('Choose a font with narrow characters for ANSI.');
    const fixed=prepare(wasm,{...font,list},false,false);
    font.terminal={wasm,fixed};
  }
  const {wasm,fixed}=font.terminal;
  const {count}=await matchText(wasm,fixed,image,width,rows);
  if(count!==columns*rows)throw Error('Incomplete terminal layout.');
  return ansiBlob(wasm,columns,rows,false);
}

async function draw(wasm, image, job) {
  const {mode}=job, compact=mode!=='color', dots=mode==='braille';
  const ratio=image.height/image.width;
  const maxCell=compact?Math.max(1,Math.min(8192,8192/ratio,Math.sqrt(16000000/Math.max(1,ratio)))):Math.min(16384,Math.sqrt(32000000));
  const size=Math.max(1,Math.min(job.size,Math.floor(maxCell*(compact?128:64)/font.height)));
  const step=Math.max(1,Math.round(size*font.height/128));
  const line=compact?step*2:Math.max(1,Math.round(size*font.height/64));
  let columns, rows, width, suggestedColumns,maxColumns;
  if(compact){
    const grid=wasm.textGrid(image.width,image.height,job.autoColumns?0:job.columns,job.gridLimit??0,step);
    if(!grid)throw Error('Invalid text dimensions.');
    [columns,rows,suggestedColumns,maxColumns]=new Uint32Array(wasm.memory.buffer,grid,4);
    width=columns*8;
  }else{
    // Reserve half a row for rounding at the sample limit.
    const sampleLimit=Math.floor(Math.min(line*Math.sqrt(1048576/(16*ratio)),32000000/line));
    job={...job,width:Math.max(1,Math.min(job.width,sampleLimit))};
    width=wasm.fitWidth(Math.max(atlas.items[0].width,Math.round(job.width*16/line)));
    rows=Math.max(1,Math.round(image.height*job.width/image.width/line));
    if(!width)throw Error('The image is too narrow for this font.');
  }
  const outputWidth=compact?step*columns:job.width;
  rows=Math.min(rows,Math.floor(maxSide/line));
  const height=rows*line;
  const outputHeight=compact?height:scaledHeight(image,outputWidth);
  if(width*rows>1048576 || outputWidth>maxSide || outputHeight>maxSide ||
     outputWidth*height>(compact?32000000:33554432))throw Error('Reduce Width, Columns or Size.');
  const {count,backend,alpha}=await matchText(wasm,atlas,image,width,rows,mode);
  const cells=new Uint32Array(wasm.memory.buffer,wasm.output(),count*5);
  const aa=!compact && size<24 && outputWidth*height<=6000000?2:1;
  const scale=outputWidth/width;
  const ink=painter(aa*outputWidth,aa*height,line,size,scale,aa,compact);
  const symbols=[],used=new Set();
  let x=0,y=0,text='';
  for(let i=0;i<cells.length;i+=5){
    const g=compact?null:atlas.items[cells[i+4]];
    const fg=cells[i+2],bg=cells[i+3],advance=cells[i+1];
    let symbol;
    if(compact){
      symbol=String.fromCodePoint(cells[i]||(dots?0x2800:32));
      if(!dots && symbol!==' ')used.add(symbol);
    }else{
      const contrast=Math.max(Math.abs((fg>>16)-(bg>>16)),
        Math.abs(((fg>>8)&255)-((bg>>8)&255)),Math.abs((fg&255)-(bg&255)));
      symbol=cells[i] && contrast>8?g.symbol:g.blank;
      used.add(advance);
      symbols.push(symbol);
    }
    const left=Math.round(x*scale);
    x+=advance;
    ink.put(symbol,aa*left,aa*y,aa*(Math.round(x*scale)-left),fg,bg,g);
    text+=symbol;
    if(x===width){
      x=0;
      y+=line;
      if(!compact||y<height)text+='\n';
    }
  }
  if(x||y!==height)throw Error('Incomplete layout.');
  if(compact)text=trimRows(text);
  const message=job.discord?discordMessage(text):text;
  if(compact && job.limit && message.length>job.limit){
    if(count===1)throw Error('Increase Max chars for this character set.');
    // Only shrink after measuring the exported text. Each retry uses a smaller grid.
    const gridLimit=Math.max(1,Math.floor((count+rows-1)*job.limit/message.length));
    return draw(wasm,image,{...job,gridLimit});
  }
  let canvas=ink.finish(alpha);
  if(aa>1||height!==outputHeight){
    const ctx=new OffscreenCanvas(outputWidth,outputHeight).getContext('2d',{alpha:!!alpha});
    ctx.imageSmoothingQuality='high';
    ctx.drawImage(canvas,0,0,outputWidth,outputHeight);
    canvas=ctx.canvas;
  }
  if(alpha)maskImage(canvas,image);
  const textOutput={mode,outputWidth,text,compact,symbols,line:outputHeight/rows,size,width,scale,transparent:!!alpha,
    cells:compact?null:cells.slice(),mixed:mode==='ascii'&&/[^\x00-\x7f]/.test(text)};
  const stats=compact?{columns,suggestedColumns,maxColumns,unique:dots?undefined:used.size,count:message.length}:
    {width,used:used.size,mapped:font.count,widths:wasm.groupCount(),count};
  return {output:textOutput,...stats,backend,mode,rows,fontSize:size,outputWidth,bitmap:canvas.transferToImageBitmap(),
    candidates:dots?undefined:atlas.items.length-Number(compact)};
}

function markup(clipboard=false) {
  const escape = c => c.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  const {cells,outputWidth,scale,width,line,size} = last;
  // HTML consumes a newline immediately after <pre>.
  const lines=last.compact && last.text.startsWith('\n')?['\n']:[];
  if(last.mixed){
    // Isolate bidirectional scripts to preserve the left-to-right grid.
    const step=line/2;
    const styles=new Map();
    for(const g of atlas.items){
      const natural=g.advance*font.height*size/1024;
      const dx=Math.max(0,(step-natural)/2);
      const scaleX=Math.min(1,step/natural);
      styles.set(g.text,'translateX('+dx.toFixed(2)+'px) scaleX('+scaleX.toFixed(4)+')');
    }
    for(const c of last.text){
      if(c==='\n'){lines.push(c);continue;}
      const css='display:inline-block;vertical-align:top;unicode-bidi:isolate;width:'+step+'px';
      lines.push('<span style="'+css+'"><em style="display:inline-block;font:inherit;transform-origin:left;transform:'+
        styles.get(c)+'">'+escape(c)+'</em></span>');
    }
  } else if (last.compact) lines.push(escape(last.text));
  let x=0;
  for (let i=0;!last.compact && i<cells.length;i+=5) {
    const g=atlas.items[cells[i+4]];
    const transform='translateX('+(scale*g.offset).toFixed(3)+'px) scaleX('+g.sx.toFixed(5)+')';
    const advance=Math.round((x+g.width)*scale)-Math.round(x*scale);
    const style='width:'+advance+'px;color:'+hex(cells[i+2])+';background-color:'+
      (!cells[i]?'transparent':hex(cells[i+3]));
    lines.push(clipboard
      ? '<span style="display:inline-block;overflow:hidden;vertical-align:top;'+style+'">'+escape(last.symbols[i/5])+'</span>'
      : '<span style="'+style+'"><b style="transform:'+transform+'">'+escape(last.symbols[i/5])+'</b></span>');
    x+=g.width;
    if (x===width) { lines.push('\n');x=0; }
  }
  if (clipboard) {
    const {family, weight, style}=font.clipboard;
    // An uploaded family name crosses both CSS and HTML contexts.
    const name=family.replace(/['"\\&<>\x00-\x1f\x7f]/g,c=>'\\'+c.codePointAt(0).toString(16)+' ');
    const css="white-space:pre;font-family:'"+name+"',monospace;font-size:"+size+
      'px;line-height:'+line+'px;font-weight:'+weight+';font-style:'+style+';font-kerning:none';
    return {text:last.text,html:'<pre style="'+css+'">'+lines.join('')+'</pre>'};
  }
  return {body:lines.join(''),width:outputWidth,line,size,compact:!!last.compact,transparent:last.transparent};
}


async function render(wasm,module,image,job) {
  const start=performance.now();
  if(previousMode!==job.mode){
    if(gpu && (previousMode==='color'||previousMode==='minecraft'))releaseGPU(await gpu);
    if(previousMode==='color'&&font)font.terminal=null;
    wasm.releaseScratch();
    previousMode=job.mode;
  }
  if(job.mode==='image'){
    const {width,height}=outputSize(image,job.artWidth);
    const source=job.tone?toneImage(wasm,image,job.tone):image;
    if(source!==image&&source.width===width&&source.height===height)return {width,height,bitmap:source};
    try {
      const bitmap=await createImageBitmap(source,{resizeWidth:width,resizeHeight:height,resizeQuality:'high'});
      return {width,height,bitmap};
    } finally { if(source!==image)source.close(); }
  }
  if(job.artOptions)return effect(wasm,image,job);
  if(job.mode==='pixel')return pixelArt(wasm,image,job);
  if(job.mode==='svg'||job.mode==='fourier')return trace(wasm,image,job);
  if(job.mode==='minecraft'){
    gpu??=createGPU();
    const result=await buildMosaic(wasm,await gpu,image,job);
    result.build.module=module;
    return result;
  }
  let fontMs=0;
  if (job.font) {
    font=await loadFont(wasm,job.font,job.fontName);
    atlas=null;
  }

  const letters=job.mode==='ascii';
  if(letters&&!font.groups){
    font.groups=font.list.map(g=>[g.text,characterGroup(g.text)]).filter(pair=>pair[1]);
    font.byGroup=new Map(font.groups);
    self.postMessage({id:job.id,characters:font.groups});
  }
  const key=letters?JSON.stringify([job.letterGroups,job.skip]):job.variable?'proportional':'fixed';
  if (job.mode!=='braille' && (!atlas || layout!==key)) {
    let list=font.list;
    if(letters){
      const skip=new Set(job.skip);
      const groups=new Set(job.letterGroups);
      list=font.list.filter(g=>g.cp===32||(!skip.has(g.text)&&groups.has(font.byGroup.get(g.text))));
      if(!list.some(g=>g.cp===32))list.push({text:' ',cp:32,advance:8});
      if(list.length<2)throw Error('Choose characters supported by this font.');
    }
    if (!list.length) throw Error('No printable characters in this font.');
    atlas=prepare(wasm,{...font,list},key==='proportional',letters);
    brush=null;
    layout=key;
    fontMs=performance.now()-start;
  }
  return {fontMs,...await draw(wasm,image,job)};
}

async function exportCurrent(wasm,module,job){
  switch(job.export){
    case 'gifPacket':{
      const ptr=wasm.workBuffer(job.width*job.height);
      if(!ptr)throw Error('Not enough memory for the GIF frame.');
      new Uint8Array(wasm.memory.buffer,ptr,job.rgba.length).set(job.rgba);
      const result=wasm.gifPacket(job.width,job.height);
      if(!result)throw Error('Unable to compress the GIF frame.');
      return new Blob([new Uint8Array(wasm.memory.buffer,result,wasm.resultLength())]);
    }
    case 'css':return cssArt(last);
    case 'png':return indexedPNG(wasm,last);
    case 'ans':{
      if(last.mode!=='pixel')return colorANS(module,job.columns);
      // The shared input may already contain the next animation frame.
      const {width,height,indices,table}=last;
      const ptr=wasm.workBuffer(indices.length+Math.ceil(indices.length/4));
      if(!ptr)throw Error('Not enough memory for terminal output.');
      const pixels=new Uint32Array(wasm.memory.buffer,ptr,indices.length);
      const palette=new Uint32Array(table.buffer,table.byteOffset,table.length/4);
      for(let i=0;i<indices.length;i++)pixels[i]=palette[indices[i]];
      return ansiBlob(wasm,width,height,true);
    }
    case 'discord':return discordMessage(last.text);
    case 'txt':return last.text;
    default:return markup(job.export==='copy');
  }
}

// Keep early frames when a full loop exceeds the cache budget to avoid thrashing.
const frames=new Map();
const cacheBudget=96*1024*1024;
let cacheKey,cacheBytes=0;
function remember(index,result){
  const {bitmap,svg,build,output}=result;
  const bytes=(bitmap?bitmap.width*bitmap.height*4:svg.size)+(result.desmos?.length||0)*2+
    (build?.indices.byteLength||0)+(build?.tiles?.byteLength||0)+(output?.indices?.byteLength||0)+
    (output?.cells?.byteLength||0)+(output?.text?.length||0)*2+(output?.symbols?.length||0)*16;
  if(cacheBytes+bytes>cacheBudget)return;
  cacheBytes+=bytes;
  frames.set(index,result);
}

self.onmessage=async({data:job})=>{
  try{
    if(job.export==='oilPlan'){
      const {oilPlan}=await import('./oil.js');
      const result=oilPlan(job);
      self.postMessage({export:job.export,result},[result.marks.buffer]);
      return;
    }
    const {module,instance}=await runtime;
    const wasm=instance.exports;
    if(job.export){
      self.postMessage({export:job.export,result:await exportCurrent(wasm,module,job)});
      return;
    }
    const start=performance.now();
    if(job.image&&!job.batch){
      image?.close();
      image=job.image;
    }
    if(job.cacheKey!==cacheKey){
      for(const frame of frames.values())frame.bitmap?.close();
      frames.clear();
      cacheBytes=0;
      cacheKey=job.cacheKey;
    }
    const hit=frames.get(job.frame);
    if(job.batch&&!job.image&&!hit)throw Error('Frame is no longer cached.');
    const result=hit??await render(wasm,module,job.image??image,job);
    if(!hit&&cacheKey)remember(job.frame,result);
    const cached=frames.has(job.frame);
    const transfer=[];
    const {output:exportData,...output}=result;
    if(job.batch){
      if(playerFormats[job.batch]){
        delete output.bitmap;
        if(!cached)result.bitmap.close();
        output.build={...result.build,tiles:undefined};
      }else delete output.build;
      delete output.available;
    }else last=exportData;
    Object.assign(output,{mode:job.mode,id:job.id,cached:!!hit,retained:cached,matchMs:performance.now()-start});
    if(output.bitmap){
      if(cached)output.bitmap=await createImageBitmap(output.bitmap);
      transfer.push(output.bitmap);
    }
    if(!cached&&output.build){
      transfer.push(output.build.indices.buffer);
      if(output.build.tiles)transfer.push(output.build.tiles.buffer);
    }
    self.postMessage(job.batch?{export:'frame',result:output}:output,transfer);
  }catch(e){
    self.postMessage({id:job.id,export:job.batch?'frame':job.export,error:e.message||String(e)});
  }finally{
    if(job.batch)job.image?.close();
  }
};
