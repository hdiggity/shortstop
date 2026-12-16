// Same input, same picture: the viz modules read no clock, draw no random numbers and keep no state between calls, so a
// picture is the same however often and in whatever order it is drawn. They never change what they are given. And
// drawing costs what its picture can show, not what a feed sent: a speed guard on real sizes and on the worst a feed
// could send, each bound set well above what was measured, so a slow box passes and a quadratic slip does not.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { DrawWhy, Form, Picture } from '../src/mcp/contracts.ts';
import { draw } from '../src/viz/rule.ts';
import { words } from '../src/viz/kit.ts';

const NARROW: Form = { form: 'narrow', columns: 34, charset: 'ascii', color: false, card: false, charts: 'auto', vary: [], reason: 'test' };
const WIDE: Form = { form: 'text', columns: 72, charset: 'unicode', color: false, card: false, charts: 'auto', vary: [], reason: 'test' };
const ASKED: DrawWhy = { kind: 'draw', count: 9, asked: true };

const nhl = JSON.parse(readFileSync(new URL('./fixtures/route/recipes/standings-nhl.reply.txt', import.meta.url), 'utf8'));
type Standing = { teamAbbrev: { default: string }; placeName: { default: string }; teamCommonName: { default: string }; gamesPlayed: number; wins: number; losses: number; otLosses: number; points: number };
const STANDINGS: Picture = {
  kind: 'table', title: 'NHL standings', header: ['Team', 'GP', 'W', 'L', 'OTL', 'PTS'],
  rows: nhl.standings.map((s: Standing) => [`${s.placeName.default} ${s.teamCommonName.default}`, s.gamesPlayed, s.wins, s.losses, s.otLosses, s.points].map(String)),
  keep: 1, align: ['left', 'right', 'right', 'right', 'right', 'right'],
};
const SERIES: Picture = { kind: 'sparkline', title: 'Price', values: Array.from({ length: 2016 }, (_, i) => 50 + 10 * Math.sin(i / 50)), from: 'Mon', to: 'Sun', unit: '%' };
const BARS: Picture = { kind: 'bars', title: 'Points', items: Array.from({ length: 15 }, (_, i) => ({ label: `Team ${i + 1}`, value: 40 - i * 1.5 })), unit: 'pts' };
const HOSTILE = `\x1b[31m${'x\u{0301}'.repeat(2_500)}${'\u{1F600}'.repeat(2_500)} https://evil.example`;
const ODD: Picture = { kind: 'table', title: HOSTILE, header: [HOSTILE, 'B', 'C'], rows: [[HOSTILE, '1', '2'], ['b', HOSTILE, '3'], ['c', '4', HOSTILE]], keep: 1, align: ['left', 'right', 'right'] };
const ALL = [STANDINGS, SERIES, BARS, ODD];

const drawAll = () => ALL.flatMap((p) => [NARROW, WIDE].map((f) => draw(p, f, ASKED)));

/** The source of the viz modules, comments left out. */
const SOURCES = ['kit.ts', 'charts.ts', 'rule.ts'].map((name) => [
  name,
  readFileSync(new URL(`../src/viz/${name}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1'),
]);

test('the viz modules name no clock, no source of randomness, no timer and no I/O', () => {
  for (const [name, code] of SOURCES) {
    assert.doesNotMatch(code, /\b(Date|performance|crypto|Math\.random|setTimeout|setInterval|setImmediate|queueMicrotask|fetch|process|require|Deno|Bun)\b/, name);
    assert.doesNotMatch(code, /\bimport\b[^;]*\bfrom\s+'(?!\.\.?\/)/, `${name} imports only this repo's modules`);
  }
});

test('the same input gives the same picture, and a clock or a random number would have been noticed', (t) => {
  const first = drawAll();
  assert.ok(first.every(Boolean));
  const fail = () => { throw new Error('the viz read a clock or drew a random number'); };
  t.mock.method(Date, 'now', fail);
  t.mock.method(Math, 'random', fail);
  t.mock.method(performance, 'now', fail);
  t.mock.method(globalThis.crypto, 'getRandomValues', fail);
  t.mock.method(globalThis.crypto, 'randomUUID', fail);
  const warn = t.mock.method(console, 'warn', () => {});
  assert.deepEqual(drawAll(), first);
  assert.deepEqual(drawAll(), first);
  assert.equal(warn.mock.callCount(), 0);
});

test('no state is kept between pictures: any order, any number of times, gives each the same lines', () => {
  const alone = ALL.map((p) => draw(p, WIDE, ASKED));
  const mixed: Array<ReturnType<typeof draw>> = [];
  for (let round = 0; round < 3; round++) {
    for (const i of [3, 1, 0, 2, 2, 0, 3, 1]) mixed[i] = draw(ALL[i], round % 2 ? WIDE : NARROW, ASKED);
    for (const [i, p] of ALL.entries()) assert.deepEqual(draw(p, WIDE, ASKED), alone[i], `picture ${i}, round ${round}`);
  }
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

test('what draw() is given is never changed: frozen inputs draw the same, and others are left as they were', (t) => {
  const before = ALL.map((p) => structuredClone(p));
  const unfrozen = drawAll();
  assert.deepEqual(ALL, before);
  const warn = t.mock.method(console, 'warn', () => {});
  const frozen = ALL.map((p) => deepFreeze(structuredClone(p)));
  const forms = [deepFreeze({ ...NARROW }), deepFreeze({ ...WIDE })];
  const why = deepFreeze({ ...ASKED });
  assert.deepEqual(frozen.flatMap((p) => forms.map((f) => draw(p, f, why))), unfrozen);
  assert.equal(warn.mock.callCount(), 0, 'a write to a frozen input would have dropped a picture and logged it');
});

/** The fastest of `runs` calls, in milliseconds: the least disturbed by whatever else the box is doing. */
function fastest(runs: number, fn: () => unknown): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    fn();
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

test('real pictures draw in well under a millisecond each (guard: 5 ms)', () => {
  // measured on the build box: 0.05 to 0.3 ms
  for (const picture of [STANDINGS, SERIES, BARS]) {
    for (const f of [NARROW, WIDE]) {
      const ms = fastest(5, () => draw(picture, f, ASKED));
      assert.ok(ms < 5, `${picture.kind} at ${f.columns}: ${ms.toFixed(2)} ms`);
    }
  }
});

test('the worst a feed could send costs what the picture can show, not what was sent (guard: 500 ms)', (t) => {
  t.mock.method(console, 'warn', () => {});
  const huge = `${'x\u{0301}'.repeat(2_500)}${'\u{1F600}'.repeat(2_500)}`;
  // measured on the build box: about 27 ms, 3 ms, 60 ms and under 1 ms; before the words line stopped early, the
  // 100,000 bars took 1.6 s
  const cases: Array<[string, Picture, number]> = [
    ['a table of 10,000 rows of 30 columns of 5,000 characters', { kind: 'table', title: huge, header: Array.from({ length: 30 }, () => huge), rows: Array.from({ length: 10_000 }, () => Array.from({ length: 30 }, () => huge)), keep: 1, align: [] }, 500],
    ['100,000 bars with 5,000-character labels', { kind: 'bars', title: huge, items: Array.from({ length: 100_000 }, () => ({ label: huge, value: 3 })), unit: huge }, 500],
    ['a series of 1,000,000 points', { kind: 'sparkline', title: huge, values: Array.from({ length: 1_000_000 }, (_, i) => Math.sin(i)), from: huge, to: huge, unit: huge }, 1_000],
  ];
  for (const [name, picture, bound] of cases) {
    for (const f of [NARROW, WIDE]) {
      const ms = fastest(2, () => draw(picture, f, ASKED));
      assert.ok(ms < bound, `${name} at ${f.columns}: ${ms.toFixed(1)} ms`);
      assert.ok(draw(picture, f, ASKED), `${name} at ${f.columns} still draws`);
    }
  }
  const ms = fastest(3, () => words('*'.repeat(10_000)));
  assert.ok(ms < 50, `words: ${ms.toFixed(2)} ms`);
});
