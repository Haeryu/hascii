// Keep negative Lanczos lobes until the final RGBA pack.
const filter = /* wgsl */ `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<storage,read> plan: array<u32>;
@group(0) @binding(2) var<storage,read_write> tmp: array<vec4f>;
@group(0) @binding(3) var<storage,read_write> pixels: array<u32>;

@compute @workgroup_size(8,8)
fn horizontal(@builtin(global_invocation_id) p:vec3u) {
  if(p.x>=plan[0] || p.y>=plan[2]){return;}
  let base=6u+2u*p.x*plan[4];
  var sum=vec4f(0);
  for(var i=0u;i<plan[4];i++){
    let k=base+2u*i;
    sum+=textureLoad(source,vec2u(plan[k],p.y+plan[3]),0)*bitcast<f32>(plan[k+1u]);
  }
  tmp[p.y*plan[0]+p.x]=sum;
}

@compute @workgroup_size(8,8)
fn vertical(@builtin(global_invocation_id) p:vec3u) {
  if(p.x>=plan[0] || p.y>=plan[1]){return;}
  let base=6u+2u*(plan[0]*plan[4]+p.y*plan[5]);
  var sum=vec4f(0);
  for(var i=0u;i<plan[5];i++){
    let k=base+2u*i;
    sum+=tmp[(max(plan[k],plan[3])-plan[3])*plan[0]+p.x]*bitcast<f32>(plan[k+1u]);
  }
  var rgba=0u;
  if(sum.a>=0.5/255.0){rgba=pack4x8unorm(vec4f(sum.rgb/sum.a,sum.a));}
  pixels[p.y*plan[0]+p.x]=rgba;
}
`;

export async function createGPU() {
  try {
    const adapter=await navigator.gpu?.requestAdapter();
    if(!adapter||adapter.info?.isFallbackAdapter)return null;
    const device=await adapter.requestDevice();
    const [horizontal,vertical]=await kernels(device,filter,['horizontal','vertical']);
    return {device,horizontal,vertical};
  }catch(e){
    console.warn('WebGPU unavailable:',e.message);
    return null;
  }
}

export function kernels(device,code,names){
  const module=typeof code==='string'?device.createShaderModule({code}):code;
  return Promise.all(names.map(entryPoint=>device.createComputePipelineAsync({
    layout:'auto',compute:{module,entryPoint}
  })));
}

// Overlapping jobs need separate buffers.
// Limit the bound range so arrayLength ignores stale entries from larger tiles.
export function gpuBuffers(gpu,slot='tileBuffers') {
  const {device}=gpu;
  const buffers=gpu[slot]??[];
  gpu[slot]=null;
  let used=0;
  function buffer(data,usage=GPUBufferUsage.STORAGE) {
    const upload=ArrayBuffer.isView(data);
    const size=upload?data.byteLength:data;
    if(size>device.limits.maxBufferSize || ((usage&GPUBufferUsage.STORAGE)&&size>device.limits.maxStorageBufferBindingSize))
      throw Error('GPU buffer limit exceeded.');
    if(upload)usage|=GPUBufferUsage.COPY_DST;
    let b=buffers[used];
    if(!b||b.size<size||b.usage!==usage){
      b?.destroy();
      b=device.createBuffer({size,usage});
      buffers[used]=b;
    }
    used++;
    if(upload)device.queue.writeBuffer(b,0,data);
    return {buffer:b,size};
  }
  function group(pipeline,bindings) {
    return device.createBindGroup({layout:pipeline.getBindGroupLayout(0),
      entries:bindings.flatMap((resource,binding)=>resource?[{binding,resource}]:[])});
  }
  function dispatch(encoder,pipeline,bindings,x,y=1,z=1){
    const pass=encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0,group(pipeline,bindings));
    pass.dispatchWorkgroups(x,y,z);
    pass.end();
  }
  async function read(encoder,output,size=output.size){
    const copy=buffer(size,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
    encoder.copyBufferToBuffer(output.buffer,0,copy.buffer,0,size);
    device.queue.submit([encoder.finish()]);
    await copy.buffer.mapAsync(GPUMapMode.READ,0,size);
    return new Uint32Array(copy.buffer.getMappedRange(0,size));
  }
  function release(){
    if(gpu[slot])used=0;
    while(buffers.length>used)buffers.pop().destroy();
    for(const b of buffers)if(b.mapState!=='unmapped')b.unmap();
    if(used)gpu[slot]=buffers;
  }
  return {buffer,group,dispatch,read,release};
}

export function releaseGPU(gpu){
  if(!gpu)return;
  for(const buffers of [gpu.imageBuffers,gpu.tileBuffers])
    if(buffers)while(buffers.length)buffers.pop().destroy();
}

const sinc=x=>x===0?1:Math.sin(Math.PI*x)/(Math.PI*x);

// Out-of-image weights stay zero to keep the Minecraft border transparent.
function axis(input,output,offset,length){
  const scale=input/output, spread=Math.max(1,scale);
  const taps=input===output?1:2*Math.ceil(2*spread);
  const table=new Uint32Array(length*taps*2), weights=new Float32Array(table.buffer);
  let first=input,last=0;
  for(let i=0;i<length;i++){
    const pos=i+offset;
    if(pos<0||pos>=output)continue;
    const center=(pos+.5)*scale-.5;
    const start=Math.floor(center)-Math.floor((taps-1)/2);
    const base=2*i*taps;
    let sum=0;
    for(let j=0;j<taps;j++){
      const index=start+j, pixel=Math.max(0,Math.min(input-1,index));
      const d=(index-center)/spread;
      const weight=Math.abs(d)<2?sinc(d)*sinc(d/2):0;
      first=Math.min(first,pixel);
      last=Math.max(last,pixel);
      table[base+2*j]=pixel;
      weights[base+2*j+1]=weight;
      sum+=weight;
    }
    for(let j=0;j<taps;j++)weights[base+2*j+1]/=sum;
  }
  return {table,taps,first,length:last-first+1};
}

export async function withImage(gpu,image,width,height,render){
  const {device,horizontal,vertical}=gpu;
  const {width:iw,height:ih}=image;
  if(Math.max(iw,ih)>device.limits.maxTextureDimension2D)throw Error('GPU texture limit exceeded.');
  device.pushErrorScope('validation');
  device.pushErrorScope('out-of-memory');
  const shared=gpuBuffers(gpu,'imageBuffers');
  let source;
  try{
    source=device.createTexture({size:[iw,ih],format:'rgba8unorm',usage:
      GPUTextureUsage.COPY_DST|GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.RENDER_ATTACHMENT});
    device.queue.copyExternalImageToTexture({source:image},{texture:source,premultipliedAlpha:true},[iw,ih]);
    const view=source.createView();
    function resize(resources,encoder,x,y,w,h){
      const a=axis(iw,width,x,w), b=axis(ih,height,y,h);
      const plan=new Uint32Array(6+a.table.length+b.table.length);
      plan.set([w,h,b.length,b.first,a.taps,b.taps]);
      plan.set(a.table,6);
      plan.set(b.table,6+a.table.length);
      const weights=resources.buffer(plan);
      const temp=resources.buffer(w*b.length*16);
      const pixels=resources.buffer(w*h*4);
      const columns=Math.ceil(w/8);
      resources.dispatch(encoder,horizontal,[view,weights,temp],columns,Math.ceil(b.length/8));
      resources.dispatch(encoder,vertical,[null,weights,temp,pixels],columns,Math.ceil(h/8));
      return pixels;
    }
    return await render(resize,shared.buffer);
  }finally{
    shared.release();
    source?.destroy();
    const errors=await Promise.all([device.popErrorScope(),device.popErrorScope()]);
    for(const err of errors)if(err){
      releaseGPU(gpu);
      throw err;
    }
  }
}
