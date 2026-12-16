// The words line: one line after a picture that says it in words, for a reader who cannot see the picture or a model
// that reads the words. It is cleaned like any outside text, escaped for Markdown, and at most 139 characters; an escape
// is never cut in half; and it is the same at every width and in either charset.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Form, Picture } from '../src/mcp/contracts.ts';
import { wordsOf } from '../src/viz/charts.ts';
import { draw } from '../src/viz/rule.ts';
import { WORDS_MAX, words } from '../src/viz/kit.ts';
import { width } from '../src/text.ts';

const form = (columns: number, charset: 'ascii' | 'unicode'): Form => ({
  form: columns < 72 ? 'narrow' : 'text', columns, charset, color: false, card: false, charts: 'auto', vary: [], reason: 'test',
});
const ASKED = { kind: 'draw', count: 9, asked: true } as const;

test('every Markdown special is escaped, so the line cannot open a link, emphasis, a table cell, math or a tag', () => {
  assert.equal(
    words('1. a *b* [c](https://x.example/y) `code` <b>&amp; $5 | ~x~ _u_ \\'),
    "1\\. a \\*b\\* \\[c\\]((link removed) 'code' &lt;b&gt;&amp;amp; \\$5 \\| \\~x\\~ \\_u\\_ \\\\",
  );
  assert.equal(words('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
  assert.equal(words('&lt; & &#65; &x'), '&amp;lt; & &amp;#65; &x');
});

test('a list, heading or rule mark at the start is escaped', () => {
  assert.equal(words('- item'), '\\- item');
  assert.equal(words('+ item'), '\\+ item');
  assert.equal(words('= rule'), '\\= rule');
  assert.equal(words('# heading'), '\\# heading');
  assert.equal(words('1. first'), '1\\. first');
  assert.equal(words('10) tenth'), '10\\) tenth');
  assert.equal(words('a - b # c 1. d'), 'a - b # c 1. d', 'only at the start');
});

test('one line: breaks, tabs and runs of space are one space, and the ends are trimmed', () => {
  assert.equal(words('a\nb\r\nc\td'), 'a b c d');
  assert.equal(words('a\u{2028}b\u{2029}c\u{85}d'), 'a b c d');
  assert.equal(words('   spaced     out   '), 'spaced out');
});

test('nothing a feed sent reaches the line: escapes, controls, direction marks, links and code fences go', () => {
  assert.equal(words('\x1b[31mred\x1b[0m \x9b1mbold'), 'red bold');
  assert.equal(words('\x1b]8;;https://evil.example\x07click\x1b]8;;\x07'), 'click');
  assert.equal(words('a\u{202E}b\u{2066}c\u{2069}d\u{200B}e\u{FEFF}f'), 'abcdef');
  assert.equal(words('see https://evil.example/x now'), 'see (link removed) now');
  assert.equal(words('www.evil.example'), '(link removed)');
  assert.equal(words('evil.example'), 'evil. example');
  assert.equal(words('\u{FF48}\u{FF54}\u{FF54}\u{FF50}\u{FF53}\u{FF1A}\u{FF0F}\u{FF0F}evil'), '(link removed)', 'a full-width link too');
  assert.equal(words('```js\nalert(1)\n```'), "'''js alert(1) '''");
  assert.equal(words('go \u{1F600}\u{1F1FA}\u{1F1F8}!'), 'go !');
  assert.equal(words('\u{2801}\u{2803} braille'), 'braille');
});

test('at most 139 characters, cut with "..." before escaping, so an escape is never cut in half', () => {
  assert.equal(WORDS_MAX, 139);
  const long = words('x'.repeat(10_000));
  assert.equal(long, `${'x'.repeat(136)}...`);
  const stars = words('*'.repeat(500));
  assert.equal(stars, `${'\\*'.repeat(68)}...`);
  const tags = words('<'.repeat(500));
  assert.equal(tags, `${'&lt;'.repeat(34)}...`);
  const wide = words('\u{5927}'.repeat(100));
  assert.equal(width(wide), 139);
  assert.ok(wide.endsWith('...'));
  for (const text of ['ab*'.repeat(200), '[x]'.repeat(200), 'a&b;'.repeat(200), '$'.repeat(300), `${'word '.repeat(60)}*`]) {
    const line = words(text);
    assert.ok(width(line) <= WORDS_MAX, `${text.slice(0, 6)}: ${width(line)}`);
    assert.ok(width(line) >= WORDS_MAX - 6, `${text.slice(0, 6)}: as much as fits, not much less (${width(line)})`);
    assert.doesNotMatch(line, /(?<!\\)\\\.\.\.$/, 'no lone backslash before the cut');
  }
});

test('nothing, or what is not text, is an empty line', () => {
  assert.equal(words(''), '');
  assert.equal(words('   '), '');
  assert.equal(words(null as unknown as string), '');
  assert.equal(words({ toString: () => 'x' } as unknown as string), '');
});

const SPARK: Picture = { kind: 'sparkline', title: 'Price', values: [1, 2, 3, 4, 5, 6], from: 'Dec 9', to: 'Dec 15', unit: '%' };
const BARS: Picture = { kind: 'bars', title: 'Goals', items: [{ label: 'Haaland', value: 14 }, { label: 'Salah', value: 11 }, { label: 'Mbapp\u{E9}', value: 9 }], unit: '' };
const TABLE: Picture = { kind: 'table', title: 'Standings', header: ['TEAM', 'GP', 'PTS'], rows: [['BOS', '30', '40'], ['TOR', '31', '38'], ['MTL', '30', '33']], keep: 1, align: ['left', 'right', 'right'] };

test('each chart says what a reader of it would take from it', () => {
  assert.equal(wordsOf(SPARK), 'Price: 6 points from Dec 9 to Dec 15; first 1%, low 1%, high 6%, last 6%.');
  assert.equal(wordsOf(BARS), 'Goals: Haaland 14, Salah 11, Mbapp\u{E9} 9.');
  assert.equal(wordsOf(TABLE), 'Standings, 3 rows: BOS: GP 30, PTS 40; TOR: GP 31, PTS 38; MTL: GP 30, PTS 33.');
  assert.equal(
    wordsOf({ kind: 'sparkline', title: 'Points', values: [1.5, Number.NaN, 2.25, 3], from: '', to: '', unit: 'points per game' }),
    'Points: 3 points; first 1.50, low 1.50, high 3.00, last 3.00 (points per game).',
  );
  assert.equal(
    wordsOf({ kind: 'bars', title: '', items: [{ label: 'A', value: 2 }, { label: '', value: Number.NaN }], unit: 'pts' }),
    'Bars: A 2 pts, - no data.',
  );
  assert.equal(
    wordsOf({ kind: 'table', title: '', header: ['TEAM', 'NOTE'], rows: [['BOS', ''], ['', 'x']], keep: 1, align: [] }),
    'A table, 2 rows: BOS; -: NOTE x.',
  );
});

test('a long picture\'s words stop at what fits, and say how many there are in all', () => {
  const big: Picture = { ...TABLE, rows: Array.from({ length: 300 }, (_, i) => [`T${i}`, String(i), String(300 - i)]) } as Picture;
  const line = words(wordsOf(big));
  assert.ok(line.startsWith('Standings, 300 rows: T0: GP 0, PTS 300; T1: GP 1, PTS 299;'));
  assert.ok(line.endsWith('...'));
  assert.ok(width(line) <= WORDS_MAX);
});

test('the words are the same at every width and in either charset, and escaped once', () => {
  for (const picture of [SPARK, BARS, TABLE]) {
    const all = [form(34, 'ascii'), form(34, 'unicode'), form(72, 'unicode'), form(72, 'ascii'), form(120, 'unicode')]
      .map((f) => draw(picture, f, ASKED)?.words);
    assert.ok(all.every((w) => w === all[0]), `${picture.kind}: ${JSON.stringify(all)}`);
    assert.equal(all[0], words(wordsOf(picture)));
  }
  const special = draw({ ...TABLE, title: 'A_B *C* [D]' } as Picture, form(34, 'ascii'), ASKED);
  assert.ok(special?.words.startsWith('A\\_B \\*C\\* \\[D\\], 3 rows:'), special?.words);
});

test('the words keep the letters an ASCII picture had to drop', () => {
  const drawn = draw(BARS, form(34, 'ascii'), ASKED);
  assert.ok(drawn?.lines.some((line) => line.startsWith('Mbappe ')));
  assert.ok(drawn?.words.includes('Mbapp\u{E9} 9'));
});
