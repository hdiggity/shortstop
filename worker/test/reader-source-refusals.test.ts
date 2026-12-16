// A live-adapter fetcher and registry Reader share only the private binding and disposable refusal storage.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { makeFetcher } from '../src/fetcher.ts';
import { SourceDown } from '../src/model.ts';
import { Reader } from '../src/reader/reader.ts';
import { SOURCE_URL_BYTES, readerSourceRefusals } from '../src/source-refusals.ts';
import type { RobotsKeeper } from '../src/robots.ts';

const HOST = 'statsapi.mlb.com';
const OTHER = 'api-web.nhle.com';
const T0 = Date.parse('2026-12-16T03:00:00Z');
const ADDRESS = 'https://reader/source-refusal';
const headers = { 'content-type': 'application/json', 'x-shortstop-internal': 'source-refusal-v1' };
const request = (body: unknown, extra: RequestInit = {}, address = ADDRESS) => new Request(address, {
  method: 'POST', headers, body: JSON.stringify(body), ...extra,
});

function world() {
  const rows = new Map<string, unknown>();
  const storage = { get: <T>(key: string) => structuredClone(rows.get(key)) as T | undefined,
    put: <T>(key: string, value: T) => { rows.set(key, structuredClone(value)); }, delete: (key: string) => rows.delete(key),
    list: <T>(): Iterable<[string, T]> => [...rows] as Array<[string, T]> };
  const make = () => new Reader({ storage: { kv: storage } }, undefined, { sleep: async (ms) => { mock.timers.tick(ms); } });
  let object = make();
  const binding: RobotsKeeper = { getByName: () => ({ fetch: (url, init) => object.fetch(new Request(url, init)) }) };
  const bridge = readerSourceRefusals(binding, [HOST, OTHER])!;
  return { rows, bridge, binding, raw: (req: Request) => object.fetch(req),
    fetcher: () => makeFetcher([HOST, OTHER], { robots: null, sourceRefusals: bridge }),
    evict: () => { object = make(); },
    async registry(url: string) {
      return (await object.fetch(new Request('https://reader/read', { method: 'POST', body: JSON.stringify({
        sourceId: 'mlb-stats-api', url, hosts: [HOST, OTHER], basis: 'documented-api', hasDocs: true,
        format: 'json', cadenceS: null, crawlDelayS: null, offset: 0, maxChars: 1000,
      }) }))).json() as Promise<{ ok: boolean; code?: string }>;
    } };
}

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 }));
afterEach(() => { mock.timers.reset(); mock.restoreAll(); });

test('a plain 403 shares only the hashed address with another caller and registry Reader through eviction', async () => {
  const w = world();
  const url = `https://${HOST}/feed?fields=${'gameData,'.repeat(80)}`;
  const fetched = mock.method(globalThis, 'fetch', async () => new Response('private source words', { status: 403 }));
  await assert.rejects(w.fetcher()(url), SourceDown);
  assert.ok([...w.rows.keys()].some((key) => /^refused:address:[a-f0-9]{64}$/.test(key)));
  assert.ok(!JSON.stringify([...w.rows]).includes('gameData'));
  assert.ok(!JSON.stringify([...w.rows]).includes('private source words'));
  w.evict();
  await assert.rejects(w.fetcher()(url), SourceDown);
  assert.equal((await w.registry(url)).code, 'refused');
  assert.equal(fetched.mock.callCount(), 1);
  fetched.mock.mockImplementation(async () => Response.json({ allowed: true }));
  assert.deepEqual((await w.fetcher()(`https://${HOST}/other`)).data, { allowed: true });
  assert.equal(fetched.mock.callCount(), 2);
});

test('challenge bodies, usage refusals and long 429s hold the whole host across callers and eviction', async () => {
  const fetched = mock.method(globalThis, 'fetch', async () => new Response(null));
  for (const response of [() => new Response('<html>Sorry, you have been blocked</html>'),
    () => new Response(null, { headers: { 'content-signal': 'ai-input=no' } }),
    () => new Response(null, { status: 429, headers: { 'retry-after': '259200' } })]) {
    const w = world();
    fetched.mock.mockImplementation(async () => response());
    const before = fetched.mock.callCount();
    await assert.rejects(w.fetcher()(`https://${HOST}/first`), SourceDown);
    w.evict();
    await assert.rejects(w.fetcher()(`https://${HOST}/second`), SourceDown);
    const registry = await w.registry(`https://${HOST}/third`);
    assert.ok(['busy', 'refused'].includes(registry.code!));
    assert.equal(fetched.mock.callCount(), before + 1);
  }
});

test('same-host or external sign-in redirects hold the original address without requesting the destination', async () => {
  const fetched = mock.method(globalThis, 'fetch', async () => new Response(null));
  for (const location of [`https://${HOST}/login`, 'https://accounts.example/login']) {
    const w = world();
    fetched.mock.mockImplementation(async () => new Response(null, { status: 302, headers: { location } }));
    const before = fetched.mock.callCount();
    await assert.rejects(w.fetcher()(`https://${HOST}/game`), /a sign-in page/);
    w.evict();
    await assert.rejects(w.fetcher()(`https://${HOST}/game`), /holds a source refusal/);
    assert.equal(fetched.mock.callCount(), before + 1);
    fetched.mock.mockImplementation(async () => Response.json({ other: true }));
    assert.deepEqual((await w.fetcher()(`https://${HOST}/other`)).data, { other: true });
  }
});

test('the bridge reads legacy address holds and exposes registry refusals to live-adapter reads', async () => {
  const w = world();
  const url = `https://${HOST}/legacy`;
  w.rows.set(`refused:url:${url}`, { until: T0 + 60_000, reason: 'an existing Reader refusal' });
  const fetched = mock.method(globalThis, 'fetch', async (target: unknown) => String(target).endsWith('/robots.txt')
    ? new Response(null, { status: 404 }) : new Response(null, { status: 403 }));
  await assert.rejects(w.fetcher()(url), SourceDown);
  assert.equal(fetched.mock.callCount(), 0);
  assert.equal((await w.registry(`https://${HOST}/registry-first`)).code, 'refused');
  const before = fetched.mock.callCount();
  w.evict();
  await assert.rejects(w.fetcher()(`https://${HOST}/registry-first`), SourceDown);
  assert.equal(fetched.mock.callCount(), before);
});

test('warm redirected copies recheck every hashed source address before serving cached facts', async () => {
  for (const blocked of [`https://${HOST}/middle`, `https://${OTHER}/final`]) {
    const w = world();
    const fetched = mock.method(globalThis, 'fetch', async (target: unknown) => {
      const url = new URL(String(target));
      if (url.pathname === '/robots.txt') return new Response(null, { status: 404 });
      if (url.pathname === '/start') return new Response(null, { status: 302, headers: { location: `https://${HOST}/middle` } });
      if (url.pathname === '/middle') return new Response(null, { status: 302, headers: { location: `https://${OTHER}/final` } });
      return Response.json({ fact: true });
    });
    assert.equal((await w.registry(`https://${HOST}/start`)).ok, true);
    await w.bridge.hold(new URL(blocked), 'http-refusal', 86400);
    const before = fetched.mock.callCount();
    assert.equal((await w.registry(`https://${HOST}/start`)).code, 'refused');
    assert.equal(fetched.mock.callCount(), before);
  }
});

test('a held redirect destination or robots address is never requested, including by shared robots callers', async () => {
  const w = world();
  const fetched = mock.method(globalThis, 'fetch', async (target: unknown) => String(target).endsWith('/robots.txt')
    ? new Response(null, { status: 404 }) : new Response(null, { status: 302, headers: { location: `https://${OTHER}/held` } }));
  await w.bridge.hold(new URL(`https://${OTHER}/held`), 'http-refusal', 86400);
  assert.equal((await w.registry(`https://${HOST}/start`)).code, 'refused');
  assert.equal(fetched.mock.calls.some((call) => String(call.arguments[0]).includes(OTHER)), false);
  await w.bridge.hold(new URL(`https://${HOST}/robots.txt`), 'http-refusal', 86400);
  const before = fetched.mock.callCount();
  const robots = await w.raw(new Request('https://reader/robots', { method: 'POST', body: JSON.stringify({ origin: `https://${HOST}`, hosts: [HOST] }) }));
  assert.equal(robots.status, 200);
  assert.equal((await robots.json() as { text: string | null }).text, null);
  assert.equal(fetched.mock.callCount(), before);
});

test('the internal source protocol accepts long canonical MLB URLs and rejects arbitrary scope, hosts and oversized inputs', async () => {
  const w = world();
  const url = `https://${HOST}/feed?fields=${'a,'.repeat(3000)}`;
  assert.ok(url.length < SOURCE_URL_BYTES);
  assert.equal((await w.raw(request({ op: 'hold', url, kind: 'http-refusal', seconds: 60 }))).status, 200);
  assert.equal(await w.bridge.check(new URL(url)), T0 + 60_000);
  const valid = { op: 'hold', url: `https://${HOST}/feed`, kind: 'http-refusal', seconds: 60 };
  for (const body of [{ ...valid, scope: 'host' }, { ...valid, reason: 'source words' }, { ...valid, kind: 'anything' },
    ...[`http://${HOST}/`, `https://user:pass@${HOST}/`, `https://${HOST}:8443/`, `https://${HOST}/#x`, 'https://other.example/', `https://${HOST}/` + 'a'.repeat(SOURCE_URL_BYTES)]
      .map((url) => ({ ...valid, url })), ...[0, -1, 1.5, 86401, Number.MAX_SAFE_INTEGER + 1].map((seconds) => ({ ...valid, seconds }))]) {
    assert.equal((await w.raw(request(body))).status, 400);
  }
  assert.equal((await w.raw(request(valid, { headers: { 'content-type': 'application/json' } }))).status, 403);
  assert.equal((await w.raw(request(valid, {}, `${ADDRESS}?x=1`))).status, 403);
  assert.equal((await w.raw(request({}, { body: ' '.repeat(SOURCE_URL_BYTES + 513), headers: { ...headers, 'content-length': '1' } }))).status, 400);
});

test('ordinary network and 5xx errors remain transient; unknown shared outcomes stop before the source', async () => {
  const w = world();
  const fetched = mock.method(globalThis, 'fetch', async () => { throw new Error('private network cause'); });
  await assert.rejects(w.fetcher()(`https://${HOST}/first`), SourceDown);
  fetched.mock.mockImplementation(async () => new Response('private server cause', { status: 503 }));
  await assert.rejects(w.fetcher()(`https://${HOST}/second`), SourceDown);
  assert.equal(w.rows.size, 0);
  const before = fetched.mock.callCount();
  for (const outcome of [{}, { ok: true, until: 'later' }, { ok: true, until: Number.MAX_SAFE_INTEGER + 1 }]) {
    const reader: RobotsKeeper = { getByName: () => ({ fetch: async () => Response.json(outcome) }) };
    await assert.rejects(makeFetcher([HOST], { robots: null, sourceRefusals: readerSourceRefusals(reader, [HOST]) })(`https://${HOST}/third`), SourceDown);
  }
  assert.equal(fetched.mock.callCount(), before);
});
