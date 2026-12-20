import {clientAssets} from './jar.js';

// Order must match blocks.Side in Zig.
export const sides = ['south', 'north', 'east', 'west', 'up', 'down'];

const local = name => name?.replace(/^minecraft:/, '');
function resolveModel(models, key, stack = new Set()) {
  if (!models.has(key) || stack.has(key)) return null;
  stack.add(key);
  const model = models.get(key);
  const base = model.parent ? resolveModel(models, local(model.parent), stack) : null;
  const elements = model.elements ?? base?.elements;
  return {elements, textures: {...base?.textures, ...model.textures}};
}

// Some client versions wrap sprite names in objects.
function spriteOf(model, texture) {
  const seen = new Set();
  while (typeof texture === 'string' && texture.startsWith('#')) {
    if (seen.has(texture)) return;
    seen.add(texture);
    texture = model.textures[texture.slice(1)];
  }
  if (typeof texture === 'object') texture = texture?.sprite;
  if (typeof texture !== 'string') return;
  const sprite = local(texture);
  return sprite.startsWith('block/') ? sprite : undefined;
}

// Inset elements can show through the outer face of a full cube.
function cubeFaces(model) {
  const elements = model?.elements;
  if (!elements?.some(
          e => !e.rotation && e.from.join() === '0,0,0' && e.to.join() === '16,16,16' &&
              sides.every(side => e.faces?.[side])))
    return;
  const faces = {};
  for (const side of sides) {
    const layers = [];
    for (const box of elements) {
      const f = box.faces?.[side];
      if (!f || box.rotation || box.from.some((v, i) => v > box.to[i])) continue;
      const texture = spriteOf(model, f.texture);
      if (!texture || ![0, 90, 180, 270].includes(f.rotation ?? 0)) continue;
      if (f.uv && (f.uv.length !== 4 || !f.uv.every(Number.isFinite))) continue;
      layers.push(
          {texture, from: box.from, to: box.to, uv: f.uv, rotation: f.rotation ?? 0, tint: f.tintindex >= 0});
    }
    if (!layers.length) return;
    faces[side] = layers;
  }
  return faces;
}

function tintFor(name, grass, foliage) {
  if (name === 'birch_leaves') return 0x80a755;
  if (name === 'spruce_leaves') return 0x619961;
  if (name === 'cherry_leaves' || name === 'pale_oak_leaves' || name.includes('azalea') ||
      name.includes('poplar'))
    return 0xffffff;
  return name === 'grass_block' ? grass : foliage;
}

async function plains(jar, kind) {
  const path = 'textures/colormap/' + kind + '.png';
  if (!jar.index.has(path)) return 0xffffff;
  const image = await createImageBitmap(new Blob([jar.read(path)], {type: 'image/png'}));
  const ctx = new OffscreenCanvas(1, 1).getContext('2d');
  // Use one climate because a JAR supplies no world or biome.
  ctx.drawImage(image, Math.floor((1 - .8) * 255), Math.floor((1 - .8 * .4) * 255), 1, 1, 0, 0, 1, 1);
  image.close();
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return (r << 16) | (g << 8) | b;
}

// NaN selects implicit UVs, which depend on the projected face.
function compose(wasm, ptr, side, layers, textures, tint) {
  for (const [i, layer] of layers.entries()) {
    const sprite = textures.get(layer.texture);
    if (!sprite) return;
    const offset = ptr + i * 278 * 4;
    const bounds = new Float64Array(wasm.memory.buffer, offset, 10);
    bounds.set(layer.from);
    bounds.set(layer.to, 3);
    bounds.set(layer.uv ?? [NaN, NaN, NaN, NaN], 6);
    const flags = new Uint32Array(wasm.memory.buffer, offset + 80, 2);
    flags[0] = layer.rotation / 90;
    flags[1] = layer.tint ? tint : 0xffffff;
    new Uint8Array(wasm.memory.buffer, offset + 88, 1024).set(sprite);
  }
  const pixels = wasm.composeFace(sides.indexOf(side), layers.length);
  if (!pixels) throw Error('Cannot project this model.');
  return new Uint32Array(wasm.memory.buffer, pixels, 256).slice();
}

// Identical textures can have different placement rules, especially waxed copper.
export function blockGroup(name) {
  if (/^(?:infested_|suspicious_|(?:chain_|repeating_)?command_block$|structure_|test_|jigsaw$|bedrock$|budding_amethyst$|spawner$|trial_spawner$|vault$|creaking_heart$|reinforced_deepslate$|tnt$|petrified_|frosted_ice$)/
          .test(name))
    return 'special';
  if (name.endsWith('_slab')) return 'slabs';
  if (name.endsWith('_leaves') || name === 'grass_block') return 'foliage';
  if (name.includes('glass') || name.endsWith('_grate') ||
      ['slime_block', 'honey_block', 'ice'].includes(name))
    return 'glass';
  if (name.endsWith('_concrete')) return 'concrete';
  if (name.endsWith('_wool')) return 'wool';
  if (name.endsWith('terracotta')) return 'terracotta';
  if (name.endsWith('_coral_block')) return 'coral';
  if (name.endsWith('_froglight') ||
      /^(beacon|glowstone|sea_lantern|shroomlight|jack_o_lantern|crying_obsidian|magma_block|sculk_catalyst|light|respawn_anchor)$/
          .test(name))
    return 'light';
  if (name.includes('redstone') || name.endsWith('copper_bulb') ||
      /^(crafter|observer|target|dispenser|dropper|piston|sticky_piston|note_block)$/.test(name))
    return 'redstone';
  if (name === 'gravel' || name === 'sand' || name === 'red_sand' || name.endsWith('_concrete_powder'))
    return 'gravity';
  if (['sculk', 'prismarine', 'warped_hyphae', 'warped_stem', 'crimson_hyphae', 'crimson_stem'].includes(
          name))
    return 'animated';
  if (name.endsWith('_ore') || /^raw_.*_block$/.test(name)) return 'ores';
  if (name.includes('copper') && !name.startsWith('waxed_') && !name.startsWith('oxidized_'))
    return 'oxidation';
  if (name.endsWith('_nylium') ||
      /^(snow|bee_nest|beehive|wet_sponge|potent_sulfur|sponge|pumpkin|melon)$/.test(name))
    return 'environment';
  if (/^(furnace|smoker|blast_furnace|barrel|loom|jukebox|chiseled_bookshelf|bookshelf|lodestone|.*_table|carved_pumpkin)$/
          .test(name))
    return 'utility';
  if (/_(log|wood|planks|hyphae|stem)$/.test(name) || name.includes('bamboo')) return 'wood';
  return 'solid';
}

function* cubeVariants(name, definition, models) {
  if (name === 'chiseled_bookshelf' && definition.multipart) {
    const model = resolveModel(models, 'block/chiseled_bookshelf');
    model.elements[0].faces.north = {texture: 'block/chiseled_bookshelf_empty'};
    for (const part of definition.multipart)
      if (part.when?.facing) yield ['facing=' + part.when.facing, part.apply, model];
  } else if (definition.multipart && [
               'mushroom_stem', 'red_mushroom_block', 'brown_mushroom_block'
             ].includes(name)) {
    const outside = resolveModel(models, definition.multipart[0].apply.model.replace(/^minecraft:/, ''));
    const face = Object.values(outside.elements[0].faces)[0];
    const faces = Object.fromEntries(sides.map(side => [side, face]));
    yield [sides.map(side => side + '=true').join(','), {}, {
      textures: outside.textures,
      elements: [{from: [0, 0, 0], to: [16, 16, 16], faces}]
    }];
  } else {
    for (const [properties, variant] of Object.entries(definition.variants ?? {})) {
      if (!usable(properties)) continue;
      // A build cannot select a random texture variant.
      const state = Array.isArray(variant) ? variant[0] : variant;
      yield [properties, state, resolveModel(models, local(state.model))];
    }
  }
}

function usable(properties) {
  // Powered and transient states can change immediately after placement.
  return !properties ||
      properties.split(',').every(
          pair =>
              /^(axis=[xyz]|facing=(up|down|north|south|east|west)|orientation=[a-z_]+|(conditional|lit|powered|snowy|open|extended|triggered|bloom|crafting|waterlogged|ominous|unstable)=false|(charges|honey_level|dusted|age)=0|layers=8|type=double|creaking_heart_state=uprooted|mode=(data|start)|trial_spawner_state=inactive|vault_state=inactive)$/
                  .test(pair));
}

async function decodeTile(jar, texture, ctx) {
  const file = 'textures/' + texture + '.png';
  if (!jar.index.has(file)) return;
  const data = jar.read(file);
  const header = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (header.byteLength < 24 || header.getUint32(16) !== 16 || header.getUint32(20) > 16384) return;
  let frame = 0;
  if (jar.index.has(file + '.mcmeta')) {
    const first = (jar.json(file + '.mcmeta')).animation?.frames?.[0];
    frame = first?.index ?? first ?? 0;
  }
  const image =
      await createImageBitmap(new Blob([data], {type: 'image/png'}), {colorSpaceConversion: 'none'});
  ctx.clearRect(0,0,16,16);
  ctx.drawImage(image, 0, 16 * frame, 16, 16, 0, 0, 16, 16);
  image.close();
  return ctx.getImageData(0, 0, 16, 16).data;
}

async function decodeTextures(jar, textures) {
  const ctx = new OffscreenCanvas(16,16).getContext('2d',{willReadFrequently:true});
  const names = [...textures.keys()];
  const decodeBatchSize = 32;
  for (let i = 0; i < names.length; i += decodeBatchSize) {
    await Promise.all(
        names.slice(i, i + decodeBatchSize).map(async name => textures.set(name, await decodeTile(jar, name, ctx))));
  }
}

export async function readBlocks(wasm, file) {
  const jar = await clientAssets(file);
  if (!jar.index.has('version.json'))
    throw Error('Choose a Java Edition client JAR from .minecraft/versions.');
  const version = jar.json('version.json');
  if (!Number.isInteger(version.world_version) || version.world_version < 1)
    throw Error('Missing Minecraft data version.');
  const states = new Map(), models = new Map();
  const json = [...jar.index.keys()]
                   .filter(p => p.endsWith('.json') && /^(blockstates|models\/block)\//.test(p))
                   .sort();
  for (const path of json) {
    const key = path.slice(path.indexOf('/') + 1, -5);
    const map = path.startsWith('models/') ? models : states;
    map.set(key, jar.json(path));
  }
  const blocks = [], textures = new Map();
  for (const name of [...states.keys()].sort()) {
    if (!/^[a-z0-9_]+$/.test(name)) continue;

    const definition = states.get(name);
    for (const [properties, state, model] of cubeVariants(name, definition, models)) {
      if (![state.x ?? 0, state.y ?? 0].every(a => [0, 90, 180, 270].includes(a))) continue;
      const layers = cubeFaces(model);
      if (!layers) continue;
      for (const stack of Object.values(layers))
        for (const layer of stack) textures.set(layer.texture, null);
      blocks.push({name: 'minecraft:' + name, group: blockGroup(name), properties, layers, state});
    }
  }
  const [grass, foliage] =
      await Promise.all([plains(jar, 'grass'), plains(jar, 'foliage'), decodeTextures(jar, textures)]);
  let maxLayers = 1;
  for (const block of blocks)
    for (const stack of Object.values(block.layers)) maxLayers = Math.max(maxLayers, stack.length);
  const ptr = wasm.workBuffer(maxLayers * 279 + 256);
  if (!ptr) throw Error('Not enough memory to decode the block models.');
  const tiles = [], lookup = new Map(), cubes = [];
  for (const {layers, ...block} of blocks) {
    const faces = [];
    for (const [side, stack] of Object.entries(layers)) {
      const tint = stack.some(layer => layer.tint) ? tintFor(block.name.slice(10), grass, foliage) : 0xffffff;
      const key = tint + JSON.stringify(stack) + (stack.length > 1 ? side : '');
      let tile = lookup.get(key);
      if (tile === undefined) {
        const pixels = compose(wasm, ptr, side, stack, textures, tint);
        if (!pixels) break;
        tile = tiles.push(pixels) - 1;
        lookup.set(key, tile);
      }
      faces.push(tile);
    }
    if (faces.length === 6) cubes.push({...block, faces});
  }
  if (!cubes.length) throw Error('No supported cube models in this JAR.');
  const priority = group => group === 'special' ? 3 : group === 'slabs' ? 2 : group === 'oxidation' ? 1 : 0;
  cubes.sort((a, b) => priority(a.group) - priority(b.group));
  const pixels = new Uint32Array(tiles.length * 256);
  tiles.forEach((tile, i) => pixels.set(tile, i * 256));
  return {cubes, pixels, version: version.id, dataVersion: version.world_version};
}
