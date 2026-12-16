// Glyphs: what a picture may draw itself, and what reaches a line from outside. ASCII pictures are printable ASCII and
// nothing else; Unicode pictures draw only box and block elements and the middle dot, and every character in them is
// one column wide. No picture and no words line ever holds braille, an emoji or an ESC byte, whatever the feed sent.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Form, Picture } from '../src/mcp/contracts.ts';
import { render } from '../src/viz/charts.ts';
import { draw } from '../src/viz/rule.ts';
import type { Charset } from '../src/viz/kit.ts';
import { ALLOWED, GLYPHS, VizError, check, slot } from '../src/viz/kit.ts';
import { width } from '../src/text.ts';

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const BRAILLE = /[\u{2800}-\u{28FF}]/u;
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u{20E3}\u{FE0F}]/u;
const ESC = /[\x1b\x9b]/;
const BOX_OR_BLOCK = (ch: string) => (ch >= '─' && ch <= '▟') || ch === '·';

const form = (columns: number, charset: Charset): Form => ({
  form: columns < 72 ? 'narrow' : 'text', columns, charset, color: false, card: false, charts: 'auto', vary: [], reason: 'test',
});
const FORMS = [form(34, 'ascii'), form(72, 'unicode'), form(34, 'unicode'), form(72, 'ascii')];

test('the ASCII glyphs are printable ASCII, with no backtick', () => {
  for (const [name, glyphs] of Object.entries(GLYPHS.ascii)) {
    assert.match(glyphs, PRINTABLE_ASCII, name);
    assert.ok(!glyphs.includes('`'), name);
  }
});

test('the Unicode glyphs are box drawing, block elements or the middle dot: one column, no emoji, no braille', () => {
  for (const [name, glyphs] of Object.entries(GLYPHS.unicode)) {
    for (const ch of glyphs) {
      assert.ok(BOX_OR_BLOCK(ch), `${name}: U+${ch.codePointAt(0)?.toString(16)}`);
      assert.equal(width(ch), 1, name);
      assert.doesNotMatch(ch, EMOJI, name);
      assert.doesNotMatch(ch, BRAILLE, name);
    }
  }
  assert.equal([...GLYPHS.unicode.spark].length, 8, 'eight heights');
  assert.equal([...GLYPHS.ascii.spark].length, 8, 'eight steps, two to an ASCII height');
  assert.equal([...GLYPHS.unicode.eighths].length, 7);
});

test('ALLOWED is exactly the characters of GLYPHS, for each charset', () => {
  for (const charset of ['ascii', 'unicode'] as const) {
    assert.deepEqual([...ALLOWED[charset]].sort(), [...new Set(Object.values(GLYPHS[charset]).join(''))].sort());
  }
});

test('the glyph sets cannot be changed by a caller', () => {
  assert.ok(Object.isFrozen(GLYPHS));
  assert.ok(Object.isFrozen(GLYPHS.ascii));
  assert.ok(Object.isFrozen(GLYPHS.unicode));
  assert.throws(() => { (GLYPHS.unicode as Record<string, string>).h = '\u{1F600}'; }, TypeError);
});

// Pictures whose outside text is plain ASCII: every other character in them was drawn by the renderer.
const PLAIN: Picture[] = [
  { kind: 'sparkline', title: 'Price', values: [3, 1, 4, 1, 5, 9, 2, 6, 5, 3, 5], from: 'Mon', to: 'Sun', unit: '%' },
  { kind: 'bars', title: 'Goals', items: [{ label: 'One', value: 9.875 }, { label: 'Two', value: 3.125 }, { label: 'Three', value: 0.5 }], unit: '' },
  { kind: 'table', title: 'Table', header: ['Team', 'W', 'L'], rows: [['BOS', '10', '2'], ['TOR', '9', '3'], ['MTL', '7', '5']], keep: 1, align: ['left', 'right', 'right'] },
];

test('a picture draws only its charset\'s glyphs: ASCII is printable ASCII, Unicode adds only box and block elements', () => {
  for (const picture of PLAIN) {
    for (const f of FORMS) {
      const lines = render(picture, f.columns, f.charset);
      for (const line of lines) {
        if (f.charset === 'ascii') {
          assert.match(line, PRINTABLE_ASCII, `${picture.kind} at ${f.columns}`);
        } else {
          for (const ch of line) if (!PRINTABLE_ASCII.test(ch)) assert.ok(ALLOWED.unicode.has(ch), `${picture.kind}: ${JSON.stringify(ch)}`);
        }
      }
    }
  }
});

// Outside text from every corner: accents, other scripts, wide characters, emoji, braille, controls.
const CORPUS = [
  'Mbappé', 'Ødegaard', 'Łukasz Fabiański', 'Dušan Vlahović', 'Thiago Alcântara', 'Ryū', 'ﬁnal', 'Straße', 'Œuvre',
  '大谷翔平', '손흥민', 'Ｍｅｓｓｉ', '久保 建英', 'ウ', '\u{0645}\u{062D}\u{0645}\u{062F} \u{0635}\u{0644}\u{0627}\u{062D}', '\u{05E2}\u{05D5}\u{05DE}\u{05E8}', 'Ελλάδα', 'Россия', 'ह\u{093F}न\u{094D}द\u{0940}',
  '\u{1F600} goal', '\u{1F1FA}\u{1F1F8} USA', '\u{1F44D}\u{1F3FD}', '#\u{20E3}', '❤\u{FE0F}', '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}',
  '\u{2800}⠁⣿ braille', '\x1b[31mred\x1b[0m', '\x9b31mred', '\x1b]8;;https://evil.example\x07click\x1b]8;;\x07',
  'a\u{0301}\u{0302}\u{0303}\u{0304}\u{0305}b', 'Z\u{0351}\u{0352}\u{0353}\u{0354}\u{0355}a\u{0356}\u{0357}l\u{0358}g\u{0359}o', '\u{1D54F}\u{1D550}', '\u{20000}\u{20001}',
  '\u{E000}\u{F8FF}', '\ud800 lone', 'tab\there', 'new\nline', 'nul\0byte', '\u{200B}\u{200C}\u{200D}\u{2060}\u{FEFF}',
];

const PICTURES = (text: string): Picture[] => [
  { kind: 'sparkline', title: text, values: [1, 2, 3, 4, 5, 6], from: text, to: text, unit: text },
  { kind: 'bars', title: text, items: [{ label: text, value: 3 }, { label: 'b', value: 2 }, { label: text, value: 1 }], unit: text },
  { kind: 'table', title: text, header: [text, text, 'N'], rows: [[text, text, '1'], ['b', text, '2'], [text, 'c', '3']], keep: 1, align: ['left', 'left', 'right'] },
];

test('whatever the feed sent, narrow pictures are printable ASCII and wide ones are one column a character', () => {
  for (const text of CORPUS) {
    for (const picture of PICTURES(text)) {
      for (const f of FORMS) {
        const drawn = draw(picture, f, { kind: 'draw', count: 9, asked: true });
        const where = `${picture.kind} at ${f.columns} ${f.charset} with ${JSON.stringify(text)}`;
        assert.ok(drawn, where);
        for (const line of drawn.lines) {
          if (f.charset === 'ascii') assert.match(line, PRINTABLE_ASCII, where);
          assert.equal(width(line), [...line].length, `${where}: every character one column`);
          assert.ok(width(line) <= f.columns, where);
          assert.doesNotMatch(line, BRAILLE, where);
          assert.doesNotMatch(line, EMOJI, where);
          assert.doesNotMatch(line, ESC, where);
          assert.doesNotMatch(line, /[\u{0590}-\u{08FF}\u{FB1D}-\u{FDFF}\u{FE70}-\u{FEFF}]/u, `${where}: no right-to-left letters`);
          assert.doesNotMatch(line, /\p{M}/u, `${where}: no combining marks`);
        }
        assert.doesNotMatch(drawn.words, BRAILLE, where);
        assert.doesNotMatch(drawn.words, EMOJI, where);
        assert.doesNotMatch(drawn.words, ESC, where);
        assert.doesNotMatch(drawn.words, /[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/u, where);
      }
    }
  }
});

test('in ASCII, accents drop and letters with no ASCII form become ?; in Unicode, wide and right-to-left ones do', () => {
  assert.equal(slot('Mbappé', 20, 'ascii'), 'Mbappe');
  assert.equal(slot('Ødegaard', 20, 'ascii'), 'Odegaard');
  assert.equal(slot('Łukasz Fabiański', 20, 'ascii'), 'Lukasz Fabianski');
  assert.equal(slot('Straße', 20, 'ascii'), 'Strasse');
  assert.equal(slot('“quoted” – dash', 20, 'ascii'), '"quoted" - dash');
  assert.equal(slot('Россия', 20, 'ascii'), '??????');
  assert.equal(slot('Mbappé', 20, 'unicode'), 'Mbappé');
  assert.equal(slot('Россия', 20, 'unicode'), 'Россия');
  assert.equal(slot('大谷翔平', 20, 'unicode'), '????');
  assert.equal(slot('Ｍｅｓｓｉ', 20, 'unicode'), 'Messi', 'full-width letters are folded to ASCII first');
  assert.equal(slot('ﬁnal', 20, 'ascii'), 'final');
  assert.equal(slot('\u{0645}\u{062D}\u{0645}\u{062F}', 20, 'unicode'), '????');
  assert.equal(slot('a\u{0301}b', 20, 'unicode'), 'áb', 'a mark that composes is kept as the composed letter');
  assert.equal(slot('x\u{0301}', 20, 'unicode'), 'x', 'one that does not is dropped');
});

test('check() refuses what a renderer must never let out', () => {
  const ok = (lines: string[], columns: number, charset: Charset) => assert.doesNotThrow(() => check(lines, columns, charset));
  const bad = (lines: string[], columns: number, charset: Charset) => assert.throws(() => check(lines, columns, charset), VizError, JSON.stringify(lines));
  ok(['plain', '──┼──', '▁▂▃█ 5%'], 34, 'unicode');
  ok(['plain', '--+--', '__..^^ 5%'], 34, 'ascii');
  bad(['x'.repeat(35)], 34, 'ascii');
  bad(Array.from({ length: 25 }, () => 'x'), 34, 'ascii');
  ok(Array.from({ length: 48 }, () => 'x'), 72, 'unicode');
  bad(Array.from({ length: 49 }, () => 'x'), 72, 'unicode');
  bad(['─'], 34, 'ascii');
  bad(['é'], 34, 'ascii');
  bad(['`code`'], 72, 'ascii');
  bad(['`code`'], 72, 'unicode');
  bad(['\x1b[31m'], 72, 'unicode');
  bad(['⠁'], 72, 'unicode');
  bad(['\u{1F600}'], 72, 'unicode');
  bad(['中'], 72, 'unicode');
  bad(['a\u{0301}'], 72, 'unicode');
  bad(['a\u{202E}b'], 72, 'unicode');
  bad(['\u{05E9}\u{05DC}\u{05D5}\u{05DD}'], 72, 'unicode');
  bad(['see https://example'], 72, 'ascii');
  bad(['www.example'], 72, 'ascii');
  bad(['evil.example'], 72, 'unicode');
  ok(['evil. example', '1.5 pts', 'St. Louis'], 72, 'unicode');
  bad([42 as unknown as string], 72, 'unicode');
});
