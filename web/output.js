import {layerZip} from './zip.js';
import {outputSize,resizeSVG} from './vector.js';
import {mosaicPNG} from './mosaic-view.js';
import {playerFormats,schematic,structureFilename} from './schematic.js';

const $ = id => document.getElementById(id);
const copy = $('copy'), save = $('save');
const labels = {
  peak:['Peak effect','PNG'],
  jpg:['Current frame','JPEG'],
  painting:['Finished painting','PNG'],
  discord:['Discord','Code block'],
  nbt:['Vanilla','NBT'],playerNbt:['Redstone player','NBT'],
  gif:['Animation','GIF'],webp:['Animation','WebP'],animated:['Animated vector','SVG'],
  pngFrames:['PNG frames','ZIP'],svgFrames:['SVG frames','ZIP'],player:['Redstone player','SCHEM'],
  css:['Style sheet','CSS'], zip:['Paper layers','ZIP'],
  png:['Image','PNG'], svg:['Vector','SVG'], html:['Web page','HTML'], ans:['Terminal','ANS'],
  txt:['Plain text','TXT'], csv:['Materials','CSV'], schem:['WorldEdit','SCHEM'], litematic:['Litematica','LITEMATIC'],
  rich:['Rich text','HTML'], code:['HTML code','</>'], source:['SVG code','SVG'], equations:['Desmos','TXT']
};
const vectorFormats=['source rich code png', 'svg png html'];
const choices = {
  lens:['peak png','peak png jpg'],
  decay:['png','png jpg'],
  oil:['painting png','painting png'],
  sort:['png','png'],
  image:['png rich code','png html'], sketch:vectorFormats,
  foil:vectorFormats, poly:vectorFormats, stipple:vectorFormats, engraving:vectorFormats,
  halftone:vectorFormats, pop:vectorFormats,
  paper:['source rich code png','svg zip png html'],
  color:     ['rich txt code png ans', 'png ans html txt'],
  ascii:     ['txt rich code png', 'png html txt'],
  braille:   ['txt rich code png', 'png html txt'],
  pixel:     ['png rich code css ans', 'png ans html css'],
  svg:vectorFormats,
  fourier:   ['equations source rich code png', 'equations svg png html'],
  minecraft: ['png rich code csv', 'nbt litematic schem csv png html']
};

export function closeMenus() {
  for (const button of [copy,save]) {
    button.setAttribute('aria-expanded','false');
    $(button.getAttribute('aria-controls')).hidden = true;
  }
}

function menu(button,{mode,build,drawing,animated,videos,discord}) {
  const large=!!build?.tiles;
  const panel = $(button.getAttribute('aria-controls'));
  const copying = button === copy;
  const open = panel.hidden;
  closeMenus();
  if (!open) return;
  const size=$('ans-size');
  size.hidden=true;
  save.parentElement.append(size);
  panel.replaceChildren();
  const keys=choices[mode][copying?0:1].split(' ');
  const videoKeys=Object.keys(videos);
  if(copying&&discord)keys.unshift('discord');
  if(animated&&!copying){
    keys.push(...videoKeys);
    keys.push('gif','webp');
    if(drawing)keys.push('animated');
    keys.push('pngFrames');
    if(drawing)keys.push('svgFrames');
    if(build)keys.push(...Object.keys(playerFormats));
  }
  for(const key of keys){
    if(key==='gif'||key===videoKeys[0])panel.append(document.createElement('hr'));
    const item = document.createElement('button');
    const [label,ext] = labels[key]??[videos[key].label,videos[key].ext==='mp4'?'MP4':'WebM'];
    item.type='button';
    item.dataset[copying?'copy':'format']=key;
    const preview = large && (copying || key==='html') && ['png','rich','code','html'].includes(key);
    const name = (mode==='oil'||mode==='decay'||mode==='lens')&&key==='png'?'Current frame':
      key==='rich' && !['ascii','braille','color'].includes(mode) ? 'Rich image' : label;
    const tag = document.createElement('small');
    tag.textContent=ext;
    item.append(preview ? 'Preview '+name.toLowerCase() : name,tag);
    panel.append(item);
    if (key==='ans' && mode==='color') {
      size.hidden=false;
      panel.append(size);
    }
  }
  panel.hidden=false;
  button.setAttribute('aria-expanded','true');
  panel.querySelector('button').focus({preventScroll:true});
}

function dataURL(blob) {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onerror=()=>reject(reader.error);
    reader.onload=()=>resolve(reader.result);
    reader.readAsDataURL(blob);
  });
}

const pageHead='<!doctype html><meta charset="utf-8"><title>ฅ^•ﻌ•^ฅ hascii</title>';

async function typePage({body,width,line,size,compact,transparent},font) {
  const src=await dataURL(font);
  const css=`@font-face{font-family:Artwork;src:url("${src}")}
body{margin:0;background:${transparent?'transparent':'#24201c'}}
main{margin:auto;line-height:0;width:${width}px;font-size:0}
span{display:inline-block;vertical-align:top;height:${line}px;overflow:hidden;white-space:pre}
b{display:block;font:normal ${size}px/${line}px Artwork;transform-origin:0 0;font-kerning:none}
pre{margin:0;background:${transparent?'transparent':'white'};color:black;font:normal ${size}px/${line}px Artwork,monospace;font-kerning:none;font-variant-ligatures:none}`;
  return pageHead+'<style>'+css+'</style><main>'+(compact?'<pre>'+body+'</pre>':body)+'</main>';
}

function png(svg,size) {
  let image=$('picture');
  if(svg){
    const vector=$('vector');
    image=document.createElement('canvas');
    image.width=size.width;
    image.height=size.height;
    image.getContext('2d').drawImage(vector,0,0,size.width,size.height);
  }
  return new Promise((resolve,reject)=>image.toBlob(b=>b?resolve(b):reject(Error('PNG unavailable.'))));
}

async function content(state, key, copying, fromWorker) {
  const {mode,build,equations,font}=state;
  let {drawing}=state, size;
  if(drawing){
    size=outputSize({width:state.sourceWidth,height:state.sourceHeight},state.width);
    if(key!=='png'&&key!=='equations')drawing=await resizeSVG(drawing,size);
  }
  switch(key) {
    case 'peak': return state.clip.peakPNG();
    case 'jpg':return new Promise((resolve,reject)=>$('picture').toBlob(
      file=>file?.type==='image/jpeg'?resolve(file):reject(Error('JPEG unavailable.')),'image/jpeg',.96));
    case 'painting': return state.clip.finalPNG();
    case 'zip': return layerZip(drawing);
    case 'css': return new Blob([await fromWorker('css')],{type:'text/css'});
    case 'nbt': case 'csv': case 'schem': case 'litematic': return schematic(build,key);
    case 'equations': return equations;
    case 'svg': case 'source': return drawing;
    case 'discord': case 'txt': return fromWorker(key);
    case 'ans': return fromWorker(key);
    case 'png':
      if(mode==='pixel')return fromWorker('png');
      return build?.tiles && !copying ? mosaicPNG(build) : png(drawing,size);
  }
  if(['color','ascii','braille'].includes(mode)){
    if (key==='html')return typePage(await fromWorker('html'),await font());
    const rich=await fromWorker('copy');
    return key==='code'?rich.html:rich;
  }
  // The pasted fragment must survive closing this tab.
  const file=drawing || (mode==='pixel'?await fromWorker('png'):await png());
  const style='max-width:100%;height:auto'+(mode==='pixel'||build?';image-rendering:pixelated':'');
  const html='<img alt="hascii" style="'+style+'" src="'+await dataURL(file)+'">';
  if(key==='html')return pageHead+html;
  return key==='rich'?{html,text:html}:html;
}

async function clipboard(key,value) {
  const image=key==='png'||key==='painting'||key==='peak';
  // Start the clipboard write before the click loses user activation.
  const blob = async (type,field) => {
    const data=await value;
    return new Blob([field ? data[field] : data],{type});
  };
  if (!navigator.clipboard?.write || !window.ClipboardItem) {
    const data=await value;
    if(image||!navigator.clipboard)throw Error('Clipboard unavailable. Use Save as.');
    return navigator.clipboard.writeText(data instanceof Blob?await data.text():data.text??data);
  }
  const formats=image?{'image/png':blob('image/png')}:
    key==='rich'?{'text/plain':blob('text/plain','text'),'text/html':blob('text/html','html')}:
    {'text/plain':blob('text/plain')};
  await navigator.clipboard.write([new ClipboardItem(formats)]);
}

function download(file,base,ext) {
  const a=document.createElement('a');
  a.download=ext==='nbt'?structureFilename(base):base+'.'+ext;
  a.href=URL.createObjectURL(file);
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),30000);
}

export function outputMenus(getState,fromWorker,error) {
  let timer, exporting=false;
  for (const button of [copy,save]) {
    button.onclick=()=>{
      if (exporting)return;
      menu(button,getState());
    };
    const panel=$(button.getAttribute('aria-controls'));
    panel.onkeydown=e=>{
      if (e.key==='Escape') {closeMenus();button.focus();e.stopPropagation();return;}
      const items=[...panel.querySelectorAll('button')];
      if (!items.includes(e.target)||!['ArrowUp','ArrowDown'].includes(e.key))return;
      e.preventDefault();
      items[(items.indexOf(e.target)+(e.key==='ArrowUp'?-1:1)+items.length)%items.length].focus();
    };
    panel.onclick=async e=>{
      const item=e.target.closest('button');
      if(!item||exporting||button.disabled)return;
      const key=item.dataset.copy||item.dataset.format;
      const state=getState();
      closeMenus();
      button.focus();
      exporting=true;
      try {
        const animation=state.videos[key]?.ext??playerFormats[key]??{gif:'gif',webp:'webp',animated:'svg',pngFrames:'zip',svgFrames:'zip'}[key];
        if(animation){
          const result=await state.movie(key,state);
          download(result,state.base,animation);
          return;
        }
        const value=content(state,key,button===copy,fromWorker);
        if (button===copy) {
          await clipboard(key,value);
          clearTimeout(timer);
          copy.firstChild.nodeValue='Copied ';
          timer=setTimeout(()=>copy.firstChild.nodeValue='Copy as ',1300);
        } else {
          const result=await value;
          const ext=key==='equations'?'txt':key==='painting'||key==='peak'?'png':key;
          const file=result instanceof Blob?result:new Blob([result],{type:(ext==='html'?'text/html':'text/plain')+';charset=utf-8'});
          download(file,state.base,ext);
        }
      }catch(e){
        if(e.name==='AbortError')return;
        error(e.name==='NotAllowedError'?'Clipboard access denied. Use Save as.':e.message);
      }finally{exporting=false;}
    };
  }
  document.addEventListener('click',e=>{if(!e.target.closest('.save'))closeMenus()});
  document.addEventListener('focusin',e=>{if(!e.target.closest('.save'))closeMenus()});
}
