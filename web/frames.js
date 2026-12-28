// Generated animations share a fixed clock for seeking and video export.
export const frameMs=40;

export async function openSource(blob) {
  const magic = String.fromCharCode(...new Uint8Array(await blob.slice(0,12).arrayBuffer()));
  const type = magic.startsWith('GIF8') ? 'image/gif' :
    magic.startsWith('RIFF') && magic.endsWith('WEBP') ? 'image/webp' : blob.type;
  if (type === 'image/gif' || type === 'image/webp') {
    const data = await blob.arrayBuffer();
    let decoder;
    try {
      if (self.ImageDecoder && await ImageDecoder.isTypeSupported(type)) {
        decoder = new ImageDecoder({type, data, preferAnimation: true});
        await Promise.all([decoder.tracks.ready, decoder.completed]);
        const count = decoder.tracks.selectedTrack?.frameCount;
        const durations=[];
        const repeats=decoder.tracks.selectedTrack?.repetitionCount;
        if (count) return {
          count, loops:Number.isFinite(repeats)?repeats+1:0,
          duration:index=>durations[index]||100,
          async frame(index) {
            const {image} = await decoder.decode({frameIndex:index});
            durations[index]=Math.round(image.duration/1000);
            try { return await createImageBitmap(image); }
            finally { image.close(); }
          },
          close() { decoder.close(); }
        };
      }
    } catch { /* Try the browser's still-image decoder below. */ }
    decoder?.close();
    const {animation} = await import('./animation.js');
    const sequence = animation(new Uint8Array(data), type);
    if (sequence) return sequence;
  }
  const url = URL.createObjectURL(type === blob.type ? blob : blob.slice(0,blob.size,type));
  const still = new Image();
  try {
    still.src = url;
    await still.decode();
    return {count:1, frame:() => createImageBitmap(still), close:() => URL.revokeObjectURL(url)};
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
}
