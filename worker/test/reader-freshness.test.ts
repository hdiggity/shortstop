// Freshness boundaries against disposable maps and fake network/clock only. No live source or product store.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { LIMITS, Reader } from '../src/reader/reader.ts';
import type { Copy, ReadReply, ReadRequest } from '../src/reader/reader.ts';
import { SourceCopies, copyKey, freshCopy, sourceLife } from '../src/reader/cache.ts';
import type { CopyCacheApi } from '../src/reader/cache.ts';

const START = Date.parse('2026-12-15T12:00:00.123Z');
const ASK: ReadRequest = { sourceId: 'fresh-scores', url: 'https://scores.example/standings', hosts: ['scores.example'],
  basis: 'public-endpoint', hasDocs: false, format: 'json', cadenceS: null, crawlDelayS: null, offset: 0, maxChars: 12000 };
const json = (version: number, headers: Record<string, string> = {}) => Response.json({ version }, { headers });
type Setup = {
  page?: (count: number, now: number) => Response | Promise<Response>;
  afterMatch?: (advance: (ms: number) => void) => void;
  afterPut?: (advance: (ms: number) => void) => void;
};

function world(t: TestContext, setup: Setup = {}) {
  let now = START, sourceReads = 0, hostChecks = 0, advanceAtHostCheck = 0, policyDelay = 0;
  const rows = new Map<string, unknown>();
  const copies = new Map<string, Response>();
  const calls: string[] = [];
  const cacheWrites: string[] = [];
  const api: CopyCacheApi = {
    match: async (request) => { setup.afterMatch?.((ms) => { now += ms; }); return copies.get(request.url)?.clone(); },
    put: async (request, response) => {
      cacheWrites.push(request.url); copies.set(request.url, response.clone());
      setup.afterPut?.((ms) => { now += ms; });
    },
  };
  const kv = {
    get: <T>(key: string) => {
      if (key === 'refused:host:scores.example' && ++hostChecks === advanceAtHostCheck) now += policyDelay;
      return structuredClone(rows.get(key)) as T | undefined;
    },
    put: (key: string, value: unknown) => { rows.set(key, structuredClone(value)); },
    delete: (key: string) => rows.delete(key), list: <T>(): Iterable<[string, T]> => [...rows] as Array<[string, T]>,
  };
  const fake = async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push(url.href);
    if (url.pathname === '/robots.txt') return new Response(null, { status: 404 });
    sourceReads++;
    return setup.page?.(sourceReads, now) ?? json(sourceReads);
  };
  t.mock.method(globalThis, 'fetch', fake);
  const make = () => new Reader({ storage: { kv } }, {}, { now: () => now, fetch: fake,
    sleep: async (ms) => { now += ms; }, openCache: async () => api });
  let reader = make();
  return { rows, copies, cacheWrites, calls,
    now: () => now, advance: (ms: number) => { now += ms; }, time: (value: number) => { now = value; },
    delayPolicy: (ms: number) => { hostChecks = 0; advanceAtHostCheck = 2; policyDelay = ms; },
    evict: () => { reader = make(); }, reads: () => sourceReads,
    async read(over: Partial<ReadRequest> = {}): Promise<ReadReply> {
      const response = await reader.fetch(new Request('https://reader/read', { method: 'POST', body: JSON.stringify({ ...ASK, ...over }) }));
      assert.equal(response.status, 200);
      return await response.json() as ReadReply;
    },
  };
}

function ok(reply: ReadReply): Extract<ReadReply, { ok: true }> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  if (!reply.ok) throw new Error('not a success');
  assert.equal(reply.stale, false);
  assert.equal(typeof reply.expiresAt, 'string');
  assert.equal(typeof reply.reusable, 'boolean');
  return reply;
}
function failure(reply: ReadReply, code: 'busy' | 'source-down' | 'refused') {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  if (reply.ok) throw new Error('not a failure');
  assert.equal(reply.code, code);
  assert.ok(!('text' in reply), 'a failure contains none of the expired source payload');
  return reply;
}

test('a fresh copy keeps exact original timestamps; the exact expiry boundary is busy when pacing prevents revalidation', async (t) => {
  const w = world(t, { page: (n) => json(n, { 'cache-control': 'max-age=2' }) });
  const first = ok(await w.read({ crawlDelayS: 30 }));
  assert.equal(first.readAt, new Date(START).toISOString());
  assert.equal(first.expiresAt, new Date(START + 2000).toISOString());
  assert.equal(first.reusable, true);
  w.advance(1999);
  const lastFresh = ok(await w.read({ crawlDelayS: 30 }));
  assert.equal(lastFresh.expiresAt, first.expiresAt);
  assert.equal(lastFresh.readAt, first.readAt);
  w.advance(1);
  failure(await w.read({ crawlDelayS: 30 }), 'busy');
  assert.equal(w.reads(), 1);
  assert.equal(w.cacheWrites.length, 1);
});

for (const problem of ['rate-limit', 'server-error', 'network-error', 'bad-json', 'refusal'] as const) {
  test(`expired data is never substituted when revalidation answers ${problem}`, async (t) => {
    const w = world(t, { page: (n) => {
      if (n === 1) return json(n);
      if (problem === 'rate-limit') return new Response(null, { status: 429, headers: { 'retry-after': '120' } });
      if (problem === 'server-error') return new Response(null, { status: 503 });
      if (problem === 'network-error') throw new TypeError('private source diagnostics');
      if (problem === 'refusal') return new Response(null, { status: 403 });
      return new Response('not JSON');
    } });
    const first = ok(await w.read());
    w.advance(30_000);
    const code = problem === 'rate-limit' ? 'busy' : problem === 'refusal' ? 'refused' : 'source-down';
    failure(await w.read(), code);
    assert.equal(w.cacheWrites.length, 1, 'failure does not renew the old copy');
    const persisted = await w.copies.values().next().value!.clone().json() as { readAt: number; expires: number };
    assert.equal(persisted.readAt, Date.parse(first.readAt));
    assert.equal(persisted.expires, Date.parse(first.expiresAt!));
    if (problem === 'rate-limit' || problem === 'refusal') {
      failure(await w.read(), code); w.evict(); failure(await w.read(), code);
      assert.equal(w.reads(), 2, 'backoff/refusal prevents another read, without serving the old payload');
    }
  });
}

test('a spent daily budget through eviction does not make an over-retained platform copy usable', async (t) => {
  const w = world(t);
  ok(await w.read());
  w.advance(30_000);
  w.rows.set('budget:day', { day: Math.floor(START / 86_400_000), reads: LIMITS.perDay, recent: [] });
  w.evict();
  failure(await w.read(), 'busy');
  assert.equal(w.reads(), 1);
});

test('expiry during warm-copy policy checks triggers a fresh read rather than extending the old observation', async (t) => {
  const w = world(t);
  const first = ok(await w.read());
  w.delayPolicy(30_000);
  const next = ok(await w.read());
  assert.notEqual(next.readAt, first.readAt);
  assert.equal(JSON.parse(next.text).version, 2);
  assert.equal(w.reads(), 2);
});

test('expiry during an asynchronous platform match cannot escape the original deadline', async (t) => {
  let delay = false;
  const w = world(t, { afterMatch: (advance) => { if (delay) { delay = false; advance(30_000); } } });
  const first = ok(await w.read()); w.evict(); delay = true;
  const next = ok(await w.read());
  assert.notEqual(next.readAt, first.readAt);
  assert.equal(JSON.parse(next.text).version, 2);
  assert.equal(w.reads(), 2);
});

test('a fresh fetch that expires during a slow cache write is not returned, even as a fresh load', async (t) => {
  const w = world(t, { page: (n) => json(n, { 'cache-control': 'max-age=1' }), afterPut: (advance) => advance(1000) });
  failure(await w.read(), 'source-down');
  assert.equal(w.reads(), 1);
  assert.equal(w.cacheWrites.length, 1);
});

test('a backward clock rejects a future warm observation without pretending its age is zero', async (t) => {
  const w = world(t);
  ok(await w.read()); w.time(START - 1);
  failure(await w.read(), 'busy');
  assert.equal(w.reads(), 1);
  w.evict(); failure(await w.read(), 'busy');
});

test('a clock moving backward during a new fetch cannot produce an observation before that fetch began', async (t) => {
  let backwards = () => {};
  const w = world(t, { page: (n) => { backwards(); return json(n); } });
  backwards = () => w.time(START - 1);
  failure(await w.read(), 'source-down');
  assert.equal(w.cacheWrites.length, 0);
});

test('no-cache, no-store, private, cookies and explicit max-age zero answer once and never become held copies', async (t) => {
  for (const control of ['no-cache', 'no-store', 'private', 'max-age=0', 'no-cache, max-age=60', 'max-age=60']) {
    const w = world(t, { page: (n, now) => json(n, { 'cache-control': control, date: new Date(now).toUTCString(), age: '0',
      ...(control === 'max-age=60' ? { 'set-cookie': 'synthetic=fixture' } : {}) }) });
    const first = ok(await w.read());
    assert.equal(first.reusable, false, control);
    assert.equal(first.expiresAt, first.readAt, control);
    assert.equal(first.ageS, 0, control);
    const next = ok(await w.read());
    assert.equal(JSON.parse(next.text).version, 2, control);
    w.evict(); ok(await w.read());
    assert.equal(w.reads(), 3, control);
    assert.equal(w.cacheWrites.length, 0, control);
  }
});

test('already-aged upstream data, invalid age and future/invalid source dates fail closed on the immediate request', async (t) => {
  const cases: Array<Record<string, string>> = [
    { 'cache-control': 'max-age=60', age: '60' }, { age: '30' }, { age: 'not-an-age' },
    { date: new Date(START - 30_000).toUTCString() }, { date: new Date(START + 1000).toUTCString() }, { date: 'invalid' },
    { 'cache-control': 'max-age=0', age: '1' }, { 'cache-control': 'no-cache', age: '30' },
  ];
  for (const headers of cases) {
    const w = world(t, { page: (n) => json(n, headers) });
    failure(await w.read(), 'source-down');
    assert.equal(w.cacheWrites.length, 0, JSON.stringify(headers));
  }
});

test('source Age and Date consume registry fallback cadence as well as explicit max-age', async (t) => {
  const w = world(t, { page: (n) => json(n, { age: '20' }) });
  const first = ok(await w.read());
  assert.equal(first.expiresAt, new Date(START + 10_000).toISOString());
  w.advance(9999); assert.equal(ok(await w.read()).readAt, first.readAt);
  w.advance(1); assert.notEqual(ok(await w.read()).readAt, first.readAt);
  assert.equal(w.reads(), 2);
});

test('body read time consumes freshness instead of restarting the window after conversion', async (t) => {
  for (const delay of [1000, 2000, 9000]) {
    let advance = (_ms: number) => {};
    const w = world(t, { page: (n) => new Response(new ReadableStream({ pull(controller) {
      advance(delay); controller.enqueue(new TextEncoder().encode(JSON.stringify({ version: n }))); controller.close();
    } }, { highWaterMark: 0 }), { headers: { 'content-type': 'application/json', 'cache-control': delay === 9000 ? 'max-age=600' : 'max-age=2' } }) });
    advance = w.advance;
    if (delay >= 2000) { failure(await w.read(), 'source-down'); assert.equal(w.cacheWrites.length, 0); }
    else {
      const reply = ok(await w.read());
      assert.equal(reply.readAt, new Date(START).toISOString());
      assert.equal(reply.expiresAt, new Date(START + 2000).toISOString());
      assert.equal(reply.ageS, 1);
    }
  }
});

test('a freshly read explicit historical record is valid regardless of its event date', async (t) => {
  const w = world(t, { page: (_n, now) => Response.json({ date: '1999-10-27', season: 1999, final: true },
    { headers: { date: new Date(now).toUTCString(), 'cache-control': 'max-age=600' } }) });
  const reply = ok(await w.read({ url: 'https://scores.example/history/1999-10-27', callerValues: true }));
  assert.equal(JSON.parse(reply.text).date, '1999-10-27');
  assert.equal(reply.readAt, new Date(START).toISOString());
});

test('legacy stale-allowed metadata cannot authorize expired data in an over-retaining platform cache', async (t) => {
  const w = world(t);
  ok(await w.read());
  const [key, response] = w.copies.entries().next().value!;
  const body = await response.clone().json() as Record<string, unknown>;
  w.copies.set(key, Response.json({ ...body, staleAllowed: true, expires: START }));
  w.rows.set('budget:day', { day: Math.floor(START / 86_400_000), reads: LIMITS.perDay, recent: [] });
  w.evict(); failure(await w.read(), 'busy');
  assert.equal(w.reads(), 1);
});

test('invalid/future/oversized lifetime metadata is rejected before cache insertion or an answer', async () => {
  const valid: Copy = { text: 'fixture', json: false, fields: [], partial: false, readAt: START, expires: START + 1000,
    finalUrl: ASK.url, contentType: 'text/plain', via: [ASK.url] };
  const invalid = [{ readAt: NaN }, { readAt: -1 }, { readAt: START + 1 }, { readAt: START + 0.5 },
    { expires: Infinity }, { expires: START - 1 }, { expires: START + 0.5 }, { expires: START + 3_600_001 },
    { readAt: 8_640_000_000_000_001, expires: 8_640_000_000_000_002 }];
  let stored = 0;
  const copies = new SourceCopies(async () => ({ match: async () => undefined, put: async () => { stored++; } }));
  for (const changed of invalid) {
    const copy = { ...valid, ...changed };
    assert.equal(freshCopy(copy, START), false, JSON.stringify(changed));
    await copies.put(copyKey(ASK, new URL(ASK.url)), ASK, copy, START);
  }
  assert.equal(stored, 0);
  assert.equal(freshCopy(valid, START + 999), true);
  assert.equal(freshCopy(valid, START + 1000), false);
  const immediate = { ...valid, expires: START };
  assert.equal(freshCopy(immediate, START), false);
  assert.equal(freshCopy(immediate, START, true), true);
  assert.equal(freshCopy(immediate, START + 1000, true), false);
});

test('source lifetime subtracts elapsed body time and upstream age from every default without granting stale extensions', () => {
  const lifetime = (headers: Record<string, string>, now = START, receivedAt = START) => sourceLife(new Headers(headers), 1200, 3600, now, receivedAt);
  const cases: Array<[Record<string, string>, number]> = [
    [{}, 1200], [{ age: '100' }, 1100], [{ date: new Date(START - 100_000).toISOString() }, 1100],
    [{ age: '50', date: new Date(START - 100_000).toISOString() }, 1100],
    [{ 'cache-control': 'max-age=600', age: '100' }, 500],
    [{ 'cache-control': 'max-age=86400', age: '40000' }, 3600],
    [{ 'cache-control': 'must-revalidate' }, 1200], [{ 'cache-control': 'proxy-revalidate' }, 1200],
    [{ 'cache-control': 'max-age=30, stale-while-revalidate=600, stale-if-error=86400' }, 30],
    [{ expires: new Date(START + 100_000).toISOString() }, 100],
    [{ 'cache-control': 'max-age=10', expires: 'invalid' }, 10],
  ];
  for (const [headers, expected] of cases) {
    assert.equal(lifetime(headers).ttlS, expected, JSON.stringify(headers));
    assert.equal(lifetime(headers).staleAllowed, false, JSON.stringify(headers));
    assert.equal(lifetime(headers).usable, true, JSON.stringify(headers));
  }
  assert.equal(lifetime({ age: '100' }, START + 1000).ttlS, 1099);
  assert.equal(lifetime({ 'cache-control': 'max-age=86400' }, START + 1000).ttlS, 3599);
  const invalid: Array<Record<string, string>> = [{ age: '1200' }, { age: '-1' }, { age: '0, 1' }, { date: 'invalid' },
    { date: new Date(START + 1).toISOString() }, { expires: new Date(START).toISOString() }, { expires: 'invalid' },
    { 'cache-control': 'max-age=600,max-age=600' }, { 'cache-control': 'max-age=bogus' },
    { 'cache-control': 's-maxage=20,s-maxage=30' }];
  for (const headers of invalid) {
    assert.equal(lifetime(headers).usable, false, JSON.stringify(headers));
  }
  assert.equal(lifetime({}, START - 1).usable, false, 'a backward read time fails closed');
  assert.equal(lifetime({}, NaN).usable, false);
  assert.equal(lifetime({}, Infinity).usable, false);
});
