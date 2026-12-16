// Events are kept by the source's own id. The NHL's play list is not only added to at the end: plays
// are inserted, removed and reordered after they first appear. These reads come from one recorded game
// (fixtures/nhl-pbp-2026020532.json, FLA at PHI on 2026-12-14): the first is the game cut after one
// play, and the second is built from the first, the way a live feed changes between two reads.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { nhl } from '../src/adapters/nhl.ts';
import type { AdapterGame, Fetcher, GameEvent, Patch, Phase } from '../src/model.ts';
import { RoomCore } from '../src/roomcore.ts';

const load = (name: string): any => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8'));
const cadence = (phase: Phase): number => nhl.cadence(phase);
const T0 = Date.parse('2026-12-15T01:05:00.000Z');
const at = (seconds: number): number => T0 + seconds * 1000;
// Each recorded shape arrives from a fresh successful source read at the test time.
const accept = (core: RoomCore, game: AdapterGame, now: number) => core.ok({ ...game, ref: { ...game.ref, observed: new Date(now).toISOString() } }, now);

/** The recorded game as a live read would have found it just after the play with this sortOrder. */
function cutAfter(raw: any, sortOrder: number): any {
  const plays = raw.plays.filter((p: any) => p.sortOrder <= sortOrder);
  const last = plays.at(-1);
  const goal = plays.findLast((p: any) => p.typeDescKey === 'goal');
  const [minutes, secs] = last.timeRemaining.split(':').map(Number);
  return {
    ...raw,
    gameState: 'LIVE',
    periodDescriptor: last.periodDescriptor,
    clock: { timeRemaining: last.timeRemaining, secondsRemaining: minutes * 60 + secs, running: false, inIntermission: false },
    homeTeam: { ...raw.homeTeam, score: goal?.details.homeScore ?? 0 },
    awayTeam: { ...raw.awayTeam, score: goal?.details.awayScore ?? 0 },
    plays,
  };
}

async function game(raw: unknown): Promise<AdapterGame> {
  const fetcher: Fetcher = async () => ({ data: raw, received: '2026-12-15T01:05:00Z', maxAge: null, age: null });
  return nhl.game('nhl', '2026020532', fetcher);
}

/** What a client does with a patch: withdraw by id, put each event in place by id, order by seq. */
function apply(held: GameEvent[], patch: Patch): GameEvent[] {
  const byId = new Map(held.map((event) => [event.id, event]));
  for (const id of patch.withdrawn) byId.delete(id);
  for (const event of patch.events) byId.set(event.id, event);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

const raw = load('nhl-pbp-2026020532.json');
const play = (eventId: number): any => {
  const found = raw.plays.find((p: any) => p.eventId === eventId);
  assert.ok(found, `play ${eventId}`);
  return found;
};

test('a play inserted, a play removed and two swapped: each sent once by id, the rest left alone', async () => {
  // Read 1: the game as it stood after a hit at 13:08 of the 2nd (sortOrder 363, play 560).
  const first = cutAfter(raw, 363);
  // Read 2, built from read 1: the next recorded play arrives at the end; a hit recorded late is slotted
  // in between two older plays; a shot on goal is taken back; two plays trade places.
  const late = { ...play(536), eventId: 9001, sortOrder: 341, timeRemaining: '14:40' };
  const second = {
    ...cutAfter(raw, 374),
    plays: [
      ...first.plays
        .filter((p: any) => p.eventId !== 433)
        .map((p: any) => (p.eventId === 449 ? { ...p, sortOrder: 350 } : p.eventId === 538 ? { ...p, sortOrder: 349 } : p)),
      late,
      play(574),
    ].sort((a: any, b: any) => a.sortOrder - b.sortOrder),
  };

  const core = new RoomCore(cadence);
  assert.equal(accept(core, await game(first), at(0)), null);
  const before = core.events;
  const beforeSituation = core.state(at(0))?.situation;
  const seqOf = new Map(before.map((event) => [event.id, event.seq]));
  assert.equal(before.at(-1)?.id, '560');

  const patch = accept(core, await game(second), at(3));
  assert.ok(patch);
  const after = core.events;
  assert.equal(after.length, before.length + 1, 'two arrived, one was taken back');
  assert.deepEqual(after.map((event) => event.seq), after.map((_, i) => i + 1), 'seq is 1, 2, 3 ... with no gaps');

  // The two that arrived carry the moment the room saw them; the moved plays keep what they had (no seen).
  assert.deepEqual(
    patch.events.map((event) => [event.id, event.seq - (seqOf.get(event.id) ?? event.seq), event.seen ?? null]),
    [
      ['511', -1, null], // after the removed shot: one place up
      ['536', -1, null],
      ['9001', 0, '2026-12-15T01:05:03.000Z'], // the late hit, in its place
      ['538', -1, null], // the swapped pair
      ['449', 1, null],
      ['574', 0, '2026-12-15T01:05:03.000Z'], // the newest play, at the end
    ],
  );
  assert.deepEqual(patch.withdrawn, ['433']);
  assert.equal(patch.eventCount, after.length);
  // The newest play of the first read did not move, so it is not sent again, let alone as new.
  assert.equal(patch.events.some((event) => event.id === '560'), false);
  // Everything that was not sent is exactly as it was.
  const sent = new Set(patch.events.map((event) => event.id));
  for (const event of after.filter((one) => !sent.has(one.id))) assert.deepEqual(event, before.find((one) => one.id === event.id));
  // A shot taken back is a shot fewer for the team that took it.
  const shots = (situation: unknown) => (situation as { shots: { home: number; away: number } }).shots;
  const side = play(433).details.eventOwnerTeamId === first.homeTeam.id ? 'home' : 'away';
  const was = shots(beforeSituation);
  assert.equal(shots(patch.situation)[side], was[side] - 1);

  // A client that held every event of the first read and applies the patch holds what the room holds.
  assert.deepEqual(apply(before, patch), after);
  // So does one that held only the newest 80, the most a state carries, for the events it can see.
  const newest = before.slice(-80);
  const applied = apply(newest, patch);
  for (const event of applied) assert.deepEqual(event, after.find((one) => one.id === event.id));

  // Read 3 is read 2 again: nothing to tell.
  assert.equal(accept(core, await game(second), at(6)), null);
});

test('removing a goal changes the score on every later play: each is sent again, and the goal is withdrawn', async () => {
  // Cut after the 2nd period's first goal (sortOrder 321, play 422), then take that goal back.
  const first = cutAfter(raw, 352);
  const second = { ...first, plays: first.plays.filter((p: any) => p.eventId !== 422), homeTeam: { ...first.homeTeam }, awayTeam: { ...first.awayTeam } };
  const goal = play(422);
  // The feed's own running score after the goal is gone: the team totals go back by one.
  const scorer = goal.details.eventOwnerTeamId === first.homeTeam.id ? 'homeTeam' : 'awayTeam';
  second[scorer] = { ...second[scorer], score: second[scorer].score - 1 };

  const core = new RoomCore(cadence);
  accept(core, await game(first), at(0));
  const before = core.events;
  const patch = accept(core, await game(second), at(3));
  assert.ok(patch);
  assert.deepEqual(patch.withdrawn, ['422']);
  const after = core.events;
  const i = before.findIndex((event) => event.id === '422');
  // Every play after the goal moved up one place; none arrived, so none carries `seen`.
  assert.deepEqual(patch.events.map((event) => event.id), before.slice(i + 1).map((event) => event.id));
  assert.ok(patch.events.every((event) => event.seen === undefined));
  assert.deepEqual(apply(before, patch), after);
  assert.deepEqual(patch.score, { home: second.homeTeam.score, away: second.awayTeam.score });
});

test('an id listed twice in one read is kept once, the first time it appears', async () => {
  const first = cutAfter(raw, 363);
  const twice = { ...first, plays: [...first.plays, { ...play(560), sortOrder: 364 }] };
  const core = new RoomCore(cadence);
  accept(core, await game(first), at(0));
  const before = core.events;
  assert.equal((await game(twice)).events.filter((event) => event.id === '560').length, 2, 'the adapter passes both on');
  assert.equal(accept(core, await game(twice), at(3)), null, 'nothing new for listeners');
  assert.deepEqual(core.events, before);
});

test('a play taken back and later restored arrives again', async () => {
  const first = cutAfter(raw, 363);
  const without = { ...first, plays: first.plays.filter((p: any) => p.eventId !== 560) };
  const core = new RoomCore(cadence);
  accept(core, await game(first), at(0));
  assert.deepEqual(accept(core, await game(without), at(3))?.withdrawn, ['560']);
  const back = accept(core, await game(first), at(6));
  assert.deepEqual(back?.events.map((event) => [event.id, event.seen]), [['560', '2026-12-15T01:05:06.000Z']]);
  assert.deepEqual(back?.withdrawn, []);
});
