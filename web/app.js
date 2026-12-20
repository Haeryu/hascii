import {paletteColors} from './pixel.js';
import {modes} from './modes.js';
import {preview} from './preview.js';
import {openSource} from './frames.js';
import {outputSize,resizeSVG} from './vector.js';
import {outputMenus, closeMenus} from './output.js';
import {palettePicker} from './palette.js';

const $ = id => document.getElementById(id);
const pixelPalettes = new Map();
for (const preset of await (await fetch('./pixel-palettes.json')).json()) {
  const {name, colors} = preset;
  pixelPalettes.set(name, preset);
  const label = name[0].toUpperCase() + name.slice(1) + ' · ' + colors.length;
  $('pixel-palette').add(new Option(label, name));
}
const worker = new Worker(new URL('./worker.js',import.meta.url), {type:'module'});
const canvas = $('picture'), original = $('source'), face = $('font');
const vector=$('vector'),plate=$('plate');
const view=preview();
let resetView=true, source, frameIndex=0, pendingExport, decodedFrame;
const cachedFrames=new Set();
const fonts = new Map();
const bitmaps = canvas.getContext('bitmaprenderer');
const sourcePixels = original.getContext('2d');
let jar, loadedJar, build, drawing, equations;
const picker=palettePicker($('groups'),request);
const characters=palettePicker($('characters'),request);
let characterFont;
let catalogJar;
let automaticColumns=true, currentStyle, light;
let scheduled, playbackTimer, playing=false, encoding=false, lastKey, lastJob;
let cacheVersion=0, renderSignature;
let frameStarted=0;
let revision = 0, sent = false, pending = false, imageID = 0, fileName = '';
let selected = face.value, loadedFace, loadedImage, ready = false;
if (!window.queryLocalFonts) face.querySelector('[value=local]').remove();

function error(message) {
  $('error').textContent = message;
  $('error').hidden = false;
}
function busy(value) {
  if(value)closeMenus();
  $('busy').hidden=!value||playing;
  plate.setAttribute('aria-busy',String(value));
  const disabled=!ready||value;
  for(const id of ['copy','save']) {
    const button=$(id);
    if(button.disabled!==disabled)button.disabled=disabled;
    button.classList.toggle('updating',ready&&value);
  }
}

function flush(){
  if(pending&&!scheduled&&!sent&&imageID)dispatch();
}
function request(event) {
  revision++;
  pending=true;
  $('error').hidden=true;
  clearTimeout(scheduled);
  scheduled=null;
  busy(true);
  const kind=event?.target?.type;
  if(kind==='number'||kind==='range'){
    scheduled=setTimeout(()=>{scheduled=null;flush()},kind==='number'?180:85);
  }else flush();
}

function renderOptions(){
  switch(mode){
    case 'image':return {artWidth:+$('art-width').value,tone:$('tone').selectedIndex};
    case 'color':return {width:+$('columns').value, size:+$('size').value, variable:$('spacing').value==='variable'};
    case 'ascii':case 'braille':return {
      size:+$('size').value,autoColumns:automaticColumns,columns:automaticColumns?0:+$('text-columns').value,
      limit:+$('limit').value,discord:$('preset').value.startsWith('discord'),
      ...(mode==='ascii'?{letterGroups:characters.selected(),skip:[...characters.excluded]}:{})
    };
    case 'pixel':return {pixelWidth:+$('pixel-width').value,colors:+$('pixel-colors').value,
      palette:pixelPalettes.get($('pixel-palette').value),pixelDither:$('pixel-dither').selectedIndex};
    case 'minecraft':return {blocks:+$('blocks').value,face:$('face').value,groups:picker.selected(),
      excluded:[...picker.excluded],dither:$('dither').checked};
    case 'svg':return {style:currentStyle,detail:+$('detail-level').value,smoothing:+$('smoothing').value,optimize:$('optimize').checked};
    case 'fourier':return {terms:+$('terms').value,curves:+$('curves').value,silhouette:$('trace').value==='silhouette',grid:$('grid').checked};
    default:{
      const artOptions=readArtOptions();
      if(mode==='foil')artOptions.light=light;
      return {artOptions};
    }
  }
}

async function fontBytes(key) {
  if (!fonts.has(key)) {
    const response = await fetch(`./fonts/${key}.ttf`);
    if (!response.ok) throw Error('Unable to load the typeface.');
    fonts.set(key,await response.blob());
  }
  let blob=fonts.get(key);
  if (!(blob instanceof Blob)) {
    blob=await blob.blob();
    fonts.set(key,blob);
  }
  return blob;
}

async function dispatch() {
  pending = false;
  if (mode==='minecraft' && !jar) {
    ready=false;
    $('filename').textContent=fileName+' · '+original.width+' × '+original.height;
    $('usage').textContent='Java Edition · .minecraft/versions';
    delete $('metrics').dataset.result;
    view.update(original.width,original.height,null,resetView);
    showSource(true);
    busy(false);
    return;
  }
  if (mode==='ascii' && characterFont!==selected) {
    characters.load([]);
    characters.preset('default');
    characterFont=selected;
  }
  const selection=mode==='ascii'?characters:mode==='minecraft'?picker:null;
  if(selection&&!selection.selected().length){
    ready=false;
    busy(false);
    return error(mode==='ascii'?'Select at least one character.':'Select at least one block group.');
  }
  sent = true;
  const key=selected, id=revision, sourceID=imageID;
  const data={mode,...renderOptions()};
  if(!$('vector-width').hidden&&mode!=='image')data.artWidth=defaultWidth;
  const signature=JSON.stringify([mode in textOptions?key:null,data]);
  if(renderSignature!==signature){
    cachedFrames.clear();
    renderSignature=signature;
    cacheVersion++;
  }
  data.id=id;
  data.frame=frameIndex;
  if(source.count>1)data.cacheKey=cacheVersion;
  const taskKey=cacheVersion+'/'+frameIndex;
  if(ready&&lastKey===taskKey&&sourceID===loadedImage){
    sent=false;
    busy(false);
    queuePlayback();
    return;
  }
  lastJob={...data};
  lastKey=null;
  const transfer=[];
  try {
    if(data.mode==='minecraft'&&loadedJar!==jar)data.jar=jar;
    if (data.mode in textOptions && key!==loadedFace) {
      data.fontName=face.selectedOptions[0].text.replace(/\.(ttf|otf|woff)$/i,'');
      data.font=await (await fontBytes(key)).arrayBuffer();
      transfer.push(data.font);
    }
    if(id!==revision){sent=false;flush();return;}
    if(sourceID!==loadedImage){
      data.image=decodedFrame??await createImageBitmap(original);
      if(id!==revision){if(data.image!==decodedFrame)data.image.close();sent=false;flush();return;}
      decodedFrame=null;
      transfer.push(data.image);
    }
    worker.postMessage(data, transfer);
    if(data.font)loadedFace=key;
    if(data.jar)loadedJar=data.jar;
    loadedImage=sourceID;
  } catch(e) {
    failed(e.message);
  }
}
function failed(message) {
  pause();
  pendingExport?.reject(Error(message));
  pendingExport=null;
  sent=false;
  ready=false;
  loadedFace=loadedImage=loadedJar=null;
  $('usage').textContent='';
  $('filename').textContent=fileName;
  delete $('metrics').dataset.result;
  equations=build=drawing=null;
  canvas.hidden=vector.hidden=true;
  view.update(original.width,original.height,null,resetView);
  busy(false);
  error(message);
  flush();
}

worker.onerror = () => failed('Renderer unavailable. Open the site through zig build serve.');
worker.onmessage = async ({data}) => {
  if(data.characters){
    if(loadedFace===characterFont)characters.load(data.characters,true);
    return;
  }
  if (data.export) {
    const task=pendingExport;
    pendingExport=null;
    if(data.error)task?.reject(Error(data.error));
    else task?.resolve(data.result);
    return;
  }
  sent=false;
  if (data.id!==revision) {
    data.bitmap?.close();
    if(data.error)loadedFace=loadedImage=loadedJar=null;
    flush();
    return;
  }
  if(data.error)return failed(data.error);
  if(data.retained)cachedFrames.add(frameIndex);
  const {bitmap,svg,table,build:layout,available,desmos,...timings}=data;
  equations=desmos;
  if(available && catalogJar!==jar){
    picker.load(available);
    catalogJar=jar;
  }
  if(data.maxColumns){
    $('text-columns').max=data.maxColumns;
    if(automaticColumns)$('text-columns').value=data.suggestedColumns;
    else if(+$('text-columns').value>data.maxColumns)$('text-columns').value=data.maxColumns;
  }
  if(data.fontSize)$('size').value=data.fontSize;
  if(mode==='color'&&data.outputWidth)$('columns').value=data.outputWidth;
  build=layout;
  drawing=null;
  if(vector.src) URL.revokeObjectURL(vector.src);
  if(svg){
    drawing=svg;
    vector.src=URL.createObjectURL(drawing);
    sent=true;
    try { await vector.decode(); }
    catch { return failed('Unable to display SVG.'); }
    sent=false;
    if (pending) return flush();
  } else {
    vector.removeAttribute('src');
    if(canvas.width!==bitmap.width)canvas.width=bitmap.width;
    if(canvas.height!==bitmap.height)canvas.height=bitmap.height;
    if (bitmaps) bitmaps.transferFromImageBitmap(bitmap);
    else {
      canvas.getContext('2d').drawImage(bitmap,0,0);
      bitmap.close();
    }
  }
  canvas.hidden=!!svg;
  vector.hidden=!svg;
  canvas.removeAttribute('title');
  const w=build?build.columns*16:svg?vector.naturalWidth:canvas.width;
  const h=build?build.rows*16:svg?vector.naturalHeight:canvas.height;
  view.update(w,h,build,resetView);
  resetView=false;
  if(table){
    $('swatches').replaceChildren(...paletteColors(table).filter(code=>code!=='transparent').map(code=>{
      const swatch=document.createElement('span');
      swatch.style.backgroundColor=swatch.title=code;
      return swatch;
    }));
  }
  $('usage').textContent=data.unit?data.count.toLocaleString()+' '+data.unit+(svg?' · '+(svg.size/1024).toFixed(1)+' KB':''):
    equations?data.count+' curves · '+equations.length.toLocaleString()+' chars':
    table?(data.width===original.width && data.height===original.height?'':'→ '+data.width+' × '+data.height+' · ')+data.colors+' colors':
    svg?data.count.toLocaleString()+' paths · '+(svg.size/1024).toFixed(1)+' KB':
    build?data.columns+' × '+data.rows+' · '+data.placed.toLocaleString()+' blocks':
    data.mode==='color'||data.mode==='image'?(w===original.width&&h===original.height?'':'→ '+w+' × '+h):data.columns+' × '+data.rows+' · '+data.count+' chars'+(data.unique!=null?' · '+data.unique+' unique':'');
  $('filename').textContent=fileName+' · '+original.width+' × '+original.height;
  $('metrics').dataset.result=JSON.stringify(timings);
  lastKey=cacheVersion+'/'+frameIndex;
  ready=true;
  busy(false);
  queuePlayback();
};

let loading=0;
function autoColumns() {
  $('preset').value='custom';
  $('limit').value='';
  automaticColumns=true;
}

let defaultWidth;
const widths=new Map();
function resetWidths() {
  const {width,height}=original;
  for(const [id,side,pixels] of [
    ['columns',16384,32000000],['pixel-width',16384,4194304],
    ['art-width',16384,33554432],['blocks',65535,0x7fffffff]
  ]){
    const input=$(id);
    let max=Math.floor(Math.min(side,side*width/height,Math.sqrt(pixels*width/height)));
    while(max>1&&max*Math.round(max*height/width)>pixels)max--;
    input.max=Math.max(1,max);
    input.defaultValue=input.value=Math.min(width,+input.max);
  }
  defaultWidth=+$('art-width').value;
  widths.clear();
  $('text-columns').max=16384;
  if(mode in textOptions)$('size').value=textOptions[mode].size;
  for(const style of ['ascii','braille'])delete textOptions[style].grid;
  autoColumns();
  light=null;
  $('reset-light').hidden=true;
}

function setPlaying(active){
  playing=active;
  clearTimeout(playbackTimer);
  const play=$('play');
  play.textContent=active?'Ⅱ':'▶';
  play.title=active?'Pause':'Play';
  play.setAttribute('aria-label',play.title);
  if(active){frameStarted=performance.now();queuePlayback()}
}
function pause(){if(playing)setPlaying(false)}
function queuePlayback(){
  clearTimeout(playbackTimer);
  if(!playing||sent||pending||source.count<2)return;
  const remaining=source.duration(frameIndex)-(performance.now()-frameStarted);
  playbackTimer=setTimeout(()=>displayFrame((frameIndex+1)%source.count),Math.max(0,remaining));
}
$('play').onclick=()=>setPlaying(!playing&&source?.count>1);
for(const id of ['copy','save'])$(id).addEventListener('pointerdown',pause);

function showSource(on) {
  const waiting=mode==='minecraft'&&!jar;
  $('original').checked=on||waiting;
  $('original').disabled=waiting;
  view.original(on||waiting);
}

function frameControls(index) {
  const count=source.count;
  $('frames').hidden=count<2;
  $('frame').max=count;
  $('frame').value=index+1;
  $('frame-number').value=(index+1)+' / '+count;
  $('previous').disabled=index===0;
  $('next').disabled=index+1===count;
}

async function displayFrame(index, file) {
  const token=++loading;
  frameStarted=performance.now();
  let next=file?null:source;
  busy(true);
  try {
    if(file)next=await openSource(file.blob);
    if(token!==loading)return;
    const bitmap=await next.frame(index);
    if(token!==loading){bitmap.close();return;}
    decodedFrame?.close();
    decodedFrame=bitmap;
    if(original.width!==bitmap.width)original.width=bitmap.width;
    if(original.height!==bitmap.height)original.height=bitmap.height;
    sourcePixels.globalCompositeOperation='copy';
    sourcePixels.drawImage(bitmap,0,0);
    if(file){
      source?.close();
      source=next;
      fileName=file.name;
      resetView=true;
      renderSignature=null;
      resetWidths();
      showSource(false);
    }
    frameIndex=index;
    frameControls(index);
    imageID++;
    request();
  } catch(e) {
    if(token!==loading)return;
    pause();
    if(source)frameControls(frameIndex);
    busy(false);
    error(file?'This image could not be decoded.':'This frame could not be decoded.');
  } finally {
    if(file && next!==source)next?.close();
  }
}

function openImage(blob,name) {
  pause();
  return displayFrame(0,{blob,name});
}

$('frame').oninput=()=>{
  pause();
  const index=+$('frame').value-1;
  frameControls(index);
  displayFrame(index);
};
$('previous').onclick=()=>{ $('frame').stepDown(); $('frame').oninput(); };
$('next').onclick=()=>{ $('frame').stepUp(); $('frame').oninput(); };

function useFile(file) {
  if (!file||encoding) return;
  pause();
  if (/\.jar$/i.test(file.name)) {
    jar=file;
    renderSignature=null;
    picker.load([]);
    $('client').textContent=jar.name;
    $('ink').value='minecraft';
    $('ink').onchange();
  } else if (/\.(ttf|otf|woff)$/i.test(file.name)) {
    const id='file-'+fonts.size;
    fonts.set(id,file);
    face.add(new Option(file.name,id),0);
    selected=face.value=id;
    if(!(mode in textOptions)){
      $('ink').value='text';
      $('ink').onchange();
      selected=face.value=id;
    }
    request();
  } else if (file.type.startsWith('image/') || /\.(gif|webp|png|jpe?g)$/i.test(file.name)) openImage(file,file.name);
  else error('Choose an image, a font or a Java Edition client JAR.');
}
$('open').onclick=()=>$('image').click();
$('client').onclick=()=>$('jar').click();
for(const input of [$('image'),$('fontfile'),$('jar')]) {
  input.onchange=()=>{ useFile(input.files[0]); input.value=''; };
}

face.onchange=async()=>{
  const value=face.value;
  if (value==='file') {
    face.value=selected;
    return $('fontfile').click();
  }
  if (value==='local') {
    face.value=selected;
    try {
      const list=await window.queryLocalFonts();
      if (!list.length) throw Error();
      const group=document.createElement('optgroup');
      group.label='Installed fonts';
      for (const f of list.sort((a,b)=>a.fullName.localeCompare(b.fullName))) {
        const id='local-'+f.postscriptName;
        fonts.set(id,f);
        group.append(new Option(f.fullName,id));
      }
      face.querySelector('[value=local]').remove();
      face.append(group);
      face.focus();
      try { face.showPicker?.(); } catch { face.focus(); }
    } catch { error('Font access unavailable. Use Open font file… instead.'); }
    return;
  }
  selected=value;
  request();
};
$('original').onchange=e=>showSource(e.target.checked);
const textOptions={color:{size:12},ascii:{size:20},braille:{size:20}};
const kakao=new Option('카카오톡','kakao');
kakao.dataset.dots='24';
const svgOptions={svg:{},lines:{}};
let mode='color';
function changeStyle(next){
  pause();
  if(currentStyle){
    widths.set(currentStyle,$('art-width').value);
    if(mode in textOptions){
      textOptions[mode].font=selected;
      if(mode!=='color')textOptions[mode].grid=[$('preset').value,$('text-columns').value,$('limit').value,automaticColumns];
    }
    if(mode==='svg')svgOptions[currentStyle]={detail:$('detail-level').value,smooth:$('smoothing').value,optimize:$('optimize').checked};
  }
  currentStyle=next;
  next=next==='lines'?'svg':next;
  // Native iOS pickers can still list hidden options.
  if(next==='braille')$('chat-presets').append(kakao);
  else kakao.remove();
  $('art-width').value=widths.get(currentStyle)??defaultWidth??'';
  if(next==='svg'){
    const saved=svgOptions[currentStyle];
    for(const [id,value] of [['detail-level',saved.detail],['smoothing',saved.smooth]]){
      const slider=$(id);
      slider.nextElementSibling.value=slider.value=value??slider.defaultValue;
    }
    $('optimize').checked=saved.optimize??false;
  }
  if(next in textOptions){
    $('text-columns').max=16384;
    const saved=textOptions[next];
    selected=face.value=saved.font??'CascadiaMono';
    if(next!=='color'){
      if(saved.grid)[$('preset').value,$('text-columns').value,$('limit').value,automaticColumns]=saved.grid;
      else autoColumns();
    }
  }
  $('reset-light').hidden=next!=='foil'||!light;
  document.body.classList.remove(mode,'compact','pixel');
  mode=next;
  $('characters').hidden=mode!=='ascii';
  const art=!(mode in textOptions);
  if(art) document.body.classList.add(mode);
  else if(mode!=='color') document.body.classList.add('compact');
  document.body.classList.toggle('art',art);
  document.body.classList.toggle('pixel',mode==='pixel');
  resetView=true;
  closeMenus();
  if(!art)$('size').value=textOptions[mode].size;
  if(mode!=='ascii')$('characters').open=false;
  if(mode!=='minecraft')$('groups').open=false;
  showSource(false);
  request();
};
$('pixel-palette').onchange=()=>{
  $('color-count').hidden=$('pixel-palette').value!=='auto';
  request();
};
$('pixel-dither').onchange=request;
$('preset').onchange=()=>{
  const preset=$('preset').selectedOptions[0];
  if(preset.value==='custom')autoColumns();
  else{
    automaticColumns=false;
    const {cols,dots}=preset.dataset;
    $('text-columns').value=mode==='braille'&&dots?dots:cols;
    $('limit').value=preset.value.startsWith('discord')?2000:'';
  }
  request();
};
for(const id of ['tone','spacing','face','dither','trace','grid','optimize'])$(id).onchange=request;
for(const reset of document.querySelectorAll('[data-reset]')){
  reset.onclick=()=>{
    const id=reset.dataset.reset;
    if(id==='text-columns')autoColumns();
    else $(id).value=Math.min(original.width,+$(id).max);
    if(id!=='art-width'||mode==='image')request();
  };
}
const ranges=[$('detail-level'),$('smoothing')];
for(const slider of ranges) slider.oninput=e=>{
  slider.nextElementSibling.value=slider.value;
  request(e);
};
$('svg-reset').onclick=()=>{
  for(const slider of ranges)slider.nextElementSibling.value=slider.value=slider.defaultValue;
  $('optimize').checked=false;
  request();
};
function normalize(input){
  const value=input.value===''?+input.defaultValue:+input.value;
  return Math.max(+input.min,Math.min(input.max?+input.max:Infinity,Math.round(value)));
}
for (const id of ['columns','size','text-columns','limit','blocks','art-width','pixel-width','pixel-colors','terms','curves']) {
  $(id).onchange=e=>{
    const input=e.target;
    if (id!=='limit' || input.value!=='') input.value=normalize(input);
    if (id==='art-width'&&mode!=='image')return;
    if (id==='text-columns') automaticColumns=false;
    if (id==='size') textOptions[mode].size=+input.value;
    if (id==='limit' || id==='text-columns') $('preset').value='custom';
    request(e);
  };
}
let pointer;
$('viewport').addEventListener('pointerdown',e=>{pointer=e.button===0?[e.clientX,e.clientY]:null});
$('viewport').addEventListener('click',e=>{
  if(!pointer||mode!=='foil'||$('original').checked||Math.hypot(e.clientX-pointer[0],e.clientY-pointer[1])>4)return;
  const box=$('layer').getBoundingClientRect();
  const x=(e.clientX-box.left)/box.width,y=(e.clientY-box.top)/box.height;
  if(x<0||x>1||y<0||y>1)return;
  light=[x,y];
  $('reset-light').hidden=false;
  request();
});
$('reset-light').onclick=()=>{light=null;$('reset-light').hidden=true;request()};
window.ondragover=e=>{e.preventDefault();document.body.classList.add('drag');};
window.ondragleave=e=>{if(!e.relatedTarget)document.body.classList.remove('drag');};
window.ondrop=e=>{e.preventDefault();document.body.classList.remove('drag');useFile(e.dataTransfer.files[0]);};
window.addEventListener('paste',e=>{
  const file=[...e.clipboardData?.files||[]].find(f=>f.type.startsWith('image/'));
  if(file){e.preventDefault();useFile(file);}
});

async function exportMovie(format,state) {
  pause();
  encoding=true;
  const panel=$('encoding'),main=document.querySelector('main');
  main.inert=true;
  panel.hidden=false;
  const controller=new AbortController();
  $('cancel').onclick=()=>controller.abort();
  const job={...lastJob,batch:format};
  try{
    const size=state.drawing?outputSize(original,state.width):null;
    const {encodeMovie}=await import('./movie.js');
    const result=await encodeMovie(format,source,async index=>{
      $('progress').textContent=(index+1)+' / '+source.count;
      const image=cachedFrames.has(index)?null:await source.frame(index);
      if(controller.signal.aborted)image?.close();
      controller.signal.throwIfAborted();
      const result=await workerExport({...job,image,frame:index},image?[image]:[]);
      if(result.retained)cachedFrames.add(index);
      if(result.svg){
        result.svg=await resizeSVG(result.svg,size);
        Object.assign(result,size);
      }
      return result;
    },controller.signal,packet=>fromWorker('gifPacket',packet));
    controller.signal.throwIfAborted();
    return result;
  }finally{
    main.inert=false;
    panel.hidden=true;
    encoding=false;
  }
}

function workerExport(message,transfer=[]){
  if(pendingExport)return Promise.reject(Error('Export in progress.'));
  return new Promise((resolve,reject)=>{
    pendingExport={resolve,reject};
    try {worker.postMessage(message,transfer)}
    catch(e){pendingExport=null;reject(e)}
  });
}

function fromWorker(type,packet){
  if(packet)return workerExport({export:type,...packet},[packet.rgba.buffer]);
  const input=$('ans-columns');
  if(type==='ans')input.value=normalize(input);
  return workerExport({export:type,columns:+input.value});
}

outputMenus(()=>{
  const key=selected;
  const suffix=source?.count>1?'-frame-'+(frameIndex+1):'';
  const base=fileName.replace(/\.[^.]*$/,'');
  return {mode,build,drawing,equations,name:base+suffix,base,animated:source?.count>1,discord:lastJob?.discord,
    width:+$('art-width').value,sourceWidth:original.width,sourceHeight:original.height,
    movie:exportMovie,font:()=>fontBytes(key)};
},fromWorker,error);

document.addEventListener('keydown',e=>{
  if(e.key!=='Escape')return;
  if(encoding)return $('cancel').click();
  pause();
  closeMenus();
  $('groups').open=$('characters').open=false;
  showSource(false);
});

const readArtOptions=modes(request,changeStyle);
const initialLoad=loading;
fetch('./sample.png')
  .then(response=>response.blob())
  .then(blob=>{if(loading===initialLoad)return openImage(blob,'sample.png')})
  .catch(()=>{if(loading===initialLoad)failed('Open an image to begin.')});
