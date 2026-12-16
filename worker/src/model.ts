// The one shape every source is turned into. Adapters produce it, the room streams it,
// the site and the text renderers draw it. Documented in docs/live.md.

export type Sport = 'ice-hockey' | 'baseball' | 'basketball' | 'american-football' | 'soccer';
export type Phase = 'pre' | 'live' | 'break' | 'final' | 'postponed' | 'unknown';
export type Side = 'home' | 'away';

/** Which registry source a fact came from (sources/<category>/<id>.json). */
export interface SourceRef {
  id: string;
  name: string;
  url: string;
}

export interface TeamSide {
  id: string;
  /** Short code, e.g. "BOS". */
  code: string;
  name: string;
  score: number | null;
  /** Hex colour, only when the source supplies one. */
  color?: string;
}

/** One game as the board lists it. */
export interface GameRef {
  /** "<adapter>.<league>.<sourceGameId>", URL-safe, e.g. "nhl.nhl.2026020536", "mlb.17.851472". */
  key: string;
  sport: Sport;
  /** Display name of the competition, e.g. "NHL", "LIDOM". */
  league: string;
  /**
   * Scheduled start, ISO UTC. A start the source has not fixed yet ("time to be decided") is not flagged:
   * it is whatever time the source carries, and the game reads 'pre'.
   */
  start: string;
  phase: Phase;
  /** Display clock at the newest fact, e.g. "12:34". Null where the sport has none. */
  clock: string | null;
  /** Seconds left in the period, when the source gives them. */
  clockSeconds?: number | null;
  /**
   * True while the source says the game clock is running. A client may count down from
   * clockSeconds only while this is true, and must mark the result as its own estimate.
   */
  clockRunning?: boolean;
  /**
   * In a break ('break' phase) only: seconds left in the break as the source counts it at `observed`,
   * when the source gives them (hockey intermissions). Not the game clock: clock, clockSeconds and
   * clockRunning say nothing about a break. Absent in every other phase.
   */
  breakSeconds?: number | null;
  /** Display period, e.g. "2nd", "OT", "Top 7". */
  period: string | null;
  home: TeamSide;
  away: TeamSide;
  source: SourceRef;
  /** When Shortstop read the source, ISO UTC. */
  observed: string;
  /** Current facts are usable only before this successful read's fixed ISO UTC deadline. */
  freshUntil?: string;
}

/**
 * Where on the playing surface an event happened, in one frame for the whole game:
 * x runs 0 to 1 along the length, from the end the HOME team defends (0) to the end it attacks (1);
 * y runs 0 to 1 across the width. Period side-switching is already removed.
 * Baseball: the spray-chart frame, home plate at about (0.5, 0.82), centre field toward y = 0.
 */
export interface Spot {
  x: number;
  y: number;
}

export interface GameEvent {
  /**
   * The event's place in the source's order as of the newest read: 1, 2, 3 ... with no gaps. The room
   * sets it. A source can insert, remove and reorder events after they first appear, so the same event
   * can have another seq on a later read: order by seq, but never use it to tell events apart.
   */
  seq: number;
  /**
   * The source's own id for the event, unique in the game and the same on every read: the key a
   * client holds events by. A patch replaces the event with the same id, or withdraws it.
   */
  id: string;
  /** Normalized type; see EVENT_TYPES. */
  type: string;
  /**
   * Plain text: the source's own sentence where it has one (baseball), else written in English by the
   * adapter from the event's fields (hockey). Names in it are the source's. UNTRUSTED: renderers must escape it.
   */
  text: string;
  period: string | null;
  /** Game clock at the event. */
  clock: string | null;
  /** Wall-clock time the event happened at the venue, ISO UTC, when the source gives one. */
  wall: string | null;
  /**
   * When Shortstop first read this event, ISO UTC. Set by the room, never by an adapter, and
   * absent for events that were already in the feed on the room's first read. With wall, this
   * is the measured delay between the play and Shortstop knowing about it.
   */
  seen?: string;
  team: Side | null;
  /** Display name of the main player. UNTRUSTED. */
  player?: string;
  /** Score after the event. */
  score?: { home: number; away: number };
  at?: Spot;
  scoring?: boolean;
  /** Small sport-specific extras (pitch speed, shot type, yards). Flat values only. */
  extra?: Record<string, string | number | boolean | null>;
}

export const EVENT_TYPES = {
  'ice-hockey': ['goal', 'shot', 'miss', 'block', 'hit', 'faceoff', 'penalty', 'giveaway', 'takeaway', 'stoppage', 'period-start', 'period-end', 'game-end', 'other'],
  baseball: ['pitch', 'in-play', 'strikeout', 'walk', 'hit', 'home-run', 'out', 'run', 'steal', 'substitution', 'half-start', 'half-end', 'game-end', 'other'],
  basketball: ['made', 'missed', 'free-throw', 'rebound', 'turnover', 'foul', 'substitution', 'timeout', 'period-start', 'period-end', 'game-end', 'other'],
  'american-football': ['run', 'pass', 'sack', 'punt', 'kickoff', 'field-goal', 'touchdown', 'turnover', 'penalty', 'timeout', 'period-start', 'period-end', 'game-end', 'other'],
  soccer: ['goal', 'shot', 'card', 'substitution', 'corner', 'foul', 'offside', 'period-start', 'period-end', 'game-end', 'other'],
} as const;

export interface HockeySituation {
  kind: 'ice-hockey';
  /**
   * Skaters on the ice, home first: "5v4" is the home team with five, the away team with four. A goalie
   * pulled for an extra attacker counts as a skater ("6v5"). Null when not known, and once play is over.
   */
  strength: string | null;
  /** The side with more skaters, not counting the extra attacker of a pulled goalie. Null when even. */
  powerPlay: Side | null;
  /** Shots on goal as the league counts them, never a shootout attempt. */
  shots: { home: number; away: number };
  /** The side whose OWN net is empty (its goalie pulled). Null when neither is, and when both are. */
  emptyNet: Side | null;
}

export interface BaseballSituation {
  kind: 'baseball';
  half: 'top' | 'bottom';
  inning: number;
  balls: number;
  strikes: number;
  outs: number;
  bases: { first: boolean; second: boolean; third: boolean };
  batter: string | null;
  pitcher: string | null;
  /**
   * Newest pitch: px is feet from the middle of the plate (catcher's view), pz feet above the ground,
   * type the kind of pitch, call how it was called in the source's words ("Called Strike"). Each is
   * null when the source does not give it. type and call are UNTRUSTED.
   */
  lastPitch: { px: number | null; pz: number | null; type: string | null; mph: number | null; call: string | null } | null;
  /** Top and bottom of the batter's strike zone in feet, when the source gives them. */
  zone: { top: number; bottom: number } | null;
  /** Runs by inning. */
  line: { home: (number | null)[]; away: (number | null)[] };
}

export interface BasketballSituation {
  kind: 'basketball';
  possession: Side | null;
  fouls: { home: number; away: number } | null;
  timeouts: { home: number; away: number } | null;
}

export interface FootballSituation {
  kind: 'american-football';
  possession: Side | null;
  down: number | null;
  distance: number | null;
  /** Ball spot as a Spot.x value: 0 is the goal line home defends, 1 the one it attacks. */
  ball: number | null;
  redZone: boolean;
}

export interface SoccerSituation {
  kind: 'soccer';
  minute: number | null;
  added: number | null;
  cards: { home: { yellow: number; red: number }; away: { yellow: number; red: number } };
}

export type Situation = HockeySituation | BaseballSituation | BasketballSituation | FootballSituation | SoccerSituation;

/** How far behind the venue the newest fact is, and how we know. */
export interface Lag {
  /**
   * 'event-wall': the source stamps events with wall-clock time; seconds = seen - wall for the newest
   *   event the room saw arrive, and null until one has. The adapter leaves seconds null; the room fills it.
   * 'source-stamp': the source says how old its whole response is (its cache Age); seconds = that age at the read.
   * 'none': the source gives no time at all; seconds is null and only "checked N s ago" can be shown.
   */
  basis: 'event-wall' | 'source-stamp' | 'none';
  seconds: number | null;
}

export interface MarketLine {
  source: SourceRef;
  /** What the price is for, e.g. "BOS to win". */
  label: string;
  side: Side | null;
  /** Implied probability, 0 to 1. */
  probability: number;
  observed: string;
}

/** Everything about one game right now. */
export interface GameState extends GameRef {
  situation: Situation | null;
  /** The newest 80 events at most, ascending seq. /events has them all. */
  events: GameEvent[];
  /** How many events the game has had so far. */
  eventCount: number;
  lag: Lag;
  /** True when the successful source read has expired; current routes never return such a state. */
  stale: boolean;
  markets?: MarketLine[];
}

/** What an adapter returns for one game. */
export interface AdapterGame {
  ref: GameRef;
  situation: Situation | null;
  /**
   * Every event so far, in the source's order, each with an id unique in the game. The adapter numbers
   * them 1, 2, 3 ...; the room numbers them again after dropping any id it has already seen in the list.
   */
  events: GameEvent[];
  lag: Lag;
  /**
   * Seconds the source itself asks a reader to wait before the next read (its Cache-Control
   * max-age, or a wait hint in the payload). Null when it gives none. The room never polls
   * faster than this; a read the source's push channel asks for (Adapter.push) is not a poll.
   */
  pace: number | null;
  /** Minimum gap demanded by robots.txt, even for a read named by a push. Null or absent when none. */
  minGap?: number | null;
  /**
   * The source's own stamp for the moment this state describes, written so that a later moment sorts after an
   * earlier one as text. The room never lets a read with an older stamp replace a newer one (a cache can serve an
   * older copy after a pushed read already had the newer). Absent when the source stamps none.
   */
  asOf?: string | null;
}

/**
 * A channel the source itself uses to say a game has changed, as a WebSocket. While someone listens the room holds
 * it, and reads the game as of each stamp a message names, instead of waiting out the pace for its next poll.
 */
export interface PushChannel {
  /** The only hosts the channel may be on. Checked, and robots.txt asked, as for every read. */
  hosts: string[];
  /** The channel's address for one game, as https: the room asks for it to be upgraded to a WebSocket. */
  url(gameId: string): string;
  /** The stamp a message says the game changed at, for game(..., at); null for a message that is not about it. */
  stamp(data: unknown, gameId: string): string | null;
}

export interface Adapter {
  /** First segment of a game key: 'nhl', 'mlb', ... */
  id: string;
  source: SourceRef;
  /** The only hosts this adapter may read. The fetcher refuses any other. */
  hosts: string[];
  /** Leagues this adapter serves, as the second key segment, with their display names. */
  leagues: Record<string, string>;
  /**
   * Every league's games on the source's own slate for that date (the board). A slate is a league's game
   * day, which runs past midnight UTC: the NHL's 2026-12-14 holds games starting up to 03:00 UTC on the 15th.
   * Throws NotFound for a date that is not a real day, before anything is read.
   */
  board(date: string, fetcher: Fetcher): Promise<GameRef[]>;
  /**
   * One game in full. Throws NotFound for an unknown game. `at`, a stamp from the push channel, asks for the game
   * as of that moment, an address no cache has yet; an adapter with no push channel never gets one.
   */
  game(league: string, gameId: string, fetcher: Fetcher, at?: string): Promise<AdapterGame>;
  /** The source's push channel, when it has one. */
  push?: PushChannel;
  /** Seconds between reads of the source for a game in this phase. Never below 3. */
  cadence(phase: Phase): number;
  /** Strict check of a source game id before it is put in a URL. */
  validId(gameId: string): boolean;
}

/** What a read of a source returns: the parsed JSON and what the source said about its age. */
export interface Fetched {
  data: unknown;
  /** When Shortstop received the response, ISO 8601 UTC. */
  received: string;
  /** Optional upstream-copy expiry; consumers may shorten, never extend it. */
  freshUntil?: string;
  /**
   * Seconds before the source wants to be asked again: how long it says the response may be reused
   * (Cache-Control max-age), or the delay its robots.txt asks between requests when that is longer, or null.
   */
  maxAge: number | null;
  /** A robots.txt delay, separately from a cache lifetime that a push can supersede. */
  minGap?: number | null;
  /** Seconds the response had already spent in the source's cache (Age header), or null. */
  age: number | null;
}

/**
 * The only way adapters reach the network: fixed hosts, the declared user agent, a timeout. It throws
 * NotFound when the source answers 404, and SourceDown for every other failure: a host or redirect off the
 * list, any other status that is not 2xx, the time limit, no answer, a body over the size limit, or a body
 * that is not JSON. It never retries.
 */
export type Fetcher = (url: string) => Promise<Fetched>;

export class NotFound extends Error {}
export class SourceDown extends Error {}

/**
 * Sent over the stream after the first full state, whenever something changed. The game's fields are
 * all given again; the events only as far as they changed.
 */
export interface Patch {
  observed: string;
  freshUntil?: string;
  phase: Phase;
  clock: string | null;
  clockSeconds?: number | null;
  clockRunning?: boolean;
  breakSeconds?: number | null;
  period: string | null;
  score: { home: number | null; away: number | null };
  situation: Situation | null;
  /**
   * Every event that is new or changed since the last message, in seq order: one that arrived, one the
   * source rewrote, and one whose seq moved because the source inserted, removed or reordered events.
   * A client puts each in place of the one it holds with the same id (or adds it), then orders by seq.
   */
  events: GameEvent[];
  /** Ids of events the source has taken back since the last message. A client removes them. */
  withdrawn: string[];
  eventCount: number;
  lag: Lag;
  stale: boolean;
  markets?: MarketLine[];
}
