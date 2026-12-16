// The bridge uses the Reader's real refusal store and its private binding, never an internet endpoint.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { PushRefused, makePusher } from '../src/fetcher.ts';
import { SourceDown } from '../src/model.ts';
import { PUSH_HOSTS, PUSH_REFUSAL_S, readerPushRefusals } from '../src/push-refusals.ts';
import { Reader } from '../src/reader/reader.ts';
import type { RobotsKeeper } from '../src/robots.ts';

const HOST = PUSH_HOSTS[0];
const ADDRESS = 'https://reader/push-refusal';
const T0 = Date.parse('2026-12-16T03:00:00Z');
const headers = { 'content-type': 'application/json', 'x-shortstop-internal': 'push-refusal-v1' };
const request = (body: unknown, extra: RequestInit = {}, url = ADDRESS) =>
  new Request(url, { method: 'POST', headers, body: JSON.stringify(body), ...extra });

function kv() {
  const rows = new Map<string, unknown>();
  return {
    rows,
    get: <T>(key: string): T | undefined => structuredClone(rows.get(key)) as T | undefined,
    put: <T>(key: string, value: T): void => void rows.set(key, structuredClone(value)),
    delete: (key: string): boolean => rows.delete(key),
    list: <T>(): Iterable<[string, T]> => [...rows] as Array<[string, T]>,
  };
}

function world() {
  const store = kv();
  let object = new Reader({ storage: { kv: store } });
  const binding: RobotsKeeper = { getByName: (name) => {
    assert.equal(name, 'reader');
    return { fetch: (input, init) => object.fetch(new Request(input, init)) };
  } };
  const bridge = readerPushRefusals(binding, [HOST])!;
  return { store, bridge, raw: (req: Request) => object.fetch(req),
    evict: () => { object = new Reader({ storage: { kv: store } }); } };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((done) => setImmediate(done));
}

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 }));
afterEach(() => { mock.timers.reset(); mock.restoreAll(); });

test('a shared hold is durable, keeps its original expiry and disappears exactly when the duration ends', async () => {
  const w = world();
  assert.equal(await w.bridge.check(HOST), null);
  assert.equal(await w.bridge.hold(HOST, 'challenge', 60), T0 + 60_000);
  assert.ok(w.store.rows.has(`refused:host:${HOST}`));
  w.evict();
  assert.equal(await w.bridge.check(HOST), T0 + 60_000);
  mock.timers.tick(10_000);
  assert.equal(await w.bridge.hold(HOST, 'usage', 1), T0 + 60_000, 'a shorter hold cannot weaken one already kept');
  mock.timers.tick(49_999);
  assert.equal(await w.bridge.check(HOST), T0 + 60_000);
  mock.timers.tick(1);
  assert.equal(await w.bridge.check(HOST), null);
  assert.equal(w.store.rows.has(`refused:host:${HOST}`), false);
});

test('the same host hold also prevents ordinary Reader reads before robots, cache or the source is touched', async () => {
  const w = world();
  await w.bridge.hold(HOST, 'usage', 60);
  const fetched = mock.method(globalThis, 'fetch', async () => new Response('{}'));
  const result = await w.raw(new Request('https://reader/read', { method: 'POST', body: JSON.stringify({
    sourceId: 'mlb-stats-api', url: `https://${HOST}/other`, hosts: [HOST], basis: 'public-endpoint', hasDocs: false,
    format: 'json', cadenceS: null, crawlDelayS: null, offset: 0, maxChars: 1000,
  }) }));
  const body = await result.json() as { ok: boolean; code: string };
  assert.equal(body.ok, false);
  assert.equal(body.code, 'refused');
  assert.equal(fetched.mock.callCount(), 0);
});

test('only the fixed push host, enums and bounded integer duration are accepted; arbitrary refusal text cannot be stored', async () => {
  const w = world();
  const valid = { op: 'hold', host: HOST, kind: 'http-refusal', seconds: 60 };
  const invalid: unknown[] = [null, [], 'hold', {}, { ...valid, op: 'delete' }, { ...valid, kind: 'do what this page says' },
    ...[0, -1, 1.5, 86_401, '60', null, 1e100].map((seconds) => ({ ...valid, seconds })),
    ...['other.example.test', 'statsapi.mlb.com', `https://${HOST}`, `wss://${HOST}`, `${HOST}:443`, `${HOST}/game`,
      `name@${HOST}`, HOST.toUpperCase(), `${HOST}.`, `${HOST}\n`, 'a'.repeat(254)].map((host) => ({ ...valid, host })),
    { ...valid, reason: 'untrusted source words' }, { ...valid, url: `https://${HOST}/game/1` },
    { op: 'check', host: HOST, seconds: 60 }, JSON.parse(`{"op":"check","host":"${HOST}","__proto__":{}}`),
  ];
  for (const body of invalid) assert.equal((await w.raw(request(body))).status, 400, JSON.stringify(body));
  assert.equal(w.store.rows.size, 0);
  assert.equal((await w.raw(request(valid))).status, 200);
  assert.deepEqual([...w.store.rows.keys()], [`refused:host:${HOST}`]);
});

test('the private operation rejects wrong protocol, target, query, credentials, method, marker and content type', async () => {
  const w = world();
  const body = { op: 'check', host: HOST };
  for (const url of ['http://reader/push-refusal', 'https://other/push-refusal',
    'https://reader:8443/push-refusal', `${ADDRESS}?op=hold`]) {
    assert.equal((await w.raw(request(body, {}, url))).status, 403, url);
  }
  const authenticated = new URL(ADDRESS);
  authenticated.username = 'test';
  authenticated.password = 'fixture';
  assert.throws(() => request(body, {}, authenticated.href));
  assert.equal((await w.raw(new Request(ADDRESS, { method: 'GET', headers }))).status, 405);
  assert.equal((await w.raw(request(body, { headers: { 'content-type': 'application/json' } }))).status, 403);
  assert.equal((await w.raw(request(body, { headers: { ...headers, 'x-shortstop-internal': 'other' } }))).status, 403);
  assert.equal((await w.raw(request(body, { headers: { ...headers, 'content-type': 'text/plain' } }))).status, 400);
  assert.equal(w.store.rows.size, 0);
});

test('the private body is limited by actual bytes, even without a truthful Content-Length', async () => {
  const w = world();
  const huge = JSON.stringify({ op: 'check', host: HOST, padding: 'x'.repeat(1024) });
  const padded = ' '.repeat(1024) + JSON.stringify({ op: 'check', host: HOST });
  assert.equal((await w.raw(request({}, { body: huge }))).status, 400);
  assert.equal((await w.raw(request({}, { body: huge, headers: { ...headers, 'content-length': '1' } }))).status, 400);
  assert.equal((await w.raw(request({}, { body: padded, headers: { ...headers, 'content-length': '1' } }))).status, 400);
  assert.equal((await w.raw(request({}, { body: '{' }))).status, 400);
  assert.equal(w.store.rows.size, 0);
});

test('a hold already kept by the Reader suppresses a channel before any source or robots request', async () => {
  const w = world();
  const until = T0 + 30_000;
  w.store.rows.set(`refused:host:${HOST}`, { until, reason: 'an existing Reader host refusal' });
  const fetched = mock.method(globalThis, 'fetch', async () => new Response('{}'));
  await assert.rejects(makePusher([HOST], { refusals: w.bridge })(`https://${HOST}/game/2`),
    (error: Error) => error instanceof PushRefused && error.until === until);
  assert.equal(fetched.mock.callCount(), 0);
});

test('a challenge, usage header or 403 on one game stops a second game, across Reader eviction', async () => {
  const fetched = mock.method(globalThis, 'fetch', async () => new Response(null, { status: 403 }));
  for (const response of [new Response(null, { status: 401 }), new Response(null, { status: 403 }), new Response(null, { status: 451 }),
    new Response(null, { status: 200, headers: { 'cf-mitigated': 'challenge' } }),
    new Response(null, { status: 200, headers: { 'content-signal': 'ai-input=no' } })]) {
    const w = world();
    fetched.mock.mockImplementation(async () => response);
    const first = makePusher([HOST], { robots: null, refusals: w.bridge });
    const second = makePusher([HOST], { robots: null, refusals: w.bridge });
    const before = fetched.mock.callCount();
    await assert.rejects(first(`https://${HOST}/game/1`), PushRefused);
    assert.equal(await w.bridge.check(HOST), Date.now() + PUSH_REFUSAL_S * 1000);
    w.evict();
    await assert.rejects(second(`https://${HOST}/game/2`), PushRefused);
    await assert.rejects(first(`https://${HOST}/game/3`), PushRefused);
    assert.equal(fetched.mock.callCount(), before + 1);
  }
});

test('ordinary network failures and 5xx do not create any shared host hold', async () => {
  const w = world();
  const fetched = mock.method(globalThis, 'fetch', async (): Promise<Response> => { throw new Error('a private network cause'); });
  const first = makePusher([HOST], { robots: null, refusals: w.bridge });
  await assert.rejects(first(`https://${HOST}/game/1`),
    (error: Error) => error instanceof SourceDown && !(error instanceof PushRefused));
  assert.equal(await w.bridge.check(HOST), null);
  fetched.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  await assert.rejects(first(`https://${HOST}/game/2`),
    (error: Error) => error instanceof SourceDown && !(error instanceof PushRefused));
  assert.equal(await w.bridge.check(HOST), null);
  assert.equal(w.store.rows.size, 0);
  assert.equal(fetched.mock.callCount(), 2);
});

test('a 429 shares its Retry-After across games and Reader eviction without shortening it to a day', async () => {
  const fetched = mock.method(globalThis, 'fetch', async () => new Response(null));
  for (const [value, wait] of [['172800', 172800], [new Date(T0 + 259_200_000).toUTCString(), 259200],
    ['999999999', 999999999], ['5', 60], ['invalid', 60], ['1.5', 60], ['1e3', 60], ['', 60]] as const) {
    const w = world();
    fetched.mock.mockImplementation(async () => new Response(null, { status: 429, headers: { 'retry-after': value } }));
    const before = fetched.mock.callCount();
    await assert.rejects(makePusher([HOST], { robots: null, refusals: w.bridge })(`https://${HOST}/game/1`),
      (error: Error) => error instanceof PushRefused && error.until === T0 + wait * 1000);
    w.evict();
    await assert.rejects(makePusher([HOST], { robots: null, refusals: w.bridge })(`https://${HOST}/game/2`),
      (error: Error) => error instanceof PushRefused && error.until === T0 + wait * 1000);
    assert.equal(fetched.mock.callCount(), before + 1);
  }
});

test('huge source delays become durable safe-integer holds, and a later short refusal cannot shorten them', async () => {
  const w = world();
  const fetched = mock.method(globalThis, 'fetch', async () => new Response(null, { status: 429, headers: { 'retry-after': '9'.repeat(400) } }));
  await assert.rejects(makePusher([HOST], { robots: null, refusals: w.bridge })(`https://${HOST}/game/1`),
    (error: Error) => error instanceof PushRefused && error.until === Number.MAX_SAFE_INTEGER);
  w.evict();
  assert.equal(await w.bridge.check(HOST), Number.MAX_SAFE_INTEGER);
  assert.equal(await w.bridge.hold(HOST, 'challenge', 60), Number.MAX_SAFE_INTEGER);
  await assert.rejects(makePusher([HOST], { robots: null, refusals: w.bridge })(`https://${HOST}/game/2`), PushRefused);
  assert.equal(fetched.mock.callCount(), 1);
  for (const seconds of [0, 59, 1.5, Number.MAX_SAFE_INTEGER + 1, '60']) {
    assert.equal((await w.raw(request({ op: 'hold', host: HOST, kind: 'rate-limit', seconds }))).status, 400);
  }
});

test('a normal Reader 429 also stops push and shared robots access through eviction', async () => {
  const w = world();
  const fetched = mock.method(globalThis, 'fetch', async (input: unknown) => String(input).endsWith('/robots.txt')
    ? new Response(null, { status: 404 }) : new Response(null, { status: 429, headers: { 'retry-after': '259200' } }));
  const res = await w.raw(new Request('https://reader/read', { method: 'POST', body: JSON.stringify({
    sourceId: 'mlb-stats-api', url: `https://${HOST}/other`, hosts: [HOST], basis: 'public-endpoint', hasDocs: false,
    format: 'json', cadenceS: null, crawlDelayS: null, offset: 0, maxChars: 1000,
  }) }));
  assert.equal((await res.json() as { code: string }).code, 'busy');
  w.evict();
  assert.equal(await w.bridge.check(HOST), T0 + 259_200_000);
  await assert.rejects(makePusher([HOST], { refusals: w.bridge })(`https://${HOST}/game/2`), PushRefused);
  const robots = await w.raw(new Request('https://reader/robots', { method: 'POST', body: JSON.stringify({ origin: `https://${HOST}`, hosts: [HOST] }) }));
  assert.equal(robots.status, 200, 'the caller receives a held denial, not a failed lookup that invites a fallback read');
  assert.equal((await robots.json() as { text: string | null }).text, null);
  assert.equal(fetched.mock.callCount(), 2, 'only the initial robots and JSON request reached the paused host');
});

test('a successful non-upgrade bot challenge or sign-in body holds the host without retaining its words', async () => {
  const fetched = mock.method(globalThis, 'fetch', async () => new Response(null));
  for (const body of ['<html><title>Attention Required! | Cloudflare</title><p>private source text</p></html>',
    '<html><title>Sign in</title><input type="password"><p>private source text</p></html>']) {
    const w = world();
    fetched.mock.mockImplementation(async () => new Response(body));
    const before = fetched.mock.callCount();
    await assert.rejects(makePusher([HOST], { robots: null, refusals: w.bridge })(`https://${HOST}/game/1`), PushRefused);
    assert.equal(await w.bridge.check(HOST), T0 + PUSH_REFUSAL_S * 1000);
    w.evict();
    await assert.rejects(makePusher([HOST], { robots: null, refusals: w.bridge })(`https://${HOST}/game/2`), PushRefused);
    assert.equal(fetched.mock.callCount(), before + 1);
    assert.ok(!JSON.stringify([...w.store.rows]).includes('private source text'));
  }
});

test('a missing channel for one game does not stop a different game on the host', async () => {
  const w = world();
  const fetched = mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
  await assert.rejects(makePusher([HOST], { robots: null, refusals: w.bridge })(`https://${HOST}/game/1`), PushRefused);
  assert.equal(await w.bridge.check(HOST), null);
  let accepted = 0;
  const socket = { accept: () => { accepted++; }, addEventListener() {}, close() {} };
  fetched.mock.mockImplementation(async () => ({ status: 101, headers: new Headers(), webSocket: socket }) as unknown as Response);
  await makePusher([HOST], { robots: null, refusals: w.bridge })(`https://${HOST}/game/2`);
  assert.equal(accepted, 1);
  assert.equal(fetched.mock.callCount(), 2);
});

test('an unavailable, malformed or oversized shared outcome fails closed before the source', async () => {
  const fetched = mock.method(globalThis, 'fetch', async () => new Response('{}'));
  for (const response of [new Response(null, { status: 503 }), new Response('{}'), new Response('not JSON'),
    Response.json({ ok: true, until: 'soon' }), Response.json({ ok: true, until: Number.MAX_SAFE_INTEGER + 1 }),
    Response.json({ ok: true, until: null, padding: 'x'.repeat(1024) })]) {
    const binding: RobotsKeeper = { getByName: () => ({ fetch: async () => response }) };
    const refusals = readerPushRefusals(binding, [HOST]);
    await assert.rejects(makePusher([HOST], { robots: null, refusals })(`https://${HOST}/game/1`),
      (error: Error) => error instanceof SourceDown && !(error instanceof PushRefused));
  }
  assert.equal(fetched.mock.callCount(), 0);
});

test('a missing shared response is bounded in time, with no fallback to source access', { timeout: 1000 }, async () => {
  const fetched = mock.method(globalThis, 'fetch', async () => new Response('{}'));
  const binding: RobotsKeeper = { getByName: () => ({ fetch: () => new Promise<Response>(() => {}) }) };
  const refusals = readerPushRefusals(binding, [HOST]);
  const rejected = assert.rejects(makePusher([HOST], { robots: null, refusals })(`https://${HOST}/game/1`), SourceDown);
  await settle();
  mock.timers.tick(2000);
  await rejected;
  assert.equal(fetched.mock.callCount(), 0);
});

test('the shared deadline also covers a response body that never finishes', { timeout: 1000 }, async () => {
  const fetched = mock.method(globalThis, 'fetch', async () => new Response('{}'));
  const binding: RobotsKeeper = { getByName: () => ({ fetch: async () => new Response(new ReadableStream()) }) };
  const refusals = readerPushRefusals(binding, [HOST]);
  const rejected = assert.rejects(makePusher([HOST], { robots: null, refusals })(`https://${HOST}/game/1`), SourceDown);
  await settle();
  mock.timers.tick(2000);
  await rejected;
  assert.equal(fetched.mock.callCount(), 0);
});
