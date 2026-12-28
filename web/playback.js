import {frameMs} from './frames.js';
import {phraseEditor,sortVoice,extendSound} from './voice.js';

const $=id=>document.getElementById(id);
const sound=$('sort-audio'),volume=$('sort-volume'),file=$('sound-file');
const mediaTypes=new Set(file.accept.split(','));
export function isSoundFile({name,type}){
  // Dropped files may have an empty or generic MIME type on Windows.
  return mediaTypes.has(type.split('/')[0]+'/*')||mediaTypes.has(name.slice(name.lastIndexOf('.')).toLowerCase());
}

let context,track,revision=0,activeGain,editor,audition;
const audio=()=>context??=new AudioContext();

export function originalDuration(){
  return (sound.value==='track'||sound.value==='slices')&&track?Math.ceil(track.duration*1000):null;
}
export function selectedPhrase(){
  return sound.value==='slices'&&track?editor.value():null;
}
export function stopListening(){
  if(!audition)return;
  audition.node.stop();
  audition.gain.disconnect();
  audition=null;
  $('phrase-listen').textContent='Listen';
}

export function soundControls(pause,error,onChange){
  const clear=$('clear-sound');
  let selected=sound.value;
  const levels={beeps:+volume.value,track:100,slices:100};
  editor=phraseEditor(()=>{stopListening();pause();onChange()},async(offset,duration)=>{
    if(audition)return stopListening();
    pause();
    const ac=audio();
    await ac.resume();
    if($('sort-sound').hidden||!track)return;
    const node=ac.createBufferSource(),gain=ac.createGain();
    node.buffer=track;
    gain.gain.value=+volume.value/100;
    node.connect(gain).connect(ac.destination);
    audition={node,gain};
    node.onended=()=>{if(audition?.node===node)stopListening()};
    node.start(0,offset,duration);
    $('phrase-listen').textContent='Stop';
  });
  function select(value){
    stopListening();
    if(selected!=='off')levels[selected]=+volume.value;
    selected=sound.value=value;
    $('sort-phrase').hidden=value!=='slices';
    volume.disabled=value==='off';
    if(!volume.disabled)volume.value=levels[value];
    onChange();
  }
  $('open-sound').onclick=()=>file.click();
  clear.onclick=()=>{
    pause();
    revision++;
    track=null;
    editor.load(null);
    clear.hidden=true;
    clear.textContent=clear.title='';
    if(selected==='track'||selected==='slices')select('beeps');
  };
  volume.oninput=()=>{
    if(activeGain)activeGain.gain.setTargetAtTime(+volume.value/100,context.currentTime,.01);
    if(audition)audition.gain.gain.value=+volume.value/100;
  };
  let requested;
  sound.onchange=()=>{
    pause();
    if(!track&&(sound.value==='track'||sound.value==='slices')){
      requested=sound.value;
      sound.value=selected;
      file.click();
      return;
    }
    select(sound.value);
  };
  file.oncancel=()=>{requested=null};
  file.onchange=()=>{
    const input=file.files[0];
    file.value='';
    if(input)load(input);
  };
  async function load(input){
    const token=++revision;
    const next=requested??(selected==='track'?'track':'slices');
    requested=null;
    pause();
    stopListening();
    try{
      const buffer=await audio().decodeAudioData(await input.arrayBuffer());
      if(token!==revision||$('sort-sound').hidden)return;
      pause();
      track=buffer;
      editor.load(track);
      select(next);
      clear.textContent=input.name+' ×';
      clear.title='Remove '+input.name;
      clear.hidden=false;
      $('error').hidden=true;
    }catch{
      if(token===revision&&!$('sort-sound').hidden)error('No audio track could be decoded. Check that the file has sound and that your browser supports its codec.');
    }
  }
  return load;
}

// Built-in beeps follow the highlighted strip without an uploaded track.
function ticks(ctx,frames){
  const rate=ctx.sampleRate,step=rate*frameMs/1000;
  const out=ctx.createBuffer(1,Math.ceil(step*frames.length),rate);
  const data=out.getChannelData(0);
  for(let i=0;i<frames.length;i++){
    const frame=frames[i];
    if(frame.first==null||frame===frames[i-1])continue;
    const pitch=frame.order[frame.first]/(frame.order.length-1);
    const omega=2*Math.PI*(170+1080*pitch)/rate;
    const offset=Math.round(step*i);
    const length=Math.min(data.length-offset,Math.floor(rate*.036));
    for(let j=0;j<length;j++){
      const envelope=Math.min(1,j/(rate*.002),(length-j-1)/(rate*.009));
      data[offset+j]=Math.sin(j*omega)*.34*envelope;
    }
  }
  return out;
}

function soundtrack(clip){
  if(sound.value==='beeps')return ticks(audio(),clip.frames);
  if(!clip.voice&&(!clip.extend||clip.durationMs<=originalDuration()))return track;
  const rate=track.sampleRate;
  const out=audio().createBuffer(Math.min(2,track.numberOfChannels),Math.round(clip.durationMs*rate/1000),rate);
  for(let c=0;c<out.numberOfChannels;c++){
    const input=track.getChannelData(c),output=out.getChannelData(c);
    if(clip.voice)sortVoice(input,output,rate,clip);
    else extendSound(input,output,rate);
  }
  return out;
}

const codecs={mp4:'video/mp4;codecs=avc1,mp4a.40.2',webm:'video/webm'};
export const videoFormats=Object.keys(codecs).filter(key=>typeof MediaRecorder!=='undefined'&&
  MediaRecorder.isTypeSupported(codecs[key])&&HTMLCanvasElement.prototype.captureStream);

// Use one clock for audio and paint. On a slow device skip late previews,
// never delay subsequent notes. Offline GIF/WebP export visits every frame.
export async function playClip(clip,index,display,signal,record,soundEnabled){
  stopListening();
  const duration=clip.durationMs;
  const step=duration/clip.count,start=index*step;
  const audible=soundEnabled&&sound.value!=='off';
  const buffer=audible?soundtrack(clip):null;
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
      if(node&&start/1000<buffer.duration)node.start(0,start/1000,(duration-start)/1000);
      let previous=-1;
      function advance(){
        try{
          const elapsed=now()-epoch;
          if(elapsed>=duration){
            if(recorder)recorder.stop();
            else resolve();
            return;
          }
          const frame=Math.min(clip.count-1,Math.floor(elapsed/step));
          if(frame!==previous){
            if(ctx)clip.paint(ctx,frame);
            display(frame);
            previous=frame;
          }
          timer=setTimeout(advance,Math.max(1,(frame+1)*step-(now()-epoch)));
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
