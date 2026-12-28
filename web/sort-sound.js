import {frameMs} from './sorting.js';

const $=id=>document.getElementById(id);
const sound=$('sort-audio'),volume=$('sort-volume'),file=$('sound-file');
let context,sample,revision=0,activeGain;
const audio=()=>context??=new AudioContext();

export function soundControls(pause,error){
  const clear=$('clear-sound');
  let selected=sound.value;
  $('open-sound').onclick=()=>file.click();
  clear.onclick=()=>{
    pause();
    revision++;
    sample=null;
    clear.hidden=true;
    clear.textContent=clear.title='';
    if(selected==='sample'||selected==='track')selected=sound.value='beeps';
  };
  volume.oninput=()=>{
    if(activeGain)activeGain.gain.setTargetAtTime(+volume.value/100,context.currentTime,.01);
  };
  sound.onchange=()=>{
    pause();
    if(!sample&&(sound.value==='sample'||sound.value==='track')){
      file.click();
      return;
    }
    selected=sound.value;
  };
  file.oncancel=()=>{sound.value=selected};
  file.onchange=()=>{
    const input=file.files[0];
    file.value='';
    if(input)load(input);
  };
  async function load(input){
    const token=++revision;
    const choice=sound.value;
    sound.value=selected;
    pause();
    try{
      const buffer=await audio().decodeAudioData(await input.arrayBuffer());
      if(token!==revision)return;
      pause();
      sample=buffer;
      selected=sound.value=choice==='track'||choice==='sample'?choice:buffer.duration>2?'track':'sample';
      clear.textContent=input.name+' ×';
      clear.title='Remove '+input.name;
      clear.hidden=false;
      $('error').hidden=true;
    }catch{
      if(token===revision)error('Could not decode this audio file. Try a WAV or MP3 file.');
    }
  }
  return load;
}

// Build one seekable buffer. The same highlighted rank controls the picture,
// oscillator frequency and sample playback rate, including the final sweep.
function ticks(ctx,frames,clip){
  const rate=ctx.sampleRate,step=rate*frameMs/1000;
  const out=ctx.createBuffer(1,Math.ceil(step*frames.length),rate);
  const data=out.getChannelData(0),input=clip?.getChannelData(0);
  let start=0;
  if(input)while(start<input.length&&Math.abs(input[start])<.002)start++;
  for(let i=0;i<frames.length;i++){
    const frame=frames[i];
    if(frame.first==null||frame===frames[i-1])continue;
    const pitch=frame.order[frame.first]/(frame.order.length-1);
    const speed=2**(pitch*2-1);
    const omega=2*Math.PI*(170+1080*pitch)/rate;
    const offset=Math.round(step*i);
    const length=Math.min(data.length-offset,input?Math.floor(Math.min(rate*.09,(input.length-start)/speed)):Math.floor(rate*.036));
    for(let j=0;j<length;j++){
      const envelope=Math.min(1,j/(rate*.002),(length-j-1)/(rate*.009));
      const value=input?input[start+Math.floor(j*speed)]*.44:Math.sin(j*omega)*.34;
      data[offset+j]+=value*envelope;
    }
  }
  return out;
}

const codecs={mp4:'video/mp4;codecs=avc1,mp4a.40.2',webm:'video/webm'};
export const videoFormats=Object.keys(codecs).filter(key=>typeof MediaRecorder!=='undefined'&&
  MediaRecorder.isTypeSupported(codecs[key])&&HTMLCanvasElement.prototype.captureStream);

// Use one clock for audio and paint. On a slow device skip late previews,
// never delay subsequent notes. Offline GIF/WebP export visits every frame.
export async function playSort(clip,index,display,signal,record){
  const start=index*frameMs;
  const duration=clip.count*frameMs;
  const audible=sound.value!=='off';
  const buffer=!audible?null:sound.value==='track'?sample:ticks(audio(),clip.frames,sound.value==='sample'?sample:null);
  if(record==='mp4'&&window.VideoEncoder&&(!audible||window.AudioEncoder)){
    const {encodeMP4}=await import('./mp4.js');
    const movie=await encodeMP4(clip,buffer,+volume.value/100,display,signal);
    if(movie)return movie;
  }
  signal.throwIfAborted();
  let node,gain,destination,stream,recorder,canvas,ctx,timer,abort;
  try{
    if(audible){
      const ac=audio();
      await ac.resume();
      signal.throwIfAborted();
      node=ac.createBufferSource();
      node.loop=sound.value==='track';
      node.buffer=buffer;
      gain=activeGain=ac.createGain();
      gain.gain.value=+volume.value/100;
      destination=record?ac.createMediaStreamDestination():ac.destination;
      node.connect(gain).connect(destination);
    }
    const parts=[];
    if(record){
      canvas=document.createElement('canvas');
      // H.264 requires even dimensions. Pad odd images without cropping.
      canvas.width=clip.width+(clip.width%2);
      canvas.height=clip.height+(clip.height%2);
      ctx=canvas.getContext('2d');
      clip.paint(ctx,0);
      stream=canvas.captureStream();
      if(destination)stream.addTrack(destination.stream.getAudioTracks()[0]);
      const mimeType=audible?codecs[record]:codecs[record].split(',')[0];
      recorder=new MediaRecorder(stream,{mimeType,videoBitsPerSecond:6000000});
      recorder.ondataavailable=e=>{if(e.data.size)parts.push(e.data)};
    }
    await new Promise((resolve,reject)=>{
      abort=()=>reject(signal.reason);
      signal.addEventListener('abort',abort,{once:true});
      if(recorder){
        recorder.onerror=e=>reject(e.error);
        recorder.onstop=resolve;
        recorder.start();
      }
      const now=()=>node?context.currentTime*1000:performance.now();
      const epoch=now()-start;
      node?.start(0,(start/1000)%node.buffer.duration,(duration-start)/1000);
      let previous=-1;
      function advance(){
        try{
          const elapsed=now()-epoch;
          if(elapsed>=duration){
            if(recorder)recorder.stop();
            else resolve();
            return;
          }
          const frame=Math.floor(elapsed/frameMs);
          if(frame!==previous){
            if(ctx)clip.paint(ctx,frame);
            display(frame);
            previous=frame;
          }
          timer=setTimeout(advance,Math.max(1,(frame+1)*frameMs-(now()-epoch)));
        }catch(e){reject(e)}
      }
      advance();
    });
    if(record){
      if(!parts.length)throw Error('Video recording failed.');
      return new Blob(parts,{type:'video/'+record});
    }
  }finally{
    clearTimeout(timer);
    if(abort)signal.removeEventListener('abort',abort);
    if(node){
      node.disconnect();
      if(node.buffer)try{node.stop()}catch{}
    }
    gain?.disconnect();
    if(activeGain===gain)activeGain=null;
    if(recorder?.state==='recording')recorder.stop();
    for(const track of stream?.getTracks()??[])track.stop();
    if(record)for(const track of destination?.stream.getTracks()??[])track.stop();
  }
}
