import assert from 'node:assert/strict';
import { test } from 'node:test';

// Exercise the shipped browser reducer directly; it has no DOM or Worker dependencies.
const moduleUrl = new URL('../../site/js/arena/state.js', import.meta.url).href;
const { patched, gameMode, heartbeat } = await import(moduleUrl);
const parkUrl = new URL('../../site/js/arena/park.js', import.meta.url).href;
const { pitchLocation } = await import(parkUrl);
const now = Date.parse('2026-12-16T03:00:00Z');
const observed = new Date(now - 10_000).toISOString();
const event = (id: string, seq: number, text = id, scoring = false) => ({ id, seq, text, scoring, team: 'home' });
const state = () => ({ observed, phase: 'live', stale: false, home: { score: 2 }, away: { score: 1 },
  events: [event('earlier', 1), event('revised', 2, 'wrong scorer', true), event('withdrawn', 3)] });
const patch = (events: ReturnType<typeof event>[], extra = {}) => ({ observed, phase: 'live', score: { home: 3, away: 1 }, stale: false, events, ...extra });

test('frontpage atomically replaces corrected ids, removes withdrawals and orders the source positions', () => {
  const original = state();
  const update = patched(original, patch([event('revised', 4, 'correct scorer', true), event('new', 5)], { withdrawn: ['withdrawn'] }));
  assert.deepEqual(update.state.events.map((e: ReturnType<typeof event>) => [e.id, e.seq, e.text]),
    [['earlier', 1, 'earlier'], ['revised', 4, 'correct scorer'], ['new', 5, 'new']]);
  assert.deepEqual(update.fresh.map((e: ReturnType<typeof event>) => e.id), ['new'], 'a source correction is not a new scoring reaction');
  assert.equal(update.state.home.score, 3);
  assert.equal(original.events[1].text, 'wrong scorer', 'the previously rendered state remains intact');
});

test('frontpage does not celebrate old events reintroduced outside the reconnect window', () => {
  const update = patched(state(), patch([event('older-goal', 1, 'old goal', true)]));
  assert.equal(update.state.events.some((e: ReturnType<typeof event>) => e.id === 'older-goal'), true);
  assert.deepEqual(update.fresh, []);
});

test('frontpage rejects an incomplete patch that could erase an explicit source-stale flag', () => {
  const incomplete = patch([]) as Record<string, unknown>;
  delete incomplete.stale;
  assert.equal(patched({ ...state(), stale: true }, incomplete), null);
  assert.equal(patched(state(), patch([], { withdrawn: 'not-an-array' })), null);
});

test('frontpage bounds retained events while retaining the newest source positions', () => {
  const update = patched(state(), patch(Array.from({ length: 700 }, (_, i) => event('event-' + i, i + 10))));
  assert.equal(update.state.events.length, 500);
  assert.equal(update.state.events[0].seq, 210);
  assert.equal(update.state.events.at(-1).seq, 709);
});

test('frontpage live status requires a recent authoritative read and a connected non-stale source', () => {
  assert.equal(gameMode(state(), { now }), 'live');
  assert.equal(gameMode(state(), { now, connected: false }), 'stale');
  assert.equal(gameMode({ ...state(), stale: true }, { now }), 'stale');
  assert.equal(gameMode({ ...state(), observed: new Date(now - 90_001).toISOString() }, { now }), 'stale');
  assert.equal(gameMode({ ...state(), observed: new Date(now + 5_001).toISOString() }, { now }), 'stale');
  assert.equal(gameMode({ ...state(), observed: 'invalid' }, { now }), 'stale');
  assert.equal(gameMode(state(), { now: Number.NaN }), 'stale');
});

test('frontpage heartbeat accepts only a genuine newer bounded server read and never clears stale', () => {
  const held = { ...state(), stale: true };
  const updated = heartbeat(held, { observed: new Date(now).toISOString() }, now);
  assert.equal(updated.observed, new Date(now).toISOString());
  assert.equal(updated.stale, true);
  for (const ping of [{}, { observed: null }, { observed }, { observed: new Date(now - 11_000).toISOString() },
    { observed: new Date(now + 5_001).toISOString() }]) assert.equal(heartbeat(held, ping, now), held);
});

test('frontpage preserves replay, final and scheduled labels without calling them live', () => {
  assert.equal(gameMode({ ...state(), phase: 'final' }, { now }), 'final');
  assert.equal(gameMode({ ...state(), phase: 'pre' }, { now }), 'pre');
  assert.equal(gameMode({ ...state(), phase: 'postponed' }, { now }), 'pre');
  assert.equal(gameMode({ ...state(), stale: true }, { now, recorded: true }), 'replay');
});

test('frontpage pitch locations use canonical source feet and preserve estimates', () => {
  assert.deepEqual(pitchLocation({ px: 0, pz: 2 }), { x: 100, y: 154, estimated: false });
  assert.deepEqual(pitchLocation({ px: 1, pz: 3, pxEstimated: true, legacyX: 0, legacyY: 0 }),
    { x: 164, y: 90, estimated: true });
});

test('frontpage does not invent pitch coordinates from a recording’s legacy plot', () => {
  for (const value of [{ legacyX: 115, legacyY: 145 }, { px: null, pz: 2 }, { px: 0, pz: Number.NaN }, undefined]) {
    assert.equal(pitchLocation(value), null);
  }
});
