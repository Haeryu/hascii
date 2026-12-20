import {sampleImage,rgbaBitmap,maxSide,scaledHeight} from './raster.js';
import {encodePNG} from './png.js';

export function pixelArt(wasm, image, job) {
  const width = job.pixelWidth;
  const height = scaledHeight(image, width);
  const n = width * height;
  if (!Number.isInteger(width) || width < 1 || Math.max(width,height) > maxSide || n > 4194304)
    throw Error('Reduce the pixel width for this image.');
  const shrink = width < image.width && Math.max(width, height) <= 4096 && n <= 1048576;
  const scale = shrink ? 4 : 1;
  const w = width * scale, h = height * scale;
  const ptr = sampleImage(wasm, image, w, h, {smooth: width < image.width, words: shrink ? 16 * n : n + Math.ceil(n / 4)});
  const palette = job.palette;
  const colors = palette ? palette.colors.length : job.colors;
  if (palette) {
    if (colors < 2 || colors > 256) throw Error('Invalid palette size.');
    new Uint8Array(wasm.memory.buffer, wasm.pixelPalette(), colors * 4).set(palette.colors.flat());
  }
  const mode = !palette ? 0 : palette.ramp ? 2 : 1;
  const count = wasm.pixelArt(width, height, colors, mode, job.pixelDither, shrink);
  if (!count) throw Error('Unable to make a pixel palette.');
  const table = new Uint8Array(wasm.memory.buffer, wasm.pixelPalette(), count * 4);
  const indices = new Uint8Array(wasm.memory.buffer, ptr + n * 4, n);
  const output={mode:'pixel',width,height,table:table.slice(),indices:indices.slice()};
  return {width,height,output,table:output.table,bitmap:rgbaBitmap(wasm,ptr,width,height),colors:count-Number(!table[3])};
}

export function indexedPNG(wasm, {width, height, table, indices}) {
  const rows = new Uint8Array((width + 1) * height);
  for (let y = 0; y < height; y++) {
    rows.set(indices.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  }
  return encodePNG(wasm, width, height, new Blob([rows]).stream(), table);
}

export function paletteColors(table){
  return Array.from({length:table.length/4},(_,i)=>{
    const pos=i*4;
    return table[pos+3]?'#'+(table[pos]*65536+table[pos+1]*256+table[pos+2]).toString(16).padStart(6,'0'):'transparent';
  });
}

export function cssArt({width,height,indices,table}) {
  const colors=paletteColors(table);
  const pct=(a,b)=>+(100*a/b).toFixed(6)+'%';
  const edges=Array.from({length:width+1},(_,i)=>pct(i,width));
  const lines=[];
  for(let y=0;y<height;y++){
    const row=indices.subarray(y*width,(y+1)*width);
    const stops=[];
    for(let x=0;x<width;){
      const start=x, id=row[x++];
      while(x<width&&row[x]===id)x++;
      stops.push(colors[id]+' '+edges[start]+' '+edges[x]);
    }
    lines.push('linear-gradient(90deg,'+stops.join(',')+') 0 '+pct(y,Math.max(1,height-1)));
  }
  return '.hascii{display:block;width:100%;aspect-ratio:'+width+'/'+height+';background:'+
    lines.join(',\n')+';background-size:100% calc(100% / '+height+' + 1px);background-repeat:no-repeat}';
}
