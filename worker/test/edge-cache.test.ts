import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cachePublic } from '../src/edge-cache.ts';
import type { PublicCache } from '../src/edge-cache.ts';

function memory() {
  const saved = new Map<string, Response>();
  let puts = 0;
  const cache: PublicCache = {
    match: async (key) => saved.get(key.url)?.clone(),
    put: async (key, value) => { puts++; saved.set(key.url, value.clone()); },
  };
  return { cache, saved, get puts() { return puts; } };
}
const request = (path = '/api/board', init?: RequestInit) => new Request(`https://shortstop.sh${path}`, init);
const iso = (at: number) => new Date(at).toISOString();
const facts = (at: number, over = {}) => ({ observed: iso(at), freshUntil: iso(at + 60_000), ...over });
const snapshot = (at = 1000, policy = 'public, max-age=5', over = {}, extra = {}) =>
  Response.json(facts(at, over), { headers: { 'cache-control': policy, ...extra } });

test('public copies preserve their original age and expiry rather than renewing on insertion or a hit', async () => {
  const m = memory();
  let now = 10_000;
  let loads = 0;
  const load = async () => { loads++; return snapshot(now); };
  const first = await cachePublic(request(), load, () => now, m.cache);
  assert.equal(first.headers.has('x-shortstop-cache-until'), false);
  now += 2400;
  const held = await cachePublic(request(), load, () => now, m.cache);
  assert.equal(loads, 1);
  assert.equal(held.headers.get('cache-control'), 'public, max-age=5, must-revalidate');
  assert.equal(held.headers.get('age'), '3');
  assert.equal(5 - Number(held.headers.get('age')), 2);
  assert.equal(held.headers.has('x-shortstop-cache-stored'), false);
  assert.deepEqual(await held.json(), facts(10_000));
  now = 15_000;
  await cachePublic(request(), load, () => now, m.cache);
  assert.equal(loads, 2);
});

test('keys separate dates, formats, games and origins; HEAD shares GET and old namespaces are retired', async () => {
  const m = memory();
  let loads = 0;
  const load = async () => { loads++; return snapshot(); };
  for (const path of ['/api/board?date=2026-12-15', '/api/board?date=2026-12-16', '/api/game/nhl.nhl.2026020532',
    '/api/game/nhl.nhl.2026020532?format=text', '/api/game/nhl.nhl.2026020532/events', '/api/game/mlb.1.850304']) {
    await cachePublic(request(path), load, () => 1000, m.cache);
    await cachePublic(request(path, { method: 'HEAD' }), load, () => 1000, m.cache);
  }
  assert.equal(loads, 6);
  await cachePublic(request('/api/board?d%61te=%32026-12-15'), load, () => 1000, m.cache);
  assert.equal(loads, 6);
  await cachePublic(new Request('https://other.example/api/board?date=2026-12-15'), load, () => 1000, m.cache);
  assert.equal(loads, 7);
  assert.ok([...m.saved.keys()].every((key) => key.includes('/__shortstop_cache/v2/')));
});

test('private/unknown requests bypass cache but still require a valid current deadline', async () => {
  const m = memory();
  const blocked = [request('/api/board', { headers: { authorization: 'Bearer synthetic' } }),
    request('/api/board', { headers: { cookie: 'test=1' } }), request('/api/board?date=x&date=y'),
    request('/api/board?access_token=abc'), request('/api/game/nhl.nhl.2026020532?unknown=yes'),
    request('/api/game/nhl.nhl.2026020532/events?format=text'), request('/api/game/nhl.nhl.2026020532/stream'),
    request('/api/health'), request('/api/ask?q=favorite'), request('/api/source/x/y'), request('/api/profile'), request('/mcp', { method: 'POST' })];
  for (const req of blocked) {
    assert.equal((await cachePublic(req, async () => snapshot(), () => 1000, m.cache)).status, 200);
    assert.equal((await cachePublic(req, async () => snapshot(), () => 1000, m.cache)).status, 200);
  }
  assert.equal(m.puts, 0);
  const invalid = await cachePublic(blocked[0], async () => snapshot(1000, 'no-store', { freshUntil: iso(1000), score: 91 }), () => 1000, m.cache);
  assert.equal(invalid.status, 502);
  assert.equal((await invalid.text()).includes('91'), false);
});

test('only explicit public successes without cookies or Vary are retained', async () => {
  const m = memory();
  for (const policy of ['no-store', 'private, max-age=5', 'public, no-cache, max-age=5', 'public, max-age=0', 'max-age=5']) {
    const response = await cachePublic(request(), async () => snapshot(1000, policy), () => 1000, m.cache);
    assert.equal(response.status, 200);
    if (/private|no-store|no-cache/.test(policy)) assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  for (const extra of [{ 'set-cookie': 'test=1' }, { vary: 'Accept' }]) {
    await cachePublic(request(), async () => snapshot(1000, undefined, {}, extra), () => 1000, m.cache);
  }
  const refused = await cachePublic(request(), async () => new Response('busy', { status: 503 }), () => 1000, m.cache);
  assert.equal(refused.status, 503);
  assert.equal(m.puts, 0);
});

test('final cache policies are capped to data expiry and clock rollback cannot use a future copy', async () => {
  const m = memory();
  let now = 10_000;
  let loads = 0;
  const load = async () => { loads++; return snapshot(now, 'public, max-age=999999999', { phase: 'final' }); };
  await cachePublic(request(), load, () => now, m.cache);
  assert.equal(Number([...m.saved.values()][0].headers.get('x-shortstop-cache-until')), 70_000);
  now = 9000;
  await cachePublic(request(), load, () => now, m.cache);
  assert.equal(loads, 2);
});

test('fractional remaining validity rounds down; incoming Age is spent before storage', async () => {
  const m = memory();
  await cachePublic(request(), async () => snapshot(1000, 'public, max-age=60', { freshUntil: iso(5200) }), () => 1000, m.cache);
  const held = [...m.saved.values()][0];
  assert.equal(held.headers.get('cache-control'), 'public, max-age=4, must-revalidate');
  assert.equal(Number(held.headers.get('x-shortstop-cache-until')), 5000);
  const aged = memory();
  await cachePublic(request(), async () => snapshot(1000, undefined, {}, { age: '2' }), () => 1000, aged.cache);
  assert.equal(Number([...aged.saved.values()][0].headers.get('x-shortstop-cache-until')), 4000);
});

test('missing/future/malformed times, stale markers and expired games behind fresh aggregates fail closed', async () => {
  for (const over of [{ freshUntil: undefined }, { observed: iso(1001) }, { observed: '2026-02-30T00:00:00Z' },
    { freshUntil: 'bad' }, { freshUntil: iso(61_001) }, { freshUntil: iso(1000) }, { stale: true }, { stale: ['nhl'] },
    { games: [facts(1000), facts(0, { freshUntil: iso(1000), score: 81 })] }]) {
    const m = memory();
    const response = await cachePublic(request(), async () => snapshot(1000, undefined, over), () => 1000, m.cache);
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(/81|score|games/.test(await response.text()), false);
    assert.equal(m.puts, 0);
  }
});

test('an injected hit with an expired body is a miss with no stale-if-error fallback', async () => {
  const m = memory();
  await cachePublic(request(), async () => snapshot(), () => 1000, m.cache);
  const [key, old] = [...m.saved.entries()][0];
  const headers = new Headers(old.headers);
  m.saved.set(key, Response.json(facts(0, { freshUntil: iso(1000), score: 81 }), { headers }));
  let loads = 0;
  const response = await cachePublic(request(), async () => { loads++; return new Response('source unavailable', { status: 502 }); }, () => 1000, m.cache);
  assert.equal(loads, 1);
  assert.equal(response.status, 502);
  assert.equal((await response.text()).includes('81'), false);
});

test('text requires source freshness metadata rather than trusting legacy text', async () => {
  const m = memory();
  const req = request('/api/game/nhl.nhl.2026020532?format=md');
  assert.equal((await cachePublic(req, async () => new Response('old score'), () => 1000, m.cache)).status, 502);
  const text = await cachePublic(req, async () => new Response('fresh score', { headers: {
    'cache-control': 'public, max-age=2', 'x-shortstop-observed': iso(1000), 'x-shortstop-fresh-until': iso(3000),
  } }), () => 1000, m.cache);
  assert.equal(text.status, 200);
  assert.equal(await text.text(), 'fresh score');
});

test('cache failure or absence preserves a verified answer, never an expired one', async () => {
  const cache: PublicCache = { match: async () => { throw new Error('unavailable'); }, put: async () => { throw new Error('full'); } };
  for (const held of [cache, undefined]) {
    const fresh = await cachePublic(request(), async () => snapshot(), () => 1000, held);
    assert.equal(fresh.status, 200);
    assert.deepEqual(await fresh.json(), facts(1000));
    const old = await cachePublic(request(), async () => snapshot(1000, undefined, { freshUntil: iso(1000) }), () => 1000, held);
    assert.equal(old.status, 502);
  }
});

test('a cache write which finishes after the source deadline cannot return that expired response', async () => {
  for (const fail of [false, true]) {
    let now = 1000;
    const cache: PublicCache = {
      match: async () => undefined,
      put: async () => { now = 3000; if (fail) throw new Error('cache failure'); },
    };
    const response = await cachePublic(request(), async () => snapshot(1000, 'public, max-age=2', { freshUntil: iso(3000), score: 81 }), () => now, cache);
    assert.equal(response.status, 502);
    assert.equal((await response.text()).includes('81'), false);
  }
});
