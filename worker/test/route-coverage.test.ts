// Every type/sport has either one callable, relevant endpoint or an explicit cannot. The request path builds one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QUESTION_TYPES } from '../src/mcp/contracts.ts';
import type { Registry, RegistrySource, RegistryParam } from '../src/mcp/types.ts';
import { coverageCell, coverageMap, listsCompetition, competitionKeys, sportTier, TIERS, typeFit } from '../src/route/coverage.ts';
import { NOW, registryFixture } from './route-fixtures.ts';
import { plan } from '../src/route/router.ts';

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

function newsRegistry(param: RegistryParam, name = 'club'): Registry {
  const source: RegistrySource = {
    ...registry.sources[0], id: 'mlb-news-rss', name: 'MLB News', sports: ['baseball'], competitions: ['MLB'],
    data: ['news'], tier: 'official', status: 'verified', auth: 'none', env: [],
    endpoints: [
      { name: 'news', url: 'https://www.mlb.com/feeds/news/rss.xml', format: 'rss', about: 'Latest news', cadence_s: null, params: {} },
      { name: 'team-news', url: `https://www.mlb.com/{${name}}/feeds/news/rss.xml`, format: 'rss', about: 'Latest team news', cadence_s: null, params: { [name]: param } },
    ],
  };
  return { ...registry, sources: [source], byId: new Map([[source.id, source]]) };
}

const newsPlan = (question: string, input: Registry) => plan(question, { prefs: null, registry: input, teams: [], now: NOW });

test('named-team news selects the exact catalogued club slug, while league news keeps the general feed', () => {
  const input = newsRegistry({ type: 'enum', values: ['redsox', 'yankees'] });
  const sox = newsPlan('latest Boston Red Sox news', input);
  assert.equal(sox.tool, 'read_sports_source');
  assert.equal(sox.arguments.endpoint, 'team-news');
  assert.deepEqual(sox.arguments.params, { club: 'redsox' });
  const yanks = newsPlan('latest Yankees news', input);
  assert.equal(yanks.arguments.endpoint, 'team-news');
  assert.deepEqual(yanks.arguments.params, { club: 'yankees' }, 'coverage memoization must distinguish teams');
  assert.equal(newsPlan('latest MLB news', input).arguments.endpoint, 'news');
});

test('team news supports exact team codes and text names without inventing unsupported club values', () => {
  for (const [name, param, value] of [
    ['team', { type: 'enum', values: ['BOS', 'NYY'] }, 'BOS'],
    ['club', { type: 'slug', values: ['red-sox', 'yankees'] }, 'red-sox'],
    ['team', { type: 'text', about: 'Team name' }, 'Boston Red Sox'],
  ] as Array<[string, RegistryParam, string]>) {
    const got = newsPlan('Boston Red Sox news', newsRegistry(param, name));
    assert.equal(got.arguments.endpoint, 'team-news');
    assert.deepEqual(got.arguments.params, { [name]: value });
  }
  const limited = newsRegistry({ type: 'enum', values: ['yankees', 'cubs'] });
  assert.equal(newsPlan('Boston Red Sox news', limited).arguments.endpoint, 'news');
  assert.equal(newsPlan('Yankees news', limited).arguments.endpoint, 'team-news');
});

test('team-news specificity does not override a better source tier or another competition', () => {
  const input = newsRegistry({ type: 'enum', values: ['redsox', 'yankees'] });
  const official = input.sources[0];
  const editorial = { ...official, id: 'editorial-team-news', tier: 'editorial', endpoints: official.endpoints.slice(1) };
  const unrelated = { ...official, id: 'other-league-news', competitions: ['NHL'], sports: ['ice-hockey'] };
  const broad = { ...official, endpoints: official.endpoints.slice(0, 1) };
  const sources = [editorial, unrelated, broad];
  const mixed = { ...input, sources, byId: new Map(sources.map(s => [s.id, s])) };
  const got = newsPlan('Boston Red Sox news', mixed);
  assert.equal(got.arguments.source, official.id);
  assert.equal(got.arguments.endpoint, 'news');
});
