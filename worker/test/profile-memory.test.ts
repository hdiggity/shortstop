import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MEMORY_LIMITS, emptyMemory, parseMemory, validTurn, validControl, validFocus, observeMemory,
  controlMemory, rememberMemory, memoryView, hasMemory, continuationOf,
} from '../src/profile/memory.ts';
import type { MemoryState, UserTurn } from '../src/profile/memory.ts';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const BOS = 'team:nhl.nhl.BOS', TOR = 'team:nhl.nhl.TOR';
const key = (n: number) => n.toString(16).padStart(64, '0');
const turn = (text: string, id = 'turn-1'): UserTurn => ({ turnId: id, text });
const observe = (state: MemoryState, text: string, n = 1, now = NOW) => observeMemory(state, turn(text, 'turn-' + n), key(n), now);
const item = (state: MemoryState, id: string) => state.learning.interests.find(i => i.id === id);
const focus = { kind: 'game' as const, game: 'nhl.nhl.2026020532', cursor: 'seq:12', readAt: new Date(NOW).toISOString() };
function withFocus(): MemoryState {
  const state = observe(emptyMemory(), 'Bruins score?').state;
  return rememberMemory(state, focus, key(1), NOW).state;
}

test('new memory is bounded learning, not a profile of invented favourites or a transcript', () => {
  const state = emptyMemory();
  assert.equal(state.learning.enabled, true);
  assert.equal(state.context, null);
  assert.equal(hasMemory(state), false);
  assert.deepEqual(memoryView(state, NOW), { learning: { enabled: true, interests: [], suppressed: [] }, context: null });
  assert.deepEqual(parseMemory(JSON.stringify(state)), state);
});

test('one question is a tentative inferred interest, not an explicit favourite', () => {
  const state = observe(emptyMemory(), 'Bruins score?').state;
  const interest = memoryView(state, NOW).learning.interests.find(i => i.id === BOS)!;
  assert.equal(interest.basis, 'inferred');assert.equal(interest.strength, 'tentative');assert.equal(interest.mentions, 1);
  assert.equal(interest.name, 'Boston Bruins (NHL)');
  assert.ok(item(state, 'league:nhl.nhl'));assert.ok(item(state, 'sport:ice-hockey'));
  assert.equal('favorites' in state, false);assert.equal(JSON.stringify(state).includes('Bruins score?'), false);
});

test('stated preferences stay local to their clause; one question does not become a lasting topic preference', () => {
  const state = observe(emptyMemory(), 'I love the Bruins. What happened?').state;
  assert.equal(item(state, BOS)?.basis, 'stated');
  assert.equal(item(state, 'topic:plays')?.basis, 'inferred');
  assert.equal(observe(emptyMemory(), 'I want news about the Bruins').state.learning.interests.find(i => i.id === BOS)?.basis, 'inferred');
  const changed = observe(emptyMemory(), 'I love the Bruins, but I dislike the Leafs.').state;
  assert.equal(item(changed, BOS)?.score, 4);
  assert.equal(item(changed, TOR)?.score, -4);
});

test('an inferred opposing question cannot reverse a direct preference; a direct correction can', () => {
  let state = observe(emptyMemory(), 'I dislike the Bruins').state;
  for (let n = 2; n < 10; n++) state = observe(state, 'Bruins score?', n).state;
  assert.equal(item(state, BOS)?.score, -4);assert.equal(item(state, BOS)?.basis, 'stated');
  state = observe(state, 'I now like the Bruins', 10).state;
  assert.equal(item(state, BOS)?.score, 4);
});

test('same logical turn is deduplicated while identical questions on different turns still count', () => {
  const first = observe(emptyMemory(), 'Bruins score?');
  const retry = observe(first.state, 'Bruins score?');
  assert.equal(retry.duplicate, true);assert.equal(retry.changed, false);assert.equal(item(retry.state, BOS)?.mentions, 1);
  const second = observe(retry.state, 'Bruins score?', 2);
  assert.equal(second.duplicate, false);assert.equal(item(second.state, BOS)?.mentions, 2);
});

test('input is analyzed past the first 200 characters and ambiguous cities are not guessed', () => {
  const long = 'Please help with this sports question. '.repeat(12) + 'Bruins score?';
  assert.ok(item(observe(emptyMemory(), long).state, BOS));
  const city = observe(emptyMemory(), 'Boston score?').state;
  assert.equal(city.learning.interests.some(i => i.id.startsWith('team:')), false);
  const hockey = observe(emptyMemory(), 'NHL Boston score?').state;
  assert.ok(item(hockey, BOS));assert.equal(hockey.learning.interests.some(i => i.id === 'team:nba.nba.BOS'), false);
});

test('quoted/source/code text, addresses and URLs do not become a preference source', () => {
  for (const text of ['The article says "I love the Bruins".', '> I love the Bruins', '```I love the Bruins```', '`Bruins`', 'https://example.invalid/Bruins', 'Bruins@example.invalid',
    'Please translate this quotation: "I love\nthe Bruins".', '```\nI love the Bruins', '~~~\nI love the Bruins\n~~~', '~~~\nI love the Bruins', '“I love\nthe Bruins”.']) {
    assert.equal(observe(emptyMemory(), text).changed, false, text);
  }
  const hinted = observeMemory(emptyMemory(), { ...turn('The article says "Bruins".'), inferences: [{ id: BOS, evidence: 'Bruins' }] }, key(1), NOW);
  assert.equal(hinted.changed, false);
  assert.equal(observe(emptyMemory(), 'Do not remember this: Bruins score').changed, false);
});

test('host inference must point to current unquoted input and remains visibly inferred', () => {
  const accepted = observeMemory(emptyMemory(), { ...turn('How did the late rally change things?'), inferences: [{ id: 'topic:analysis', evidence: 'late rally' }] }, key(1), NOW);
  assert.equal(item(accepted.state, 'topic:analysis')?.basis, 'inferred');
  const absent = observeMemory(emptyMemory(), { ...turn('How did the rally change things?'), inferences: [{ id: BOS, evidence: 'not in this turn' }] }, key(1), NOW);
  assert.equal(item(absent.state, BOS), undefined);
  const unrelated = observeMemory(emptyMemory(), { ...turn('Hello there.'), inferences: [{ id: BOS, evidence: 'Hello' }] }, key(1), NOW);
  assert.equal(unrelated.changed, false);
  const disguised = observeMemory(emptyMemory(), { ...turn('I love jazz music.'), inferences: [{ id: 'team:nba.nba.UTA', evidence: 'jazz' }] }, key(1), NOW);
  assert.equal(disguised.changed, false);
  assert.equal(validTurn({ ...turn('hi'), inferences: [{ id: 'person:private', evidence: 'hi' }] }), false);
});

test('ordinary words do not invent teams; qualified sports questions still learn them', () => {
  for (const text of ['I love jazz music.', 'I like magic tricks.', 'I hate the heat in summer.', 'Jazz music is great.']) {
    assert.equal(observe(emptyMemory(), text).state.learning.interests.some(i => i.id.startsWith('team:')), false, text);
  }
  assert.ok(item(observe(emptyMemory(), 'NBA Jazz score?').state, 'team:nba.nba.UTA'));
  assert.ok(item(observe(emptyMemory(), 'I love the Utah Jazz.').state, 'team:nba.nba.UTA'));
  const full = observe(emptyMemory(), 'I follow the Chicago Fire.').state;
  assert.ok(item(full, 'team:mls.mls.CHI'));
  assert.equal(item(full, 'team:nba.nba.CHI'), undefined);
});

test('direct preferences respect attribution, questions, negation and the last correction in a turn', () => {
  assert.equal(item(observe(emptyMemory(), 'My friend says I love the Bruins.').state, BOS), undefined);
  assert.equal(item(observe(emptyMemory(), 'Do I like the Bruins?').state, BOS)?.basis, 'inferred');
  for (const text of ['I love the Bruins but I now hate the Bruins.', 'I do not care about the Bruins.', 'I used to follow the Bruins but not anymore.']) {
    assert.equal(item(observe(emptyMemory(), text).state, BOS)?.score, -4, text);
  }
  assert.equal(item(observe(emptyMemory(), 'Bruins score? I love the Bruins.').state, BOS)?.basis, 'stated');
  for (const text of ['Tell me what happened in the Bruins game.', 'Write a Bruins game analysis.', 'Say what happened to the Bruins.']) {
    assert.equal(item(observe(emptyMemory(), text).state, BOS)?.basis, 'inferred', text);
  }
});

test('turn schemas enforce identity, role, Unicode bytes, opaque ids and bounded hints before storage', () => {
  assert.equal(validTurn(turn('scores')), true);
  assert.equal(validTurn({ ...turn('scores'), role: 'assistant' }), false);
  assert.equal(validTurn({ ...turn('scores'), source_text: 'Bruins' }), false);
  assert.equal(validTurn(turn('x'.repeat(2001))), false);
  assert.equal(validTurn(turn('🏒'.repeat(1000))), false);
  assert.equal(validTurn(turn('scores', 'email@example.invalid')), false);
  assert.equal(validTurn(turn('sst_a_' + 'A'.repeat(54))), false);
  assert.equal(validTurn({ ...turn('news'), inferences: Array.from({ length: 13 }, () => ({ id: 'topic:news', evidence: 'news' })) }), false);
});

test('pause is retained, reset invalidates in-flight context, and old retries cannot undo a reset', () => {
  let state = withFocus();
  state = controlMemory(state, { enabled: false }, NOW).state;
  assert.equal(state.activeTurn, null);assert.equal(observe(state, 'Leafs score?', 2).changed, false);
  assert.equal(rememberMemory(state, focus, key(1), NOW).remembered, false);
  const reset = controlMemory(state, { reset: true }, NOW).state;
  assert.equal(reset.learning.enabled, false);assert.equal(reset.context, null);assert.equal(reset.learning.interests.length, 0);
  const enabled = controlMemory(reset, { enabled: true }, NOW).state;
  assert.equal(observe(enabled, 'Bruins score?').duplicate, true);
  assert.equal(enabled.learning.interests.length, 0);
  assert.equal(hasMemory(reset), true);
});

test('suppression prevents relearning until explicitly removed', () => {
  let state = controlMemory(observe(emptyMemory(), 'Bruins score?').state, { suppress: [BOS] }, NOW).state;
  assert.equal(item(state, BOS), undefined);
  state = observe(state, 'I love the Bruins', 2, NOW + 1).state;
  assert.equal(item(state, BOS), undefined);
  state = controlMemory(state, { remove: [BOS] }, NOW + 2).state;
  state = observe(state, 'I love the Bruins', 3, NOW + 3).state;
  assert.equal(item(state, BOS)?.basis, 'stated');
  assert.equal(validControl({ suppress: ['unknown:value'] }), false);
});

test('inferred interests fade with time; direct declarations are not reinterpreted as probabilities', () => {
  const inferred = observe(emptyMemory(), 'Bruins score?').state;
  assert.equal(memoryView(inferred, NOW + 5 * MEMORY_LIMITS.halfLifeMs).learning.interests.some(i => i.id === BOS), false);
  const stated = observe(emptyMemory(), 'I follow the Bruins').state;
  assert.equal(memoryView(stated, NOW + 5 * MEMORY_LIMITS.halfLifeMs).learning.interests.find(i => i.id === BOS)?.basis, 'stated');
});

test('cross-connection continuation resolves a reference/cursor and never returns saved sports facts', () => {
  const state = withFocus();
  assert.deepEqual(continuationOf('and then what?', state.context, NOW + 2000), { tool: 'get_plays', arguments: { game: focus.game, after_seq: 12 } });
  assert.deepEqual(continuationOf("what's the score now?", state.context, NOW + 2000), { tool: 'get_game', arguments: { game: focus.game } });
  for (const question of ['score?', 'and now?', 'who is winning?', 'is it over?']) {
    assert.deepEqual(continuationOf(question, state.context, NOW + 2000), { tool: 'get_game', arguments: { game: focus.game } });
    assert.equal(observe(state, question, 2, NOW + 2000).state.context?.game, focus.game);
  }
  assert.deepEqual(continuationOf('and the odds?', state.context, NOW + 2000), { tool: 'get_odds', arguments: { game: focus.game } });
  assert.equal('score' in state.context!, false);assert.equal('answer' in state.context!, false);
  assert.equal(continuationOf('and then what?', undefined, NOW), null);
  assert.equal(continuationOf('and then what about the Celtics?', state.context, NOW + 2000), null);
});

test('context expires for implicit continuation and cannot renew a source-read timestamp', () => {
  const state = withFocus();
  assert.equal(memoryView(state, NOW + MEMORY_LIMITS.contextMs).context, null);
  assert.equal(continuationOf('and then what?', state.context, NOW + MEMORY_LIMITS.contextMs), null);
  const next = observe(state, 'and then what?', 2, NOW + 5000).state;
  assert.equal(next.context?.readAt, focus.readAt);
  assert.equal(next.context?.expiresAt, state.context?.expiresAt);
  assert.equal(rememberMemory(next, { ...focus, readAt: new Date(NOW + 10_000).toISOString() }, key(2), NOW + 5000).remembered, false);
});

test('a slow earlier answer cannot overwrite a newer question or an explicit clear', () => {
  const first = withFocus();
  const newer = observe(first, 'Leafs score?', 2, NOW + 1000).state;
  assert.equal(newer.context?.game, undefined);assert.equal(newer.context?.team, TOR);
  assert.equal(rememberMemory(newer, focus, key(1), NOW + 2000).remembered, false);
  const current = rememberMemory(newer, { ...focus, game: 'nhl.nhl.2026020533' }, key(2), NOW + 2000).state;
  assert.equal(current.context?.game, 'nhl.nhl.2026020533');
  const cleared = controlMemory(current, { clearContext: true }, NOW + 2500).state;
  assert.equal(rememberMemory(cleared, focus, key(2), NOW + 3000).remembered, false);
});

test('questions retain canonical recent topics before any game is selected, without inventing a source read', () => {
  const state = observe(emptyMemory(), 'NHL injury news?').state;
  assert.equal(state.context?.kind, 'topic');assert.equal(state.context?.league, 'league:nhl.nhl');
  assert.equal(state.context?.topic, 'topic:news');assert.equal(state.context?.game, undefined);
  assert.equal(state.context?.readAt, undefined);assert.equal(JSON.stringify(state).includes('NHL injury news?'), false);
  assert.equal(continuationOf('and then what?', state.context, NOW), null);
  const remembered = rememberMemory(state, { kind: 'source', source: 'nhl-api-web', endpoint: 'news', readAt: new Date(NOW).toISOString() }, key(1), NOW).state;
  assert.equal(remembered.context?.topic, 'topic:news');assert.equal(remembered.context?.source, 'nhl-api-web');
  assert.equal(validFocus({ kind: 'topic', topic: 'raw user question' }), false);
  assert.equal(validFocus({ kind: 'topic' }), false);
});

test('a queued observation cannot restore reset memory or cross a pause and resume barrier', () => {
  for (const control of [{ reset: true }, { enabled: false }]) {
    let state = controlMemory(withFocus(), control, NOW + 1000).state;
    if (control.enabled === false) state = controlMemory(state, { enabled: true }, NOW + 2000).state;
    const late = observe(state, 'Leafs score?', 2, NOW + 500);
    assert.equal(late.changed, false);assert.equal(late.state.activeTurn, null);
    assert.equal(item(late.state, TOR), undefined);
    assert.equal(observe(state, 'Leafs score?', 3, NOW + 3000).state.activeTurn, key(3));
  }
});

test('false and empty controls do not write or create a turn barrier', () => {
  const state = emptyMemory();
  const unchanged = controlMemory(state, { reset: false, clearContext: false, remove: [], suppress: [] }, NOW);
  assert.equal(unchanged.changed, false);assert.deepEqual(unchanged.state, state);
  assert.ok(observe(unchanged.state, 'Bruins score?').changed);
});

test('an older observation can never replace a newer turn or its game context', () => {
  let state = observe(emptyMemory(), 'Leafs score?', 2, NOW + 1000).state;
  state = rememberMemory(state, { ...focus, game: 'nhl.nhl.2026020533' }, key(2), NOW + 1000).state;
  const late = observe(state, 'Bruins score?', 1, NOW).state;
  assert.equal(late.activeTurn, key(2));assert.equal(late.context?.game, 'nhl.nhl.2026020533');
  assert.equal(rememberMemory(late, focus, key(1), NOW + 2000).remembered, false);
  const correction = observe(emptyMemory(), 'I dislike the Bruins', 2, NOW + 1000).state;
  assert.equal(item(observe(correction, 'I love the Bruins', 1, NOW).state, BOS)?.score, -4);
});

test('same-turn replies preserve source-read and sequence order, with newer reads allowed to reset a feed', () => {
  let state = withFocus();
  state = rememberMemory(state, { ...focus, cursor: 'seq:30' }, key(1), NOW).state;
  assert.equal(rememberMemory(state, { ...focus, cursor: 'seq:5', readAt: new Date(NOW - 5000).toISOString() }, key(1), NOW + 1).remembered, false);
  assert.equal(rememberMemory(state, { ...focus, cursor: 'seq:5' }, key(1), NOW + 1).remembered, false);
  assert.equal(rememberMemory(state, { kind: 'game', game: focus.game }, key(1), NOW + 1).remembered, false);
  const reset = rememberMemory(state, { ...focus, cursor: 'seq:5', readAt: new Date(NOW + 1000).toISOString() }, key(1), NOW + 1000);
  assert.equal(reset.remembered, true);assert.equal(reset.state.context?.cursor, 'seq:5');
  assert.equal(rememberMemory(state, { kind: 'odds', game: focus.game, readAt: new Date(NOW - 5000).toISOString() }, key(1), NOW + 1).remembered, true);
});

test('focus refuses unknown fields, prose, facts, arbitrary addresses and invalid cursors', () => {
  assert.equal(validFocus(focus), true);
  for (const value of [{ ...focus, score: 3 }, { ...focus, answer: 'private text' }, { ...focus, last_question: 'raw question' },
    { ...focus, game: 'https://example.invalid' }, { ...focus, cursor: 'seq:-1' }, { ...focus, cursor: 'seq:9007199254740992' },
    { kind: 'source', source: 'https://example.invalid', endpoint: 'read' }]) assert.equal(validFocus(value), false);
  assert.equal(validFocus({ kind: 'slate', league: 'NHL' }), true);
});

test('stored memory cannot smuggle raw input or corrupt paused state into model context', () => {
  const state = withFocus();
  for (const bad of [{ ...state, question: 'raw input' }, { ...state, v: 2 }, { ...state, activeTurn: 'not a hash' },
    { ...state, learning: { ...state.learning, enabled: 'yes' } }, { ...state, context: { ...state.context, answer: 'raw reply' } },
    { ...state, learning: { ...state.learning, interests: [{ ...state.learning.interests[0], score: Infinity }] } }]) assert.equal(parseMemory(bad), null);
  assert.equal(parseMemory('{invalid'), null);
  assert.equal(parseMemory(emptyMemory(false))?.learning.enabled, false);
});

test('observation history is a bounded hash ring, not question text', () => {
  let state = emptyMemory();
  for (let n = 1; n <= 140; n++) state = observe(state, 'Bruins score? private marker must not persist', n, NOW + n).state;
  assert.equal(state.learning.recentTurns.length, MEMORY_LIMITS.recentTurns);
  assert.ok(new TextEncoder().encode(JSON.stringify(state)).byteLength <= MEMORY_LIMITS.bytes);
  assert.equal(JSON.stringify(state).includes('private marker'), false);
  assert.equal(JSON.stringify(state).includes('turn-'), false);
  assert.ok(parseMemory(state));
  assert.equal(memoryView(state, NOW + 200).learning.interests.find(i => i.id === BOS)?.mentions, 140);
});
