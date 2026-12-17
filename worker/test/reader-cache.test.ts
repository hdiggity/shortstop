// No platform cache or database is written: the Reader's copy cache, clock, network and storage are injected maps.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Reader } from '../src/reader/reader.ts';
import type { ReadReply, ReadRequest } from '../src/reader/reader.ts';
import { copyKey, sourceLife, SourceCopies } from '../src/reader/cache.ts';
import type { CopyCacheApi, OpenCopyCache } from '../src/reader/cache.ts';
import { readerSourceRefusals } from '../src/source-refusals.ts';

const START = Date.parse('2026-12-15T12:00:00Z');
const ASK: ReadRequest = { sourceId: 'test-scores', url: 'https://scores.example/standings', hosts: ['scores.example', 'feed.example'],
  basis: 'public-endpoint', hasDocs: false, format: 'json', cadenceS: 1200, crawlDelayS: null, offset: 0, maxChars: 12000 };
const SCORES = { standings: [{ team: 'BUF', points: 43 }, { team: 'TOR', points: 39 }] };

function cache() {
  const rows = new Map<string, Response>();
  const puts: string[] = [];
  const matches: string[] = [];
  const api: CopyCacheApi = {
    async match(request) {
      matches.push(request.url);
      return rows.get(request.url)?.clone();
    },
    async put(request, response) {
      puts.push(request.url);
      rows.set(request.url, response.clone());
    },
  };
  return { api, rows, puts, matches };
}

interface Setup {
  openCache?: OpenCopyCache;
  page?: (url: URL) => Response;
  robots?: (url: URL) => Response;
}

function world(t: TestContext, setup: Setup = {}) {
  let now = START;
  const rows = new Map<string, unknown>();
  const writes: string[] = [];
  const calls: string[] = [];
  const stored = cache();
  const kv = { get: <T>(key: string) => structuredClone(rows.get(key)) as T | undefined,
    put: (key: string, value: unknown) => { writes.push(key); rows.set(key, structuredClone(value)); },
    delete: (key: string) => rows.delete(key), list: <T>(): Iterable<[string, T]> => [...rows] as Array<[string, T]> };
  const fake = async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push(url.href);
    return url.pathname === '/robots.txt'
      ? setup.robots?.(url) ?? new Response(null, { status: 404 })
      : setup.page?.(url) ?? new Response(JSON.stringify(SCORES), { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=1200' } });
  };
  t.mock.method(globalThis, 'fetch', fake);
  // The binding protocol validates expiry with Date.now too; keep it on the Reader's clock.
  t.mock.method(Date, 'now', () => now);
  const make = () => new Reader({ storage: { kv } }, {}, { fetch: fake, now: () => now,
    sleep: async (ms) => { now += ms; }, openCache: setup.openCache ?? (async () => stored.api) });
  let reader = make();
  return { rows, writes, stored, calls,
    internal: (request: Request) => reader.fetch(request),
    evict: () => { reader = make(); }, advance: (ms: number) => { now += ms; },
    pages: () => calls.filter((u) => !u.endsWith('/robots.txt')),
    async read(over: Partial<ReadRequest> = {}): Promise<ReadReply> {
      const response = await reader.fetch(new Request('https://reader/read', { method: 'POST', body: JSON.stringify({ ...ASK, ...over }) }));
      assert.equal(response.status, 200);
      return await response.json() as ReadReply;
    },
  };
}

function ok(reply: ReadReply): Extract<ReadReply, { ok: true }> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply as Extract<ReadReply, { ok: true }>;
}

test('a public source copy survives Reader eviction, with original age, fields and picks and no new upstream read', async (t) => {
  const w = world(t);
  w.advance(234);
  const first = ok(await w.read());
  assert.equal(w.stored.puts.length, 1);
  const [key] = w.stored.puts;
  assert.match(key!, /^https:\/\/shortstop\.sh\/__reader-copy\/v2\/[a-f0-9]{64}$/);
  assert.equal(w.stored.rows.get(key!)!.headers.get('cache-control'), 'public, max-age=1200');
  w.advance(31_500);
  w.evict();
  const second = ok(await w.read({ pick: 'standings[].points', client: 'a'.repeat(16) }));
  assert.equal(second.readAt, first.readAt);
  assert.equal(second.ageS, 31);
  assert.equal(second.text, '{"standings":[{"points":43},{"points":39}]}');
  assert.deepEqual(second.fields, first.fields);
  assert.equal(w.pages().length, 1);
  assert.equal(w.calls.length, 2, 'the saved robots outcome also survives eviction');
  assert.equal(w.stored.puts.length, 1, 'a hit does not renew the source lifetime');
  assert.deepEqual(w.writes, ['budget:day', 'robots:https://scores.example', 'budget:day'],
    'only robots metadata and the global count are durable here; a source-copy cache hit writes neither');
});

test('even an over-retaining platform cache cannot serve a copy past the original expiry', async (t) => {
  const w = world(t);
  const first = ok(await w.read());
  w.advance(1_199_000);
  w.evict();
  assert.equal(ok(await w.read()).ageS, 1199);
  w.advance(2000);
  w.evict();
  const next = ok(await w.read());
  assert.notEqual(next.readAt, first.readAt);
  assert.equal(next.ageS, 0);
  assert.equal(w.pages().length, 2);
  assert.equal(w.stored.puts.length, 2);
});

test('format and source access policy separate memory and persisted copies; picks and host order share them', async (t) => {
  const w = world(t);
  ok(await w.read());
  ok(await w.read({ hosts: [...ASK.hosts].reverse(), pick: 'standings[].team', offset: 2, maxChars: 20 }));
  assert.equal(w.pages().length, 1);
  const changes: Array<Partial<ReadRequest>> = [{ format: 'text' }, { sourceId: 'other-scores' }, { basis: 'documented-api' },
    { hasDocs: true }, { hosts: ['scores.example'] }, { cadenceS: 600 }, { crawlDelayS: 2 }];
  for (const change of changes) {
    w.advance(3000);
    ok(await w.read(change));
  }
  assert.equal(w.pages().length, changes.length + 1);
  w.evict();
  for (const change of [{}, ...changes]) ok(await w.read(change));
  assert.equal(w.pages().length, changes.length + 1, 'each policy has its own surviving copy');
  assert.equal(new Set(w.stored.puts).size, changes.length + 1);
});

test('addresses carrying caller values never read or write the shared cache', async (t) => {
  const w = world(t);
  const request = { url: 'https://scores.example/search?q=private+question', callerValues: true };
  ok(await w.read(request));
  ok(await w.read(request));
  assert.equal(w.pages().length, 1, 'the existing in-memory source copy is reused');
  w.evict();
  ok(await w.read(request));
  assert.equal(w.pages().length, 2);
  assert.equal(w.stored.matches.length, 0);
  assert.equal(w.stored.puts.length, 0);
});

test('every redirect hop is rechecked for a later refusal before a warm or restored copy is served', async (t) => {
  const w = world(t, { page: (url) => url.hostname === 'scores.example'
    ? new Response(null, { status: 302, headers: { location: 'https://feed.example/middle' } })
    : url.pathname === '/middle'
      ? new Response(null, { status: 302, headers: { location: 'https://feed.example/final' } })
      : new Response(JSON.stringify(SCORES), { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=600' } }) });
  ok(await w.read());
  for (const eviction of [false, true]) {
    w.rows.set('refused:url:https://feed.example/middle', { until: START + 86_400_000, reason: 'the middle hop refused' });
    if (eviction) w.evict();
    const reply = await w.read();
    assert.equal(reply.ok, false);
    assert.match('reason' in reply ? reply.reason : '', /middle hop refused/);
  }
  assert.equal(w.pages().length, 3, 'no source retry can go around the held refusal');
});

test('a later robots refusal at the redirect destination overrides a persisted copy', async (t) => {
  const w = world(t, { page: (url) => url.hostname === 'scores.example'
    ? new Response(null, { status: 302, headers: { location: 'https://feed.example/final' } })
    : new Response(JSON.stringify(SCORES), { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=600' } }) });
  ok(await w.read());
  w.rows.set('robots:https://feed.example', { text: 'User-agent: ShortstopBot\nDisallow: /final\n', until: START + 86_400_000, why: '' });
  w.evict();
  const reply = await w.read();
  assert.equal(reply.ok, false);
  assert.match('reason' in reply ? reply.reason : '', /robots\.txt/);
  assert.equal(w.pages().length, 2);
});

test('live-adapter address holds and host pauses override warm and restored Cache API redirect copies', async (t) => {
  // The refusal bridge and the injected Reader clock must agree on whether the hold has expired.
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const host = 'statsapi.mlb.com';
  for (const kind of ['http-refusal', 'rate-limit'] as const) {
    const w = world(t, { page: (url) => url.pathname === '/start'
      ? new Response(null, { status: 302, headers: { location: `https://${host}/middle` } })
      : url.pathname === '/middle'
        ? new Response(null, { status: 302, headers: { location: `https://${host}/final` } })
        : Response.json(SCORES, { headers: { 'cache-control': 'max-age=600' } }) });
    const asked = { url: `https://${host}/start`, hosts: [host] };
    ok(await w.read(asked));
    assert.equal(w.stored.puts.length, 1);
    const bridge = readerSourceRefusals({ getByName: () => ({
      fetch: (input, init) => w.internal(new Request(input, init)),
    }) }, [host])!;
    await bridge.hold(new URL(`https://${host}/middle`), kind, 86_400);
    for (const eviction of [false, true]) {
      if (eviction) w.evict();
      const reply = await w.read(asked);
      assert.equal(reply.ok, false);
      assert.equal('code' in reply ? reply.code : '', kind === 'rate-limit' ? 'busy' : 'refused');
      assert.equal(w.pages().length, 3, 'the cached redirect must not invite another source read');
      assert.equal(w.stored.puts.length, 1, 'a refusal must not renew the cached copy');
    }
  }
});

test('a fresh warm copy cannot bypass a visit window that has closed', async (t) => {
  const w = world(t, { robots: () => new Response('User-agent: *\nVisit-time: 1200-1201\n') });
  ok(await w.read());
  w.advance(120_000);
  const reply = await w.read();
  assert.equal(reply.ok, false);
  assert.equal('code' in reply ? reply.code : '', 'busy');
  assert.equal(w.pages().length, 1);
});

test('source freshness remains a hard bound when a longer crawl delay makes the refresh busy', async (t) => {
  const w = world(t, { page: () => new Response(JSON.stringify(SCORES), { headers: { 'cache-control': 'max-age=1' } }) });
  ok(await w.read({ crawlDelayS: 30 }));
  w.advance(2000);
  const reply = await w.read({ crawlDelayS: 30 });
  assert.equal(reply.ok, false);
  assert.equal('code' in reply ? reply.code : '', 'busy');
  assert.equal(w.pages().length, 1, 'the source gap was enforced and the expired copy was not served');
});

test('forbidden shared reuse means no memory or persisted hit', async (t) => {
  for (const headers of [{ 'cache-control': 'no-store' }, { 'cache-control': 'private, max-age=600' },
    { 'cache-control': 'no-cache, max-age=600' }, { 'cache-control': 'max-age=0' }, { 'set-cookie': 'session=test' }, { vary: '*' }]) {
    const w = world(t, { page: () => new Response(JSON.stringify(SCORES), { headers }) });
    assert.equal(ok(await w.read()).stale, false, 'a fresh network response is not a held expired copy, even when it cannot be cached');
    ok(await w.read());
    w.evict();
    ok(await w.read());
    assert.equal(w.pages().length, 3, JSON.stringify(headers));
    assert.equal(w.stored.puts.length, 0, JSON.stringify(headers));
  }
});

test('unavailable open, match and put leave the Reader working through memory hits and evictions', async (t) => {
  for (const openCache of [async () => undefined, async () => { throw new Error('unavailable'); },
    async () => ({ match: async () => { throw new Error('unavailable'); }, put: async () => {} }),
    async () => ({ match: async () => undefined, put: async () => { throw new Error('unavailable'); } })]) {
    const w = world(t, { openCache });
    ok(await w.read());
    ok(await w.read());
    assert.equal(w.pages().length, 1);
    w.evict();
    ok(await w.read());
    assert.equal(w.pages().length, 2);
  }
});

test('malformed, oversized, stale or policy-mismatched persisted entries are ignored', async (t) => {
  const w = world(t);
  ok(await w.read());
  const [key] = w.stored.puts;
  const original = await w.stored.rows.get(key!)!.json() as Record<string, unknown>;
  const changes = [{ version: 0 }, { format: 'text' }, { readAt: START + 1000 }, { expires: START },
    { expires: START + 3_600_001 }, { via: ['https://elsewhere.example/'] }, { finalUrl: 'https://feed.example/other' },
    { contentType: 'text/plain\nforged' }, { value: 'not JSON' }, { value: ' '.repeat(2_097_153) }];
  for (const change of changes) {
    w.stored.rows.set(key!, new Response(JSON.stringify({ ...original, ...change }), { headers: { 'content-type': 'application/json' } }));
    w.evict();
    ok(await w.read());
  }
  assert.equal(w.pages().length, changes.length + 1);
});

test('persisted reads bound streaming bytes, not just the advertised Content-Length', async () => {
  let cancelled = false;
  let chunks = 0;
  const api: CopyCacheApi = { put: async () => {}, match: async () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) { chunks++; controller.enqueue(new Uint8Array(1_048_576).fill(32)); },
    cancel() { cancelled = true; },
  }), { headers: { 'content-type': 'application/json' } }) };
  const copies = new SourceCopies(async () => api);
  assert.equal(await copies.get(copyKey(ASK, new URL(ASK.url)), ASK, START), undefined);
  assert.equal(cancelled, true);
  assert.ok(chunks <= 18, `stopped after ${chunks} MiB`);
});

test('JSON picks survive hydration without reusing a cleaned string as the parsed value', async (t) => {
  const data = { note: '```source text```', nested: { value: 'x\u001by' } };
  const w = world(t, { page: () => new Response(JSON.stringify(data)) });
  const first = ok(await w.read({ pick: 'nested.value' }));
  w.evict();
  assert.deepEqual(ok(await w.read({ pick: 'nested.value' })), first);
  assert.equal(w.pages().length, 1);
});

test('source lifetime uses s-maxage, upstream age and Date, rejects ambiguous directives and never raises a short max-age', () => {
  const cases: Array<[Record<string, string>, number]> = [[{}, 1200], [{ 'cache-control': 'max-age=10' }, 10],
    [{ 'cache-control': 'max-age=600,s-maxage="30"', age: '20' }, 10],
    [{ 'cache-control': 'max-age=60', date: new Date(START - 45_000).toUTCString() }, 15],
    [{ 'cache-control': 'max-age=600', age: 'invalid' }, 0], [{ 'cache-control': 'max-age=20,max-age=60' }, 0],
    [{ 'cache-control': 'max-age="60' }, 0], [{ 'cache-control': 'max-age=60,s-maxage=invalid' }, 0],
    [{ 'cache-control': 'private="Set-Cookie",max-age=600' }, 0], [{ 'cache-control': 'max-age=86400' }, 3600]];
  for (const [headers, expected] of cases) assert.equal(sourceLife(new Headers(headers), 1200, 3600, START).ttlS, expected, JSON.stringify(headers));
  for (const directive of ['must-revalidate', 'proxy-revalidate']) {
    assert.equal(sourceLife(new Headers({ 'cache-control': directive }), 1200, 3600, START).staleAllowed, false);
  }
});
