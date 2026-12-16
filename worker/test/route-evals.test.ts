// Tuning sets and the separately written held-out questions, unchanged: type and tool choice scored separately.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify, plan } from '../src/route/router.ts';
import { load, NOW, registryFixture } from './route-fixtures.ts';

interface Row { q: string; type: string; route?: string }
const registry = registryFixture();

for (const [file, count, minimum] of [['tool-design-100', 100, 92], ['betting-58', 58, 52]] as const) {
  test(`${file}: at least ${minimum}/${count} exact question types`, () => {
    const rows = load<Row[]>(`route/${file}.json`);
    assert.equal(rows.length, count);
    const misses = rows.filter((r) => classify(r.q).type !== r.type);
    assert.ok(count - misses.length >= minimum, JSON.stringify(misses.map((r) => ({ ...r, got: classify(r.q).type }))));
  });
}

test('held-out: at least 51/60 types and 54/60 routes, without changing the labels', () => {
  const rows = load<Row[]>('route/heldout-60.json');
  assert.equal(rows.length, 60);
  const answers = rows.map((r) => ({ row: r, got: plan(r.q, { prefs: null, registry, teams: [], now: NOW }) }));
  const types = answers.filter(({ row, got }) => row.type === got.type || (row.type === 'odds' && got.type === 'markets'));
  const routes = answers.filter(({ row, got }) => row.route === got.tool);
  assert.ok(types.length >= 51, JSON.stringify(answers.filter((a) => !types.includes(a))));
  assert.ok(routes.length >= 54, JSON.stringify(answers.filter((a) => !routes.includes(a))));
});

test('narrow rules take precedence over broad game words, futures never become a favourite game', () => {
  for (const [q, type] of [
    ['when did the Cubs last win the World Series', 'history'],
    ['who won the Stanley Cup in 1994', 'history'],
    ['how many goals does Connor McDavid have this season', 'stats'],
    ['will the wind hit the total', 'venue'],
    ['who won the Big Bash game today', 'live'],
    ['which Bundesliga teams have gone over 2.5 most this season', 'stats'],
    ['how many games have the Dodgers finished under the total this year', 'stats'],
  ]) assert.equal(classify(q).type, type, q);
  assert.equal(classify('show me the Bruins game').kind, 'follow');
  assert.equal(classify('Bruins odds movement since yesterday').movement, true);
  assert.equal(classify('Super Bowl odds').futures, true);
});
