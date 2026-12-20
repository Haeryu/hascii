import {artwork} from '../web/artwork.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {inflateRawSync} from 'node:zlib';
import {layerZip} from '../web/zip.js';

const binary=await readFile(new URL('../zig-out/web/hascii.wasm',import.meta.url));
const {instance:{exports:art}}=await WebAssembly.instantiate(binary);
const width=96,height=60;

function render(mode,options){
  const address=art.workBuffer(width*height);
  const pixels=new Uint32Array(art.memory.buffer,address,width*height);
  for(let i=0;i<pixels.length;i++){
    const x=i%width,y=Math.floor(i/width);
    pixels[i]=x<6?0:0xff000000|(x*2)|((y*4)<<8)|((x^y)<<16);
  }
  const {xml}=artwork(art,width,height,{width,height},mode,options);
  assert.match(xml,/^<svg /);
  assert.ok(xml.endsWith('</svg>'));
  assert.doesNotMatch(xml,/NaN|Infinity|undefined|<image|<script|<animate|onpointer|shimmer/);
  assert.ok(xml.includes('clip-path="url(#outline)"'));
  assert.ok(art.pathCount()>0);
  return xml;
}

test('foil uses stationary gradient bands',()=>{
  const metal=render('foil',{bands:7,metal:1,depth:6});
  assert.match(metal,/id="foil0"/);
  assert.doesNotMatch(metal,/glint|sweep/);
});

test('low poly and print plates are repeatable and have distinct structures',()=>{
  const poly=render('poly',{points:90,stroke:4,palette:0});
  assert.match(poly,/stroke-linejoin="round"/);
  assert.equal(poly,render('poly',{points:90,stroke:4,palette:0}));
  assert.match(render('stipple',{dots:1000,radius:80,ink:1}),/<circle /);
  assert.match(render('engraving',{spacing:4,density:110,ink:0}),/<path d="M/);
  const cmyk=render('halftone',{pitch:8,gain:100,screen:0});
  assert.equal(cmyk.match(/mix-blend-mode:multiply/g).length,4);
  assert.equal(cmyk.match(/<g id="[CMYK]"[^>]*><path d="/g).length,4);
  assert.equal(cmyk.match(/a\d+ \d+ 0 1 0 /g).length,art.pathCount()*2);
  assert.match(render('halftone',{pitch:8,gain:100,screen:2}),/<circle [^>]*fill="#/);
  const pop=render('pop',{pitch:6,offset:3,palette:3});
  assert.equal(pop.match(/href="#keyline"/g).length,4);
  assert.doesNotMatch(pop,/feTurbulence/);
});

test('artwork checks wide inputs before converting to style-specific counts',()=>{
  const address=art.workBuffer(1);
  new Uint32Array(art.memory.buffer,address,1)[0]=0xff808080;
  const paper=1,stipple=2,engraving=3,halftone=4,sketch=7;
  for(const [style,amount,strength,variant] of [
    [8,10,0,0],[sketch,257,100,0],[sketch,100,256,0],[sketch,100,100,4],
    [stipple,200001,100,1],[engraving,65538,100,0],[halftone,65540,100,1]
  ]) assert.equal(art.artwork(1,1,style,amount,strength,variant,false),0);
  assert.ok(art.artwork(1,1,paper,33,0,0,false));
  assert.equal(art.pathCount(),16);
});

test('paper ZIP has one aligned, shadow-free SVG for each sheet',async()=>{
  const layered=render('paper',{layers:6,depth:5,palette:0});
  const archive=Buffer.from(await (await layerZip(new Blob([layered]))).arrayBuffer());
  assert.equal(archive.readUInt16LE(archive.length-12),6);
  let pos=0;
  for(let i=1;i<=6;i++){
    assert.equal(archive.readUInt32LE(pos),0x04034b50);
    const start=pos+30+archive.readUInt16LE(pos+26);
    pos=start+archive.readUInt32LE(pos+18);
    const xml=inflateRawSync(archive.subarray(start,pos)).toString();
    assert.equal(xml.match(/id="layer-/g).length,1);
    assert.ok(xml.includes('id="layer-'+i+'"'));
    assert.ok(xml.includes('viewBox="0 0 96 60"'));
    assert.doesNotMatch(xml,/filter="url/);
  }
  assert.equal(archive.readUInt32LE(pos),0x02014b50);
});


test('original palettes separate different hues of similar brightness',()=>{
  const ptr=art.workBuffer(width*height);
  const samples=new Uint32Array(art.memory.buffer,ptr,width*height);
  for(let i=0;i<samples.length;i++)samples[i]=i%width<width/2?0xff0000ff:0xff008b00;
  for(const [mode,options] of [['paper',{layers:6,palette:5,depth:4}],['pop',{pitch:6,offset:4,palette:4,colors:6}],['foil',{bands:6,metal:4,depth:4}]]){
    const {xml:svg}=artwork(art,width,height,{width,height},mode,options);
    assert.ok(svg.includes('#ff0000') && svg.includes('#008b00'));
  }
});

test('sketch tools change the strokes and handle isolated transparent regions',()=>{
  const drawings=[0,1,2].map(tool=>render('sketch',{density:95,pressure:94,tool}));
  assert.equal(new Set(drawings).size,3);
  assert.match(drawings[0],/Q[-\d]+ [^"]+Q/);
  assert.notEqual(drawings[0],render('sketch',{density:95,pressure:94,tool:0,original:true}));
});

test('tone presets do not change the alpha plane and manga contains no chroma',()=>{
  const n=width*height;
  const ptr=art.workBuffer(n);
  const input=Uint32Array.from({length:n},(_,i)=>((i%256)<<24)|(i*15377&0xffffff));
  const outputs=new Set();
  for(let id=0;id<=5;id++){
    new Uint32Array(art.memory.buffer,ptr,n).set(input);
    assert.ok(art.applyTone(width,height,id));
    const pixels=new Uint32Array(art.memory.buffer,ptr,n);
    outputs.add(pixels.join(','));
    if(!id)assert.deepEqual(pixels,input);
    for(const [i,c] of pixels.entries()){
      assert.equal(c>>>24,input[i]>>>24);
      if(id===4 && c>>>24)assert.equal(c&0xffffff,(c&255)*0x010101);
    }
  }
  assert.equal(outputs.size,6);
  assert.equal(art.applyTone(width,height,6),0);
});

test('opaque, empty and narrow images keep distinct clipping geometry',()=>{
  for(const width of [1,2,7]){
    const height=5;
    for(const opaque of [true,false,true]){
      const ptr=art.workBuffer(width*height);
      new Uint32Array(art.memory.buffer,ptr,width*height).fill(opaque?0xff123456:0x00123456);
      const {xml,count}=artwork(art,width,height,{width:width*2,height:height*2},'paper',
        {layers:3,palette:5,depth:2});
      assert.equal(xml.includes('<clipPath'),!opaque);
      assert.equal(count,1);
      assert.ok(xml.includes('width="'+width*2+'" height="10" viewBox="0 0 '+width+' 5"'));
      if(opaque)assert.match(xml,/fill="#563412"/);
      else assert.match(xml,/clip-rule="evenodd" d=""/);
    }
  }
});

test('changing engraving ink preserves the computed ribbon outlines',()=>{
  const mono=render('engraving',{spacing:4,density:100,ink:3});
  const original=render('engraving',{spacing:4,density:100,ink:4});
  assert.doesNotMatch(mono,/<linearGradient/);
  assert.match(original,/<linearGradient id="ink0"/);
  assert.match(original,/offset="1.0000"/);
  assert.deepEqual(mono.match(/ d="M[^"]+"/g),original.match(/ d="M[^"]+"/g));
  assert.equal(mono,render('engraving',{spacing:4,density:100,ink:3}));
});

test('tone batches preserve transparent RGB and never wrap a neighbour into the next row',()=>{
  const width=7,height=9;
  const pixels=new Uint32Array(width*height).fill(0xff563412);
  for(let i=0;i<height;i++)pixels[i*width+width-1]=0x00e0abcd;
  const ptr=art.workBuffer(pixels.length);
  for(const mode of [1,2,3,4,5]){
    new Uint32Array(art.memory.buffer,ptr,pixels.length).set(pixels);
    assert.ok(art.applyTone(width,height,mode));
    const output=new Uint32Array(art.memory.buffer,ptr,pixels.length);
    for(const [i,value] of output.entries()){
      if((pixels[i]>>>24)===0) assert.equal(value,pixels[i]);
      else if(mode<=2)assert.equal(value,output[0]);
    }
  }
});

test('moving the foil light leaves the fitted bands unchanged',()=>{
  const options={metal:2,bands:6,depth:5};
  const plain=render('foil',options);
  const lit=render('foil',{...options,light:[0.25,0.5]});
  assert.match(lit,/<radialGradient [^>]+cx="24" cy="30"/);
  assert.deepEqual(plain.match(/<path id="band[^>]+/g),lit.match(/<path id="band[^>]+/g));
});

test('low poly fits four corners and can exceed the image pixel count',()=>{
  const options={palette:0,stroke:0};
  render('poly',{...options,points:4});
  assert.equal(art.pathCount(),2);
  render('poly',{...options,points:13000});
  assert.ok(art.pathCount()>24000);
});
