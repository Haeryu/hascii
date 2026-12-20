import {sides} from './blocks.js';

// Give each build its own memory so a subsequent render cannot overwrite it.
export function buildMemory(build, instance) {
  if (build.memory) return build.memory;
  const wasm = instance ?? new WebAssembly.Instance(build.module).exports;
  const names = new TextEncoder().encode(
      (build.palette ?? []).map(state => state.name + '\0' + state.properties + '\0').join(''));
  const {frames=[build.indices],tiles,ticks}=build;
  const count=frames[0].length*frames.length;
  const words=count+(ticks?.length??0);
  const nameWords = Math.ceil(names.length / 4);
  const ptr = wasm.workBuffer(words + nameWords + (tiles?.length ?? 0));
  if (!ptr) throw Error('Not enough memory for the block layout.');
  const indices=new Uint32Array(wasm.memory.buffer,ptr,words);
  for(const [i,frame] of frames.entries())indices.set(frame,i*frames[0].length);
  if(ticks)indices.set(ticks,count);
  new Uint8Array(wasm.memory.buffer,ptr+words*4,names.length).set(names);
  if (tiles)
    new Uint32Array(wasm.memory.buffer, ptr + (words + nameWords) * 4, tiles.length).set(tiles);
  build.memory = wasm;
  return wasm;
}

export async function schematic(build, format) {
  const wasm = buildMemory(build);
  const ptr = wasm.exportBuild(
      build.columns, build.rows, sides.indexOf(build.face), build.dataVersion, BigInt(Date.now()),
      {schem: 0, litematic: 1, csv: 2, player:3}[format], build.palette.length,build.ticks?.length??0);
  if (!ptr) throw Error('Unable to encode this build.');
  const bytes = new Uint8Array(wasm.memory.buffer, ptr, wasm.resultLength());
  if (format === 'csv') return new Blob([bytes], {type: 'text/csv'});
  return new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
}

export const maxPlayerFrames=65535-2;

export function redstonePlayer(first,frames,durations){
  const {columns,rows,face,dataVersion,palette,module}=first;
  let elapsed=0,previous=0;
  const ticks=Uint32Array.from(durations,ms=>{
    elapsed+=ms;
    const next=Math.max(previous+1,Math.round(elapsed/50));
    const duration=next-previous;
    previous=next;
    return duration;
  });
  if(previous>65534||frames.length>maxPlayerFrames||rows>65533)throw Error('Animation exceeds the schematic dimensions.');
  const area=columns*rows;
  if(area*frames.length>0xffffffff/4)throw Error('Reduce the block width.');
  if(!frames.length||frames.length!==ticks.length||frames.some(frame=>frame.length!==area))throw Error('Inconsistent frame dimensions.');
  return schematic({columns,rows,face,dataVersion,palette,module,ticks,frames},'player');
}
