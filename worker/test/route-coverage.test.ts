// Every type/sport has either one callable, relevant endpoint or an explicit cannot. The request path builds one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QUESTION_TYPES } from '../src/mcp/contracts.ts';
import type { Registry, RegistrySource } from '../src/mcp/types.ts';
import { coverageCell, coverageMap, listsCompetition, competitionKeys, sportTier, TIERS, typeFit } from '../src/route/coverage.ts';
import { registryFixture } from './route-fixtures.ts';

const registry = registryFixture();

test('all fifteen types by all registry sports cover every sport tier or say cannot', () => {
  const map = coverageMap(registry);
  const sports = new Set(registry.sources.flatMap((s) => s.sports));
  assert.deepEqual([...new Set([...sports].map(sportTier))].sort(), [...TIERS].sort());
  for (const type of QUESTION_TYPES) for (const sport of sports) {
    const cell = map.get(`${type}|${sport}`);
    assert.ok(cell, `${type} ${sport}`);
    if (cell.cannot) assert.equal(cell.source, null);
    else {
      const src = registry.byId.get(cell.source!);
      const ep = src?.endpoints.find((e) => e.name === cell.endpoint);
      assert.ok(src && ep, `${type} ${sport}: callable source and endpoint`);
      assert.equal(src.status, 'verified');
      assert.equal(src.auth, 'none');
      assert.deepEqual(src.env, []);
      assert.ok(typeFit(ep, type), `${src.id} ${ep.name} fits ${type}`);
    }
  }
});

test('a named major league never falls through to another competition', () => {
  for (const competition of ['NFL', 'NBA', 'NHL', 'MLB', 'Premier League']) for (const type of QUESTION_TYPES) {
    const cell = coverageCell(registry, type, { competition });
    if (!cell.source) { assert.ok(cell.cannot); continue; }
    const src = registry.byId.get(cell.source)!;
    assert.ok(!src.competitions.length || listsCompetition(src, competitionKeys(competition)), `${type} ${competition}: ${src.id}`);
  }
});

test('one warm coverage cell is memoized and computes in under 1 ms on the snapshot', () => {
  for (let i = 0; i < 5; i++) coverageCell(registry, 'stats', { competition: 'NHL', words: !!(i % 2) });
  const fresh = { ...registry, byId: new Map(registry.byId) };
  const start = performance.now();
  const first = coverageCell(fresh, 'standings', { competition: 'NHL' });
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 1, `one cell took ${elapsed} ms`);
  assert.equal(coverageCell(fresh, 'standings', { competition: 'NHL' }), first);
});

test('odds off skips priced sources for non-price questions, and key-only coverage names the key', () => {
  const cell = coverageCell(registry, 'standings', { competition: 'NBA', noPrices: true });
  const src = registry.byId.get(cell.source!)!;
  assert.ok(!['odds-and-sportsbooks', 'prediction-markets-and-exchanges'].includes(src.category));
  const keyed = { ...src, id: 'keyed-standings', status: 'needs-key', env: ['STANDINGS_KEY'], auth: 'key' } as RegistrySource;
  const only: Registry = { ...registry, sources: [keyed], byId: new Map([[keyed.id, keyed]]) };
  assert.match(coverageCell(only, 'standings', { competition: 'NBA' }).cannot!, /STANDINGS_KEY/);
});
