// A real Room, driven by a fake source's push messages, feed responses and clock. No network is used.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, beforeEach, mock, test } from 'node:test';
import type { PushSocket } from '../src/fetcher.ts';
import type { RobotsKeeper } from '../src/robots.ts';
import { BASEBALL, HOST, PITCHES, PUSH_HOST, fake, read } from './fake-adapter.ts';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './adapters/index.ts') return { url: new URL('./fake-adapter.ts', import.meta.url).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { Room } = await import('../src/room.ts');
const { Reader } = await import('../src/reader/reader.ts');

const START = Date.parse('2026-12-15T02:00:00Z');
const STAMP = '20261215_020000';
const KEY = BASEBALL.key;
const message = (stamp: string) => JSON.stringify({ gamePk: 869914, timeStamp: stamp });

class Socket implements PushSocket {
  accepted = 0;
  closed = 0;
  private listeners = new Map<string, Array<(...args: any[]) => void>>();
  accept(): void { this.accepted++; }
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close' | 'error', listener: () => void): void;
  addEventListener(type: string, listener: (...args: any[]) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: 'message' | 'close' | 'error', data?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(...(type === 'message' ? [{ data }] : []));
  }
  close(): void { this.closed++; this.emit('close'); }
}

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

function room(store = kv(), key = KEY, shared: RobotsKeeper | null = keeper) {
  const object = new Room({ storage: { kv: store } }, shared ? { READER: shared } : undefined);
  return { store, get: (route: string) => object.fetch(new Request(`https://room/${route}?key=${key}`)) };
}

async function listen(res: Response) {
  assert.equal(res.status, 200);
  assert.ok(res.body);
  const reader = res.body.getReader();
  const heard: Array<{ event: string; data: any }> = [];
  let closed = false;
  const pumping = (async () => {
    const decoder = new TextDecoder();
    let pending = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = pending.indexOf('\n\n')) !== -1) {
        const lines = pending.slice(0, end).split('\n');
        pending = pending.slice(end + 2);
        const event = lines.find((line) => line.startsWith('event: '))?.slice(7);
        const data = lines.find((line) => line.startsWith('data: '))?.slice(6);
        assert.ok(event && data);
        heard.push({ event, data: JSON.parse(data) });
      }
    }
    closed = true;
  })();
  await settle();
  return { heard, closed: () => closed, leave: async () => { await reader.cancel(); await pumping; } };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function settleUntil(done: () => boolean): Promise<void> {
  // Native WebCrypto completes on real I/O turns, independently of the mocked timers.
  const deadline = performance.now() + 2000;
  while (!done() && performance.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
}

async function tick(ms: number): Promise<void> {
  await settle();
  mock.timers.tick(ms);
  await settle();
}

const upgrade = (socket: Socket): Response => ({ status: 101, headers: new Headers(), webSocket: socket }) as unknown as Response;
let channels: Socket[] = [];
let opens: number[] = [];
let feedCalls: Array<{ at: number; url: string }> = [];
let open: () => Promise<Response>;
let holdRead: Promise<void> | null = null;
let keeper: RobotsKeeper;
let readerStore: ReturnType<typeof kv>;
let sharedChecks = 0;
let feedStatus = 200;
let evictReader = (): void => {};

beforeEach(() => {
  fake.reset();
  fake.enablePush();
  fake.reads.set('869914', [read(BASEBALL, PITCHES.slice(0, 1), { pace: 10, asOf: STAMP })]);
  channels = [];
  opens = [];
  feedCalls = [];
  holdRead = null;
  sharedChecks = 0;
  feedStatus = 200;
  open = async () => {
    const socket = new Socket();
    channels.push(socket);
    return upgrade(socket);
  };
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  mock.method(console, 'warn', () => {});
  mock.method(globalThis, 'fetch', async (target: URL, _init?: RequestInit) => {
    const url = new URL(String(target));
    if (url.pathname === '/robots.txt') return new Response('', { status: 404 });
    if (url.hostname === PUSH_HOST) {
      opens.push(Date.now() - START);
      return open();
    }
    feedCalls.push({ at: Date.now() - START, url: url.href });
    if (holdRead) await holdRead;
    return new Response('{}', { status: feedStatus, headers: { 'cache-control': 'max-age=10' } });
  });
  readerStore = kv();
  const makeReader = () => new Reader({ storage: { kv: readerStore } }, undefined, { pushHosts: [PUSH_HOST], sourceHosts: [HOST] });
  let reader = makeReader();
  evictReader = () => { reader = makeReader(); };
  keeper = { getByName: () => ({ fetch: (url, init) => {
    if (url.endsWith('/push-refusal') && typeof init?.body === 'string' && JSON.parse(init.body).op === 'check') sharedChecks++;
    return reader.fetch(new Request(url, init));
  } }) };
});

afterEach(() => { mock.timers.reset(); mock.restoreAll(); });

test('only a held stream opens a channel, shared by all viewers, and the last viewer closes it', async () => {
  const w = room();
  await w.get('state');
  assert.equal(opens.length, 0);
  const first = await listen(await w.get('stream'));
  const second = await listen(await w.get('stream'));
  assert.equal(opens.length, 1);
  assert.equal(channels[0].accepted, 1);
  await first.leave();
  assert.equal(channels[0].closed, 0);
  await second.leave();
  assert.equal(channels[0].closed, 1);
  const reads = feedCalls.length;
  const checks = sharedChecks;
  channels[0].emit('message', message('20261215_020020')); // an event queued before close is no longer news
  await tick(60_000);
  assert.equal(feedCalls.length, reads);
  assert.equal(sharedChecks, checks);
  assert.equal(opens.length, 1);
  const later = await listen(await w.get('stream'));
  assert.equal(opens.length, 2);
  assert.equal(channels[1].accepted, 1);
  await later.leave();
  assert.equal(channels[1].closed, 1);
});

test('a pushed change is read at three seconds instead of the ten-second poll, coalescing the newest stamp', async () => {
  fake.reads.set('869914', [
    read(BASEBALL, PITCHES.slice(0, 1), { pace: 10, asOf: STAMP }),
    read(BASEBALL, PITCHES.slice(0, 3), { pace: 10, asOf: '20261215_020002' }),
  ]);
  const w = room();
  const stream = await listen(await w.get('stream'));
  const socket = channels[0];
  socket.emit('message', 'not JSON');
  socket.emit('message', message(STAMP));
  socket.emit('message', message('20261215_020001'));
  socket.emit('message', message('20261215_020002'));
  socket.emit('message', message('20261215_020001'));
  await tick(2999);
  assert.equal(feedCalls.length, 1);
  await tick(1);
  assert.deepEqual(feedCalls.map((call) => call.at), [0, 3000]);
  assert.match(feedCalls[1].url, /\?timecode=20261215_020002$/);
  const patch = stream.heard.find((event) => event.event === 'patch')?.data;
  assert.equal(patch?.eventCount, 3);
  assert.deepEqual(patch?.events.map((event: { id: string }) => event.id), PITCHES.slice(1, 3).map((event) => event.id));
  socket.emit('message', message('20261215_020002'));
  socket.emit('message', message('20261215_020001'));
  await tick(3000);
  assert.equal(feedCalls.length, 2);
  await stream.leave();
});

test('a source crawl delay remains the minimum even when its channel names an earlier change', async () => {
  fake.reads.set('869914', [
    read(BASEBALL, PITCHES.slice(0, 1), { pace: 10, minGap: 12.5, asOf: STAMP }),
    read(BASEBALL, PITCHES.slice(0, 2), { pace: 10, minGap: 12.5, asOf: '20261215_020001' }),
  ]);
  const stream = await listen(await room().get('stream'));
  channels[0].emit('message', message('20261215_020001'));
  await tick(12_499);
  assert.equal(feedCalls.length, 1);
  await tick(1);
  assert.equal(feedCalls.length, 2);
  assert.equal(feedCalls[1].at, 12_500);
  await stream.leave();
});

test('a read already under way finishes before the next pushed read, and the newest queued stamp is kept', async () => {
  fake.reads.set('869914', [
    read(BASEBALL, PITCHES.slice(0, 1), { pace: 10, asOf: STAMP }),
    read(BASEBALL, PITCHES.slice(0, 2), { pace: 10, asOf: '20261215_020001' }),
    read(BASEBALL, PITCHES.slice(0, 4), { pace: 10, asOf: '20261215_020004' }),
  ]);
  const stream = await listen(await room().get('stream'));
  let release!: () => void;
  holdRead = new Promise<void>((resolve) => { release = resolve; });
  channels[0].emit('message', message('20261215_020001'));
  await tick(3000);
  assert.equal(feedCalls.length, 2);
  channels[0].emit('message', message('20261215_020003'));
  channels[0].emit('message', message('20261215_020004'));
  await tick(3000);
  assert.equal(feedCalls.length, 2);
  holdRead = null;
  release();
  await settle();
  assert.equal(feedCalls.length, 3);
  assert.deepEqual(feedCalls.map((call) => call.at), [0, 3000, 6000]);
  assert.match(feedCalls[2].url, /\?timecode=20261215_020004$/);
  assert.equal(stream.heard.filter((event) => event.event === 'patch').at(-1)?.data.eventCount, 4);
  await stream.leave();
});

test('an older polled copy cannot remove the plays a newer pushed copy supplied', async () => {
  fake.reads.set('869914', [
    read(BASEBALL, PITCHES.slice(0, 1), { pace: 10, asOf: STAMP }),
    read(BASEBALL, PITCHES.slice(0, 3), { pace: 10, asOf: '20261215_020002' }),
    read(BASEBALL, PITCHES.slice(0, 1), { pace: 10, asOf: STAMP }),
  ]);
  const w = room();
  const stream = await listen(await w.get('stream'));
  channels[0].emit('message', message('20261215_020002'));
  await tick(3000);
  await tick(10_000);
  assert.equal(feedCalls.length, 3);
  const expired = await w.get('state');
  assert.equal(expired.status, 502, 'an older source copy cannot renew newer held facts');
  assert.equal((await expired.text()).includes('eventCount'), false);
  assert.equal(stream.heard.filter((event) => event.event === 'patch').length, 1);
  assert.ok(stream.heard.some((event) => event.event === 'unavailable'));
  fake.reads.set('869914', [read(BASEBALL, PITCHES.slice(0, 3), { pace: 10, asOf: '20261215_020002' })]);
  await tick(10_000);
  const state = await (await w.get('state')).json() as { eventCount: number; observed: string };
  assert.equal(state.eventCount, 3, 'the newer event history survives until an actual validation');
  assert.equal(state.observed, '2026-12-15T02:00:23.000Z');
  await stream.leave();
});

test('a channel closing or erroring is let go and reconnects, and an old socket cannot send into the room', async () => {
  const stream = await listen(await room().get('stream'));
  const old = channels[0];
  old.emit('error');
  old.emit('close');
  assert.equal(old.closed, 1);
  old.emit('message', message('20261215_020005'));
  await tick(4999);
  assert.equal(opens.length, 1);
  assert.equal(feedCalls.length, 1);
  await tick(1);
  assert.equal(opens.length, 2);
  assert.equal(channels[1].accepted, 1);
  channels[1].emit('close');
  await stream.leave();
  await tick(60_000);
  assert.equal(opens.length, 2);
});

test('transient handshake failures back off 5, 10 and 20 seconds while polling carries on', async () => {
  let attempts = 0;
  open = async () => {
    attempts++;
    if (attempts < 4) throw new Error('connection dropped');
    const socket = new Socket();
    channels.push(socket);
    return upgrade(socket);
  };
  const stream = await listen(await room().get('stream'));
  await tick(5000);
  await tick(10_000);
  await tick(20_000);
  assert.deepEqual(opens, [0, 5000, 15_000, 35_000]);
  assert.ok(feedCalls.length >= 3);
  assert.equal(channels[0].accepted, 1);
  await stream.leave();
  await tick(60_000);
  assert.equal(opens.length, 4);
});

test('an explicit source refusal is held a day, across room eviction, while ordinary reads still work', async () => {
  open = async () => new Response('No access', { status: 403 });
  const first = room();
  const stream = await listen(await first.get('stream'));
  await tick(60_000);
  await settleUntil(() => feedCalls.length >= 2);
  assert.equal(opens.length, 1);
  assert.ok(feedCalls.length >= 2);
  assert.equal(first.store.rows.get('push-refused-until'), START + 86_400_000);
  await stream.leave();
  const afterEviction = room(first.store);
  const again = await listen(await afterEviction.get('stream'));
  assert.equal(opens.length, 1);
  await again.leave();
  await tick(86_400_000);
  const later = await listen(await afterEviction.get('stream'));
  assert.equal(opens.length, 2); // the hold, not an open listener, decides when another attempt is allowed
  await later.leave();
});

test('a channel opened after the last viewer leaves is closed immediately without a retry', async () => {
  let resolve!: (response: Response) => void;
  open = () => new Promise<Response>((done) => { resolve = done; });
  const stream = await listen(await room().get('stream'));
  assert.equal(opens.length, 1);
  await stream.leave();
  const socket = new Socket();
  resolve(upgrade(socket));
  await settle();
  assert.equal(socket.accepted, 1);
  assert.equal(socket.closed, 1);
  await tick(60_000);
  assert.equal(opens.length, 1);
});

test('a far-future or already settled game never opens a channel', async () => {
  for (const ref of [
    { ...BASEBALL, phase: 'pre' as const, start: '2026-12-15T03:00:00Z' },
    { ...BASEBALL, phase: 'final' as const, start: '2026-12-14T13:00:00Z' },
  ]) {
    fake.reads.set('869914', [read(ref, PITCHES, { pace: 10, asOf: STAMP })]);
    const stream = await listen(await room().get('stream'));
    assert.equal(stream.closed(), true);
    await stream.leave();
  }
  assert.equal(opens.length, 0);
});

test('the final correction window ends the stream and closes the source channel for good', async () => {
  const final = { ...BASEBALL, phase: 'final' as const, period: 'Final' };
  fake.reads.set('869914', [
    read(BASEBALL, PITCHES.slice(0, 1), { pace: 10, asOf: STAMP }),
    read(final, PITCHES, { pace: 10, asOf: '20261215_020003' }),
  ]);
  const w = room();
  const stream = await listen(await w.get('stream'));
  channels[0].emit('message', message('20261215_020003'));
  await tick(3000);
  assert.equal(stream.closed(), false);
  for (let i = 0; i < 10; i++) await tick(60_000);
  assert.equal(stream.closed(), true);
  assert.equal(stream.heard.at(-1)?.event, 'end');
  assert.equal(channels[0].closed, 1);
  assert.ok(w.store.rows.has('final'));
  const count = feedCalls.length;
  await tick(60_000);
  assert.equal(feedCalls.length, count);
  assert.equal(opens.length, 1);
  await stream.leave();
});

test('a refusal on one game suppresses every other game before its channel can reach the source', async () => {
  const otherKey = 'fake.ball.869915';
  fake.reads.set('869915', [read({ ...BASEBALL, key: otherKey }, PITCHES, { pace: 10, asOf: STAMP })]);
  open = async () => new Response(null, { status: 403 });
  const first = room();
  const firstStream = await listen(await first.get('stream'));
  const shared = readerStore.rows.get(`refused:host:${PUSH_HOST}`) as { until: number };
  assert.equal(shared.until, START + 86_400_000);
  await tick(30_000);
  const second = room(kv(), otherKey);
  const secondStream = await listen(await second.get('stream'));
  assert.equal(opens.length, 1);
  assert.equal(second.store.rows.get('push-refused-until'), shared.until, 'a later game does not restart the hold');
  await tick(60_000);
  assert.equal(opens.length, 1);
  await firstStream.leave();
  await secondStream.leave();
});

test('a 429 shares its original source deadline between two rooms while ordinary polling continues', async () => {
  const otherKey = 'fake.ball.869915';
  fake.reads.set('869915', [read({ ...BASEBALL, key: otherKey }, PITCHES, { pace: 10, asOf: STAMP })]);
  open = async () => new Response(null, { status: 429, headers: { 'retry-after': '172800' } });
  const first = room();
  const firstStream = await listen(await first.get('stream'));
  const shared = readerStore.rows.get(`refused:host:${PUSH_HOST}`) as { until: number };
  assert.equal(shared.until, START + 172_800_000);
  await tick(30_000);
  const second = room(kv(), otherKey);
  const secondStream = await listen(await second.get('stream'));
  assert.equal(opens.length, 1);
  assert.equal(second.store.rows.get('push-refused-until'), shared.until);
  const polls = feedCalls.length;
  await tick(60_000);
  assert.equal(opens.length, 1);
  assert.ok(feedCalls.length > polls);
  await firstStream.leave();
  await secondStream.leave();
});

test('a live Room plain 403 blocks the same URL in another Room and registry through eviction, leaving another game readable', async () => {
  const first = room();
  const stream = await listen(await first.get('stream'));
  feedStatus = 403;
  await tick(10_000);
  const refusedUrl = feedCalls.at(-1)!.url;
  const before = feedCalls.length;
  assert.ok([...readerStore.rows.keys()].some((key) => key.startsWith('refused:address:')));
  evictReader();
  const second = await room().get('state');
  assert.equal(second.status, 502);
  const registry = await keeper.getByName('reader').fetch('https://reader/read', { method: 'POST', body: JSON.stringify({
    sourceId: 'fake-feed', url: refusedUrl, hosts: [HOST], basis: 'public-endpoint', hasDocs: false,
    format: 'json', cadenceS: null, crawlDelayS: null, offset: 0, maxChars: 1000,
  }) });
  assert.equal((await registry.json() as { code: string }).code, 'refused');
  assert.equal(feedCalls.length, before);
  feedStatus = 200;
  const otherKey = 'fake.ball.869915';
  fake.reads.set('869915', [read({ ...BASEBALL, key: otherKey }, PITCHES, { pace: 10, asOf: STAMP })]);
  assert.equal((await room(kv(), otherKey).get('state')).status, 200);
  assert.equal(feedCalls.length, before + 1);
  await stream.leave();
});

test('a host refusal from another game closes an already open channel and cancels its queued pushed read', async () => {
  const otherKey = 'fake.ball.869915';
  fake.reads.set('869915', [read({ ...BASEBALL, key: otherKey }, PITCHES, { pace: 10, asOf: STAMP })]);
  const watching = room();
  const first = await listen(await watching.get('stream'));
  const socket = channels[0];
  socket.emit('message', message('20261215_020001'));
  await settle(); // this stamp is waiting for the three-second gap
  open = async () => new Response(null, { status: 200, headers: { 'cf-mitigated': 'challenge' } });
  const other = await listen(await room(kv(), otherKey).get('stream'));
  await tick(3000);
  assert.equal(socket.closed, 1);
  assert.equal(feedCalls.filter((call) => call.url.includes('timecode=')).length, 0);
  socket.emit('message', message('20261215_020002'));
  await tick(3000);
  assert.equal(feedCalls.filter((call) => call.url.includes('timecode=')).length, 0);
  assert.equal(opens.length, 2); // the accepted channel and the refused one; nothing retries after the hold
  await first.leave();
  await other.leave();
});

test('an open channel stops consuming messages if the shared refusal store becomes unavailable', async () => {
  const stream = await listen(await room().get('stream'));
  const socket = channels[0];
  keeper.getByName = () => ({ fetch: async () => new Response(null, { status: 503 }) });
  socket.emit('message', message('20261215_020001'));
  await settle();
  assert.equal(socket.closed, 1);
  await tick(5000);
  assert.equal(opens.length, 1);
  assert.equal(feedCalls.filter((call) => call.url.includes('timecode=')).length, 0);
  assert.equal([...readerStore.rows.keys()].some((key) => key.startsWith('refused:')), false);
  await stream.leave();
});

test('a room without the shared Reader binding keeps polling instead of opening an uncoordinated channel', async () => {
  const stream = await listen(await room(kv(), KEY, null).get('stream'));
  await tick(10_000);
  assert.equal(opens.length, 0);
  assert.equal(feedCalls.length, 2);
  await stream.leave();
});
