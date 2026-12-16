// The room's logic, fed reads cut from two recorded games (see fake-adapter.ts).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AdapterGame, GameEvent, Phase } from '../src/model.ts';
import { NEWEST, RoomCore } from '../src/roomcore.ts';
import { BASEBALL, HOCKEY, HOCKEY_EVENTS, PITCHES, read } from './fake-adapter.ts';

const cadence = (phase: Phase): number => (phase === 'live' ? 3 : phase === 'break' ? 10 : phase === 'pre' ? 30 : 60);
const T0 = Date.parse('2026-12-15T00:10:00.000Z');
const at = (seconds: number): number => T0 + seconds * 1000;
const clock = (iso: string): number => Date.parse(`2026-12-14T${iso}Z`);
const seqs = (events: GameEvent[]): number[] => events.map((event) => event.seq);

// Recorded shapes are delivered by a new successful read at the supplied test time.
const accept = (core: RoomCore, game: AdapterGame, now: number) => core.ok({ ...game, ref: { ...game.ref, observed: new Date(now).toISOString() } }, now);

test('the first read gives a state and no patch; later patches carry only the new events', () => {
  const core = new RoomCore(cadence);
  assert.equal(core.state(at(0)), null);

  assert.equal(accept(core, read(HOCKEY, HOCKEY_EVENTS.slice(0, 3)), at(0)), null);
  const state = core.state(at(0));
  assert.equal(state?.key, 'fake.ice.2026020532');
  assert.equal(state?.home.code, 'PHI');
  assert.equal(state?.eventCount, 3);
  assert.deepEqual(seqs(state?.events ?? []), [1, 2, 3]);
  assert.equal(state?.stale, false);

  // The same game read again: nothing to say. A later read time alone is not news.
  assert.equal(accept(core, read({ ...HOCKEY, observed: '2026-12-15T00:10:03.000Z' }, HOCKEY_EVENTS.slice(0, 3)), at(3)), null);

  const two = accept(core, read({ ...HOCKEY, clock: '18:30', clockSeconds: 1110, observed: '2026-12-15T00:10:06.000Z' }, HOCKEY_EVENTS.slice(0, 5)), at(6));
  assert.deepEqual(seqs(two?.events ?? []), [4, 5]);
  assert.equal(two?.events[1]?.text, 'PHI takeaway: Barkey');
  assert.equal(two?.eventCount, 5);
  assert.equal(two?.clock, '18:30');
  assert.equal(two?.clockSeconds, 1110);
  assert.equal(two?.observed, '2026-12-15T00:10:06.000Z');
  assert.deepEqual(two?.score, { home: 0, away: 0 });

  // The goal: the rest of the events, and the score.
  const goal = accept(core, read({ ...HOCKEY, clock: '04:36', home: { ...HOCKEY.home, score: 1 } }, HOCKEY_EVENTS), at(9));
  assert.deepEqual(seqs(goal?.events ?? []), [6, 7], 'the room numbers events from 1 with no gaps, whatever the adapter gave');
  assert.equal(goal?.events[1]?.text, 'PHI goal: Matvei Michkov (15), wrist. Assists: Benoit, Cates');
  assert.equal(goal?.events[1]?.scoring, true);
  assert.deepEqual(goal?.score, { home: 1, away: 0 });
  assert.equal(goal?.eventCount, 7);

  // Only the clock moved: a patch with no events.
  const tick = accept(core, read({ ...HOCKEY, clock: '04:30', home: { ...HOCKEY.home, score: 1 } }, HOCKEY_EVENTS), at(12));
  assert.deepEqual(tick?.events, []);
  assert.equal(tick?.clock, '04:30');
  assert.deepEqual(seqs(core.events), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(tick?.withdrawn, []);
});

test('a state carries the newest 80 events and counts them all', () => {
  const core = new RoomCore(cadence);
  const hit = HOCKEY_EVENTS[2];
  assert.ok(hit);
  const many = Array.from({ length: 200 }, (_, i): GameEvent => ({ ...hit, seq: i + 1, id: `nhl-${i + 1}` }));
  accept(core, read(HOCKEY, many), at(0));
  const state = core.state(at(0));
  assert.equal(NEWEST, 80);
  assert.equal(state?.events.length, 80);
  assert.equal(state?.events[0]?.seq, 121);
  assert.equal(state?.events[79]?.seq, 200);
  assert.equal(state?.eventCount, 200);
  assert.equal(core.events.length, 200);
});

test('seen is stamped only on events that arrive after the first read, and never changes', () => {
  const core = new RoomCore(cadence);
  // Whatever an adapter puts in `seen` is dropped: the room owns it.
  const first = PITCHES.slice(0, 3).map((pitch) => ({ ...pitch, seen: '2020-01-01T00:00:00.000Z' }));
  accept(core, read(BASEBALL, first), clock('23:07:47.000'));
  assert.deepEqual(core.events.map((event) => event.seen), [undefined, undefined, undefined]);
  assert.equal('seen' in (core.events[0] ?? {}), false);

  const patch = accept(core, read(BASEBALL, PITCHES.slice(0, 4)), clock('23:07:50.000'));
  assert.deepEqual(seqs(patch?.events ?? []), [4]);
  assert.equal(patch?.events[0]?.seen, '2026-12-14T23:07:50.000Z');
  assert.deepEqual(core.events.map((event) => event.seen), [undefined, undefined, undefined, '2026-12-14T23:07:50.000Z']);

  // Read again three seconds later: the stamp stays what it was.
  accept(core, read(BASEBALL, PITCHES.slice(0, 4)), clock('23:07:53.000'));
  assert.equal(core.events[3]?.seen, '2026-12-14T23:07:50.000Z');
  assert.equal(core.state(clock('23:07:53.000'))?.events[3]?.seen, '2026-12-14T23:07:50.000Z');
});

test('lag from event times is seen minus wall for the newest arrival, and null before one', () => {
  const core = new RoomCore(cadence);
  const eventWall = { lag: { basis: 'event-wall', seconds: null } } as const;

  accept(core, read(BASEBALL, PITCHES.slice(0, 3), eventWall), clock('23:07:47.000'));
  assert.deepEqual(core.state(clock('23:07:47.000'))?.lag, { basis: 'event-wall', seconds: null });

  // The fourth pitch was thrown at 23:07:46.862 and seen at 23:07:50.000: 3.138 s behind.
  const patch = accept(core, read(BASEBALL, PITCHES.slice(0, 4), eventWall), clock('23:07:50.000'));
  assert.deepEqual(patch?.lag, { basis: 'event-wall', seconds: 3 });

  // Quiet reads every three seconds keep the last measurement.
  for (const time of ['23:07:53', '23:07:56', '23:07:59', '23:08:02', '23:08:05', '23:08:08', '23:08:11']) {
    assert.equal(accept(core, read(BASEBALL, PITCHES.slice(0, 4), eventWall), clock(`${time}.000`)), null);
  }
  assert.deepEqual(core.state(clock('23:08:11.000'))?.lag, { basis: 'event-wall', seconds: 3 });

  // The fifth pitch: thrown at 23:08:09.599, seen at 23:08:14.000.
  const next = accept(core, read(BASEBALL, PITCHES, eventWall), clock('23:08:14.000'));
  assert.deepEqual(next?.lag, { basis: 'event-wall', seconds: 4 });
});

test('lag from the source is passed on as the adapter gave it', () => {
  const core = new RoomCore(cadence);
  accept(core, read(HOCKEY, HOCKEY_EVENTS.slice(0, 3), { lag: { basis: 'source-stamp', seconds: 4 } }), at(0));
  assert.deepEqual(core.state(at(0))?.lag, { basis: 'source-stamp', seconds: 4 });
  accept(core, read(HOCKEY, HOCKEY_EVENTS.slice(0, 3)), at(3));
  assert.deepEqual(core.state(at(3))?.lag, { basis: 'none', seconds: null });
});

test('an event that arrives while the room was not watching is not stamped and does not set the lag', () => {
  const core = new RoomCore(cadence);
  const eventWall = { lag: { basis: 'event-wall', seconds: null } } as const;
  accept(core, read(BASEBALL, PITCHES.slice(0, 4), eventWall), clock('23:07:50.000'));

  // Thirty seconds with no read is more than three cadences: nobody knows when the pitch came in.
  const patch = accept(core, read(BASEBALL, PITCHES, eventWall), clock('23:08:20.000'));
  assert.deepEqual(seqs(patch?.events ?? []), [5]);
  assert.equal(patch?.events[0]?.seen, undefined);
  assert.deepEqual(patch?.lag, { basis: 'event-wall', seconds: null });
});

test('default waits are bounded while a longer explicit source pause is respected', () => {
  const core = new RoomCore(cadence);
  assert.equal(core.wait(), 60); // nothing read yet: the phase is unknown

  const wait = (phase: Phase, pace: number | null): number => {
    accept(core, read({ ...HOCKEY, phase }, HOCKEY_EVENTS, { pace }), at(0));
    return core.wait();
  };
  assert.equal(wait('live', null), 3);
  assert.equal(wait('live', 1), 3);
  assert.equal(wait('live', 5), 5);
  assert.equal(wait('live', 120), 120); // a source pause is never truncated
  assert.equal(wait('break', null), 10);
  assert.equal(wait('pre', null), 30);
  assert.equal(wait('pre', 45), 45);
  assert.equal(wait('live', Number.NaN), 60); // nonsense from an adapter means slow, never fast

  const eager = new RoomCore(() => 1);
  accept(eager, read(HOCKEY, HOCKEY_EVENTS), at(0));
  assert.equal(eager.wait(), 3);
});

test('each failed read doubles the wait up to a minute, and a good read resets it', () => {
  const core = new RoomCore(cadence);
  accept(core, read(HOCKEY, HOCKEY_EVENTS), at(0));
  const waits = [3, 9, 21, 45, 93, 153, 213].map((second) => {
    core.fail(at(second));
    return core.wait();
  });
  assert.deepEqual(waits, [6, 12, 24, 48, 60, 60, 60]);
  accept(core, read(HOCKEY, HOCKEY_EVENTS), at(273));
  assert.equal(core.wait(), 3);
});

test('a state expires at its successful cadence and failed reads never carry old facts', () => {
  const core = new RoomCore(cadence);
  accept(core, read(HOCKEY, HOCKEY_EVENTS), at(0));

  assert.equal(core.fail(at(3)), null);
  assert.equal(core.state(at(2.999))?.stale, false);
  assert.equal(core.state(at(3)), null); // by the clock alone, for a snapshot

  const stale = core.fail(at(9));
  assert.equal(stale, null); // no scores or events are returned on expiry
  assert.equal(core.state(at(9)), null); // still the time of the last read that worked
  assert.equal(core.fail(at(21)), null);

  accept(core, read(HOCKEY, HOCKEY_EVENTS), at(45));
  assert.equal(core.state(at(45))?.stale, false);
});

test('final: active correction polling can end, but its current read still expires', () => {
  const core = new RoomCore(cadence);
  accept(core, read(HOCKEY, HOCKEY_EVENTS.slice(0, 6)), at(0));
  assert.equal(core.done, false);

  const over = { ...HOCKEY, phase: 'final' as const, clock: '00:00', clockSeconds: 0, clockRunning: false, period: 'Final (SO)', home: { ...HOCKEY.home, score: 4 }, away: { ...HOCKEY.away, score: 3 } };
  const last = accept(core, read(over, HOCKEY_EVENTS), at(3));
  assert.equal(last?.phase, 'final');
  assert.equal(last?.period, 'Final (SO)');
  assert.deepEqual(last?.score, { home: 4, away: 3 });
  assert.deepEqual(seqs(last?.events ?? []), [7]);
  assert.equal(last?.events[0]?.seen, '2026-12-15T00:10:03.000Z');
  // The first final read does not end it: the source can still correct the result.
  assert.equal(core.done, false);

  // A correction inside the window: the goal's words change. It is sent again, keeps its seq and its seen.
  const goal = HOCKEY_EVENTS[6];
  assert.ok(goal);
  const fixed = [...HOCKEY_EVENTS.slice(0, 6), { ...goal, text: 'PHI goal: Matvei Michkov (15), wrist. Assists: Benoit' }];
  const correction = accept(core, read(over, fixed), at(63));
  assert.deepEqual(correction?.events.map((event) => [event.seq, event.id, event.text, event.seen]), [[7, 'nhl-255', 'PHI goal: Matvei Michkov (15), wrist. Assists: Benoit', '2026-12-15T00:10:03.000Z']]);
  assert.deepEqual(correction?.withdrawn, []);
  assert.equal(core.done, false);

  // Ten minutes after the first final read, still final: done. Nothing changed, so there is nothing to tell.
  assert.equal(accept(core, read(over, fixed), at(602)), null);
  assert.equal(core.done, false);
  assert.equal(accept(core, read(over, fixed), at(603)), null);
  assert.equal(core.done, true);
  assert.equal(core.state(at(86_400)), null);
});

test('an older copy cannot renew the held facts or restore an expired state', () => {
  const core = new RoomCore(cadence);
  assert.equal(core.unchanged(at(0)), null);
  accept(core, read(HOCKEY, HOCKEY_EVENTS), at(0));
  const held = core.state(at(0));
  assert.equal(core.unchanged(at(2)), null);
  assert.deepEqual(core.state(at(2)), held);
  assert.equal(core.fail(at(3)), null);
  assert.equal(core.state(at(3)), null);
  assert.equal(core.unchanged(at(15)), null);
  assert.equal(core.state(at(15)), null);
  assert.equal(core.wait(), 3);
});

test('final taken back: a read that is not final starts the ten minutes again', () => {
  const core = new RoomCore(cadence);
  const over = { ...HOCKEY, phase: 'final' as const, clockRunning: false };
  accept(core, read(over, HOCKEY_EVENTS), at(0));
  accept(core, read(HOCKEY, HOCKEY_EVENTS), at(300));
  accept(core, read(over, HOCKEY_EVENTS), at(360));
  accept(core, read(over, HOCKEY_EVENTS), at(900));
  assert.equal(core.done, false, 'ten minutes count from 360 s, not from 0');
  accept(core, read(over, HOCKEY_EVENTS), at(960));
  assert.equal(core.done, true);
});

test('a game first read as final twelve hours or more after its start is done at once', () => {
  // T0 is 2026-12-15T00:10Z. A start at 12:10Z the day before is exactly twelve hours earlier.
  const over = (start: string) => read({ ...HOCKEY, phase: 'final', start }, HOCKEY_EVENTS);
  const old = new RoomCore(cadence);
  accept(old, over('2026-12-14T12:10:00Z'), at(0));
  assert.equal(old.done, true);
  const recent = new RoomCore(cadence);
  accept(recent, over('2026-12-14T12:10:01Z'), at(0));
  assert.equal(recent.done, false);
  // A start that is not a time never counts as long over.
  const unknown = new RoomCore(cadence);
  accept(unknown, over('not a time'), at(0));
  assert.equal(unknown.done, false);
});

test('malformed, future, expired and stale successful inputs cannot replace current facts', () => {
  const core = new RoomCore(cadence);
  core.ok(read(HOCKEY, HOCKEY_EVENTS), at(0));
  const original = core.state(at(0));
  for (const observed of ['2026-02-30T00:00:00.000Z', 'bad', new Date(at(.001)).toISOString(), new Date(at(-60)).toISOString()]) {
    assert.throws(() => core.ok(read({ ...HOCKEY, observed }, []), at(0)), /invalid or expired/);
    assert.deepEqual(core.state(at(0)), original);
  }
  assert.throws(() => core.ok(read({ ...HOCKEY, freshUntil: HOCKEY.observed }, []), at(0)), /invalid or expired/);
  assert.throws(() => core.ok({ ...read(HOCKEY, []), stale: true } as AdapterGame, at(0)), /invalid or expired/);
});

test('success fixes expiry across failures, old-copy confirmations and settled finals', () => {
  const core = new RoomCore(cadence);
  core.ok(read(HOCKEY, HOCKEY_EVENTS), at(0));
  assert.equal(core.state(at(0))?.freshUntil, new Date(at(3)).toISOString());
  core.fail(at(1));
  core.unchanged(at(2));
  assert.equal(core.state(at(2.999))?.freshUntil, new Date(at(3)).toISOString());
  assert.equal(core.state(at(3)), null);
  assert.equal(core.fail(at(3)), null);
  const final = new RoomCore(cadence);
  final.ok(read({ ...HOCKEY, phase: 'final', start: '2026-12-01T00:00:00Z' }, HOCKEY_EVENTS), at(0));
  assert.equal(final.done, true);
  assert.ok(final.state(at(59.999)));
  assert.equal(final.state(at(60)), null);
  assert.equal(final.events.length, HOCKEY_EVENTS.length, 'dated archive events remain internally');
});

test('a short upstream expiry is preserved and a long source pause cannot extend current validity', () => {
  const short = new RoomCore(cadence);
  short.ok(read({ ...HOCKEY, freshUntil: new Date(at(1.25)).toISOString() }, HOCKEY_EVENTS), at(0));
  assert.ok(short.state(at(1.249)));
  assert.equal(short.state(at(1.25)), null);
  const slow = new RoomCore(cadence);
  slow.ok(read(HOCKEY, HOCKEY_EVENTS, { pace: 120 }), at(0));
  assert.equal(slow.wait(), 120);
  assert.equal(slow.state(at(60)), null);
});
