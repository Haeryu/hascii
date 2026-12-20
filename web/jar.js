import {packedReader} from './packed.js';

const decoder = new TextDecoder();

// The index borrows WASM memory until all JSON and PNG reads finish.
export async function clientAssets(file) {
  if (file.size > 256 * 1024 * 1024) throw Error('Choose a vanilla Java Edition client JAR.');
  const [wasm, data] = await Promise.all([packedReader(), file.arrayBuffer()]);
  const ptr = wasm.workBuffer(Math.ceil(file.size / 4));
  if (!ptr) throw Error('Not enough memory to open this JAR.');
  new Uint8Array(wasm.memory.buffer, ptr, file.size).set(new Uint8Array(data));
  const base = wasm.readJar(file.size);
  if (!base) throw Error('Invalid JAR. Choose the client file in .minecraft/versions.');
  const view = new DataView(wasm.memory.buffer, base, wasm.resultLength());
  const index = new Map();
  for (let p = 0; p < view.byteLength;) {
    const length = view.getUint32(p, true), size = view.getUint32(p + 4, true);
    p += 8;
    const name = decoder.decode(new Uint8Array(view.buffer, base + p, length));
    p += length;
    index.set(name, new Uint8Array(view.buffer, base + p, size));
    p += size;
  }
  return {
    index,
    read: path => index.get(path),
    json: path => JSON.parse(decoder.decode(index.get(path))),
  };
}
