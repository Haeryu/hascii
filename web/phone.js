const styles=['ios-classic','android-classic','notch','android','island','galaxy'];

// The first copies use older phones. Remix changes the device, time and
// battery without consuming the random sequence used for image degradation.
export function phoneStatus(style,copy,seed){
  const value=(Math.imul(seed,16807)+copy*7919)>>>0;
  const minute=((Math.imul(seed,16807)>>>0)%720+480+copy*(13+4*copy))%1440;
  const time=(minute/60|0)+':'+String(minute%60).padStart(2,'0');
  return {
    style:style==='mixed'?styles[2*Math.min(copy,2)+(value&1)]:style,
    time,battery:11+(value%88),bars:3+(value>>3&1),carrier:['SKT','KT','LG U+'][value%3]
  };
}

// Draw in logical phone pixels. Fit the previous capture below the new
// status bar without stretching the photo or changing the output size.
export function capturePhone(ctx,scratch,style,copy,seed){
  const info=phoneStatus(style,copy,seed);
  const {width:w,height:h}=ctx.canvas;
  if(h<2)return;
  const legacy=info.style.endsWith('classic'),notch=info.style==='notch',island=info.style==='island';
  const dark=info.style==='android'||info.style==='android-classic';
  const scale=Math.min(w/390,h/420);
  const logicalHeight=legacy?25:notch||island?42:30;
  const height=Math.min(h-1,Math.max(1,Math.round(scale*logicalHeight)));
  const width=Math.max(1,Math.round(w*(h-height)/h));
  scratch.drawImage(ctx.canvas,0,0);
  ctx.fillStyle='#090909';
  ctx.fillRect(0,0,w,h);
  ctx.drawImage(scratch.canvas,0,0,w,h,Math.floor((w-width)/2),height,width,h-height);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0,0,w,height);
  ctx.clip();
  ctx.translate(0,height/2);
  ctx.scale(scale,scale);
  const right=w/scale,middle=right/2,half=height/(2*scale);
  const ink=dark?'#f5f5f5':'#161616';
  const blue='#64d3ff';
  function rect(x,y,width,height,colour,radius=0){
    ctx.fillStyle=colour;
    ctx.beginPath();
    ctx.roundRect(x,y,width,height,radius);
    ctx.fill();
  }
  function text(value,x,size,colour=ink,align='left',bold=true){
    ctx.font=(bold?'bold ':'')+size+'px Arial, sans-serif';
    ctx.textAlign=align;
    ctx.textBaseline='middle';
    ctx.fillStyle=colour;
    ctx.fillText(value,x,.7);
  }
  function reception(x,colour){
    for(let i=0;i<4;i++){
      const size=4+3*i;
      rect(x+4.6*i,6-size,3.3,size,i<info.bars?colour:'#888',.7);
    }
  }
  function wifi(x,colour){
    ctx.lineWidth=2.1;
    ctx.strokeStyle=colour;
    for(const r of [3,7,11]){
      ctx.beginPath();
      ctx.arc(x,6,r,-2.43,-.71);
      ctx.stroke();
    }
  }
  function battery(x,fill){
    rect(x,-6,24,12,ink,3);
    rect(x+24.7,-2.4,1.7,4.8,ink,.8);
    rect(x+1.3,-4.7,21.4,9.4,dark?'#101010':'#fff',1.8);
    rect(x+2.2,-3.8,19.6*info.battery/100,7.6,info.battery<20?'#e34137':fill,1);
  }
  function messages(x){
    rect(x,-5.8,14,10.6,ink,1.6);
    ctx.strokeStyle=dark?'#16181d':'#eee';
    ctx.lineWidth=1.2;
    ctx.beginPath();
    ctx.moveTo(x,-5);ctx.lineTo(x+7,.5);ctx.lineTo(x+14,-5);
    ctx.stroke();
    text('♫',x+19,14);
  }
  if(info.style==='ios-classic'){
    const silver=ctx.createLinearGradient(0,-half,0,half);
    silver.addColorStop(0,'#fcfcfd');
    silver.addColorStop(.54,'#dddfe4');
    silver.addColorStop(1,'#a7abb0');
    rect(0,-half,right,2*half,silver);
    reception(6,ink);text(info.carrier,29,14);wifi(89,ink);
    text(info.time,middle,15,ink,'center');
    text(info.battery+'%',right-38,14,ink,'right');battery(right-32,'#47aa42');
  }else if(info.style==='android-classic'){
    rect(0,-half,right,2*half,'#111');
    messages(8);text('3G',right-122,11,blue);
    reception(right-102,blue);wifi(right-70,blue);
    rect(right-54,-7,9,14,'#47788a');rect(right-52,-8.5,5,2,blue);
    rect(right-54,7-info.battery*.14,9,info.battery*.14,blue);
    text(info.time,right-6,16,blue,'right',false);
  }else if(notch||island){
    rect(0,-half,right,2*half,'#f7f7f7');
    if(notch){
      rect(middle-84,-half-22,168,half+31,'#050505',18);
      rect(middle-18,-10,36,4,'#28282a',2);
      rect(middle+29,-11,6,6,'#171e2a',3);
    }else{
      rect(middle-55,-13,110,26,'#030303',13);
      rect(middle+34,-4,8,8,'#131821',4);
    }
    text(info.time,54,16,ink,'center');
    reception(right-95,ink);wifi(right-62,ink);battery(right-45,ink);
  }else{
    rect(0,-half,right,2*half,dark?'#191b1e':'#fafafa');
    text(info.time,14,14,ink,'left',false);messages(61);
    rect(middle-5.5,-5.5,11,11,'#030303',5.5);
    wifi(right-91,ink);reception(right-77,ink);
    if(info.style==='galaxy'){
      text('5G',right-121,11);
      rect(right-51,-8,35,16,'#47484d',8);
      text(String(info.battery),right-33,12,'#fff','center');
    }else{
      rect(right-52,-7,9,14,'#888',1);rect(right-50,-8,5,2,ink);
      rect(right-52,7-info.battery*.14,9,info.battery*.14,ink);
      text(info.battery+'%',right-8,13,ink,'right',false);
    }
  }
  ctx.restore();
}
