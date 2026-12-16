// The baseball adapter: the MLB Stats API, read as a slate (the board: the majors, the minors and the
// winter leagues in one request) and as one game (its live feed). Source manifest:
// sources/us-pro-leagues/mlb-stats-api.json.
//
// Everything the feed returns is untrusted. Every field is checked before it is used, a wrong type
// reads as missing, and feed text is cleaned and capped before it is carried on. Both reads name the
// fields they want (the feed's fields= filter), so little else is sent.
//
// A game's events, in the feed's order: each half-inning's start, every pitch, what happens between
// pitches (a steal, a substitution, a mound visit), each plate appearance's result, and the game's
// end. What an event's extra carries:
//   a pitch    balls, strikes and outs after it, call (the feed's call code: "C", "B", "X"), pitchType
//              and mph when the feed has them, px and pz in feet (null when unknown), and
//              pxEstimated: true when px and pz were worked out from a plotted point.
//   an action  balls, strikes and outs after it.
//   a result   outs after it, and trajectory, hardness, exitSpeed (mph), launchAngle (degrees) and
//              distance (feet) when the feed has them.
// A wall time is the moment the feed stamps on the event. On a tracked game that is the pitch itself.
// Where a scorer enters the game by hand it is the entry, and some leagues stamp no pitch at all.

import { NotFound, SourceDown } from '../model.ts';
import { PUSH_HOSTS } from '../push-refusals.ts';
import type {
  Adapter, BaseballSituation, EVENT_TYPES, Fetched, Fetcher, GameEvent, GameRef, Phase, Side, SourceRef, Spot, TeamSide,
} from '../model.ts';

type BaseballType = (typeof EVENT_TYPES)['baseball'][number];
type Obj = Record<string, unknown>;
type Tally = { home: number; away: number };
type Extra = NonNullable<GameEvent['extra']>;

const HOST = 'statsapi.mlb.com';
const API = `https://${HOST}/api`;
// The channel Gameday itself listens on: one message per change to a game, naming the feed's stamp for it.
const PUSH_HOST = PUSH_HOSTS[0];
// The feed's stamps: YYYYMMDD_HHMMSS in UTC, so a later one sorts after an earlier one as text.
const STAMP = /^\d{8}_\d{6}$/;
const PUSH_MESSAGE_MAX = 16_384;
const SOURCE: SourceRef = { id: 'mlb-stats-api', name: 'MLB Stats API', url: 'https://www.mlb.com/' };

/**
 * The feed's sport ids served here, each a level of the game, with the level's name. The id is the
 * league segment of a key. A game is shown under its competition's own name (see leagueOf).
 */
const LEVELS = new Map([
  ['1', 'MLB'], ['11', 'Triple-A'], ['12', 'Double-A'], ['13', 'High-A'], ['14', 'Single-A'], ['16', 'Rookie'], ['17', 'Winter Leagues'],
]);
const MAJORS = '1';

/**
 * The fields= list for the slate. The filter takes bare key names: a key comes back when its name is
 * listed and so is every key above it. One request carries every level: 117 games across six of them
 * on 2026-07-10, in 66 kB.
 */
const SLATE_FIELDS =
  'dates,games,gamePk,gameDate,status,abstractGameState,detailedState,reason,teams,home,away,score,team,id,name,abbreviation,' +
  'sport,league,linescore,currentInning,inningState,isTopInning';

/**
 * The fields= list for one game: the smallest that still returns everything read below, 66 names.
 * It cuts a finished game from about 860 kB to about 130 kB. Take any name out and a value this file
 * reads is gone. The two "coordinates" maps come back whole whatever is listed, so their keys are
 * not named; on a game with pitch tracking they are most of what is left.
 */
const GAME_FIELDS =
  'gamePk,metaData,wait,timeStamp,gameData,datetime,dateTime,status,abstractGameState,detailedState,reason,teams,home,away,id,name,abbreviation,' +
  'sport,league,liveData,linescore,currentInning,inningState,isTopInning,innings,runs,balls,strikes,outs,offense,defense,batter,pitcher,' +
  'fullName,first,second,third,plays,allPlays,about,inning,startTime,isComplete,playEndTime,result,eventType,description,awayScore,' +
  'homeScore,matchup,count,playEvents,type,details,code,isInPlay,pitchData,startSpeed,strikeZoneTop,strikeZoneBottom,coordinates,' +
  'hitData,trajectory,hardness,launchSpeed,launchAngle,totalDistance';

/** A game id as it goes into a URL: five to seven digits, written the one way a number is. */
const GAME_ID = /^[1-9]\d{4,6}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
/** The feed's keys for how a ball was hit: "fly_ball", "hard". */
const SLUG = /^[a-z]+(?:_[a-z]+)*$/;

// The feed's detailed states, by how they begin. Some carry a reason after a colon: "Delayed: Rain".
const CALLED_OFF = /^(?:postponed|suspended|cancell?ed)/i;
const OVER = /^(?:final|game over|completed early)/i;
const NOT_STARTED = /^(?:scheduled|pre-game|warmup|delayed start)/i;
const DELAYED = /^delayed/i;

const HITS = new Set(['single', 'double', 'triple']);
/** Entries made by the side in the field. Every other entry belongs to the side at bat. */
const IN_THE_FIELD = new Set(['pitching_substitution', 'defensive_substitution', 'defensive_switch', 'mound_visit']);
/** Entries that belong to neither side, or to one the feed does not name. */
const NO_SIDE = new Set(['game_advisory', 'ejection']);

const TEXT = 400;
const NAME = 60;
// Far more than a game holds: what a broken answer may cost is bounded.
const MAX_PLAYS = 600;
const MAX_STEPS = 80;
const MAX_INNINGS = 60;

// ---- reading untrusted values

const obj = (v: unknown): Obj | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
/** A whole number of zero or more, or null. */
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
/** A measurement inside the range it can believably have, or null. */
const within = (v: unknown, low: number, high: number): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= low && v <= high ? v : null;
const slug = (v: unknown): string => (typeof v === 'string' && v.length <= 24 && SLUG.test(v) ? v : '');

// Whole terminal escape sequences (CSI, OSC, then any other). They go before the control characters do,
// or taking out the escape alone would leave "[31m" behind in the text.
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[ -/]*[0-~]|\x9b[0-?]*[ -/]*[@-~]/g;

/** Feed text made safe to carry: escape sequences, invisible and control characters out, spaces collapsed, length capped. */
function clean(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  const kept = v.slice(0, max * 4).replace(ANSI, '').replace(/[\p{Cf}\p{Cs}\p{Co}\p{Cn}]+/gu, '').replace(/[\p{Cc}\p{Z}]+/gu, ' ').trim();
  return Array.from(kept).slice(0, max).join('').trim();
}

/** A feed timestamp as ISO UTC with milliseconds, or null. One width, so the strings sort in time order. */
function timeOf(v: unknown): string | null {
  const ms = typeof v === 'string' && ISO_TIME.test(v) ? Date.parse(v) : NaN;
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function ordinal(n: number): string {
  const teens = n % 100 >= 11 && n % 100 <= 13;
  return `${n}${teens ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
}

// ---- where a pitch crossed the plate
//
// A tracked pitch carries pX and pZ: feet from the middle of the plate (catcher's view) and feet above
// the ground. They are used as they are. An untracked pitch carries only x and y, the point where the
// feed's picture of the zone shows it, and px = a*x + b, pz = c*y + d turns that point into feet.
// The constants were measured, not remembered, and the picture is not the same in every league.
//
//   MLB: least squares over the 312 pitches of game 823927 (2026-07-10, regular season) that carry both
//   positions and agree. Worst error 0.0002 ft either way. Two more pitches of that game are plotted
//   over a foot from where they were tracked; with them in, the RMS error is 0.14 ft across and
//   0.07 ft up. The picture is 38.118 units to the foot across and 27 up, the plate's middle at x = 117.
//
//   The Venezuelan league (game 869914, 2026-12-14) is not tracked, so there is nothing to fit against,
//   and MLB's constants put its called strikes about 0.9 ft high. With MLB's two scales kept, the
//   offsets here are the middle of the range that best agrees with the umpire: 144 of that game's 149
//   taken pitches land on the side of the zone's edge he called, against 118 with MLB's offsets.
//   A scorer's click is not a measurement: these are good to a few inches at best.
//
// Any other league's untracked pitches get no position. A Dominican Summer League game (849167) is
// plotted on another picture again, and a guessed frame would draw every pitch in the wrong place.

interface Frame { a: number; b: number; c: number; d: number }
const MLB_FRAME: Frame = { a: -0.0262344, b: 3.06942, c: -0.0370369, d: 8.84369 };
const LVBP_FRAME: Frame = { ...MLB_FRAME, b: 2.84774, d: 7.84812 };
/** By the home team's league id: 103 and 104 are the American and National Leagues, 135 the Venezuelan league. */
const FRAMES = new Map<number, Frame>([[103, MLB_FRAME], [104, MLB_FRAME], [135, LVBP_FRAME]]);

/** Feet to three places, or null for a value no pitch could have. */
const feet = (v: unknown): number | null => {
  const n = within(v, -30, 30);
  return n === null ? null : Math.round(n * 1000) / 1000 + 0; // + 0 turns -0 into 0
};

function locate(v: unknown, frame: Frame | undefined): { px: number | null; pz: number | null; estimated: boolean } {
  const c = obj(v);
  const px = feet(c?.pX);
  const pz = feet(c?.pZ);
  if (px !== null && pz !== null) return { px, pz, estimated: false };
  const x = within(c?.x, -1000, 1000);
  const y = within(c?.y, -1000, 1000);
  const ex = frame && x !== null ? feet(frame.a * x + frame.b) : null;
  const ez = frame && y !== null ? feet(frame.c * y + frame.d) : null;
  return ex !== null && ez !== null ? { px: ex, pz: ez, estimated: true } : { px: null, pz: null, estimated: false };
}

function zoneOf(pitchData: Obj | null): BaseballSituation['zone'] {
  const top = within(pitchData?.strikeZoneTop, 0, 10);
  const bottom = within(pitchData?.strikeZoneBottom, 0, 10);
  return top !== null && bottom !== null && top > bottom ? { top, bottom } : null;
}

/** Where a batted ball went. The feed's spray chart is 250 units square, home plate low in the middle. */
function spotOf(v: unknown): Spot | null {
  const c = obj(v);
  const x = within(c?.coordX, -1000, 1000);
  const y = within(c?.coordY, -1000, 1000);
  if (x === null || y === null) return null;
  const unit = (n: number): number => Math.min(1, Math.max(0, Math.round(n * 40) / 10000));
  return { x: unit(x), y: unit(y) };
}

// ---- the game as a list shows it

/** The feed's own words for a status, with its reason when that is given apart: "Postponed: Rain". */
function labelOf(status: Obj | null): string {
  const detail = clean(status?.detailedState, 40);
  const reason = clean(status?.reason, 30);
  return detail && reason && !detail.toLowerCase().includes(reason.toLowerCase()) ? `${detail}: ${reason}` : detail;
}

/**
 * The half the line score is in. Between halves it is the one just played: the feed calls the gap
 * after a top "Middle" and after a bottom "End".
 */
function halfOf(line: Obj | null): 'top' | 'bottom' {
  const state = str(line?.inningState);
  if (state === 'Top' || state === 'Middle') return 'top';
  if (state === 'Bottom' || state === 'End') return 'bottom';
  return line?.isTopInning === false ? 'bottom' : 'top';
}

function phaseOf(status: Obj | null, line: Obj | null): Phase {
  const state = str(status?.abstractGameState);
  const detail = clean(status?.detailedState, 40);
  // A postponed game is "Final" in the feed's broad state, so the detail is read first.
  if (CALLED_OFF.test(detail)) return 'postponed';
  if (state === 'Final' || OVER.test(detail)) return 'final';
  // Warmup is "Live" in the broad state, well before the first pitch.
  if (state === 'Preview' || NOT_STARTED.test(detail)) return 'pre';
  if (state !== 'Live') return 'unknown';
  // A delay is still the game in progress; the period names it.
  if (DELAYED.test(detail)) return 'live';
  const between = line?.inningState === 'Middle' || line?.inningState === 'End' || (count(line?.outs) ?? 0) >= 3;
  return between ? 'break' : 'live';
}

/** "Top 7" and "Bot 7" in play, "Mid 7" and "End 7" between halves, "Final" or "Final/10", or the delay's own name. */
function periodOf(phase: Phase, status: Obj | null, line: Obj | null): string | null {
  const label = labelOf(status);
  if (phase === 'postponed' || DELAYED.test(label)) return label || null;
  const inning = within(count(line?.currentInning), 1, 99);
  if (phase === 'final') return inning && inning !== 9 ? `Final/${inning}` : 'Final';
  if (!inning || (phase !== 'live' && phase !== 'break')) return null;
  const top = halfOf(line) === 'top';
  if (phase === 'break') return `${top ? 'Mid' : 'End'} ${inning}`;
  return `${top ? 'Top' : 'Bot'} ${inning}`;
}

/**
 * Where a game belongs. Its level (the feed's sport id) is the league segment of its key, and the
 * name shown is the competition's own: the majors are "MLB", and below them the feed names each league.
 */
function leagueOf(home: Obj | null, away: Obj | null): { key: string; name: string } | null {
  const level = [home, away].map((team) => String(count(obj(team?.sport)?.id) ?? '')).find((id) => LEVELS.has(id));
  if (!level) return null;
  const own = level === MAJORS ? '' : clean(obj(home?.league)?.name, NAME);
  return { key: level, name: own || (LEVELS.get(level) ?? '') };
}

/** One side of a game. No logo and no colour: the feed's images are not ours to link, and it sends no colour. */
function teamOf(team: Obj | null, score: number | null): TeamSide | null {
  const id = count(team?.id);
  const name = clean(team?.name, NAME);
  if (!team || id === null || !name) return null;
  return { id: String(id), code: clean(team.abbreviation, 8), name, score };
}

/** What both reads give about a game, each from its own place in the answer. */
interface Row {
  id: unknown;
  start: unknown;
  status: unknown;
  home: unknown;
  away: unknown;
  homeRuns: unknown;
  awayRuns: unknown;
  line: unknown;
}

/** A game as a GameRef. Null when it is not a readable game at a level served here. */
function refOf(row: Row, observed: string): GameRef | null {
  const id = count(row.id);
  const start = timeOf(row.start)?.replace('.000Z', 'Z');
  const status = obj(row.status);
  const line = obj(row.line);
  const phase = phaseOf(status, line);
  const league = leagueOf(obj(row.home), obj(row.away));
  // During warmup the feed already shows 0-0: a game that has not started gets no score.
  const home = teamOf(obj(row.home), phase === 'pre' ? null : count(row.homeRuns));
  const away = teamOf(obj(row.away), phase === 'pre' ? null : count(row.awayRuns));
  if (id === null || !GAME_ID.test(String(id)) || !start || !league || !home || !away) return null;
  return {
    key: `mlb.${league.key}.${id}`,
    sport: 'baseball',
    league: league.name,
    start,
    phase,
    clock: null,
    period: periodOf(phase, status, line),
    home,
    away,
    source: SOURCE,
    observed,
  };
}

// ---- plays

/** The shared event type for one of the feed's event keys, given whether an out or a run came with it. */
function typeOf(key: string, out: boolean, run: boolean): BaseballType {
  if (key === 'home_run') return 'home-run';
  if (HITS.has(key)) return 'hit';
  if (key.startsWith('strikeout')) return 'strikeout';
  if (key === 'walk' || key === 'intent_walk') return 'walk';
  if (key.startsWith('stolen_base')) return 'steal';
  if (key.endsWith('_substitution') || key.endsWith('_switch')) return 'substitution';
  return out ? 'out' : run ? 'run' : 'other';
}

function sideOf(key: string, batting: Side | null): Side | null {
  if (!batting || NO_SIDE.has(key)) return null;
  const fielding: Side = batting === 'home' ? 'away' : 'home';
  return IN_THE_FIELD.has(key) ? fielding : batting;
}

function tallyOf(v: Obj | null): Tally | null {
  const home = count(v?.homeScore);
  const away = count(v?.awayScore);
  return home === null || away === null ? null : { home, away };
}

/** A status notice ("Status Change - Warmup"): the feed files it under whichever plate appearance is next. */
const isNotice = (step: Obj | null | undefined): boolean => step?.type === 'action' && obj(step.details)?.eventType === 'game_advisory';

interface Told {
  events: GameEvent[];
  /** The newest pitch, and the strike zone it was thrown to. */
  lastPitch: BaseballSituation['lastPitch'];
  zone: BaseballSituation['zone'];
  /** True while the newest plate appearance is still going. Only then is the feed's count a count. */
  open: boolean;
  /** The half the newest event belongs to. */
  period: string | null;
}

/**
 * Every event so far. Ids are the feed's own positions: "8" is the ninth plate appearance, "8.4" its
 * fifth entry, "top-3" a half-inning's start.
 */
function eventsOf(plays: unknown[], frame: Frame | undefined): Told {
  const told: Told = { events: [], lastPitch: null, zone: null, open: false, period: null };
  /** The newest wall time told so far. */
  let newest = '';
  const add = ({ id, type, text, period, wall, team, ...rest }: Omit<GameEvent, 'seq' | 'clock'>): void => {
    told.events.push({ seq: told.events.length + 1, id, type, text, period, clock: null, wall, team, ...rest });
    if (wall && wall > newest) newest = wall;
  };
  let tally: Tally = { home: 0, away: 0 };
  let outs = 0;
  let half = '';
  let batting: Side | null = null;

  for (const [i, entry] of plays.slice(0, MAX_PLAYS).entries()) {
    const play = obj(entry);
    if (!play) continue;
    const about = obj(play.about);
    const steps = list(play.playEvents).slice(0, MAX_STEPS).map(obj);
    const complete = about?.isComplete === true;
    const batter = clean(obj(obj(play.matchup)?.batter)?.fullName, NAME);
    const who = batter ? { player: batter } : {};
    told.open = !complete;

    /** One entry of a plate appearance: a pitch, or something that happened between pitches. */
    const tell = (step: Obj | null, j: number): void => {
      const details = obj(step?.details);
      if (!step || !details) return;
      const now = obj(step.count);
      const nowOuts = count(now?.outs);
      const extra: Extra = { balls: count(now?.balls), strikes: count(now?.strikes), outs: nowOuts };
      const text = clean(details.description, TEXT);
      const base = { id: `${i}.${j}`, text, period: told.period, wall: timeOf(step.startTime) };

      if (step.type === 'pitch') {
        const data = obj(step.pitchData);
        const spot = locate(data?.coordinates, frame);
        const kind = clean(obj(details.type)?.description, 30);
        const mph = within(data?.startSpeed, 1, 199);
        extra.call = clean(details.code, 4) || null;
        if (kind) extra.pitchType = kind;
        if (mph !== null) extra.mph = mph;
        extra.px = spot.px;
        extra.pz = spot.pz;
        if (spot.estimated) extra.pxEstimated = true;
        add({ ...base, type: details.isInPlay === true ? 'in-play' : 'pitch', team: batting, ...who, extra });
        told.lastPitch = { px: spot.px, pz: spot.pz, type: kind || null, mph, call: text || null };
        told.zone = zoneOf(data);
      } else {
        const key = str(details.eventType);
        const after = tallyOf(details);
        const scored = after !== null && (after.home > tally.home || after.away > tally.away) ? after : null;
        const out = nowOuts !== null && nowOuts > outs;
        // An entry without words (the feed leaves some "no pitch" marks blank) has nothing to carry.
        if (text) {
          add({ ...base, type: typeOf(key, out, scored !== null), team: sideOf(key, batting), ...(scored ? { score: scored, scoring: true } : {}), extra });
        }
        if (after) tally = after;
      }
      if (nowOuts !== null) outs = nowOuts;
    };

    const inning = within(count(about?.inning), 1, 99);
    const top = about?.isTopInning;
    const name = inning && typeof top === 'boolean' ? `${top ? 'top' : 'bot'}-${inning}` : half;
    // A half's first plate appearance can open with status notices entered before the half began (the
    // pre-game ones come more than an hour before the first pitch). They stay ahead of its start.
    let lead = 0;
    if (name !== half) while (isNotice(steps[lead])) lead++;
    for (let j = 0; j < lead; j++) tell(steps[j], j);
    // The half has begun once something other than a notice is in it.
    if (inning && name !== half && (lead < steps.length || complete)) {
      half = name;
      outs = 0;
      batting = top ? 'away' : 'home';
      told.period = `${top ? 'Top' : 'Bot'} ${inning}`;
      // The plate appearance's own start, or its first entry's when that is earlier (a pitching change
      // can come first). Some scorers stamp a game's first plate appearance with the pre-game notice's
      // time: a start that would run behind what was already told is not believed.
      const began = [timeOf(about?.startTime), timeOf(steps[lead]?.startTime)].filter((time) => time !== null && time >= newest).sort()[0] ?? null;
      add({ id: name, type: 'half-start', text: `${top ? 'Top' : 'Bottom'} of the ${ordinal(inning)}`, period: told.period, wall: began, team: batting });
    }
    for (let j = lead; j < steps.length; j++) tell(steps[j], j);

    // The result exists once the plate appearance is complete. Before that the feed can hold a
    // placeholder there (during warmup, the status notice itself).
    if (!complete) continue;
    const result = obj(play.result);
    const key = str(result?.eventType);
    const after = tallyOf(result);
    const scored = after !== null && (after.home > tally.home || after.away > tally.away);
    const endOuts = count(obj(play.count)?.outs);
    const out = endOuts !== null && endOuts > outs;
    if (after) tally = after;
    if (endOuts !== null) outs = endOuts;
    const hit = obj(steps.findLast((step) => obj(step?.hitData) !== null)?.hitData);
    const at = spotOf(hit?.coordinates);
    const extra: Extra = { outs: endOuts };
    const trajectory = slug(hit?.trajectory);
    const hardness = slug(hit?.hardness);
    const exitSpeed = within(hit?.launchSpeed, 1, 199);
    const launchAngle = within(hit?.launchAngle, -90, 90);
    const distance = within(hit?.totalDistance, 0, 999);
    if (trajectory) extra.trajectory = trajectory;
    if (hardness) extra.hardness = hardness;
    if (exitSpeed !== null) extra.exitSpeed = exitSpeed;
    if (launchAngle !== null) extra.launchAngle = launchAngle;
    if (distance !== null) extra.distance = distance;
    add({
      id: String(i),
      type: typeOf(key, out, scored),
      text: clean(result?.description, TEXT),
      period: told.period,
      wall: timeOf(play.playEndTime),
      team: batting,
      ...who,
      score: { ...tally },
      ...(scored ? { scoring: true } : {}),
      ...(at ? { at } : {}),
      extra,
    });
  }
  return told;
}

/**
 * The game right now, from the line score. The batter, the pitcher and the runners are given only
 * while the game is in play: between halves and after the last out the feed still names the old ones.
 */
function situationOf(line: Obj, phase: Phase, told: Told): BaseballSituation | null {
  const inning = within(count(line.currentInning), 1, 99);
  if (!inning) return null;
  const offense = phase === 'live' ? obj(line.offense) : null;
  const defense = phase === 'live' ? obj(line.defense) : null;
  const runs = (side: Side): (number | null)[] => list(line.innings).slice(0, MAX_INNINGS).map((frame) => count(obj(obj(frame)?.[side])?.runs));
  return {
    kind: 'baseball',
    half: halfOf(line),
    inning,
    // Once a plate appearance is over the feed keeps showing its last count: the next batter has none yet.
    balls: told.open ? within(count(line.balls), 0, 4) ?? 0 : 0,
    strikes: told.open ? within(count(line.strikes), 0, 3) ?? 0 : 0,
    outs: within(count(line.outs), 0, 3) ?? 0,
    bases: { first: obj(offense?.first) !== null, second: obj(offense?.second) !== null, third: obj(offense?.third) !== null },
    batter: clean(obj(offense?.batter)?.fullName, NAME) || null,
    pitcher: clean(obj(defense?.pitcher)?.fullName, NAME) || null,
    lastPitch: told.lastPitch,
    zone: told.zone,
    line: { home: runs('home'), away: runs('away') },
  };
}

// ---- reading the source

/** One read. The fetcher's own NotFound and SourceDown pass through; any other failure is the source being down. */
async function read(fetcher: Fetcher, url: string): Promise<Fetched> {
  try {
    return await fetcher(url);
  } catch (err) {
    if (err instanceof NotFound || err instanceof SourceDown) throw err;
    throw new SourceDown('the baseball feed did not answer');
  }
}

const seconds = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/** The feed asks for a wait twice, in the payload and in its cache header. The longer one is kept. */
function paceOf(wait: unknown, maxAge: unknown): number | null {
  const asked = [seconds(wait), seconds(maxAge)].filter((s) => s !== null);
  return asked.length ? Math.max(...asked) : null;
}

/** The feed's stamp for a moment, YYYYMMDD_HHMMSS, or null. */
const stampOf = (v: unknown): string | null => (typeof v === 'string' && STAMP.test(v) ? v : null);

/** A calendar date that exists, written YYYY-MM-DD. */
function isDate(v: unknown): v is string {
  if (typeof v !== 'string' || !DATE.test(v)) return false;
  const ms = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(v);
}

const validId = (gameId: string): boolean => typeof gameId === 'string' && GAME_ID.test(gameId);

export const mlb: Adapter = {
  id: 'mlb',
  source: SOURCE,
  hosts: [HOST],
  leagues: Object.fromEntries(LEVELS),

  /** Every level's slate for the feed's own game day, which runs past midnight UTC. One request. */
  async board(date, fetcher) {
    if (!isDate(date)) throw new NotFound('no such date');
    const levels = [...LEVELS.keys()].join(',');
    const got = await read(fetcher, `${API}/v1/schedule?sportId=${levels}&date=${date}&hydrate=team,linescore&fields=${SLATE_FIELDS}`);
    const dates = obj(got.data)?.dates;
    if (!Array.isArray(dates)) throw new SourceDown('the baseball slate could not be read');
    // One row per key, whatever the slate repeats.
    const refs = new Map<string, GameRef>();
    for (const day of dates) {
      for (const entry of list(obj(day)?.games)) {
        const game = obj(entry);
        const teams = obj(game?.teams);
        const home = obj(teams?.home);
        const away = obj(teams?.away);
        const ref = refOf(
          { id: game?.gamePk, start: game?.gameDate, status: game?.status, home: home?.team, away: away?.team, homeRuns: home?.score, awayRuns: away?.score, line: game?.linescore },
          got.received,
        );
        if (ref && !refs.has(ref.key)) refs.set(ref.key, ref);
      }
    }
    return [...refs.values()];
  },

  async game(league, gameId, fetcher, at) {
    if (typeof league !== 'string' || !LEVELS.has(league) || !validId(gameId)) throw new NotFound('no such game');
    // As of a pushed stamp: an address no cache holds yet, so the answer is the feed as it is now, not up to 40 s old.
    const stamp = stampOf(at);
    const timecode = stamp === null ? '' : `&timecode=${stamp}`;
    const got = await read(fetcher, `${API}/v1.1/game/${gameId}/feed/live?fields=${GAME_FIELDS}${timecode}`);
    const root = obj(got.data);
    const data = obj(root?.gameData);
    const status = obj(data?.status);
    const teams = obj(data?.teams);
    const live = obj(root?.liveData);
    const line = obj(live?.linescore);
    const runs = obj(line?.teams);
    const ref = refOf(
      { id: root?.gamePk, start: obj(data?.datetime)?.dateTime, status, home: teams?.home, away: teams?.away, homeRuns: obj(runs?.home)?.runs, awayRuns: obj(runs?.away)?.runs, line },
      got.received,
    );
    // An answer that is not this game is a failed read, not a different game to show.
    if (!ref || !ref.key.endsWith(`.${gameId}`)) throw new SourceDown('the baseball game could not be read');
    // The game is real but at another level: there is none under the key that was asked for.
    if (ref.key !== `mlb.${league}.${gameId}`) throw new NotFound('no such game');

    const told = eventsOf(list(obj(live?.plays)?.allPlays), FRAMES.get(count(obj(obj(teams?.home)?.league)?.id) ?? -1));
    const { events } = told;
    if (ref.phase === 'final') {
      const { home, away } = ref;
      const score = home.score !== null && away.score !== null ? { score: { home: home.score, away: away.score } } : {};
      // The feed stamps no time on the end of a game.
      events.push({ seq: events.length + 1, id: 'end', type: 'game-end', text: labelOf(status), period: told.period, clock: null, wall: null, team: null, ...score });
    }
    return {
      ref,
      situation: ref.phase === 'pre' || !line ? null : situationOf(line, ref.phase, told),
      events,
      // The room fills the seconds in from the newest event it saw arrive.
      lag: { basis: 'event-wall', seconds: null },
      pace: paceOf(obj(root?.metaData)?.wait, got.maxAge),
      minGap: got.minGap ?? null,
      asOf: stampOf(obj(root?.metaData)?.timeStamp),
    };
  },

  push: {
    hosts: [PUSH_HOST],
    url: (gameId) => `https://${PUSH_HOST}/api/v1/game/push/subscribe/gameday/${gameId}`,
    stamp(data, gameId) {
      if (typeof data !== 'string' || data.length > PUSH_MESSAGE_MAX) return null;
      let message: unknown;
      try {
        message = JSON.parse(data);
      } catch {
        return null;
      }
      const m = obj(message);
      // A message about another game says nothing about this one.
      if (m?.gamePk !== undefined && String(m.gamePk) !== gameId) return null;
      return stampOf(m?.timeStamp);
    },
  },

  cadence: (phase) => (phase === 'live' ? 3 : phase === 'break' ? 10 : phase === 'pre' ? 30 : 300),
  validId,
};
