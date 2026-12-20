import {test} from 'node:test';
import assert from 'node:assert/strict';
import {trimRows, discordMessage} from '../web/text.js';

test('remove only trailing spaces and blank Braille cells without shifting rows', () => {
  assert.equal(trimRows('  A  B  \n    \n  C  '), '  A  B\n\n  C');
  assert.equal(trimRows('⠀⣿⠀⠇ ⠀\n⠀⠀⠀\n ⠁⠀ '), '⠀⣿⠀⠇\n\n ⠁');
  assert.equal(trimRows('   \n⠇\n⠀'), '\n⠇\n');
  assert.equal(trimRows('𐐀 ⠀'), '𐐀');
});

test('full-size art can fit a message budget after trimming', () => {
  const rows = Array(16).fill('  ' + 'x'.repeat(26) + '    ').join('\n');
  assert.equal(rows.length, 527);
  assert.equal(trimRows(rows).length, 463);
});

test('Discord fences are counted and embedded backticks cannot close the block', () => {
  const message = discordMessage('x'.repeat(1992));
  assert.equal(message.length, 2000);
  const art = '   ```````\n  /`\\\n';
  const fenced = discordMessage(art);
  assert.equal(fenced.split('```').length, 3);
  assert.equal(fenced.slice(4,-4).replaceAll('\u200b',''), art);
});
