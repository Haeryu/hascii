import {outputSize} from './vector.js';
import {frameMs} from './frames.js';

// Menu and full video follow Timo Bingmann's "15 Sorting Algorithms in 6 Minutes".
export const algorithms=[
  ['selection','Selection sort'],
  ['insertion','Insertion sort'],
  ['quick','Quick sort'],
  ['merge','Merge sort'],
  ['heap','Heap sort'],
  ['radix-lsd','Radix sort (LSD)'],
  ['radix-msd','Radix sort (MSD)'],
  ['intro','Introsort'],
  ['adaptive','Adaptive merge sort'],
  ['shell','Shell sort'],
  ['bubble','Bubble sort'],
  ['cocktail','Cocktail shaker sort'],
  ['gnome','Gnome sort'],
  ['bitonic','Bitonic sort'],
  ['bogo','Bogo sort']
];

// Indices are the original positions of the strips. All sorts keep a
// permutation at every comparison, so even a paused frame has every pixel.
function sort(a,algorithm,visit){
  let steps=0,writes=0;
  function mark(i,j){
    steps++;
    visit?.(i,j,steps,writes);
  }
  function compare(i,j){
    mark(i,j);
    return a[i]-a[j];
  }
  function swap(i,j){
    if(i===j)return;
    const v=a[i];
    a[i]=a[j];
    a[j]=v;
    writes+=2;
  }
  function insertion(lo,end,gap=1){
    for(let i=lo+gap;i<end;i++)
      for(let j=i;j>=lo+gap&&compare(j-gap,j)>0;j-=gap)swap(j-gap,j);
  }
  function quick(lo,hi,depth=Infinity){
    if(lo>=hi)return;
    if(depth!==Infinity){
      if(hi-lo<16)return insertion(lo,hi+1);
      if(!depth)return heap(lo,hi+1);
      swap((lo+hi)>>1,hi);
    }
    let pivot=lo;
    for(let i=lo;i<hi;i++)if(compare(i,hi)<0)swap(i,pivot++);
    swap(pivot,hi);
    quick(lo,pivot-1,depth-1);
    quick(pivot+1,hi,depth-1);
  }
  function mergeRuns(lo,mid,end){
    // Rotate the next right-hand strip into place without overwriting a strip.
    for(let i=lo,j=mid;i<j&&j<end;i++){
      if(compare(i,j)<0)continue;
      const v=a[j];
      a.copyWithin(i+1,i,j);
      a[i]=v;
      writes+=j-i+1;
      j++;
    }
  }
  function merge(lo,end){
    if(end-lo<2)return;
    const mid=(lo+end)>>1;
    merge(lo,mid);
    merge(mid,end);
    mergeRuns(lo,mid,end);
  }
  function adaptive(){
    // Pair up existing monotone runs instead of always splitting in half.
    let runs=[0];
    for(let lo=0;lo<n;){
      let end=lo+1;
      if(end<n){
        const descending=compare(lo,end)>0;
        end++;
        while(end<n&&(compare(end-1,end)>0)===descending)end++;
        if(descending)for(let i=lo,j=end-1;i<j;i++,j--)swap(i,j);
      }
      runs.push(end);
      lo=end;
    }
    while(runs.length>2){
      const next=[0];
      for(let i=0;i<runs.length-1;i+=2){
        if(i+2<runs.length)mergeRuns(runs[i],runs[i+1],runs[i+2]);
        next.push(runs[i+2]??n);
      }
      runs=next;
    }
  }
  function sift(lo,i,end){
    while(2*i-lo+1<end){
      let child=2*i-lo+1;
      if(child+1<end&&compare(child,child+1)<0)child++;
      if(compare(child,i)<=0)break;
      swap(i,child);
      i=child;
    }
  }
  function heap(lo,end){
    for(let i=lo+((end-lo)>>1)-1;i>=lo;i--)sift(lo,i,end);
    for(let i=end-1;i>lo;i--){swap(lo,i);sift(lo,lo,i)}
  }
  function radix(msd){
    // Stable four-way distribution. Track the current slot of each strip
    // so a placement exchanges strips instead of showing temporary duplicates.
    const position=new Uint16Array(n);
    function distribute(lo,end,shift){
      const buckets=[[],[],[],[]];
      for(let i=lo;i<end;i++){
        position[a[i]]=i;
        buckets[(a[i]>>>shift)&3].push(a[i]);
      }
      let dest=lo;
      for(const bucket of buckets){
        const start=dest;
        for(const strip of bucket){
          const source=position[strip];
          mark(source,dest===source?undefined:dest);
          position[a[dest]]=source;
          swap(source,dest++);
        }
        if(msd&&shift>0&&bucket.length>1)distribute(start,dest,shift-2);
      }
    }
    const high=(31-Math.clz32(n-1))&~1;
    if(msd)distribute(0,n,high);
    else for(let shift=0;shift<=high;shift+=2)distribute(0,n,shift);
  }
  function bitonicMerge(lo,count,up){
    if(count<2)return;
    // Largest power of two below count, including non-power-of-two grids.
    const gap=1<<(31-Math.clz32(count-1));
    for(let i=lo;i<lo+count-gap;i++)if((compare(i,i+gap)>0)===up)swap(i,i+gap);
    bitonicMerge(lo,gap,up);
    bitonicMerge(lo+gap,count-gap,up);
  }
  function bitonic(lo,count,up){
    if(count<2)return;
    const half=count>>1;
    bitonic(lo,half,!up);
    bitonic(lo+half,count-half,up);
    bitonicMerge(lo,count,up);
  }
  const n=a.length;
  switch(algorithm){
    case 'insertion':insertion(0,n);break;
    case 'quick':quick(0,n-1);break;
    case 'merge':merge(0,n);break;
    case 'heap':heap(0,n);break;
    case 'radix-lsd':radix(false);break;
    case 'radix-msd':radix(true);break;
    case 'intro':quick(0,n-1,2*Math.floor(Math.log2(n)));break;
    case 'adaptive':adaptive();break;
    case 'shell':
      for(let gap=n>>1;gap;gap>>=1)insertion(0,n,gap);
      break;
    case 'bubble':case 'cocktail':
      for(let lo=0,end=n-1;lo<end;end--){
        let changed=false;
        for(let i=lo;i<end;i++)if(compare(i+1,i)<0){swap(i,i+1);changed=true}
        if(!changed)break;
        if(algorithm==='cocktail'){
          changed=false;
          for(let i=end-1;i>lo;i--)if(compare(i-1,i)>0){swap(i-1,i);changed=true}
          if(!changed)break;
          lo++;
        }
      }
      break;
    case 'gnome':
      for(let i=1;i<n;){
        if(!i||compare(i-1,i)<0)i++;
        else{swap(i-1,i);i--}
      }
      break;
    case 'bitonic':bitonic(0,n,true);break;
    case 'selection':
      for(let i=0;i<n-1;i++){
        let min=i;
        for(let j=i+1;j<n;j++)if(compare(j,min)<0)min=j;
        swap(min,i);
      }
      break;
    default:throw Error('Unknown sorting algorithm.');
  }
  return {steps,writes};
}

export function sortFrames(algorithm,n,seconds,seed,phraseMs=0){
  const order=Uint16Array.from({length:n},(_,i)=>i);
  function shuffle(){
    let writes=0;
    for(let i=n-1;i>0;i--){
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      const j=Math.floor(seed/2**32*(i+1));
      if(i===j)continue;
      const v=order[i];
      order[i]=order[j];
      order[j]=v;
      writes+=2;
    }
    return writes;
  }
  shuffle();
  if(order.every((v,i)=>v===i))order.reverse();
  const count=Math.max(3,Math.round(seconds*1000/frameMs));
  const metric=algorithm.startsWith('radix-')?'placements':'comparisons';
  const frames=[{order:order.slice(),[metric]:0,writes:0}];

  // The reference ends with a timed Bogo sort attempt. Never wait for a
  // lucky permutation to finish an export or claim an unsorted frame won.
  if(algorithm==='bogo'){
    let comparisons=0,writes=0;
    while(frames.length<count){
      writes+=shuffle();
      let i=1;
      while(i<n&&order[i-1]<order[i])i++;
      comparisons+=Math.min(i,n-1);
      if(i===n){
        const last={order,comparisons,writes,complete:true};
        while(frames.length<count)frames.push(last);
        break;
      }
      frames.push({order:order.slice(),comparisons,writes,first:i-1,second:i});
    }
    return frames;
  }

  // Count once, then sample the same walk. Storage depends on playback
  // duration, not on the quadratic number of comparisons in a bubble sort.
  const {steps,writes}=sort(order.slice(),algorithm);
  const total={[metric]:steps,writes};
  const sweep=phraseMs?0:Math.min(24,Math.floor(count*.15));
  const end=phraseMs?count-1:count-sweep-Math.max(1,Math.min(22,Math.floor(count*.12)));
  // Several comparisons can happen in a single video frame. Keep the
  // intermediate strip IDs for audio instead of sampling only at 25 Hz.
  const notes=phraseMs?Math.min(steps,Math.max(1,Math.round(seconds*1000*n/phraseMs))):0;
  let nextNote=0;
  sort(order,algorithm,(first,second,step,writes)=>{
    let frame;
    if(phraseMs){
      while(nextNote<notes&&Math.floor(nextNote*steps/notes)<step){
        const until=1+Math.ceil((nextNote+1)*(end-1)/notes);
        if(frames.length<until){
          frame={order:order.slice(),first,second,[metric]:step,writes,notes:[]};
          while(frames.length<until)frames.push(frame);
        }
        frames.at(-1).notes.push(order[first]);
        nextNote++;
      }
      return;
    }
    while(frames.length<end&&Math.floor((frames.length-1)*steps/(end-1))<step){
      frame??={order:order.slice(),first,second,[metric]:step,writes};
      frames.push(frame);
    }
  });
  for(let i=1;i<=sweep;i++){
    frames.push({order,...total,first:Math.ceil(n*i/sweep)-1,checking:true});
  }
  const last={order,...total,complete:true};
  while(frames.length<count)frames.push(last);
  return frames;
}

export function sortTiming(length,seconds,slices,audioMs,{fixed=false,extend=false,replayMs=0}={}){
  // Match the original pace of 96 strips in 8 seconds. Auto fits one
  // recording to either export; manual settings apply to each chapter.
  const base=audioMs??seconds*1000;
  const parts=algorithms.length;
  const split=ms=>Math.min(length,512,audioMs&&!fixed?Math.max(4,Math.round(ms*.012)):slices);
  const single=split(base),allSlices=split(audioMs&&!replayMs?base/parts:base);
  const fit=(ms,n)=>audioMs&&extend?Math.max(ms,Math.round(n/.012)):ms;
  const durationMs=fit(base,single)+replayMs;
  const allDurationMs=audioMs&&!replayMs?fit(base,allSlices*parts):durationMs*parts;
  return {durationMs,allDurationMs,slices:single,allSlices};
}

export function sortingClip(image,width,{algorithm,rows,slices,seconds,audioMs,seed,bars,highlight,fixed,extend,voice}){
  const {height}=outputSize(image,width);
  const length=rows?height:width,across=rows?width:height;
  if(length<2)throw Error('Choose the other axis or increase the image width.');
  const replayMs=voice?.durationMs??0;
  const timing=sortTiming(length,seconds,slices,audioMs,{fixed,extend,replayMs});
  const {durationMs,allDurationMs,allSlices}=timing;
  function chapter(id,n,ms){
    const result=sortFrames(id,n,(ms-replayMs)/1000,seed,voice?.spanMs);
    if(voice){
      const last=result.at(-1);
      const count=Math.max(1,Math.round(replayMs/frameMs));
      const sweep=last.complete?Math.min(24,Math.ceil(count*.7)):0;
      for(let i=1;i<=count;i++){
        const frame={...last,replay:true};
        if(i<=sweep){
          frame.first=Math.ceil(n*i/sweep)-1;
          frame.complete=false;
          frame.checking=true;
        }
        result.push(frame);
      }
    }
    return result;
  }
  const frames=chapter(algorithm,timing.slices,durationMs);
  const step=durationMs/frames.length;
  const scaled=new OffscreenCanvas(width,height);
  const src=scaled.getContext('2d');
  src.imageSmoothingQuality='high';
  src.drawImage(image,0,0,width,height);
  const ctx=new OffscreenCanvas(width,height).getContext('2d');
  let edges,offsets;
  function paint(target,{order,first,second,checking,complete}){
    const n=order.length;
    if(edges?.length!==n+1){
      edges=Uint32Array.from({length:n+1},(_,i)=>Math.floor(i*length/n));
      offsets=new Uint32Array(n+1);
    }
    target.clearRect(0,0,width,height);
    if(checking||complete){
      target.drawImage(scaled,0,0);
      if(complete)return;
    }else{
      let offset=0;
      for(let i=0;i<n;i++){
        const k=order[i],start=edges[k],size=edges[k+1]-start;
        if(rows)target.drawImage(scaled,0,start,width,size,0,offset,width,size);
        else target.drawImage(scaled,start,0,size,height,offset,0,size,height);
        offsets[i]=offset;
        offset+=size;
      }
      offsets[n]=length;
    }
    const pos=checking?edges:offsets;
    if(rows){target.save();target.transform(0,1,-1,0,width,0)}
    if(highlight&&first!=null){
      target.fillStyle=checking?'rgba(0,220,94,.52)':'rgba(255,30,48,.7)';
      target.fillRect(pos[first],0,pos[first+1]-pos[first],across);
      if(second!=null){
        target.fillStyle='rgba(255,189,0,.75)';
        target.fillRect(pos[second],0,pos[second+1]-pos[second],across);
      }
    }
    if(bars){
      const h=Math.ceil(across*.18);
      target.fillStyle='rgba(0,0,0,.7)';
      target.fillRect(0,across-h,length,h);
      for(let i=0;i<n;i++){
        target.fillStyle=checking&&i<=first?'#35ed83':i===first?'#ff384d':i===second?'#ffcc34':'white';
        const size=pos[i+1]-pos[i];
        target.fillRect(pos[i],across,size-(size>=4?1:0),-Math.ceil((h-1)*(order[i]+1)/n));
      }
    }
    if(rows)target.restore();
  }
  return {
    width,height,frames,count:frames.length,...timing,loops:0,voice,extend,
    overlays(showBars,showHighlight){bars=showBars;highlight=showHighlight},
    duration:i=>Math.max(1,Math.round((i+1)*step)-Math.round(i*step)),
    paint(target,index){paint(target,frames[index])},
    bitmap(index){paint(ctx,frames[index]);return ctx.canvas.transferToImageBitmap()},
    all(list=algorithms){
      // Share the scaled image and seed, so each sort gets the same input.
      const partMs=allDurationMs/list.length;
      const sequence=list.flatMap(([id])=>partMs===durationMs&&id===algorithm?frames:chapter(id,allSlices,partMs));
      const partFrames=sequence.length/list.length;
      function label(index){
        const part=Math.floor(index/partFrames);
        return (part+1)+'/'+list.length+'  '+list[part][1];
      }
      return {
        width,height,frames:sequence,count:sequence.length,label,durationMs:allDurationMs,voice,extend,partFrames,
        paint(target,index){
          paint(target,sequence[index]);
          const title=label(index);
          const size=Math.max(1,Math.round(Math.min(width,height)/26));
          target.font='bold '+size+'px Arial, sans-serif';
          target.fillStyle='rgba(0,0,0,.8)';
          target.fillRect(0,0,Math.ceil(target.measureText(title).width+size),Math.ceil(size*1.75));
          target.fillStyle='white';
          target.fillText(title,size*.5,size*1.2);
        }
      };
    }
  };
}
