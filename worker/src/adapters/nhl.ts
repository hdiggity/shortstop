// The NHL adapter: the league's own web feed, read as a slate (the board) and as one game
// (its play-by-play). Source manifest: sources/us-pro-leagues/nhl-api-web.json.
//
// Everything the feed returns is untrusted. Every field is checked before it is used, a wrong type
// reads as missing, and feed text is cleaned and capped before it is carried on. The feed has no
// sentence for a play, so the text is composed here from the play's own fields.

import { NotFound, SourceDown } from '../model.ts';
import type {
  Adapter, EVENT_TYPES, Fetched, Fetcher, GameEvent, GameRef, HockeySituation, Lag, Phase, Side, SourceRef, Spot, TeamSide,
} from '../model.ts';

type HockeyType = (typeof EVENT_TYPES)['ice-hockey'][number];
type Obj = Record<string, unknown>;
type Tally = { home: number; away: number };

const HOST = 'api-web.nhle.com';
const API = `https://${HOST}/v1`;
const SOURCE: SourceRef = { id: 'nhl-api-web', name: 'NHL', url: 'https://www.nhl.com/' };
const LEAGUE = 'NHL';

const GAME_ID = /^20\d{8}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const CLOCK = /^\d{1,2}:\d{2}$/;
/** The feed's keys for types, reasons and infractions: "tip-in", "puck-in-netting". */
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Four digits: away goalie, away skaters, home skaters, home goalie. */
const SITUATION = /^[01]\d\d[01]$/;

// Lookups keyed by feed text are Maps, so a key such as "constructor" finds nothing.
// CRIT, like LIVE, is a game in play. OVER is a game that has ended and is not yet marked final;
// OFF is a final made official.
const STATES = new Map<string, Phase>([
  ['FUT', 'pre'], ['PRE', 'pre'], ['LIVE', 'live'], ['CRIT', 'live'], ['OVER', 'final'], ['FINAL', 'final'], ['OFF', 'final'],
]);
/** Schedule states of a game that is not going ahead as planned: postponed, cancelled, suspended. */
const CALLED_OFF = new Set(['PPD', 'CNCL', 'SUSP']);
/** The feed's play types as the shared hockey event types. Anything else is 'other'. */
const TYPES = new Map<string, HockeyType>([
  ['goal', 'goal'], ['shot-on-goal', 'shot'], ['missed-shot', 'miss'], ['blocked-shot', 'block'], ['hit', 'hit'],
  ['faceoff', 'faceoff'], ['penalty', 'penalty'], ['giveaway', 'giveaway'], ['takeaway', 'takeaway'],
  ['stoppage', 'stoppage'], ['period-start', 'period-start'], ['period-end', 'period-end'], ['game-end', 'game-end'],
]);
/** Shot types that read badly as "<key> shot". */
const SHOTS = new Map([
  ['backhand', 'backhand'], ['tip-in', 'tip-in'], ['deflected', 'deflection'], ['wrap-around', 'wrap-around'],
  ['poke', 'poke'], ['bat', 'batted puck'], ['between-legs', 'between-the-legs shot'],
]);
/** Abbreviations inside the feed's keys. */
const WORDS = new Map([['sog', 'shot on goal'], ['tv', 'TV'], ['chlg', 'challenge']]);

// ---- reading untrusted values

const obj = (v: unknown): Obj | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : null);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
/** A whole number of zero or more, or null. */
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
const slug = (v: unknown): string => (typeof v === 'string' && v.length <= 60 && SLUG.test(v) ? v : '');
const clockOf = (v: unknown): string | null => (typeof v === 'string' && CLOCK.test(v) ? v : null);

// Whole terminal escape sequences (CSI, OSC, then any other). They go before the control characters do,
// or taking out the escape alone would leave "[31m" behind in the text.
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[ -/]*[0-~]|\x9b[0-?]*[ -/]*[@-~]/g;

/** Feed text made safe to carry: escape sequences, invisible and control characters out, spaces collapsed, length capped. */
function clean(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  const kept = v.slice(0, max * 4).replace(ANSI, '').replace(/[\p{Cf}\p{Cs}\p{Co}\p{Cn}]+/gu, '').replace(/[\p{Cc}\p{Z}]+/gu, ' ').trim();
  return Array.from(kept).slice(0, max).join('').trim();
}

/** The default form of one of the feed's localized names ({ default, fr, ... }). */
const label = (v: unknown, max: number): string => clean(obj(v)?.default, max);

/** A feed key in words: "puck-in-netting" reads "puck in netting". */
const words = (key: string): string => key.split('-').map((word) => WORDS.get(word) ?? word).join(' ');
const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const ordinal = (n: number): string => ['1st', '2nd', '3rd'][n - 1] ?? `${n}th`;

// ---- the game as a list shows it

/** A period as shown ("2nd", "OT", "2OT", "SO") and as said ("the 2nd period"). Null when unreadable. */
function periodOf(v: unknown): { label: string; name: string } | null {
  const d = obj(v);
  const n = count(d?.number);
  if (!d || !n) return null;
  if (d.periodType === 'SO') return { label: 'SO', name: 'the shootout' };
  if (d.periodType === 'REG') return { label: ordinal(n), name: `the ${ordinal(n)} period` };
  if (d.periodType !== 'OT') return null;
  const extra = n - (count(d.maxRegulationPeriods) ?? 3);
  return extra > 1 ? { label: `${extra}OT`, name: `the ${ordinal(extra)} overtime` } : { label: 'OT', name: 'overtime' };
}

function phaseOf(game: Obj, clock: Obj | null): Phase {
  const state = STATES.get(str(game.gameState));
  if (state === 'live') return clock?.inIntermission === true ? 'break' : 'live';
  if (state === 'final') return 'final';
  if (CALLED_OFF.has(str(game.gameScheduleState))) return 'postponed';
  return state ?? 'unknown';
}

/** The scheduled start as ISO UTC, or null when the feed's value is not a timestamp. */
function startOf(v: unknown): string | null {
  const ms = typeof v === 'string' && ISO_TIME.test(v) ? Date.parse(v) : NaN;
  return Number.isNaN(ms) ? null : new Date(ms).toISOString().replace('.000Z', 'Z');
}

/**
 * One side of a game. The play-by-play gives a place and a common name; the slate gives only one
 * short name. No logo and no colour: the feed's images are not ours to link, and it sends no colour.
 */
function teamOf(v: unknown, scored: boolean): TeamSide | null {
  const t = obj(v);
  const id = count(t?.id);
  const code = clean(t?.abbrev, 8);
  if (!t || id === null || !code) return null;
  const name = [label(t.placeName, 40), label(t.commonName, 40)].filter(Boolean).join(' ') || label(t.name, 40) || code;
  return { id: String(id), code, name, score: scored ? count(t.score) : null };
}

/** A slate row or a play-by-play root as a GameRef. Null when it is not a readable game. */
function refOf(v: unknown, observed: string): GameRef | null {
  const game = obj(v);
  if (!game) return null;
  const id = count(game.id);
  const start = startOf(game.startTimeUTC);
  const clock = obj(game.clock);
  const phase = phaseOf(game, clock);
  // A score, a period and a clock are facts about play. Before the first faceoff the play-by-play
  // already shows 0-0 and a full first-period clock, and the slate shows neither: a game that is not
  // being played and has not ended gets none of the three from either.
  const started = phase === 'live' || phase === 'break' || phase === 'final';
  const home = teamOf(game.homeTeam, started);
  const away = teamOf(game.awayTeam, started);
  if (id === null || !GAME_ID.test(String(id)) || !start || !home || !away) return null;
  const period = started ? periodOf(game.periodDescriptor)?.label ?? null : null;
  // The clock is time left in a period. A shootout is not timed, so the feed's 00:00 there is not a
  // clock, and in an intermission the feed's clock block is not a period's: neither gets one.
  const timed = (phase === 'live' || phase === 'final') && period !== 'SO';
  return {
    key: `nhl.nhl.${id}`,
    sport: 'ice-hockey',
    league: LEAGUE,
    start,
    phase,
    clock: timed ? clockOf(clock?.timeRemaining) : null,
    clockSeconds: timed ? count(clock?.secondsRemaining) : null,
    clockRunning: timed && phase !== 'final' && clock?.running === true,
    // In an intermission the feed's clock block counts the break down instead (by its convention; no
    // intermission has been recorded). That is passed on as the break's own time, never as the game clock.
    ...(phase === 'break' ? { breakSeconds: count(clock?.secondsRemaining) } : {}),
    period,
    home,
    away,
    source: SOURCE,
    observed,
  };
}

// ---- plays

/** Plays that can be ordered and named: a whole-number sortOrder and eventId and a type key. In sortOrder. */
function playsOf(v: unknown): Obj[] {
  const plays: Obj[] = [];
  if (Array.isArray(v)) {
    for (const item of v) {
      const play = obj(item);
      if (play && count(play.sortOrder) !== null && count(play.eventId) !== null && slug(play.typeDescKey)) plays.push(play);
    }
  }
  return plays.sort((a, b) => Number(a.sortOrder) - Number(b.sortOrder));
}

/** Player names by id. Plays carry ids only; the names are in the game's roster. */
function rosterOf(v: unknown): Map<number, string> {
  const names = new Map<number, string>();
  if (Array.isArray(v)) {
    for (const item of v) {
      const spot = obj(item);
      const id = count(spot?.playerId);
      const name = spot ? [label(spot.firstName, 30), label(spot.lastName, 30)].filter(Boolean).join(' ') : '';
      if (id !== null && name) names.set(id, name);
    }
  }
  return names;
}

/**
 * Rink feet (x -100..100, y -42.5..42.5) as a Spot. Teams change ends every period, so the feed's
 * homeTeamDefendingSide decides the turn that keeps home attacking toward x = 1.
 */
function spotOf(d: Obj, defending: unknown): Spot | null {
  const { xCoord: x, yCoord: y } = d;
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (defending !== 'left' && defending !== 'right') return null;
  const unit = (n: number): number => Math.round(Math.min(1, Math.max(0, n)) * 1000) / 1000;
  return defending === 'right'
    ? { x: unit((100 - x) / 200), y: unit((42.5 - y) / 85) }
    : { x: unit((x + 100) / 200), y: unit((y + 42.5) / 85) };
}

/** Skaters on the ice and whether each goalie is in net, from a play's situation code. */
function onIce(v: unknown): { home: number; away: number; homeGoalie: boolean; awayGoalie: boolean } | null {
  if (typeof v !== 'string' || !SITUATION.test(v)) return null;
  return { awayGoalie: v[0] === '1', away: Number(v[1]), home: Number(v[2]), homeGoalie: v[3] === '1' };
}

/** One play in plain English, and its main player. `name` reads a player from one of the play's id fields. */
function tell(
  kind: string, d: Obj, name: (field: string) => string, code: string, period: { label: string; name: string } | null,
): { text: string; player: string } {
  const by = (who: string): string => (who ? ` by ${who}` : '');
  const key = slug(d.shotType);
  const shot = key ? SHOTS.get(key) ?? `${words(key)} shot` : '';
  // A shootout attempt is not a shot or a goal in the game's totals, so its text says what it is.
  const so = period?.label === 'SO' ? 'Shootout: ' : '';
  switch (kind) {
    case 'goal': {
      const scorer = name('scoringPlayerId');
      const assists = [name('assist1PlayerId'), name('assist2PlayerId')].filter(Boolean).join(' and ');
      const start = scorer ? `${scorer} scores` : code ? `Goal for ${code}` : 'Goal';
      return { text: so + start + (shot ? ` on a ${shot}` : '') + (assists ? `, assisted by ${assists}` : ''), player: scorer };
    }
    case 'shot-on-goal': {
      const shooter = name('shootingPlayerId');
      const goalie = name('goalieInNetId');
      return { text: so + capital(shot || 'shot') + by(shooter) + (goalie ? `, saved by ${goalie}` : ' on goal'), player: shooter };
    }
    case 'missed-shot': {
      const shooter = name('shootingPlayerId');
      const why = words(slug(d.reason));
      return { text: `${so}Missed ${shot || 'shot'}${by(shooter)}${why ? `, ${why}` : ''}`, player: shooter };
    }
    case 'blocked-shot': {
      const shooter = name('shootingPlayerId');
      const mate = d.reason === 'teammate-blocked' ? ' (teammate)' : '';
      return { text: `Shot${by(shooter)} blocked${by(name('blockingPlayerId'))}${mate}`, player: shooter };
    }
    case 'hit': {
      const hitter = name('hittingPlayerId');
      const hit = name('hitteePlayerId');
      return { text: `Hit${by(hitter)}${hit ? ` on ${hit}` : ''}`, player: hitter };
    }
    case 'faceoff': {
      const winner = name('winningPlayerId');
      const loser = name('losingPlayerId');
      return { text: winner ? `Faceoff won by ${winner}${loser ? ` against ${loser}` : ''}` : 'Faceoff', player: winner };
    }
    case 'giveaway':
    case 'takeaway':
      return { text: capital(kind) + by(name('playerId')), player: name('playerId') };
    case 'penalty': {
      const who = name('committedByPlayerId');
      const minutes = count(d.duration);
      const drawn = name('drawnByPlayerId');
      const detail = [words(slug(d.descKey)), minutes ? `${minutes} minutes` : '', drawn ? `drawn by ${drawn}` : '']
        .filter(Boolean)
        .join(', ');
      // With no player named, the penalty is on the team.
      const on = who || code;
      return { text: `Penalty${on ? ` on ${on}` : ''}${detail ? `: ${detail}` : ''}`, player: who };
    }
    case 'stoppage': {
      const why = [...new Set([words(slug(d.reason)), words(slug(d.secondaryReason))])].filter(Boolean).join(', ');
      return { text: why ? `Stoppage: ${why}` : 'Stoppage', player: '' };
    }
    case 'period-start':
      return { text: period ? `Start of ${period.name}` : 'Period start', player: '' };
    case 'period-end':
      return { text: period ? `End of ${period.name}` : 'Period end', player: '' };
    case 'game-end':
      return { text: 'End of game', player: '' };
    default:
      // A type with no sentence here (a delayed penalty, the end of a shootout): its own key, in words.
      return { text: capital(words(kind)) + (code ? `, ${code}` : ''), player: '' };
  }
}

/** Every play as an event, with the league's shots-on-goal count and the newest on-ice situation. */
function eventsOf(root: Obj, ref: GameRef): { events: GameEvent[]; shots: Tally; ice: ReturnType<typeof onIce> } {
  const names = rosterOf(root.rosterSpots);
  const sides = new Map<number, Side>([[Number(ref.home.id), 'home'], [Number(ref.away.id), 'away']]);
  const events: GameEvent[] = [];
  const shots: Tally = { home: 0, away: 0 };
  let score: Tally = { home: 0, away: 0 };
  let ice: ReturnType<typeof onIce> = null;

  for (const play of playsOf(root.plays)) {
    const kind = slug(play.typeDescKey);
    const type: HockeyType = TYPES.get(kind) ?? 'other';
    const d = obj(play.details) ?? {};
    const period = periodOf(play.periodDescriptor);
    const shootout = period?.label === 'SO';
    const team = sides.get(count(d.eventOwnerTeamId) ?? -1) ?? null;
    const here = onIce(play.situationCode);
    if (here) ice = here;

    if (type === 'goal') {
      // The feed's own running score. It does not move on a shootout goal.
      const home = count(d.homeScore);
      const away = count(d.awayScore);
      if (home !== null && away !== null) score = { home, away };
    }
    // A shootout win adds a goal that no play carries, so the game ends on the feed's team totals.
    if (type === 'game-end' && ref.home.score !== null && ref.away.score !== null) {
      score = { home: ref.home.score, away: ref.away.score };
    }
    // Shots on goal as the league counts them: saves and goals, never a shootout attempt.
    if ((type === 'shot' || type === 'goal') && team && !shootout) shots[team] += 1;

    const told = tell(kind, d, (field) => names.get(count(d[field]) ?? -1) ?? '', team ? ref[team].code : '', period);
    const event: GameEvent = {
      seq: events.length + 1,
      id: String(play.eventId),
      type,
      text: told.text,
      period: period?.label ?? null,
      clock: shootout ? null : clockOf(play.timeRemaining),
      wall: null, // the feed stamps no play with the time of day
      team,
      score: { ...score },
    };
    if (told.player) event.player = told.player;
    const at = spotOf(d, play.homeTeamDefendingSide);
    if (at) event.at = at;
    if (type === 'goal') event.scoring = true;

    const extra: Record<string, string | number> = {};
    const shotType = slug(d.shotType);
    if (shotType && (type === 'goal' || type === 'shot' || type === 'miss')) extra.shotType = shotType;
    // Skaters at the goal, home v away, so a reader can tell a power-play goal.
    if (type === 'goal' && here && !shootout) extra.strength = `${here.home}v${here.away}`;
    const minutes = count(d.duration);
    if (type === 'penalty' && minutes !== null) extra.minutes = minutes;
    if (Object.keys(extra).length > 0) event.extra = extra;

    events.push(event);
  }
  return { events, shots, ice };
}

function situationOf(ice: ReturnType<typeof onIce>, shots: Tally): HockeySituation {
  if (!ice) return { kind: 'ice-hockey', strength: null, powerPlay: null, shots, emptyNet: null };
  // A side that has pulled its goalie skates one extra, which is not a power play: compare without it.
  const home = ice.home - (ice.homeGoalie ? 0 : 1);
  const away = ice.away - (ice.awayGoalie ? 0 : 1);
  return {
    kind: 'ice-hockey',
    strength: `${ice.home}v${ice.away}`,
    powerPlay: home > away ? 'home' : away > home ? 'away' : null,
    shots,
    // The side whose own net is empty. The shape cannot say "both", so that reads as neither.
    emptyNet: ice.homeGoalie === ice.awayGoalie ? null : ice.homeGoalie ? 'away' : 'home',
  };
}

// ---- reading the source

/** One read. The fetcher's own NotFound and SourceDown pass through; any other failure is the source being down. */
async function read(fetcher: Fetcher, url: string): Promise<Fetched> {
  try {
    return await fetcher(url);
  } catch (err) {
    if (err instanceof NotFound || err instanceof SourceDown) throw err;
    throw new SourceDown('the NHL feed did not answer');
  }
}

const seconds = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/** The feed stamps no play with a time; the only age it gives is its cache's Age for the whole answer. */
function lagOf(got: Fetched): Lag {
  const age = seconds(got.age);
  return age === null ? { basis: 'none', seconds: null } : { basis: 'source-stamp', seconds: age };
}

const validId = (gameId: string): boolean => typeof gameId === 'string' && GAME_ID.test(gameId);

/** A real calendar day, written YYYY-MM-DD. The 30th of February parses as a date in March, so it is read back. */
function validDate(date: string): boolean {
  if (typeof date !== 'string' || !DATE.test(date)) return false;
  const ms = Date.parse(`${date}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(date);
}

export const nhl: Adapter = {
  id: 'nhl',
  source: SOURCE,
  hosts: [HOST],
  leagues: { nhl: LEAGUE },

  /** The league's slate for its own game day, which runs past midnight UTC. */
  async board(date, fetcher) {
    if (!validDate(date)) throw new NotFound('no such date');
    const got = await read(fetcher, `${API}/score/${date}`);
    const games = obj(got.data)?.games;
    if (!Array.isArray(games)) throw new SourceDown('the NHL slate could not be read');
    const refs: GameRef[] = [];
    for (const game of games) {
      const ref = refOf(game, got.received);
      if (ref) refs.push(ref);
    }
    return refs;
  },

  async game(league, gameId, fetcher) {
    if (league !== 'nhl' || !validId(gameId)) throw new NotFound('no such game');
    const got = await read(fetcher, `${API}/gamecenter/${gameId}/play-by-play`);
    const root = obj(got.data);
    const ref = refOf(root, got.received);
    // An answer that is not this game is a failed read, not a different game to show.
    if (!root || !ref || ref.key !== `nhl.nhl.${gameId}`) throw new SourceDown('the NHL game could not be read');
    const { events, shots, ice } = eventsOf(root, ref);
    const playing = ref.phase === 'live' || ref.phase === 'break';
    return {
      ref,
      // Strength describes play in progress: none once the game is over, and none in a shootout.
      situation: playing || ref.phase === 'final' ? situationOf(playing && ref.period !== 'SO' ? ice : null, shots) : null,
      events,
      lag: lagOf(got),
      pace: seconds(got.maxAge),
    };
  },

  cadence: (phase) => (phase === 'live' ? 3 : phase === 'break' ? 10 : phase === 'pre' ? 30 : 300),
  validId,
};
