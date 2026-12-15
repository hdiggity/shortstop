// Tests for the NHL adapter, against payloads recorded from the feed on 2026-12-15.
//   node --test worker/test/nhl.test.ts
//
// Fixtures (worker/test/fixtures):
//   nhl-pbp-2026020532.json    a finished game that went to a shootout. Whole, as recorded.
//   nhl-pbp-2026020536.json    a game that had not started. Whole, as recorded; it came with
//                              Cache-Control max-age=19 and Age: 11.
//   nhl-pbp-2022030311.json    a playoff game that went to four overtimes (max-age=15, no Age). Cut to the
//                              plays that mark periods, goals, shots on goal and penalties: 150 of 699.
//   nhl-score-2026-12-14.json  a finished slate, without its per-game goals lists (never read, most of the file).
//   nhl-score-2026-12-15.json  a slate of games not yet started. Whole, as recorded (max-age=0, no Age).
//   nhl-score-2026-07-15.json  a summer day with no games. Whole, as recorded (max-age=9, no Age).
//
// No game was live while these were recorded. Where a test needs a game in progress it cuts a recorded
// game off after one play and sets the state the feed shows then; those tests say so.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { nhl } from '../src/adapters/nhl.ts';
import { EVENT_TYPES, NotFound, SourceDown } from '../src/model.ts';
import type { AdapterGame, Fetcher, GameEvent } from '../src/model.ts';

const RECEIVED = '2026-12-15T20:01:51Z';
const load = (name: string): any => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8'));

/** A fetcher that answers every read with one payload and remembers what it was asked. */
function answering(data: unknown, maxAge: number | null = null, age: number | null = null) {
  const urls: string[] = [];
  const fetcher: Fetcher = async (url) => {
    urls.push(url);
    return { data, received: RECEIVED, maxAge, age };
  };
  return { fetcher, urls };
}

const shootoutGame = (): Promise<AdapterGame> => nhl.game('nhl', '2026020532', answering(load('nhl-pbp-2026020532.json'), 19, 11).fetcher);
const playoffGame = (): Promise<AdapterGame> => nhl.game('nhl', '2022030311', answering(load('nhl-pbp-2022030311.json'), 15, null).fetcher);
const byId = (game: AdapterGame, id: string): GameEvent => {
  const event = game.events.find((e) => e.id === id);
  assert.ok(event, `event ${id}`);
  return event;
};
const mean = (values: number[]): number => values.reduce((sum, v) => sum + v, 0) / values.length;

/**
 * A recorded game as a read would have found it just after one play: later plays gone, the state live,
 * the period, clock and score of that moment. `clock` is what the feed's clock block would add.
 */
function cutAfter(raw: any, sortOrder: number, clock: { running: boolean; inIntermission: boolean }): any {
  const plays = raw.plays.filter((p: any) => p.sortOrder <= sortOrder);
  const last = plays.at(-1);
  const goal = plays.findLast((p: any) => p.typeDescKey === 'goal');
  const [minutes, secs] = last.timeRemaining.split(':').map(Number);
  return {
    ...raw,
    gameState: 'LIVE',
    periodDescriptor: last.periodDescriptor,
    clock: { timeRemaining: last.timeRemaining, secondsRemaining: minutes * 60 + secs, ...clock },
    homeTeam: { ...raw.homeTeam, score: goal?.details.homeScore ?? 0 },
    awayTeam: { ...raw.awayTeam, score: goal?.details.awayScore ?? 0 },
    plays,
  };
}

// ---- what the adapter says about itself

test('identity: one host, one league, the registry source', () => {
  assert.equal(nhl.id, 'nhl');
  assert.deepEqual(nhl.hosts, ['api-web.nhle.com']);
  assert.deepEqual(nhl.leagues, { nhl: 'NHL' });
  assert.deepEqual(nhl.source, { id: 'nhl-api-web', name: 'NHL', url: 'https://www.nhl.com/' });
});

test('cadence: 3 s live, 10 s in a break, 30 s before, 300 s otherwise', () => {
  assert.deepEqual(
    (['live', 'break', 'pre', 'final', 'postponed', 'unknown'] as const).map((phase) => nhl.cadence(phase)),
    [3, 10, 30, 300, 300, 300],
  );
});

test('validId: ten digits starting 20, nothing else', () => {
  for (const id of ['2026020532', '2022030311', '2000000000']) assert.equal(nhl.validId(id), true, id);
  // The same ten digits in their full-width forms, which a looser check would take for digits.
  const fullWidth = '2026020532'.replace(/\d/g, (digit) => String.fromCharCode(0xff10 + Number(digit)));
  const bad = [
    '', '202602053', '20260205321', '1926020532', '3026020532', '20260205ab', ' 2026020532', '2026020532 ', '2026020532\n',
    '2026-02-0532', '2026020532/..', '../2026020532', '2026020532?x=1', fullWidth, '0x78C2A5F4',
  ];
  for (const id of bad) assert.equal(nhl.validId(id), false, JSON.stringify(id));
  for (const id of [2026020532, null, undefined, {}, ['2026020532']]) assert.equal(nhl.validId(id as never), false);
});

// ---- one game: the recorded shootout game

test('game: reads the play-by-play of a checked id, from its own host', async () => {
  const { fetcher, urls } = answering(load('nhl-pbp-2026020532.json'));
  await nhl.game('nhl', '2026020532', fetcher);
  assert.deepEqual(urls, ['https://api-web.nhle.com/v1/gamecenter/2026020532/play-by-play']);
});

test('game: a bad id or an unknown league is NotFound before anything is fetched', async () => {
  const { fetcher, urls } = answering(load('nhl-pbp-2026020532.json'));
  for (const id of ['', '12345', '2026020532/../../score/now', '20260205321']) {
    await assert.rejects(nhl.game('nhl', id, fetcher), NotFound, JSON.stringify(id));
  }
  await assert.rejects(nhl.game('ahl', '2026020532', fetcher), NotFound);
  await assert.rejects(nhl.game('constructor', '2026020532', fetcher), NotFound);
  assert.deepEqual(urls, []);
});

test('game: the final score is the feed\'s team totals, 4-3 after a shootout', async () => {
  const raw = load('nhl-pbp-2026020532.json');
  const { ref } = await shootoutGame();
  assert.deepEqual(ref, {
    key: 'nhl.nhl.2026020532',
    sport: 'ice-hockey',
    league: 'NHL',
    start: '2026-12-15T00:00:00Z',
    phase: 'final',
    clock: null, // a shootout is not timed
    clockSeconds: null,
    clockRunning: false,
    period: 'SO',
    home: { id: '4', code: 'PHI', name: 'Philadelphia Flyers', score: 4 },
    away: { id: '13', code: 'FLA', name: 'Florida Panthers', score: 3 },
    source: { id: 'nhl-api-web', name: 'NHL', url: 'https://www.nhl.com/' },
    observed: RECEIVED,
  });
  assert.equal(ref.home.score, raw.homeTeam.score);
  assert.equal(ref.away.score, raw.awayTeam.score);
});

test('game: every goal with its scorer, period, clock, score and spot', async () => {
  const game = await shootoutGame();
  const goals = game.events
    .filter((e) => e.type === 'goal')
    .map((e) => ({ period: e.period, clock: e.clock, team: e.team, player: e.player, score: e.score, at: e.at, scoring: e.scoring }));
  // Spots by hand from the feed's feet. Home defends the right end in the 1st and 3rd and in the shootout,
  // the left end in the 2nd. Michkov's goal is at (-79, 20) with home defending right:
  // x = (100 + 79) / 200 = 0.895, y = (42.5 - 20) / 85 = 0.265.
  assert.deepEqual(goals, [
    { period: '1st', clock: '04:36', team: 'home', player: 'Matvei Michkov', score: { home: 1, away: 0 }, at: { x: 0.895, y: 0.265 }, scoring: true },
    { period: '2nd', clock: '16:41', team: 'home', player: 'Trevor Zegras', score: { home: 2, away: 0 }, at: { x: 0.8, y: 0.347 }, scoring: true },
    { period: '2nd', clock: '10:32', team: 'home', player: 'Owen Tippett', score: { home: 3, away: 0 }, at: { x: 0.84, y: 0.488 }, scoring: true },
    { period: '2nd', clock: '09:39', team: 'away', player: 'Lars Eller', score: { home: 3, away: 1 }, at: { x: 0.235, y: 0.429 }, scoring: true },
    { period: '3rd', clock: '12:09', team: 'away', player: 'Sam Bennett', score: { home: 3, away: 2 }, at: { x: 0.065, y: 0.441 }, scoring: true },
    { period: '3rd', clock: '09:56', team: 'away', player: 'Seth Jones', score: { home: 3, away: 3 }, at: { x: 0.325, y: 0.429 }, scoring: true },
    { period: 'SO', clock: null, team: 'home', player: 'Owen Tippett', score: { home: 3, away: 3 }, at: { x: 0.85, y: 0.524 }, scoring: true },
    { period: 'SO', clock: null, team: 'away', player: 'Brady Tkachuk', score: { home: 3, away: 3 }, at: { x: 0.08, y: 0.547 }, scoring: true },
    { period: 'SO', clock: null, team: 'home', player: 'Sean Couturier', score: { home: 3, away: 3 }, at: { x: 0.85, y: 0.465 }, scoring: true },
  ]);
  assert.equal(game.events.filter((e) => e.scoring).length, 9, 'only goals are scoring plays');
});

test('game: events follow the feed\'s sortOrder, numbered from 1, whatever order they arrive in', async () => {
  const raw = load('nhl-pbp-2026020532.json');
  const game = await shootoutGame();
  assert.equal(game.events.length, 336);
  assert.deepEqual(game.events.map((e) => e.seq), Array.from({ length: 336 }, (_, i) => i + 1));
  const order = [...raw.plays].sort((a: any, b: any) => a.sortOrder - b.sortOrder).map((p: any) => String(p.eventId));
  assert.deepEqual(game.events.map((e) => e.id), order);
  const reversed = await nhl.game('nhl', '2026020532', answering({ ...raw, plays: [...raw.plays].reverse() }, 19, 11).fetcher);
  assert.deepEqual(reversed.events, game.events);
});

test('game: every type is one of the shared hockey types, and no play carries a time of day', async () => {
  const game = await shootoutGame();
  const allowed: readonly string[] = EVENT_TYPES['ice-hockey'];
  const counts: Record<string, number> = {};
  for (const e of game.events) {
    assert.ok(allowed.includes(e.type), e.type);
    assert.equal(e.wall, null);
    counts[e.type] = (counts[e.type] ?? 0) + 1;
  }
  assert.deepEqual(counts, {
    'period-start': 5, faceoff: 53, hit: 57, giveaway: 20, takeaway: 6, shot: 56, block: 27, miss: 33,
    stoppage: 45, other: 7, penalty: 12, goal: 9, 'period-end': 5, 'game-end': 1,
  });
});

test('game: home shots cluster toward x = 1 in every period, away shots toward x = 0', async () => {
  const game = await shootoutGame();
  const spots = game.events.filter((e) => e.at);
  assert.equal(spots.length, 273, 'plays the feed gives coordinates for');
  for (const e of spots) assert.ok(e.at!.x >= 0 && e.at!.x <= 1 && e.at!.y >= 0 && e.at!.y <= 1, `event ${e.id}`);

  const attempts = (side: string, period?: string): number[] =>
    game.events
      .filter((e) => e.team === side && ['goal', 'shot', 'miss'].includes(e.type) && e.at && (!period || e.period === period))
      .map((e) => e.at!.x);
  assert.equal(attempts('home').length, 45);
  assert.equal(attempts('away').length, 53);
  assert.ok(mean(attempts('home')) > 0.75, `home mean x ${mean(attempts('home'))}`);
  assert.ok(mean(attempts('away')) < 0.25, `away mean x ${mean(attempts('away'))}`);
  assert.ok(attempts('home').every((x) => x > 0.5), 'every home attempt is past the centre line');
  // Home defends the right end in the 1st and 3rd and the left end in the 2nd: the frame hides the change.
  for (const period of ['1st', '2nd', '3rd']) {
    assert.ok(mean(attempts('home', period)) > 0.7, `home ${period} ${mean(attempts('home', period))}`);
    assert.ok(mean(attempts('away', period)) < 0.3, `away ${period} ${mean(attempts('away', period))}`);
  }
  // The opening faceoff is at the centre dot.
  assert.deepEqual(byId(game, '53').at, { x: 0.5, y: 0.5 });
});

test('game: shots on goal match the feed\'s own totals, 19 and 32', async () => {
  const raw = load('nhl-pbp-2026020532.json');
  const game = await shootoutGame();
  assert.deepEqual(game.situation, { kind: 'ice-hockey', strength: null, powerPlay: null, shots: { home: 19, away: 32 }, emptyNet: null });
  assert.equal(game.situation?.kind === 'ice-hockey' && game.situation.shots.home, raw.homeTeam.sog);
  assert.equal(game.situation?.kind === 'ice-hockey' && game.situation.shots.away, raw.awayTeam.sog);
});

test('game: the shootout is told apart from the game', async () => {
  const game = await shootoutGame();
  const shootout = game.events.filter((e) => e.period === 'SO');
  assert.equal(shootout.length, 20);
  assert.ok(shootout.every((e) => e.clock === null), 'no clock in a shootout');
  // Fourteen attempts were on goal (three scored): none is in the shots total.
  const onGoal = shootout.filter((e) => e.type === 'shot' || e.type === 'goal');
  assert.equal(onGoal.length, 14);
  assert.equal(game.events.filter((e) => e.period !== 'SO' && (e.type === 'shot' || e.type === 'goal')).length, 19 + 32);
  // The feed's running score does not move on a shootout goal, and its strength is not a strength.
  for (const e of shootout.filter((e) => e.type === 'goal')) {
    assert.deepEqual(e.score, { home: 3, away: 3 });
    assert.equal(e.extra?.strength, undefined);
    assert.ok(e.text.startsWith('Shootout: '), e.text);
  }
  assert.equal(byId(game, '612').text, 'Shootout: Wrist shot by Matvei Michkov, saved by Akira Schmid');
  assert.equal(byId(game, '613').text, 'Shootout: Missed backhand by Aleksander Barkov, wide right');
  assert.equal(byId(game, '622').text, 'Shootout: Owen Tippett scores on a wrist shot');
  assert.deepEqual(byId(game, '628'), { seq: 334, id: '628', type: 'other', text: 'Shootout complete', period: 'SO', clock: null, wall: null, team: null, score: { home: 3, away: 3 } });
  // The game ends on the feed's team totals: the winner's extra goal is on no play.
  assert.deepEqual(game.events.at(-1), { seq: 336, id: '635', type: 'game-end', text: 'End of game', period: 'SO', clock: null, wall: null, team: null, score: { home: 4, away: 3 } });
});

test('game: text is composed from the play', async () => {
  const game = await shootoutGame();
  const text = (id: string): string => byId(game, id).text;
  assert.equal(text('54'), 'Start of the 1st period');
  assert.equal(text('53'), 'Faceoff won by Noel Acciari against Aleksander Barkov');
  assert.equal(text('76'), 'Hit by Gustav Forsling on Rasmus Ristolainen');
  assert.equal(text('73'), 'Giveaway by Simon Benoit');
  assert.equal(text('86'), 'Takeaway by Denver Barkey');
  assert.equal(text('74'), 'Snap shot by Uvis Balinskis, saved by Joseph Woll');
  assert.equal(text('111'), 'Shot by Noel Acciari blocked by Anton Lundell');
  assert.equal(text('124'), 'Missed wrist shot by Simon Benoit, wide left');
  assert.equal(text('6'), 'Stoppage: puck frozen');
  assert.equal(text('35'), 'Delayed penalty, FLA');
  assert.equal(text('172'), 'Penalty on Dmitry Kulikov: slashing, 2 minutes, drawn by Owen Tippett');
  assert.equal(text('1079'), 'Penalty on Brady Tkachuk: embellishment, 2 minutes', 'nobody drew it');
  assert.equal(text('255'), 'Matvei Michkov scores on a wrist shot, assisted by Simon Benoit and Noah Cates');
  assert.equal(text('571'), 'Lars Eller scores on a snap shot, assisted by Uvis Balinskis');
  assert.equal(text('554'), 'Owen Tippett scores on a wrist shot');
  assert.equal(text('377'), 'End of the 1st period');
  assert.equal(text('1057'), 'Start of overtime');
  assert.equal(text('606'), 'End of overtime');
  assert.equal(text('611'), 'Start of the shootout');
  const texts = game.events.map((e) => e.text);
  assert.ok(texts.includes('Stoppage: goalie stopped after shot on goal, video review'));
  assert.ok(texts.includes('Stoppage: TV timeout'), 'a reason given twice is said once');
  assert.equal(texts.filter((t) => t.endsWith('(teammate)')).length, 2);
  assert.equal(Math.max(...texts.map((t) => t.length)), 84);
});

test('game: a penalty with no player named is on the team', async () => {
  // The same slashing penalty with its player taken out, as the feed sends a bench penalty.
  const raw = load('nhl-pbp-2026020532.json');
  const plays = raw.plays.map((p: any) => {
    if (p.eventId !== 172) return p;
    const { committedByPlayerId, ...details } = p.details;
    return { ...p, details };
  });
  const game = await nhl.game('nhl', '2026020532', answering({ ...raw, plays }).fetcher);
  assert.equal(byId(game, '172').text, 'Penalty on FLA: slashing, 2 minutes, drawn by Owen Tippett');
  assert.equal(byId(game, '172').player, undefined);
  assert.equal(byId(game, '172').team, 'away');
});

test('game: one whole event, and the small extras', async () => {
  const game = await shootoutGame();
  // A power-play goal: four away skaters on the ice against five.
  assert.deepEqual(byId(game, '422'), {
    seq: 107,
    id: '422',
    type: 'goal',
    text: 'Trevor Zegras scores on a wrist shot, assisted by Matvei Michkov and Jamie Drysdale',
    period: '2nd',
    clock: '16:41',
    wall: null,
    team: 'home',
    score: { home: 2, away: 0 },
    player: 'Trevor Zegras',
    at: { x: 0.8, y: 0.347 },
    scoring: true,
    extra: { shotType: 'wrist', strength: '5v4' },
  });
  assert.deepEqual(byId(game, '304').extra, { shotType: 'slap', strength: '4v5' }, 'an away power-play goal');
  assert.deepEqual(byId(game, '74').extra, { shotType: 'snap' });
  assert.deepEqual(byId(game, '172').extra, { minutes: 2 });
  assert.equal(byId(game, '53').extra, undefined);
  // A blocked shot belongs to the shooting team, as in the feed.
  assert.equal(byId(game, '111').team, 'home');
  assert.equal(byId(game, '111').player, 'Noel Acciari');
});

test('game: nothing of the feed\'s links, images or colours is passed on', async () => {
  const game = await shootoutGame();
  const out = JSON.stringify(game);
  assert.equal(out.split('http').length - 1, 1, 'the only link is the source\'s own page');
  assert.ok(!out.includes('nhle.com'));
  assert.equal('color' in game.ref.home, false);
  assert.equal('color' in game.ref.away, false);
});

test('game: lag is the feed\'s cache Age when it sends one, and pace its max-age', async () => {
  const raw = load('nhl-pbp-2026020532.json');
  const aged = await nhl.game('nhl', '2026020532', answering(raw, 19, 11).fetcher);
  assert.deepEqual(aged.lag, { basis: 'source-stamp', seconds: 11 });
  assert.equal(aged.pace, 19);
  const fresh = await nhl.game('nhl', '2026020532', answering(raw, 19, 0).fetcher);
  assert.deepEqual(fresh.lag, { basis: 'source-stamp', seconds: 0 });
  const bare = await nhl.game('nhl', '2026020532', answering(raw, null, null).fetcher);
  assert.deepEqual(bare.lag, { basis: 'none', seconds: null });
  assert.equal(bare.pace, null);
});

// ---- a game that has not started

test('game: a game that has not started is pre, with no score, clock, period, situation or events', async () => {
  const raw = load('nhl-pbp-2026020536.json');
  assert.equal(raw.gameState, 'FUT');
  // The feed already shows 0-0 and a full first-period clock; neither is a fact about a game yet.
  assert.deepEqual([raw.homeTeam.score, raw.awayTeam.score, raw.clock.timeRemaining], [0, 0, '20:00']);
  const game = await nhl.game('nhl', '2026020536', answering(raw, 19, 11).fetcher);
  assert.deepEqual(game, {
    ref: {
      key: 'nhl.nhl.2026020536',
      sport: 'ice-hockey',
      league: 'NHL',
      start: '2026-12-16T00:00:00Z',
      phase: 'pre',
      clock: null,
      clockSeconds: null,
      clockRunning: false,
      period: null,
      home: { id: '6', code: 'BOS', name: 'Boston Bruins', score: null },
      away: { id: '13', code: 'FLA', name: 'Florida Panthers', score: null },
      source: { id: 'nhl-api-web', name: 'NHL', url: 'https://www.nhl.com/' },
      observed: RECEIVED,
    },
    situation: null,
    events: [],
    lag: { basis: 'source-stamp', seconds: 11 },
    pace: 19,
  });
  // The same holds if the feed names a first period before the start. Written in by hand: the
  // recording has no period, and no game was recorded in its pre-game state.
  const early = { ...raw, gameState: 'PRE', periodDescriptor: { number: 1, periodType: 'REG', maxRegulationPeriods: 3 } };
  const { ref } = await nhl.game('nhl', '2026020536', answering(early).fetcher);
  assert.deepEqual([ref.phase, ref.period, ref.clock, ref.clockSeconds, ref.clockRunning, ref.home.score], ['pre', null, null, null, false, null]);
});

test('game: phase follows the game state, then the schedule state', async () => {
  // The recorded states are FUT and OFF. The others are set on the not-started payload.
  const raw = load('nhl-pbp-2026020536.json');
  const phase = async (change: object): Promise<string> =>
    (await nhl.game('nhl', '2026020536', answering({ ...raw, ...change }).fetcher)).ref.phase;
  assert.equal(await phase({}), 'pre');
  assert.equal(await phase({ gameState: 'PRE' }), 'pre');
  assert.equal(await phase({ gameState: 'LIVE' }), 'live');
  assert.equal(await phase({ gameState: 'CRIT' }), 'live');
  assert.equal(await phase({ gameState: 'LIVE', clock: { ...raw.clock, inIntermission: true } }), 'break');
  assert.equal(await phase({ gameState: 'CRIT', clock: { ...raw.clock, inIntermission: true } }), 'break');
  assert.equal(await phase({ gameState: 'OVER' }), 'final');
  assert.equal(await phase({ gameState: 'FINAL' }), 'final');
  assert.equal(await phase({ gameState: 'OFF' }), 'final');
  assert.equal(await phase({ gameScheduleState: 'PPD' }), 'postponed');
  assert.equal(await phase({ gameScheduleState: 'CNCL' }), 'postponed');
  assert.equal(await phase({ gameScheduleState: 'SUSP' }), 'postponed');
  assert.equal(await phase({ gameState: 'OFF', gameScheduleState: 'PPD' }), 'final', 'a finished game is final');
  assert.equal(await phase({ gameState: 'LIVE', gameScheduleState: 'PPD' }), 'live', 'a game being played is live');
  assert.equal(await phase({ gameState: 'SOMETHING' }), 'unknown');
  assert.equal(await phase({ gameState: 'constructor' }), 'unknown');
  assert.equal(await phase({ gameState: 7 }), 'unknown');
  // A game called off before it began, or in a state not known here, has no score either, though the feed shows 0-0.
  for (const change of [{ gameScheduleState: 'PPD' }, { gameState: 'SOMETHING' }]) {
    const { ref, situation } = await nhl.game('nhl', '2026020536', answering({ ...raw, ...change }).fetcher);
    assert.deepEqual([ref.home.score, ref.away.score, ref.clock, ref.period, situation], [null, null, null, null, null], ref.phase);
  }
});

// ---- a game in progress, stood in for by a cut of the recorded game

test('live: a home power play, from the newest situation code', async () => {
  // Cut after the Zegras goal: 16:41 left in the 2nd, situation code 1451.
  const raw = cutAfter(load('nhl-pbp-2026020532.json'), 321, { running: true, inIntermission: false });
  const game = await nhl.game('nhl', '2026020532', answering(raw).fetcher);
  assert.equal(game.ref.phase, 'live');
  assert.equal(game.ref.period, '2nd');
  assert.equal(game.ref.clock, '16:41');
  assert.equal(game.ref.clockSeconds, 1001);
  assert.equal(game.ref.clockRunning, true);
  assert.equal('breakSeconds' in game.ref, false, 'only a break has a break time');
  assert.deepEqual([game.ref.home.score, game.ref.away.score], [2, 0]);
  assert.deepEqual(game.situation, { kind: 'ice-hockey', strength: '5v4', powerPlay: 'home', shots: { home: 12, away: 8 }, emptyNet: null });
  assert.equal(game.events.length, 107);
  assert.deepEqual(game.events.at(-1)?.score, { home: 2, away: 0 });
});

test('live: an away power play, and a stopped clock', async () => {
  // Cut after the Jones goal: 09:56 left in the 3rd, situation code 1541.
  const raw = cutAfter(load('nhl-pbp-2026020532.json'), 674, { running: false, inIntermission: false });
  const game = await nhl.game('nhl', '2026020532', answering(raw).fetcher);
  assert.equal(game.ref.phase, 'live');
  assert.equal(game.ref.period, '3rd');
  assert.equal(game.ref.clockRunning, false);
  assert.deepEqual(game.situation, { kind: 'ice-hockey', strength: '4v5', powerPlay: 'away', shots: { home: 17, away: 23 }, emptyNet: null });
});

test('live: an intermission is a break, with no clock', async () => {
  // Cut after the end of the 1st, both teams a skater short (1441). No intermission was recorded, so
  // the clock block here is written by hand: one that counts the break down, as a running clock.
  const cut = cutAfter(load('nhl-pbp-2026020532.json'), 279, { running: true, inIntermission: true });
  const raw = { ...cut, clock: { ...cut.clock, timeRemaining: '15:41', secondsRemaining: 941 } };
  const game = await nhl.game('nhl', '2026020532', answering(raw).fetcher);
  assert.equal(game.ref.phase, 'break');
  assert.equal(game.ref.period, '1st', 'the period that just ended');
  // Whatever the block counts in a break, it is not time left in a period, and the game clock is not running.
  assert.deepEqual([game.ref.clock, game.ref.clockSeconds, game.ref.clockRunning], [null, null, false]);
  // What it counts is the break's own time, passed on as that.
  assert.equal(game.ref.breakSeconds, 941);
  assert.deepEqual(game.situation, { kind: 'ice-hockey', strength: '4v4', powerPlay: null, shots: { home: 11, away: 8 }, emptyNet: null });
  assert.equal(game.events.at(-1)?.text, 'End of the 1st period');
});

test('live: a shootout in progress has no clock and no strength', async () => {
  const raw = cutAfter(load('nhl-pbp-2026020532.json'), 894, { running: false, inIntermission: false });
  const game = await nhl.game('nhl', '2026020532', answering(raw).fetcher);
  assert.equal(game.ref.phase, 'live');
  assert.equal(game.ref.period, 'SO');
  assert.equal(game.ref.clock, null);
  assert.equal(game.ref.clockSeconds, null);
  assert.deepEqual([game.ref.home.score, game.ref.away.score], [3, 3]);
  assert.deepEqual(game.situation, { kind: 'ice-hockey', strength: null, powerPlay: null, shots: { home: 19, away: 32 }, emptyNet: null });
});

test('live: a pulled goalie is an empty net, and its extra skater is not the power play', async () => {
  // The playoff game, cut at a penalty called with the home goalie already off for a sixth skater
  // during a home power play: situation code 1460.
  const raw = cutAfter(load('nhl-pbp-2022030311.json'), 299, { running: false, inIntermission: false });
  const game = await nhl.game('nhl', '2022030311', answering(raw).fetcher);
  assert.equal(game.events.at(-1)?.text, 'Penalty on Aaron Ekblad: cross checking, 2 minutes, drawn by Stefan Noesen');
  assert.deepEqual(game.situation, { kind: 'ice-hockey', strength: '6v4', powerPlay: 'home', shots: { home: 8, away: 10 }, emptyNet: 'home' });
  // Six against five with a goalie pulled is even strength, whichever side pulled it. These two codes
  // are written into the same play: the recordings have no late-game empty net.
  const withCode = async (situationCode: string) => {
    const plays = raw.plays.map((p: any) => (p.sortOrder === 299 ? { ...p, situationCode } : p));
    return (await nhl.game('nhl', '2022030311', answering({ ...raw, plays }).fetcher)).situation;
  };
  assert.deepEqual(await withCode('0651'), { kind: 'ice-hockey', strength: '5v6', powerPlay: null, shots: { home: 8, away: 10 }, emptyNet: 'away' });
  assert.deepEqual(await withCode('1560'), { kind: 'ice-hockey', strength: '6v5', powerPlay: null, shots: { home: 8, away: 10 }, emptyNet: 'home' });
  assert.deepEqual(await withCode('0660'), { kind: 'ice-hockey', strength: '6v6', powerPlay: null, shots: { home: 8, away: 10 }, emptyNet: null });
});

// ---- the playoff game: overtime after overtime

test('playoff: overtime periods are OT, 2OT, 3OT, 4OT, and the game ends 3-2 in the fourth', async () => {
  const raw = load('nhl-pbp-2022030311.json');
  const game = await playoffGame();
  assert.equal(game.ref.phase, 'final');
  assert.equal(game.ref.period, '4OT');
  assert.equal(game.ref.clock, '00:13');
  assert.equal(game.ref.clockSeconds, 13);
  assert.equal(game.ref.clockRunning, false);
  assert.deepEqual(game.ref.home, { id: '12', code: 'CAR', name: 'Carolina Hurricanes', score: 2 });
  assert.deepEqual(game.ref.away, { id: '13', code: 'FLA', name: 'Florida Panthers', score: 3 });
  assert.deepEqual([...new Set(game.events.map((e) => e.period))], ['1st', '2nd', '3rd', 'OT', '2OT', '3OT', '4OT']);
  assert.deepEqual(
    game.events.filter((e) => e.type === 'period-start').map((e) => e.text).slice(3),
    ['Start of overtime', 'Start of the 2nd overtime', 'Start of the 3rd overtime', 'Start of the 4th overtime'],
  );
  // The winner, at (70, -11) with home defending the right end: x = (100 - 70) / 200, y = (42.5 + 11) / 85.
  const winner = game.events.filter((e) => e.type === 'goal').at(-1);
  assert.deepEqual(winner, {
    seq: 148,
    id: '1380',
    type: 'goal',
    text: 'Matthew Tkachuk scores on a wrist shot, assisted by Sam Bennett',
    period: '4OT',
    clock: '00:13',
    wall: null,
    team: 'away',
    score: { home: 2, away: 3 },
    player: 'Matthew Tkachuk',
    at: { x: 0.15, y: 0.629 },
    scoring: true,
    extra: { shotType: 'wrist', strength: '5v5' },
  });
  // The last play has no situation code in the feed.
  assert.equal(raw.plays.at(-1).situationCode, undefined);
  assert.deepEqual(game.events.at(-1)?.score, { home: 2, away: 3 });
  assert.equal(game.events.at(-1)?.type, 'game-end');
  // A finished game's clock is never running, whatever its clock block says.
  const running = await nhl.game('nhl', '2022030311', answering({ ...raw, clock: { ...raw.clock, running: true } }).fetcher);
  assert.equal(running.ref.clockRunning, false);
});

test('playoff: shots on goal match the feed\'s totals, 65 and 60, and a response with no Age has no lag', async () => {
  const raw = load('nhl-pbp-2022030311.json');
  const game = await playoffGame();
  assert.deepEqual(game.situation, { kind: 'ice-hockey', strength: null, powerPlay: null, shots: { home: 65, away: 60 }, emptyNet: null });
  assert.deepEqual([raw.homeTeam.sog, raw.awayTeam.sog], [65, 60]);
  assert.deepEqual(game.lag, { basis: 'none', seconds: null });
  assert.equal(game.pace, 15);
});

// ---- the board

test('board: a finished slate', async () => {
  const { fetcher, urls } = answering(load('nhl-score-2026-12-14.json'), 0, null);
  const refs = await nhl.board('2026-12-14', fetcher);
  assert.deepEqual(urls, ['https://api-web.nhle.com/v1/score/2026-12-14']);
  assert.deepEqual(
    refs.map((r) => [r.key, r.start, r.phase, r.period, r.clock, r.clockSeconds, r.away.code, r.away.score, r.home.code, r.home.score]),
    [
      ['nhl.nhl.2026020531', '2026-12-14T19:00:00Z', 'final', 'OT', '02:58', 178, 'BUF', 4, 'OTT', 3],
      ['nhl.nhl.2026020532', '2026-12-15T00:00:00Z', 'final', 'SO', null, null, 'FLA', 3, 'PHI', 4],
      ['nhl.nhl.2026020533', '2026-12-15T00:30:00Z', 'final', '3rd', '00:00', 0, 'EDM', 1, 'MTL', 4],
      ['nhl.nhl.2026020534', '2026-12-15T02:00:00Z', 'final', 'OT', '03:21', 201, 'UTA', 3, 'COL', 2],
      ['nhl.nhl.2026020535', '2026-12-15T03:00:00Z', 'final', '3rd', '00:00', 0, 'VAN', 2, 'SJS', 5],
    ],
  );
  // The slate names a team by its short name only, and the same game agrees with its play-by-play.
  assert.deepEqual(refs[1], {
    key: 'nhl.nhl.2026020532',
    sport: 'ice-hockey',
    league: 'NHL',
    start: '2026-12-15T00:00:00Z',
    phase: 'final',
    clock: null,
    clockSeconds: null,
    clockRunning: false,
    period: 'SO',
    home: { id: '4', code: 'PHI', name: 'Flyers', score: 4 },
    away: { id: '13', code: 'FLA', name: 'Panthers', score: 3 },
    source: { id: 'nhl-api-web', name: 'NHL', url: 'https://www.nhl.com/' },
    observed: RECEIVED,
  });
  assert.ok(refs.every((r) => r.clockRunning === false));
  assert.ok(!JSON.stringify(refs).includes('nhle.com'), 'no logo or clip link is passed on');
});

test('board: a slate that has not started', async () => {
  const refs = await nhl.board('2026-12-15', answering(load('nhl-score-2026-12-15.json'), 0, null).fetcher);
  assert.equal(refs.length, 11);
  for (const r of refs) {
    assert.deepEqual([r.phase, r.clock, r.clockSeconds, r.clockRunning, r.period, r.home.score, r.away.score], ['pre', null, null, false, null, null, null], r.key);
    assert.ok(nhl.validId(r.key.slice('nhl.nhl.'.length)), r.key);
  }
  assert.deepEqual(refs[0]?.home, { id: '6', code: 'BOS', name: 'Bruins', score: null });
  assert.deepEqual(refs[0]?.away, { id: '13', code: 'FLA', name: 'Panthers', score: null });
  assert.equal(refs[0]?.start, '2026-12-16T00:00:00Z');
  assert.deepEqual(refs.map((r) => `${r.away.code}@${r.home.code}`), [
    'FLA@BOS', 'CGY@BUF', 'NYR@NJD', 'TBL@PIT', 'CAR@CBJ', 'LAK@DET', 'WPG@STL', 'SEA@NSH', 'TOR@MIN', 'NYI@UTA', 'WSH@DAL',
  ]);
  // This payload carries ticket links, odds and logos. The only link in each row is the source's own page.
  assert.equal(JSON.stringify(refs).split('http').length - 1, 11);
});

test('board: a date that is not a date is NotFound before anything is fetched', async () => {
  const { fetcher, urls } = answering(load('nhl-score-2026-12-14.json'));
  const bad = [
    '', 'now', '2026', '2026-12', '2026-12-1', '2026/12/14', '2026-12-14/../../gamecenter', '2026-12-14?x=1', ' 2026-12-14',
    '2026-13-01', '2026-00-10', '2026-12-32', '2026-02-30', '2026-04-31', '2027-02-29', // no such day
  ];
  for (const date of bad) await assert.rejects(nhl.board(date, fetcher), NotFound, JSON.stringify(date));
  await assert.rejects(nhl.board(undefined as never, fetcher), NotFound);
  assert.deepEqual(urls, []);
  // A leap day is a day.
  await nhl.board('2028-02-29', fetcher);
  assert.deepEqual(urls, ['https://api-web.nhle.com/v1/score/2028-02-29']);
});

test('board: rows that are not games are left out, and an answer with no slate is a failed read', async () => {
  const slate = load('nhl-score-2026-12-14.json');
  const good = slate.games[0];
  const games = [null, 7, 'game', [], {}, { id: 12 }, { ...good, id: '2026020531' }, { ...good, homeTeam: null }, { ...good, startTimeUTC: 'tonight' }, good];
  const refs = await nhl.board('2026-12-14', answering({ games }).fetcher);
  assert.deepEqual(refs.map((r) => r.key), ['nhl.nhl.2026020531']);
  // A team the feed gives no name or score for is known by its code.
  const [bare] = await nhl.board('2026-12-14', answering({ games: [{ ...good, homeTeam: { id: 9, abbrev: 'OTT', score: '3' } }] }).fetcher);
  assert.deepEqual(bare?.home, { id: '9', code: 'OTT', name: 'OTT', score: null });
  for (const data of [null, undefined, 3, 'slate', [], {}, { games: 'none' }, { games: { 0: good } }]) {
    await assert.rejects(nhl.board('2026-12-14', answering(data).fetcher), SourceDown, JSON.stringify(data));
  }
  // A day with no games is an empty slate, not a failed read: the feed still answers, with no rows.
  const summer = load('nhl-score-2026-07-15.json');
  assert.deepEqual(summer.games, []);
  assert.deepEqual(await nhl.board('2026-07-15', answering(summer, 9, null).fetcher), []);
});

// ---- failures and bad input

test('errors: a failed read is SourceDown, and says nothing about the request', async () => {
  const failing: Fetcher = async (url) => {
    throw new Error(`fetch failed for ${url}: upstream said <html>503</html>`);
  };
  for (const run of [() => nhl.game('nhl', '2026020532', failing), () => nhl.board('2026-12-14', failing)]) {
    await assert.rejects(run(), (err: unknown) => {
      assert.ok(err instanceof SourceDown);
      assert.ok(!/http|nhle|html|503|fetch failed/.test(err.message), err.message);
      assert.equal(err.cause, undefined);
      return true;
    });
  }
});

test('errors: the fetcher\'s own NotFound and SourceDown pass through', async () => {
  const missing: Fetcher = async () => {
    throw new NotFound('no such page');
  };
  const down: Fetcher = async () => {
    throw new SourceDown('timed out');
  };
  await assert.rejects(nhl.game('nhl', '2026029999', missing), NotFound);
  await assert.rejects(nhl.game('nhl', '2026020532', down), SourceDown);
  await assert.rejects(nhl.board('2026-12-14', missing), NotFound);
});

test('garbage: an answer that is not the game asked for is a failed read, never a crash', async () => {
  const raw = load('nhl-pbp-2026020532.json');
  const answers = [
    null, undefined, 0, 42, 'text', true, [], [raw], {}, { id: '2026020532' }, { plays: 'x' },
    load('nhl-pbp-2026020536.json'), // another game
    { ...raw, id: 2026020532.5 },
    { ...raw, homeTeam: undefined },
    { ...raw, awayTeam: 'Panthers' },
    { ...raw, homeTeam: { ...raw.homeTeam, id: 'four' } },
    { ...raw, homeTeam: { ...raw.homeTeam, abbrev: '\u0000\u202E' } },
    { ...raw, startTimeUTC: 'soon' },
    { ...raw, startTimeUTC: '2026-13-45T00:00:00Z' },
  ];
  for (const data of answers) {
    await assert.rejects(nhl.game('nhl', '2026020532', answering(data).fetcher), SourceDown, JSON.stringify(data)?.slice(0, 60));
  }
});

test('garbage: wrong types inside a game are ignored, never thrown on', async () => {
  const raw = load('nhl-pbp-2026020532.json');
  const junk = [null, 7, 'play', [], {}, true];
  const data = {
    ...raw,
    clock: 'soon',
    periodDescriptor: [],
    rosterSpots: [
      ...junk,
      { playerId: 'x', firstName: { default: 'Nobody' } },
      { playerId: 8484387, firstName: 5, lastName: null },
      { playerId: 8480015, firstName: { default: '\u001b[1mOw\u0007en\u202E\u200B\u001b]8;;https://x.test\u0007' }, lastName: { default: `<b>Tip\npett</b>${'t'.repeat(500)}` } },
    ],
    plays: [
      ...junk,
      { sortOrder: 1 },
      { sortOrder: '2', eventId: 2, typeDescKey: 'goal' },
      { sortOrder: 3, eventId: 3, typeDescKey: '<script>alert(1)</script>' },
      { sortOrder: 4, eventId: 4, typeDescKey: 'goal' },
      { sortOrder: 5, eventId: 5, typeDescKey: 'goal', details: 'x', periodDescriptor: 5, timeRemaining: {}, situationCode: 1551, homeTeamDefendingSide: 'up' },
      {
        sortOrder: 6, eventId: 6, typeDescKey: 'penalty', periodDescriptor: { number: 1, periodType: 'REG' }, timeRemaining: '1:2:3',
        details: { eventOwnerTeamId: '4', duration: 'two', descKey: 'Not A Key', committedByPlayerId: {}, xCoord: '10', yCoord: null },
      },
      {
        sortOrder: 7, eventId: 7, typeDescKey: 'shot-on-goal', periodDescriptor: { number: 0, periodType: 'REG' }, homeTeamDefendingSide: 'left',
        details: { eventOwnerTeamId: 4, shootingPlayerId: 8480015, shotType: 'x'.repeat(100), xCoord: 1e9, yCoord: -1e9 },
      },
      { sortOrder: 8, eventId: 8, typeDescKey: 'constructor', details: { eventOwnerTeamId: 13, xCoord: 0 } },
      {
        sortOrder: 9, eventId: 9, typeDescKey: 'goal', periodDescriptor: { number: 2, periodType: 'REG' }, timeRemaining: '10:00', homeTeamDefendingSide: 'left',
        details: { eventOwnerTeamId: 4, scoringPlayerId: 8480015, assist1PlayerId: 8484387, homeScore: -1, awayScore: 2.5, xCoord: NaN, yCoord: Infinity },
      },
      { sortOrder: 10, eventId: 10, typeDescKey: 'hit', homeTeamDefendingSide: 'up', details: { xCoord: 10, yCoord: 5 } },
    ],
  };
  const game = await nhl.game('nhl', '2026020532', answering(data, NaN, -5).fetcher);

  // The game itself still reads: a final with no readable clock or period.
  assert.deepEqual([game.ref.phase, game.ref.clock, game.ref.clockSeconds, game.ref.clockRunning, game.ref.period], ['final', null, null, false, null]);
  assert.deepEqual(game.lag, { basis: 'none', seconds: null });
  assert.equal(game.pace, null);

  // Seven plays could be ordered and named; the rest are left out.
  assert.deepEqual(
    game.events.map((e) => [e.seq, e.id, e.type]),
    [[1, '4', 'goal'], [2, '5', 'goal'], [3, '6', 'penalty'], [4, '7', 'shot'], [5, '8', 'other'], [6, '9', 'goal'], [7, '10', 'hit']],
  );
  assert.deepEqual(game.events[0], { seq: 1, id: '4', type: 'goal', text: 'Goal', period: null, clock: null, wall: null, team: null, score: { home: 0, away: 0 }, scoring: true });
  assert.deepEqual(game.events[2], { seq: 3, id: '6', type: 'penalty', text: 'Penalty', period: '1st', clock: null, wall: null, team: null, score: { home: 0, away: 0 } });
  // Coordinates far off the rink are held to its edge; a name is cleaned and capped, not escaped.
  const name = `Ow en <b>Tip pett</b>${'t'.repeat(15)}`;
  assert.deepEqual(game.events[3], { seq: 4, id: '7', type: 'shot', text: `Shot by ${name} on goal`, period: null, clock: null, wall: null, team: 'home', score: { home: 0, away: 0 }, player: name, at: { x: 1, y: 0 } });
  assert.deepEqual(game.events[4], { seq: 5, id: '8', type: 'other', text: 'Constructor, FLA', period: null, clock: null, wall: null, team: 'away', score: { home: 0, away: 0 } });
  // A goal whose score is not a score leaves the running score alone; an unnamed assist is not named.
  assert.deepEqual(game.events[5], { seq: 6, id: '9', type: 'goal', text: `${name} scores`, period: '2nd', clock: '10:00', wall: null, team: 'home', score: { home: 0, away: 0 }, player: name, scoring: true });
  // Without the end home defends, a spot cannot be placed in the frame, so there is none.
  assert.deepEqual(game.events[6], { seq: 7, id: '10', type: 'hit', text: 'Hit', period: null, clock: null, wall: null, team: null, score: { home: 0, away: 0 } });
  assert.deepEqual(game.situation, { kind: 'ice-hockey', strength: null, powerPlay: null, shots: { home: 2, away: 0 }, emptyNet: null });

  for (const e of game.events) {
    assert.ok(!/[\p{Cc}\p{Cf}]/u.test(e.text + (e.player ?? '')), `event ${e.id} carries a control character`);
    assert.ok(e.text.length <= 300 && (e.player ?? '').length <= 61, `event ${e.id} is too long`);
  }
});
