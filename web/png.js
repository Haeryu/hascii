function chunk(wasm, tag, bytes) {
  const data = new Uint8Array(bytes.length + 12);
  const view = new DataView(data.buffer);
  view.setUint32(0, bytes.length);
  data.set(new TextEncoder().encode(tag), 4);
  data.set(bytes, 8);
  const ptr = wasm.reserveBytes(bytes.length + 4);
  if (!ptr) throw Error('Not enough memory for PNG.');
  new Uint8Array(wasm.memory.buffer, ptr, bytes.length + 4).set(data.subarray(4, -4));
  view.setUint32(bytes.length + 8, wasm.crc32(bytes.length + 4));
  return data;
}

// PNG filter type 0 precedes each raw scanline.
export async function encodePNG(wasm, width, height, source, palette = null) {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([8, palette ? 3 : 6], 8);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk(wasm, 'IHDR', header)];
  if (palette) {
    const rgb = new Uint8Array(palette.length / 4 * 3);
    for (let i = 0; i < palette.length; i += 4) rgb.set(palette.subarray(i, i + 3), i / 4 * 3);
    parts.push(chunk(wasm, 'PLTE', rgb));
    if (!palette[3]) parts.push(chunk(wasm, 'tRNS', Uint8Array.of(0)));
  }
  const compressed = source.pipeThrough(new CompressionStream('deflate'));
  for await (const data of compressed) parts.push(chunk(wasm, 'IDAT', data));
  parts.push(chunk(wasm, 'IEND', new Uint8Array(0)));
  return new Blob(parts, {type: 'image/png'});
}
