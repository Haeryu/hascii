import {sampleImage} from './raster.js';

// Each WASM instance owns only its latest trace.
const latest=new WeakMap();
export function compute(wasm,image,fn,w,h,...params){
  const key=params.join('/');
  const prev=latest.get(wasm);
  if(image && prev?.image===image && prev.fn===fn && prev.key===key && prev.w===w && prev.h===h)return prev.ptr;
  latest.delete(wasm);
  if(image)sampleImage(wasm,image,w,h);
  const ptr=fn(w,h,...params);
  if(ptr&&image)latest.set(wasm,{image,fn,key,w,h,ptr});
  return ptr;
}

const maxCoordinate=4096*10;
const decimal=[];

// SVG commands and numbers are ASCII. Flush in chunks to bound temporary storage.
const decoder=new TextDecoder();
const buffer=new Uint8Array(64*1024);
// Pack four digits into one store, skipping leading zeroes.
const digits=new Uint32Array(10000);
for(let i=0;i<digits.length;i++){
  const padded=0x30303030+(i/1000|0)+((i/100|0)%10<<8)+((i/10|0)%10<<16)+(i%10<<24);
  digits[i]=padded>>>(i<10?24:i<100?16:i<1000?8:0);
}
const bytes=new DataView(buffer.buffer);
export class SvgText {
  end=0;
  text='';
  flush(){
    this.text+=decoder.decode(buffer.subarray(0,this.end));
    this.end=0;
  }
  number(n){
    if(this.end+12>buffer.length)this.flush();
    let pos=this.end;
    if(n<0){buffer[pos++]=45;n=-n}
    if(n>=digits.length){
      const s=String(n);
      for(let i=0;i<s.length;i++)buffer[pos++]=s.charCodeAt(i);
      this.end=pos;
    }else{
      bytes.setUint32(pos,digits[n],true);
      this.end=pos+(n<10?1:n<100?2:n<1000?3:4);
    }
  }
  push(){
    for(let j=0;j<arguments.length;j++){
      const s=arguments[j];
      if(typeof s==='number'){this.number(s);continue}
      if(this.end+s.length>buffer.length)this.flush();
      for(let i=0;i<s.length;i++)buffer[this.end++]=s.charCodeAt(i);
    }
  }
  finish(){this.flush();return this.text}
}
export function coordinates(values){
  const row=new SvgText();
  for(let i=0;i<values.length;i++){
    row.number(values[i]);
    if(i+1<values.length)buffer[row.end++]=32;
  }
  return row.finish();
}
function tenths(n){
  if(n<0||n>maxCoordinate)return String(n/10);
  return decimal[n]??=String(n/10);
}

// WASM memory growth invalidates this view.
export class Geometry {
  constructor(wasm,ptr) {
    this.data=new Int32Array(wasm.memory.buffer,ptr,wasm.geometryWords());
    this.index=0;
  }
  next(){return this.data[this.index++]}
  section(){
    const length=this.next(), start=this.index;
    this.index+=length;
    return this.data.subarray(start,this.index);
  }
  path(){
    const n=this.next(), end=this.index+n, a=this.data;
    const parts=new SvgText();
    let i=this.index;
    while(i<end){
      parts.push('M',tenths(a[i++]),' ',tenths(a[i++]));
      while(a[i]){
        const cubic=a[i++]===3;
        if(cubic)parts.push('C',tenths(a[i++]),' ',tenths(a[i++]),' ',tenths(a[i++]),' ',tenths(a[i++]),' ');
        else parts.push('L');
        parts.push(tenths(a[i++]),' ',tenths(a[i++]));
      }
      i++;
      parts.push('Z');
    }
    this.index=i;
    return parts.finish();
  }
}

export const hex=value=>'#'+value.toString(16).padStart(6,'0');

export function svgDocument({width,height},w,h,body,evenOdd=true){
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${w} ${h}"${evenOdd?' fill-rule="evenodd"':''}>${body}</svg>`;
}
