import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {schematic, redstonePlayer, structureFilename} from '../web/schematic.js';
import {encodeMovie} from '../web/movie.js';

const module = await WebAssembly.compile(await readFile(new URL('../zig-out/web/hascii.wasm',import.meta.url)));
const air = 0xffffffff;
const build = {
  module, columns:2, rows:1, face:'up', dataVersion:5141,
  palette:[{name:'minecraft:oak_log', properties:'axis=x'}],
  indices:Uint32Array.of(0,air)
};

async function structure(file) {
  const bytes = gunzipSync(await (await file).arrayBuffer());
  let pos=0;
  function string() {
    const size=bytes.readUInt16BE(pos);
    pos+=2;
    const start=pos;
    pos+=size;
    return bytes.toString('utf8',start,pos);
  }
  function value(tag) {
    switch(tag) {
      case 1:return bytes.readInt8(pos++);
      case 3:pos+=4; return bytes.readInt32BE(pos-4);
      case 8:return string();
      case 9:{
        const type=bytes[pos++],count=value(3);
        return Array.from({length:count},()=>value(type));
      }
      case 10:{
        const fields={};
        for(let type=bytes[pos++];type;type=bytes[pos++])fields[string()]=value(type);
        return fields;
      }
      default:assert.fail('Unexpected NBT tag '+tag);
    }
  }
  assert.equal(bytes[pos++],10);
  assert.equal(string(),'');
  const result=value(10);
  assert.equal(pos,bytes.length);
  return result;
}

test('vanilla structure uses the JAR palette format and leaves transparent positions untouched',async()=>{
  for(const dataVersion of [4440,5008,5009,5141]){
    const nbt=await structure(schematic({...build,dataVersion},'nbt'));
    assert.equal(nbt.DataVersion,dataVersion);
    assert.deepEqual(nbt.size,[2,1,1]);
    assert.deepEqual(nbt.entities,[]);
    assert.deepEqual(nbt.blocks,[{pos:[0,0,0],state:1}]);
    assert.deepEqual(nbt.palette[1],dataVersion>=5009?
      {id:'minecraft:oak_log',properties:{axis:'x'}}:
      {Name:'minecraft:oak_log',Properties:{axis:'x'}});
  }
  assert.equal(structureFilename('Sample ART'),'sample_art.nbt');
  assert.equal(structureFilename('흰 배경'),'structure.nbt');
  assert.equal(structureFilename('12345_0123456789abcdef'),'12345_0123456789abcdef.nbt');
  assert.equal(structureFilename('test.2'),'test.2.nbt');
});

test('a four-frame floor uses the spare plane for its backdrop and keeps air on the display',async()=>{
  const first=build.indices,second=Uint32Array.of(air,0);
  const nbt=await structure(redstonePlayer(build,[first,second,first,second],[50,50,50,50],'nbt'));
  assert.deepEqual(nbt.size,[6,6,3]);
  const blocks=new Map(nbt.blocks.map(b=>[b.pos.join(),{...b.nbt,id:nbt.palette[b.state].id}]));
  assert.equal(blocks.size,24);
  assert.equal(nbt.blocks.length,blocks.size);
  assert.equal(blocks.has('5,5,2'),false);
  assert.equal(blocks.get('0,5,2').id,'minecraft:oak_log');
  assert.equal(blocks.get('1,5,2').id,'minecraft:air');
  for(const x of [0,1])assert.equal(blocks.get([x,4,2].join()).id,'minecraft:white_concrete');
  assert.equal(blocks.get('1,3,2').id,'minecraft:air');
  assert.equal(blocks.get('1,2,2').id,'minecraft:oak_log');
  assert.equal(blocks.get('0,1,0').id,'minecraft:lever');
  const commands=nbt.blocks.filter(b=>b.nbt);
  assert.equal(commands.length,6);
  for(const [index,block] of commands.entries()){
    assert.equal(block.nbt.id,'minecraft:command_block');
    assert.equal(block.nbt.auto,Number(index!==0));
    assert.equal(block.nbt.TrackOutput,0);
    assert.match(block.nbt.Command,/^execute .* run clone /);
  }
  const opaque=Uint32Array.of(0,0);
  const solid=await structure(redstonePlayer(build,[opaque,opaque],[50,50],'nbt'));
  assert.ok(!solid.palette.some(state=>state.id==='minecraft:white_concrete'));
});

test('a 287-frame player measures the copied rectangles and rejects oversized exports before rendering', async()=>{
  const api=new WebAssembly.Instance(module).exports;
  assert.equal(api.playerBlockCount(50,63,287,287),910928n);
  assert.equal(api.playerBlockCount(250,314,287,287),22687939n);
  assert.equal(api.playerBlockCount(250,314,287,65535),0n);
  assert.ok(api.playerBlockCount(76,95,287,287)<=BigInt(api.playerBlockLimit()));
  const large={module,columns:250,rows:314};
  await assert.rejects(encodeMovie('playerNbt',{count:287},()=>assert.fail('rendered an oversized frame'),
    new AbortController().signal,null,large),/Width 76 or less/);
});
