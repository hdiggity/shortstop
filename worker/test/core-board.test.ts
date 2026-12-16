// The board with two sources, one answering and one not. The adapter registry is swapped for two
// scripted sources before the board loads; fetch is replaced and the clock is driven by hand.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { SourceDown } from '../src/model.ts';
import type { GameRef } from '../src/model.ts';
import { HOCKEY } from './fake-adapter.ts';
import { first, second } from './two-sources.ts';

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

test('a source whose last good list is two minutes old is named in stale, not missing, and its games stay', async () => {
  first.slates.set(TODAY, [ONE]);
  second.slates.set(TODAY, [OTHER]);
  const b = board();
  const fresh = await slate(b);
  assert.deepEqual([keys(fresh), fresh.missing, fresh.stale], [[OTHER.key, ONE.key].sort(), [], []]);

  // The second source stops answering. Under two minutes on, its list is old but not yet named stale.
  second.slates.set(TODAY, new SourceDown('feed.example.test answered 503'));
  mock.timers.tick(100_000);
  await settle();
  const soon = await slate(b);
  assert.deepEqual([keys(soon), soon.missing, soon.stale], [[OTHER.key, ONE.key].sort(), [], []]);

  mock.timers.tick(21_000);
  await settle();
  const late = await slate(b);
  assert.deepEqual([keys(late), late.missing, late.stale], [[OTHER.key, ONE.key].sort(), [], ['second']]);
  // The board is as old as its oldest list: the second source's, read at the start.
  assert.equal(late.observed, new Date(START).toISOString());
});
