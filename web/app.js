import {paletteColors} from './pixel.js';
import {modes,generatesAnimation} from './modes.js';
import {preview} from './preview.js';
import {openSource,frameMs} from './frames.js';
import {outputSize,resizeSVG} from './vector.js';
import {outputMenus, closeMenus} from './output.js';
import {palettePicker} from './palette.js';
import {algorithms,sortingClip} from './sorting.js';
import {lensClip,lensGuide} from './lens.js';
import {videoOrder} from './video-order.js';
import {videoFormats,playClip,soundControls,isSoundFile,originalDuration,selectedPhrase,stopListening} from './playback.js';

const $ = id => document.getElementById(id);
for(const [id,name] of algorithms)$('sort-algorithm').add(new Option(name,id));
$('sort-algorithm').value='quick';
const fullOrder=videoOrder(algorithms);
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
let decoding=false,sourceSeek=false;
let clip,clipIndex=0,playback,seed=Math.floor(Math.random()*2**32);
let painting,paintSeed=1;
let decayJob,decaySeed=31;
let lensCenter=[.5,.5];
const watermarkText=$('watermark-text');
let repostText=watermarkText.defaultValue;
try{
  const saved=localStorage.getItem('hascii.watermarks');
  if(saved?.trim())repostText=saved;
}catch{}
let fixedSlices=false,manualSlices=96;
const loadSound=soundControls(pause,error,()=>{
  if(mode==='sort')request();
});
$('sound-hint').textContent=videoFormats.length?'Save as '+videoFormats.map(key=>key==='mp4'?'MP4':'WebM').join(' / ')+' for sound':'Video unavailable · sound in preview only';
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
  value ||= decoding;
  if(value)closeMenus();
  $('frames').inert=generated()&&value;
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
  view.cancelPlacement();
  decayJob?.abort();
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

function sortAnimation(width){
  const rows=$('sort-axis').value==='rows',slices=$('sort-slices');
  const auto=$('sort-timing').value==='auto',audioMs=auto?originalDuration():null;
  const voice=selectedPhrase();
  slices.max=Math.max(2,Math.min(512,rows?Math.round(width*original.height/original.width):width));
  const animation=sortingClip(original,width,{
    algorithm:$('sort-algorithm').value,rows,slices:manualSlices,seconds:auto?8:+$('sort-seconds').value,audioMs,
    fixed:fixedSlices,extend:!!audioMs&&$('sort-fit').value==='extend',voice,
    seed,bars:$('sort-bars').checked,highlight:$('sort-highlight').checked
  });
  $('sort-manual').hidden=auto;
  $('sort-auto-length').hidden=!auto;
  $('sort-auto-length').textContent=animation.durationMs/1000+' s';
  slices.value=animation.slices;
  $('sort-auto-slices').hidden=!auto;
  $('sort-auto-slices').disabled=!fixedSlices;
  $('sort-fit-field').hidden=!audioMs;
  if(voice){
    const sortMs=animation.durationMs-voice.durationMs;
    $('phrase-info').textContent=animation.slices+' slices · '+sortMs/1000+' s sorting + '+voice.durationMs/1000+' s original';
  }
  return animation;
}

async function planPainting(){
  const style=$('oil-style').value,detail=+$('oil-detail').value;
  const key=[imageID,style,detail,paintSeed].join('/');
  if(painting?.key===key)return painting;
  const ratio=Math.min(1,768/Math.max(original.width,original.height));
  const width=Math.max(1,Math.round(original.width*ratio)),height=Math.max(1,Math.round(original.height*ratio));
  const ctx=new OffscreenCanvas(width,height).getContext('2d');
  ctx.imageSmoothingQuality='high';
  ctx.drawImage(original,0,0,width,height);
  const rgba=ctx.getImageData(0,0,width,height).data;
  const plan=await workerExport({export:'oilPlan',rgba,width,height,style,detail,seed:paintSeed},[rgba.buffer]);
  plan.key=key;
  return plan;
}

function generated(){return generatesAnimation(mode)}

async function prepareDecay(width){
  const style=$('decay-style').value;
  const captures=style==='repost'||style==='screenshot';
  const settings={
    style,generations:+$('decay-generations').value,intensity:+$('decay-intensity').value,
    status:captures?$('decay-status').value:'off',
    watermarks:style==='repost'&&$('decay-watermarks').checked?
      repostText.split(/\r?\n/).map(line=>line.trim()).filter(Boolean):[],
    seed:decaySeed
  };
  $('decay-status').parentElement.hidden=!captures;
  $('repost-tools').hidden=style!=='repost';
  const durationMs=+$('decay-seconds').value*1000;
  const key=JSON.stringify([imageID,width,settings]);
  let result=clip;
  if(result?.key!==key){
    const controller=decayJob=new AbortController();
    try{
      const {decayClip}=await import('./decay.js');
      controller.signal.throwIfAborted();
      result=await decayClip(original,width,settings,controller.signal,generation=>{
        $('busy').textContent='Generation '+generation+' / '+settings.generations;
      });
      result.key=key;
    }finally{
      decayJob=null;
      $('busy').textContent='Rendering...';
    }
  }
  result.configure(durationMs,$('decay-counter').checked);
  return result;
}

async function dispatch() {
  pending = false;
  if(generated()){
    pause();
    const id=revision;
    const position=sourceSeek&&clip?clipIndex/(clip.count-1):null;
    sent=true;
    lastKey=lastJob=equations=build=drawing=null;
    try{
      const width=+$('art-width').value;
      let index=0;
      if(mode==='oil'){
        const {height}=outputSize(original,width);
        const [plan,{oilClip}]=await Promise.all([planPainting(),import('./oil.js')]);
        if(id!==revision)return;
        const count=+$('oil-seconds').value*1000/frameMs;
        const reuse=painting===plan&&clip?.width===width&&clip.height===height;
        index=reuse?Math.round(clipIndex/(clip.count-1)*(count-1)):count-1;
        if(!reuse)clip=oilClip(plan,width,height);
        painting=plan;
        clip.configure(count,+$('oil-relief').value,$('oil-brush').checked);
      }else if(mode==='decay'){
        const before=clip?clipIndex/(clip.count-1):1;
        const result=await prepareDecay(width);
        if(id!==revision){
          if(result!==clip)result.close();
          return;
        }
        index=result===clip?Math.round(before*(result.count-1)):result.count-1;
        if(result!==clip)clip?.close?.();
        clip=result;
      }else if(mode==='lens'){
        if(clip?.imageID!==imageID||clip.width!==width){
          clip=lensClip(original,width);
          clip.imageID=imageID;
        }
        clip.configure(lensOptions(),+$('lens-seconds').value*1000);
      }else clip=sortAnimation(width);
      if(vector.src)URL.revokeObjectURL(vector.src);
      vector.removeAttribute('src');
      vector.hidden=true;
      canvas.hidden=false;
      $('filename').textContent=fileName+' · '+original.width+' × '+original.height;
      delete $('metrics').dataset.result;
      showClip(position==null?index:Math.round(position*(clip.count-1)));
      sourceSeek=false;
      view.original($('original').checked);
      view.update(clip.width,clip.height,null,resetView);
      resetView=false;
      ready=true;
      busy(false);
    }catch(e){
      if(id!==revision)return;
      clip?.close?.();
      clip=null;
      $('frames').hidden=true;
      return failed(e.message);
    }finally{
      sent=false;
      flush();
    }
    return;
  }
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

function displayBitmap(bitmap){
  if(canvas.width!==bitmap.width)canvas.width=bitmap.width;
  if(canvas.height!==bitmap.height)canvas.height=bitmap.height;
  if(bitmaps)bitmaps.transferFromImageBitmap(bitmap);
  else{
    const ctx=canvas.getContext('2d');
    ctx.globalCompositeOperation='copy';
    ctx.drawImage(bitmap,0,0);
    bitmap.close();
  }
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
    displayBitmap(bitmap);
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
function initialWidth(style){
  if(style!=='oil'&&style!=='decay'&&style!=='lens')return defaultWidth;
  const side=style==='oil'?1280:960;
  return Math.min(defaultWidth,side,Math.max(1,Math.round(side*original.width/original.height)));
}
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
  $('art-width').value=initialWidth(currentStyle);
  widths.clear();
  $('text-columns').max=16384;
  if(mode in textOptions)$('size').value=textOptions[mode].size;
  for(const style of ['ascii','braille'])delete textOptions[style].grid;
  autoColumns();
  light=null;
  lensCenter=[.5,.5];
  $('reset-light').hidden=true;
}

function showClip(index){
  clipIndex=index;
  const frame=clip.frames[index];
  displayBitmap(clip.bitmap(index));
  frameControls(index);
  if(mode==='oil'){
    $('usage').textContent=frame.stage+' · '+Math.floor(frame.position).toLocaleString()+' strokes';
    return;
  }
  if(mode==='decay'){
    $('usage').textContent='Generation '+frame.generation+' / '+clip.frames.at(-1).generation;
    return;
  }
  if(mode==='lens'){
    updateLensGuide();
    $('usage').textContent='Center '+lensCenter.map(x=>Math.round(100*x)+'%').join(', ')+' · '+Math.round(frame.amount*100)+'% effect';
    return;
  }
  const action=frame.placements==null?frame.comparisons.toLocaleString()+' comparisons':frame.placements.toLocaleString()+' placements';
  $('usage').textContent=action+' · '+frame.writes.toLocaleString()+' writes';
}

async function runClip(){
  const controller=playback=new AbortController();
  const {signal}=controller;
  try{
    showSource(false);
    let from=clipIndex===clip.count-1?0:clipIndex;
    do{
      await playClip(clip,from,showClip,signal,null,mode==='sort');
      signal.throwIfAborted();
      showClip(clip.count-1);
      from=0;
    }while($('clip-loop').checked);
  }catch(e){
    if(!signal.aborted)error(e.message);
  }finally{
    if(playback===controller)pause();
  }
}

function setPlaying(active){
  if(active)view.cancelPlacement();
  playing=active;
  if(mode==='lens')updateLensGuide();
  clearTimeout(playbackTimer);
  playback?.abort();
  playback=null;
  const play=$('play');
  play.textContent=active?'Ⅱ':'▶';
  play.title=active?'Pause':'Play';
  play.setAttribute('aria-label',play.title);
  if(active&&clip)runClip();
  else if(active){frameStarted=performance.now();queuePlayback()}
}
function pause(){if(playing)setPlaying(false)}
function queuePlayback(){
  clearTimeout(playbackTimer);
  if(!playing||clip||sent||pending||source.count<2)return;
  const remaining=source.duration(frameIndex)-(performance.now()-frameStarted);
  playbackTimer=setTimeout(()=>displayFrame((frameIndex+1)%source.count),Math.max(0,remaining));
}
$('play').onclick=()=>setPlaying(!playing&&(!generated()||clip&&!sent)&&(clip??source)?.count>1);
for(const id of ['copy','save'])$(id).addEventListener('pointerdown',pause);

function showSource(on) {
  const waiting=mode==='minecraft'&&!jar;
  $('original').checked=on||waiting;
  $('original').disabled=waiting;
  view.original(on||waiting);
}

function positionControls(prefix,index,count){
  const slider=$(prefix+'frame');
  slider.max=count;
  slider.value=index+1;
  $(prefix+'previous').disabled=index===0;
  $(prefix+'next').disabled=index+1===count;
}

function frameControls(index){
  const count=(clip??source).count;
  $('frames').hidden=count<2;
  positionControls('',index,count);
  $('frame-number').value=(index+1)+' / '+count;
}

function sourcePosition(index){
  positionControls('source-',index,source.count);
  $('source-index').max=source.count;
  $('source-index').value=index+1;
  $('source-total').textContent='/ '+source.count;
}

function sourceControls(){
  const visible=generated()&&source?.count>1;
  $('source-frames').hidden=!visible;
  $('frame-label').textContent=visible?'Effect':'Frame';
  if(!generated()&&source)frameControls(frameIndex);
  else if(!clip)$('frames').hidden=true;
  if(!visible)return;
  sourcePosition(frameIndex);
  const thumb=$('source-thumb'),ctx=thumb.getContext('2d');
  const scale=Math.min(thumb.width/original.width,thumb.height/original.height);
  const w=original.width*scale,h=original.height*scale;
  ctx.clearRect(0,0,thumb.width,thumb.height);
  ctx.drawImage(original,(thumb.width-w)/2,(thumb.height-h)/2,w,h);
}

async function displayFrame(index, file, event) {
  view.cancelPlacement();
  const token=++loading;
  frameStarted=performance.now();
  let next=file?null:source;
  decoding=true;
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
    decoding=false;
    sourceSeek=generated()&&!file;
    sourceControls();
    if(sourceSeek)view.original(true);
    imageID++;
    request(event);
  } catch(e) {
    if(token!==loading)return;
    decoding=false;
    pause();
    sourceControls();
    view.original($('original').checked);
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

function selectSource(index,event){
  pause();
  stopListening();
  sourcePosition(index);
  displayFrame(index,null,event);
}
$('source-frame').oninput=e=>selectSource(+e.target.value-1,e);
$('source-index').onchange=e=>selectSource(e.target.value===''?frameIndex:normalize(e.target)-1);
$('source-previous').onclick=()=>selectSource(+$('source-frame').value-2);
$('source-next').onclick=()=>selectSource(+$('source-frame').value);

$('frame').oninput=()=>{
  pause();
  const index=+$('frame').value-1;
  if(clip)return showClip(index);
  frameControls(index);
  displayFrame(index);
};
$('previous').onclick=()=>{ $('frame').stepDown(); $('frame').oninput(); };
$('next').onclick=()=>{ $('frame').stepUp(); $('frame').oninput(); };

function useFile(file) {
  if (!file||encoding) return;
  pause();
  if(mode==='sort'&&isSoundFile(file)){
    loadSound(file);
  } else if (/\.jar$/i.test(file.name)) {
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
  view.setPlacement(next==='lens'?startLensPlacement:null);
  pause();
  $('lens-guide').hidden=true;
  stopListening();
  clip?.close?.();
  clip=null;
  painting=null;
  sourceSeek=false;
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
  $('art-width').value=widths.get(currentStyle)??initialWidth(currentStyle)??'';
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
  sourceControls();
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
for(const id of ['tone','spacing','face','dither','trace','grid','optimize','sort-algorithm','sort-axis','sort-fit'])$(id).onchange=request;
$('sort-bars').onchange=$('sort-highlight').onchange=()=>{
  if(!clip)return;
  clip.overlays($('sort-bars').checked,$('sort-highlight').checked);
  showClip(clipIndex);
};
$('edit-order').onclick=()=>{pause();stopListening();$('video-order').showModal()};
$('shuffle').onclick=()=>{seed=Math.floor(Math.random()*2**32);request()};
$('sort-timing').onchange=request;
$('sort-auto-slices').onclick=()=>{fixedSlices=false;manualSlices=96;request()};
$('oil-style').onchange=$('oil-brush').onchange=request;
$('lens-style').onchange=$('lens-motion').onchange=request;
$('lens-center').onclick=()=>{lensCenter=[.5,.5];showSource(false);request()};
for(const id of ['decay-style','decay-counter','decay-watermarks','decay-status'])$(id).onchange=request;
$('decay-remix').onclick=()=>{decaySeed++;request()};
$('edit-watermarks').onclick=()=>{
  pause();
  watermarkText.value=repostText;
  watermarkText.setCustomValidity('');
  $('watermarks').showModal();
  watermarkText.focus();
};
$('cancel-watermarks').onclick=()=>$('watermarks').close();
watermarkText.oninput=$('watermark-form').onreset=()=>watermarkText.setCustomValidity('');
$('watermark-form').onsubmit=e=>{
  if(!watermarkText.value.trim()){
    e.preventDefault();
    watermarkText.setCustomValidity('Enter at least one watermark.');
    watermarkText.reportValidity();
    return;
  }
  repostText=watermarkText.value;
  try{
    if(repostText===watermarkText.defaultValue)localStorage.removeItem('hascii.watermarks');
    else localStorage.setItem('hascii.watermarks',repostText);
  }catch{}
  $('decay-watermarks').checked=true;
  request();
};
$('repaint').onclick=()=>{paintSeed++;request()};
for(const id of ['oil-detail','oil-relief','decay-intensity','lens-strength','lens-radius','lens-zoom'])$(id).oninput=e=>{
  e.target.nextElementSibling.value=e.target.value;
  if(mode==='lens')updateLensGuide();
  request(e);
};
for(const reset of document.querySelectorAll('[data-reset]')){
  reset.onclick=()=>{
    const id=reset.dataset.reset;
    if(id==='text-columns')autoColumns();
    else $(id).value=Math.min(original.width,+$(id).max);
    if(id!=='art-width'||mode==='image'||generated())request();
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
for (const id of ['columns','size','text-columns','limit','blocks','art-width','pixel-width','pixel-colors','terms','curves','sort-slices','sort-seconds','oil-seconds','lens-seconds','decay-seconds','decay-generations']) {
  $(id).onchange=e=>{
    const input=e.target;
    if (id!=='limit' || input.value!=='') input.value=normalize(input);
    if (id==='art-width'&&mode!=='image'&&!generated())return;
    if (id==='text-columns') automaticColumns=false;
    if (id==='sort-slices'){fixedSlices=true;manualSlices=+input.value}
    if (id==='size') textOptions[mode].size=+input.value;
    if (id==='limit' || id==='text-columns') $('preset').value='custom';
    if(generated())request();
    else request(e);
  };
}
function lensOptions(){
  return {
    style:$('lens-style').value,center:lensCenter,strength:+$('lens-strength').value/100,
    radius:+$('lens-radius').value/100,zoom:+$('lens-zoom').value,motion:$('lens-motion').value
  };
}

function updateLensGuide(){
  const guide=$('lens-guide');
  guide.hidden=mode!=='lens'||!clip||playing;
  if(guide.hidden)return;
  const box=lensGuide(clip.width,clip.height,lensOptions(),clip.frames[clipIndex].amount);
  Object.assign(guide.style,{
    left:box.x*100+'%',top:box.y*100+'%',width:box.width*100+'%',height:box.height*100+'%'
  });
}

function startLensPlacement(point){
  if(!clip||!ready||sent||pending||encoding||decoding)return;
  pause();
  const savedCenter=lensCenter,savedFrame=clipIndex;
  view.original(false);
  let redraw;
  function move(center){
    lensCenter=center;
    clip.setCenter(center);
    if(!redraw)redraw=requestAnimationFrame(()=>{
      redraw=null;
      showClip(clip.previewIndex);
    });
  }
  move(point);
  return {
    move,
    finish(center){
      cancelAnimationFrame(redraw);
      lensCenter=center??savedCenter;
      clip.setCenter(lensCenter);
      showClip(savedFrame);
      view.original($('original').checked);
    }
  };
}

let pointer;
$('viewport').addEventListener('pointerdown',e=>{pointer=mode==='foil'&&e.button===0?[e.clientX,e.clientY]:null});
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
  const timeline=clip??source;
  function progress(index){$('progress').textContent=(index+1)+' / '+timeline.count}
  try{
    if(state.videos?.[format]){
      const {ext,all}=state.videos[format];
      const video=all?clip.all(fullOrder()):clip;
      return await playClip(video,0,index=>{
        const prefix=all?video.label(index)+' · ':'';
        $('progress').textContent=prefix+Math.floor(index*video.durationMs/video.count/1000)+' / '+video.durationMs/1000+' s';
      },controller.signal,ext,mode==='sort');
    }
    const size=state.drawing?outputSize(original,state.width):null;
    const {encodeMovie}=await import('./movie.js');
    const result=await encodeMovie(format,timeline,async index=>{
      progress(index);
      if(clip)return {bitmap:clip.bitmap(index)};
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
    },controller.signal,packet=>fromWorker('gifPacket',packet),state.build);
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
  const base=fileName.replace(/\.[^.]*$/,'') || fileName;
  const videos={};
  if(clip){
    const title=mode==='oil'?'Painting':$(mode==='sort'?'sort-algorithm':mode+'-style').selectedOptions[0].text;
    const seconds=clip.durationMs/1000;
    for(const ext of videoFormats){
      videos[ext]={ext,label:title+' · '+seconds+'s'};
      if(mode==='sort')videos[ext+'All']={ext,all:true,label:'All '+algorithms.length+' sorts · '+clip.allDurationMs/1000+'s'};
    }
  }
  return {mode,build,drawing,equations,base,clip,animated:(clip??source)?.count>1,videos,discord:lastJob?.discord,
    width:+$('art-width').value,sourceWidth:original.width,sourceHeight:original.height,
    movie:exportMovie,font:()=>fontBytes(key)};
},fromWorker,error);

document.addEventListener('keydown',e=>{
  if(e.key!=='Escape')return;
  if($('watermarks').open)return;
  if(encoding)return $('cancel').click();
  view.cancelPlacement();
  pause();
  stopListening();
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
