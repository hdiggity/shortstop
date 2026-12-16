import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { SourceDown } from '../src/model.ts';
import { HOCKEY, HOCKEY_EVENTS, fake, read } from './fake-adapter.ts';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './adapters/index.ts') return { url: new URL('./fake-adapter.ts', import.meta.url).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { Room } = await import('../src/room.ts');
const { EngineError, getBoard, getEvents, getGame, getGameText } = await import('../src/engine.ts');
const START = Date.parse('2026-12-15T00:10:00.000Z');
const iso = (at: number) => new Date(at).toISOString();
const key = HOCKEY.key;
const id = key.split('.')[2];
let maxAge = 2;

function kv() {
  const rows = new Map<string, unknown>();
  let writes = 0;
  return {
    rows,
    get writes() { return writes; },
    get: <T>(name: string) => structuredClone(rows.get(name)) as T | undefined,
    put: (name: string, value: unknown) => { writes++; rows.set(name, structuredClone(value)); },
    delete: (name: string) => rows.delete(name),
    list: () => [...rows],
  };
}
const room = (store = kv()) => new Room({ storage: { kv: store } } as unknown as ConstructorParameters<typeof Room>[0]);
const ask = (r: InstanceType<typeof Room>, route = '/state', extra = '') => r.fetch(new Request(`https://room${route}?key=${key}${extra}`));
const reads = () => fake.calls.filter((call) => call.startsWith('game')).length;
async function settle() { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); }
async function tick(ms: number) { mock.timers.tick(ms); await settle(); }
function listen(response: Response) {
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const messages: Array<{ event: string; data: Record<string, any> }> = [];
  let closed = false;
  const pump = (async () => {
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { closed = true; break; }
      text += decoder.decode(value, { stream: true });
      for (let end = text.indexOf('\n\n'); end >= 0; end = text.indexOf('\n\n')) {
        const lines = text.slice(0, end).split('\n');
        text = text.slice(end + 2);
        messages.push({ event: lines.find((line) => line.startsWith('event: '))!.slice(7),
          data: JSON.parse(lines.find((line) => line.startsWith('data: '))!.slice(6)) });
      }
    }
  })();
  return { messages, get closed() { return closed; }, leave: async () => { await reader.cancel(); await pump; } };
}

beforeEach(() => {
  fake.reset();
  maxAge = 2;
  fake.reads.set(id, [read(HOCKEY, HOCKEY_EVENTS)]);
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  mock.method(console, 'warn', () => {});
  mock.method(globalThis, 'fetch', async (input: URL) => String(input).endsWith('/robots.txt') ? new Response('', { status: 404 }) :
    Response.json({}, { headers: { 'cache-control': `max-age=${maxAge}` } }));
});
afterEach(() => { mock.timers.reset(); mock.restoreAll(); });

test('healthy current states revalidate at short source expiry and unchanged reads expose their actual time', async () => {
  const r = room();
  const first = await (await ask(r)).json() as Record<string, any>;
  assert.equal(first.observed, iso(START));
  assert.equal(first.freshUntil, iso(START + 2000));
  await tick(1999);
  assert.equal((await ask(r)).status, 200);
  assert.equal(reads(), 1);
  await tick(1);
  const next = await (await ask(r)).json() as Record<string, any>;
  assert.equal(next.observed, iso(START + 2000));
  assert.equal(next.freshUntil, iso(START + 4000));
  assert.equal(reads(), 2);
});

test('every current format, events and stream fails without old facts after source expiry', async () => {
  const r = room();
  assert.equal((await ask(r)).status, 200);
  fake.reads.set(id, [new SourceDown('private upstream words')]);
  await tick(2000);
  for (const [route, option] of [['/state', ''], ['/state', '&format=line'], ['/state', '&format=text'],
    ['/state', '&format=md'], ['/events', ''], ['/stream', '']]) {
    const response = await ask(r, route, option);
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(/Flyers|Panthers|score|events|private upstream words|nhl-/.test(await response.text()), false);
  }
  assert.equal(reads(), 2, 'backoff is respected without lending its duration to old facts');
});

test('stream expiry is fact-free and recovery sends a complete current state plus an immediate successful-read ping', async () => {
  const r = room();
  const stream = listen(await ask(r, '/stream'));
  await settle();
  fake.reads.set(id, [new SourceDown('not public')]);
  await tick(2000);
  const unavailable = stream.messages.find((message) => message.event === 'unavailable');
  assert.ok(unavailable);
  assert.deepEqual(Object.keys(unavailable.data).sort(), ['error', 'message', 'retryAfterS']);
  assert.equal(stream.messages.some((message) => message.event === 'patch' && message.data.stale), false);
  const corrected = { ...HOCKEY, home: { ...HOCKEY.home, score: 1 } };
  fake.reads.set(id, [read(corrected, HOCKEY_EVENTS)]);
  await tick(6000);
  const states = stream.messages.filter((message) => message.event === 'state');
  assert.equal(states.length, 2);
  assert.equal(states[1].data.home.score, 1);
  assert.equal(states[1].data.observed, iso(START + 8000));
  assert.equal(states[1].data.freshUntil, iso(START + 10_000));
  const ping = stream.messages.findLast((message) => message.event === 'ping');
  assert.equal(ping?.data.observed, iso(START + 8000));
  assert.equal(ping?.data.freshUntil, iso(START + 10_000));
  await stream.leave();
});

test('settled finals revalidate on demand after sixty seconds, correct after eviction, and hold no stream or poll', async () => {
  maxAge = 60;
  const store = kv();
  const final = { ...HOCKEY, phase: 'final' as const, start: '2026-12-01T00:00:00Z' };
  fake.reads.set(id, [read(final, HOCKEY_EVENTS)]);
  const r = room(store);
  assert.equal((await ask(r)).status, 200);
  const archivedWrites = store.writes;
  const ended = listen(await ask(r, '/stream'));
  await settle();
  assert.equal(ended.closed, true);
  assert.deepEqual(ended.messages.map((one) => one.event), ['state', 'end']);
  await tick(60_000);
  assert.equal(reads(), 1, 'settled finals have no always-on revalidation');
  const corrected = { ...final, home: { ...final.home, score: 4 } };
  fake.reads.set(id, [read(corrected, HOCKEY_EVENTS)]);
  const resumed = await (await ask(room(store))).json() as Record<string, any>;
  assert.equal(resumed.home.score, 4);
  assert.equal(resumed.observed, iso(START + 60_000));
  assert.equal(reads(), 2);
  assert.equal(store.writes, archivedWrites + 1, 'unchanged event rows are not rewritten merely for revalidation');
  await tick(60_000);
  fake.reads.set(id, [new SourceDown('refused final')]);
  const refused = await ask(room(store));
  assert.equal(refused.status, 502);
  assert.equal((await refused.text()).includes('score'), false);
  assert.ok(store.rows.get('events:0'), 'archive rows survive an unavailable current read');
});

test('legacy stored finals have no authority to claim a current score or invent a read timestamp', async () => {
  const store = kv();
  store.rows.set('final', { state: { ...HOCKEY, phase: 'final', observed: iso(START - 86_400_000), stale: false,
    events: HOCKEY_EVENTS, eventCount: HOCKEY_EVENTS.length, situation: null, lag: { basis: 'none', seconds: null } }, rows: 1 });
  store.rows.set('events:0', HOCKEY_EVENTS);
  fake.reads.set(id, [new SourceDown('down')]);
  assert.equal((await ask(room(store))).status, 502);
  assert.equal(reads(), 1, 'the legacy archive must actually be checked');
  assert.ok(store.rows.get('final'));
});

test('source minimum pauses can outlast validity, including across final-object eviction', async () => {
  maxAge = 120;
  const final = { ...HOCKEY, phase: 'final' as const, start: '2026-12-01T00:00:00Z' };
  fake.reads.set(id, [read(final, HOCKEY_EVENTS, { pace: 120 })]);
  const store = kv();
  assert.equal((await ask(room(store))).status, 200);
  await tick(60_000);
  assert.equal((await ask(room(store))).status, 502);
  assert.equal(reads(), 1, 'an expired result is withheld rather than polling before the source permits');
  await tick(60_000);
  assert.equal((await ask(room(store))).status, 200);
  assert.equal(reads(), 2);
});

test('Engine rejects old deployed, marked stale and mixed-current replies rather than trusting status 200', async () => {
  const fresh = { ...HOCKEY, observed: iso(START), freshUntil: iso(START + 3000), stale: false, events: HOCKEY_EVENTS };
  const data: { state: unknown; board: unknown; events: unknown; text: Response } = {
    state: fresh, board: { observed: iso(START), freshUntil: iso(START + 3000), games: [fresh], missing: [], stale: [] },
    events: { key, observed: iso(START), freshUntil: iso(START + 3000), events: HOCKEY_EVENTS }, text: new Response('legacy score'),
  };
  const env = { ASSETS: { fetch: async () => new Response('') },
    BOARD: { getByName: () => ({ fetch: async (url: string) => url.includes('/listed') ? new Response(null, { status: 204 }) : Response.json(data.board) }) },
    ROOM: { getByName: () => ({ fetch: async (url: string) => url.includes('format=') ? data.text.clone() : Response.json(url.includes('/events') ? data.events : data.state) }) } };
  assert.equal((await getGame(env, key)).home.code, HOCKEY.home.code);
  assert.equal((await getEvents(env, key)).events.length, HOCKEY_EVENTS.length);
  const down = (error: unknown) => error instanceof EngineError && error.code === 'source_down' && error.status === 502;
  data.state = { ...fresh, freshUntil: undefined };
  await assert.rejects(getGame(env, key), down);
  data.state = { ...fresh, stale: true };
  await assert.rejects(getGame(env, key), down);
  data.state = { ...fresh, observed: iso(START + 1) };
  await assert.rejects(getGame(env, key), down);
  data.events = { key, events: HOCKEY_EVENTS };
  await assert.rejects(getEvents(env, key), down);
  await assert.rejects(getGameText(env, key, 'md'), down);
  data.board = { observed: iso(START), freshUntil: iso(START + 3000), games: [fresh, { ...fresh, freshUntil: iso(START) }], missing: [], stale: [] };
  await assert.rejects(getBoard(env), down);
});
