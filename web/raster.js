export const maxSide = 16384;

export function scaledHeight(image, width) {
  const height = Math.max(1, Math.round(width * image.height / image.width));
  // A single output column cannot be shrunk any further.
  return width === 1 ? Math.min(height, maxSide) : height;
}

// Keep the sample outside WASM because renderers may overwrite their input.
let source, sample, smoothing, ctx;
export function sampleImage(wasm, image, width, height, {text, smooth=true, words = width * height} = {}) {
  if (source !== image || smoothing !== smooth || sample.width !== width || sample.height !== height) {
    if(ctx?.canvas.width!==width||ctx.canvas.height!==height){
      ctx=new OffscreenCanvas(width,height).getContext('2d',{willReadFrequently:true});
      ctx.globalCompositeOperation='copy';
      ctx.imageSmoothingQuality='high';
    }
    ctx.imageSmoothingEnabled = smooth;
    ctx.drawImage(image, 0, 0, width, height);
    sample = ctx.getImageData(0, 0, width, height);
    source = image;
    smoothing = smooth;
  }
  const ptr = text === undefined ? wasm.workBuffer(words) : wasm.imageBuffer(width, height / 16, text);
  if (!ptr) throw Error('Not enough image memory. Reduce the width.');
  new Uint8Array(wasm.memory.buffer, ptr, sample.data.length).set(sample.data);
  return text === undefined ? ptr : wasm.importRGBA();
}

export function rgbaBitmap(wasm,ptr,width,height){
  const data=new Uint8ClampedArray(wasm.memory.buffer,ptr,width*height*4);
  const canvas=new OffscreenCanvas(width,height);
  canvas.getContext('2d').putImageData(new ImageData(data,width,height),0,0);
  return canvas.transferToImageBitmap();
}
