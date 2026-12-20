// Private instances let the browser reclaim each upload’s decompression memory.
let compiled;
export async function packedReader() {
  if (!compiled) {
    compiled = WebAssembly.compileStreaming(fetch(new URL('./packed.wasm', import.meta.url)))
      .catch(error => { compiled = null; throw error; });
  }
  return new WebAssembly.Instance(await compiled).exports;
}
