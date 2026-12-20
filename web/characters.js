export const alphabets = [
  ['upper', 'A–Z'],
  ['lower', 'a–z'],
  ['digits', '0–9'],
  ['lines', 'Lines'],
  ['brackets', 'Brackets'],
  ['punctuation', 'Punctuation'],
  ['symbols', 'Symbols'],
  ['hangul', '한글'],
  ['han', '漢字'],
  ['kana', 'かな · カナ'],
  ['latin', 'Latin +'],
  ['greek', 'Greek'],
  ['cyrillic', 'Cyrillic'],
  ['arabic', 'Arabic'],
  ['hebrew', 'Hebrew'],
  ['thai', 'Thai'],
  ['devanagari', 'Devanagari'],
  ['letters', 'Other scripts'],
  ['geometry', 'Box & blocks'],
  ['braille', 'Braille'],
  ['other', 'Other signs'],
];

export function characterGroup(c) {
  if (c >= '!' && c <= '~') {
    if (c >= 'A' && c <= 'Z') return 'upper';
    if (c >= 'a' && c <= 'z') return 'lower';
    if (c >= '0' && c <= '9') return 'digits';
    if ('\\/|-_'.includes(c)) return 'lines';
    if ('()[]{}<>'.includes(c)) return 'brackets';
    if (/[.,:;!?'"\x60]/.test(c)) return 'punctuation';
    return 'symbols';
  }
  if (/[\p{Z}\p{C}\p{M}\p{Default_Ignorable_Code_Point}]/u.test(c)) return null;
  if (/\p{Script=Hangul}/u.test(c)) return 'hangul';
  if (/\p{Script=Han}/u.test(c)) return 'han';
  if (/[\p{Script=Katakana}\p{Script=Hiragana}]/u.test(c)) return 'kana';
  if (/\p{Script=Latin}/u.test(c)) return 'latin';
  if (/\p{Script=Greek}/u.test(c)) return 'greek';
  if (/\p{Script=Cyrillic}/u.test(c)) return 'cyrillic';
  if (/\p{Script=Arabic}/u.test(c)) return 'arabic';
  if (/\p{Script=Hebrew}/u.test(c)) return 'hebrew';
  if (/\p{Script=Thai}/u.test(c)) return 'thai';
  if (/\p{Script=Devanagari}/u.test(c)) return 'devanagari';
  if (/[\u2500-\u25ff\u{1fb00}-\u{1fbff}\u{1cc00}-\u{1cebf}]/u.test(c)) return 'geometry';
  if (/\p{Script=Braille}/u.test(c)) return 'braille';
  return /\p{L}/u.test(c) ? 'letters' : 'other';
}
