// Pictures in an answer, drawn from real recordings: the NHL and Premier League standings as the recipes read them, a
// moneyline compared across sources, and a week of a market's price. A picture goes in a ```text code block and its words
// line goes after it; nothing in the picture can end the block early. Two sources are a sentence, not a table; a card,
// and a form with no width, carry no picture at all.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { DrawWhy, Drawn, Form, Picture } from '../src/mcp/contracts.ts';
import { PLAIN_FORM } from '../src/mcp/contracts.ts';
import { draw } from '../src/viz/rule.ts';
import { width } from '../src/text.ts';

const FIXTURES = new URL('./fixtures/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, FIXTURES), 'utf8');

const NARROW: Form = { form: 'narrow', columns: 34, charset: 'ascii', color: false, card: false, charts: 'auto', vary: [], reason: 'test' };
const WIDE: Form = { form: 'text', columns: 72, charset: 'unicode', color: false, card: false, charts: 'auto', vary: [], reason: 'test' };

/** A value at a dotted path; `a[].b` reads `b` from every item of the list at `a`. */
function at(value: unknown, dotted: string): unknown {
  let here: unknown = value;
  for (const key of dotted.split('.')) {
    if (here === null || typeof here !== 'object') return undefined;
    here = (here as Record<string, unknown>)[key];
  }
  return here;
}
function rowsAt(reply: unknown, dotted: string): unknown[] {
  const [list, rest] = dotted.split('[].');
  const outer = at(reply, list);
  if (rest === undefined) return Array.isArray(outer) ? outer : [];
  return Array.isArray(outer) ? outer.flatMap((item) => rowsAt(item, rest)) : [];
}

/** A standings table as a recipe describes it: its columns' labels and paths, read from the recorded reply. */
function recipeTable(name: string, title: string): Extract<Picture, { kind: 'table' }> {
  const note = JSON.parse(read(`route/recipes/${name}.note.json`));
  const reply = JSON.parse(read(`route/recipes/${name}.reply.txt`));
  const columns: Array<{ label: string; path: string }> = note.recipe.columns;
  return {
    kind: 'table', title,
    header: columns.map((c) => c.label),
    rows: rowsAt(reply, note.recipe.rows).map((row) => columns.map((c) => String(at(row, c.path) ?? ''))),
    keep: 1,
    align: columns.map((_, i) => (i === 0 ? 'left' : 'right')),
  };
}

/** As an answer carries a picture: a ```text block, then the words line. */
const answer = (d: Drawn) => `\`\`\`text\n${d.lines.join('\n')}\n\`\`\`\n${d.words}`;

function fenced(d: Drawn): void {
  const lines = answer(d).split('\n');
  assert.equal(lines[0], '```text');
  assert.equal(lines.filter((line) => /^\s{0,3}(`{3,}|~{3,})/.test(line)).length, 2, 'exactly two fence lines: the open and the close');
  assert.equal(lines.at(-2), '```');
  assert.equal(lines.at(-1), d.words, 'the words line comes after the block');
  assert.ok(!d.lines.join('').includes('`'), 'no backtick in the picture at all');
  assert.ok(!d.words.includes('\n'));
}

const NHL = recipeTable('standings-nhl', 'NHL standings');
const EPL = recipeTable('standings-premier-league', 'Premier League table');
const why = (kind: DrawWhy['kind'], count: number): DrawWhy => ({ kind, count, asked: false });

test('the NHL standings, read as the recipe reads them, at 34 ASCII and 72 Unicode', () => {
  assert.equal(NHL.rows.length, 32);
  const narrow = draw(NHL, NARROW, why('table', 32));
  assert.ok(narrow);
  fenced(narrow);
  assert.deepEqual(narrow.lines.slice(0, 4), [
    'NHL standings',
    'TEAM  GP   W   L  OTL  PTS',
    '----  --  --  --  ---  ---',
    'CAR   32  25   4    3   53',
  ]);
  assert.equal(narrow.lines.length, 24);
  assert.equal(narrow.lines.at(-1), 'First 20 of 32 rows.');
  assert.ok(narrow.words.startsWith('NHL standings, 32 rows: CAR: GP 32, W 25, L 4, OTL 3, PTS 53; '));

  const wide = draw(NHL, WIDE, why('table', 32));
  assert.ok(wide);
  fenced(wide);
  assert.equal(wide.lines[2], '\u{2500}'.repeat(4) + '  ' + ['\u{2500}'.repeat(2), '\u{2500}'.repeat(2), '\u{2500}'.repeat(2), '\u{2500}'.repeat(3), '\u{2500}'.repeat(3)].join('  '));
  assert.equal(wide.lines.length, 35, 'every team');
  assert.equal(wide.words, narrow.words);
});

test('the Premier League table by club code keeps every column at 34; by full name the last one gives way', () => {
  assert.equal(EPL.rows.length, 20);
  const codes = draw(EPL, NARROW, why('table', 20));
  assert.ok(codes);
  fenced(codes);
  assert.deepEqual(codes.lines.slice(1, 4), [
    'TEAM   P   W  D   L   GD  PTS',
    '----  --  --  -  --  ---  ---',
    'ARS   15  10  4   1   13   34',
  ]);
  assert.equal(codes.lines.at(-1), 'CRY   15   3  2  10  -16   11', 'all 20 clubs, and no note');

  // The recipe's TEAM column is the club code. With full names, 34 columns cannot hold PTS as well: it is the last
  // column, so it is the one that drops, and the note says so. A caller that must keep it puts it first (keep).
  const reply = JSON.parse(read('route/recipes/standings-premier-league.reply.txt'));
  const names = { ...EPL, rows: reply.tables[0].entries.map((e: { team: { name: string } }, i: number) => [e.team.name, ...EPL.rows[i].slice(1)]) };
  const cut = draw(names, NARROW, why('table', 20));
  assert.ok(cut);
  assert.equal(cut.lines[1], 'TEAM             P   W  D   L   GD');
  assert.equal(cut.lines.at(-1), 'Not shown at 34 columns: PTS.');
  assert.ok(cut.lines.every((line) => width(line) <= 34));
  const wideNames = draw(names, WIDE, why('table', 20));
  assert.ok(wideNames?.lines[1].endsWith('PTS'), 'at 72 every column shows');
});

const ODDS = (sources: number): Picture => ({
  kind: 'table', title: 'Moneyline, BOS at TOR', header: ['SOURCE', 'BOS', 'TOR'],
  rows: [['Unibet (Kambi)', '-163', '+140'], ['Kalshi, market', '-163', '+163'], ['Polymarket, market', '-150', '+150']].slice(0, sources),
  keep: 1, align: ['left', 'right', 'right'],
});

test('a moneyline from three sources is a table; from two it is a sentence, and no picture is drawn', () => {
  const three = draw(ODDS(3), NARROW, why('compare', 3));
  assert.ok(three);
  fenced(three);
  assert.deepEqual(three.lines, [
    'Moneyline, BOS at TOR',
    'SOURCE               BOS   TOR',
    '------------------  ----  ----',
    'Unibet (Kambi)      -163  +140',
    'Kalshi, market      -163  +163',
    'Polymarket, market  -150  +150',
  ]);
  assert.equal(draw(ODDS(2), NARROW, why('compare', 2)), null);
  assert.equal(draw(ODDS(2), WIDE, why('table', 2)), null);
  assert.equal(draw(ODDS(3), WIDE, why('compare', 3))?.lines.length, 6);
});

// The recording is cut at 12,000 bytes, so prices are read from its complete entries only. A price is a share of a
// dollar to three places; a picture shows two decimals at most, so it is drawn as a percentage, as a caller should.
const PRICES = [...read('odds/polymarket-price-history-1w.reply.txt').matchAll(/\{"timestamp":(\d+),"price":([0-9.]+)\}/g)].map((m) => Number(m[2]));
const HISTORY: Picture = { kind: 'sparkline', title: 'Market price, one week', values: PRICES.map((p) => p * 100), from: 'Dec 9', to: 'Dec 15', unit: '%' };

test('a week of a market\'s price, from the recording, ends on its newest price', () => {
  assert.equal(PRICES.length, 310);
  const narrow = draw(HISTORY, NARROW, why('series', PRICES.length));
  assert.ok(narrow);
  fenced(narrow);
  assert.deepEqual(narrow.lines, [
    'Market price, one week',
    '..._-.....-^^.....__.._.._-. 34.0%',
    'Dec 9                 Dec 15',
    'Scale 31.5% to 39.0%, not from',
    'zero.',
    'Marks _ . - ^ run low to high.',
  ]);
  const wide = draw(HISTORY, WIDE, why('series', PRICES.length));
  assert.ok(wide);
  fenced(wide);
  assert.ok(wide.lines[1].endsWith(' 34.0%'));
  assert.equal(width(wide.lines[1]), 72);
  assert.equal(wide.lines[3], 'Scale 31.5% to 39.0%, not from zero.');
  assert.equal(wide.words, 'Market price, one week: 310 points from Dec 9 to Dec 15; first 33.5%, low 31.5%, high 39.0%, last 34.0%.');
  // the same prices as shares of a dollar show two decimals
  assert.ok(draw({ ...HISTORY, values: PRICES, unit: '' } as Picture, WIDE, why('series', 310))?.lines[1].endsWith(' 0.34'));
});

test('a card carries the picture itself, so the answer draws none; neither does a form with no width', () => {
  const card: Form = { ...WIDE, card: true };
  assert.equal(draw(NHL, card, why('table', 32)), null);
  assert.equal(draw(NHL, { ...WIDE, form: 'md', columns: 0 }, why('table', 32)), null);
  assert.equal(draw(NHL, { ...WIDE, form: 'line', columns: 0 }, { kind: 'table', count: 32, asked: true }), null);
  assert.equal(draw(NHL, { ...WIDE, form: 'json', columns: 0 }, { kind: 'table', count: 32, asked: true }), null);
  assert.equal(draw(NHL, { ...WIDE, charts: 'off' }, { kind: 'table', count: 32, asked: true }), null);
});

test('with no form of its own, an answer draws as the plain form says: 72 columns of Unicode', () => {
  const d = draw(NHL, PLAIN_FORM, why('table', 32));
  assert.ok(d);
  assert.equal(d.columns, 72);
  assert.equal(d.charset, 'unicode');
  assert.deepEqual(d.lines, draw(NHL, WIDE, why('table', 32))?.lines);
});
