import {Geometry,compute,coordinates,hex,svgDocument} from './geometry.js';
import {maxSide,scaledHeight} from './raster.js';
export function outputSize(image,width=image.width){
  const height=scaledHeight(image,width);
  if(!Number.isInteger(width)||width<1||Math.max(width,height)>maxSide||width*height>33554432)
    throw Error('Reduce the output width for this image.');
  return {width,height};
}
export function outline(wasm,ptr,dimensions,w,h,lines){
  const data=new Geometry(wasm,ptr);
  const fills=data.next();
  const paths=[];
  while(data.index<data.data.length){
    const color=data.next(), fill=color<0?'':hex(color);
    const stroke=paths.length<fills?' stroke="'+fill+'"':'';
    paths.push('<path'+(fill?' fill="'+fill+'"':'')+stroke+' d="'+data.path()+'"/>');
  }
  const group=lines?'fill="#19191e"':'stroke-width=".42" stroke-linejoin="round"';
  return svgDocument(dimensions,w,h,'<g '+group+'>'+paths.join('')+'</g>');
}

// Desmos requires the coefficient lists of split curves to have equal length.
export function plot(wasm,ptr){
  const data=new Geometry(wasm,ptr);
  const equations=[], paths=[];
  while(data.index<data.data.length){
    const count=data.next(), closed=count>0;
    const parts=[];
    let order=0;
    for(let i=0;i<Math.abs(count);i++){
      const start=data.index;
      const n=data.data[start+4];
      data.index+=5+4*n;
      order=Math.max(order,n);
      parts.push(data.data.subarray(start,data.index));
    }
    function pair(at){
      const axis=k=>parts.length===1?parts[0][k]/1000:'['+parts.map(p=>(p[k]||0)/1000).join(',')+']';
      return '('+axis(at)+','+axis(at+1)+')';
    }
    let eq=pair(0);
    if(!closed)eq+='+'+pair(2)+'t';
    for(let k=0;k<order;k++)for(const offset of [0,2]){
      const at=5+4*k+offset;
      if(!parts.some(p=>p[at]||p[at+1]))continue;
      const factor=(k+1)*(closed?2:1);
      eq+='+'+pair(at)+(offset?'\\sin(':'\\cos(')+(factor===1?'':factor)+'\\pi t)';
    }
    equations.push(eq);
    paths.push('M'+coordinates(data.section())+(closed?'Z':''));
  }
  return {text:equations.join('\n'),path:paths.join('')};
}

export function trace(wasm, image, job) {
  const scale =
      Math.min(1, Math.sqrt(1e6 / (image.width * image.height)), 4096 / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const dimensions=outputSize(image,job.artWidth);
  if(job.mode==='fourier'){
    const ptr=compute(wasm,image,wasm.traceFourier,width,height,job.terms,job.curves,job.silhouette);
    return graph(wasm,ptr,width,height,job,dimensions);
  }
  const lines=job.style==='lines';
  const ptr=compute(wasm,image,wasm.traceImage,width,height,lines,job.detail??50,job.smoothing??50,!!job.optimize);
  if(!ptr)throw Error('Unable to trace this image.');
  const xml=outline(wasm,ptr,dimensions,width,height,lines);
  const svg=new Blob([xml],{type:'image/svg+xml'});
  return {mode:'svg',...dimensions,count:wasm.pathCount(),svg};
}

function graph(wasm,ptr,width,height,{mode,grid},dimensions) {
  if (!ptr) throw Error('No contours found. Try another trace or image.');
  const {text,path}=plot(wasm,ptr);
  // Graph coordinates are centred and stored in thousandths of a unit.
  const scale = Math.min(16000 / width, 10000 / height);
  const w = width * scale, h = height * scale;
  const paper = grid ? `
    <rect x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}" fill="white"/>
    <pattern id="grid" width="1000" height="1000" patternUnits="userSpaceOnUse">
      <path d="M0 1000V0H1000" fill="none" stroke="#d6dbe0" stroke-width="20"/>
    </pattern>
    <rect x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}" fill="url(#grid)"/>
    <path d="M${-w / 2} 0h${w} M0 ${-h / 2}v${h}" stroke="#93989d" stroke-width="13"/>` : '';
  const svg = new Blob([
    `<svg xmlns="http://www.w3.org/2000/svg" width="${dimensions.width}" height="${dimensions.height}" viewBox="${-w / 2} ${-h / 2} ${w} ${h}">
      ${paper}<path fill="none" stroke="#172e49" stroke-width="22" stroke-linejoin="round" stroke-linecap="round" d="`,
    path, '"/></svg>'
  ], {type:'image/svg+xml'});
  return {mode,...dimensions,svg,desmos:text,count:wasm.pathCount()};
}

export async function resizeSVG(drawing,size){
  const prefix=await drawing.slice(0,256).text();
  const end=prefix.indexOf('>')+1;
  const header=prefix.slice(0,end).replace(/width="\d+"/,'width="'+size.width+'"').replace(/height="\d+"/,'height="'+size.height+'"');
  return header===prefix.slice(0,end)?drawing:new Blob([header,drawing.slice(end)],{type:drawing.type});
}
