import {gpuBuffers, kernels} from './gpu.js';

// Keep the packed Oklab layout in sync with mosaic.Patch.
const shader = /* wgsl */ `
struct Config { columns:u32, candidates:u32, rows:u32, phase:u32, origin:vec2u }
struct Patch { mean:u32, detail:array<u32,20> }
@group(0) @binding(0) var<uniform> cfg:Config;
@group(0) @binding(1) var<storage,read_write> patches:array<Patch>;
@group(0) @binding(2) var<storage,read> samples:array<u32>;
@group(0) @binding(3) var<storage,read_write> outputIds:array<u32>;
@group(0) @binding(4) var<storage,read> ids:array<u32>;
@group(0) @binding(5) var<storage,read> atlas:array<u32>;
@group(0) @binding(6) var<storage,read> pixels:array<u32>;
@group(0) @binding(7) var<storage,read_write> means:array<vec4f>;

fn encode(rgb:vec3f)->u32 {
  let c=floor(rgb+0.5)/255.0;
  let linear=select(pow((c+0.055)/1.055,vec3f(2.4)),c/12.92,c<=vec3f(0.04045));
  let lms=pow(vec3f(
    dot(linear,vec3f(0.41222147,0.53633254,0.05144599)),
    dot(linear,vec3f(0.21190350,0.68069955,0.10739696)),
    dot(linear,vec3f(0.08830246,0.28171884,0.62997870))),vec3f(1.0/3.0));
  let lab=vec3f(
    dot(lms,vec3f(0.21045426,0.79361779,-0.00407205)),
    dot(lms,vec3f(1.97799850,-2.42859221,0.45059371)),
    dot(lms,vec3f(0.02590404,0.78277177,-0.80867577)));
  let v=vec3u(lab*1023.0+vec3f(0.5,512.5,512.5));
  return v.x|(v.y<<10u)|(v.z<<20u);
}

fn lab(p:u32)->vec3i {
  return vec3i((vec3u(p)>>vec3u(0,10,20))&vec3u(1023));
}

fn rgba(p:u32)->vec4f {
  return vec4f((vec4u(p)>>vec4u(0,8,16,24))&vec4u(255));
}

fn pixel(cell:u32,i:u32)->vec4f {
  let width=cfg.columns+2u;
  return rgba(pixels[((cell/width)*4u+i/4u)*width*4u+(cell%width)*4u+i%4u]);
}

@compute @workgroup_size(64)
fn average(@builtin(global_invocation_id) id:vec3u){
  if(id.x>=arrayLength(&means)){return;}
  var sum=vec4f(0);
  for(var i=0u;i<16u;i++){
    let c=pixel(id.x,i);
    sum+=vec4f(c.rgb,1)*c.a;
  }
  means[id.x]=vec4f(sum.rgb/max(1.0,sum.a),sum.a);
}

// The halo keeps the 3×3 filter continuous across tiles.
fn guide(center:u32)->vec3f {
  var sum=vec4f(0);
  for(var i=0u;i<9u;i++){
    let j=center+(i/3u)*(cfg.columns+2u)+i%3u-(cfg.columns+3u);
    let c=means[j];
    let weight=c.a*select(1.0,2.0,i/3u==1u)*select(1.0,2.0,i%3u==1u);
    sum+=vec4f(c.rgb,1)*weight;
  }
  return sum.rgb/max(1.0,sum.a);
}

@compute @workgroup_size(64)
fn prepare(@builtin(global_invocation_id) id:vec3u){
  let count=cfg.columns*cfg.rows;
  let cell=id.x;
  if(cell>=count+cfg.candidates){return;}
  let center=cell+2u*(cell/cfg.columns)+cfg.columns+3u;
  var reference=vec3f(0);
  if(cell<count){reference=guide(center);}
  var sum=vec4f(0);
  var partial:array<vec4f,4>;
  for(var i=0u;i<16u;i++){
    var c:vec4f;
    if(cell<count){c=pixel(center,i);}else{c=rgba(samples[(cell-count)*16u+i]);}
    var detail=0u;
    if(c.a>0.0){
      detail=encode(c.rgb);
      let weighted=vec4f(c.rgb,1)*c.a;
      partial[i/8u*2u+i%4u/2u]+=weighted;
      let weight=select(1.0,distance(c.rgb,reference),cell<count);
      sum+=weighted*weight;
    }
    patches[cell].detail[4u+i]=detail;
  }
  for(var i=0u;i<4u;i++){
    let c=partial[i];
    patches[cell].detail[i]=select(0u,encode(c.rgb/max(c.a,1.0)),c.a>0.0);
  }
  var mean=0u;
  if(cell<count){
    let c=means[center];
    if(c.a>0.0){
      var rgb=c.rgb;
      if(sum.a>0.0){rgb+=(sum.rgb/sum.a-rgb)*0.25;}
      mean=encode(rgb);
    }
  }else if(sum.a>0.0){mean=encode(sum.rgb/sum.a);}
  patches[cell].mean=mean;
}

var<workgroup> targetPatch:array<vec3i,20>;
var<workgroup> costs:array<f32,64>;
var<workgroup> indices:array<u32,64>;
var<workgroup> desired:vec3f;

fn residual(pos:vec2u)->vec3f{
  var sum=vec3f(0);
  for(var j=0u;j<9u;j++){
    let p=pos+vec2u(j%3u,j/3u)-vec2u(1);
    if(j==4u||p.x>=cfg.columns||p.y>=cfg.rows){continue;}
    let cell=p.y*cfg.columns+p.x;
    let index=outputIds[cell];
    if(index<cfg.candidates){
      let delta=lab(patches[cfg.columns*cfg.rows+index].mean)-lab(patches[cell].mean);
      sum+=vec3f(delta)*select(1.0,2.0,j%2u==1u);
    }
  }
  return sum;
}

@compute @workgroup_size(64)
fn matchBlock(@builtin(workgroup_id) id:vec3u,@builtin(local_invocation_index) lane:u32){
  var pos=id.xy;
  var weight=80.0;
  if(cfg.phase!=0u){
    // World coordinates give overlapping tiles the same dither phase.
    let phase=cfg.phase-1u;
    pos=pos*2u+((vec2u(phase,phase>>1u)^cfg.origin)&vec2u(1));
    if(pos.x>=cfg.columns||pos.y>=cfg.rows){return;}
    let noise=dot(vec2f(pos+cfg.origin),vec2f(0.06711056,0.00583715));
    if((fract(52.982*fract(noise))<0.5)!=(phase<4u)){return;}
    weight=208.0;
  }
  let cell=pos.y*cfg.columns+pos.x;
  let mean=patches[cell].mean;
  if(lane<20u){targetPatch[lane]=lab(patches[cell].detail[lane]);}
  if(lane==0u){
    desired=vec3f(lab(mean));
    if(cfg.phase!=0u){desired-=residual(pos)*(32.0/208.0);}
  }
  workgroupBarrier();
  var score=1e30;
  var index=0xffffffffu;
  if(mean!=0u){
    for(var i=lane;i<cfg.candidates;i+=64u){
      let tile=cfg.columns*cfg.rows+i;
      let delta=desired-vec3f(lab(patches[tile].mean));
      let coarse=weight*dot(delta,delta);
      if(coarse>=score){continue;}
      var detail=0u;
      for(var j=0u;j<20u;j++){
        let q=targetPatch[j];
        let d=q-lab(patches[tile].detail[j]);
        detail+=select(u32(dot(d,d))*select(1u,4u,j<4u),0u,all(q==vec3i(0)));
        if(j==3u&&coarse+f32(detail)>=score){break;}
      }
      let cost=coarse+f32(detail);
      if(cost<score){score=cost;index=i;}
    }
  }
  costs[lane]=score;
  indices[lane]=index;
  for(var step=32u;step>0u;step/=2u){
    workgroupBarrier();
    if(lane<step){
      let j=lane+step;
      if(costs[j]<costs[lane]||(costs[j]==costs[lane]&&indices[j]<indices[lane])){
        costs[lane]=costs[j];indices[lane]=indices[j];
      }
    }
  }
  if(lane==0u){outputIds[cell]=indices[0];}
}
@vertex fn vertex(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
  let points=array(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));
  return vec4f(points[i],0,1);
}
@fragment fn surface(@builtin(position) pos:vec4f)->@location(0) vec4f {
  let p=vec2u(pos.xy);
  let index=ids[(p.y/16u)*cfg.columns+p.x/16u];
  if(index==0xffffffffu){return vec4f(0);}
  let texel=unpack4x8unorm(atlas[index*256u+(p.y%16u)*16u+p.x%16u]);
  return vec4f(texel.rgb*texel.a,texel.a);
}
`;

async function createPipelines(device,format){
  const module=device.createShaderModule({code:shader});
  const [compute,draw]=await Promise.all([
    kernels(device,module,['average','prepare','matchBlock']),
    device.createRenderPipelineAsync({
      layout:'auto',vertex:{module,entryPoint:'vertex'},
      fragment:{module,entryPoint:'surface',targets:[{format}]}
    })
  ]);
  return [...compute,draw];
}

export async function renderGPU(gpu,resize,catalog,columns,rows,x,y,dither){
  const {device}=gpu;
  const format=navigator.gpu.getPreferredCanvasFormat();
  gpu.blocks??=createPipelines(device,format);
  const [average,prepare,match,draw]=await gpu.blocks;
  const canvas=new OffscreenCanvas(columns*16,rows*16);
  const context=canvas.getContext('webgpu');
  context.configure({device,format,alphaMode:'premultiplied'});
  const {STORAGE,UNIFORM,COPY_SRC}=GPUBufferUsage;
  const resources=gpuBuffers(gpu);
  const {buffer,group,dispatch,read}=resources;
  try{
    const count=columns*rows,faces=catalog.count;
    const padded=(columns+2)*(rows+2);
    const encoder=device.createCommandEncoder();
    const pixels=resize(resources,encoder,(x-1)*4,(y-1)*4,(columns+2)*4,(rows+2)*4);
    const means=buffer(padded*16);
    const patches=buffer((count+faces)*21*4);
    const output=buffer(count*4,STORAGE|COPY_SRC);
    const params=phase=>buffer(new Uint32Array([columns,faces,rows,phase,x,y]),UNIFORM);
    const config=params(0);
    dispatch(encoder,average,[config,null,null,null,null,null,pixels,means],Math.ceil(padded/64));
    dispatch(encoder,prepare,[config,patches,catalog.samples,null,null,null,pixels,means],Math.ceil((count+faces)/64));
    dispatch(encoder,match,[config,patches,null,output],columns,rows);
    if(dither)for(let i=1;i<=8;i++)
      dispatch(encoder,match,[params(i),patches,null,output],Math.ceil(columns/2),Math.ceil(rows/2));
    const pass=encoder.beginRenderPass({
      colorAttachments:[{view:context.getCurrentTexture().createView(),loadOp:'clear',storeOp:'store'}]
    });
    pass.setPipeline(draw);
    pass.setBindGroup(0,group(draw,[config,null,null,null,output,catalog.tiles]));
    pass.draw(3);
    pass.end();
    const indices=await read(encoder,output);
    return {indices:indices.slice(),bitmap:canvas.transferToImageBitmap(),backend:'WebGPU'};
  }finally{
    resources.release();
    context.unconfigure();
  }
}
