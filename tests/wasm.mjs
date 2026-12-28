import {plot,outline,outputSize} from '../web/vector.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {encodeMovie} from '../web/movie.js';
import {redstonePlayer,schematic} from '../web/schematic.js';

const module =
    await WebAssembly.compile(await readFile(new URL('../zig-out/web/hascii.wasm', import.meta.url)));
const wasm = new WebAssembly.Instance(module).exports;

test('one-column images fit the output height even at the minimum width', () => {
  const image = {width:1, height:32768};
  assert.deepEqual(outputSize(image), {width:1, height:16384});
  assert.deepEqual(outputSize({width:32768, height:1},16384), {width:16384, height:1});
  assert.throws(() => outputSize(image,2), /width/);
  assert.throws(() => outputSize(image,0), /width/);
});

test('invalid allocation sizes do not prevent a subsequent small render', () => {
  const api = new WebAssembly.Instance(module).exports;
  for (const size of [0,0x40000000,0xffffffff]) assert.equal(api.workBuffer(size),0);
  const ptr=api.workBuffer(1);
  assert.ok(ptr);
  new Uint32Array(api.memory.buffer,ptr,1)[0]=0;
  assert.ok(api.traceImage(1,1,false,50,50,false));
});

test('oversized frame archives and players fail before rendering the first frame', async () => {
  for (const [format,count] of [['pngFrames',65535],['svgFrames',65535],['player',65534],['playerNbt',65534]]) {
    await assert.rejects(encodeMovie(format,{count},()=>assert.fail('unexpected render'),
      new AbortController().signal), /ZIP32|schematic dimensions/);
  }
});

test('cancelling mid-frame releases the bitmap and stops the export', async () => {
  const controller=new AbortController();
  let closed=0;
  await assert.rejects(encodeMovie('gif',{count:320},index=>{
    assert.equal(index,0);
    controller.abort();
    return {bitmap:{close(){closed++}}};
  },controller.signal), {name:'AbortError'});
  assert.equal(closed,1);
});

test('coverage is measured in source cells, independent of CSS line height', () => {
  const ptr = wasm.imageBuffer(8, 3);
  const pixels = new Uint32Array(wasm.memory.buffer, ptr, 8 * 48);
  pixels.fill(0x00123456);
  pixels[8 * 17 + 2] = 0xff123456;
  assert.equal(wasm.importRGBA(), 1);
  const cells = new Uint32Array(wasm.memory.buffer, wasm.output(), 15);
  for (let i = 0; i < 3; i++) {
    cells[i * 5] = 65;
    cells[i * 5 + 1] = 8;
  }
  wasm.markEmpty(8, 3);
  assert.deepEqual([cells[0], cells[5], cells[10]], [0, 65, 0]);
});

test('a whole text cell keeps the strongest alpha without changing its glyph or advance',()=>{
  const ptr=wasm.imageBuffer(16,2,false);
  const pixels=new Uint32Array(wasm.memory.buffer,ptr,16*32);
  pixels.fill(0);
  pixels[0]=0x20111111;
  pixels[15*16+4]=0xc8111111;
  pixels[16*16+6]=0xff222222;
  pixels[31*16+15]=0x80333333;
  assert.equal(wasm.importRGBA(),1);
  const cells=new Uint32Array(wasm.memory.buffer,wasm.output(),4*5);
  const widths=[5,11,7,9];
  for(let i=0;i<4;i++)cells.set([65,widths[i],0,0xffffff,65535-i],5*i);
  wasm.markEmpty(16,4);
  for(let i=0;i<4;i++){
    assert.equal(cells[5*i],i===1?0:65);
    assert.equal(cells[5*i+1],widths[i]);
    assert.equal(cells[5*i+4]&65535,65535-i);
    assert.equal(cells[5*i+4]>>>16,[200,0,255,128][i]);
  }
});

test('air and slab counts agree between the two compressed encodings and CSV', async () => {
  const build = {
    module,
    columns: 3,
    rows: 2,
    face: 'south',
    dataVersion: 4440,
    palette: [
      {name: 'minecraft:white_wool', properties: ''}, {name: 'minecraft:oak_slab', properties: 'type=double'}
    ],
    indices: Uint32Array.of(0xffffffff, 0, 0, 0, 0xffffffff, 1),
  };
  assert.equal(
      await (await schematic(build, 'csv')).text(),
      'Block,Count\r\nminecraft:white_wool,3\r\nminecraft:oak_slab,2\r\n');
  const sponge = gunzipSync(await (await schematic(build, 'schem')).arrayBuffer());
  const litematic = gunzipSync(await (await schematic(build, 'litematic')).arrayBuffer());
  const data = sponge.indexOf(Buffer.from([7, 0, 4, 68, 97, 116, 97])) + 7;
  assert.equal(sponge.readInt32BE(data), 6);
  assert.deepEqual([...sponge.subarray(data + 4, data + 10)], [1, 0, 2, 0, 1, 1]);
  const words = litematic.indexOf('BlockStates') + 11;
  assert.equal(litematic.readInt32BE(words), 1);
  assert.equal(litematic.readBigUInt64BE(words + 4), 0x521n);
  const blank = {...build, memory: null, indices: new Uint32Array(6).fill(0xffffffff)};
  assert.equal(await (await schematic(blank, 'csv')).text(), 'Block,Count\r\n');
});

test('palette values crossing a word boundary survive bit packing', async () => {
  const indices = Uint32Array.from({length: 49}, (_, i) => i % 6);
  const palette = Array.from({length: 6}, (_, i) => ({name: 'minecraft:block_' + i, properties: ''}));
  const build = {module, columns: 49, rows: 1, face: 'up', dataVersion: 4440, palette, indices};
  const nbt = gunzipSync(await (await schematic(build, 'litematic')).arrayBuffer());
  const words = nbt.indexOf('BlockStates') + 11;
  let stream = 0n;
  for (let i = 0; i < nbt.readInt32BE(words); i++)
    stream |= nbt.readBigUInt64BE(words + 4 + i * 8) << BigInt(64 * i);
  for (const [i, id] of indices.entries()) assert.equal(Number((stream >> BigInt(3 * i)) & 7n), id + 1);
});

test('compressed formats live in the optional module', async () => {
  const packed = await WebAssembly.compile(await readFile(new URL('../zig-out/web/packed.wasm',import.meta.url)));
  const reader = new WebAssembly.Instance(packed).exports;
  assert.equal(wasm.readJar,undefined);
  assert.equal(reader.traceImage,undefined);
  const ptr=reader.workBuffer(1);
  new Uint8Array(reader.memory.buffer,ptr,4).set([80,75,5,6]);
  assert.equal(reader.readJar(4),0);
  const font=await readFile(new URL('../web/fonts/DejaVuSans.ttf',import.meta.url));
  const data=wasm.workBuffer(Math.ceil(font.length/4));
  new Uint8Array(wasm.memory.buffer,data,font.length).set(font);
  assert.ok(wasm.scan(font.length));
});

test('GPU cells export to ANSI without uploading a source raster', () => {
  const api = new WebAssembly.Instance(module).exports;
  const ptr = api.cellBuffer(2);
  assert.equal(ptr, api.output());
  new Uint32Array(api.memory.buffer, ptr, 10).set([
    65, 8, 0xff8000, 0x123456, 1,
    0, 8, 0xffffff, 0xffffff, 0
  ]);
  const start = api.terminal(2, 1, false);
  const ansi = new TextDecoder().decode(new Uint8Array(api.memory.buffer, start, api.resultLength()));
  assert.ok(ansi.includes('\x1b[48;2;18;52;86m\x1b[38;2;255;128;0mA\x1b[49m '));
});

test('a supplied RGBA palette preserves order and reserves a transparent index', () => {
  const api = new WebAssembly.Instance(module).exports;
  const ptr = api.workBuffer(5);
  const input = new Uint32Array(api.memory.buffer, ptr, 4);
  const palette = new Uint32Array(api.memory.buffer, api.pixelPalette(), 256);
  const colors = [0xff410a17, 0xff2430f4, 0xff0091e3];
  input.set([colors[2], 0, colors[1], colors[0]]);
  palette.set(colors);
  assert.equal(api.pixelArt(4, 1, 3, 1, 0, false), 4);
  assert.deepEqual([...new Uint32Array(api.memory.buffer, api.pixelPalette(), 4)], [0, ...colors]);
  assert.deepEqual([...new Uint8Array(api.memory.buffer, ptr + 16, 4)], [3, 0, 2, 1]);
  for (const size of [0, 1, 257, 514]) assert.equal(api.pixelArt(4, 1, size, 1, 0, false), 0);
  new Uint32Array(api.memory.buffer, ptr, 4).fill(colors[0]);
  new Uint32Array(api.memory.buffer, api.pixelPalette(), 256).fill(colors[0]);
  assert.equal(api.pixelArt(4, 1, 256, 1, 0, false), 256);
});

test('pixel indices and terminal half blocks describe the same transparent odd-height grid', () => {
  const ptr = wasm.workBuffer(8);
  const pixels = [0xff0000ff, 0, 0xffff0000, 0xff00ff00, 0xff302010, 0];
  new Uint32Array(wasm.memory.buffer, ptr, pixels.length).set(pixels);
  assert.equal(wasm.pixelArt(2, 3, 4, 0, 0, false), 5);
  const table = new Uint32Array(wasm.memory.buffer, wasm.pixelPalette(), 5);
  const indices = new Uint8Array(wasm.memory.buffer, ptr + 24, pixels.length);
  assert.deepEqual(Array.from(indices, i => table[i]), pixels);
  const start = wasm.terminal(2, 3, true);
  const art = new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, start, wasm.resultLength()));
  assert.equal(art.replace(/\x1b\[[\d;]+m/g, ''), '▀▄\r\n▀ \r\n');
  assert.equal(wasm.pixelArt(2, 3, 4, 0, 0, true), 0);
});

test('a tiled block match agrees with a single pass including dithering at the join', () => {
  const w = 48, h = 16;
  function match(start, width) {
    const stride = (width + 2) * 4;
    const length = stride * (h + 2) * 4;
    const ptr = wasm.workBuffer(length + 32 + (width * h + 2) * 21);
    const pixels = new Uint32Array(wasm.memory.buffer, ptr, length + 32);
    for (let i = 0; i < length; i++) {
      const x = i % stride + 4 * (start - 1), y = Math.floor(i / stride) - 4;
      const v = 60 + (13 * x + 7 * y) % 50;
      pixels[i] = x < 0 || x >= w * 4 || y < 0 || y >= h * 4 ? 0 : 0xff000000 + v * 0x010101;
    }
    pixels.fill(0xff000000, length, length + 16);
    pixels.fill(0xffffffff, length + 16);
    assert.ok(wasm.blockColors(width, h, 2));
    assert.ok(wasm.matchBlocks(width * h, 2));
    wasm.mixBlocks(width, h, 2, start, 0);
    return new Uint32Array(wasm.memory.buffer, ptr, width * h).slice();
  }
  const full = match(0, w);
  const right = match(15, w - 15);
  for (let y = 0; y < h; y++) {
    assert.deepEqual(right.subarray(y * (w - 15) + 8, (y + 1) * (w - 15)), full.subarray(y * w + 23, (y + 1) * w));
  }
});

test('Fourier contours paste separately and agree with the graph coordinates', () => {
  const w = 96, h = 60;
  const ptr = wasm.workBuffer(w * h);
  const input = new Uint32Array(wasm.memory.buffer, ptr, w * h);
  for (let i = 0; i < input.length; i++) {
    const x = i % w, y = Math.floor(i / w);
    input[i] = Math.hypot(x - 23.5, y - 17.5) < 12 || Math.hypot(x - 71.5, y - 41.5) < 6 ?
        0xffffffff : 0x00123456;
  }
  const trace = (terms, curves, alpha) => {
    const result = wasm.traceFourier(w, h, terms, curves, alpha);
    assert.ok(result);
    const {text,path}=plot(wasm,result);
    const equations = text.split('\n');
    assert.equal(wasm.pathCount(), equations.length);
    assert.equal(path.split('M').length - 1, equations.length);
    assert.doesNotMatch(text, /NaN|Infinity|[<>]/);
    return {equations, path};
  };
  const {equations, path} = trace(1, 2, true);
  assert.match(equations[0], /^\(-4,2\)\+.*\\cos\(2\\pi t\).*\\sin\(2\\pi t\)$/);
  assert.match(equations[1], /^\(4,-2\)/);
  for (const [i, line] of equations.entries()) {
    const [[x, y], [a, b]] = Array.from(line.matchAll(/\(([-\d.]+),([-\d.]+)\)/g), m => [+m[1], +m[2]]);
    const start = path.split('M')[i + 1].split(' ', 2).map(Number);
    assert.deepEqual(start, [Math.round((x + a) * 1000), -Math.round((y + b) * 1000)]);
  }
  assert.deepEqual(trace(1, 1, true).equations, [equations[0]]);
  assert.equal(trace(12, 8, false).equations.length, 2);
  assert.equal(wasm.traceFourier(w, h, 0, 2, false), 0);
  assert.equal(wasm.traceFourier(w, h, 65, 2, false), 0);
  new Uint32Array(wasm.memory.buffer, ptr, w * h).fill(0);
  assert.equal(wasm.traceFourier(w, h, 8, 2, false), 0);
  assert.equal(wasm.geometryWords(), 0);
  assert.equal(wasm.pathCount(), 0);
});

test('a detailed silhouette keeps all joined pieces on one pasteable Desmos line', () => {
  const w = 512, h = 240;
  const ptr = wasm.workBuffer(w * h);
  const pixels = new Uint32Array(wasm.memory.buffer, ptr, w * h);
  pixels.fill(0);
  for (let y = 10; y < h - 10; y++) {
    for (let x = 6; x < w - 6; x++) {
      if (y > 135 || x % 32 < 14) pixels[y * w + x] = 0xff000000;
    }
  }
  const start = wasm.traceFourier(w, h, 32, 1, true);
  assert.ok(start);
  const {text,path}=plot(wasm,start);
  assert.doesNotMatch(text, /[\r\n]|NaN|Infinity/);
  const lists = Array.from(text.matchAll(/\[([0-9.,-]+)\]/g), m => m[1].split(',').map(Number));
  assert.ok(lists.length >= 4);
  const [x, y, dx, dy] = lists;
  assert.ok(x.length > 1);
  assert.ok(lists.every(list => list.length === x.length && list.every(Number.isFinite)));
  for (let i = 0; i < x.length; i++) {
    const next = (i + 1) % x.length;
    assert.ok(Math.abs(x[i] + dx[i] - x[next]) < 1e-8);
    assert.ok(Math.abs(y[i] + dy[i] - y[next]) < 1e-8);
  }
  assert.equal(path.match(/M/g).length, 1);
  assert.equal(wasm.traceFourier(w, h, 32, 513, true), 0);
});

test('SVG detail and curve controls are independent and reset deterministically', () => {
  const w = 180, h = 128;
  const ptr = wasm.workBuffer(w * h);
  const rgba = new Uint32Array(wasm.memory.buffer, ptr, w * h);
  for (let i = 0; i < rgba.length; i++) {
    const x = i % w, y = Math.floor(i / w);
    const ink = Math.abs(y - 60 - 25 * Math.sin(x / 11)) < 2;
    rgba[i] = ink ? 0xff080808 : 0xff000000 | (x + 40) | ((y + 80) << 8) | (160 << 16);
  }
  const trace = (lines, detail = 50, smooth = 50, optimize = false) => {
    const start = wasm.traceImage(w, h, lines, detail, smooth, optimize);
    assert.ok(start);
    const xml = outline(wasm,start,{width:w,height:h},w,h,lines);
    assert.match(xml, /^<svg.*viewBox="0 0 180 128"/);
    assert.ok(xml.endsWith('</svg>'));
    assert.doesNotMatch(xml, /NaN|Infinity/);
    return xml;
  };
  const normal = trace(false);
  assert.ok(trace(false, 50, 50, true).length < normal.length);
  assert.notEqual(trace(false, 20), trace(false, 95));
  assert.notEqual(trace(true, 50, 5), trace(true, 50, 95));
  assert.notEqual(trace(true, 5), trace(true, 95));
  assert.equal(trace(false), normal);
  assert.equal(wasm.traceImage(w, h, 0, 101, 50, 0), 0);
});

test('animated SVG isolates paint references and respects unequal frame times', async()=>{
  const source={count:3,loops:2,duration:i=>[100,300,400][i]};
  const svg=new Blob(['<svg><defs><linearGradient id="gold"/></defs><path fill="url(#gold)" id="band"/><use href="#band"/></svg>']);
  const file=await encodeMovie('animated',source,async()=>({width:30,height:20,svg}),new AbortController().signal);
  const xml=await file.text();
  assert.match(xml,/keyTimes="0;0.125;0.5;1" dur="800ms" repeatCount="2"/);
  for(const i of [0,1,2]){
    assert.ok(xml.includes('id="f'+i+'-gold"'));
    assert.ok(xml.includes('url(#f'+i+'-gold)'));
    assert.ok(xml.includes('href="#f'+i+'-band"'));
  }
});

test('GIF data retains a transparent index and resets the LZW dictionary',()=>{
  const width=257,height=131;
  const ptr=wasm.workBuffer(width*height);
  let random=173;
  const rgba=Uint32Array.from({length:width*height},(_,i)=>{
    random^=random<<13; random^=random>>>17; random^=random<<5;
    return i%11?0xff003300|(random&127):0;
  });
  new Uint32Array(wasm.memory.buffer,ptr,rgba.length).set(rgba);
  const packet=wasm.gifPacket(width,height);
  const data=new Uint8Array(wasm.memory.buffer,packet,wasm.resultLength());
  assert.equal(data[768],8);
  const bytes=[];
  for(let pos=769;data[pos];pos+=data[pos]+1)bytes.push(...data.subarray(pos+1,pos+1+data[pos]));
  const dictionary=Array.from({length:256},(_,i)=>[i]);
  let codeSize=9,previous,bit=0,count=0,resets=0;
  for(;;){
    const start=bit>>3;
    assert.ok(start<bytes.length);
    const packed=bytes[start]|bytes[start+1]<<8|bytes[start+2]<<16;
    const code=packed>>>(bit%8)&((1<<codeSize)-1);
    bit+=codeSize;
    if(code===257)break;
    if(code===256){dictionary.length=258;previous=null;codeSize=9;resets++;continue}
    const entry=dictionary[code]??previous.concat(previous[0]);
    for(const id of entry){
      const color=id?0xff000000|data[id*3]|data[id*3+1]<<8|data[id*3+2]<<16:0;
      assert.equal(color>>>0,rgba[count++]);
    }
    if(previous)dictionary.push(previous.concat(entry[0]));
    if(dictionary.length===1<<codeSize&&codeSize<12)codeSize++;
    previous=entry;
  }
  assert.equal(count,rgba.length);
  assert.ok(resets>1);
});

test('the animated schematic contains a lever and only local clone commands',async()=>{
  const build={columns:2,rows:1,face:'south',dataVersion:4325,module,palette:[{name:'minecraft:stone',properties:''}]};
  const blob=await redstonePlayer(build,[Uint32Array.of(0,0xffffffff),Uint32Array.of(0xffffffff,0)],[100,150]);
  const data=gunzipSync(new Uint8Array(await blob.arrayBuffer())).toString('latin1');
  assert.match(data,/minecraft:lever/);
  assert.match(data,/minecraft:white_concrete/);
  assert.match(data,/minecraft:repeating_command_block/);
  assert.match(data,/minecraft:chain_command_block/);
  assert.equal(data.match(/execute if block /g).length,2);
  assert.equal(data.match(/replace force/g).length,2);
  assert.equal(data.match(/strict replace/g).length,2);
  assert.equal(data.match(/\{powered:1b\} run clone/g).length,4);
  assert.doesNotMatch(data,/scoreboard/);
});

test('GIF and ANSI exports reuse capacity without trailing bytes from the previous result',()=>{
  const api=new WebAssembly.Instance(module).exports;
  function packet(width,height){
    const pixels=width*height;
    const addr=api.workBuffer(pixels);
    const input=new Uint32Array(api.memory.buffer,addr,pixels);
    for(let i=0;i<pixels;i++)input[i]=0xff000000|(i*199);
    const ptr=api.gifPacket(width,height);
    assert.ok(ptr);
    return new Uint8Array(api.memory.buffer,ptr,api.resultLength()).slice();
  }
  function ansi(){
    const ptr=api.workBuffer(3);
    new Uint32Array(api.memory.buffer,ptr,2).set([0xff0000ff,0xff00ff00]);
    const start=api.terminal(2,1,true);
    assert.ok(start);
    return new Uint8Array(api.memory.buffer,start,api.resultLength()).slice();
  }
  const small=packet(3,2),text=ansi();
  packet(120,70);
  assert.deepEqual(ansi(),text);
  assert.deepEqual(packet(3,2),small);
});

test('releasing temporary text buffers twice keeps the loaded font usable', () => {
  const api = new WebAssembly.Instance(module).exports;
  const glyphs = api.glyphBuffer(2);
  assert.ok(glyphs);
  const sheet = new Uint32Array(api.memory.buffer, glyphs, 4 + 256 * 256);
  sheet.set([32, 8, 35, 8]);
  for (let y = 0; y < 16; y++) sheet.fill(0xff000000, 4 + y * 256 + 8, 4 + y * 256 + 16);
  assert.ok(api.importGlyphs(0, 2));
  assert.ok(api.prepare());

  function render(text) {
    const image = api.imageBuffer(16, 1, text);
    assert.ok(image);
    const pixels = new Uint32Array(api.memory.buffer, image, 16 * 16);
    for (let i = 0; i < pixels.length; i++) pixels[i] = i % 16 < 8 ? 0xffffff : 0;
    assert.equal(text ? api.renderText(2, false) : api.render(16), 2);
    return new Uint32Array(api.memory.buffer, api.output(), 10).slice();
  }

  const ascii = render(true);
  const color = render(false);
  api.releaseScratch();
  api.releaseScratch();
  assert.deepEqual(render(true), ascii);
  assert.deepEqual(render(false), color);
});

test('reused geometry stays identical when dimensions and modes change',()=>{
  const api=new WebAssembly.Instance(module).exports;
  function run(wasm,width,height,mode){
    const addr=wasm.workBuffer(width*height);
    const pixels=new Uint32Array(wasm.memory.buffer,addr,width*height);
    for(let i=0;i<pixels.length;i++)pixels[i]=i%7?0xff000000|(i*901):0;
    const ptr=mode==='poly'?wasm.artwork(width,height,0,32,0,0,false):
      mode==='fourier'?wasm.traceFourier(width,height,8,10,false):wasm.traceImage(width,height,false,50,50,false);
    assert.ok(ptr);
    return new Int32Array(wasm.memory.buffer,ptr,wasm.geometryWords()).slice();
  }
  for(const mode of ['svg','poly','fourier','svg']){
    for(const [w,h] of [[41,37],[19,27],[41,37]]){
      assert.deepEqual(run(api,w,h,mode),run(new WebAssembly.Instance(module).exports,w,h,mode));
    }
    api.releaseScratch();
  }
});
