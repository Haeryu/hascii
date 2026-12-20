import {packedReader} from './packed.js';

let generation = 0;
export async function loadFont(wasm, buffer, fallback) {
  if (buffer.byteLength >= 4 && new DataView(buffer).getUint32(0) === 0x774f4646) wasm = await packedReader();
  const address = wasm.workBuffer(Math.ceil(buffer.byteLength / 4));
  if (!address) throw Error('Not enough memory for this font.');
  new Uint8Array(wasm.memory.buffer, address, buffer.byteLength).set(new Uint8Array(buffer));
  const info = wasm.scan(buffer.byteLength);
  if (!info) throw Error('Choose a TTF, OTF or WOFF file with a Unicode character map.');
  const [map, count, name, length, unicode, weight, flags] = new Uint32Array(wasm.memory.buffer, info, 7);
  const codes = new Uint32Array(wasm.memory.buffer, map, count);
  const decoder = new TextDecoder(unicode ? 'utf-16be' : 'macintosh');
  const clipboard = {
    family: length ? decoder.decode(new Uint8Array(wasm.memory.buffer, name, length)).trim() || fallback :
                     fallback,
    weight,
    style: flags & 512 ? 'oblique' :
        flags & 1      ? 'italic' :
                         'normal'
  };
  // A later upload can invalidate this WASM view during an await.
  const list = [];
  for (const cp of codes) {
    const text = String.fromCodePoint(cp);
    if (/[\p{Cc}\p{Cf}\p{Cs}\p{M}\p{Zl}\p{Zp}]/u.test(text)) continue;
    list.push({text, cp});
  }
  if (!list.length) throw Error('No standalone characters found.');
  // Reuse of a family name can return metrics for the previous upload.
  const family = 'HasciiFace' + (++generation);
  const face = await new FontFace(family, buffer).load();
  self.fonts.clear();
  self.fonts.add(face);
  const context = new OffscreenCanvas(1, 1).getContext('2d');
  context.font = '64px ' + family;
  context.fontKerning = 'none';
  const metrics = context.measureText('Mg');
  const ascent = metrics.fontBoundingBoxAscent || metrics.actualBoundingBoxAscent;
  const descent = metrics.fontBoundingBoxDescent || metrics.actualBoundingBoxDescent;
  const height = ascent + descent;
  if (!height) throw Error('The font has no usable line metrics.');
  // Measure only selected glyphs. Braille needs only font metrics.
  const advance = g => g.advance ??= context.measureText(g.text).width * 16 / height;
  return {list, advance, height, ascent, count, family, clipboard};
}

export function prepare(wasm, font, variable, letters) {
  const items = font.list.filter(font.advance).map(g => {
    const width = variable ? Math.max(1, Math.round(g.advance)) : 8;
    const sx = Math.min(1, width / g.advance);
    return {...g, width, sx, offset: (width - sx * g.advance) / 2};
  });
  if (!items.length) throw Error('No printable characters in this font.');
  items.sort((a, b) => a.width - b.width || a.cp - b.cp);

  // Ligature expansion must preserve the number of text columns.
  if (!letters) {
    const space = items.find(g=>g.text===' ')?.width || 8;
    for (const g of items) {
      const span = Math.max(1, Math.round(g.width / space));
      const normal = span > 1 ? g.text.normalize('NFKC') : g.text;
      g.symbol = normal.length === span && /^[a-z]+$/i.test(normal) ? normal : g.text;
      g.blank = ' '.repeat(span);
    }
  }

  // One canvas readback per sheet avoids synchronizing once per glyph.
  const large = new OffscreenCanvas(32 * 32, 64 * 16);
  const ctx = large.getContext('2d');
  const small = new OffscreenCanvas(8 * 32, 16 * 16);
  const pixels = small.getContext('2d', {willReadFrequently: true});
  pixels.imageSmoothingQuality = 'high';
  ctx.font = '64px ' + font.family;
  ctx.fontKerning = 'none';
  ctx.fillStyle = '#fff';
  const ptr = wasm.glyphBuffer(items.length);
  if (!ptr) throw Error('Unable to allocate glyph storage.');
  const info = new Uint32Array(wasm.memory.buffer, ptr, 2 * items.length);
  const sheet = new Uint8Array(wasm.memory.buffer, ptr + info.byteLength, small.width * small.height * 4);
  for (let start = 0; start < items.length; start += 512) {
    const n = Math.min(512, items.length - start);
    ctx.resetTransform();
    ctx.clearRect(0, 0, large.width, large.height);
    for (let i = 0; i < n; i++) {
      const g = items[start + i];
      info[2 * (start + i)] = g.cp;
      info[2 * (start + i) + 1] = g.width;
      const x = (i % 32) * 32, y = (i >> 5) * 64;
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, 32, 64);
      ctx.clip();
      ctx.setTransform(
          32 / g.width * g.sx * 16 / font.height, 0, 0, 64 / font.height, x + g.offset * 32 / g.width,
          y + font.ascent * 64 / font.height);
      ctx.fillText(g.text, 0, 0);
      ctx.restore();
    }
    pixels.clearRect(0, 0, small.width, small.height);
    pixels.drawImage(large, 0, 0, small.width, small.height);
    sheet.set(pixels.getImageData(0, 0, small.width, small.height).data);
    if (!wasm.importGlyphs(start, n)) throw Error('Could not import glyphs.');
  }
  if (!letters && !wasm.prepare()) throw Error('Could not prepare the glyph atlas.');
  return {items};
}
