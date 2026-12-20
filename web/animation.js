// Let the browser decode each frame even without WebCodecs.
function gifFrames(data) {
  const view = new DataView(data.buffer);
  const word = i => view.getUint16(i, true);
  const tableBytes = flags => flags & 128 ? 6 << (flags & 7) : 0;
  const header = data.slice(0, 13 + tableBytes(data[10]));
  const frames = [];
  let pos = header.length, control, loops=1;
  function skipBlocks() {
    while (data[pos]) pos += data[pos] + 1;
    if (pos >= data.length) throw Error('Truncated GIF.');
    pos++;
  }
  while (pos < data.length && data[pos] !== 0x3b) {
    const start = pos, block = data[pos++];
    if (block === 0x21) {
      const label = data[pos++];
      skipBlocks();
      if(label===0xff && String.fromCharCode(...data.subarray(start+3,start+14))==='NETSCAPE2.0')loops=word(start+16)===0?0:word(start+16)+1;
      if (label === 0xf9) control = data.subarray(start, pos);
      continue;
    }
    if (block !== 0x2c) throw Error('Invalid GIF frame.');
    const x = word(pos), y = word(pos+2), w = word(pos+4), h = word(pos+6);
    pos += 9 + tableBytes(data[pos+8]);
    const body = pos++;
    skipBlocks();
    const end = pos, gce = control || new Uint8Array();
    frames.push({x, y, w, h, duration:((gce[4]|gce[5]<<8)*10)||100, disposal: (gce[3] >> 2) & 7, still() {
      const descriptor = data.slice(start, body);
      descriptor.fill(0, 1, 5);
      const prefix = header.slice();
      prefix.set(descriptor.subarray(5, 9), 6);
      return new Blob([prefix, gce, descriptor, data.subarray(body, end), Uint8Array.of(0x3b)], {type:'image/gif'});
    }});
    control = null;
  }
  return {frames, loops,width:word(6), height:word(8)};
}

function webpFrames(data) {
  const view = new DataView(data.buffer);
  const word = i => view.getUint32(i, true);
  const triple = i => word(i) & 0xffffff;
  const frames = [];
  let width,height,loops=0;
  for (let pos = 12; pos + 8 <= data.length;) {
    const tag = String.fromCharCode(...data.subarray(pos, pos+4));
    const size = word(pos+4), start = pos+8, end = start+size;
    if (end > data.length) throw Error('Truncated WebP.');
    if (tag === 'VP8X') {
      width = triple(start+4)+1;
      height = triple(start+7)+1;
    }
    if(tag==='ANIM')loops=view.getUint16(start+4,true);
    if (tag === 'ANMF' && size > 16) {
      const x = 2*triple(start), y = 2*triple(start+3);
      const w = triple(start+6)+1, h = triple(start+9)+1;
      const flags = data[start+15];
      frames.push({x, y, w, h, duration:triple(start+12)||100, replace:flags & 2, disposal:flags & 1 ? 2 : 0, still() {
        const body = data.subarray(start+16, end);
        const header = new Uint8Array(30);
        header.set(data.subarray(0, 12));
        new DataView(header.buffer).setUint32(4, 22+body.length, true);
        header.set([86,80,56,88,10,0,0,0,16], 12); // VP8X with alpha
        header.set(data.subarray(start+6, start+12), 24);
        return new Blob([header, body], {type:'image/webp'});
      }});
    }
    pos = end + (size & 1);
  }
  return {frames,width,height,loops};
}

export function animation(data, type) {
  const {frames,width,height,loops} = type === 'image/gif' ? gifFrames(data) : webpFrames(data);
  if (frames.length < 2 || !width || !height) return null;
  const ctx=new OffscreenCanvas(width,height).getContext('2d');
  let revision=0,next=0;
  return {
    count:frames.length,loops,duration:index=>frames[index].duration,
    close(){revision++},
    async frame(index){
      const token=++revision;
      if(index<next){ctx.clearRect(0,0,width,height);next=0}
      // Disposal affects the next frame, so keep the composited canvas.
      while(next<=index){
        const frame=frames[next];
        const tile=await createImageBitmap(frame.still());
        try{
          if(token!==revision)throw new DOMException('Superseded','AbortError');
          const {x,y,w,h,disposal}=frame;
          const restore=disposal===3?ctx.getImageData(x,y,w,h):null;
          if(frame.replace)ctx.clearRect(x,y,w,h);
          ctx.drawImage(tile,x,y);
          const snapshot=next===index?createImageBitmap(ctx.canvas):null;
          if(restore)ctx.putImageData(restore,x,y);
          else if(disposal===2)ctx.clearRect(x,y,w,h);
          next++;
          if(snapshot)return snapshot;
        }finally{tile.close()}
      }
    }
  };
}
