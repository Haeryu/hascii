import {frameMs} from './frames.js';

const bytes=(...values)=>Uint8Array.from(values);
const short=(...values)=>bytes(...values.flatMap(n=>[n>>>8,n]));
function words(...values){
  return wordArray(values);
}
function wordArray(values){
  const data=new DataView(new ArrayBuffer(values.length*4));
  values.forEach((n,i)=>data.setUint32(i*4,n));
  return data.buffer;
}
const zero=n=>new Uint8Array(n);
function box(name,...parts){
  const body=new Blob(parts);
  return new Blob([words(body.size+8),name,body]);
}
const full=(name,...parts)=>box(name,words(0),...parts);
const matrix=words(65536,0,0,0,65536,0,0,0,1<<30);

// Use the same rounded boundaries for the encoder and the MP4 sample table.
// This also trims the final AAC block's zero padding.
function sampleTimes(n,ticks,video){
  const groups=[];
  let start=0;
  for(let i=1;i<=n;i++){
    const end=video?Math.round(i*ticks/n):Math.min(i*1024,ticks);
    const duration=end-start;
    if(groups.at(-1)===duration)groups[groups.length-2]++;
    else groups.push(1,duration);
    start=end;
  }
  return full('stts',words(groups.length/2),wordArray(groups));
}

// A non-fragmented MP4, one contiguous chunk per track. Baseline H.264 has
// no B-frames, so display and decode order are identical. AAC-LC uses 1024
// samples per packet. Track durations in the movie header are milliseconds.
function track({width,height,description,sizes,keys,rate},offset,duration){
  const video=!!width;
  const ticks=video?duration*90:Math.min(sizes.length*1024,Math.round(rate*duration/1000));
  const header=box('tkhd',words(3,0,0,video?1:2,0,duration,0,0,0,video?0:0x1000000),matrix,words(width<<16,height<<16));
  const media=full('mdhd',words(0,0,rate,ticks),short(0x55c4,0));
  const handler=full('hdlr',words(0),video?'vide':'soun',zero(13));
  const info=video?box('vmhd',words(1,0,0)):full('smhd',words(0));
  const refs=box('dinf',full('dref',words(1),box('url ',words(1))));
  const entry=video?
    box('avc1',zero(6),short(1),zero(16),short(width,height),words(72<<16,72<<16,0),short(1),zero(32),short(24,65535),box('avcC',description)):
    box('mp4a',zero(6),short(1),zero(8),short(2,16,0,0),words(rate<<16),
      full('esds',bytes(3,25,0,2,0,4,17,0x40,0x15,0,0,0),words(128000,128000),
        bytes(5,2,0x10|(rate===48000?1:2),rate===48000?0x90:0x10,6,1,2)));
  const table=box('stbl',
    full('stsd',words(1),entry),sampleTimes(sizes.length,ticks,video),
    full('stsc',words(1,1,sizes.length,1)),full('stsz',words(0,sizes.length),wordArray(sizes)),
    full('stco',words(1,offset)),video?full('stss',words(keys.length,...keys)):zero(0));
  return box('trak',header,box('mdia',media,handler,box('minf',info,refs,table)));
}

function movie(video,audio,duration){
  const type=box('ftyp','isom',words(512),'isomiso2avc1mp41');
  const data=box('mdat',video.data,audio?.data??zero(0));
  const header=full('mvhd',words(0,0,1000,duration,65536),short(256,0),zero(8),matrix,zero(24),words(audio?3:2));
  const offset=type.size+8;
  const meta=box('moov',header,track(video,offset,duration),
    audio?track(audio,offset+video.data.size,duration):zero(0));
  return new Blob([type,data,meta],{type:'video/mp4'});
}

async function encode(Encoder,config,count,submit,signal){
  const parts=[],sizes=[],keys=[];
  let description,failure,wake;
  function resume(){wake?.()}
  const encoder=new Encoder({
    output(chunk,meta){
      const data=new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      parts.push(data);
      sizes.push(data.length);
      if(config.width&&chunk.type==='key')keys.push(sizes.length);
      description??=meta.decoderConfig?.description;
    },
    error(e){failure=e;resume()}
  });
  encoder.ondequeue=resume;
  signal.addEventListener('abort',resume);
  try{
    encoder.configure(config);
    for(let i=0;i<count;i++){
      if(encoder.encodeQueueSize>12&&!signal.aborted&&!failure)await new Promise(resolve=>wake=resolve);
      signal.throwIfAborted();
      if(failure)throw failure;
      submit(encoder,i);
    }
    await encoder.flush();
    if(failure)throw failure;
    if(!sizes.length||config.width&&(!description||sizes.length!==count))throw Error('Incomplete MP4. Try WebM.');
    return {data:new Blob(parts),sizes,keys,description};
  }finally{
    signal.removeEventListener('abort',resume);
    if(encoder.state!=='closed')encoder.close();
  }
}

export async function encodeMP4(clip,buffer,volume,progress,signal){
  const width=clip.width+clip.width%2,height=clip.height+clip.height%2;
  const duration=clip.durationMs,step=duration*1000/clip.count;
  const videoConfig={codec:width*height>2097152?'avc1.420033':'avc1.42002a',width,height,
    framerate:1000/frameMs,bitrate:Math.min(32000000,Math.max(4000000,width*height*6))};
  const rate=buffer?.sampleRate;
  const audioConfig={codec:'mp4a.40.2',sampleRate:rate,numberOfChannels:2,bitrate:128000};
  if(!(await VideoEncoder.isConfigSupported(videoConfig)).supported||
    buffer&&(![44100,48000].includes(rate)||!(await AudioEncoder.isConfigSupported(audioConfig)).supported))return null;
  const canvas=new OffscreenCanvas(width,height);
  const ctx=canvas.getContext('2d',{alpha:false});
  const video=await encode(VideoEncoder,videoConfig,clip.count,(encoder,i)=>{
    clip.paint(ctx,i);
    const timestamp=Math.round(i*step);
    const frame=new VideoFrame(canvas,{timestamp,duration:Math.round((i+1)*step)-timestamp});
    try{encoder.encode(frame,{keyFrame:i%50===0})}finally{frame.close()}
    progress(i);
  },signal);
  Object.assign(video,{width,height,rate:90000});
  let audio;
  if(buffer){
    const left=buffer.getChannelData(0),right=buffer.numberOfChannels>1?buffer.getChannelData(1):left;
    const data=new Float32Array(2048),samples=Math.round(duration*rate/1000);
    audio=await encode(AudioEncoder,audioConfig,Math.ceil(samples/1024),(encoder,i)=>{
      const start=i*1024;
      for(let j=0;j<1024;j++){
        const k=start+j;
        data[2*j]=k<samples&&k<buffer.length?left[k]*volume:0;
        data[2*j+1]=k<samples&&k<buffer.length?right[k]*volume:0;
      }
      const block=new AudioData({format:'f32',timestamp:Math.round(start*1e6/rate),
        sampleRate:rate,numberOfChannels:2,numberOfFrames:1024,data});
      try{encoder.encode(block)}finally{block.close()}
    },signal);
    audio.rate=rate;
  }
  signal.throwIfAborted();
  return movie(video,audio,duration);
}
