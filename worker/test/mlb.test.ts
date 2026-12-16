// Tests for the baseball adapter, against answers recorded from the MLB Stats API on 2026-12-15. Each was
// recorded with the request the adapter itself makes, so a fixture is exactly what the adapter is sent.
//   node --test worker/test/mlb.test.ts
//
// Fixtures (worker/test/fixtures):
//   mlb-feed-869914-final.json         a finished Venezuelan league game, 6-7, scored by hand (no pitch tracking).
//                                      Whole, as recorded; it came with Cache-Control max-age=10.
//   mlb-feed-869914-live.json          the same game as the feed stood at 00:07:50 UTC, a plate appearance open in
//                                      the top of the 3rd (the feed's timecode= returns a stored moment). Whole.
//   mlb-feed-869914-warmup.json        the same game at 23:00:00 UTC, in warmup. Whole.
//   mlb-feed-869914-third-strike.json  the same game at 00:49:30 UTC, 57 seconds after strike three with two out
//                                      ended the top of the 4th. Whole. The feed had not closed the plate
//                                      appearance, and a second recording at 00:50:55 was the same byte for byte.
//   mlb-feed-823927-first-inning.json  an MLB game with pitch tracking (2026-07-10). Cut to the first inning's 12
//                                      plate appearances; the game data and line score are the finished game's.
//   mlb-feed-849167-first-inning.json  a Dominican Summer League game (2026-07-10) whose pitches carry no time.
//                                      Cut to the first inning's 6 plate appearances, the same way.
//   mlb-schedule-2026-07-10.json       one slate request for every level: 117 games. Whole (max-age=20).
//   mlb-schedule-2026-12-14.json       the same request for a December day: only the winter leagues play, two
//                                      games. Recorded 2026-12-15 through the engine's own fetcher (max-age=20,
//                                      Age 0) and saved as the parsed answer written back out.
//
// No recording caught the gap between half-innings as the feed names it, a delay, or a slate with a game
// in progress. Tests of those set the state on a recorded answer, and say so.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { mlb } from '../src/adapters/mlb.ts';
import { EVENT_TYPES, NotFound, SourceDown } from '../src/model.ts';
import type { AdapterGame, Fetcher, GameEvent } from '../src/model.ts';

const RECEIVED = '2026-12-15T20:20:13Z';
const load = (name: string): any => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

// The two requests that recorded the fixtures, as they were sent.
const FEED_FIELDS =
  'gamePk,metaData,wait,timeStamp,gameData,datetime,dateTime,status,abstractGameState,detailedState,reason,teams,home,away,id,name,abbreviation,' +
  'sport,league,liveData,linescore,currentInning,inningState,isTopInning,innings,runs,balls,strikes,outs,offense,defense,batter,pitcher,' +
  'fullName,first,second,third,plays,allPlays,about,inning,startTime,isComplete,playEndTime,result,eventType,description,awayScore,' +
  'homeScore,matchup,count,playEvents,type,details,code,isInPlay,pitchData,startSpeed,strikeZoneTop,strikeZoneBottom,coordinates,' +
  'hitData,trajectory,hardness,launchSpeed,launchAngle,totalDistance';
const FEED_URL = `https://statsapi.mlb.com/api/v1.1/game/869914/feed/live?fields=${FEED_FIELDS}`;
const SLATE_URL =
  'https://statsapi.mlb.com/api/v1/schedule?sportId=1,11,12,13,14,16,17&date=2026-07-10&hydrate=team,linescore&fields=' +
  'dates,games,gamePk,gameDate,status,abstractGameState,detailedState,reason,teams,home,away,score,team,id,name,abbreviation,' +
  'sport,league,linescore,currentInning,inningState,isTopInning';

/** A fetcher that answers every read with one payload and remembers what it was asked. */
function answering(data: unknown, maxAge: number | null = 10, age: number | null = 0) {
  const urls: string[] = [];
  const fetcher: Fetcher = async (url) => {
    urls.push(url);
    return { data, received: RECEIVED, maxAge, age };
  };
  return { fetcher, urls };
}

/** The Venezuelan league game from one of its four recordings, or from an answer made out of one. */
const winter = (data: unknown): Promise<AdapterGame> => mlb.game('17', '869914', answering(data).fetcher);
const finalGame = (): Promise<AdapterGame> => winter(load('mlb-feed-869914-final.json'));
const majors = (data: unknown): Promise<AdapterGame> => mlb.game('1', '823927', answering(data).fetcher);

const byId = (game: AdapterGame, id: string): GameEvent => {
  const event = game.events.find((e) => e.id === id);
  assert.ok(event, `event ${id}`);
  return event;
};
const isPitch = (event: GameEvent): boolean => event.type === 'pitch' || event.type === 'in-play';
const extra = (event: GameEvent) => event.extra ?? {};
const brief = (event: GameEvent) => [event.id, event.type, event.text, event.period, event.wall];

/** A recorded answer in a state no recording caught: its status or its line score replaced. */
const withStatus = (raw: any, status: object): any => ({ ...raw, gameData: { ...raw.gameData, status } });
const withLine = (raw: any, line: object): any => ({ ...raw, liveData: { ...raw.liveData, linescore: { ...raw.liveData.linescore, ...line } } });

// ---- what the adapter says about itself

test('identity: one host, the levels served, the registry source', () => {
  assert.equal(mlb.id, 'mlb');
  assert.deepEqual(mlb.hosts, ['statsapi.mlb.com']);
  assert.deepEqual(mlb.source, { id: 'mlb-stats-api', name: 'MLB Stats API', url: 'https://www.mlb.com/' });
  assert.deepEqual(mlb.leagues, {
    '1': 'MLB', '11': 'Triple-A', '12': 'Double-A', '13': 'High-A', '14': 'Single-A', '16': 'Rookie', '17': 'Winter Leagues',
  });
});

test('validId: five to seven digits, written as a number is', () => {
  for (const id of ['869914', '12345', '1234567']) assert.equal(mlb.validId(id), true, id);
  for (const id of ['', '1234', '12345678', '0869914', '86991a', ' 869914', '869914 ', '869914\n', '869914/../1', '869914?x=1', '8699.14', '-86991', '８６９９１４']) {
    assert.equal(mlb.validId(id), false, JSON.stringify(id));
  }
  for (const id of [869914, null, undefined, {}, ['869914']]) assert.equal(mlb.validId(id as unknown as string), false);
});

test('cadence: every 3 s in play, 10 between halves, 30 before, 300 otherwise', () => {
  assert.equal(mlb.cadence('live'), 3);
  assert.equal(mlb.cadence('break'), 10);
  assert.equal(mlb.cadence('pre'), 30);
  assert.equal(mlb.cadence('final'), 300);
  assert.equal(mlb.cadence('postponed'), 300);
  assert.equal(mlb.cadence('unknown'), 300);
});

// ---- one game, finished

test('a game is one request, for the fields that recorded the fixtures and no others', async () => {
  const { fetcher, urls } = answering(load('mlb-feed-869914-final.json'));
  await mlb.game('17', '869914', fetcher);
  assert.deepEqual(urls, [FEED_URL]);
  assert.equal(FEED_FIELDS.length, 593);
  assert.equal(FEED_FIELDS.split(',').length, 67);
  assert.equal(new Set(FEED_FIELDS.split(',')).size, 67);
});

test('a pushed stamp asks for the feed as of that moment, and the returned stamp is from the feed itself', async () => {
  const data = load('mlb-feed-869914-live.json');
  data.metaData.timeStamp = '20261215_000750';
  const { fetcher, urls } = answering(data);
  const game = await mlb.game('17', '869914', async (url) => ({ ...await fetcher(url), minGap: 12.5 }), '20261215_000749');
  assert.deepEqual(urls, [`${FEED_URL}&timecode=20261215_000749`]);
  assert.equal(game.asOf, '20261215_000750');
  assert.equal(game.minGap, 12.5);
  for (const at of ['../../other', '20261215_000749&extra=yes', '20261215_000749\n', '20261215-000749', 'tomorrow', '']) {
    const one = answering(data);
    await mlb.game('17', '869914', one.fetcher, at);
    assert.deepEqual(one.urls, [FEED_URL], JSON.stringify(at));
  }
  data.metaData.timeStamp = 'tomorrow';
  assert.equal((await winter(data)).asOf, null);
});

test('the MLB push channel is fixed, and reads only bounded JSON stamps for this game', () => {
  const push = mlb.push;
  assert.ok(push);
  assert.deepEqual(push.hosts, ['ws.statsapi.mlb.com']);
  assert.equal(push.url('869914'), 'https://ws.statsapi.mlb.com/api/v1/game/push/subscribe/gameday/869914');
  const message = { gamePk: 869914, timeStamp: '20261215_000750', updateId: 'abc', changeEvent: true };
  assert.equal(push.stamp(JSON.stringify(message), '869914'), '20261215_000750');
  assert.equal(push.stamp(JSON.stringify({ ...message, gamePk: '869914' }), '869914'), '20261215_000750');
  // The channel is already tied to the game; a message may omit its id, but may never name another.
  assert.equal(push.stamp(JSON.stringify({ timeStamp: message.timeStamp }), '869914'), message.timeStamp);
  for (const value of [null, {}, new Uint8Array([1]), 'not JSON', '{}', '[]', JSON.stringify({ ...message, gamePk: 869915 }),
    JSON.stringify({ ...message, timeStamp: '20261215_000750&x=y' }), JSON.stringify({ ...message, timeStamp: '20261215_000750\n' }),
    JSON.stringify({ ...message, timeStamp: '20261215-000750' }),
    JSON.stringify({ ...message, padding: ' '.repeat(16_384) })]) {
    assert.equal(push.stamp(value, '869914'), null, typeof value === 'string' ? value.slice(0, 100) : typeof value);
  }
});

test('the final: 6 to 7, under the league\'s own name', async () => {
  const { ref } = await finalGame();
  // Every key is listed: nothing else comes with a team, so no logo and no colour.
  assert.deepEqual(ref, {
    key: 'mlb.17.869914',
    sport: 'baseball',
    league: 'Liga Venezuela Beisbol Profesional',
    start: '2026-12-14T23:00:00Z',
    phase: 'final',
    clock: null,
    period: 'Final',
    home: { id: '698', code: 'LAG', name: 'Tiburones de La Guaira', score: 7 },
    away: { id: '696', code: 'MAG', name: 'Navegantes del Magallanes', score: 6 },
    source: { id: 'mlb-stats-api', name: 'MLB Stats API', url: 'https://www.mlb.com/' },
    observed: RECEIVED,
  });
});

test('the line score, inning by inning, with the bottom of the 9th not played', async () => {
  const { ref, situation } = await finalGame();
  assert.ok(situation?.kind === 'baseball');
  assert.deepEqual(situation.line, { home: [0, 0, 0, 3, 0, 3, 1, 0, null], away: [0, 2, 2, 2, 0, 0, 0, 0, 0] });
  const total = (runs: (number | null)[]): number => runs.reduce((sum: number, r) => sum + (r ?? 0), 0);
  assert.equal(total(situation.line.home), ref.home.score);
  assert.equal(total(situation.line.away), ref.away.score);
  assert.deepEqual([situation.half, situation.inning, situation.outs], ['top', 9, 3]);
  // The feed still names the last batter, his 1-3 count and the pitcher. After the last out they are nobody's.
  assert.deepEqual([situation.balls, situation.strikes, situation.batter, situation.pitcher], [0, 0, null, null]);
  assert.deepEqual(situation.bases, { first: false, second: false, third: false });
});

test('the two home runs: who hit them and where they went', async () => {
  const game = await finalGame();
  const homers = game.events.filter((e) => e.type === 'home-run');
  assert.equal(homers.length, 2);
  // The feed plots them at (198.65, 65.4) and (54.67, 59.31) on its 250-unit chart.
  assert.deepEqual(homers[0], {
    seq: 65,
    id: '8',
    type: 'home-run',
    text: 'Gabriel Rincones Jr. homers (3) on a fly ball to right center field.',
    period: 'Top 2',
    clock: null,
    wall: '2026-12-14T23:33:20.371Z',
    team: 'away',
    player: 'Gabriel Rincones Jr.',
    score: { home: 0, away: 1 },
    scoring: true,
    at: { x: 0.7946, y: 0.2616 },
    extra: { outs: 0, trajectory: 'fly_ball', hardness: 'hard' },
  });
  assert.deepEqual(homers[1], {
    seq: 207,
    id: '32',
    type: 'home-run',
    text: 'Renato Núñez homers (7) on a fly ball to left center field.',
    period: 'Top 4',
    clock: null,
    wall: '2026-12-15T00:44:30.790Z',
    team: 'away',
    player: 'Renato Núñez',
    score: { home: 0, away: 6 },
    scoring: true,
    at: { x: 0.2187, y: 0.2372 },
    extra: { outs: 2, trajectory: 'fly_ball', hardness: 'hard' },
  });
  // Right centre is to the right of the plate and far from it; the plate is at about (0.5, 0.82).
  assert.ok(homers[0].at!.x > 0.5 && homers[1].at!.x < 0.5 && homers[0].at!.y < 0.4 && homers[1].at!.y < 0.4);
});

test('the comeback: the score after each scoring play, 6-0 down to 7-6 up', async () => {
  const game = await finalGame();
  const scoring = game.events.filter((e) => e.scoring);
  assert.deepEqual(scoring.map((e) => [e.id, e.type, e.period, e.player, e.score?.away, e.score?.home]), [
    ['8', 'home-run', 'Top 2', 'Gabriel Rincones Jr.', 1, 0],
    ['11', 'out', 'Top 2', 'Sandy León', 2, 0],
    ['18', 'hit', 'Top 3', 'Rougned Odor', 3, 0],
    ['21', 'out', 'Top 3', 'Angel Reyes', 4, 0],
    ['31', 'out', 'Top 4', 'Rougned Odor', 5, 0],
    ['32', 'home-run', 'Top 4', 'Renato Núñez', 6, 0],
    ['37', 'hit', 'Bot 4', 'Brayan Rocchio', 6, 2],
    ['38', 'out', 'Bot 4', 'Jadher Areinamo', 6, 3],
    ['54', 'hit', 'Bot 6', 'Jadher Areinamo', 6, 5],
    ['55', 'hit', 'Bot 6', 'Juniel Querecuto', 6, 6],
    ['66', 'out', 'Bot 7', 'Brayan Rocchio', 6, 7],
  ]);
  assert.equal(byId(game, '66').text, 'Brayan Rocchio out on a sacrifice fly to center fielder Jhostynxon Garcia. Luis Lara scores.');
  assert.deepEqual(scoring.map((e) => e.team), ['away', 'away', 'away', 'away', 'away', 'away', 'home', 'home', 'home', 'home', 'home']);
  // Every plate appearance's result carries the score after it, and none takes a run back.
  const results = game.events.filter((e) => /^\d+$/.test(e.id));
  assert.equal(results.length, 80);
  results.reduce((before, e) => {
    assert.ok(e.score && e.score.home >= before.home && e.score.away >= before.away, e.id);
    assert.equal(e.scoring === true, e.score.home + e.score.away > before.home + before.away, e.id);
    return e.score;
  }, { home: 0, away: 0 });
  assert.deepEqual(results.at(-1)?.score, { home: 7, away: 6 });
});

test('285 pitches, each with its call and the count after it', async () => {
  const game = await finalGame();
  const pitches = game.events.filter(isPitch);
  assert.equal(pitches.length, 285);
  assert.equal(pitches.filter((e) => e.type === 'in-play').length, 56);
  assert.deepEqual(byId(game, '0.3'), {
    seq: 5,
    id: '0.3',
    type: 'pitch',
    text: 'Swinging Strike',
    period: 'Top 1',
    clock: null,
    wall: '2026-12-14T23:06:43.938Z',
    team: 'away',
    player: 'Carlos Rodríguez',
    extra: { balls: 0, strikes: 1, outs: 0, call: 'S', px: -0.385, pz: 2.455, pxEstimated: true },
  });
  const calls = new Map<string, number>();
  for (const pitch of pitches) {
    const { balls, strikes, outs, call } = extra(pitch);
    assert.ok(typeof balls === 'number' && balls <= 4 && typeof strikes === 'number' && strikes <= 3 && typeof outs === 'number' && outs <= 2, pitch.id);
    assert.ok(typeof call === 'string' && pitch.player && (pitch.team === 'home' || pitch.team === 'away'), pitch.id);
    calls.set(call, (calls.get(call) ?? 0) + 1);
  }
  // Balls, called and swinging strikes, fouls, and balls put in play with no out (D), an out (X) or a run (E).
  assert.deepEqual(Object.fromEntries(calls), { S: 31, B: 108, F: 43, C: 43, D: 15, X: 30, E: 11, L: 1, H: 2, '*B': 1 });
  // A ball in play is the plate appearance's last pitch, and the result follows it.
  const put = game.events.findIndex((e) => e.id === '8.4');
  assert.deepEqual(brief(game.events[put]), ['8.4', 'in-play', 'In play, run(s)', 'Top 2', '2026-12-14T23:33:11.818Z']);
  assert.equal(game.events[put + 1].id, '8');
  // An automatic ball moves the count and is not a pitch.
  assert.deepEqual(brief(byId(game, '3.1')), ['3.1', 'other', 'Automatic Ball', 'Top 1', '2026-12-14T23:13:16.652Z']);
  assert.deepEqual(extra(byId(game, '3.1')), { balls: 1, strikes: 0, outs: 1 });
});

test('events come in order: seq from 1, known types, wall times never going back', async () => {
  const { events } = await finalGame();
  assert.equal(events.length, 438);
  events.forEach((event, i) => assert.equal(event.seq, i + 1));
  assert.equal(new Set(events.map((e) => e.id)).size, events.length);
  const types: readonly string[] = EVENT_TYPES.baseball;
  for (const event of events) assert.ok(types.includes(event.type), event.type);

  // Only the end of the game has no time: the feed does not stamp it.
  const walls = events.filter((e) => e.wall !== null).map((e) => e.wall as string);
  assert.equal(walls.length, 437);
  for (const wall of walls) assert.match(wall, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  for (let i = 1; i < walls.length; i++) assert.ok(walls[i] >= walls[i - 1], `${walls[i]} after ${walls[i - 1]}`);
  assert.equal(walls[0], '2026-12-14T21:40:19.632Z');
  assert.equal(walls.at(-1), '2026-12-15T03:10:11.505Z');

  assert.deepEqual(events.at(-1), {
    seq: 438, id: 'end', type: 'game-end', text: 'Final', period: 'Top 9', clock: null, wall: null, team: null, score: { home: 7, away: 6 },
  });
  const counts = new Map<string, number>();
  for (const event of events) counts.set(event.type, (counts.get(event.type) ?? 0) + 1);
  assert.deepEqual(Object.fromEntries(counts), {
    other: 40, 'half-start': 17, pitch: 229, strikeout: 14, 'in-play': 56, hit: 19, out: 35, 'home-run': 2, substitution: 15, walk: 8, steal: 2, 'game-end': 1,
  });
});

test('each half-inning opens with its own event, after the notices entered before the first pitch', async () => {
  const { events } = await finalGame();
  assert.deepEqual(events.slice(0, 5).map(brief), [
    ['0.0', 'other', 'Status Change - Pre-Game', null, '2026-12-14T21:40:19.632Z'],
    ['0.1', 'other', 'Status Change - Warmup', null, '2026-12-14T22:28:06.022Z'],
    ['0.2', 'other', 'Status Change - In Progress', null, '2026-12-14T23:04:58.507Z'],
    ['top-1', 'half-start', 'Top of the 1st', 'Top 1', '2026-12-14T23:06:40.938Z'],
    ['0.3', 'pitch', 'Swinging Strike', 'Top 1', '2026-12-14T23:06:43.938Z'],
  ]);
  assert.deepEqual(events.slice(0, 3).map((e) => e.team), [null, null, null]);

  const starts = events.filter((e) => e.type === 'half-start');
  assert.deepEqual(starts.map((e) => e.id), [
    'top-1', 'bot-1', 'top-2', 'bot-2', 'top-3', 'bot-3', 'top-4', 'bot-4', 'top-5', 'bot-5', 'top-6', 'bot-6', 'top-7', 'bot-7', 'top-8', 'bot-8', 'top-9',
  ]);
  starts.forEach((start, i) => assert.equal(start.team, i % 2 ? 'home' : 'away'));
  assert.deepEqual(brief(starts[5]), ['bot-3', 'half-start', 'Bottom of the 3rd', 'Bot 3', '2026-12-15T00:23:11.341Z']);
  assert.deepEqual(brief(starts[16]), ['top-9', 'half-start', 'Top of the 9th', 'Top 9', '2026-12-15T03:03:27.335Z']);

  // Everything between two starts belongs to the half the first one opened.
  let period: string | null = null;
  for (const event of events.slice(3)) {
    if (event.type === 'half-start') period = event.period;
    assert.equal(event.period, period, event.id);
  }
  // A pitching change entered before the half's first batter still comes after the half's start, at its time.
  const sixth = events.findIndex((e) => e.id === 'top-6');
  assert.deepEqual(events.slice(sixth, sixth + 2).map(brief), [
    ['top-6', 'half-start', 'Top of the 6th', 'Top 6', '2026-12-15T02:12:46.201Z'],
    ['48.0', 'substitution', 'Pitching Change: Henry Centeno replaces Douglas Orellana.', 'Top 6', '2026-12-15T02:12:46.201Z'],
  ]);
});

test('between pitches: steals, a caught stealing, substitutions, visits and an ejection', async () => {
  const game = await finalGame();
  assert.deepEqual(game.events.filter((e) => e.type === 'steal').map((e) => [e.id, e.text, e.period, e.team]), [
    ['56.1', 'Juniel Querecuto steals (1) 2nd base.', 'Bot 6', 'home'],
    ['76.3', 'Luis Lara steals (2) 2nd base.', 'Bot 8', 'home'],
  ]);
  // The feed marks a caught stealing as no out and raises the out count: the count is what is read.
  const caught = byId(game, '22.3');
  assert.equal(caught.type, 'out');
  assert.equal(caught.text, 'Gabriel Rincones Jr. caught stealing 3rd base, catcher Sebastián Rivero to third baseman Maximo Acosta. Angel Reyes to 2nd.');
  assert.deepEqual(extra(caught), { balls: 1, strikes: 1, outs: 2 });
  assert.equal(extra(byId(game, '22.2')).outs, 1);

  // A change of pitcher or fielder belongs to the side in the field, a pinch hitter to the side at bat.
  assert.deepEqual(game.events.filter((e) => e.type === 'substitution').map((e) => `${e.id} ${e.period} ${e.team}`), [
    '19.1 Top 3 home', '24.2 Top 3 home', '33.1 Top 4 home', '38.1 Bot 4 away', '48.0 Top 6 home', '52.0 Bot 6 away', '52.1 Bot 6 away', '55.0 Bot 6 away',
    '59.0 Top 7 home', '63.0 Bot 7 away', '66.1 Bot 7 away', '69.0 Top 8 home', '69.1 Top 8 away', '72.0 Bot 8 away', '77.0 Top 9 home',
  ]);
  assert.equal(byId(game, '69.1').text, 'Offensive Substitution: Pinch-hitter Luis Torrens replaces Sandy León.');
  assert.deepEqual(brief(byId(game, '18.3')), ['18.3', 'other', 'Mound Visit.', 'Top 3', '2026-12-14T23:57:17.097Z']);
  assert.equal(byId(game, '18.3').team, 'home');
  // The feed does not say whose player was ejected.
  assert.equal(byId(game, '24.0').text, 'La Guaira pitcher Rafael Cova ejected by HP umpire Gabriel Alfonzo.');
  assert.deepEqual([byId(game, '24.0').type, byId(game, '24.0').team], ['other', null]);
  // Nothing between pitches names a main player, and none of these scored.
  for (const event of game.events.filter((e) => e.id.includes('.') && !isPitch(e))) {
    assert.deepEqual([event.player, event.score, event.scoring, event.at], [undefined, undefined, undefined, undefined], event.id);
  }
});

test('a run that scores between pitches (score moved on a recorded wild pitch) is a scoring event of its own', async () => {
  // No fixture holds one. In the recording a wild pitch in the bottom of the 5th moved two runners up with
  // the score 6-3. Here the feed says the first of them scored: that entry and everything after it carry
  // one more run for the home side.
  const raw = load('mlb-feed-869914-final.json');
  let moved = false;
  for (const [i, play] of raw.liveData.plays.allPlays.entries()) {
    for (const [j, step] of play.playEvents.entries()) {
      if (i === 47 && j === 1) moved = true;
      if (moved && typeof step.details.homeScore === 'number') step.details.homeScore += 1;
    }
    if (moved) play.result.homeScore += 1;
  }
  raw.liveData.linescore.teams.home.runs += 1;
  const game = await winter(raw);
  assert.deepEqual(byId(game, '47.1'), {
    seq: 278,
    id: '47.1',
    type: 'run',
    text: 'Wild pitch by pitcher Jesus Tinoco. Jorge Barrosa to 3rd. Luis Lara to 2nd.',
    period: 'Bot 5',
    clock: null,
    wall: '2026-12-15T02:11:50.720Z',
    team: 'home',
    score: { home: 4, away: 6 },
    scoring: true,
    extra: { balls: 1, strikes: 0, outs: 2 },
  });
  // The fly out that ended the plate appearance scored nothing more.
  assert.deepEqual([byId(game, '47').type, byId(game, '47').score, byId(game, '47').scoring], ['out', { home: 4, away: 6 }, undefined]);
  assert.equal(game.events.filter((e) => e.scoring).length, 12);
  assert.deepEqual([game.ref.home.score, game.events.at(-1)?.score], [8, { home: 8, away: 6 }]);
  // As recorded, the same entry moved runners and nothing else.
  const recorded = byId(await finalGame(), '47.1');
  assert.deepEqual([recorded.type, recorded.score, recorded.scoring], ['other', undefined, undefined]);
});

test('results: outs, strikeouts, walks and hits, each from the feed\'s own sentence', async () => {
  const game = await finalGame();
  assert.deepEqual(brief(byId(game, '33')), ['33', 'strikeout', 'Gabriel Rincones Jr. strikes out swinging.', 'Top 4', '2026-12-15T00:48:33.772Z']);
  assert.deepEqual(extra(byId(game, '33')), { outs: 3 });
  assert.deepEqual(brief(byId(game, '46')), ['46', 'walk', 'Luis Lara walks. Jorge Barrosa to 2nd.', 'Bot 5', '2026-12-15T02:11:26.781Z']);
  // A single with a spot on the field and no tracking: how it was hit, and nothing measured.
  assert.deepEqual(byId(game, '45'), {
    seq: 271,
    id: '45',
    type: 'hit',
    text: 'Jorge Barrosa singles on a ground ball to center fielder Carlos Rodríguez.',
    period: 'Bot 5',
    clock: null,
    wall: '2026-12-15T02:11:04.855Z',
    team: 'home',
    player: 'Jorge Barrosa',
    score: { home: 3, away: 6 },
    at: { x: 0.52, y: 0.396 },
    extra: { outs: 2, trajectory: 'ground_ball', hardness: 'medium' },
  });
  // The last out of the game.
  assert.deepEqual(brief(byId(game, '79')), ['79', 'strikeout', 'Renato Núñez called out on strikes.', 'Top 9', '2026-12-15T03:10:11.505Z']);
  for (const event of game.events) assert.ok(event.text.length > 0 && event.text.length <= 400, event.id);
});

// ---- where a pitch crossed the plate

test('a tracked game: positions as tracked, pitch type and speed, and what the bat did', async () => {
  const game = await majors(load('mlb-feed-823927-first-inning.json'));
  assert.deepEqual([game.ref.key, game.ref.league, game.ref.phase, game.ref.period], ['mlb.1.823927', 'MLB', 'final', 'Final']);
  assert.deepEqual([game.ref.away.code, game.ref.away.score, game.ref.home.code, game.ref.home.score], ['AZ', 9, 'LAD', 3]);
  const pitches = game.events.filter(isPitch);
  assert.equal(pitches.length, 43);
  // The feed has this pitch at pX -0.41674712869594044, pZ 1.6837778837832786.
  assert.deepEqual(byId(game, '0.3'), {
    seq: 5,
    id: '0.3',
    type: 'pitch',
    text: 'Called Strike',
    period: 'Top 1',
    clock: null,
    wall: '2026-07-11T02:10:25.878Z',
    team: 'away',
    player: 'Ketel Marte',
    extra: { balls: 0, strikes: 1, outs: 0, call: 'C', pitchType: 'Slider', mph: 87, px: -0.417, pz: 1.684 },
  });
  for (const pitch of pitches) {
    const { px, pz, pxEstimated, pitchType, mph } = extra(pitch);
    assert.ok(typeof px === 'number' && typeof pz === 'number' && pxEstimated === undefined, pitch.id);
    assert.ok(typeof pitchType === 'string' && typeof mph === 'number' && mph > 70 && mph < 105, pitch.id);
  }
  assert.deepEqual([...new Set(pitches.map((e) => extra(e).pitchType))].sort(), ['Changeup', 'Curveball', 'Cutter', 'Four-Seam Fastball', 'Sinker', 'Slider']);

  // Back-to-back home runs in the bottom of the 1st, with exit speed, launch angle and distance.
  assert.deepEqual(game.events.filter((e) => e.type === 'home-run').map((e) => [e.player, e.period, e.score, e.at, e.extra]), [
    ['Shohei Ohtani', 'Bot 1', { home: 1, away: 2 }, { x: 0.2445, y: 0.2374 }, { outs: 0, trajectory: 'fly_ball', hardness: 'medium', exitSpeed: 104.6, launchAngle: 29, distance: 381 }],
    ['Andy Pages', 'Bot 1', { home: 2, away: 2 }, { x: 0.1889, y: 0.1925 }, { outs: 0, trajectory: 'fly_ball', hardness: 'medium', exitSpeed: 105.1, launchAngle: 26, distance: 419 }],
  ]);
  assert.deepEqual(extra(byId(game, '0')), { outs: 0, trajectory: 'ground_ball', hardness: 'medium', exitSpeed: 95.3, launchAngle: 3, distance: 72 });
});

test('plotted to feet, MLB: a pitch that loses its tracking lands where it was tracked', async () => {
  const raw = load('mlb-feed-823927-first-inning.json');
  // The same answer with only the plotted point left on every pitch, as an untracked pitch comes.
  const plotted = structuredClone(raw);
  const tracked: { pX: number; pZ: number }[] = [];
  for (const play of plotted.liveData.plays.allPlays) {
    for (const step of play.playEvents) {
      if (step.type !== 'pitch') continue;
      const { x, y, pX, pZ } = step.pitchData.coordinates;
      tracked.push({ pX, pZ });
      step.pitchData.coordinates = { x, y };
    }
  }
  const pitches = (await majors(plotted)).events.filter(isPitch);
  assert.equal(pitches.length, 43);
  let worst = 0;
  pitches.forEach((pitch, i) => {
    const { px, pz, pxEstimated } = extra(pitch);
    assert.ok(typeof px === 'number' && typeof pz === 'number', pitch.id);
    assert.equal(pxEstimated, true, pitch.id);
    worst = Math.max(worst, Math.abs(px - tracked[i].pX), Math.abs(pz - tracked[i].pZ));
  });
  // The fit is good to 0.0002 ft and the answer is rounded to 0.001.
  assert.ok(worst < 0.0008, `worst error ${worst} ft`);
  // Known points: plotted at (132.89, 193.32), (132.98, 172.76) and (129.7, 164.16).
  assert.deepEqual(pitches.slice(0, 3).map((pitch) => [extra(pitch).px, extra(pitch).pz]), [[-0.417, 1.684], [-0.419, 2.445], [-0.333, 2.764]]);
  assert.deepEqual(tracked.slice(0, 3), [
    { pX: -0.41674712869594044, pZ: 1.6837778837832786 },
    { pX: -0.4193242221578106, pZ: 2.4452150076464347 },
    { pX: -0.33328815917646254, pZ: 2.7637158193381124 },
  ]);
});

test('plotted to feet, the Venezuelan league: its own frame, marked as an estimate', async () => {
  const raw = load('mlb-feed-869914-final.json');
  const game = await winter(raw);
  const pitches = game.events.filter(isPitch);
  // Known points: (123.23, 145.61) and (132.98, 136.19) in the feed's picture.
  assert.deepEqual([extra(byId(game, '0.3')).px, extra(byId(game, '0.3')).pz, extra(byId(game, '0.3')).pxEstimated], [-0.385, 2.455, true]);
  assert.deepEqual(raw.liveData.plays.allPlays[0].playEvents[3].pitchData.coordinates, { x: 123.23, y: 145.61 });
  assert.equal(pitches.filter((e) => extra(e).pxEstimated === true).length, 282);
  // Three balls of one walk came with no point at all: no position, and nothing estimated.
  assert.deepEqual(pitches.filter((e) => extra(e).px === null).map((e) => [e.id, extra(e).pz, extra(e).pxEstimated]), [
    ['46.0', null, undefined], ['46.1', null, undefined], ['46.2', null, undefined],
  ]);

  // The frame was chosen to agree with the umpire. Of the 149 pitches taken, 144 fall on the side of the
  // zone's edge that he called, allowing the ball's radius.
  let taken = 0;
  let agree = 0;
  for (const pitch of pitches) {
    const { px, pz, call } = extra(pitch);
    if ((call !== 'C' && call !== 'B' && call !== '*B') || typeof px !== 'number' || typeof pz !== 'number') continue;
    const [play, step] = pitch.id.split('.').map(Number);
    const { strikeZoneTop, strikeZoneBottom } = raw.liveData.plays.allPlays[play].playEvents[step].pitchData;
    const inZone = Math.abs(px) <= 17 / 24 + 0.12 && pz >= strikeZoneBottom - 0.12 && pz <= strikeZoneTop + 0.12;
    taken++;
    if (inZone === (call === 'C')) agree++;
  }
  assert.deepEqual([taken, agree], [149, 144]);
});

test('a league whose picture was never measured: no position rather than a wrong one, and no pitch times', async () => {
  const game = await mlb.game('16', '849167', answering(load('mlb-feed-849167-first-inning.json')).fetcher);
  assert.deepEqual([game.ref.key, game.ref.league, game.ref.phase, game.ref.period], ['mlb.16.849167', 'Dominican Summer League', 'final', 'Final/7']);
  assert.deepEqual([game.ref.away.code, game.ref.away.score, game.ref.home.code, game.ref.home.score], ['D-ROJ', 3, 'D-ORO', 1]);
  const pitches = game.events.filter(isPitch);
  assert.equal(pitches.length, 27);
  // The feed plots this pitch at (124.19, 290.23), in a picture that is neither of the two measured.
  assert.deepEqual(byId(game, '0.3'), {
    seq: 5,
    id: '0.3',
    type: 'pitch',
    text: 'Swinging Strike',
    period: 'Top 1',
    clock: null,
    wall: null,
    team: 'away',
    player: 'Angel Nuñez',
    extra: { balls: 0, strikes: 1, outs: 0, call: 'S', px: null, pz: null },
  });
  for (const pitch of pitches) assert.deepEqual([pitch.wall, extra(pitch).px, extra(pitch).pz, extra(pitch).pxEstimated], [null, null, null, undefined], pitch.id);
  // Results are stamped, and so are the notices.
  assert.deepEqual(brief(byId(game, '0')), ['0', 'out', 'Angel Nuñez flies out to center fielder Joshddy Castillo.', 'Top 1', '2026-07-10T14:10:08.396Z']);
  // This feed stamps the first plate appearance with the pre-game notice's time, 57 seconds before the
  // game was in progress. That is not when the half began, so the start carries no time.
  assert.deepEqual(game.events.slice(2, 4).map(brief), [
    ['0.2', 'other', 'Status Change - In Progress', null, '2026-07-10T14:09:57.894Z'],
    ['top-1', 'half-start', 'Top of the 1st', 'Top 1', null],
  ]);
  const walls = game.events.filter((e) => e.wall !== null).map((e) => e.wall as string);
  for (let i = 1; i < walls.length; i++) assert.ok(walls[i] >= walls[i - 1], `${walls[i]} after ${walls[i - 1]}`);
  assert.ok(game.situation?.kind === 'baseball');
  assert.deepEqual(game.situation.line, { home: [0, 0, 0, 0, 0, 1, 0], away: [0, 0, 0, 0, 2, 0, 1] });
  assert.deepEqual(game.situation.lastPitch, { px: null, pz: null, type: null, mph: null, call: 'Swinging Strike' });
});

// ---- before, during and between

test('a game in warmup is not started: no score, no situation, no half-inning yet', async () => {
  const raw = load('mlb-feed-869914-warmup.json');
  // The feed's broad state already says "Live", and its line score already reads 0-0 in the top of the 1st.
  assert.deepEqual(raw.gameData.status, { abstractGameState: 'Live', detailedState: 'Warmup' });
  assert.deepEqual(raw.liveData.linescore.teams, { home: { runs: 0 }, away: { runs: 0 } });
  const game = await winter(raw);
  assert.deepEqual([game.ref.phase, game.ref.period, game.ref.clock, game.ref.home.score, game.ref.away.score], ['pre', null, null, null, null]);
  assert.equal(game.ref.start, '2026-12-14T23:00:00Z');
  assert.equal(game.situation, null);
  // The feed holds one plate appearance whose "result" is the status notice itself: it is not a result.
  assert.equal(raw.liveData.plays.allPlays[0].result.description, 'Status Change - Warmup');
  assert.deepEqual(game.events.map(brief), [
    ['0.0', 'other', 'Status Change - Pre-Game', null, '2026-12-14T21:40:19.632Z'],
    ['0.1', 'other', 'Status Change - Warmup', null, '2026-12-14T22:28:06.022Z'],
  ]);
  assert.deepEqual(game.lag, { basis: 'event-wall', seconds: null });
  assert.equal(game.pace, 10);
  assert.equal(mlb.cadence(game.ref.phase), 30);
});

test('a game in play: the count, the runners, who is up, and the newest pitch', async () => {
  const game = await winter(load('mlb-feed-869914-live.json'));
  assert.deepEqual([game.ref.phase, game.ref.period, game.ref.away.score, game.ref.home.score], ['live', 'Top 3', 3, 0]);
  assert.deepEqual(game.situation, {
    kind: 'baseball',
    half: 'top',
    inning: 3,
    balls: 3,
    strikes: 1,
    outs: 0,
    bases: { first: true, second: true, third: false },
    batter: 'Gabriel Rincones Jr.',
    pitcher: 'Rafael Cova',
    lastPitch: { px: -1.109, pz: 1.181, type: null, mph: null, call: 'Ball' },
    zone: { top: 3.33, bottom: 1.68 },
    line: { home: [0, 0, null], away: [0, 2, 1] },
  });
  // The open plate appearance has its pitches and no result; nothing says the game is over.
  assert.equal(game.events.length, 134);
  assert.deepEqual(game.events.slice(-4).map(brief), [
    ['20.0', 'pitch', 'Foul', 'Top 3', '2026-12-15T00:06:31.655Z'],
    ['20.1', 'pitch', 'Ball', 'Top 3', '2026-12-15T00:07:11.052Z'],
    ['20.2', 'pitch', 'Ball', 'Top 3', '2026-12-15T00:07:25.992Z'],
    ['20.3', 'pitch', 'Ball', 'Top 3', '2026-12-15T00:07:44.756Z'],
  ]);
  assert.deepEqual(extra(game.events.at(-1) as GameEvent), { balls: 3, strikes: 1, outs: 0, call: 'B', px: -1.109, pz: 1.181, pxEstimated: true });
  assert.equal(game.events.some((e) => e.id === '20' || e.type === 'game-end'), false);
  assert.deepEqual(game.lag, { basis: 'event-wall', seconds: null });
  assert.equal(mlb.cadence(game.ref.phase), 3);
});

test('a pitch the feed gives no words for: the last pitch has no call, never an empty one', async () => {
  const raw = structuredClone(load('mlb-feed-869914-live.json'));
  // Only an invisible character, which is cleaned away.
  raw.liveData.plays.allPlays.at(-1).playEvents.at(-1).details.description = '\u200b';
  const game = await winter(raw);
  assert.ok(game.situation?.kind === 'baseball');
  assert.deepEqual(game.situation.lastPitch, { px: -1.109, pz: 1.181, type: null, mph: null, call: null });
});

test('events only grow: what a later read adds comes after what an earlier read told', async () => {
  const live = await winter(load('mlb-feed-869914-live.json'));
  const later = await winter(load('mlb-feed-869914-third-strike.json'));
  const final = await finalGame();
  assert.deepEqual(later.events.slice(0, live.events.length), live.events);
  assert.deepEqual(final.events.slice(0, later.events.length), later.events);
  assert.deepEqual(brief(final.events[later.events.length]), ['33', 'strikeout', 'Gabriel Rincones Jr. strikes out swinging.', 'Top 4', '2026-12-15T00:48:33.772Z']);
});

test('after strike three with two out the feed kept the plate appearance open: still in play, 0-3, two out', async () => {
  const game = await winter(load('mlb-feed-869914-third-strike.json'));
  assert.deepEqual([game.ref.phase, game.ref.period, game.ref.away.score, game.ref.home.score], ['live', 'Top 4', 6, 0]);
  assert.ok(game.situation?.kind === 'baseball');
  assert.deepEqual([game.situation.balls, game.situation.strikes, game.situation.outs], [0, 3, 2]);
  assert.deepEqual([game.situation.batter, game.situation.pitcher], ['Gabriel Rincones Jr.', 'Douglas Orellana']);
  assert.deepEqual(brief(game.events.at(-1) as GameEvent), ['33.4', 'pitch', 'Swinging Strike', 'Top 4', '2026-12-15T00:48:32.494Z']);
  assert.deepEqual(extra(game.events.at(-1) as GameEvent), { balls: 0, strikes: 3, outs: 2, call: 'S', px: 0.362, pz: 2.63, pxEstimated: true });
  // The finished game shows what came next: the strikeout, stamped a second after the pitch, then the bottom of the 4th.
  const final = await finalGame();
  const out = final.events.findIndex((e) => e.id === '33');
  assert.deepEqual(final.events.slice(out, out + 2).map(brief), [
    ['33', 'strikeout', 'Gabriel Rincones Jr. strikes out swinging.', 'Top 4', '2026-12-15T00:48:33.772Z'],
    ['bot-4', 'half-start', 'Bottom of the 4th', 'Bot 4', '2026-12-15T00:51:03.578Z'],
  ]);
});

test('between halves (state set on the live recording): a break, named as a scoreboard names it', async () => {
  const raw = load('mlb-feed-869914-live.json');
  const between = async (line: object) => {
    const game = await winter(withLine(raw, line));
    assert.ok(game.situation?.kind === 'baseball');
    return [game.ref.phase, game.ref.period, game.situation.half, game.situation.batter, game.situation.pitcher, game.situation.bases.first];
  };
  assert.deepEqual(await between({ inningState: 'Middle' }), ['break', 'Mid 3', 'top', null, null, false]);
  assert.deepEqual(await between({ inningState: 'End', isTopInning: false }), ['break', 'End 3', 'bottom', null, null, false]);
  // Three out with the half not yet turned over is the same gap.
  assert.deepEqual(await between({ outs: 3 }), ['break', 'Mid 3', 'top', null, null, false]);
  assert.deepEqual(await between({ inningState: 'Bottom', isTopInning: false, outs: 3 }), ['break', 'End 3', 'bottom', null, null, false]);
  assert.deepEqual(await between({ inningState: 'Bottom', isTopInning: false }), ['live', 'Bot 3', 'bottom', 'Gabriel Rincones Jr.', 'Rafael Cova', true]);
  assert.equal(mlb.cadence('break'), 10);
});

test('the feed\'s states (set on a recording): what is not started, in play, over and called off', async () => {
  const raw = load('mlb-feed-869914-live.json');
  const state = async (abstractGameState: string, detailedState: string, reason?: string) => {
    const { ref } = await winter(withStatus(raw, { abstractGameState, detailedState, ...(reason ? { reason } : {}) }));
    return [ref.phase, ref.period, ref.away.score];
  };
  assert.deepEqual(await state('Preview', 'Scheduled'), ['pre', null, null]);
  assert.deepEqual(await state('Preview', 'Pre-Game'), ['pre', null, null]);
  assert.deepEqual(await state('Live', 'Warmup'), ['pre', null, null]);
  assert.deepEqual(await state('Live', 'In Progress'), ['live', 'Top 3', 3]);
  assert.deepEqual(await state('Final', 'Final'), ['final', 'Final/3', 3]);
  assert.deepEqual(await state('Final', 'Game Over'), ['final', 'Final/3', 3]);
  assert.deepEqual(await state('Final', 'Completed Early', 'Rain'), ['final', 'Final/3', 3]);
  assert.deepEqual(await state('Final', 'Postponed', 'Rain'), ['postponed', 'Postponed: Rain', 3]);
  assert.deepEqual(await state('Live', 'Suspended: Rain'), ['postponed', 'Suspended: Rain', 3]);
  assert.deepEqual(await state('Final', 'Cancelled'), ['postponed', 'Cancelled', 3]);
  assert.deepEqual(await state('Other', 'Unheard Of'), ['unknown', null, 3]);
  // A delay is the game still in progress, with the delay named where the half-inning would be.
  assert.deepEqual(await state('Live', 'Delayed: Rain'), ['live', 'Delayed: Rain', 3]);
  assert.deepEqual(await state('Live', 'Delayed', 'Lightning'), ['live', 'Delayed: Lightning', 3]);
  // A delayed start has not started.
  assert.deepEqual(await state('Preview', 'Delayed Start: Rain'), ['pre', 'Delayed Start: Rain', null]);

  // A game called early ends with the feed's own words for it.
  const early = await winter(withStatus(raw, { abstractGameState: 'Final', detailedState: 'Completed Early', reason: 'Rain' }));
  assert.deepEqual(brief(early.events.at(-1) as GameEvent), ['end', 'game-end', 'Completed Early: Rain', 'Top 3', null]);
  assert.deepEqual((early.events.at(-1) as GameEvent).score, { home: 0, away: 3 });
});

test('pace: the longer of the wait in the answer and the one in its cache header', async () => {
  const raw = load('mlb-feed-869914-live.json');
  assert.deepEqual(raw.metaData, { wait: 10 });
  const pace = async (wait: unknown, maxAge: number | null) => (await mlb.game('17', '869914', answering({ ...raw, metaData: { wait } }, maxAge).fetcher)).pace;
  assert.equal(await pace(10, 10), 10);
  assert.equal(await pace(10, 30), 30);
  assert.equal(await pace(25, 10), 25);
  assert.equal(await pace(undefined, 10), 10);
  assert.equal(await pace(10, null), 10);
  assert.equal(await pace(undefined, null), null);
  for (const wait of ['10', -5, NaN, Infinity, null, {}]) assert.equal(await pace(wait, null), null, String(wait));
  assert.equal((await mlb.game('17', '869914', answering({ ...raw, metaData: 'x' }, 10).fetcher)).pace, 10);
});

// ---- the board

test('the board is one request for every level', async () => {
  const { fetcher, urls } = answering(load('mlb-schedule-2026-07-10.json'), 20);
  const board = await mlb.board('2026-07-10', fetcher);
  assert.deepEqual(urls, [SLATE_URL]);
  assert.equal(board.length, 117);
  assert.equal(new Set(board.map((ref) => ref.key)).size, 117);
  const levels = new Map<string, number>();
  for (const ref of board) {
    const [adapter, level, id] = ref.key.split('.');
    assert.equal(adapter, 'mlb');
    assert.ok(Object.hasOwn(mlb.leagues, level) && mlb.validId(id), ref.key);
    assert.deepEqual([ref.sport, ref.clock, ref.observed, ref.source], ['baseball', null, RECEIVED, mlb.source], ref.key);
    assert.deepEqual(Object.keys(ref.home), ['id', 'code', 'name', 'score'], ref.key);
    assert.ok(ref.home.code && ref.away.code && ref.home.name && ref.away.name, ref.key);
    assert.match(ref.start, /^2026-07-1[01]T\d{2}:\d{2}:\d{2}Z$/);
    levels.set(level, (levels.get(level) ?? 0) + 1);
  }
  assert.deepEqual(Object.fromEntries(levels), { '1': 15, '11': 15, '12': 15, '13': 15, '14': 17, '16': 40 });
});

test('the board names each competition as itself, and the majors as MLB', async () => {
  const board = await mlb.board('2026-07-10', answering(load('mlb-schedule-2026-07-10.json'), 20).fetcher);
  const names = new Map<string, number>();
  for (const ref of board) names.set(ref.league, (names.get(ref.league) ?? 0) + 1);
  assert.deepEqual(Object.fromEntries([...names].sort()), {
    'Arizona Complex League': 7, 'California League': 4, 'Carolina League': 8, 'Dominican Summer League': 26, 'Eastern League': 6,
    'Florida Complex League': 7, 'Florida State League': 5, 'International League': 10, MLB: 15, 'Midwest League': 6, 'Northwest League': 3,
    'Pacific Coast League': 5, 'South Atlantic League': 6, 'Southern League': 4, 'Texas League': 5,
  });
  for (const ref of board) assert.equal(ref.league === 'MLB', ref.key.startsWith('mlb.1.'), ref.key);
  assert.deepEqual(board.find((ref) => ref.key === 'mlb.1.824252'), {
    key: 'mlb.1.824252',
    sport: 'baseball',
    league: 'MLB',
    start: '2026-07-10T22:40:00Z',
    phase: 'final',
    clock: null,
    period: 'Final',
    home: { id: '116', code: 'DET', name: 'Detroit Tigers', score: 10 },
    away: { id: '143', code: 'PHI', name: 'Philadelphia Phillies', score: 2 },
    source: { id: 'mlb-stats-api', name: 'MLB Stats API', url: 'https://www.mlb.com/' },
    observed: RECEIVED,
  });
  // The board and the game agree about a game: the same key, league, start and score.
  const row = board.find((ref) => ref.key === 'mlb.16.849167');
  const game = await mlb.game('16', '849167', answering(load('mlb-feed-849167-first-inning.json')).fetcher);
  assert.deepEqual(row, game.ref);
});

test('the board in December: the winter leagues, each under its own name, agreeing with the game', async () => {
  const { fetcher, urls } = answering(load('mlb-schedule-2026-12-14.json'), 20);
  const board = await mlb.board('2026-12-14', fetcher);
  assert.deepEqual(urls, [SLATE_URL.replace('2026-07-10', '2026-12-14')]);
  assert.deepEqual(board.map((ref) => [ref.key, ref.league, ref.phase, ref.period, `${ref.away.code} ${ref.away.score} at ${ref.home.code} ${ref.home.score}`]), [
    ['mlb.17.869914', 'Liga Venezuela Beisbol Profesional', 'final', 'Final', 'MAG 6 at LAG 7'],
    ['mlb.17.872056', 'Liga de Beisbol Profesional Roberto Clemente', 'final', 'Final', 'PON 2 at CAG 5'],
  ]);
  assert.equal(mlb.leagues['17'], 'Winter Leagues');
  // The slate row and the game's own feed say the same about the game.
  const game = await finalGame();
  assert.deepEqual(board[0], { ...game.ref, observed: RECEIVED });
  // A winter game asked for at another level is not there.
  await assert.rejects(mlb.game('1', '869914', answering(load('mlb-feed-869914-final.json')).fetcher), NotFound);
});

test('the board: games that went 7, 8 and 10 innings, and three that were postponed', async () => {
  const board = await mlb.board('2026-07-10', answering(load('mlb-schedule-2026-07-10.json'), 20).fetcher);
  const periods = new Map<string, number>();
  for (const ref of board) periods.set(`${ref.phase} ${ref.period}`, (periods.get(`${ref.phase} ${ref.period}`) ?? 0) + 1);
  assert.deepEqual(Object.fromEntries(periods), {
    'final Final': 86, 'final Final/7': 24, 'final Final/8': 2, 'final Final/10': 2, 'postponed Postponed: Rain': 1, 'postponed Postponed: Inclement Weather': 2,
  });
  // The feed files a postponed game under "Final" with no score; the reason comes apart from the state.
  assert.deepEqual(board.filter((ref) => ref.phase === 'postponed').map((ref) => [ref.key, ref.period, ref.away.code, ref.away.score, ref.home.code, ref.home.score]), [
    ['mlb.14.820588', 'Postponed: Rain', 'BRD', null, 'FTM', null],
    ['mlb.14.820258', 'Postponed: Inclement Weather', 'CLR', null, 'TAM', null],
    ['mlb.1.823357', 'Postponed: Inclement Weather', 'MIL', null, 'PIT', null],
  ]);
  for (const ref of board.filter((r) => r.phase === 'final')) assert.ok(typeof ref.home.score === 'number' && typeof ref.away.score === 'number', ref.key);
});

test('the board (states set on a recorded row): in play, between halves, not started', async () => {
  const row = load('mlb-schedule-2026-07-10.json').dates[0].games.find((game: any) => game.gamePk === 824252);
  const as = async (status: object, linescore: object) => {
    const [ref] = await mlb.board('2026-07-10', answering({ dates: [{ games: [{ ...row, status, linescore }] }] }, 20).fetcher);
    return [ref.phase, ref.period, ref.away.score, ref.home.score];
  };
  const inPlay = { abstractGameState: 'Live', detailedState: 'In Progress' };
  assert.deepEqual(await as(inPlay, { currentInning: 5, inningState: 'Bottom', isTopInning: false }), ['live', 'Bot 5', 2, 10]);
  assert.deepEqual(await as(inPlay, { currentInning: 11, inningState: 'Top', isTopInning: true }), ['live', 'Top 11', 2, 10]);
  assert.deepEqual(await as(inPlay, { currentInning: 5, inningState: 'Middle', isTopInning: true }), ['break', 'Mid 5', 2, 10]);
  assert.deepEqual(await as(inPlay, { currentInning: 5, inningState: 'End', isTopInning: false }), ['break', 'End 5', 2, 10]);
  assert.deepEqual(await as({ abstractGameState: 'Live', detailedState: 'Delayed: Rain' }, { currentInning: 5, inningState: 'Middle' }), ['live', 'Delayed: Rain', 2, 10]);
  assert.deepEqual(await as({ abstractGameState: 'Preview', detailedState: 'Scheduled' }, {}), ['pre', null, null, null]);
  assert.deepEqual(await as({ abstractGameState: 'Live', detailedState: 'Warmup' }, { currentInning: 1, inningState: 'Top', isTopInning: true }), ['pre', null, null, null]);
});

test('the board: an empty day is an empty list, a row listed twice is one row, a broken row is left out', async () => {
  assert.deepEqual(await mlb.board('2026-12-25', answering({ dates: [] }, 20).fetcher), []);
  assert.deepEqual(await mlb.board('2026-12-25', answering({ dates: [{}, { games: 'x' }, null, 7] }, 20).fetcher), []);
  const games = load('mlb-schedule-2026-07-10.json').dates[0].games;
  const twice = await mlb.board('2026-07-10', answering({ dates: [{ games: [games[0], games[1], games[0]] }, { games: [games[1]] }] }, 20).fetcher);
  assert.deepEqual(twice.map((ref) => ref.key), [`mlb.16.${games[0].gamePk}`, `mlb.16.${games[1].gamePk}`]);

  const good = games[0];
  const side = good.teams.home;
  const broken = [
    null, 7, 'game', [], {},
    { ...good, gamePk: '849167' },
    { ...good, gamePk: 12 },
    { ...good, gameDate: 'tomorrow' },
    { ...good, teams: null },
    { ...good, teams: { ...good.teams, home: { ...side, team: { ...side.team, id: 'x' } } } },
    { ...good, teams: { ...good.teams, home: { ...side, team: { ...side.team, name: 7 } } } },
    // Neither side plays at a level served here.
    { ...good, teams: { home: { ...side, team: { ...side.team, sport: { id: 51 } } }, away: { ...good.teams.away, team: { ...good.teams.away.team, sport: { id: 51 } } } } },
  ];
  const kept = await mlb.board('2026-07-10', answering({ dates: [{ games: [...broken, games[2]] }] }, 20).fetcher);
  assert.deepEqual(kept.map((ref) => ref.key), [`mlb.16.${games[2].gamePk}`]);
});

// ---- what can go wrong

test('an unknown league, id or date is not found, and nothing is read', async () => {
  const { fetcher, urls } = answering(load('mlb-feed-869914-final.json'));
  for (const league of ['', 'mlb', 'nhl', '15', '99', '017', ' 17', 'constructor', '__proto__', 'toString']) {
    await assert.rejects(mlb.game(league, '869914', fetcher), NotFound, JSON.stringify(league));
  }
  for (const id of ['', '1234', '12345678', '0869914', '869914/../1', '869914?fields=x', 'abc']) {
    await assert.rejects(mlb.game('17', id, fetcher), NotFound, JSON.stringify(id));
  }
  await assert.rejects(mlb.game(17 as unknown as string, '869914', fetcher), NotFound);
  await assert.rejects(mlb.game('17', 869914 as unknown as string, fetcher), NotFound);
  for (const date of ['', 'today', '2026-7-10', '20260710', '2026-07-10T00:00:00Z', '2026-13-01', '2026-02-30', '2026-07-10&sportId=51', ' 2026-07-10']) {
    await assert.rejects(mlb.board(date, fetcher), NotFound, JSON.stringify(date));
  }
  await assert.rejects(mlb.board(null as unknown as string, fetcher), NotFound);
  assert.deepEqual(urls, []);
});

test('a game asked for at another level than its own is not found', async () => {
  const { fetcher, urls } = answering(load('mlb-feed-869914-final.json'));
  await assert.rejects(mlb.game('1', '869914', fetcher), NotFound);
  await assert.rejects(mlb.game('16', '869914', fetcher), NotFound);
  assert.equal(urls.length, 2);
  assert.equal((await mlb.game('17', '869914', fetcher)).ref.key, 'mlb.17.869914');
});

test('a failed read: the fetcher\'s own errors pass through, anything else is the source being down', async () => {
  const failing = (error: unknown): Fetcher => async () => {
    throw error;
  };
  await assert.rejects(mlb.game('17', '869914', failing(new NotFound('statsapi.mlb.com answered 404'))), NotFound);
  await assert.rejects(mlb.game('17', '869914', failing(new SourceDown('statsapi.mlb.com answered 503'))), SourceDown);
  await assert.rejects(mlb.board('2026-07-10', failing(new SourceDown('statsapi.mlb.com: timed out'))), SourceDown);
  // Nothing of an unexpected failure reaches the caller: not its message, not an address.
  for (const error of [new TypeError('fetch failed: https://statsapi.mlb.com/secret'), new Error('boom'), 'a string', null]) {
    await assert.rejects(mlb.game('17', '869914', failing(error)), (err: unknown) => {
      assert.ok(err instanceof SourceDown);
      assert.equal(err.message, 'the baseball feed did not answer');
      return true;
    });
    await assert.rejects(mlb.board('2026-07-10', failing(error)), SourceDown);
  }
});

test('an answer that is not this game, or not a game at all, is the source being down', async () => {
  const raw = load('mlb-feed-869914-final.json');
  const junk = [
    null, undefined, 0, 'feed', true, [], [raw], {},
    { gamePk: 869914 },
    { gamePk: 869914, gameData: [], liveData: 'x' },
    { ...raw, gamePk: 869915 },
    { ...raw, gamePk: '869914' },
    { ...raw, gamePk: 869914.5 },
    { ...raw, gameData: { ...raw.gameData, datetime: { dateTime: 'soon' } } },
    { ...raw, gameData: { ...raw.gameData, teams: { home: raw.gameData.teams.home } } },
    { ...raw, gameData: { ...raw.gameData, teams: { ...raw.gameData.teams, away: { ...raw.gameData.teams.away, id: null } } } },
    { message: 'Object not found', messageNumber: 10 },
  ];
  for (const data of junk) await assert.rejects(winter(data), SourceDown, JSON.stringify(data)?.slice(0, 60));
  for (const data of [null, undefined, 7, 'slate', [], {}, { dates: {} }, { dates: 'x' }, { games: [] }]) {
    await assert.rejects(mlb.board('2026-07-10', answering(data).fetcher), SourceDown, JSON.stringify(data));
  }
});

test('garbage inside a real answer is left out, never thrown on', async () => {
  const raw = load('mlb-feed-869914-final.json');
  const junkStep = { type: 'pitch', details: { description: 7, code: {}, type: 'x', isInPlay: 'yes' }, pitchData: 'no', count: [], startTime: 'now' };
  const junkPlay = {
    about: { inning: 'one', isTopInning: 'yes', isComplete: true, startTime: 5 },
    result: { description: ['x'], eventType: 9, awayScore: -1, homeScore: 1.5 },
    count: 'x',
    matchup: 3,
    playEndTime: {},
    playEvents: [null, 3, 'x', {}, { details: 'x' }, junkStep, { type: 'action', details: { eventType: 9, awayScore: '1', homeScore: null } }],
  };
  const wild = {
    about: { inning: 2, isTopInning: false, isComplete: true, startTime: '2026-12-14T23:59:59.999Z' },
    result: { description: 'Batter homers.', eventType: 'home_run', awayScore: 0, homeScore: 1e300 },
    count: { outs: 99 },
    playEvents: [{
      type: 'pitch',
      details: { description: 'In play, run(s)', code: 'E', isInPlay: true },
      count: { balls: -1, strikes: 2.5, outs: 1e9 },
      pitchData: { startSpeed: 1e9, strikeZoneTop: NaN, strikeZoneBottom: -4, coordinates: { pX: 1e300, pZ: '2', x: Infinity, y: null } },
      hitData: { trajectory: 'fly ball!', hardness: 7, launchSpeed: -3, launchAngle: 900, totalDistance: 1e9, coordinates: { coordX: 9000, coordY: -9000 } },
      startTime: '2026-12-14T23:59:59Z',
    }],
  };
  const inside = [
    null, 7, 'x', [], {},
    { plays: 'x', linescore: [] },
    { plays: { allPlays: 'x' }, linescore: 'x' },
    { plays: { allPlays: [null, 7, 'a', [], {}, { playEvents: 'x' }, junkPlay, wild] }, linescore: { currentInning: 1e99, innings: [null, 3, { home: 'x' }, { away: { runs: -1 } }], teams: 'x', offense: 3, defense: [], balls: 'two', outs: {} } },
    { plays: { allPlays: [wild, junkPlay] }, linescore: { currentInning: 2, inningState: 7, isTopInning: 'no', innings: 'x', teams: { home: { runs: 1.5 }, away: { runs: '6' } }, offense: { batter: { fullName: 9 }, first: 'x' }, defense: { pitcher: 'x' }, balls: 99, strikes: 99, outs: 99 } },
  ];
  for (const liveData of inside) {
    for (const status of [raw.gameData.status, { abstractGameState: 'Live', detailedState: 'In Progress' }, 'x']) {
      const game = await winter({ gamePk: 869914, metaData: 7, gameData: { ...raw.gameData, status }, liveData });
      assert.equal(game.ref.key, 'mlb.17.869914');
      game.events.forEach((event, i) => {
        assert.equal(event.seq, i + 1);
        assert.ok(typeof event.id === 'string' && typeof event.text === 'string' && typeof event.type === 'string');
        assert.ok(event.wall === null || !Number.isNaN(Date.parse(event.wall)));
        assert.ok(event.team === null || event.team === 'home' || event.team === 'away');
      });
      // Nothing that JSON cannot carry: no NaN, no Infinity, nothing undefined.
      assert.deepEqual(JSON.parse(JSON.stringify(game)), game);
    }
  }
  // What survives of the wild plate appearance: the words, and only the numbers a game could have.
  const game = await winter({ gamePk: 869914, gameData: raw.gameData, liveData: { plays: { allPlays: [wild] } } });
  assert.equal(game.situation, null);
  assert.deepEqual(game.events.map((e) => [e.id, e.type, e.text, e.wall, e.team]), [
    ['bot-2', 'half-start', 'Bottom of the 2nd', '2026-12-14T23:59:59.000Z', 'home'],
    ['0.0', 'in-play', 'In play, run(s)', '2026-12-14T23:59:59.000Z', 'home'],
    ['0', 'home-run', 'Batter homers.', null, 'home'],
    ['end', 'game-end', 'Final', null, null],
  ]);
  assert.deepEqual(game.events[1].extra, { balls: null, strikes: null, outs: 1e9, call: 'E', px: null, pz: null });
  assert.deepEqual([game.events[2].at, game.events[2].extra, game.events[2].score], [undefined, { outs: 99 }, { home: 0, away: 0 }]);
  // A ball plotted just past the chart's edge is drawn at the edge.
  wild.playEvents[0].hitData.coordinates = { coordX: 262.5, coordY: -4 };
  const edge = await winter({ gamePk: 869914, gameData: raw.gameData, liveData: { plays: { allPlays: [wild] } } });
  assert.deepEqual(edge.events[2].at, { x: 1, y: 0 });
});

test('feed text is carried as plain text: control and invisible characters out, length capped', async () => {
  const raw = load('mlb-feed-869914-live.json');
  const play = raw.liveData.plays.allPlays[8];
  play.result.description = `Gabriel\u0000 Rincones‮ Jr.\n\thomers <b onclick="x()">(3)</b> ${'x'.repeat(5000)}`;
  play.matchup.batter.fullName = `Gabriel​ Rincones\u0007 Jr.   ${'y'.repeat(300)}`;
  play.playEvents[0].details.description = '\u001b[31mBall\u001b[0m\r\n';
  raw.gameData.teams.home.name = '‮Tiburones\r\nde La Guaira';
  raw.gameData.teams.home.abbreviation = 'LAG\u0000LAGLAGLAG';
  raw.gameData.teams.home.league.name = `Liga\tVenezuela ${'z'.repeat(200)}`;
  raw.liveData.linescore.offense.batter.fullName = 'Gabriel Rincones Jr.﻿';
  const game = await winter(raw);
  const homer = byId(game, '8');
  // Markup is not the adapter's to take out: it stays what it is, text, and whatever draws it escapes it.
  assert.ok(homer.text.startsWith('Gabriel Rincones Jr. homers <b onclick="x()">(3)</b> xxx'));
  assert.equal(homer.text.length, 400);
  assert.equal(homer.player, `Gabriel Rincones Jr. ${'y'.repeat(39)}`);
  // A terminal escape goes whole: no "[31m" is left behind when the escape character is taken out.
  assert.equal(byId(game, '8.0').text, 'Ball');
  assert.equal(game.ref.home.name, 'Tiburones de La Guaira');
  assert.equal(game.ref.home.code, 'LAG LAGL');
  assert.equal(game.ref.league, `Liga Venezuela ${'z'.repeat(45)}`);
  assert.ok(game.situation?.kind === 'baseball');
  assert.equal(game.situation.batter, 'Gabriel Rincones Jr.');
  assert.doesNotMatch(JSON.stringify(game), /\\u00|\\u20|\\ufeff|\\[rnt]/);
});
