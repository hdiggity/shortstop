// Only disposable in-memory stores, caches, network and clocks; no platform or product storage is touched.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Budget, LIMITS, Reader } from '../src/reader/reader.ts';
import type { ReadReply, ReadRequest } from '../src/reader/reader.ts';
import type { CopyCacheApi } from '../src/reader/cache.ts';

const DAY = 86_400_000;
const START = Date.parse('2026-12-15T12:00:00Z');
const UTC_DAY = Math.floor(START / DAY);
const BUDGET = 'budget:day';
const ASK: ReadRequest = { sourceId: 'budget-example', url: 'https://scores.example/standings', hosts: ['scores.example'],
  basis: 'public-endpoint', hasDocs: false, format: 'json', cadenceS: 1200, crawlDelayS: null, offset: 0, maxChars: 12000 };
type Snapshot = { day: number; reads: number; recent: number[] };
const seed = (reads: number, day = UTC_DAY, recent: number[] = []): Snapshot => ({ day, reads, recent });
type Write = { key: string; value: unknown };

function world(t: TestContext, initial?: unknown) {
  let now = START;
  let failedGet = false, failedPut = false, ambiguousPut = false;
  const rows = new Map<string, unknown>(initial === undefined ? [] : [[BUDGET, structuredClone(initial)]]);
  const attempts: Write[] = [], writes: Write[] = [], calls: Array<{ url: string; count: Snapshot }> = [];
  const copies = new Map<string, Response>();
  const kv = {
    get: <T>(key: string): T | undefined => {
      if (key === BUDGET && failedGet) throw new Error('private storage diagnostic');
      return structuredClone(rows.get(key)) as T | undefined;
    },
    put: (key: string, value: unknown): void => {
      attempts.push({ key, value: structuredClone(value) });
      if (key === BUDGET && failedPut) throw new Error('private storage diagnostic');
      rows.set(key, structuredClone(value));
      writes.push({ key, value: structuredClone(value) });
      if (key === BUDGET && ambiguousPut) throw new Error('write committed before a synthetic failure');
    },
    delete: (key: string): boolean => rows.delete(key),
    list: <T>(): Iterable<[string, T]> => [...rows] as Array<[string, T]>,
  };
  const cache: CopyCacheApi = {
    match: async (request) => copies.get(request.url)?.clone(),
    put: async (request, response) => { copies.set(request.url, response.clone()); },
  };
  const fake = async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const count = structuredClone(rows.get(BUDGET)) as Snapshot;
    assert.ok(count && count.day === Math.floor(now / DAY) && count.reads > 0, 'admission is durable before fetch');
    calls.push({ url: url.href, count });
    return url.pathname === '/robots.txt' ? new Response(null, { status: 404 })
      : new Response('{"standings":[{"team":"BUF","points":43}]}',
        { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=1200' } });
  };
  t.mock.method(globalThis, 'fetch', fake);
  const make = () => new Reader({ storage: { kv } }, {}, { fetch: fake, now: () => now,
    sleep: async (ms) => { now += ms; }, openCache: async () => cache });
  let reader = make();
  return { rows, writes, attempts, calls,
    count: () => structuredClone(rows.get(BUDGET)) as Snapshot,
    summary: () => { const { day, reads } = rows.get(BUDGET) as Snapshot; return { day, reads }; },
    counts: () => writes.filter((item) => item.key === BUDGET),
    advance: (ms: number) => { now += ms; },
    time: (value: number) => { now = value; },
    failRead: (value = true) => { failedGet = value; },
    failWrite: (value = true) => { failedPut = value; },
    commitThenFail: (value = true) => { ambiguousPut = value; },
    evict: () => { reader = make(); },
    keepRobots: () => rows.set(`robots:https://scores.example`, { text: '', until: now + DAY, why: '' }),
    async read(over: Partial<ReadRequest> = {}): Promise<ReadReply> {
      const response = await reader.fetch(new Request('https://reader/read', { method: 'POST', body: JSON.stringify({ ...ASK, ...over }) }));
      assert.equal(response.status, 200);
      return await response.json() as ReadReply;
    },
    robots: () => reader.fetch(new Request('https://reader/robots', { method: 'POST',
      body: JSON.stringify({ origin: 'https://scores.example', hosts: ['scores.example'] }) })),
  };
}

function ok(reply: ReadReply): Extract<ReadReply, { ok: true }> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply as Extract<ReadReply, { ok: true }>;
}
function busy(reply: ReadReply): Extract<ReadReply, { ok: false }> {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  const failure = reply as Extract<ReadReply, { ok: false }>;
  assert.equal(failure.code, 'busy');
  return failure;
}

test('robots and source admissions persist before fetch in one global record without caller identity or body', async (t) => {
  const w = world(t);
  assert.equal(w.writes.length, 0, 'construction is read-only');
  ok(await w.read({ client: 'a'.repeat(16) + '-' + 'b'.repeat(16), callerValues: true }));
  assert.deepEqual(w.calls.map((call) => call.count), [seed(1, UTC_DAY, [START]), seed(2, UTC_DAY, [START, START])]);
  assert.deepEqual(w.counts().map((write) => write.value), w.calls.map((call) => call.count));
  assert.deepEqual(w.summary(), { day: UTC_DAY, reads: 2 });
  assert.ok(w.counts().every((write) => write.key === BUDGET && Object.keys(write.value as object).sort().join(',') === 'day,reads,recent'));
  assert.doesNotMatch(JSON.stringify(w.counts()), /aaaa|bbbb|standings|scores\.example|BUF|client|address|hash|url/);
});

test('the last two daily admissions survive repeated eviction and an uncached read cannot renew the budget', async (t) => {
  const w = world(t, seed(LIMITS.perDay - 2));
  ok(await w.read());
  assert.equal(w.count().reads, LIMITS.perDay);
  assert.equal(w.calls.length, 2);
  for (let i = 0; i < 3; i++) {
    w.evict();
    assert.match(busy(await w.read({ url: `https://scores.example/uncached-${i}` })).reason, /10000 reads for today are spent/);
  }
  assert.equal(w.calls.length, 2);
  assert.equal(w.counts().length, 2);
});

test('a final robots admission consumes the daily slot before a source read, including shared POST /robots', async (t) => {
  const w = world(t, seed(LIMITS.perDay - 1));
  assert.equal((await w.robots()).status, 200);
  assert.deepEqual(w.summary(), { day: UTC_DAY, reads: LIMITS.perDay });
  w.evict();
  busy(await w.read());
  assert.equal(w.calls.length, 1);
  assert.ok(w.calls[0]!.url.endsWith('/robots.txt'));
});

test('failed global admission writes send neither robots nor source traffic, and successful retries stay counted', async (t) => {
  for (const hasRobots of [false, true]) {
    const w = world(t, seed(123));
    if (hasRobots) w.keepRobots();
    w.failWrite();
    const failure = busy(await w.read({ client: 'a'.repeat(16) }));
    assert.equal(failure.reason, "the reader's daily read count is unavailable");
    assert.doesNotMatch(JSON.stringify(failure), /private|diagnostic/);
    assert.equal(w.calls.length, 0);
    assert.equal(w.count().reads, 123);
    w.failWrite(false);
    ok(await w.read({ client: 'a'.repeat(16) }));
    assert.equal(w.count().reads, hasRobots ? 124 : 125);
    assert.equal(w.calls.length, hasRobots ? 1 : 2);
  }
});

test('a failed write does not consume caller shares or the in-memory minute window', async (t) => {
  const w = world(t); w.keepRobots();
  w.failWrite();
  for (let i = 0; i < 30; i++) busy(await w.read({ client: 'a'.repeat(16) }));
  assert.equal(w.calls.length, 0);
  w.failWrite(false);
  for (let i = 0; i < LIMITS.callerPerMinute; i++) ok(await w.read({ client: 'a'.repeat(16), url: `https://scores.example/read-${i}` }));
  assert.match(busy(await w.read({ client: 'a'.repeat(16), url: 'https://scores.example/too-many' })).reason, /6 reads a minute/);
  assert.equal(w.count().reads, LIMITS.callerPerMinute);
});

test('an ambiguous put failure cannot admit traffic or lose the saved count after eviction', async (t) => {
  const w = world(t, seed(9)); w.keepRobots();
  w.commitThenFail();
  busy(await w.read());
  assert.equal(w.calls.length, 0);
  assert.equal(w.count().reads, 10, 'the fake committed and then threw');
  w.commitThenFail(false); w.evict();
  ok(await w.read());
  assert.equal(w.count().reads, 11);
});

test('an ambiguous put is also restored without eviction, including its saved rolling window', async (t) => {
  const w = world(t, seed(9)); w.keepRobots();
  w.commitThenFail();
  busy(await w.read());
  w.commitThenFail(false);
  ok(await w.read());
  assert.deepEqual(w.count(), seed(11, UTC_DAY, [START, START + 1000]));
  assert.equal(w.calls.length, 1);
});

test('failed restore blocks new reads until a valid count can be read again', async (t) => {
  const w = world(t, seed(LIMITS.perDay));
  w.failRead(); w.evict();
  busy(await w.read());
  assert.equal(w.calls.length, 0);
  assert.equal(w.writes.length, 0);
  w.failRead(false);
  assert.match(busy(await w.read()).reason, /10000 reads for today are spent/);
  assert.equal(w.calls.length, 0);
});

test('malformed count metadata fails closed instead of treating eviction as a fresh day', async (t) => {
  for (const saved of [null, [], {}, { day: UTC_DAY }, { day: UTC_DAY, reads: 1 }, seed(-1), seed(0, -1), seed(0.5),
    seed(0, UTC_DAY + 0.5), seed(Number.MAX_SAFE_INTEGER + 1), { ...seed(1), client: 'a'.repeat(16) },
    { ...seed(1), recent: null }, { ...seed(1), recent: [1, '2'] }, seed(1, UTC_DAY, [-1]),
    seed(1, UTC_DAY, [START, START - 1]), seed(1, UTC_DAY, Array(21).fill(START)),
    seed(1, UTC_DAY, [Number.MAX_SAFE_INTEGER + 1]), seed(1, UTC_DAY, [(UTC_DAY + 1) * DAY])]) {
    const w = world(t, saved);
    assert.equal(busy(await w.read()).reason, "the reader's daily read count is unavailable");
    assert.equal(w.calls.length, 0);
    assert.equal(w.writes.length, 0);
  }
});

test('memory and Cache API hits remain available with unreadable budget storage and never charge a read', async (t) => {
  const w = world(t);
  const first = ok(await w.read());
  const writes = w.writes.length;
  w.failRead(); w.failWrite();
  assert.equal(ok(await w.read()).readAt, first.readAt);
  w.evict(); w.advance(1000);
  assert.equal(ok(await w.read()).ageS, 1);
  assert.equal(w.calls.length, 2);
  assert.equal(w.writes.length, writes);
  busy(await w.read({ url: 'https://scores.example/new-read' }));
  assert.equal(w.calls.length, 2);
});

test('cached answers are still available at the exhausted daily limit, including after eviction', async (t) => {
  const w = world(t, seed(LIMITS.perDay - 2));
  const first = ok(await w.read());
  ok(await w.read()); w.evict();
  assert.equal(ok(await w.read()).readAt, first.readAt);
  assert.equal(w.count().reads, LIMITS.perDay);
  assert.equal(w.calls.length, 2);
});

test('only a forward UTC midnight renews the day, persisted on admission and retained through another eviction', async (t) => {
  const w = world(t, seed(LIMITS.perDay));
  w.time((UTC_DAY + 1) * DAY - 1);
  assert.equal(busy(await w.read()).retryAfterS, 1);
  assert.equal(w.calls.length, 0);
  assert.equal(w.counts().length, 0);
  w.time((UTC_DAY + 1) * DAY);
  ok(await w.read());
  assert.deepEqual(w.summary(), { day: UTC_DAY + 1, reads: 2 });
  w.evict();
  ok(await w.read({ url: 'https://scores.example/next' }));
  assert.deepEqual(w.summary(), { day: UTC_DAY + 1, reads: 3 });
});

test('a backward clock cannot reset a stored later day or its count', async (t) => {
  const w = world(t, seed(LIMITS.perDay));
  w.time(START - DAY); w.evict();
  busy(await w.read());
  assert.deepEqual(w.summary(), { day: UTC_DAY, reads: LIMITS.perDay });
  assert.equal(w.writes.length, 0);
  assert.equal(w.calls.length, 0);
  w.time(START);
  assert.match(busy(await w.read()).reason, /10000 reads for today are spent/);
  w.time((UTC_DAY + 1) * DAY);
  ok(await w.read());
  assert.deepEqual(w.summary(), { day: UTC_DAY + 1, reads: 2 });
});

test('failed rollover writes keep traffic stopped and retry the new day instead of dropping the old stored total', async (t) => {
  const w = world(t, seed(LIMITS.perDay));
  w.time((UTC_DAY + 1) * DAY); w.failWrite();
  busy(await w.read());
  assert.deepEqual(w.summary(), { day: UTC_DAY, reads: LIMITS.perDay });
  assert.equal(w.calls.length, 0);
  w.failWrite(false); w.evict();
  ok(await w.read());
  assert.deepEqual(w.summary(), { day: UTC_DAY + 1, reads: 2 });
});

test('coalesced reads of one address consume only one robots admission and one source admission', async (t) => {
  const w = world(t);
  const replies = await Promise.all([w.read(), w.read(), w.read()]);
  assert.ok(replies.every((reply) => reply.ok));
  assert.equal(w.calls.length, 2);
  assert.deepEqual(w.summary(), { day: UTC_DAY, reads: 2 });
});

test('the global rolling minute survives eviction and expires admissions at the original millisecond boundary', () => {
  const rows = new Map<string, unknown>();
  const store = { get: <T>(key: string) => rows.get(key) as T | undefined, put: (key: string, value: unknown) => { rows.set(key, structuredClone(value)); } };
  const make = () => new Budget(LIMITS.perMinute, LIMITS.perDay, "the reader's", store);
  const budget = make();
  for (let i = 0; i < LIMITS.perMinute; i++) assert.equal(budget.take(START + i).ok, true);
  const spent = budget.check(START + 30_000);
  assert.equal(spent.ok, false);
  if (!spent.ok) assert.match(spent.reason, /20 reads a minute/);
  assert.equal(budget.take(START + 60_000).ok, true);
  assert.deepEqual(rows.get(BUDGET), seed(21, UTC_DAY, [...Array.from({ length: 19 }, (_, i) => START + i + 1), START + 60_000]));
  const restored = make();
  assert.equal(restored.check(START + 60_000).ok, false, 'the full minute remains spent after eviction');
  assert.equal(restored.take(START + 60_001).ok, true);
  assert.deepEqual(rows.get(BUDGET), seed(22, UTC_DAY, [...Array.from({ length: 18 }, (_, i) => START + i + 2), START + 60_000, START + 60_001]));
});

test('Reader eviction cannot renew a spent global minute or admit a robots read early', async (t) => {
  const recent = Array.from({ length: LIMITS.perMinute }, (_, i) => START - 59_999 + i * 100);
  const w = world(t, seed(300, UTC_DAY, recent));
  assert.match(busy(await w.read()).reason, /20 reads a minute/);
  w.evict();
  assert.match(busy(await w.read()).reason, /20 reads a minute/);
  assert.equal(w.calls.length, 0);
  assert.equal(w.writes.length, 0);
  w.advance(1);
  assert.match(busy(await w.read()).reason, /20 reads a minute/, 'only the single robots admission fits');
  assert.equal(w.calls.length, 1);
  assert.equal(w.count().reads, 301);
  assert.equal(w.count().recent.length, 20);
  w.advance(1900);
  ok(await w.read());
  assert.equal(w.count().reads, 302);
  assert.equal(w.count().recent.length, 2, 'expired timestamps are dropped, not shifted to the eviction time');
});

test('UTC midnight resets the day total while the previous minute still limits reads through eviction', async (t) => {
  const midnight = (UTC_DAY + 1) * DAY;
  const recent = Array.from({ length: LIMITS.perMinute }, (_, i) => midnight - 10_000 + i);
  const w = world(t, seed(LIMITS.perDay, UTC_DAY, recent));
  w.time(midnight); w.evict();
  assert.match(busy(await w.read()).reason, /20 reads a minute/);
  assert.deepEqual(w.count(), seed(LIMITS.perDay, UTC_DAY, recent), 'a denied read does not rewrite the record');
  w.evict();
  assert.match(busy(await w.read()).reason, /20 reads a minute/);
  w.time(midnight + 50_000);
  assert.match(busy(await w.read()).reason, /20 reads a minute/);
  assert.equal(w.calls.length, 1, 'the first old admission expires, allowing only robots');
  assert.deepEqual(w.summary(), { day: UTC_DAY + 1, reads: 1 });
  w.time(midnight + 50_019); w.evict();
  ok(await w.read());
  assert.deepEqual(w.summary(), { day: UTC_DAY + 1, reads: 2 });
  assert.deepEqual(w.count().recent, [midnight + 50_000, midnight + 50_019]);
});

test('a future timestamp or same-day clock rollback fails closed without rewriting an aggregate window', async (t) => {
  const w = world(t, seed(1, UTC_DAY, [START + 1000]));
  busy(await w.read());
  assert.equal(w.calls.length, 0); assert.equal(w.writes.length, 0);
  w.time(START + 1000);
  ok(await w.read());
  const held = w.count(); const calls = w.calls.length; const writes = w.writes.length;
  w.time(START + 999); w.evict();
  busy(await w.read({ url: 'https://scores.example/after-rollback' }));
  assert.deepEqual(w.count(), held);
  assert.equal(w.calls.length, calls); assert.equal(w.writes.length, writes);
});

test('expired restored timestamps do not occupy the new minute or grow the bounded aggregate', async (t) => {
  const recent = Array.from({ length: LIMITS.perMinute }, (_, i) => START - 60_000 - i).reverse();
  const w = world(t, seed(100, UTC_DAY, recent));
  ok(await w.read());
  assert.deepEqual(w.count(), seed(102, UTC_DAY, [START, START]));
});

test('a cache hit at an exhausted global minute leaves the restored window and storage untouched', async (t) => {
  const w = world(t);
  ok(await w.read());
  const recent = Array.from({ length: LIMITS.perMinute }, () => START);
  w.rows.set(BUDGET, seed(500, UTC_DAY, recent)); w.evict();
  const writes = w.writes.length;
  ok(await w.read());
  assert.equal(w.writes.length, writes);
  assert.equal(w.calls.length, 2);
  assert.deepEqual(w.count(), seed(500, UTC_DAY, recent));
  assert.match(busy(await w.read({ url: 'https://scores.example/new' })).reason, /20 reads a minute/);
});
