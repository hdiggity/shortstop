// The board with two sources, one answering and one not. The adapter registry is swapped for two
// scripted sources before the board loads; fetch is replaced and the clock is driven by hand.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { SourceDown } from '../src/model.ts';
import type { GameRef } from '../src/model.ts';
import { HOCKEY } from './fake-adapter.ts';
import { adapters as testAdapters, first, second } from './two-sources.ts';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './adapters/index.ts') return { url: new URL('./two-sources.ts', import.meta.url).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { Board } = await import('../src/board.ts');

const START = Date.parse('2026-12-15T02:00:00.000Z'); // ten hours back is 2026-12-14: that is the slate
const TODAY = '2026-12-14';
const ONE: GameRef = { ...HOCKEY, key: 'fake.ice.700001' };
const OTHER: GameRef = { ...HOCKEY, key: 'second.ice.700002' };

type Json = Record<string, any>;

/** The synchronous key-value store of a Durable Object, as a map. */
function kv() {
  const rows = new Map<string, unknown>();
  return {
    get: <T = unknown>(key: string): T | undefined => rows.get(key) as T | undefined,
    put: <T>(key: string, value: T): void => void rows.set(key, value),
    delete: (key: string): boolean => rows.delete(key),
    list: <T = unknown>(): Iterable<[string, T]> => [...rows] as Array<[string, T]>,
  };
}

const board = () => new Board({ storage: { kv: kv() } } as unknown as ConstructorParameters<typeof Board>[0]);
const slate = async (b: InstanceType<typeof Board>): Promise<Json> => (await (await b.fetch(new Request(`https://board/slate?date=${TODAY}`))).json()) as Json;
const keys = (body: Json): string[] => body.games.map((one: GameRef) => one.key).sort();

/** Lets promise work that is already due finish. setImmediate is left real for this. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  first.reset();
  second.reset();
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  mock.method(globalThis, 'fetch', async (input: URL) =>
    String(input).endsWith('/robots.txt')
      ? new Response('', { status: 404 })
      : new Response('{}', { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=2' } }),
  );
  mock.method(console, 'warn', () => {});
});

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

test('a source that has never answered is named in missing, and the other source still shows its games', async () => {
  first.slates.set(TODAY, [ONE]);
  second.slates.set(TODAY, new SourceDown('feed.example.test answered 503'));

  const body = await slate(board());
  assert.deepEqual([keys(body), body.missing, body.stale], [[ONE.key], ['second'], []]);
  assert.deepEqual([first.calls, second.calls], [[`board ${TODAY}`], [`board ${TODAY}`]]);
});

test('an expired failed source is omitted as missing and retries cannot renew its list', async () => {
  first.slates.set(TODAY, [ONE]);
  second.slates.set(TODAY, [OTHER]);
  const b = board();
  const fresh = await slate(b);
  assert.deepEqual([keys(fresh), fresh.missing, fresh.stale], [[OTHER.key, ONE.key].sort(), [], []]);

  // The second source stops answering; expired facts never survive in a current list.
  second.slates.set(TODAY, new SourceDown('feed.example.test answered 503'));
  mock.timers.tick(100_000);
  await settle();
  const soon = await slate(b);
  assert.deepEqual([keys(soon), soon.missing, soon.stale], [[ONE.key], ['second'], []]);

  mock.timers.tick(21_000);
  await settle();
  const late = await slate(b);
  assert.deepEqual([keys(late), late.missing, late.stale], [[ONE.key], ['second'], []]);
  assert.equal(late.observed, new Date(START + 121_000).toISOString());
  assert.equal(second.calls.length, 2, 'backoff neither retries nor restores an expired list');
});

test('healthy short-lived lists revalidate at their boundary rather than the fifteen-second default', async () => {
  first.slates.set(TODAY, [ONE]);
  second.slates.set(TODAY, [OTHER]);
  const b = board();
  assert.equal((await slate(b)).freshUntil, new Date(START + 2000).toISOString());
  mock.timers.tick(1999);
  assert.deepEqual(keys(await slate(b)), [ONE.key, OTHER.key].sort());
  assert.equal(first.calls.length, 1);
  mock.timers.tick(1);
  const next = await slate(b);
  assert.deepEqual(keys(next), [ONE.key, OTHER.key].sort());
  assert.equal(next.observed, new Date(START + 2000).toISOString());
  assert.equal(next.freshUntil, new Date(START + 4000).toISOString());
  assert.equal(first.calls.length, 2);
});

test('no successful list or source text escapes when every expired source fails', async () => {
  first.slates.set(TODAY, [ONE]);
  second.slates.set(TODAY, [OTHER]);
  const b = board();
  await slate(b);
  first.slates.set(TODAY, new SourceDown('secret source detail'));
  second.slates.set(TODAY, new SourceDown('secret source detail'));
  mock.timers.tick(2000);
  const response = await b.fetch(new Request(`https://board/slate?date=${TODAY}`));
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(/700001|700002|Flyers|secret source detail|games/.test(await response.text()), false);
});

test('a slow second source cannot launder a first list which expires while Promise.all waits', async () => {
  first.slates.set(TODAY, [ONE]);
  let firstReady = (): void => {};
  const completed = new Promise<void>((resolve) => { firstReady = resolve; });
  const fast = first.adapter.board;
  mock.method(first.adapter, 'board', async (...args: Parameters<typeof fast>) => {
    const result = await fast(...args);
    firstReady();
    return result;
  });
  const original = second.adapter.board;
  mock.method(testAdapters.second, 'board', async (...args: Parameters<typeof original>) => {
    await new Promise((resolve) => setTimeout(resolve, 2500));
    return original(...args);
  });
  second.slates.set(TODAY, [OTHER]);
  const pending = slate(board());
  await completed;
  await settle();
  mock.timers.tick(2500);
  await settle();
  const body = await pending;
  assert.deepEqual([keys(body), body.missing], [[OTHER.key], ['fake']], JSON.stringify({ now: Date.now(), observed: body.observed, freshUntil: body.freshUntil,
    games: body.games.map((game: GameRef) => ({ key: game.key, observed: game.observed, freshUntil: game.freshUntil })) }));
  assert.equal(body.observed, new Date(START + 2500).toISOString());
});

test('malformed and future read times fail closed', async () => {
  for (const observed of ['not a time', new Date(START + 1).toISOString()]) {
    mock.method(first.adapter, 'board', async () => [{ ...ONE, observed }]);
    second.slates.set(TODAY, new SourceDown('unavailable'));
    const response = await board().fetch(new Request(`https://board/slate?date=${TODAY}`));
    assert.equal(response.status, 502);
  }
});
