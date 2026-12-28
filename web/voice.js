// Find the first voiced section using 10 ms energy windows and a pause.
// If there is no clear break, offer the first 0.8 s as an editable guess.
export function firstPhrase(data,rate){
  const step=Math.max(1,Math.round(rate*.01));
  const levels=[];
  let peak=0;
  for(let i=0;i<data.length;i+=step){
    let energy=0;
    for(let j=i;j<Math.min(data.length,i+step);j++)energy+=data[j]*data[j];
    levels.push(energy);
    peak=Math.max(peak,energy);
  }
  const threshold=peak*.0025;
  const first=Math.max(0,levels.findIndex(v=>v>threshold));
  const from=Math.max(0,first-2)*step;
  let quiet=0;
  for(let i=first;i<levels.length;i++){
    quiet=levels[i]<=threshold?quiet+1:0;
    if(quiet>=9&&i-first>=15)return [from,(i-quiet+3)*step];
  }
  return [from,Math.min(data.length,from+Math.round(rate*.8))];
}

// Copy without changing playback rate. For longer slots, overlap successive
// grains from inside the same slice instead of pitching it down.
export function extendSound(input,output,rate,from=0,to=input.length,left=0,right=output.length){
  const length=to-from,span=right-left;
  if(length<=0||span<=0)return;
  if(span<=length){
    output.set(input.subarray(from,from+span),left);
    return;
  }
  const grain=Math.min(length,Math.max(1,Math.round(rate*.04)));
  output.set(input.subarray(from,from+grain),left);
  const hop=Math.max(1,Math.floor(grain*.6));
  for(let end=grain;end<span;){
    const size=Math.min(hop,span-end),overlap=grain-hop;
    const start=left+end-overlap;
    const source=from+Math.round((end-overlap)*(length-grain)/(span-grain));
    for(let j=0;j<overlap;j++){
      const k=start+j;
      output[k]+=(input[source+j]-output[k])*(j/overlap);
    }
    output.set(input.subarray(source+overlap,source+overlap+size),left+end);
    end+=size;
  }
}

export function sortVoice(input,output,rate,clip){
  const {frames,voice,partFrames=frames.length}=clip;
  const {from,to}=voice;
  const parts=frames.length/partFrames;
  for(let part=0;part<parts;part++){
    const begin=part*partFrames,end=begin+partFrames;
    const left=Math.round(output.length*part/parts),right=Math.round(output.length*(part+1)/parts);
    const replay=right-input.length;
    // The final pass is a single contiguous copy, including both silences.
    output.set(input,replay);
    let last=end;
    while(last>begin&&frames[last-1].replay)last--;
    const boundary=i=>left+Math.round((replay-left)*(i-begin)/(last-begin));
    for(let i=begin;i<last;){
      const frame=frames[i],n=frame.order.length;
      const start=boundary(i);
      do{i++}while(i<last&&frames[i]===frame);
      if(frame.first==null)continue;
      const ids=frame.notes??[frame.order[frame.first]];
      const step=(boundary(i)-start)/ids.length;
      for(let j=0;j<ids.length;j++){
        const id=ids[j];
        const a=from+Math.floor((to-from)*id/n);
        const b=from+Math.floor((to-from)*(id+1)/n);
        const l=start+Math.round(step*j),r=start+Math.round(step*(j+1));
        extendSound(input,output,rate,a,b,l,r);
        // Soften discontinuities between unrelated snippets.
        const fade=Math.min(Math.round(rate*.0015),Math.floor((r-l)*.1));
        for(let k=0;k<fade;k++){
          output[l+k]*=k/fade;
          output[r-1-k]*=k/fade;
        }
      }
    }
  }
}

export function phraseEditor(change,listen){
  const $=id=>document.getElementById(id);
  const canvas=$('wave'),ctx=canvas.getContext('2d');
  const start=$('phrase-start'),end=$('phrase-end');
  let buffer,peaks,from,to,anchor;
  function draw(){
    if(!buffer||!canvas.clientWidth)return;
    const w=canvas.width=canvas.clientWidth*2,h=canvas.height;
    const x=Math.round(w*from/buffer.length),y=Math.round(w*to/buffer.length);
    ctx.fillStyle='#eee';
    ctx.fillRect(0,0,w,h);
    ctx.fillStyle='#d5e3ff';
    ctx.fillRect(x,0,y-x,h);
    for(let i=0;i<w;i++){
      const v=Math.max(1,peaks[Math.floor(i*peaks.length/w)]*(h/2-2));
      ctx.fillStyle=i>=x&&i<y?'navy':'#777';
      ctx.fillRect(i,h*.5-v,1,v*2);
    }
    ctx.fillStyle='navy';
    ctx.fillRect(x,0,3,h);
    ctx.fillRect(y-3,0,3,h);
  }
  function setRange(a,b){
    const rate=buffer.sampleRate;
    const min=Math.min(buffer.length,Math.ceil(rate*.01));
    from=Math.max(0,Math.min(buffer.length-min,Math.round(a)));
    to=Math.min(buffer.length,Math.max(from+min,Math.round(b)));
    start.value=(from/rate).toFixed(3);
    end.value=(to/rate).toFixed(3);
    draw();
  }
  function reset(){setRange(...firstPhrase(buffer.getChannelData(0),buffer.sampleRate))}
  $('phrase-first').onclick=()=>{reset();change()};
  $('phrase-listen').onclick=()=>listen(from/buffer.sampleRate,(to-from)/buffer.sampleRate);
  start.onchange=end.onchange=()=>{
    setRange(+start.value*buffer.sampleRate,+end.value*buffer.sampleRate);
    change();
  };
  const position=e=>Math.round((e.clientX-canvas.getBoundingClientRect().left)/canvas.clientWidth*buffer.length);
  canvas.onpointerdown=e=>{
    if(e.button||!e.isPrimary)return;
    canvas.setPointerCapture(e.pointerId);
    anchor=position(e);
  };
  canvas.onpointermove=e=>{
    if(!canvas.hasPointerCapture(e.pointerId))return;
    const p=position(e);
    setRange(Math.min(anchor,p),Math.max(anchor,p));
  };
  canvas.onlostpointercapture=()=>change();
  new ResizeObserver(draw).observe(canvas);
  return {
    load(track){
      buffer=track;
      if(!buffer){peaks=null;return}
      const data=track.getChannelData(0);
      peaks=new Float32Array(Math.min(data.length,4096));
      let max=.0001;
      for(let i=0;i<data.length;i++){
        const k=Math.floor(i*peaks.length/data.length);
        peaks[k]=Math.max(peaks[k],Math.abs(data[i]));
        max=Math.max(max,peaks[k]);
      }
      for(let i=0;i<peaks.length;i++)peaks[i]/=max;
      start.max=end.max=track.duration.toFixed(3);
      reset();
    },
    value(){
      return {from,to,spanMs:(to-from)*1000/buffer.sampleRate,durationMs:Math.ceil(buffer.duration*1000)};
    }
  };
}
