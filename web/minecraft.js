import {withImage} from './gpu.js';
import {raster} from './mosaic-view.js';
import {readBlocks, sides} from './blocks.js';
import {renderGPU} from './block-gpu.js';

let client;

function catalog(wasm, face, groups, excluded) {
  const cubes = client.cubes.filter(c => groups.includes(c.group) && !excluded.has(c.name));
  const n = cubes.length;
  if (!n || n > 65535) throw Error('No suitable blocks. Choose another JAR or palette.');
  const ptr = wasm.catalogBuffer(n, client.pixels.length);
  if (!ptr) throw Error('Not enough memory for the block palette.');
  new Uint32Array(wasm.memory.buffer, ptr, client.pixels.length).set(client.pixels);
  const base = ptr + client.pixels.byteLength;
  const input = new Uint32Array(wasm.memory.buffer, base, n * 9);
  cubes.forEach(({faces, state}, i) => {
    input.set(faces, i * 9);
    input[i * 9 + 6] = (state.x ?? 0) / 90;
    input[i * 9 + 7] = (state.y ?? 0) / 90;
    input[i * 9 + 8] = +!!state.uvlock;
  });
  const info = wasm.projectBlocks(sides.indexOf(face), n, client.pixels.length);
  if (!info) throw Error('Block projection failed.');
  const [count, facePtr, tilePtr, samplePtr] = new Uint32Array(wasm.memory.buffer, info, 4);
  const faces = new Int32Array(wasm.memory.buffer, facePtr, count * 4);
  const tiles = new Uint32Array(wasm.memory.buffer, tilePtr, count * 256).slice();
  const samples = new Uint32Array(wasm.memory.buffer, samplePtr, count * 16).slice();
  const palette = Array.from({length: count}, (_, i) => {
    const {name, properties} = cubes[faces[4 * i + 3]];
    return {name, properties};
  });
  return {tiles, samples, palette};
}

function matchTile(wasm, catalog, ctx, columns, rows, x, y, dither) {
  const {samples, palette} = catalog;
  const target = new Uint32Array(ctx.getImageData(0, 0, (columns + 2) * 4, (rows + 2) * 4).data.buffer);
  const count = rows * columns;
  const words = target.length + samples.length;
  const ptr = wasm.workBuffer(words + (count + palette.length) * 21);
  if (!ptr) throw Error('Not enough memory for this build.');
  const input = new Uint32Array(wasm.memory.buffer, ptr, words);
  input.set(target);
  input.set(samples, target.length);
  const patches = wasm.blockColors(columns, rows, palette.length);
  if (!patches) throw Error('Could not compare block colours.');
  const indices = new Uint32Array(wasm.memory.buffer, ptr, count);
  if (!wasm.matchBlocks(count, palette.length)) throw Error('Block matching failed.');
  if (dither) wasm.mixBlocks(columns, rows, palette.length, x, y);
  const canvas = new OffscreenCanvas(columns * 16, rows * 16);
  const placement = indices.slice();
  canvas.getContext('2d').putImageData(
      raster({tiles: catalog.tiles, indices: placement, columns}, 0, 0, canvas.width, canvas.height, wasm), 0,
      0);
  return {indices: placement, bitmap: canvas.transferToImageBitmap(), backend: 'SIMD'};
}

export async function buildMosaic(wasm, gpu, image, job) {
  if (job.jar) {
    client = await readBlocks(wasm, job.jar);
    client.available = Array.from(new Map(client.cubes.map(cube => [cube.name, cube.group])));
  }
  if (!client) throw Error('Choose a Java Edition client JAR from .minecraft/versions.');
  const {blocks: columns, face, groups} = job;
  const rows = Math.max(1, Math.round(columns * image.height / image.width));
  if (!Number.isSafeInteger(columns) || columns < 1 || Math.max(columns, rows) > 65535)
    throw Error('Schematic dimensions must fit in 16 bits. Reduce Width.');
  if (columns * rows > 0x7fffffff) throw Error('The volume exceeds the NBT array size.');
  const key = JSON.stringify([face, groups, job.excluded]);
  if (client.key !== key) {
    client.selected = catalog(wasm, face, groups, new Set(job.excluded));
    client.key = key;
  }
  const selected = client.selected;
  const render = tile => mosaic(client, selected, job, rows, tile);
  if (gpu) {
    try {
      return await withImage(gpu, image, columns * 4, rows * 4, (resize, buffer) => {
        const catalog = {
          count: selected.palette.length,
          samples: buffer(selected.samples),
          tiles: buffer(selected.tiles)
        };
        return render((...args) => renderGPU(gpu, resize, catalog, ...args));
      });
    } catch (e) {
      console.warn('WebGPU blocks:', e.message);
    }
  }
  const ctx = new OffscreenCanvas((Math.min(256, columns) + 2) * 4, (Math.min(256, rows) + 2) * 4)
      .getContext('2d', {willReadFrequently: true});
  ctx.imageSmoothingQuality = 'high';
  ctx.globalCompositeOperation = 'copy';
  return render((w, h, x, y, dither) => {
    ctx.drawImage(image, (1-x)*4, (1-y)*4, columns*4, rows*4);
    return matchTile(wasm, selected, ctx, w, h, x, y, dither);
  });
}

async function mosaic(client, selected, job, rows, tile) {
  const {face, blocks: columns} = job;
  const {palette, tiles} = selected;
  const {version, dataVersion, available} = client;
  const indices = new Uint32Array(columns * rows);
  const build = {columns, rows, face, dataVersion, palette, indices};
  // Eight dither phases can carry an update eight cells across a tile boundary.
  const single = columns <= 256 && rows <= 256;
  const overlap = job.dither && !single ? 8 : 0;
  const tileSize = 256 - 2 * overlap;
  const scale = Math.min(16, 4096 / Math.max(columns, rows));
  const overview = single ?
      null :
      new OffscreenCanvas(Math.max(1, Math.round(columns * scale)), Math.max(1, Math.round(rows * scale)))
          .getContext('2d');
  if (overview) overview.imageSmoothingQuality = 'high';
  let placed = 0, backend, bitmap;
  for (let y = 0; y < rows; y += tileSize)
    for (let x = 0; x < columns; x += tileSize) {
      const w = Math.min(tileSize, columns - x), h = Math.min(tileSize, rows - y);
      const sx = Math.max(0, x - overlap), sy = Math.max(0, y - overlap);
      const tw = Math.min(columns, x + w + overlap) - sx, th = Math.min(rows, y + h + overlap) - sy;
      const part = await tile(tw, th, sx, sy, job.dither);
      backend = part.backend;
      for (let j = 0; j < h; j++) {
        const start = (j + y - sy) * tw + (x - sx);
        const row = part.indices.subarray(start, start + w);
        indices.set(row, columns * (y + j) + x);
        for (const id of row)
          if (id !== 0xffffffff) placed++;
      }
      if (single)
        bitmap = part.bitmap;
      else {
        const left = Math.round(x * scale), top = Math.round(y * scale);
        overview.drawImage(
            part.bitmap, (x - sx) * 16, (y - sy) * 16, w * 16, h * 16, left, top,
            Math.round((x + w) * scale) - left, Math.round((y + h) * scale) - top);
        part.bitmap.close();
      }
    }
  if (overview) {
    bitmap = overview.canvas.transferToImageBitmap();
    build.tiles = tiles.slice(); // The transferred buffer must not detach the catalog.
  }
  return {
    mode: 'minecraft',
    columns,
    rows,
    bitmap,
    backend,
    candidates: palette.length,
    placed,
    version,
    build,
    available
  };
}
