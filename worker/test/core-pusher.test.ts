// The platform's outbound WebSocket handshake, with every response and request controlled here.
import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { PushRefused, USER_AGENT, makeFetcher, makePusher } from '../src/fetcher.ts';
import type { PushSocket } from '../src/fetcher.ts';
import { SourceDown } from '../src/model.ts';
import { RobotsBook } from '../src/robots.ts';

const HOST = 'push.example.test';
const URL = `https://${HOST}/game/869914`;

function socket(): PushSocket & { accepted: number; closed: number } {
  return { accepted: 0, closed: 0, accept() { this.accepted++; }, addEventListener() {}, close() { this.closed++; } };
}

const upgrade = (channel: PushSocket, headers: RequestInit['headers'] = {}): Response =>
  ({ status: 101, headers: new Headers(headers), webSocket: channel }) as unknown as Response;

afterEach(() => { mock.timers.reset(); mock.restoreAll(); });

test('a channel uses the fixed host rule, honest agent and a signature, with no redirect followed', async () => {
  const channel = socket();
  const signed: string[] = [];
  const fetched = mock.method(globalThis, 'fetch', async (_url: unknown, _init?: RequestInit) => upgrade(channel));
  const opened = await makePusher([HOST], {
    robots: null,
    sign: async (url) => {
      signed.push(url.href);
      return { signature: 'a test signature', 'signature-agent': '"https://shortstop.sh"', 'user-agent': 'not the bot' };
    },
  })(URL);
  assert.equal(opened, channel);
  assert.equal(channel.accepted, 1);
  assert.deepEqual(signed, [URL]);
  const [target, init] = fetched.mock.calls[0].arguments;
  assert.equal(String(target), URL);
  const headers = new Headers(init?.headers);
  assert.equal(headers.get('user-agent'), USER_AGENT);
  assert.equal(headers.get('upgrade'), 'websocket');
  assert.equal(headers.get('signature'), 'a test signature');
  assert.equal(headers.get('signature-agent'), '"https://shortstop.sh"');
  assert.equal(headers.get('cookie'), null);
  assert.equal(headers.get('referer'), null);
  assert.equal(init?.redirect, 'manual');
  assert.ok(init?.signal instanceof AbortSignal);
});

test('an address off the list or with a scheme, port or credentials the rule refuses is never fetched', async () => {
  const fetched = mock.method(globalThis, 'fetch', async () => new Response('{}'));
  const open = makePusher([HOST], { robots: null });
  for (const url of ['not an address', `http://${HOST}/`, `https://${HOST}:8443/`, `https://user:pass@${HOST}/`, 'https://other.example.test/']) {
    await assert.rejects(open(url), PushRefused, url);
  }
  assert.equal(fetched.mock.callCount(), 0);
});

test('robots.txt is read with the declared agent before a socket is asked for, and its outcome is reused', async () => {
  const requests: string[] = [];
  const fetched = mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    requests.push(String(url));
    assert.equal(new Headers(init?.headers).get('user-agent'), USER_AGENT);
    return String(url).endsWith('/robots.txt') ? new Response('', { status: 404 }) : upgrade(socket());
  });
  const open = makePusher([HOST]);
  await open(URL);
  await open(URL);
  assert.deepEqual(requests, [`https://${HOST}/robots.txt`, URL, URL]);
  assert.equal(fetched.mock.callCount(), 3);
});

test('a robots refusal, usage preference or unreadable robots file means no request for the channel', async () => {
  const fetched = mock.method(globalThis, 'fetch', async () => upgrade(socket()));
  const files = [
    { status: 200, text: 'User-agent: ShortstopBot\nDisallow: /game/' },
    { status: 200, text: 'User-agent: *\nContent-Signal: ai-input=no' },
    { status: 503, text: '' },
  ];
  for (const file of files) {
    await assert.rejects(makePusher([HOST], { robots: new RobotsBook(async () => file) })(URL), SourceDown);
  }
  assert.equal(fetched.mock.callCount(), 0);
});

test('a failed signer stops before a request and its private cause is not exposed', async () => {
  const fetched = mock.method(globalThis, 'fetch', async () => upgrade(socket()));
  await assert.rejects(makePusher([HOST], { robots: null, sign: async () => { throw new Error('private cause'); } })(URL),
    (error: Error) => error instanceof SourceDown && error.message === `${HOST}: request not signed`);
  assert.equal(fetched.mock.callCount(), 0);
});

test('a reconnect cannot reopen the source channel sooner than its robots crawl delay', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const fetched = mock.method(globalThis, 'fetch', async () => upgrade(socket()));
  const robots = new RobotsBook(async () => ({ status: 200, text: 'User-agent: ShortstopBot\nAllow: /\nCrawl-delay: 12.5' }));
  const open = makePusher([HOST], { robots });
  await open(URL);
  await assert.rejects(open(URL), /robots.txt delay has not passed/);
  mock.timers.tick(12_499);
  await assert.rejects(open(URL), /robots.txt delay has not passed/);
  assert.equal(fetched.mock.callCount(), 1);
  mock.timers.tick(1);
  await open(URL);
  assert.equal(fetched.mock.callCount(), 2);
});

test('redirects and every non-upgrade except a server failure are refusals, never followed or accepted', async () => {
  const fetched = mock.method(globalThis, 'fetch', async () => new Response(null));
  for (const status of [200, 301, 302, 401, 403, 404, 429, 451]) {
    fetched.mock.mockImplementation(async () => new Response(null, { status, headers: { location: 'https://other.example.test/' } }));
    await assert.rejects(makePusher([HOST], { robots: null })(URL), PushRefused, String(status));
  }
  assert.equal(fetched.mock.callCount(), 8);
});

test('a usage refusal or challenge closes even an upgraded socket and is not a retryable failure', async () => {
  const fetched = mock.method(globalThis, 'fetch', async () => new Response(null));
  for (const headers of [{ 'content-signal': 'ai-input=no' }, { 'content-usage': 'ai-use=n' }, { 'cf-mitigated': 'challenge' }]) {
    const channel = socket();
    fetched.mock.mockImplementation(async () => upgrade(channel, headers));
    await assert.rejects(makePusher([HOST], { robots: null })(URL), PushRefused);
    assert.equal(channel.accepted, 0);
    assert.equal(channel.closed, 1);
  }
});

test('a 5xx and a dropped connection are transient; their body and private cause are not exposed', async () => {
  const fetched = mock.method(globalThis, 'fetch', async () => new Response('private body', { status: 503 }));
  await assert.rejects(makePusher([HOST], { robots: null })(URL),
    (error: Error) => error instanceof SourceDown && !(error instanceof PushRefused) && error.message === `${HOST}: the push channel answered 503`);
  fetched.mock.mockImplementation(async () => { throw new Error('private connection cause'); });
  await assert.rejects(makePusher([HOST], { robots: null })(URL),
    (error: Error) => error instanceof SourceDown && !(error instanceof PushRefused) && error.message === `${HOST}: no answer`);
});

test('a stalled handshake is aborted within its limit and not retried by the pusher', { timeout: 1000 }, async () => {
  const fetched = mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
  }));
  const start = Date.now();
  await assert.rejects(makePusher([HOST], { robots: null, timeoutMs: 25 })(URL),
    (error: Error) => error instanceof SourceDown && error.message === `${HOST}: timed out`);
  assert.ok(Date.now() - start < 2000);
  assert.equal(fetched.mock.callCount(), 1);
});

test('a successful handshake clears its timeout, so it cannot abort an established channel', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  let signal: AbortSignal | null = null;
  const channel = socket();
  mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    signal = init?.signal ?? null;
    return upgrade(channel);
  });
  await makePusher([HOST], { robots: null, timeoutMs: 100 })(URL);
  mock.timers.tick(1000);
  assert.ok(signal);
  assert.equal((signal as AbortSignal).aborted, false);
  assert.equal(channel.closed, 0);
});

test('a non-upgrade body is inspected only through 32 KiB and a cloned cancellation cannot stall refusal', { timeout: 1000 }, async () => {
  const holds: Array<[string, string, number]> = [];
  const refusals = { check: async () => null, hold: async (host: string, kind: string, seconds: number) => {
    holds.push([host, kind, seconds]); return Date.now() + seconds * 1000;
  } };
  const fetched = mock.method(globalThis, 'fetch', async () => new Response(''));
  for (const pad of [0, 32_768]) {
    const response = new Response(' '.repeat(pad) + '<html>Sorry, you have been blocked</html>', { headers: { 'content-length': '1' } });
    fetched.mock.mockImplementation(async () => response.clone());
    const before = holds.length;
    await assert.rejects(makePusher([HOST], { robots: null, refusals })(URL), PushRefused);
    assert.equal(holds.length, before + (pad === 0 ? 1 : 0));
    assert.equal(holds.at(-1)?.[1], 'challenge');
    await response.body?.cancel();
  }
});

test('a stalled non-upgrade body shares the handshake deadline and does not create a host refusal', { timeout: 1000 }, async () => {
  let cancelled = false;
  const res = new Response(new ReadableStream({ cancel: () => { cancelled = true; } }));
  mock.method(globalThis, 'fetch', async () => res);
  const holds: unknown[] = [];
  const refusals = { check: async () => null, hold: async () => { holds.push(1); return Date.now() + 60_000; } };
  await assert.rejects(makePusher([HOST], { robots: null, timeoutMs: 25, refusals })(URL),
    (error: Error) => error instanceof SourceDown && !(error instanceof PushRefused) && /timed out$/.test(error.message));
  assert.equal(cancelled, true);
  assert.equal(holds.length, 0);
});

test('a broken non-refusal body is transient and its private error is never exposed', async () => {
  const holds: unknown[] = [];
  const refusals = { check: async () => null, hold: async () => { holds.push(1); return Date.now() + 60_000; } };
  mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start: (controller) => controller.error(new Error('private source failure')),
  })));
  await assert.rejects(makePusher([HOST], { robots: null, refusals })(URL),
    (error: Error) => error instanceof SourceDown && !(error instanceof PushRefused) && error.message === `${HOST}: no answer`);
  assert.equal(holds.length, 0);
});

test('an upgrade the platform cannot accept is closed and returned as a bounded failure', async () => {
  const channel = socket();
  channel.accept = () => { throw new Error('private platform error'); };
  mock.method(globalThis, 'fetch', async () => upgrade(channel));
  await assert.rejects(makePusher([HOST], { robots: null })(URL),
    (error: Error) => error instanceof SourceDown && error.message === `${HOST}: push channel not accepted`);
  assert.equal(channel.closed, 1);
});

test('the fetcher keeps a robots delay apart from a cache lifetime so a pushed read can respect it', async () => {
  const robots = new RobotsBook(async () => ({ status: 200, text: 'User-agent: ShortstopBot\nAllow: /\nCrawl-delay: 12.5' }));
  mock.method(globalThis, 'fetch', async () => new Response('{}', { headers: { 'cache-control': 'max-age=30' } }));
  const got = await makeFetcher([HOST], { robots })(URL);
  assert.ok(got.maxAge !== null && got.maxAge > 0 && got.maxAge <= 30);
  assert.equal(Math.round(got.maxAge * 1000), Date.parse(got.freshUntil!) - Date.parse(got.received));
  assert.equal(got.minGap, 12.5);
});
