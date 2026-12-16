// A scripted adapter for tests. It plays back the reads it is given and records every call, so
// a test can prove that a request never reached a source. Its data is cut from two recorded
// games: an NHL game whose feed has no event times (PHI 4, FLA 3 after a shootout, 2026-12-14)
// and a Venezuelan league baseball game whose events carry wall-clock times.

import { NotFound } from '../src/model.ts';
import type { Adapter, AdapterGame, GameEvent, GameRef, Phase } from '../src/model.ts';

export const HOST = 'feed.example.test';
export const PUSH_HOST = 'push.example.test';
export const HOCKEY_KEY = 'fake.ice.2026020532';
export const BASEBALL_KEY = 'fake.ball.869914';

const SOURCE = { id: 'fake-feed', name: 'Fake Feed', url: 'https://example.test/' };

/** The hockey game as the board lists it while it is being played. */
export const HOCKEY: GameRef = {
  key: HOCKEY_KEY,
  sport: 'ice-hockey',
  league: 'NHL',
  start: '2026-12-15T00:00:00Z',
  phase: 'live',
  clock: '18:04',
  clockSeconds: 1084,
  clockRunning: true,
  period: '1st',
  home: { id: '4', code: 'PHI', name: 'Philadelphia Flyers', score: 0 },
  away: { id: '13', code: 'FLA', name: 'Florida Panthers', score: 0 },
  source: SOURCE,
  observed: '2026-12-15T00:10:00.000Z',
};

/** The first six events of the hockey game, then its first goal. */
export const HOCKEY_EVENTS: GameEvent[] = [
  { seq: 1, id: 'nhl-54', type: 'period-start', text: '1st period starts', period: '1st', clock: '20:00', wall: null, team: null, score: { home: 0, away: 0 } },
  { seq: 2, id: 'nhl-53', type: 'faceoff', text: 'Faceoff won by Acciari (PHI)', period: '1st', clock: '20:00', wall: null, team: 'home', player: 'Noel Acciari', score: { home: 0, away: 0 }, at: { x: 0.5, y: 0.5 } },
  { seq: 3, id: 'nhl-76', type: 'hit', text: 'FLA hit: Forsling on Ristolainen', period: '1st', clock: '19:56', wall: null, team: 'away', player: 'Gustav Forsling', score: { home: 0, away: 0 }, at: { x: 0.535, y: 0.0412 } },
  { seq: 4, id: 'nhl-73', type: 'giveaway', text: 'PHI giveaway: Benoit', period: '1st', clock: '19:00', wall: null, team: 'home', player: 'Simon Benoit', score: { home: 0, away: 0 }, at: { x: 0.05, y: 0.3588 } },
  { seq: 5, id: 'nhl-86', type: 'takeaway', text: 'PHI takeaway: Barkey', period: '1st', clock: '18:30', wall: null, team: 'home', player: 'Denver Barkey', score: { home: 0, away: 0 }, at: { x: 0.99, y: 0.4882 } },
  { seq: 6, id: 'nhl-131', type: 'hit', text: 'FLA hit: Balinskis on Knuble', period: '1st', clock: '18:04', wall: null, team: 'away', player: 'Uvis Balinskis', score: { home: 0, away: 0 }, at: { x: 0.24, y: 0.9353 } },
  { seq: 69, id: 'nhl-255', type: 'goal', text: 'PHI goal: Matvei Michkov (15), wrist. Assists: Benoit, Cates', period: '1st', clock: '04:36', wall: null, team: 'home', player: 'Matvei Michkov', score: { home: 1, away: 0 }, at: { x: 0.895, y: 0.2647 }, scoring: true },
];

/** The baseball game in the top of the first. */
export const BASEBALL: GameRef = {
  key: BASEBALL_KEY,
  sport: 'baseball',
  league: 'Liga Venezuela Beisbol Profesional',
  start: '2026-12-14T23:00:00Z',
  phase: 'live',
  clock: null,
  period: 'Top 1',
  home: { id: '698', code: 'LAG', name: 'Tiburones de La Guaira', score: 0 },
  away: { id: '696', code: 'MAG', name: 'Navegantes del Magallanes', score: 0 },
  source: SOURCE,
  observed: '2026-12-14T23:07:00.000Z',
};

/** The first five pitches of the baseball game, with the times the source stamped on them. */
export const PITCHES: GameEvent[] = [
  { seq: 5, id: 'mlb-08699146-0016-0013-000c-f08cd117d70a', type: 'pitch', text: 'Swinging Strike', period: 'Top 1', clock: null, wall: '2026-12-14T23:06:43.938Z', team: 'away', player: 'Stiven Cruz', score: { home: 0, away: 0 } },
  { seq: 6, id: 'mlb-08699146-0016-0023-000c-f08cd117d70a', type: 'pitch', text: 'Swinging Strike', period: 'Top 1', clock: null, wall: '2026-12-14T23:07:04.352Z', team: 'away', player: 'Stiven Cruz', score: { home: 0, away: 0 } },
  { seq: 7, id: 'mlb-08699146-0016-0033-000c-f08cd117d70a', type: 'pitch', text: 'Ball', period: 'Top 1', clock: null, wall: '2026-12-14T23:07:26.869Z', team: 'away', player: 'Stiven Cruz', score: { home: 0, away: 0 } },
  { seq: 8, id: 'mlb-08699146-0016-0043-000c-f08cd117d70a', type: 'pitch', text: 'Ball', period: 'Top 1', clock: null, wall: '2026-12-14T23:07:46.862Z', team: 'away', player: 'Stiven Cruz', score: { home: 0, away: 0 } },
  { seq: 9, id: 'mlb-08699146-0016-0053-000c-f08cd117d70a', type: 'pitch', text: 'Foul', period: 'Top 1', clock: null, wall: '2026-12-14T23:08:09.599Z', team: 'away', player: 'Stiven Cruz', score: { home: 0, away: 0 } },
];

/** One read of a game, as an adapter returns it. */
export function read(ref: GameRef, events: GameEvent[], over: Partial<AdapterGame> = {}): AdapterGame {
  return { ref, situation: null, events, lag: { basis: 'none', seconds: null }, pace: null, ...over };
}

export interface Fake {
  adapter: Adapter;
  /** Every call, in order: "board 2026-12-14" or "game ice 2026020532". */
  calls: string[];
  /** What board() answers, by date. A date with no entry has no games. An Error is thrown. */
  slates: Map<string, GameRef[] | Error>;
  /** What game() answers, by id, in order. The last answer repeats. An id with no entry is not found. */
  reads: Map<string, Array<AdapterGame | Error>>;
  /** Give this fake a channel, so tests can drive the room from push messages as well as polls. */
  enablePush(): void;
  reset(): void;
}

export function makeFake(): Fake {
  const fake: Fake = {
    calls: [],
    slates: new Map(),
    reads: new Map(),
    enablePush() {
      fake.adapter.push = {
        hosts: [PUSH_HOST],
        url: (id) => `https://${PUSH_HOST}/game/${id}`,
        stamp(data, id) {
          if (typeof data !== 'string') return null;
          try {
            const message = JSON.parse(data);
            return String(message.gamePk) === id && /^\d{8}_\d{6}$/.test(message.timeStamp) ? message.timeStamp : null;
          } catch { return null; }
        },
      };
    },
    reset() {
      fake.calls.length = 0;
      fake.slates.clear();
      fake.reads.clear();
      delete fake.adapter.push;
    },
    adapter: {
      id: 'fake',
      source: SOURCE,
      hosts: [HOST],
      leagues: { ice: 'NHL', ball: 'Liga Venezuela Beisbol Profesional' },
      // Both methods go through the fetcher they are handed, as a real adapter must, and stamp
      // what they return with the time the answer came in.
      async board(date, fetcher) {
        fake.calls.push(`board ${date}`);
        const { received } = await fetcher(`https://${HOST}/slate/${date}`);
        const slate = fake.slates.get(date) ?? [];
        if (slate instanceof Error) throw slate;
        return slate.map((ref) => ({ ...ref, observed: received }));
      },
      async game(league, id, fetcher, at) {
        fake.calls.push(`game ${league} ${id}${at === undefined ? '' : ` at ${at}`}`);
        const { received } = await fetcher(`https://${HOST}/game/${id}${at === undefined ? '' : `?timecode=${at}`}`);
        const script = fake.reads.get(id);
        const next = script && script.length > 1 ? script.shift() : script?.[0];
        if (next === undefined) throw new NotFound('no such game');
        if (next instanceof Error) throw next;
        return { ...next, ref: { ...next.ref, observed: received } };
      },
      cadence: (phase: Phase) => (phase === 'live' ? 3 : phase === 'break' ? 10 : phase === 'pre' ? 30 : 60),
      validId: (id) => /^\d{6,10}$/.test(id),
    },
  };
  return fake;
}

/** The fake the Worker sees when a test swaps the adapter registry for this file. */
export const fake = makeFake();
export const adapters: Record<string, Adapter> = { fake: fake.adapter };
