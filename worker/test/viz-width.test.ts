// Widths: every chart at every width from 20 to 100 (and 120 and 200) in both charsets keeps every line within its
// columns and its line count within 24 when narrow, 48 when wide; the grid throws rather than draw past an edge; and the
// table, bars and sparkline give way as the plan says when there is not room for everything.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Form, Picture } from '../src/mcp/contracts.ts';
import { NARROW, WIDE } from '../src/mcp/contracts.ts';
import { bars, render, sparkline, table } from '../src/viz/charts.ts';
import { draw } from '../src/viz/rule.ts';
import type { Charset } from '../src/viz/kit.ts';
import { GLYPHS, Grid, VizError, check, linesFor } from '../src/viz/kit.ts';
import { width } from '../src/text.ts';

type Table = Extract<Picture, { kind: 'table' }>;
type Bars = Extract<Picture, { kind: 'bars' }>;
type Spark = Extract<Picture, { kind: 'sparkline' }>;

const CHARSETS: Charset[] = ['ascii', 'unicode'];
const WIDTHS = [...Array.from({ length: 81 }, (_, i) => 20 + i), 120, 200];
const NAMES = ['Carolina Hurricanes', 'Edmonton Oilers', 'New Jersey Devils', 'Minnesota Wild', 'Ottawa Senators', 'Vegas Golden Knights',
  'Colorado Avalanche', 'Florida Panthers', 'Dallas Stars', 'Nashville Predators', 'Utah Mammoth', 'Tampa Bay Lightning', 'Montreal Canadiens',
  'Boston Bruins', 'St. Louis Blues', 'Winnipeg Jets', 'New York Rangers', 'New York Islanders', 'Buffalo Sabres', 'Anaheim Ducks',
  'San Jose Sharks', 'Washington Capitals', 'Seattle Kraken', 'Calgary Flames', 'Philadelphia Flyers', 'Detroit Red Wings',
  'Pittsburgh Penguins', 'Toronto Maple Leafs', 'Los Angeles Kings', 'Vancouver Canucks', 'Chicago Blackhawks', 'Columbus Blue Jackets'];
const standings = (n: number): Table => ({
  kind: 'table', title: 'NHL standings', header: ['Team', 'GP', 'W', 'L', 'OTL', 'PTS'],
  rows: NAMES.slice(0, n).map((name, i) => [name, String(30 + (i % 6)), String(25 - (i >> 1)), String(4 + (i >> 1)), String(i % 8), String(53 - i)]),
  keep: 1, align: ['left', 'right', 'right', 'right', 'right', 'right'],
});
const numbers = (keep: number): Table => ({
  kind: 'table', title: 'Eight numbers', header: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'],
  rows: [Array.from({ length: 8 }, (_, i) => String(10000 + i)), Array.from({ length: 8 }, (_, i) => String(20000 + i))],
  keep, align: Array.from({ length: 8 }, () => 'right' as const),
});
const series = (values: number[], unit = '%'): Spark => ({ kind: 'sparkline', title: 'Price', values, from: 'Dec 9', to: 'Dec 15', unit });
const items = (n: number, label = (i: number) => `Player ${i + 1}`): Bars => ({
  kind: 'bars', title: 'Goals this season', items: Array.from({ length: n }, (_, i) => ({ label: label(i), value: 40 - i })), unit: '',
});

const PICTURES: Array<[string, Picture]> = [
  ['standings, 32 teams', standings(32)],
  ['standings, 3 teams', standings(3)],
  ['eight numbers', numbers(1)],
  ['odds by source', { kind: 'table', title: 'Moneyline, BOS at TOR', header: ['Source', 'BOS', 'TOR'], rows: [['Unibet (Kambi)', '-163', '+140'], ['Kalshi, market', '-163', '+163'], ['Polymarket, market', '-150', '+150']], keep: 1, align: ['left', 'right', 'right'] }],
  ['a week of prices', series(Array.from({ length: 310 }, (_, i) => 33.5 + Math.sin(i / 9)))],
  ['five points', series([1, 2, 3, 4, 5])],
  ['a flat series', series([5, 5, 5, 5, 5])],
  ['below zero', series([-3, 0, 4, -1, 2], 'pts')],
  ['billions', series([1e9, 2.5e9, 3e9], '')],
  ['a long unit', series([1.5, 2.25, 3], 'points per game')],
  ['three bars', items(3)],
  ['fifteen bars', items(15)],
  ['forty bars, long labels', items(40, (i) => `${NAMES[i % 32]} and friends`)],
  ['bars with gaps and negatives', { kind: 'bars', title: 'Plus-minus', items: [{ label: 'A', value: 12.5 }, { label: 'B', value: 0 }, { label: 'C', value: -4 }, { label: 'D', value: Number.NaN }], unit: '' }],
];

test('every chart, at every width from 20 to 200, in both charsets, stays within its columns and its lines', () => {
  for (const [name, picture] of PICTURES) {
    for (const charset of CHARSETS) {
      for (const columns of WIDTHS) {
        const lines = render(picture, columns, charset);
        const where = `${name} at ${columns} ${charset}`;
        assert.ok(lines.length > 0, where);
        assert.ok(lines.length <= linesFor(columns), `${where}: ${lines.length} lines`);
        for (const line of lines) assert.ok(width(line) <= columns, `${where}: ${JSON.stringify(line)}`);
        assert.doesNotThrow(() => check(lines, columns, charset), where);
      }
    }
  }
});

test('narrow is 24 lines at most, wide 48, at the two widths the forms give', () => {
  assert.equal(NARROW, 34);
  assert.equal(WIDE, 72);
  assert.equal(linesFor(NARROW), 24);
  assert.equal(linesFor(WIDE), 48);
  assert.equal(linesFor(71), 24);
  const nhl34 = render(standings(32), NARROW, 'ascii');
  const nhl72 = render(standings(32), WIDE, 'unicode');
  assert.equal(nhl34.length, 24);
  assert.equal(nhl34.at(-1), 'First 20 of 32 rows.');
  assert.equal(nhl72.length, 35, 'title, header, rule and all 32 rows');
  assert.ok(!nhl72.some((line) => line.startsWith('First ')));
});

test('a width a picture cannot be drawn at throws, and draw() gives no picture', () => {
  for (const columns of [19, 201, 34.5, 0, -1, Number.NaN]) {
    assert.throws(() => render(standings(3), columns, 'ascii'), VizError, String(columns));
  }
});

// ---- The grid ----

test('Grid.put draws up to the right edge and throws past it', () => {
  const g = new Grid(10, 2);
  g.put(0, 0, 'abcdefghij');
  g.put(9, 1, 'z');
  assert.deepEqual(g.lines(), ['abcdefghij', '         z']);
  assert.throws(() => g.put(1, 0, 'abcdefghij'), VizError);
  assert.throws(() => g.put(10, 0, 'a'), VizError);
  assert.throws(() => g.put(0, 0, 'abcdefghijk'), VizError);
  // a two-column character that would straddle the right edge
  assert.throws(() => g.put(9, 0, '中'), VizError);
  g.put(8, 1, '中');
  assert.deepEqual(g.lines(), ['abcdefghij', '        中']);
});

test('Grid.put throws past the left, top and bottom edges and on a position that is not a whole number', () => {
  const g = new Grid(10, 2);
  assert.throws(() => g.put(-1, 0, 'a'), VizError);
  assert.throws(() => g.put(0, -1, 'a'), VizError);
  assert.throws(() => g.put(0, 2, 'a'), VizError);
  assert.throws(() => g.put(0.5, 0, 'a'), VizError);
  assert.throws(() => g.put(0, 1.5, 'a'), VizError);
  assert.throws(() => g.put(Number.NaN, 0, 'a'), VizError);
  assert.throws(() => g.put(0, Number.POSITIVE_INFINITY, 'a'), VizError);
  assert.throws(() => g.put(0, 0, 42 as unknown as string), VizError);
  assert.deepEqual(g.lines(), ['', ''], 'nothing was drawn by a put that threw');
});

test('Grid.put refuses controls, invisible characters and pictographs: they belong in slot(), not a cell', () => {
  const g = new Grid(20, 1);
  for (const bad of ['\x1b[31m', 'a\nb', 'a\tb', '\x9b', 'a\u{202E}b', 'a\u{2066}b', 'a\u{200B}b', 'a\u{FEFF}b', 'go \u{1F600}', '\u{1F1FA}\u{1F1F8}', '1\u{20E3}', '\u{E0041}', '\u{E000}']) {
    assert.throws(() => g.put(0, 0, bad), VizError, JSON.stringify(bad));
  }
  assert.deepEqual(g.lines(), ['']);
});

test('Grid: writing over half of a two-column character blanks its other half, so a row never changes width', () => {
  const g = new Grid(6, 3);
  g.put(0, 0, '中');
  g.put(1, 0, 'x');
  g.put(0, 1, '中');
  g.put(0, 1, 'y');
  g.put(2, 1, 'z');
  g.put(0, 2, 'ab中');
  g.put(1, 2, '日');
  assert.deepEqual(g.lines(), [' x', 'y z', 'a日']);
  for (const line of g.lines()) assert.ok(width(line) <= 6);
});

test('Grid: lines are trimmed on the right, every row is there, and a grid is 1 to 200 columns by 0 to 1000 rows', () => {
  const g = new Grid(5, 3);
  g.put(0, 1, 'a  ');
  assert.deepEqual(g.lines(), ['', 'a', '']);
  assert.deepEqual(new Grid(5, 0).lines(), []);
  for (const [columns, rows] of [[0, 1], [201, 1], [1.5, 1], [5, -1], [5, 1001], [5, 0.5]]) {
    assert.throws(() => new Grid(columns, rows), VizError, `${columns} by ${rows}`);
  }
});

// ---- The table gives way ----

const BLUE_JACKETS: Table = {
  kind: 'table', title: 'T', header: ['Team', 'GP', 'W', 'L', 'OTL', 'PTS'],
  rows: [['Columbus Blue Jackets', '35', '14', '17', '4', '32'], ['Boston Bruins', '32', '18', '13', '1', '37']],
  keep: 1, align: ['left', 'right', 'right', 'right', 'right', 'right'],
};

test('a name cut a little beats a lost column: the name gives when that alone fits', () => {
  const t: Table = { kind: 'table', title: 'T', header: ['Team', 'GP', 'PTS'], rows: [['Columbus Blue Jackets Club', '35', '30'], ['Boston', '32', '37']], keep: 1, align: ['left', 'right', 'right'] };
  assert.deepEqual(table(t, NARROW, 'ascii'), [
    'T',
    'Team                       GP  PTS',
    '-------------------------  --  ---',
    'Columbus Blue Jackets...   35   30',
    'Boston                     32   37',
  ]);
});

test('when cutting the name alone would leave too little of it, the last column drops and a note names it', () => {
  assert.deepEqual(table(BLUE_JACKETS, NARROW, 'ascii'), [
    'T',
    'Team               GP   W   L  OTL',
    '-----------------  --  --  --  ---',
    'Columbus Blue...   35  14  17    4',
    'Boston Bruins      32  18  13    1',
    'Not shown at 34 columns: PTS.',
  ]);
  // at 72 nothing gives
  assert.equal(table(BLUE_JACKETS, WIDE, 'ascii')[3], 'Columbus Blue Jackets  35  14  17    4   32');
});

test('the first `keep` columns never drop: with only they left, the text column is cut, down to 4', () => {
  assert.deepEqual(table({ ...BLUE_JACKETS, keep: 6 }, NARROW, 'ascii'), [
    'T',
    'Team          GP   W   L  OTL  PTS',
    '------------  --  --  --  ---  ---',
    'Columbus...   35  14  17    4   32',
    'Boston Br...  32  18  13    1   37',
  ]);
});

test('eight columns that must all show and cannot fit 34: render throws, draw() gives no picture and logs why', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  assert.throws(() => table(numbers(8), NARROW, 'ascii'), (error: unknown) => error instanceof VizError && /kept columns does not fit 34/.test(error.message));
  const form: Form = { form: 'narrow', columns: NARROW, charset: 'ascii', color: false, card: false, charts: 'auto', vary: [], reason: 'test' };
  assert.equal(draw(numbers(8), form, { kind: 'table', count: 2, asked: true }), null);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /^viz: table not drawn: a table of \d+ kept columns does not fit 34$/);
  // with one kept column the same table drops columns from the right instead
  const lines = table(numbers(1), NARROW, 'ascii');
  assert.equal(lines[1], '    A      B      C      D      E');
  assert.equal(lines.at(-1), 'Not shown at 34 columns: F, G, H.');
});

test('the note for many dropped columns names three and counts the rest, so the rows still fit', () => {
  const header = ['Team', ...Array.from({ length: 29 }, (_, i) => `A long statistic name ${i + 1}`)];
  const t: Table = { kind: 'table', title: 'Wide', header, rows: NAMES.map((name) => [name, ...header.slice(1).map((_, i) => String(i))]), keep: 1, align: [] };
  const lines = table(t, NARROW, 'ascii');
  assert.ok(lines.length <= 24);
  const note = lines.slice(lines.findIndex((line) => line.startsWith('Not shown'))).join(' ');
  assert.match(note, /^Not shown at 34 columns: A long statis\.\.\., A long statis\.\.\., A long statis\.\.\. and \d+ more\. First \d+ of 32 rows\.$/);
});

test('rows that do not fit are left off from the end, in the order given, and a note says how many show', () => {
  const lines = render(standings(32), NARROW, 'unicode');
  assert.deepEqual(lines.slice(3, 23).map((line) => line.slice(0, 4)), NAMES.slice(0, 20).map((name) => name.slice(0, 4)));
  assert.equal(lines.at(-1), 'First 20 of 32 rows.');
  const twoLineTitle = render({ ...standings(32), title: 'National Hockey League standings, by points, every team in the league' }, NARROW, 'ascii');
  assert.equal(twoLineTitle.length, 24);
  assert.equal(twoLineTitle.at(-1), 'First 19 of 32 rows.');
});

// ---- Bars give way ----

test('bars: 15 at most, then a note; fewer when narrow lines run out; the label never takes more than a third', () => {
  assert.equal(render(items(15), WIDE, 'unicode').length, 16, 'title and 15 bars');
  const forty = render(items(40), WIDE, 'unicode');
  assert.equal(forty.length, 17);
  assert.equal(forty.at(-1), 'First 15 of 40 shown.');
  const tall: Bars = { ...items(40), title: 'Goals this season, every skater in the league, most first, every game played' };
  const narrow = render(tall, NARROW, 'ascii');
  assert.ok(narrow.length <= 24);
  assert.equal(narrow.at(-1), 'First 15 of 40 shown.');
  const long = render(items(3, () => 'A very long label for one bar'), NARROW, 'ascii');
  assert.equal(long[1].indexOf('#'), Math.floor(NARROW / 3) + 1, 'the label is cut to a third of the width, then one space');
});

test('bars: one scale for every row; a missing value says so; zero and below zero draw no bar, and a note says why', () => {
  assert.deepEqual(render(PICTURES[13][1], NARROW, 'ascii'), [
    'Plus-minus',
    'A ######################## 12.5',
    'B 0.0',
    'C -4.0',
    'D no data',
    'Bars start at zero; a value at or',
    'below zero has none.',
  ]);
  const thin = render({ kind: 'bars', title: 'x', items: [{ label: 'big', value: 1000 }, { label: 'tiny', value: 0.001 }], unit: '' }, WIDE, 'unicode');
  assert.match(thin[2], /^tiny ▏ 0$/, 'a value above zero always shows the thinnest mark');
});

// ---- The sparkline gives way ----

test('a sparkline of 1,000 points ends on the newest, whether it is the highest or the lowest', () => {
  const up = sparkline(series(Array.from({ length: 1000 }, (_, i) => i), ''), NARROW, 'ascii');
  assert.match(up[1], /\^ 999$/);
  const down = sparkline(series(Array.from({ length: 1000 }, (_, i) => 1000 - i), ''), WIDE, 'unicode');
  assert.match(down[1], /▁ 1$/);
  for (const lines of [up, down]) assert.ok(width(lines[1]) <= (lines === up ? NARROW : WIDE));
});

test('a sparkline of one point, of flat values, and with a gap', () => {
  assert.deepEqual(sparkline(series([5], ''), NARROW, 'unicode'), ['Price', '▄▄ 5', 'Dec 9 Dec 15', 'Every point 5.']);
  assert.deepEqual(sparkline(series([5, 5, 5, 5, 5], '%'), NARROW, 'ascii'), ['Price', '.......... 5%', 'Dec 9 Dec 15', 'Every point 5%.']);
  const gap = sparkline(series([1, 2, Number.NaN, 4, 5], ''), NARROW, 'unicode');
  assert.equal(gap[1], '▁▁▃▃  ▆▆██ 5');
  assert.throws(() => sparkline(series([Number.NaN], ''), NARROW, 'ascii'), VizError);
});

test('a unit of up to 4 columns follows each value; a longer one is said once, in a note', () => {
  const short = sparkline(series([1, 2, 3, 4, 5], 'pts'), NARROW, 'ascii');
  assert.match(short[1], / 5 pts$/);
  const long = sparkline(series([1.5, 2.25, 3], 'points per game'), NARROW, 'ascii');
  assert.match(long[1], / 3\.00$/);
  assert.equal(long.at(-1), 'Values in points per game.');
  const barsLong = bars({ ...items(3), unit: 'goals scored' }, NARROW, 'ascii');
  assert.equal(barsLong.at(-1), 'Values in goals scored.');
});

test('glyphs come from the charset asked for', () => {
  const ascii = render(standings(3), WIDE, 'ascii');
  assert.equal(ascii[2][0], GLYPHS.ascii.h);
  const unicode = render(standings(3), WIDE, 'unicode');
  assert.equal(unicode[2][0], GLYPHS.unicode.h);
});
