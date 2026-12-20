import {gpuBuffers,kernels,withImage} from './gpu.js';

const code = /* wgsl */ `
struct Glyph {
  alpha: array<vec4f,8>,
  mean: f32,
  variance: f32,
  advance:u32,
  codepoint:u32,
}
struct Group { width: u32, first: u32, count: u32, batch:u32 }
struct Edge { cost:f32, index:u32, fg:u32, bg:u32 }
struct Params { width:u32, step:u32, positions:u32, minSpan:u32 }
@group(0) @binding(0) var<storage,read> glyphs: array<Glyph>;
@group(0) @binding(1) var<storage,read> groups: array<Group>;
@group(0) @binding(2) var<storage,read> pixels: array<u32>;
@group(0) @binding(3) var<storage,read_write> edges: array<Edge>;
@group(0) @binding(4) var<uniform> config: Params;
@group(0) @binding(5) var<storage,read_write> path:array<Edge>;

fn color(v:vec3f) -> u32 {
  return pack4x8unorm(vec4f(v.bgr,0));
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u) {
  let group = groups[id.z];
  let x = id.x * config.step;
  let w = group.width;
  if (x + w > config.width) { return; }
  let start = (id.y * config.positions + id.x) * arrayLength(&groups) + id.z;
  let weight = vec3f(0.30, 0.55, 0.15);
  var red:array<vec4f,8>;
  var green:array<vec4f,8>;
  var blue:array<vec4f,8>;
  var sum = vec4f(0);
  var opaque=true;
  var visible=false;
  // Partial pixels keep narrow and wide glyphs on the same comparison grid.
  for(var row=0u;row<8u;row++){
    let base=(id.y*16u+row*2u)*config.width+x;
    var channels:mat4x4f;
    for(var k=0u;k<4u;k++){
      let left=k*w;
      let right=left+w;
      var part=vec3f(0);
      for(var j=left/4u;j*4u<right;j++){
        let a=unpack4x8unorm(pixels[base+j]);
        let b=unpack4x8unorm(pixels[base+j+config.width]);
        visible=visible||max(a.a,b.a)>0.0;
        opaque=opaque&&min(a.a,b.a)==1.0;
        let top=select(vec3f(1),a.rgb,a.a>0.0);
        let bottom=select(vec3f(1),b.rgb,b.a>0.0);
        let area=f32(min(right,4u*j+4u)-max(left,4u*j));
        part+=(top+bottom)*area;
        sum.a+=dot(top*top+bottom*bottom,weight)*area;
      }
      channels[k]=vec4f(part*(0.5/f32(w)),0);
      sum=vec4f(sum.rgb+part,sum.a);
    }
    let transposed=transpose(channels);
    red[row]=transposed[0];
    green[row]=transposed[1];
    blue[row]=transposed[2];
  }
  let mean=sum/(64.0*f32(w));
  let variance=mean.a-dot(mean.rgb*mean.rgb,weight);
  var best=Edge(1e9,group.first,0u,0u);
  for(var i=group.first;i<group.first+group.count;i++) {
    var cross=vec3f(0);
    for(var k=0u;k<8;k++) {
      let a=glyphs[i].alpha[k];
      cross.x+=dot(a,red[k]);
      cross.y+=dot(a,green[k]);
      cross.z+=dot(a,blue[k]);
    }
    cross*=0.03125;
    let mass=glyphs[i].mean;
    let power=max(0.00001,glyphs[i].variance);
    let cov=cross-mass*mean.rgb;
    let slope=cov/power;
    let bg=saturate(mean.rgb-mass*slope);
    let fg=saturate(mean.rgb+(1.0-mass)*slope);
    let delta=fg-bg;
    let bias=bg+mass*delta-mean.rgb;
    let gain=delta*(2.0*cov-power*delta)-bias*bias;
    let cost=variance-dot(gain,weight);
    if(cost<best.cost){best=Edge(cost,i,color(fg),color(bg));}
  }
  best.cost=max(best.cost,0.0)*f32(w);
  // The foreground uses only 24 bits, leaving the top byte for opacity flags.
  if(!opaque){best.fg|=0x01000000u;}
  if(!visible){best.fg|=0x02000000u;}
  edges[start]=best;
}

// Prefer earlier starts on equal-cost paths to keep proportional layout deterministic.
@compute @workgroup_size(32)
fn layoutRow(@builtin(global_invocation_id) id:vec3u){
  let base=id.x*config.positions;
  if(base>=arrayLength(&path)){return;}
  let n=arrayLength(&groups);
  for(var end=1u;end<=config.positions;end++){
    var winner=Edge(1e30,0xffffffffu,0u,0u);
    for(var j=n;j>0u;j--){
      let w=groups[j-1u].width;
      let span=w/config.step;
      if(span>end){continue;}
      let start=end-span;
      var cost=0.0;
      if(start>0u){cost=path[base+start-1u].cost;}
      let edge=edges[(base+start)*n+j-1u];
      cost+=0.001*f32(max(w,config.minSpan)-w);
      cost+=edge.cost;
      if(cost<winner.cost){winner=edge;winner.cost=cost;}
    }
    path[base+end-1u]=winner;
  }
  // Writing back from the end preserves unread predecessors.
  var end=config.positions;
  while(end>0u){
    let edge=path[base+end-1u];
    if(edge.index>=arrayLength(&glyphs)){return;}
    end-=glyphs[edge.index].advance/config.step;
    path[base+end]=edge;
  }
}
`;

export async function matchGPU(gpu,wasm,atlas,image,width,rows){
  const {device}=gpu;
  gpu.text??=kernels(device,code,['main','layoutRow']);
  const [score,layout]=await gpu.text;
  const n=wasm.groupCount(),step=wasm.columnStep(),positions=width/step;
  const rowBytes=positions*16;
  const scoreBudget = 16 * 1024 * 1024;
  const batch=Math.min(rows,Math.floor(scoreBudget/(rowBytes*n)));
  if(!batch)throw Error('GPU score table too large.');
  const {items}=atlas;
  const capacity=Math.floor(width/items[0].width)*rows;
  const address=wasm.cellBuffer(capacity);
  if(!address)throw Error('Could not allocate glyph output.');
  const cells=new Uint32Array(wasm.memory.buffer,address,capacity*5);
  return withImage(gpu,image,width,rows*16,async(resize,buffer)=>{
    const glyphs=buffer(new Uint8Array(wasm.memory.buffer,wasm.glyphData(),items.length*144));
    const groups=buffer(new Uint8Array(wasm.memory.buffer,wasm.groupData(),n*16));
    const minSpan=Math.min(6,items.at(-1).width>>1);
    const config=buffer(new Uint32Array([width,step,positions,minSpan]),GPUBufferUsage.UNIFORM);
    let count=0,alpha=false;
    for(let y=0;y<rows;y+=batch){
      const length=Math.min(rows-y,batch);
      const work=gpuBuffers(gpu);
      try{
        const encoder=device.createCommandEncoder();
        const pixels=resize(work,encoder,0,y*16,width,length*16);
        const flags=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC;
        const edges=work.buffer(rowBytes*n*length,flags);
        work.dispatch(encoder,score,[glyphs,groups,pixels,edges,config],Math.ceil(positions/64),length,n);
        const result=n===1?edges:work.buffer(rowBytes*length,flags);
        if(n>1)work.dispatch(encoder,layout,[glyphs,groups,null,edges,config,result],Math.ceil(length/32));
        const path=await work.read(encoder,result);
        for(let i=0;i<path.length;){
          const id=path[i+1],fg=path[i+2],glyph=items[id];
          if(!glyph)throw Error('Invalid GPU glyph.');
          alpha||=!!(fg&0x1000000);
          const at=count++*5;
          cells[at]=fg&0x2000000?0:glyph.cp;
          cells[at+1]=glyph.width;
          cells[at+2]=fg&0xffffff;
          cells[at+3]=path[i+3];
          cells[at+4]=id;
          i+=4*(glyph.width/step);
        }
      }finally{work.release()}
    }
    return {count,alpha,backend:'WebGPU'};
  });
}
