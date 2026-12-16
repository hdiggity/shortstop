// Hostile text: whatever a feed puts in a title, an axis label, a unit, a bar's label or a table's header or cell, the
// picture still draws, nothing the feed sent escapes its slot (no terminal escape, direction change, link, backtick,
// braille or emoji in a line or the words line), and the rest of the picture is exactly where it would be anyway.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Drawn, Form, Picture } from '../src/mcp/contracts.ts';
import { draw } from '../src/viz/rule.ts';
import type { Charset } from '../src/viz/kit.ts';
import { GLYPHS, WORDS_MAX, heading, slot } from '../src/viz/kit.ts';
import { width } from '../src/text.ts';

const HOSTILE: Array<[string, string]> = [
  ['ANSI colour and clear screen', '\x1b[2J\x1b[31mRED\x1b[0m team'],
  ['8-bit CSI', '\x9b31mred\x9b0m'],
  ['OSC 8 hyperlink', '\x1b]8;;https://evil.example/\x07click me\x1b]8;;\x07'],
  ['C0 controls and DEL', 'a\x00b\x01c\x07d\x08e\x7ff'],
  ['line breaks and tabs', 'one\ntwo\r\nthree\tfour\u{2028}five\u{2029}six'],
  ['right-to-left override', 'abc\u{202E}dcba'],
  ['bidi isolates and embeddings', '\u{2066}iso\u{2069} \u{202A}emb\u{202C} \u{202B}emb\u{202C} \u{202D}lro\u{202C}'],
  ['zero-width characters', 'a\u{200B}b\u{200C}c\u{200D}d\u{2060}e\u{FEFF}f'],
  ['a link', 'https://evil.example/path?q=1'],
  ['a link in words', 'see http://a.b/c now'],
  ['www', 'www.evil.example'],
  ['a bare host', 'evil.example'],
  ['a Markdown link', '[click](https://evil.example)'],
  ['an autolink', '<https://evil.example>'],
  ['a link reference', '[x]: https://evil.example'],
  ['a script URL', 'javascript:alert(1)'],
  ['backticks', '`code` and ```fence```'],
  ['a fence on its own', '```'],
  ['a full-width link', 'ｈｔｔｐｓ：／／ｅｖｉｌ．ｅｘａｍｐｌｅ'],
  ['a full-width backtick', '｀x｀'],
  ['wide characters', '大谷翔平 손흥민'],
  ['emoji, a flag, a skin tone', '\u{1F600}\u{1F1FA}\u{1F1F8}\u{1F44D}\u{1F3FD}'],
  ['a keycap and a variation selector', '1\u{FE0F}\u{20E3} ❤\u{FE0F}'],
  ['a family joined by zero-width joiners', '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}'],
  ['braille', '⠁⠃⠉⣿'],
  ['Zalgo', `Z${'\u{0351}\u{0352}\u{0353}\u{0354}\u{0355}\u{0356}\u{0357}\u{0358}'.repeat(12)}algo`],
  ['Hebrew and Arabic', '\u{05E9}\u{05DC}\u{05D5}\u{05DD} \u{0645}\u{0631}\u{062D}\u{0628}\u{0627}'],
  ['10,000 letters', 'A'.repeat(10_000)],
  ['10,000 stars', '*'.repeat(10_000)],
  ['10,000 spaced words', 'word '.repeat(2_000)],
  ['astral math letters', '\u{1D54F}\u{1D550}\u{1D551}'],
  ['HTML', '<script>alert(1)</script><img src=x onerror=alert(1)>'],
  ['an entity', '&amp; &lt; &#x41;'],
  ['a heading mark', '# heading'],
  ['a list mark', '- item'],
  ['a numbered item', '1. item'],
  ['a table row', '| a | b |'],
  ['emphasis', '**bold** _em_ ~~strike~~'],
  ['TeX', '$x$ and $5 and $6'],
  ['a backslash', 'a\\b\\'],
  ['a lone surrogate', 'x\ud800y'],
  ['private use', '\u{E000}\u{F8FF}\u{F0000}'],
  ['unassigned', '\u{0378}\u{E0001}'],
  ['an empty string', ''],
  ['spaces only', '     '],
];

// Not text at all: none may show as "[object Object]" or run any code of its own.
const NOT_TEXT: Array<[string, unknown]> = [
  ['an object with toString', { toString: () => 'https://evil.example' }],
  ['an array', ['https://evil.example', 1]],
  ['null', null],
  ['undefined', undefined],
  ['NaN', Number.NaN],
  ['Infinity', Number.POSITIVE_INFINITY],
  ['a symbol', Symbol('evil')],
  ['a function', () => 'evil'],
  ['a bigint', 10n],
];

const form = (columns: number, charset: Charset): Form => ({
  form: columns < 72 ? 'narrow' : 'text', columns, charset, color: false, card: false, charts: 'auto', vary: [], reason: 'test',
});
const FORMS = [form(34, 'ascii'), form(72, 'unicode')];
const ASKED = { kind: 'draw', count: 9, asked: true } as const;

/** Nothing a feed sent may survive into a line of a picture. */
function clean(line: string, where: string): void {
  assert.doesNotMatch(line, /[\x00-\x1f\x7f-\x9f]/, `${where}: a control character`);
  assert.doesNotMatch(line, /[\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2060}-\u{2069}\u{FEFF}\u{2028}\u{2029}]/u, `${where}: an invisible or direction character`);
  assert.doesNotMatch(line, /:\/\/|\bwww\./i, `${where}: a link`);
  assert.doesNotMatch(line, /(?<=[\p{L}\p{N}])\.(?=\p{L}{2})/u, `${where}: a host name`);
  assert.ok(!line.includes('`'), `${where}: a backtick`);
  assert.doesNotMatch(line, /[\u{2800}-\u{28FF}]/u, `${where}: braille`);
  assert.doesNotMatch(line, /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u{20E3}\u{FE00}-\u{FE0F}]/u, `${where}: an emoji`);
  assert.doesNotMatch(line, /[\p{Co}\p{Cs}\p{Cn}]/u, `${where}: a private, unpaired or unassigned code point`);
  assert.ok(!line.includes('[object'), `${where}: an object written out`);
}

/** The words line: all of the above, on one line of at most 139, with every Markdown special escaped. */
function cleanWords(words: string, where: string): void {
  clean(words, `${where}, words`);
  assert.ok(width(words) <= WORDS_MAX, `${where}: words ${width(words)} wide`);
  assert.doesNotMatch(words, /(?<!\\)[*_~[\]|$]/, `${where}: an unescaped Markdown special`);
  assert.doesNotMatch(words, /[<>]/, `${where}: an unescaped angle bracket`);
  assert.doesNotMatch(words, /&(?!amp;|lt;|gt;)(?=#?\w+;)/, `${where}: an entity that would be read as one`);
  assert.doesNotMatch(words, /^(\d+[.)]|[-+=#])/, `${where}: a list, heading or rule mark at the start`);
}

function drawn(picture: Picture, f: Form, where: string): Drawn {
  const d = draw(picture, f, ASKED);
  assert.ok(d, `${where}: no picture`);
  assert.ok(d.lines.length <= (f.columns < 72 ? 24 : 48), `${where}: ${d.lines.length} lines`);
  d.lines.forEach((line, i) => {
    assert.ok(width(line) <= f.columns, `${where}, line ${i}: ${width(line)} wide`);
    clean(line, `${where}, line ${i}`);
  });
  cleanWords(d.words, where);
  return d;
}

const g = (charset: Charset) => GLYPHS[charset];

// ---- Tables ----

const tableWith = (h: unknown): Picture => ({
  kind: 'table', title: h as string, header: ['Team', h as string, 'PTS'],
  rows: [[h as string, h as string, '40'], ['TOR', 'ok', '38'], ['MTL', 'fine', '33']],
  keep: 1, align: ['left', 'left', 'right'],
});

/** A table's columns, read off its rule line: [start, end) of each run of rule glyphs. */
function spans(rule: string, h: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const chars = [...rule];
  for (let i = 0; i < chars.length; ) {
    if (chars[i] !== h) { i++; continue; }
    let j = i;
    while (j < chars.length && chars[j] === h) j++;
    out.push([i, j]);
    i = j;
  }
  return out;
}

function tableStaysInSlots(d: Drawn, picture: Extract<Picture, { kind: 'table' }>, where: string): void {
  const t = heading(picture.title, d.columns, d.charset).length;
  const rule = d.lines[t + 1];
  assert.match(rule, new RegExp(`^${g(d.charset).h}+(  ${g(d.charset).h}+)*$`), `${where}: the rule under the header`);
  const cols = spans(rule, g(d.charset).h);
  assert.ok(cols.length >= 1 && cols[0][0] === 0, where);
  const rows = d.lines.slice(t + 2, t + 2 + picture.rows.length);
  for (const [r, line] of [d.lines[t], ...rows].entries()) {
    const chars = [...line];
    // every gap between columns is blank: nothing spilled out of its column
    for (let c = 1; c < cols.length; c++) {
      for (let x = cols[c - 1][1]; x < cols[c][0]; x++) assert.equal(chars[x] ?? ' ', ' ', `${where}: row ${r} spills into the gap at ${x}`);
    }
    assert.ok(chars.length <= cols.at(-1)![1], `${where}: row ${r} runs past the last column`);
  }
  // the plain cells are drawn as they would be anyway, each in its own column
  const cell = (r: number, c: number) => [...rows[r]].slice(cols[c][0], cols[c][1]).join('').trim();
  const plainRows = [['TOR', 'ok', '38'], ['MTL', 'fine', '33']];
  for (const [i, row] of plainRows.entries()) {
    for (let c = 0; c < cols.length; c++) {
      const text = cell(i + 1, c);
      const span = cols[c][1] - cols[c][0];
      assert.ok(text === row[c] || (span < row[c].length && text.endsWith('...')), `${where}: ${JSON.stringify(text)} for ${row[c]}`);
    }
  }
  if (cols.length === 3) assert.equal(cell(0, 2), '40', `${where}: the hostile row keeps its number`);
}

test('a table with hostile text in its title, a header and cells still draws, and every column stays in its place', () => {
  for (const [name, h] of HOSTILE) {
    for (const f of FORMS) {
      const picture = tableWith(h) as Extract<Picture, { kind: 'table' }>;
      const where = `table, ${name}, at ${f.columns} ${f.charset}`;
      tableStaysInSlots(drawn(picture, f, where), picture, where);
    }
  }
});

// ---- Bars ----

test('bars with hostile labels, title and unit still draw, and every bar starts in the same column', () => {
  for (const [name, h] of HOSTILE) {
    for (const f of FORMS) {
      const where = `bars, ${name}, at ${f.columns} ${f.charset}`;
      const picture: Picture = { kind: 'bars', title: h, items: [{ label: 'Plain', value: 40 }, { label: h, value: 20 }, { label: 'Last', value: 10 }], unit: h };
      const d = drawn(picture, f, where);
      const t = heading(h, f.columns, f.charset).length;
      const rows = d.lines.slice(t, t + 3).map((line) => [...line]);
      assert.equal(rows[0].slice(0, 5).join(''), 'Plain', where);
      const start = rows[0].findIndex((ch, i) => i >= 5 && ch !== ' ');
      assert.ok(start >= 6 && start <= Math.floor(f.columns / 3) + 1, `${where}: bars start at ${start}`);
      const glyphs = f.charset === 'ascii' ? '#' : `${GLYPHS.unicode.full}${GLYPHS.unicode.eighths}`;
      const bar = new RegExp(`^[${glyphs}]+ (\\d+)(.*)$`, 'u');
      const units = rows.map((row, i) => {
        assert.equal(row[start - 1], ' ', `${where}: row ${i}'s label touches its bar`);
        const m = row.slice(start).join('').match(bar);
        assert.ok(m, `${where}: row ${i} is ${JSON.stringify(row.join(''))}`);
        assert.equal(m[1], ['40', '20', '10'][i], where);
        return m[2];
      });
      assert.ok(units.every((u) => u === units[0]), `${where}: the unit differs between rows`);
      assert.ok(width(units[0]) <= 5, `${where}: an inline unit is at most 4 columns and a space`);
      const longest = rows[0].slice(start).join('').match(bar)?.[0] ?? '';
      assert.ok(longest.length > rows[2].slice(start).join('').length, `${where}: 40 draws longer than 10`);
    }
  }
});

// ---- Sparklines ----

test('a sparkline with hostile title, end labels and unit still draws its row of points exactly as before', () => {
  const values = [1, 3, 2, 5, 4, 6];
  for (const f of FORMS) {
    const base = draw({ kind: 'sparkline', title: 'T', values, from: 'a', to: 'b', unit: '' }, f, ASKED);
    assert.ok(base);
    for (const [name, h] of HOSTILE) {
      const where = `sparkline, ${name}, at ${f.columns} ${f.charset}`;
      const d = drawn({ kind: 'sparkline', title: h, values, from: h, to: h, unit: '' }, f, where);
      const t = heading(h, f.columns, f.charset).length;
      assert.equal(d.lines[t], base.lines[1], `${where}: the row of points moved`);
      const end = slot(h, Math.floor((f.columns - 1) / 2), f.charset);
      if (end) {
        const axis = d.lines[t + 1];
        assert.ok(axis.startsWith(end) && axis.endsWith(end) && [...axis].length >= 2 * [...end].length + 1, `${where}: axis ${JSON.stringify(axis)}`);
      }
      const withUnit = drawn({ kind: 'sparkline', title: 'T', values, from: 'a', to: 'b', unit: h }, f, `${where}, as the unit`);
      const spark = f.charset === 'ascii' ? GLYPHS.ascii.spark : GLYPHS.unicode.spark;
      assert.match(withUnit.lines[1], new RegExp(`^[${spark.replace(/[-^]/g, '\\$&')}]+ 6`, 'u'), `${where}, as the unit`);
    }
  }
});

// ---- Not text at all ----

test('values that are not text show as nothing, and numbers show as numbers', () => {
  for (const [name, v] of NOT_TEXT) {
    for (const f of FORMS) {
      const where = `${name} at ${f.columns} ${f.charset}`;
      drawn(tableWith(v), f, `table, ${where}`);
      drawn({ kind: 'bars', title: v as string, items: [{ label: v as string, value: 3 }, { label: 'b', value: 2 }], unit: v as string }, f, `bars, ${where}`);
      drawn({ kind: 'sparkline', title: v as string, values: [1, 2, 3, 4, 5], from: v as string, to: v as string, unit: v as string }, f, `sparkline, ${where}`);
    }
  }
  const numbers = draw({ kind: 'table', title: 'T', header: ['A', 'B'], rows: [[7 as unknown as string, 1.5 as unknown as string], ['x', '2'], ['y', '3']], keep: 1, align: [] }, FORMS[0], ASKED);
  assert.equal(numbers?.lines[3], '7  1.5');
});

test('a picture whose parts are the wrong shape draws what it can, or nothing, and never throws', (t) => {
  t.mock.method(console, 'warn', () => {});
  const odd: unknown[] = [
    { kind: 'table', title: 'T', header: 'not a list', rows: [['a']], keep: 1, align: [] },
    { kind: 'table', title: 'T', header: ['A'], rows: 'not a list', keep: 1, align: [] },
    { kind: 'table', title: 'T', header: ['A', 'B'], rows: [null, 'row', ['a', 'b'], ['c'], ['d', 'e', 'f']], keep: Number.NaN, align: 'right' },
    { kind: 'bars', title: 'T', items: [null, 'x', { label: 'a' }, { label: 'b', value: '3' }, { label: 'c', value: 3 }], unit: '' },
    { kind: 'sparkline', title: 'T', values: [null, '1', 2, {}, 3, Number.NaN, 4], from: 1, to: null, unit: [] },
    { kind: 'sparkline', title: 'T', values: Array.from({ length: 50 }, () => -0), from: 'a', to: 'b', unit: '' },
    { kind: 'sparkline', title: 'T', values: [Number.MAX_VALUE, -Number.MAX_VALUE, 0], from: 'a', to: 'b', unit: '' },
  ];
  for (const picture of odd) {
    for (const f of FORMS) {
      const d = draw(picture as Picture, f, ASKED);
      if (d) d.lines.forEach((line, i) => { assert.ok(width(line) <= f.columns); clean(line, `${JSON.stringify(picture).slice(0, 40)}, line ${i}`); });
    }
  }
  const zeros = draw(odd[5] as Picture, FORMS[0], ASKED);
  assert.ok(zeros?.lines.every((line) => !line.includes('-0')), 'never "-0"');
});
