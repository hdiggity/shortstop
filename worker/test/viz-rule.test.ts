// The picture rule (worker/src/viz/rule.ts): decide() at every threshold, with charts off and always, under a card,
// and in the line, json and md forms; draw() gives null whenever decide() says no, counts no more than the picture
// holds, and otherwise draws at the form's width and charset.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AnswerKind, DrawWhy, Form, FormName, Picture } from '../src/mcp/contracts.ts';
import { PLAIN_FORM } from '../src/mcp/contracts.ts';
import { decide, draw } from '../src/viz/rule.ts';

const form = (over: Partial<Form> = {}): Form => ({
  form: 'narrow', columns: 34, charset: 'ascii', color: false, card: false, charts: 'auto', vary: [], reason: 'test', ...over,
});
const why = (kind: AnswerKind, count: number, asked = false): DrawWhy => ({ kind, count, asked });

const ROWS = (n: number) => Array.from({ length: n }, (_, i) => [`T${i}`, String(30 - i)]);
const table = (n: number): Picture => ({ kind: 'table', title: 'Standings', header: ['TEAM', 'PTS'], rows: ROWS(n), keep: 1, align: ['left', 'right'] });
const series = (n: number): Picture => ({ kind: 'sparkline', title: 'Price', values: Array.from({ length: n }, (_, i) => 50 + (i % 4)), from: 'a', to: 'b', unit: '%' });
const compare = (n: number): Picture => ({ kind: 'bars', title: 'Goals', items: Array.from({ length: n }, (_, i) => ({ label: `P${i}`, value: i + 1 })), unit: '' });

test('each kind draws from its threshold up, and not one below it', () => {
  const steps: Array<[AnswerKind, number]> = [['series', 5], ['compare', 3], ['table', 3], ['draw', 4]];
  for (const [kind, least] of steps) {
    assert.equal(decide(why(kind, least - 1), form()), false, `${kind} at ${least - 1}`);
    assert.equal(decide(why(kind, least), form()), true, `${kind} at ${least}`);
    assert.equal(decide(why(kind, least + 50), form()), true, `${kind} well past ${least}`);
    assert.equal(decide(why(kind, 0), form()), false, `${kind} at 0`);
  }
});

test('charts: always lowers every threshold to 2, and no further', () => {
  for (const kind of ['series', 'compare', 'table', 'draw'] as const) {
    assert.equal(decide(why(kind, 1), form({ charts: 'always' })), false, `${kind} at 1`);
    assert.equal(decide(why(kind, 2), form({ charts: 'always' })), true, `${kind} at 2`);
  }
});

test('a live game and positions draw at any count; one fact, a short list and a finished game only when asked', () => {
  for (const kind of ['live-game', 'positions'] as const) {
    assert.equal(decide(why(kind, 0), form()), true, kind);
    assert.equal(decide(why(kind, 1), form()), true, kind);
  }
  for (const kind of ['fact', 'list', 'final'] as const) {
    assert.equal(decide(why(kind, 40), form()), false, `${kind}, not asked`);
    assert.equal(decide(why(kind, 40), form({ charts: 'always' })), false, `${kind} under always`);
    assert.equal(decide(why(kind, 1, true), form()), true, `${kind}, asked`);
  }
});

test('asked draws below every threshold', () => {
  for (const kind of ['series', 'compare', 'table', 'draw'] as const) assert.equal(decide(why(kind, 1, true), form()), true, kind);
});

test('charts off, a card, and the line and json forms never draw, asked or not', () => {
  const never: Form[] = [form({ charts: 'off' }), form({ card: true }), form({ form: 'line', columns: 0 }), form({ form: 'json', columns: 0 })];
  for (const f of never) {
    for (const kind of ['live-game', 'positions', 'series', 'compare', 'table', 'draw', 'fact'] as const) {
      assert.equal(decide(why(kind, 99), f), false, `${kind} in ${f.form}, charts ${f.charts}, card ${f.card}`);
      assert.equal(decide(why(kind, 99, true), f), false, `${kind} asked in ${f.form}, charts ${f.charts}, card ${f.card}`);
    }
  }
  // a card wins over charts: always too
  assert.equal(decide(why('table', 30, true), form({ card: true, charts: 'always' })), false);
});

test('the md, narrow and text forms follow the thresholds', () => {
  for (const name of ['md', 'narrow', 'text'] as const satisfies readonly FormName[]) {
    assert.equal(decide(why('table', 3), form({ form: name })), true, name);
    assert.equal(decide(why('table', 2), form({ form: name })), false, name);
  }
});

test('a count that is not a whole number at or above zero counts as what it rounds down to, or zero', () => {
  assert.equal(decide(why('table', 3.9), form()), true);
  assert.equal(decide(why('table', 2.99), form()), false);
  assert.equal(decide(why('table', -5), form()), false);
  assert.equal(decide(why('table', Number.NaN), form()), false);
  assert.equal(decide(why('table', Number.POSITIVE_INFINITY), form()), false);
  assert.equal(decide({ kind: 'table', count: '9', asked: false } as unknown as DrawWhy, form()), false);
});

test('only asked: true counts as asked, and a kind the rule does not know never draws', () => {
  assert.equal(decide({ kind: 'fact', count: 1, asked: 'yes' } as unknown as DrawWhy, form()), false);
  assert.equal(decide({ kind: 'fact', count: 1, asked: 1 } as unknown as DrawWhy, form()), false);
  assert.equal(decide({ kind: 'bracket', count: 99, asked: false } as unknown as DrawWhy, form()), false);
  assert.equal(decide({ kind: 'toString', count: 99, asked: false } as unknown as DrawWhy, form()), false);
  assert.equal(decide(null as unknown as DrawWhy, form()), false);
  assert.equal(decide(why('table', 9), null as unknown as Form), false);
});

test('draw() is null exactly when decide() says no', () => {
  const cases: Array<[Picture, DrawWhy, Form]> = [
    [table(3), why('table', 3), form()],
    [table(2), why('table', 2), form()],
    [table(2), why('table', 2), form({ charts: 'always' })],
    [table(1), why('table', 1, true), form()],
    [table(9), why('table', 9), form({ card: true })],
    [table(9), why('table', 9), form({ charts: 'off' })],
    [series(5), why('series', 5), form()],
    [series(4), why('series', 4), form()],
    [compare(3), why('compare', 3), form()],
    [compare(2), why('compare', 2), form()],
  ];
  for (const [p, w, f] of cases) {
    const drawn = draw(p, f, w);
    assert.equal(drawn !== null, decide(w, f), `${p.kind} with count ${w.count}, charts ${f.charts}, card ${f.card}`);
  }
});

test('draw() counts no more than the picture holds', () => {
  // the caller says 30 rows, the table holds 2: two rows are one sentence, not a table
  assert.equal(draw(table(2), form(), why('table', 30)), null);
  // the caller says 9 points, the series holds 4 numbers and a gap
  assert.equal(draw({ ...series(4), values: [1, 2, Number.NaN, 3, 4] } as Picture, form(), why('series', 9)), null);
  // bars count only things that have a value
  const two = { kind: 'bars', title: 'x', items: [{ label: 'a', value: 1 }, { label: 'b', value: 2 }, { label: 'c', value: Number.NaN }], unit: '' } as Picture;
  assert.equal(draw(two, form(), why('compare', 3)), null);
  // fewer counted than held: the caller's count stands
  assert.equal(draw(table(9), form(), why('table', 2)), null);
});

test('draw() gives nothing for an empty picture, even when asked', () => {
  assert.equal(draw(table(0), form(), why('table', 0, true)), null);
  assert.equal(draw(series(0), form(), why('series', 0, true)), null);
  assert.equal(draw(compare(0), form(), why('compare', 0, true)), null);
  assert.equal(draw({ kind: 'table', title: 'x', header: [], rows: ROWS(5), keep: 1, align: [] }, form(), why('table', 5, true)), null);
  assert.equal(draw({ kind: 'pie' } as unknown as Picture, form(), why('table', 5, true)), null);
  assert.equal(draw(null as unknown as Picture, form(), why('table', 5, true)), null);
});

test('draw() draws at the form\'s width and charset, and needs a width to draw at', () => {
  const narrow = draw(table(5), form(), why('table', 5));
  assert.ok(narrow);
  assert.equal(narrow.columns, 34);
  assert.equal(narrow.charset, 'ascii');
  const wide = draw(table(5), form({ form: 'text', columns: 72, charset: 'unicode' }), why('table', 5));
  assert.ok(wide);
  assert.equal(wide.columns, 72);
  assert.equal(wide.charset, 'unicode');
  assert.ok(wide.lines.some((line) => line.includes('─')), 'the Unicode rule');
  // the bare context's form (contracts.ts PLAIN_FORM): 72 columns of Unicode
  const plain = draw(table(5), PLAIN_FORM, why('table', 5));
  assert.equal(plain?.columns, 72);
  // md says yes, but its form carries no width (0), so nothing is drawn
  assert.equal(decide(why('table', 5), form({ form: 'md', columns: 0 })), true);
  assert.equal(draw(table(5), form({ form: 'md', columns: 0 }), why('table', 5)), null);
  for (const columns of [-34, 0, 19, 34.5, 201, Number.NaN]) assert.equal(draw(table(5), form({ columns }), why('table', 5)), null, String(columns));
  // a charset the form does not name is drawn in ASCII, which every font shows
  const unclear = draw(table(5), form({ charset: 'ebcdic' as 'ascii' }), why('table', 5));
  assert.equal(unclear?.charset, 'ascii');
});
