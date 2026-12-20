import assert from 'node:assert/strict';
import {test} from 'node:test';
import {blockGroup} from '../web/blocks.js';
import {alphabets, characterGroup} from '../web/characters.js';

test('ASCII defaults cover all printable non-space glyphs, other scripts remain opt-in', () => {
  const initial = alphabets.slice(0, 7).map(([key]) => key);
  for (let i = 33; i <= 126; i++) assert.ok(initial.includes(characterGroup(String.fromCodePoint(i))));
  for (const [name, group] of [
           ['가', 'hangul'], ['字', 'han'], ['あ', 'kana'], ['Щ', 'cyrillic'], ['Ω', 'greek'],
           ['ج', 'arabic'], ['⣿', 'braille'], [' ', ' '], ['#', 'symbols']]) {
    assert.equal(characterGroup(name), name === ' ' ? null : group);
  }
});

test('opt-in groups separate emitting, water-dependent and changing blocks', () => {
  for (const id of ['ochre_froglight', 'glowstone', 'shroomlight', 'crying_obsidian'])
    assert.equal(blockGroup(id), 'light');
  for (const id of ['waxed_copper_bulb', 'redstone_lamp', 'observer', 'deepslate_redstone_ore'])
    assert.equal(blockGroup(id), 'redstone');
  assert.equal(blockGroup('horn_coral_block'), 'coral');
  assert.equal(blockGroup('weathered_cut_copper'), 'oxidation');
  assert.equal(blockGroup('waxed_cut_copper'), 'solid');
  assert.equal(blockGroup('blue_concrete'), 'concrete');
  assert.equal(blockGroup('blue_concrete_powder'), 'gravity');
});
