export const maxZipEntries = 0xffff;

// Download each sheet without its display shadow. Each file keeps the
// full viewBox so all layers align when imported into an editor.
export async function layerZip(svg) {
  const xml=await svg.text();
  const sheets=[...xml.matchAll(/<g id="layer-\d+"[\s\S]*?<\/g>/g)];
  const archive=zip();
  for (const [i,sheet] of sheets.entries()) {
    const content=xml.slice(0,sheets[0].index)+sheet[0].replace(' filter="url(#lift)"','')+
      xml.slice(sheets.at(-1).index+sheets.at(-1)[0].length);
    await archive.add('layer-'+String(i+1).padStart(2,'0')+'.svg',new Blob([content]));
  }
  return archive.finish();
}

export function zip(){
  const files=[],directory=[];
  let offset=0,bytes=0;
  async function add(filename,data){
    if(directory.length/2>=maxZipEntries||data.size>0xffffffff)throw Error('Archive exceeds ZIP32 capacity.');
    // Gzip wraps a DEFLATE stream with a fixed header and a CRC32 trailer.
    const compressed=await new Response(data.stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    const gzip=new DataView(compressed);
    if(gzip.getUint8(3)!==0)throw Error('Unsupported gzip header.');
    const payload=new Uint8Array(compressed,10,compressed.byteLength-18);
    const name=new TextEncoder().encode(filename);
    if(offset+bytes+30+46+2*name.length+payload.length>0xffffffff)throw Error('Archive exceeds ZIP32 capacity.');
    const header=new DataView(new ArrayBuffer(30));
    header.setUint32(0,0x04034b50,true);
    header.setUint16(4,20,true);
    header.setUint16(8,8,true);
    header.setUint16(12,33,true);
    header.setUint32(14,gzip.getUint32(compressed.byteLength-8,true),true);
    header.setUint32(18,payload.length,true);
    header.setUint32(22,data.size,true);
    header.setUint16(26,name.length,true);
    files.push(header,name,payload);
    const central=new DataView(new ArrayBuffer(46));
    central.setUint32(0,0x02014b50,true);
    central.setUint16(4,20,true);
    new Uint8Array(central.buffer,6,26).set(new Uint8Array(header.buffer,4));
    central.setUint32(42,offset,true);
    directory.push(central,name);
    offset+=30+name.length+payload.length;
    bytes+=46+name.length;
  }
  function finish(){
    const count=directory.length/2;
    const end=new DataView(new ArrayBuffer(22));
    end.setUint32(0,0x06054b50,true);
    end.setUint16(8,count,true);
    end.setUint16(10,count,true);
    end.setUint32(12,bytes,true);
    end.setUint32(16,offset,true);
    return new Blob([...files,...directory,end],{type:'application/zip'});
  }
  return {add,finish};
}
