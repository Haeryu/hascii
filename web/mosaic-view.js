import {encodePNG} from './png.js';
import {buildMemory} from './schematic.js';

// Zoom and export share one WASM output buffer. Consume the view immediately.
export function raster(build, left, top, width, height, instance) {
  const wasm = buildMemory(build, instance);
  const ptr =
      wasm.rasterBlocks(build.indices.length, build.columns, build.tiles.length, left, top, width, height);
  if (!ptr) throw Error('Unable to render block preview.');
  return new ImageData(new Uint8ClampedArray(wasm.memory.buffer, ptr, width * height * 4), width, height);
}

export async function mosaicPNG(build) {
  const width = build.columns * 16, height = build.rows * 16;
  let y = 0;
  const stream = new ReadableStream({
    pull(controller) {
      const count = Math.min(16, height - y);
      const source = raster(build, 0, y, width, count).data;
      const stride = width * 4;
      const rows = new Uint8Array(count * (stride + 1));
      for (let i = 0; i < count; i++)
        rows.set(source.subarray(i * stride, (i + 1) * stride), i * (stride + 1) + 1);
      controller.enqueue(rows);
      y += count;
      if (y === height) controller.close();
    }
  });
  return encodePNG(buildMemory(build), width, height, stream);
}
