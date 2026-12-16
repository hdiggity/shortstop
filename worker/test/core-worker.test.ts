// The Worker end to end under node: the real router, board and room, with the adapter registry
// swapped for a scripted one and a few lines standing in for the platform. Nothing touches the
// network: fetch is replaced and every call to it is recorded, and the clock is driven by hand.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { SourceDown } from '../src/model.ts';
import type { GameRef } from '../src/model.ts';
import { HOCKEY, HOCKEY_EVENTS, fake, read } from './fake-adapter.ts';

// Two imports are swapped before the Worker loads: the adapter registry, so no real source is
// involved, and the text renderers, which are tested on their own.
const RENDERERS = 'export const renderLine = (s) => `line ${s.key}`; export const renderText = (s) => `text ${s.key}`; export const renderMarkdown = (s) => `md ${s.key}`;';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './adapters/index.ts') return { url: new URL('./fake-adapter.ts', import.meta.url).href, shortCircuit: true };
    if (specifier === './text.ts') return { url: `data:text/javascript,${encodeURIComponent(RENDERERS)}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { default: worker, Board, Room } = await import('../src/index.ts');
const { EngineError, ask, getBoard, getEvents, getGame, getGameText, getHealth } = await import('../src/engine.ts');

const START = Date.parse('2026-12-15T02:00:00.000Z'); // ten hours back is 2026-12-14: that is the slate
const TODAY = '2026-12-14';
const NOT_FOUND = { error: 'not_found', message: 'No such route or game. Game keys come from /api/board.' };

type Json = Record<string, any>;
type Kv = ReturnType<typeof kv>;
interface DurableObject {
  fetch(request: Request): Promise<Response>;
}

/** The synchronous key-value store of a Durable Object, as a map. Values are copied in and out, as stored ones are. */
function kv() {
  const rows = new Map<string, unknown>();
  return {
    rows,
    get: <T = unknown>(key: string): T | undefined => structuredClone(rows.get(key)) as T | undefined,
    put: <T>(key: string, value: T): void => void rows.set(key, structuredClone(value)),
    delete: (key: string): boolean => rows.delete(key),
    list: <T = unknown>(): Iterable<[string, T]> => [...rows] as Array<[string, T]>,
  };
}

/** One deployment: a board, a room per game, and storage that outlives the objects. */
function world(extra: Record<string, unknown> = {}) {
  const stores = new Map<string, Kv>();
  const awake = new Map<string, DurableObject>();
  const objects = (kind: string, make: (ctx: { storage: { kv: Kv } }) => DurableObject) => ({
    getByName: (name: string) => ({
      fetch(url: string): Promise<Response> {
        const id = `${kind} ${name}`;
        let object = awake.get(id);
        if (!object) {
          const store = stores.get(id) ?? kv();
          stores.set(id, store);
          object = make({ storage: { kv: store } });
          awake.set(id, object);
        }
        return object.fetch(new Request(url));
      },
    }),
  });
  const env = {
    ASSETS: { fetch: async () => new Response('a static file') },
    BOARD: objects('board', (ctx) => new Board(ctx, extra)),
    ROOM: objects('room', (ctx) => new Room(ctx, extra)),
  };
  return {
    env,
    stores,
    /** What the platform does to an idle object: its memory goes, its storage stays. */
    evict: () => awake.clear(),
    get: (path: string, init?: RequestInit) => worker.fetch(new Request(`https://shortstop.sh${path}`, init), env),
  };
}

/** A stream being listened to: every message that has arrived so far. */
function listen(res: Response) {
  assert.equal(res.status, 200);
  assert.ok(res.body);
  const reader = res.body.getReader();
  const heard = { messages: [] as Array<{ event: string; data: Json; retry?: number }>, closed: false };
  const pump = async (): Promise<void> => {
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      for (let end = text.indexOf('\n\n'); end >= 0; end = text.indexOf('\n\n')) {
        const lines = text.slice(0, end).split('\n');
        text = text.slice(end + 2);
        // An optional reconnection time, then the event and its one line of data.
        const retry = lines[0]?.startsWith('retry: ') ? Number(lines.shift()?.slice(7)) : undefined;
        const [event = '', data = '', ...extra] = lines;
        assert.ok(event.startsWith('event: ') && data.startsWith('data: ') && extra.length === 0);
        heard.messages.push({ event: event.slice(7), data: JSON.parse(data.slice(6)), ...(retry === undefined ? {} : { retry }) });
      }
    }
    heard.closed = true;
  };
  void pump();
  return { heard, take: () => heard.messages.splice(0), leave: () => reader.cancel() };
}

const game = (id: string, over: Partial<GameRef> = {}): GameRef => ({ ...HOCKEY, key: `fake.ice.${id}`, ...over });
const json = async (res: Response): Promise<Json> => (await res.json()) as Json;
const gameReads = (): number => fake.calls.filter((call) => call.startsWith('game')).length;

/** Lets promise work that is already due finish. setImmediate is left real for this. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function tick(ms: number): Promise<void> {
  mock.timers.tick(ms);
  await settle();
}

let fetched: Array<{ url: string; at: number }> = [];
/** robots.txt reads the engine made itself. */
let robotsReads = 0;
/** How long the fake source says its answers are good for, in seconds. */
let sourceMaxAge = 2;

beforeEach(() => {
  fake.reset();
  fetched = [];
  robotsReads = 0;
  sourceMaxAge = 2;
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  mock.method(globalThis, 'fetch', async (input: URL) => {
    // robots.txt is read before a source. This fake source has none, and that read is not counted.
    if (String(input).endsWith('/robots.txt')) {
      robotsReads += 1;
      return new Response('', { status: 404 });
    }
    fetched.push({ url: String(input), at: (Date.now() - START) / 1000 });
    return new Response('{}', { headers: { 'content-type': 'application/json', 'cache-control': `max-age=${sourceMaxAge}` } });
  });
  mock.method(console, 'warn', () => {});
});

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

test('a game key that is not on a slate never reaches a source', async () => {
  const { get } = world();
  fake.slates.set(TODAY, [game('100001')]);

  // Wrong shape, unknown adapter, unknown league, an id the adapter refuses: stopped by the router alone.
  const malformed = ['nope', 'fake.ice', 'fake.ice.100001.extra', 'other.ice.100001', 'fake.rink.100001', 'fake.ice.12', 'fake.ice.abcdef', 'FAKE.ice.100001', 'fake.ice.100001%20', 'constructor.ice.100001', 'fake.constructor.100001', 'fake.__proto__.100001'];
  for (const key of malformed) {
    for (const tail of ['', '/events', '/stream']) {
      const res = await get(`/api/game/${key}${tail}`);
      assert.equal(res.status, 404, key);
      assert.deepEqual(await json(res), NOT_FOUND);
    }
  }
  assert.equal(fake.calls.length, 0);
  assert.equal(fetched.length, 0);

  // Right shape but invented: the board looks at today's slate once, and the game itself is never asked for.
  for (const id of ['100002', '100003', '2026029999']) {
    for (const tail of ['', '/events', '/stream', '?format=text']) {
      const res = await get(`/api/game/fake.ice.${id}${tail}`);
      assert.equal(res.status, 404, `${id}${tail}`);
      assert.deepEqual(await json(res), NOT_FOUND);
    }
  }
  assert.deepEqual(fake.calls, [`board ${TODAY}`]);
  assert.deepEqual(fetched.map((call) => call.url), [`https://feed.example.test/slate/${TODAY}`]);

  // The key the board listed is the only one that gets a read.
  fake.reads.set('100001', [read(game('100001'), HOCKEY_EVENTS.slice(0, 3))]);
  const res = await get('/api/game/fake.ice.100001');
  assert.equal(res.status, 200);
  assert.equal((await json(res)).key, 'fake.ice.100001');
  assert.deepEqual(fake.calls, [`board ${TODAY}`, 'game ice 100001']);
  assert.deepEqual(fetched.map((call) => call.url), [`https://feed.example.test/slate/${TODAY}`, 'https://feed.example.test/game/100001']);
});

test('the board: live first, one read of a source in fifteen seconds, the last good list when a read fails', async () => {
  const { get } = world();
  const final = game('200001', { phase: 'final', start: '2026-12-14T23:00:00Z' });
  const upcoming = game('200002', { phase: 'pre', start: '2026-12-15T03:00:00Z' });
  const live = game('200003', { phase: 'live', start: '2026-12-15T00:00:00Z' });
  const intermission = game('200004', { phase: 'break', start: '2026-12-15T00:30:00Z' });
  const postponed = game('200005', { phase: 'postponed', start: '2026-12-14T22:00:00Z' });
  fake.slates.set(TODAY, [final, upcoming, postponed, intermission, live]);
  const order = [live.key, intermission.key, upcoming.key, final.key, postponed.key];

  const first = await json(await get('/api/board'));
  assert.equal(first.date, TODAY);
  assert.equal(first.observed, '2026-12-15T02:00:00.000Z');
  assert.deepEqual(first.games.map((one: GameRef) => one.key), order);
  assert.equal(first.games[0].observed, '2026-12-15T02:00:00.000Z');

  // Asked again fourteen seconds later, with the health check too: answered from what is held.
  await tick(14_000);
  await get('/api/board');
  assert.deepEqual(await json(await get('/api/health')), {
    ok: true,
    time: '2026-12-15T02:00:14.000Z',
    adapters: [{ id: 'fake', ok: true, checked: '2026-12-15T02:00:00.000Z' }],
    profiles: { sweep_age_s: null, rows_today: null },
  });
  assert.deepEqual(fake.calls, [`board ${TODAY}`]);

  // At fifteen seconds the source is read again. It fails: the last good list is still the answer.
  await tick(1_000);
  fake.slates.set(TODAY, new SourceDown('feed.example.test answered 503'));
  const second = await get('/api/board');
  assert.equal(second.status, 200);
  const held = await json(second);
  assert.deepEqual(held.games.map((one: GameRef) => one.key), order);
  assert.equal(held.observed, '2026-12-15T02:00:00.000Z');
  assert.deepEqual(await json(await get('/api/health')), {
    ok: false,
    time: '2026-12-15T02:00:15.000Z',
    adapters: [{ id: 'fake', ok: false, checked: '2026-12-15T02:00:15.000Z' }],
    profiles: { sweep_age_s: null, rows_today: null },
  });

  // The failed read doubled the wait: nothing fifteen seconds on, a read at thirty.
  await tick(15_000);
  await get('/api/board');
  assert.equal(fake.calls.length, 2);
  await tick(15_000);
  fake.slates.set(TODAY, [live]);
  const third = await json(await get('/api/board'));
  assert.deepEqual(third.games.map((one: GameRef) => one.key), [live.key]);
  assert.equal(third.observed, '2026-12-15T02:00:45.000Z');
  assert.deepEqual(fetched.map((call) => call.at), [0, 15, 45]);
});

test('a list kept only because its source stopped answering is named stale once it is two minutes old', async () => {
  const { get } = world();
  const live = game('940001', { phase: 'live', start: '2026-12-15T01:30:00Z' });
  fake.slates.set(TODAY, [live]);
  const fresh = await json(await get('/api/board'));
  assert.deepEqual([fresh.games.length, fresh.missing, fresh.stale], [1, [], []]);

  // From here every read fails. The last good list is still shown, its game still "live".
  fake.slates.set(TODAY, new SourceDown('feed.example.test answered 503'));
  for (let s = 15; s < 120; s += 15) {
    await tick(15_000);
    const body = await json(await get('/api/board'));
    assert.deepEqual([body.games[0]?.phase, body.stale], ['live', []], `${s} s`);
  }
  await tick(15_000);
  const old = await json(await get('/api/board'));
  assert.deepEqual([old.games[0]?.phase, old.observed, old.stale], ['live', '2026-12-15T02:00:00.000Z', ['fake']]);

  // The source answers again: the list is new and nothing is stale.
  fake.slates.set(TODAY, [{ ...live, phase: 'final' }]);
  await tick(60_000);
  const back = await json(await get('/api/board'));
  assert.deepEqual([back.games[0]?.phase, back.stale], ['final', []]);
});

test('a source that says its slate is good for longer than fifteen seconds is read at its own pace, up to a minute', async () => {
  const { get } = world();
  sourceMaxAge = 40;
  await get('/api/board');
  await tick(39_000);
  await get('/api/board');
  assert.deepEqual(fetched.map((call) => call.at), [0]);
  await tick(1_000);
  sourceMaxAge = 3_600;
  await get('/api/board');
  assert.deepEqual(fetched.map((call) => call.at), [0, 40]);
  await tick(59_000);
  await get('/api/board');
  await tick(1_000);
  await get('/api/board');
  assert.deepEqual(fetched.map((call) => call.at), [0, 40, 100]);
});

test('a source that says its slate is good for twenty seconds: that day is kept twenty, and another day is read two seconds on', async () => {
  const { get } = world();
  sourceMaxAge = 20; // what the baseball slate sends
  fake.slates.set('2026-12-13', [game('500002', { phase: 'final' })]);
  await get('/api/board');
  // Last night, asked a moment after today was read: read after the two-second spacing, not refused, not kept waiting.
  const yesterday = get('/api/board?date=2026-12-13');
  await tick(1_000);
  assert.deepEqual(fake.calls, [`board ${TODAY}`]);
  await tick(1_000);
  const body = await json(await yesterday);
  assert.deepEqual([body.date, body.games.map((one: GameRef) => one.key), body.missing], ['2026-12-13', ['fake.ice.500002'], []]);
  assert.deepEqual(fetched.map((call) => call.at), [0, 2]);
  // Today again inside its twenty seconds is the list held; past them, it is read again.
  await tick(17_000);
  await get('/api/board');
  assert.deepEqual(fetched.map((call) => call.at), [0, 2]);
  await tick(1_000);
  await get('/api/board');
  assert.deepEqual(fetched.map((call) => call.at), [0, 2, 20]);
});

test('a date outside seven days of the slate, or not a date, is refused without asking anything', async () => {
  const { get } = world();
  for (const date of ['2026-12-22', '2026-12-06', '2027-12-14', '2026-02-30', '20261214', '2026-12-14T00:00', 'today', '']) {
    const res = await get(`/api/board?date=${date}`);
    assert.equal(res.status, 400, date);
    assert.equal((await json(res)).error, 'bad_date');
  }
  assert.deepEqual(fake.calls, []);

  // The edge of the window is inside it.
  const edge = await get('/api/board?date=2026-12-21');
  assert.equal(edge.status, 200);
  assert.deepEqual(await json(edge), { observed: '2026-12-15T02:00:00.000Z', date: '2026-12-21', games: [], missing: [], stale: [] });
});

test('reads of one source for different days wait their turn, two seconds apart; a caller past the line is told when it clears', async () => {
  const { get } = world();
  fake.slates.set('2026-12-13', [game('500001', { phase: 'final' })]);
  await get('/api/board');

  const yesterday = get('/api/board?date=2026-12-13');
  const dayBefore = get('/api/board?date=2026-12-12');
  await settle();
  assert.deepEqual(fake.calls, [`board ${TODAY}`]);

  // Two are already waiting: a third caller is told to come back once they are through, not to join the line.
  const third = await get('/api/board?date=2026-12-11');
  assert.equal(third.status, 503);
  assert.equal(third.headers.get('retry-after'), '6');
  assert.equal((await json(third)).error, 'busy');

  await tick(2_000);
  assert.deepEqual((await json(await yesterday)).games.map((one: GameRef) => one.key), ['fake.ice.500001']);
  await tick(2_000);
  assert.deepEqual(await json(await dayBefore), { observed: '2026-12-15T02:00:04.000Z', date: '2026-12-12', games: [], missing: [], stale: [] });
  assert.deepEqual(fake.calls, [`board ${TODAY}`, 'board 2026-12-13', 'board 2026-12-12']);
  assert.deepEqual(fetched.map((call) => call.at), [0, 2, 4]);
});

test('a snapshot is answered from the room until the cadence has passed', async () => {
  const { get } = world();
  const ref = game('300001');
  fake.slates.set(TODAY, [ref]);
  fake.reads.set('300001', [read(ref, HOCKEY_EVENTS.slice(0, 3)), read({ ...ref, clock: '18:30' }, HOCKEY_EVENTS.slice(0, 5))]);

  const one = await json(await get(`/api/game/${ref.key}`));
  assert.equal(one.eventCount, 3);
  assert.equal(one.observed, '2026-12-15T02:00:00.000Z');
  assert.equal(one.stale, false);

  // Two seconds later: the cadence of a live game is three, so the source is left alone.
  await tick(2_000);
  const two = await json(await get(`/api/game/${ref.key}`));
  assert.equal(two.observed, '2026-12-15T02:00:00.000Z');
  assert.equal(gameReads(), 1);

  await tick(1_000);
  const three = await json(await get(`/api/game/${ref.key}`));
  assert.equal(three.eventCount, 5);
  assert.equal(three.clock, '18:30');
  assert.equal(three.observed, '2026-12-15T02:00:03.000Z');
  assert.equal(gameReads(), 2);

  // The same moment as text, and every event.
  for (const format of ['line', 'text', 'md']) {
    const res = await get(`/api/game/${ref.key}?format=${format}`);
    assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(await res.text(), `${format} ${ref.key}`);
  }
  const bad = await get(`/api/game/${ref.key}?format=html`);
  assert.equal(bad.status, 400);
  assert.equal((await json(bad)).error, 'bad_format');
  const events = await json(await get(`/api/game/${ref.key}/events`));
  assert.equal(events.key, ref.key);
  assert.deepEqual(events.events.map((event: { seq: number }) => event.seq), [1, 2, 3, 4, 5]);
  assert.equal(gameReads(), 2);
});

test('a stream: the state, then only what is new, a ping after fifteen quiet seconds, ten minutes of reads after final, then the end and no more', async () => {
  const w = world();
  const ref = game('400001');
  const intermission = { ...ref, phase: 'break' as const, clock: '00:00', clockRunning: false };
  const over = { ...ref, phase: 'final' as const, clock: '00:00', clockRunning: false, period: 'Final', home: { ...ref.home, score: 1 } };
  fake.slates.set(TODAY, [ref]);
  fake.reads.set('400001', [
    read(ref, HOCKEY_EVENTS.slice(0, 3)), // on connect
    read(ref, HOCKEY_EVENTS.slice(0, 3)), // 3 s: nothing new
    read({ ...ref, clock: '18:30' }, HOCKEY_EVENTS.slice(0, 5)), // 6 s: two events
    read(intermission, HOCKEY_EVENTS.slice(0, 5)), // 9 s: a break, read every ten seconds from here
    read(intermission, HOCKEY_EVENTS.slice(0, 5)), // 19 s: nothing new
    read(over, HOCKEY_EVENTS), // 29 s: final
  ]);

  const res = await w.get(`/api/game/${ref.key}/stream`);
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const stream = listen(res);
  await settle();
  const [state, ...none] = stream.take();
  assert.equal(state?.event, 'state');
  assert.equal(state?.data.key, ref.key);
  assert.equal(state?.data.eventCount, 3);
  assert.deepEqual(none, []);

  await tick(3_000);
  assert.deepEqual(stream.take(), []);
  assert.equal(gameReads(), 2);

  await tick(3_000);
  const [patch] = stream.take();
  assert.equal(patch?.event, 'patch');
  assert.deepEqual(patch?.data.events.map((event: { seq: number }) => event.seq), [4, 5]);
  assert.equal(patch?.data.events[1].seen, '2026-12-15T02:00:06.000Z');
  assert.equal(patch?.data.clock, '18:30');
  assert.equal(patch?.data.eventCount, 5);
  assert.equal(patch?.data.observed, '2026-12-15T02:00:06.000Z');

  await tick(3_000);
  const [paused] = stream.take();
  assert.equal(paused?.event, 'patch');
  assert.equal(paused?.data.phase, 'break');
  assert.deepEqual(paused?.data.events, []);

  // Ten seconds to the next read, which changes nothing; at fifteen quiet seconds, a ping.
  await tick(10_000);
  assert.deepEqual(stream.take(), []);
  assert.equal(gameReads(), 5);
  await tick(5_000);
  assert.deepEqual(stream.take(), [{ event: 'ping', data: { observed: '2026-12-15T02:00:19.000Z' } }]);

  await tick(5_000);
  const [last, ...rest] = stream.take();
  assert.equal(last?.event, 'patch');
  assert.equal(last?.data.phase, 'final');
  assert.deepEqual(last?.data.score, { home: 1, away: 0 });
  assert.deepEqual(last?.data.events.map((event: { seq: number }) => event.seq), [6, 7]);
  assert.deepEqual(last?.data.withdrawn, []);
  assert.deepEqual(rest, []);

  // A first final read is not the end: a result can be corrected after the horn. For ten minutes the
  // source is still read, once a minute, and a snapshot is kept no longer than a live one.
  const settling = await w.get(`/api/game/${ref.key}`);
  assert.equal(settling.headers.get('cache-control'), 'public, max-age=2');
  assert.equal(gameReads(), 6);
  for (let minute = 1; minute <= 9; minute++) {
    await tick(60_000);
    assert.equal(gameReads(), 6 + minute);
  }
  assert.ok(stream.take().every((message) => message.event === 'ping'), 'nothing changed while it settled');
  await tick(60_000);
  assert.equal(gameReads(), 16);
  // The end closes the stream at once, and tells a browser not to connect again for an hour: an open
  // stream keeps the room awake (and billed), so nothing is held open once there is nothing to say.
  const [end, ...after] = stream.take().filter((message) => message.event !== 'ping');
  assert.deepEqual(end, { event: 'end', data: { observed: '2026-12-15T02:10:29.000Z' }, retry: 3_600_000 });
  assert.deepEqual(after, []);
  assert.equal(stream.heard.closed, true);

  // The source is never read again.
  await tick(600_000);
  assert.equal(gameReads(), 16);

  // The finished game is answered from storage, by this room and by the next one.
  const stored = w.stores.get(`room ${ref.key}`);
  assert.deepEqual([...(stored?.rows.keys() ?? [])].sort(), ['events:0', 'final']);
  for (const restart of [false, true]) {
    if (restart) w.evict();
    const snapshot = await w.get(`/api/game/${ref.key}`);
    assert.equal(snapshot.headers.get('cache-control'), 'public, max-age=86400');
    const body = await json(snapshot);
    assert.equal(body.phase, 'final');
    assert.equal(body.stale, false);
    assert.equal(body.eventCount, 7);
    const all = await json(await w.get(`/api/game/${ref.key}/events`));
    assert.deepEqual(all.events.map((event: { seq: number }) => event.seq), [1, 2, 3, 4, 5, 6, 7]);

    const replay = listen(await w.get(`/api/game/${ref.key}/stream`));
    await settle();
    assert.deepEqual(replay.take().map((message) => [message.event, message.retry]), [['state', undefined], ['end', 3_600_000]]);
    assert.equal(replay.heard.closed, true);
  }
  assert.equal(gameReads(), 16);
});

test('a stored game holds no stream open: a client that reconnects in a loop is answered and let go each time', async () => {
  const w = world();
  // Started fourteen hours before the first read: long over, so it is stored on that read.
  const over = game('930001', { phase: 'final', start: '2026-12-14T12:00:00Z', clock: '00:00', clockRunning: false, period: 'Final' });
  fake.slates.set(TODAY, [over]);
  fake.reads.set('930001', [read(over, HOCKEY_EVENTS)]);

  for (let i = 0; i < 300; i++) {
    const stream = listen(await w.get(`/api/game/${over.key}/stream`));
    await settle();
    assert.deepEqual(stream.take().map((message) => message.event), ['state', 'end'], `connection ${i}`);
    assert.equal(stream.heard.closed, true, `connection ${i}`);
  }
  // Three hundred connections, more than the 200 a room takes at once: none is still held, none was
  // refused, and the source was read once.
  assert.equal(gameReads(), 1);
  const late = await w.get(`/api/game/${over.key}/stream`);
  assert.equal(late.status, 200);
  await late.body?.cancel();
});

test('a listener hears a ping every fifteen quiet seconds, however often others connect', async () => {
  const { get } = world();
  // Before the start nothing changes from read to read, so pings are all a listener hears. Ten minutes out, it is held.
  const ref = game('920001', { phase: 'pre', start: '2026-12-15T02:10:00Z', clock: null, clockSeconds: null, clockRunning: false, period: null });
  fake.slates.set(TODAY, [ref]);
  fake.reads.set('920001', [read(ref, [])]);

  const stream = listen(await get(`/api/game/${ref.key}/stream`));
  await settle();
  assert.deepEqual(stream.take().map((message) => message.event), ['state']);
  // Someone else connects every ten seconds and leaves at once.
  for (let i = 0; i < 4; i++) {
    await tick(10_000);
    const other = await get(`/api/game/${ref.key}/stream`);
    await other.body?.cancel();
    await settle();
  }
  // Forty seconds in: pings at fifteen and thirty.
  assert.deepEqual(stream.take().map((message) => message.event), ['ping', 'ping']);
  await stream.leave();
});

test('one client holds at most three streams on a game: the fourth is told to come back; other clients are not', async () => {
  const { env } = world();
  const ref = game('930001');
  fake.slates.set(TODAY, [ref]);
  fake.reads.set('930001', [read(ref, HOCKEY_EVENTS)]);
  const mine = 'a1b2c3d4e5f60718';

  const streams = [];
  for (let i = 0; i < 3; i++) streams.push(listen(await ask(env, ref.key, 'stream', undefined, mine)));
  const fourth = await ask(env, ref.key, 'stream', undefined, mine);
  assert.equal(fourth.status, 503);
  assert.equal(fourth.headers.get('retry-after'), '30');
  assert.equal((await json(fourth)).error, 'busy');
  // Another client, a request the Worker gave no tag, and a tag that is not one are counted only by the room's cap.
  const others = [listen(await ask(env, ref.key, 'stream', undefined, '0f0e0d0c0b0a0908')), listen(await ask(env, ref.key, 'stream'))];
  for (let i = 0; i < 4; i++) others.push(listen(await ask(env, ref.key, 'stream', undefined, 'not-a-tag')));
  // One stream let go makes room for that client's next.
  await streams[0]?.leave();
  await settle();
  const again = listen(await ask(env, ref.key, 'stream', undefined, mine));
  for (const stream of [...streams.slice(1), ...others, again]) await stream.leave();
});

test('one IPv6 /48 holds at most twelve streams on a game: four of its clients fill it, a fifth is told to come back', async () => {
  const { env } = world();
  const ref = game('930002');
  fake.slates.set(TODAY, [ref]);
  fake.reads.set('930002', [read(ref, HOCKEY_EVENTS)]);
  const wide = 'ffeeddccbbaa9988';
  const tagOf = (n: number): string => `${n.toString(16).padStart(16, '0')}-${wide}`;
  const streams = [];
  for (let n = 1; n <= 4; n++) for (let i = 0; i < 3; i++) streams.push(listen(await ask(env, ref.key, 'stream', undefined, tagOf(n))));
  const fifth = await ask(env, ref.key, 'stream', undefined, tagOf(5));
  assert.equal(fifth.status, 503, 'a fifth client in the same /48');
  assert.equal((await json(fifth)).error, 'busy');
  // A client in another /48, and an IPv4 client, are not counted with it.
  streams.push(listen(await ask(env, ref.key, 'stream', undefined, `${'5'.repeat(16)}-${'7'.repeat(16)}`)));
  streams.push(listen(await ask(env, ref.key, 'stream', undefined, '6'.repeat(16))));
  // One stream let go makes room in the /48.
  await streams[0]?.leave();
  await settle();
  streams.push(listen(await ask(env, ref.key, 'stream', undefined, tagOf(5))));
  for (const stream of streams.slice(1)) await stream.leave();
});

test('a held stream is let go after fifteen minutes with a two-second retry, so the client connects again through the Worker', async () => {
  const { get } = world();
  const ref = game('940001');
  fake.slates.set(TODAY, [ref]);
  fake.reads.set('940001', [read(ref, HOCKEY_EVENTS)]);

  const stream = listen(await get(`/api/game/${ref.key}/stream`));
  await settle();
  assert.deepEqual(stream.take().map((message) => message.event), ['state']);
  for (let quiet = 0; quiet < 59; quiet++) await tick(15_000); // 14:45: pings only, still held
  assert.ok(stream.take().every((message) => message.event === 'ping' && message.retry === undefined));
  assert.equal(stream.heard.closed, false);
  await tick(15_000); // 15:00: the next ping finds its time up
  const [last, ...after] = stream.take();
  assert.equal(last?.event, 'ping');
  assert.equal(last?.retry, 2_000);
  assert.deepEqual(after, []);
  await settle();
  assert.equal(stream.heard.closed, true);
  // Nobody is left listening, so the reads stop.
  const reads = gameReads();
  await tick(60_000);
  assert.equal(gameReads(), reads);
});

test('a game more than fifteen minutes from its start holds no stream: its state, and a retry for ten minutes before the start', async () => {
  const { get } = world();
  const blank = { clock: null, clockSeconds: null, clockRunning: false, period: null };
  const soon = game('950001', { ...blank, phase: 'pre', start: '2026-12-15T03:00:00Z' }); // an hour out
  const later = game('950002', { ...blank, phase: 'pre', start: '2026-12-18T00:00:00Z' }); // days out
  const postponed = game('950003', { ...blank, phase: 'postponed', start: '2026-12-14T22:00:00Z' });
  fake.slates.set(TODAY, [soon, later, postponed]);
  for (const ref of [soon, later, postponed]) fake.reads.set(ref.key.split('.')[2] ?? '', [read(ref, [])]);

  for (const [ref, retry] of [[soon, 50 * 60_000], [later, 3_600_000], [postponed, 3_600_000]] as const) {
    const stream = listen(await get(`/api/game/${ref.key}/stream`));
    await settle();
    assert.deepEqual(stream.take().map((message) => [message.event, message.retry]), [['state', retry]], ref.key);
    assert.equal(stream.heard.closed, true, ref.key);
  }
  // Nothing is held, so nothing more is read.
  const reads = gameReads();
  await tick(120_000);
  assert.equal(gameReads(), reads);
});

test('inside the Worker: the board, a game, its text and its events as data, through the same checks and objects', async () => {
  const { env } = world();
  const ref = game('700001');
  const down = game('700002');
  fake.slates.set(TODAY, [ref, down]);
  fake.reads.set('700001', [read(ref, HOCKEY_EVENTS.slice(0, 3))]);
  fake.reads.set('700002', [new SourceDown('fake: no answer')]);
  const refused = (status: number, code: string) => (err: unknown) => err instanceof EngineError && err.status === status && err.code === code;

  const slate = await getBoard(env);
  assert.equal(slate.date, TODAY);
  assert.deepEqual(slate.games.map((one) => one.key), [ref.key, down.key]);
  assert.deepEqual((await getBoard(env, TODAY)).games.length, 2);
  await assert.rejects(getBoard(env, '1999-01-01'), refused(400, 'bad_date'));

  const state = await getGame(env, ref.key);
  assert.equal(state.key, ref.key);
  assert.equal(state.eventCount, 3);
  assert.equal(await getGameText(env, ref.key, 'md'), `md ${ref.key}`);
  assert.equal(await getGameText(env, ref.key, 'line'), `line ${ref.key}`);
  await assert.rejects(getGameText(env, ref.key, 'html' as 'md'), refused(400, 'bad_format'));
  assert.deepEqual((await getEvents(env, ref.key)).events.map((event) => event.id), ['nhl-54', 'nhl-53', 'nhl-76']);
  assert.equal((await getHealth(env)).ok, true);

  // A key no board listed, or one that is not a key, is refused before any room or source is asked.
  await assert.rejects(getGame(env, 'fake.ice.999999'), refused(404, 'not_found'));
  await assert.rejects(getGame(env, '../board'), refused(404, 'not_found'));
  await assert.rejects(getGame(env, down.key), refused(502, 'source_down'));
  assert.deepEqual(fake.calls.filter((call) => call.startsWith('game')), ['game ice 700001', 'game ice 700002']);
  // The only requests that left were the fake source's: nothing went to the Worker over HTTP.
  assert.ok(fetched.every(({ url }) => url.startsWith('https://feed.example.test/')), JSON.stringify(fetched));
});

test('when the last listener leaves, the reads stop', async () => {
  const { get } = world();
  const ref = game('600001');
  fake.slates.set(TODAY, [ref]);
  fake.reads.set('600001', [read(ref, HOCKEY_EVENTS)]);

  const stream = listen(await get(`/api/game/${ref.key}/stream`));
  await tick(3_000);
  await tick(3_000);
  assert.equal(gameReads(), 3);
  await stream.leave();
  await tick(60_000);
  assert.equal(gameReads(), 3);
});

test('a room takes two hundred listeners and tells the next to come back', async () => {
  const { get } = world();
  const ref = game('700001');
  fake.slates.set(TODAY, [ref]);
  fake.reads.set('700001', [read(ref, HOCKEY_EVENTS)]);

  const streams = [];
  for (let i = 0; i < 200; i++) streams.push(listen(await get(`/api/game/${ref.key}/stream`)));
  const full = await get(`/api/game/${ref.key}/stream`);
  assert.equal(full.status, 503);
  assert.equal(full.headers.get('retry-after'), '30');
  assert.equal((await json(full)).error, 'busy');
  assert.equal(gameReads(), 1); // one read served all of them

  await streams[0]?.leave();
  const next = await get(`/api/game/${ref.key}/stream`);
  assert.equal(next.status, 200);
  await next.body?.cancel();
  for (const stream of streams) await stream.leave();
});

test('a source that is down is a 502 with nothing of the source in it, and is not asked again until the wait is over', async () => {
  const { get } = world();
  const ref = game('800001');
  fake.slates.set(TODAY, [ref, game('800002')]);
  fake.reads.set('800001', [new SourceDown('feed.example.test answered 503')]);

  for (const tail of ['', '/events', '/stream', '?format=text']) {
    const res = await get(`/api/game/${ref.key}${tail}`);
    assert.equal(res.status, 502);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await json(res), { error: 'source_down', message: 'The source did not answer. Try again shortly.' });
  }
  assert.equal(gameReads(), 1);

  // Nothing is known about the game yet, so the wait is the slowest cadence, doubled once and capped at a minute.
  await tick(59_000);
  await get(`/api/game/${ref.key}`);
  assert.equal(gameReads(), 1);
  await tick(1_000);
  await get(`/api/game/${ref.key}`);
  assert.equal(gameReads(), 2);

  // Listed, but the source has no such game: not found.
  const missing = await get('/api/game/fake.ice.800002');
  assert.equal(missing.status, 404);
  assert.deepEqual(await json(missing), NOT_FOUND);
});

test('only GET and HEAD; a HEAD has the headers and no body, and never opens a stream', async () => {
  const { get } = world();
  const ref = game('900001');
  fake.slates.set(TODAY, [ref]);
  fake.reads.set('900001', [read(ref, HOCKEY_EVENTS)]);

  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const res = await get('/api/board', { method });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get('allow'), 'GET, HEAD');
    assert.equal((await json(res)).error, 'method_not_allowed');
  }
  assert.deepEqual(fake.calls, []);

  const head = await get('/api/board', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(await head.text(), '');

  const stream = await get(`/api/game/${ref.key}/stream`, { method: 'HEAD' });
  assert.equal(stream.status, 200);
  assert.equal(stream.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(stream.body, null);
  assert.equal(gameReads(), 0);
});

test('every API answer says what it is, allows any origin, fits its cache to the route, and sets no cookie', async () => {
  const { get } = world();
  const ref = game('910001');
  fake.slates.set(TODAY, [ref]);
  fake.reads.set('910001', [read(ref, HOCKEY_EVENTS)]);

  const cases: Array<[string, number, string, string]> = [
    ['/api/board', 200, 'application/json; charset=utf-8', 'public, max-age=5'],
    ['/api/health', 200, 'application/json; charset=utf-8', 'no-store'],
    [`/api/game/${ref.key}`, 200, 'application/json; charset=utf-8', 'public, max-age=2'],
    [`/api/game/${ref.key}/events`, 200, 'application/json; charset=utf-8', 'public, max-age=2'],
    [`/api/game/${ref.key}?format=md`, 200, 'text/plain; charset=utf-8', 'public, max-age=2'],
    ['/api/game/fake.ice.999999', 404, 'application/json; charset=utf-8', 'no-store'],
    ['/api/nothing', 404, 'application/json; charset=utf-8', 'no-store'],
    ['/api/board?date=never', 400, 'application/json; charset=utf-8', 'no-store'],
  ];
  for (const [path, status, type, cache] of cases) {
    const res = await get(path);
    assert.equal(res.status, status, path);
    assert.equal(res.headers.get('content-type'), type, path);
    assert.equal(res.headers.get('cache-control'), cache, path);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', path);
    assert.equal(res.headers.get('access-control-allow-origin'), '*', path);
    assert.equal(res.headers.get('set-cookie'), null, path);
    await res.body?.cancel();
  }

  // Anything outside /api/ is a static file's business.
  assert.equal(await (await get('/missing-page')).text(), 'a static file');
});

test('every Room and the Board take an origin\'s robots.txt outcome from the Reader: no object reads the file itself', async () => {
  const asked: Array<{ url: string; origin: string; hosts: string[] }> = [];
  const READER = {
    getByName: (name: string) => ({
      async fetch(url: string, init?: RequestInit): Promise<Response> {
        assert.equal(name, 'reader');
        assert.equal(init?.method, 'POST');
        if (url === 'https://reader/source-refusal') return Response.json({ ok: true, until: null });
        const body = JSON.parse(String(init?.body)) as { origin: string; hosts: string[] };
        asked.push({ url, ...body });
        return Response.json({ text: '', until: Date.now() + 86_400_000, why: '' });
      },
    }),
  };
  const w = world({ READER });
  const one = game('300101');
  const two = game('300102');
  fake.slates.set(TODAY, [one, two]);
  fake.reads.set('300101', [read(one, HOCKEY_EVENTS.slice(0, 3))]);
  fake.reads.set('300102', [read(two, HOCKEY_EVENTS.slice(0, 3))]);

  assert.equal((await w.get('/api/board')).status, 200);
  assert.equal((await w.get(`/api/game/${one.key}`)).status, 200);
  assert.equal((await w.get(`/api/game/${two.key}`)).status, 200);
  // The objects lose their memory, as the platform does to idle ones, and are asked again a minute on.
  w.evict();
  await tick(60_000);
  assert.equal((await w.get(`/api/game/${one.key}`)).status, 200);
  assert.equal((await w.get('/api/board')).status, 200);

  assert.equal(robotsReads, 0);
  assert.ok(asked.length > 0);
  for (const entry of asked) {
    assert.equal(entry.url, 'https://reader/robots');
    assert.equal(entry.origin, 'https://feed.example.test');
    assert.deepEqual(entry.hosts, fake.adapter.hosts);
  }
  assert.ok(fetched.length > 0);
});

test('an unavailable robots outcome leaves an object to read robots.txt itself when the refusal check permits access', async () => {
  const READER = { getByName: () => ({ fetch: async (url: string) => url === 'https://reader/source-refusal'
    ? Response.json({ ok: true, until: null }) : new Response('{"ok":false}', { status: 503 }) }) };
  const w = world({ READER });
  const one = game('300103');
  fake.slates.set(TODAY, [one]);
  fake.reads.set('300103', [read(one, HOCKEY_EVENTS.slice(0, 3))]);
  assert.equal((await w.get(`/api/game/${one.key}`)).status, 200);
  await tick(5_000);
  assert.equal((await w.get(`/api/game/${one.key}`)).status, 200);
  assert.equal(robotsReads, 2); // the room's book and the board's: one each, kept for the day
});

test('an unavailable shared refusal outcome stops game-feed access before robots or source requests', async () => {
  const READER = { getByName: () => ({ fetch: async () => new Response('{"ok":false}', { status: 503 }) }) };
  const w = world({ READER });
  fake.slates.set(TODAY, [game('300104')]);
  assert.equal((await w.get('/api/board')).status, 502);
  assert.equal(robotsReads, 0);
  assert.equal(fetched.length, 0);
});
