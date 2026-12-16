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
const snapshot = (cache = 'public, max-age=5') => Response.json({ observed: '2026-12-16T03:00:00Z' }, { headers: { 'cache-control': cache } });

test('public snapshots save object requests while preserving age and their original expiry', async () => {
  const m = memory();
  let now = 10_000;
  let loads = 0;
  const load = async () => { loads++; return snapshot(); };
  const first = await cachePublic(request(), load, () => now, m.cache);
  assert.equal(first.headers.has('x-shortstop-cache-until'), false);
  assert.equal(loads, 1);
  now += 2400;
  const held = await cachePublic(request(), load, () => now, m.cache);
  assert.equal(loads, 1);
  assert.equal(held.headers.get('cache-control'), 'public, max-age=5');
  assert.equal(held.headers.get('age'), '3');
  assert.equal(5 - Number(held.headers.get('age')), 2, 'downstream freshness subtracts elapsed age once');
  assert.equal(held.headers.has('x-shortstop-cache-stored'), false);
  assert.deepEqual(await held.json(), { observed: '2026-12-16T03:00:00Z' });
  now = 15_000;
  await cachePublic(request(), load, () => now, m.cache);
  assert.equal(loads, 2, 'an evicting or non-expiring stand-in cannot extend the lifetime');
});

test('keys separate days, formats, games and origins; HEAD shares the GET snapshot', async () => {
  const m = memory();
  let loads = 0;
  const load = async () => { loads++; return snapshot(); };
  for (const path of ['/api/board?date=2026-12-15', '/api/board?date=2026-12-16',
    '/api/game/nhl.nhl.2026020532', '/api/game/nhl.nhl.2026020532?format=text',
    '/api/game/nhl.nhl.2026020532/events', '/api/game/mlb.1.850304']) {
    await cachePublic(request(path), load, () => 1000, m.cache);
    await cachePublic(request(path, { method: 'HEAD' }), load, () => 1000, m.cache);
  }
  assert.equal(loads, 6);
  await cachePublic(request('/api/board?d%61te=%32026-12-15'), load, () => 1000, m.cache);
  assert.equal(loads, 6, 'equivalent option encoding is one key');
  await cachePublic(new Request('https://other.example/api/board?date=2026-12-15'), load, () => 1000, m.cache);
  assert.equal(loads, 7);
  assert.equal([...m.saved.keys()].some((key) => key.includes('other.example')), true);
});

test('tokens, cookies, duplicate or unknown query keys and private routes bypass cache entirely', async () => {
  const m = memory();
  const blocked = [request('/api/board', { headers: { authorization: 'Bearer synthetic' } }),
    request('/api/board', { headers: { cookie: 'test=1' } }), request('/api/board?date=x&date=y'),
    request('/api/board?access_token=abc'), request('/api/game/nhl.nhl.2026020532?unknown=yes'),
    request('/api/game/nhl.nhl.2026020532/events?format=text'), request('/api/game/nhl.nhl.2026020532/stream'),
    request('/api/health'), request('/api/ask?q=favorite'), request('/api/source/x/y'), request('/api/profile'),
    request('/mcp', { method: 'POST' })];
  for (const req of blocked) {
    await cachePublic(req, async () => snapshot(), () => 1000, m.cache);
    await cachePublic(req, async () => snapshot(), () => 1000, m.cache);
  }
  assert.equal(m.puts, 0);
});

test('only explicit public success responses are retained, with no cookies or Vary', async () => {
  const m = memory();
  const responses = [snapshot('no-store'), snapshot('private, max-age=5'), snapshot('public, no-cache, max-age=5'),
    snapshot('public, max-age=0'), snapshot('max-age=5'),
    new Response('busy', { status: 503, headers: { 'cache-control': 'public, max-age=5' } }),
    new Response('private', { headers: { 'cache-control': 'public, max-age=5', 'set-cookie': 'test=1' } }),
    new Response('varied', { headers: { 'cache-control': 'public, max-age=5', vary: 'Accept' } })];
  for (const response of responses) assert.equal(await cachePublic(request(), async () => response, () => 1000, m.cache), response);
  assert.equal(m.puts, 0);
});

test('final snapshots are capped at a day, and a clock rollback cannot use a future copy', async () => {
  const m = memory();
  let loads = 0;
  const load = async () => { loads++; return snapshot('public, max-age=999999999'); };
  await cachePublic(request(), load, () => 10_000, m.cache);
  const saved = [...m.saved.values()][0];
  assert.equal(Number(saved.headers.get('x-shortstop-cache-until')), 10_000 + 86_400_000);
  await cachePublic(request(), load, () => 9000, m.cache);
  assert.equal(loads, 2);
});

test('failed cache reads and writes leave the live answer intact', async () => {
  const cache: PublicCache = { match: async () => { throw new Error('cache unavailable'); }, put: async () => { throw new Error('cache full'); } };
  const result = await cachePublic(request(), async () => snapshot(), () => 1000, cache);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { observed: '2026-12-16T03:00:00Z' });
  const direct = await cachePublic(request(), async () => snapshot(), () => 1000, undefined);
  assert.equal(direct.status, 200);
});
