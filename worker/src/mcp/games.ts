// The four game tools: list_games, get_game, get_plays and show_game. Every read goes through engine.ts, so a
// key is checked once (its shape, then the board's list) and the same Board and Room objects answer as for
// /api/*. Nothing here fetches a source. Feed text is cleaned before it is printed, and every answer names its
// source, the source's address and when it was read. Expired or unvalidated current facts are never returned.

import { adapters } from '../adapters/index.ts';
import { EngineError, getBoard, getEvents, getGame as readGame } from '../engine.ts';
import type { Format, Slate } from '../engine.ts';
import { findGame, slateDate, slateDateOk } from '../http.ts';
import type { GameEvent, GameRef, GameState, Phase, Side, Sport, SourceRef, TeamSide } from '../model.ts';
import { renderLine, renderMarkdown, renderText } from '../text.ts';
import { addressLine, annotations, cleanOutside, fail, ok, outputSchema, readArgs, stamp } from './answer.ts';
import { TEAMS, TEAM_LEAGUES, teamsNamed } from '../teams.ts';
import type { Team } from '../teams.ts';
import { GAME_VIEW_URI, VIEW_META_KEY } from './types.ts';
import type { AnswerLag, Next, SourceCite, Tool, ToolContext, ToolDef, ToolResult } from './types.ts';
import { isFresh } from '../freshness.ts';

const SITE = 'https://shortstop.sh';
/** The engine's key pattern (http.ts). A value of this shape is read as a key, anything else as a team. */
const KEY_SHAPE = /^[a-z0-9-]{1,20}\.[a-z0-9-]{1,20}\.[A-Za-z0-9_-]{1,40}$/;
const DATE = { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' } as const;
const PLAY_TEXT = 96; // columns of a play's words in get_plays: a line stays near 140
const VIEW_MAX = 40_000; // characters of the view state in show_game's result _meta (A3)
const BUSY_S = 15;

// An adapter does not name its sport (each game it lists does), so the sport of each is kept here by adapter id.
// The enum holds only the sports of adapters that exist.
const SPORT_OF: Record<string, Sport> = { nhl: 'ice-hockey', mlb: 'baseball' };
export const SPORTS: readonly string[] = [...new Set(Object.keys(adapters).flatMap((id) => (SPORT_OF[id] ? [SPORT_OF[id]] : [])))];
/** Sports whose playing surface the text render draws. */
const SURFACES = new Set<string>(['ice-hockey', 'baseball']);

// ---- Definitions (A3) ----


const LIST_DEF: ToolDef = {
  name: 'list_games',
  title: 'Games on the slate',
  description:
    "Lists one day's games for the leagues Shortstop follows live: live games first, then upcoming by start time, then finished, each with teams, score, period, clock and the game key the other game tools take. Filters: league, sport, team, phase. With no date it returns the current slate, which stays on a night's games until about 10:00 UTC the next morning. Dates up to seven days either side of today. It names the leagues it covers; other sports are in find_sports_sources.",
  inputSchema: {
    type: 'object',
    properties: {
      date: { ...DATE, description: 'Slate day, YYYY-MM-DD. Omit for the current slate.' },
      league: { type: 'string', maxLength: 40, description: "League name or code, e.g. 'NHL'. Case does not matter." },
      sport: { type: 'string', enum: [...SPORTS], description: 'Only games of one sport.' },
      team: { type: 'string', maxLength: 40, description: "Team name, city or code, e.g. 'Bruins' or 'BOS'." },
      phase: { type: 'string', enum: ['live', 'upcoming', 'final', 'all'], description: "Default 'all'." },
      timezone: { type: 'string', maxLength: 40, description: 'IANA time zone for printed start times. Default UTC.' },
      limit: { type: 'integer', minimum: 1, maximum: 60, description: 'Most games to return. Default 25.' },
    },
    additionalProperties: false,
  },
  outputSchema: outputSchema({
    date: { type: 'string' },
    total: { type: 'integer' },
    shown: { type: 'integer' },
    games: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string' }, league: { type: 'string' }, sport: { type: 'string' }, phase: { type: 'string' }, start: { type: 'string' },
          period: { type: ['string', 'null'] }, clock: { type: ['string', 'null'] }, home: { type: 'object' }, away: { type: 'object' },
        },
        required: ['key', 'league', 'phase', 'start', 'home', 'away'],
      },
    },
  }),
  annotations: annotations('Games on the slate'),
};

const GAME_DEF: ToolDef = {
  name: 'get_game',
  title: 'Live game state',
  description:
    "Returns one game as it stands now: score, period and clock, the sport's situation (baseball: inning, count, outs, runners, batter and pitcher; hockey: strength, power play, shots) and the newest plays, with how far behind the play the data is and the source's name and address. A finished game returns its final; one not started returns its start time. Takes a game key from list_games, or a team name or code, which is looked up on the current slate (or on date).",
  inputSchema: {
    type: 'object',
    properties: {
      game: { type: 'string', minLength: 2, maxLength: 60, description: "Game key such as 'nhl.nhl.2026020536', or a team name, city or code such as 'Bruins' or 'BOS'." },
      date: { ...DATE, description: 'With a team name only: the slate day, YYYY-MM-DD.' },
      format: {
        type: 'string',
        enum: ['line', 'md', 'text'],
        description: "'line' (default): one line. 'md': Markdown with a table, for chat apps. 'text': a 72-column block with the rink or diamond, for terminals.",
      },
    },
    required: ['game'],
    additionalProperties: false,
  },
  outputSchema: outputSchema({
    key: { type: 'string' },
    game: { type: 'object' },
    situation: { type: ['object', 'null'] },
    last_seq: { type: 'integer' },
    event_count: { type: 'integer' },
  }),
  annotations: annotations('Live game state'),
};

const PLAYS_DEF: ToolDef = {
  name: 'get_plays',
  title: 'Play-by-play',
  description:
    'Returns the plays of one game in order, each with its number (seq), period, game clock, team, type, the play in words (the source\'s own sentence where it gives one), and the score after a scoring play. With no options it returns the newest 15. With after_seq (last_seq from an earlier answer) it returns only newer plays, oldest first. Play text and player names are quoted from the source. Takes a game key or a team name.',
  inputSchema: {
    type: 'object',
    properties: {
      game: { type: 'string', minLength: 2, maxLength: 60, description: 'Game key, or a team name, city or code.' },
      date: { ...DATE, description: 'With a team name only: the slate day.' },
      after_seq: { type: 'integer', minimum: 0, description: 'Only plays numbered above this.' },
      last: { type: 'integer', minimum: 1, maximum: 60, description: 'How many plays. Default 15.' },
      only: { type: 'string', enum: ['all', 'scoring'], description: "'scoring': only plays that changed the score. Default 'all'." },
      period: { type: 'string', maxLength: 12, description: "One period as the game names it, e.g. '2nd', 'OT', 'Top 7'." },
    },
    required: ['game'],
    additionalProperties: false,
  },
  outputSchema: outputSchema({
    key: { type: 'string' },
    plays: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          seq: { type: 'integer' }, id: { type: 'string' }, type: { type: 'string' }, period: { type: ['string', 'null'] },
          clock: { type: ['string', 'null'] }, team: { type: ['string', 'null'] }, text: { type: 'string' }, score: { type: 'object' },
          scoring: { type: 'boolean' },
        },
        required: ['seq', 'id', 'type', 'text'],
      },
    },
    last_seq: { type: 'integer' },
    event_count: { type: 'integer' },
    more: { type: 'boolean' },
  }),
  annotations: annotations('Play-by-play'),
};

const SHOW_DEF: ToolDef = {
  name: 'show_game',
  title: 'Show the game',
  description:
    'Draws one game: the scoreboard and the playing surface (hockey: the rink with recent shots and goals; baseball: the diamond with runners, count and outs) as a 72-column text picture, and as a live scoreboard and field in apps that display MCP App views, where it keeps itself up to date while on screen. Takes a game key or a team name. The text picture lines up only in a monospace code block.',
  inputSchema: {
    type: 'object',
    properties: {
      game: { type: 'string', minLength: 2, maxLength: 60, description: 'Game key, or a team name, city or code.' },
      date: { ...DATE, description: 'With a team name only: the slate day.' },
    },
    required: ['game'],
    additionalProperties: false,
  },
  outputSchema: outputSchema({ key: { type: 'string' }, seq: { type: 'integer' }, createdAt: { type: 'integer' }, stream: { type: 'string' } }),
  annotations: annotations('Show the game'),
  _meta: {
    ui: { resourceUri: GAME_VIEW_URI },
    'ui/resourceUri': GAME_VIEW_URI,
    'openai/toolInvocation/invoking': 'Drawing the game',
    'openai/toolInvocation/invoked': 'Game drawn',
  },
};

// ---- Small pieces ----

interface ListArgs { date?: string; league?: string; sport?: string; team?: string; phase?: 'live' | 'upcoming' | 'final' | 'all'; timezone?: string; limit?: number }
interface GameArgs { game: string; date?: string; format?: Format }
interface PlaysArgs { game: string; date?: string; after_seq?: number; last?: number; only?: 'all' | 'scoring'; period?: string }
interface ShowArgs { game: string; date?: string }

/** Outside text that may be missing, cleaned as cleanOutside cleans it. */
const tidy = (text: string | null | undefined, max: number) => cleanOutside(text ?? '', max);

/** An exact call to print after "Next:", e.g. 'list_games {"team":"Bruins"}'. */
const call = (tool: string, args: Record<string, unknown> = {}) => `${tool} ${JSON.stringify(args)}`;

/** A whole game number, or '-' when missing or not believable (as text.ts prints it). */
const num = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) && Math.abs(value) < 1000 ? String(value) : '-');
const score = (value: unknown): number | null => (num(value) === '-' ? null : (value as number));

/** A team's short code, or AWAY or HOME when the feed has none. */
const codeOf = (ref: GameRef, side: Side) => cleanOutside(ref[side].code, 6) || side.toUpperCase();

const teamOut = (team: TeamSide, side: Side) => ({ code: cleanOutside(team.code, 8) || side.toUpperCase(), name: cleanOutside(team.name, 60), score: score(team.score) });

const started = (phase: Phase) => phase === 'live' || phase === 'break' || phase === 'final';

/** A game as the slate shows it, with every feed string cleaned. */
function gameOut(ref: GameRef) {
  return {
    key: ref.key,
    observed: ref.observed,
    freshUntil: ref.freshUntil,
    league: cleanOutside(ref.league, 60),
    sport: ref.sport,
    phase: ref.phase,
    start: ref.start,
    period: tidy(ref.period, 12) || null,
    clock: tidy(ref.clock, 8) || null,
    home: teamOut(ref.home, 'home'),
    away: teamOut(ref.away, 'away'),
  };
}

/** A situation with every string in it cleaned; numbers, booleans and nulls as they are. */
function cleanDeep(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return cleanOutside(value, 60);
  if (value === null || typeof value !== 'object' || depth > 4) return typeof value === 'object' ? null : value;
  if (Array.isArray(value)) return value.slice(0, 40).map((item) => cleanDeep(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cleanDeep(item, depth + 1)]));
}

function cite(source: SourceRef, readAt: string): SourceCite {
  return { id: source.id, name: cleanOutside(source.name, 60) || source.id, url: source.url, read_at: readAt };
}

function lagOf(lag: GameState['lag']): AnswerLag {
  return { basis: lag.basis, seconds: typeof lag.seconds === 'number' && Number.isFinite(lag.seconds) ? lag.seconds : null };
}

/** The newest play's number, or 0 before the first. */
const lastSeq = (state: GameState) => state.events[state.events.length - 1]?.seq ?? 0;

/** The words a phase is printed in, as the engine's renders print them. */
const PHASE_WORDS: Record<Phase, string> = { live: 'LIVE', break: 'IN A BREAK', pre: 'NOT STARTED', final: 'FINAL', postponed: 'POSTPONED', unknown: 'STATUS UNKNOWN' };

/** Folded for matching: no accents, lower case, words split on anything that is not a letter or a digit. */
const fold = (text: unknown) =>
  typeof text === 'string'
    ? text.slice(0, 200).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    : '';

/** "21:00 EST" in a time zone, or "02:00 UTC" with none. */
function startAt(iso: string, zone: string | undefined): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return 'start time not given';
  if (!zone) return `${new Date(at).toISOString().slice(11, 16)} UTC`;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' }).formatToParts(at);
  const part = (type: string) => parts.find((one) => one.type === type)?.value ?? '';
  return `${part('hour')}:${part('minute')} ${part('timeZoneName')}`;
}

/** One game on one line: phase, teams and score, period and clock (or start time), league, key. */
function slateLine(ref: GameRef, zone: string | undefined): string {
  const away = codeOf(ref, 'away');
  const home = codeOf(ref, 'home');
  const [a, h] = [num(ref.away.score), num(ref.home.score)];
  const teams = started(ref.phase) && a !== '-' && h !== '-' ? `${away} ${a} at ${home} ${h}` : `${away} at ${home}`;
  const period = tidy(ref.period, 12);
  let detail = '';
  if (ref.phase === 'pre') detail = `starts ${startAt(ref.start, zone)}`;
  if (ref.phase === 'live') detail = [period, tidy(ref.clock, 8)].filter(Boolean).join(' ');
  if (ref.phase === 'break') detail = period;
  if (ref.phase === 'final' && !/^final$/i.test(period)) detail = period;
  return [PHASE_WORDS[ref.phase] ?? 'STATUS UNKNOWN', teams, detail, cleanOutside(ref.league, 48), ref.key].filter(Boolean).join('  ');
}

/** The other tool results' failures, from what the engine refused. Anything else is not the engine's: thrown on. */
function engineFail(err: unknown, retry: string, now: number): ToolResult {
  if (!(err instanceof EngineError)) throw err;
  if (err.status === 404) return fail('no-match', 'No such game on Shortstop\'s slates.', 'A game key from list_games, or a team name on the slate.', call('list_games'), now);
  if (err.status === 400) return fail('bad-argument', `Refused: ${err.message}`, 'Dates as YYYY-MM-DD within seven days of the current slate.', call('list_games'), now);
  if (err.status === 503) return fail('busy', 'Shortstop is busy with this request.', `The same call again in ${BUSY_S} seconds.`, retry, now, BUSY_S);
  return fail('source-down', 'The source did not answer.', 'The same call again shortly: the source is read again when its pace allows.', retry, now);
}

/** A date argument: a real day within seven days of the current slate, or the failure to answer with. */
function checkDate(date: string | undefined, tool: string, now: number): ToolResult | null {
  if (date === undefined) return null;
  const day = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== date) {
    return fail('bad-argument', `date "${cleanOutside(date, 12)}" is not a real day.`, 'A date as YYYY-MM-DD, or none for the current slate.', call('list_games'), now);
  }
  if (!slateDateOk(date, now)) {
    return fail(
      'not-covered',
      `${date} is more than seven days from the current slate (${slateDate(now)}).`,
      'Dates up to seven days either side of the current slate. Schedule sources for other dates are in the registry.',
      call('find_sports_sources', { data: 'schedule' }),
      now,
    );
  }
  return null;
}

/** A time zone argument Intl knows, or the failure to answer with. */
function checkZone(zone: string | undefined, now: number): ToolResult | null {
  if (zone === undefined) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return null;
  } catch {
    return fail('bad-argument', `timezone "${cleanOutside(zone, 40)}" is not an IANA time zone.`, 'A name such as "America/New_York", or none for UTC.', call('list_games'), now);
  }
}

// ---- Finding a game ----

/** How well a query names one team as the board names it: 100 its code, 90 its name, 70 whole words of it, 40 the start of a word. */
function teamScore(query: string, team: TeamSide): number {
  if (!query) return 0;
  const code = fold(team.code);
  const name = fold(team.name);
  if (query === code) return 100;
  if (query === name) return 90;
  if (` ${name} `.includes(` ${query} `)) return 70;
  if (query.length >= 3 && ` ${name}`.includes(` ${query}`)) return 40;
  return 0;
}

/** The team vocabulary by league and code as the board's keys and sides give them: 'nhl.nhl.BOS' is the Bruins. */
const TEAM_BY_KEY = new Map<string, Team>();
for (const team of TEAMS) {
  const m = /^team:([a-z0-9-]+\.[a-z0-9-]+)\.[A-Za-z0-9_-]+$/.exec(team.id);
  const league = m ? m[1] : TEAM_LEAGUES[team.league]?.id.replace(/^league:/, '');
  if (league) TEAM_BY_KEY.set(`${league}.${team.code}`, team);
}

/** The vocabulary's team for one side of a game: the same league (the key's first two parts) and the same code. */
function teamFor(game: GameRef, side: TeamSide): Team | undefined {
  const [adapter, league] = game.key.split('.');
  return TEAM_BY_KEY.get(`${adapter}.${league}.${side.code}`);
}

const holdsWords = (text: string, words: string) => words !== '' && ` ${text} `.includes(` ${words} `);

/**
 * How well a query names a team of the vocabulary, which knows what the board leaves out (the NHL board names a club
 * 'Bruins' only): 100 its code, 90 its full name, nickname or another name, 85 a query holding its full name ('the
 * Boston Bruins game'), 80 one holding its nickname or another name, 70 its city (every club of a city ties, so
 * 'New York' lists each), 70 whole words of a name, 50 named some other way (its code inside the text). Only a team
 * the query names (teamsNamed) is found by the words around its name: 'Sacramento Kings' is not Los Angeles's.
 */
function vocabScore(q: string, team: Team, named: Set<Team>): number {
  if (!q) return 0;
  const name = fold(team.name);
  const others = [team.nickname, ...team.alt].map(fold).filter(Boolean);
  if (q === fold(team.code)) return 100;
  if (q === name || others.includes(q)) return 90;
  if (q === fold(team.city)) return 70;
  if (named.has(team)) {
    if (holdsWords(q, name)) return 85;
    if (others.some((o) => o.length >= 3 && holdsWords(q, o))) return 80;
    if (holdsWords(q, fold(team.city))) return 70;
    return 50;
  }
  return [name, ...others].some((n) => holdsWords(n, q)) ? 70 : 0;
}

/** A side the vocabulary does not know: a query that holds its whole name of two words or more ('Tiburones de La Guaira tonight'). */
const holdsBoardName = (q: string, side: TeamSide) => {
  const name = fold(side.name);
  return name.includes(' ') && holdsWords(q, name) ? 80 : 0;
};

function scored(query: string, games: GameRef[]): Array<{ game: GameRef; score: number }> {
  const q = fold(query);
  const named = new Set(typeof query === 'string' ? teamsNamed(query) : []);
  const sideScore = (game: GameRef, side: TeamSide) => {
    const team = teamFor(game, side);
    return Math.max(teamScore(q, side), team ? vocabScore(q, team, named) : holdsBoardName(q, side));
  };
  return games
    .map((game, i) => ({ game, i, score: Math.max(sideScore(game, game.home), sideScore(game, game.away)) }))
    .filter((one) => one.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map(({ game, score: s }) => ({ game, score: s }));
}

/**
 * Games with a team the query names, by code, full name, city or nickname, as the board names the team or as the
 * team vocabulary does ('Boston Bruins' and 'Boston' find the game the NHL board lists as 'Bruins'); best first, then
 * in the slate's order.
 */
export function matchTeam(query: string, games: GameRef[]): GameRef[] {
  return scored(query, games).map((one) => one.game);
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length];
}

/** The three team names on the slate nearest to a query that matched none, as "Name (CODE)". */
function nearestNames(query: string, games: GameRef[]): string[] {
  const q = fold(query).slice(0, 60);
  const words = q.split(' ').length;
  const best = new Map<string, number>();
  for (const game of games) {
    for (const side of ['away', 'home'] as const) {
      const team = game[side];
      const name = fold(team.name).split(' ');
      const runs = [fold(team.code), name.join(' ')];
      for (let i = 0; i + words <= name.length; i++) runs.push(name.slice(i, i + words).join(' '));
      const d = Math.min(...runs.filter(Boolean).map((run) => distance(q, run.slice(0, 60))));
      const label = `${cleanOutside(team.name, 40) || codeOf(game, side)} (${codeOf(game, side)})`;
      if (!best.has(label) || d < (best.get(label) ?? Infinity)) best.set(label, d);
    }
  }
  return [...best].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([label]) => label);
}

/**
 * The game a `game` argument names: a key as it is (when the adapter accepts it; the board's list is checked when
 * the game is read), or a team looked up on the slate for `date`. Two or more equally good matches come back as
 * matches; none comes back with the nearest names (none at all for a key the adapter refuses, which reaches no object).
 */
export async function resolveGame(game: string, date: string | undefined, ctx: ToolContext): Promise<{ key: string } | { matches: GameRef[] } | { none: string[] }> {
  const query = game.trim();
  if (KEY_SHAPE.test(query)) return findGame(query, adapters) ? { key: query } : { none: [] };
  const slate = currentSlate(await getBoard(ctx.env, date), ctx.now());
  const found = scored(query, slate.games);
  const top = found.filter((one) => one.score === found[0]?.score).map((one) => one.game);
  if (top.length === 1) return { key: top[0].key };
  if (top.length > 1) return { matches: top };
  return { none: nearestNames(query, slate.games) };
}

const COUNT_WORDS = ['No', 'One', 'Two', 'Three'];

/**
 * A game argument as it may be printed and passed on in a call: a key whole (its shape holds nothing to clean, and
 * cleaning would break it at a dot as if it were a host name), anything else cleaned.
 */
const gameArg = (game: string) => (KEY_SHAPE.test(game.trim()) ? game.trim() : cleanOutside(game, 60));

/** The leagues the adapters follow live, by the first segment of their keys. */
const FOLLOWED = Object.keys(adapters).map((id) => id.toUpperCase()).join(' and ');

/** A key for the game argument, or the answer to give instead: an error, or the matching games when a team is ambiguous. */
async function pick(game: string, date: string | undefined, tool: string, ctx: ToolContext, now: number): Promise<{ key: string } | { result: ToolResult }> {
  const query = gameArg(game);
  let found: Awaited<ReturnType<typeof resolveGame>>;
  try {
    found = await resolveGame(game, date, ctx);
  } catch (err) {
    return { result: engineFail(err, call(tool, { game: query, ...(date ? { date } : {}) }), now) };
  }
  if ('key' in found) return found;
  const day = date ? { date } : {};
  if ('none' in found) {
    if (KEY_SHAPE.test(game.trim())) {
      const league = query.split('.')[0];
      if (!adapters[league]) {
        return {
          result: fail(
            'no-match',
            `"${query}" is not a game key Shortstop serves: no league "${league}" is followed live.`,
            `Leagues followed live: ${FOLLOWED}, with the leagues their feeds carry. Sources for other leagues are in find_sports_sources.`,
            call('find_sports_sources', { query: league }),
            now,
          ),
        };
      }
      return { result: fail('no-match', `"${query}" is not a game key Shortstop serves.`, 'A key from list_games, such as "nhl.nhl.2026020536", or a team name.', call('list_games', day), now) };
    }
    const nearest = found.none.length ? `Nearest teams on the slate: ${found.none.join(', ')}.` : 'A team name, city or code from list_games.';
    return { result: fail('no-match', `No game on the ${date ?? 'current'} slate matches "${query}".`, nearest, call('list_games', day), now) };
  }
  const { matches } = found;
  if (matches.length > 3) {
    return { result: fail('bad-argument', `${matches.length} games match "${query}".`, 'A game key, found with list_games and a league or team.', call('list_games', { team: query, ...day }), now) };
  }
  // Two or three: each with its key. Not an error: the caller picks one.
  const readAt = matches.map((ref) => ref.observed).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const sources = [...new Map(matches.map((ref) => [ref.source.id, cite(ref.source, readAt)])).values()];
  const text = [
    `${COUNT_WORDS[matches.length]} games match "${query}". Use a key.`,
    ...matches.map((ref) => slateLine(ref, undefined)),
    `Source: ${sources.map((one) => `${one.name} (${one.url})`).join(', ')}, read ${stamp(readAt)}.`,
  ].join('\n');
  const next: Next = { tool, arguments: { game: matches[0].key }, why: 'several games match; pick one key' };
  const freshUntil = matches.map((ref) => ref.freshUntil!).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  return { result: ok({ type: 'slate', as_of: readAt, fresh_until: freshUntil, stale: false, sources, next }, text) };
}

/** When to ask again, in seconds: live 10, break 30, before the start until it (at most 300), never once final. */
export function nextAfter(state: GameState, now: number): number | undefined {
  if (state.phase === 'live') return 10;
  if (state.phase === 'break') return 30;
  if (state.phase === 'pre') {
    const start = Date.parse(state.start);
    return Number.isFinite(start) ? Math.min(300, Math.max(10, Math.round((start - now) / 1000))) : 300;
  }
  if (state.phase === 'unknown') return 60;
  return undefined;
}

/** The call to make next for a game, or none when it is over. */
function nextFor(state: GameState, now: number, seq = lastSeq(state), extra: Record<string, unknown> = {}): Next | undefined {
  const after = nextAfter(state, now);
  if (after === undefined) return undefined;
  if (state.phase === 'live' || state.phase === 'break') {
    return { after_s: after, tool: 'get_plays', arguments: { game: state.key, after_seq: seq, ...extra }, why: state.phase };
  }
  return { after_s: after, tool: 'get_game', arguments: { game: state.key }, why: state.phase === 'pre' ? 'not started' : 'status unknown' };
}

function stateFields(state: GameState) {
  return { as_of: state.observed, fresh_until: state.freshUntil, stale: false, lag: lagOf(state.lag), sources: [cite(state.source, state.observed)] };
}

/** Mixed-version DO replies may contain old cells even under a recent slate header. Exclude their whole source. */
export function currentSlate(slate: Slate, now: number): Slate {
  if (!isFresh(slate, now) || !Array.isArray(slate.games) || !Array.isArray(slate.missing) || !Array.isArray(slate.stale)) {
    throw new EngineError(502, 'source_down', 'No currently validated slate is available.');
  }
  const missing = new Set([...slate.missing, ...slate.stale]);
  for (const game of slate.games) if (!isFresh(game, now)) missing.add(game.key.split('.')[0]);
  const games = slate.games.filter((game) => !missing.has(game.key.split('.')[0]));
  if (!Object.keys(adapters).some((id) => !missing.has(id))) throw new EngineError(502, 'source_down', 'No currently validated slate source is available.');
  const freshUntil = [slate.freshUntil!, ...games.map((game) => game.freshUntil!)].sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  return { ...slate, freshUntil, games, missing: [...missing], stale: [] };
}

function currentState(state: GameState, now: number): GameState {
  if (!isFresh(state, now)) throw new EngineError(502, 'source_down', 'No currently validated game state is available.');
  return state;
}

/** The read time and, where the render lacks it, the source's address. */
function readLine(state: GameState, render: string): string {
  return `Read ${stamp(state.observed)}.${render.includes(state.source.url) ? '' : addressLine(state.source.url)}`;
}

/** The engine's render in a format; the line gets the address, the others the read time as HH:MM:SSZ. */
function gameText(state: GameState, format: Format): string {
  if (format === 'line') {
    // The render's last clause (source and time) has no stop of its own; the address is a sentence after it.
    const line = renderLine(state);
    const address = addressLine(state.source.url);
    return address && !line.endsWith('.') ? `${line}.${address}` : `${line}${address}`;
  }
  const body = format === 'md' ? renderMarkdown(state) : renderText(state);
  return `${body}\n${format === 'md' ? '\n' : ''}${readLine(state, body)}`;
}

// ---- The tools ----

async function listRun(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const now = ctx.now();
  const read = readArgs<ListArgs>(args, LIST_DEF, now);
  if (!read.ok) return read.result;
  const a = read.value;
  const refused = checkDate(a.date, 'list_games', now) ?? checkZone(a.timezone, now);
  if (refused) return refused;

  let slate: Slate;
  try {
    slate = currentSlate(await getBoard(ctx.env, a.date), ctx.now());
  } catch (err) {
    return engineFail(err, call('list_games', { ...a }), now);
  }

  const leagues = new Map<string, string>(); // folded name or code → display name, for the league filter
  for (const adapter of Object.values(adapters)) {
    for (const [code, name] of Object.entries(adapter.leagues)) {
      leagues.set(fold(code), name);
      leagues.set(fold(name), name);
    }
  }
  for (const ref of slate.games) leagues.set(fold(ref.league), cleanOutside(ref.league, 60));
  const wanted = a.league === undefined ? null : fold(a.league);
  const namesOf = (ref: GameRef): string[] => {
    const found = findGame(ref.key, adapters);
    return [fold(ref.league), found ? fold(found.league) : '', found ? fold(found.adapter.leagues[found.league]) : ''].filter(Boolean);
  };
  const initials = (name: string) => (name.includes(' ') ? name.split(' ').map((word) => word[0]).join('') : '');
  const leagueOk = (ref: GameRef) =>
    wanted === null || namesOf(ref).some((name) => name === wanted || ` ${name} `.includes(` ${wanted} `) || initials(name) === wanted);
  if (wanted !== null && !slate.games.some(leagueOk) && ![...leagues.keys()].some((name) => name === wanted || initials(name) === wanted)) {
    const known = [...new Set(leagues.values())].join(', ');
    return fail('not-covered', `"${tidy(a.league, 40)}" is not a league Shortstop follows live.`, `Leagues followed live: ${known}.`, call('find_sports_sources', { competition: tidy(a.league, 40) }), now);
  }

  const teams = a.team === undefined ? null : new Set(matchTeam(a.team, slate.games));
  const phase = a.phase ?? 'all';
  const phaseOk = (ref: GameRef) =>
    phase === 'all' || (phase === 'live' ? ref.phase === 'live' || ref.phase === 'break' : phase === 'upcoming' ? ref.phase === 'pre' : ref.phase === 'final');
  const matching = slate.games.filter((ref) => leagueOk(ref) && (a.sport === undefined || ref.sport === a.sport) && (teams === null || teams.has(ref)) && phaseOk(ref));
  if (!matching.length && slate.missing.length && (a.league !== undefined || a.sport !== undefined || a.team !== undefined)) {
    return fail('source-down', 'The requested games could not be validated from the available sources.', 'No expired game list is served. Try again when its source can be read.', call('list_games', { ...a }), now);
  }
  const limit = a.limit ?? 25;
  const shown = matching.slice(0, limit);

  const lines: string[] = [];
  const named = (id: string) => cleanOutside(adapters[id]?.source.name ?? id, 40) || id;
  const count = (test: (phase: Phase) => boolean) => slate.games.filter((ref) => test(ref.phase)).length;
  const live = count((p) => p === 'live' || p === 'break');
  const upcoming = count((p) => p === 'pre');
  const final = count((p) => p === 'final');
  const other = slate.games.length - live - upcoming - final;
  const perLeague = new Map<string, number>();
  for (const ref of slate.games) {
    const name = cleanOutside(ref.league, 60) || 'Unnamed league';
    perLeague.set(name, (perLeague.get(name) ?? 0) + 1);
  }
  const total = slate.games.length;
  lines.push(
    total === 0
      ? `Slate ${slate.date}: no games listed.`
      : `Slate ${slate.date}, ${total} game${total === 1 ? '' : 's'} (${live} live, ${upcoming} upcoming, ${final} final${other ? `, ${other} other` : ''}). ` +
          `${[...perLeague].map(([name, n]) => `${name} ${n}`).join(', ')}.`,
  );
  for (const id of slate.missing) lines.push(`No list from ${named(id)} this time.`);
  const filters = [
    a.league !== undefined && `league ${tidy(a.league, 40)}`,
    a.sport !== undefined && `sport ${a.sport}`,
    a.team !== undefined && `team ${tidy(a.team, 40)}`,
    phase !== 'all' && `phase ${phase}`,
  ].filter(Boolean);
  if (filters.length) lines.push(matching.length ? `Matching ${filters.join(', ')}: ${matching.length} game${matching.length === 1 ? '' : 's'}.` : `No games match ${filters.join(', ')}.`);
  lines.push(...shown.map((ref) => slateLine(ref, a.timezone)));
  if (shown.length < matching.length) {
    // Only the filters not set yet: never 'narrow with league' when the league is already one.
    const narrow = [a.league === undefined && 'league', a.team === undefined && 'team'].filter(Boolean);
    if (!narrow.length && phase === 'all') narrow.push('phase');
    const hint = narrow.length ? ` Narrow with ${narrow.join(' or ')}.` : limit < 60 ? ' Raise limit (most 60).' : '';
    lines.push(`${shown.length} of ${matching.length} shown.${hint}`);
  }

  const ids = Object.keys(adapters).filter((id) => !slate.missing.includes(id));
  const sources = ids.map((id) => {
    const times = slate.games.filter((ref) => ref.key.startsWith(`${id}.`)).map((ref) => ref.observed).sort((a, b) => Date.parse(a) - Date.parse(b));
    return cite(adapters[id].source, times[0] ?? slate.observed);
  });
  lines.push(`Source: ${sources.map((one) => `${one.name} (${one.url})`).join(', ')}, read ${stamp(slate.observed)}.`);

  return ok(
    { type: 'slate', as_of: slate.observed, fresh_until: slate.freshUntil, stale: false, sources, missing: slate.missing, date: slate.date, total: matching.length, shown: shown.length, games: shown.map(gameOut) },
    lines.join('\n'),
  );
}

async function gameRun(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const now = ctx.now();
  const read = readArgs<GameArgs>(args, GAME_DEF, now);
  if (!read.ok) return read.result;
  const a = read.value;
  const refused = checkDate(a.date, 'get_game', now);
  if (refused) return refused;
  const found = await pick(a.game, a.date, 'get_game', ctx, now);
  if ('result' in found) return found.result;

  let state: GameState;
  try {
    state = currentState(await readGame(ctx.env, found.key), ctx.now());
  } catch (err) {
    return engineFail(err, call('get_game', { game: found.key }), now);
  }
  // One read of the room, rendered here with the room's own renders: the text and the fields are the same moment.
  const next = nextFor(state, now);
  return ok(
    {
      type: 'feed',
      ...stateFields(state),
      ...(next ? { next } : {}),
      key: state.key,
      game: gameOut(state),
      situation: (cleanDeep(state.situation) as Record<string, unknown> | null) ?? null,
      last_seq: lastSeq(state),
      event_count: state.eventCount,
    },
    gameText(state, a.format ?? 'line'),
  );
}

/** One play on one line: '#412 2nd 12:51 BOS goal "Pastrnak wrist shot" (BOS 2-1)'. */
function playLine(event: GameEvent, state: GameState): string {
  const team = event.team === 'home' || event.team === 'away' ? codeOf(state, event.team) : '';
  const words = (cleanOutside(event.text, PLAY_TEXT) || cleanOutside(event.type, 20) || '(no text)').replace(/"/g, "'");
  let after = '';
  if (event.scoring === true && event.score) {
    const [home, away] = [num(event.score.home), num(event.score.away)];
    after = event.team === 'home' ? `(${team} ${home}-${away})` : event.team === 'away' ? `(${team} ${away}-${home})` : `(${codeOf(state, 'away')} ${away}, ${codeOf(state, 'home')} ${home})`;
  }
  return [`#${event.seq}`, tidy(event.period, 12), tidy(event.clock, 8), team, cleanOutside(event.type, 20), `"${words}"`, after].filter(Boolean).join(' ');
}

function playOut(event: GameEvent, state: GameState) {
  const team = event.team === 'home' || event.team === 'away' ? codeOf(state, event.team) : null;
  return {
    seq: event.seq,
    id: cleanOutside(event.id, 80),
    type: cleanOutside(event.type, 20),
    period: tidy(event.period, 12) || null,
    clock: tidy(event.clock, 8) || null,
    team,
    text: cleanOutside(event.text, PLAY_TEXT) || cleanOutside(event.type, 20),
    ...(event.score ? { score: { home: score(event.score.home), away: score(event.score.away) } } : {}),
    scoring: event.scoring === true,
  };
}

/** Whether the state's newest events hold every play the question needs, so the whole list need not be read. */
function stateHolds(state: GameState, a: PlaysArgs, last: number): boolean {
  if (state.events.length >= state.eventCount) return true;
  if ((a.only ?? 'all') !== 'all' || a.period !== undefined) return false;
  const oldest = state.events[0]?.seq ?? 1;
  return a.after_seq !== undefined ? a.after_seq >= oldest - 1 : state.events.length >= last;
}

async function playsRun(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const now = ctx.now();
  if (typeof args?.last === 'number' && args.last > 60) {
    const game = typeof args.game === 'string' ? gameArg(args.game) : 'KEY';
    return fail(
      'bad-argument',
      `last is ${num(args.last)}; one answer holds at most 60 plays.`,
      `last from 1 to 60. Page forward with after_seq; a whole game is at ${SITE}/api/game/{key}/events.`,
      call('get_plays', { game, after_seq: 0, last: 60 }),
      now,
    );
  }
  const read = readArgs<PlaysArgs>(args, PLAYS_DEF, now);
  if (!read.ok) return read.result;
  const a = read.value;
  const refused = checkDate(a.date, 'get_plays', now);
  if (refused) return refused;
  const found = await pick(a.game, a.date, 'get_plays', ctx, now);
  if ('result' in found) return found.result;

  const last = a.last ?? 15;
  let state: GameState;
  let events: GameEvent[];
  try {
    state = currentState(await readGame(ctx.env, found.key), ctx.now());
    // The state carries the newest 80 plays. Only a question that reaches past them reads the whole list.
    if (stateHolds(state, a, last)) events = state.events;
    else {
      const all = await getEvents(ctx.env, found.key);
      if (!isFresh(all, ctx.now())) throw new EngineError(502, 'source_down', 'No currently validated event list is available.');
      events = all.events;
      state = { ...state,
        observed: Date.parse(all.observed) < Date.parse(state.observed) ? all.observed : state.observed,
        freshUntil: Date.parse(all.freshUntil) < Date.parse(state.freshUntil!) ? all.freshUntil : state.freshUntil,
      };
    }
    currentState(state, ctx.now());
  } catch (err) {
    return engineFail(err, call('get_plays', { game: found.key }), now);
  }

  const period = a.period === undefined ? null : fold(a.period);
  const kept = events.filter((event) => (a.only !== 'scoring' || event.scoring === true) && (period === null || fold(event.period) === period));
  const newer = a.after_seq === undefined ? kept : kept.filter((event) => event.seq > (a.after_seq as number));
  const plays = a.after_seq === undefined ? newer.slice(-last) : newer.slice(0, last);
  const more = newer.length > plays.length;
  // Everything up to last_seq that matches has been shown, unless more is true: then it is the last play shown.
  const seq = more ? plays[plays.length - 1].seq : Math.max(lastSeq(state), a.after_seq ?? 0);

  const lines: string[] = [];
  const away = codeOf(state, 'away');
  const home = codeOf(state, 'home');
  const teams = started(state.phase) ? `${away} ${num(state.away.score)} at ${home} ${num(state.home.score)}` : `${away} at ${home}`;
  const filters = [a.only === 'scoring' && 'scoring plays', period !== null && `period ${tidy(a.period, 12)}`].filter(Boolean).join(', ');
  if (!started(state.phase) && state.eventCount === 0) {
    lines.push(`No plays yet: ${teams}, ${state.phase === 'pre' ? `starts ${startAt(state.start, undefined)}` : PHASE_WORDS[state.phase].toLowerCase()} (${state.key}).`);
  } else if (plays.length === 0) {
    lines.push(a.after_seq !== undefined ? `No plays after #${a.after_seq} yet${filters ? ` (${filters})` : ''}: ${teams}, ${PHASE_WORDS[state.phase]}.` : `No ${filters || 'plays'} in ${teams} (${state.key}).`);
  } else {
    lines.push(`${teams}, ${PHASE_WORDS[state.phase]}: plays #${plays[0].seq} to #${plays[plays.length - 1].seq} of ${state.eventCount}${filters ? `, ${filters}` : ''}, oldest first (${state.key}).`);
    lines.push(...plays.map((event) => playLine(event, state)));
    if (more) lines.push(a.after_seq === undefined ? `Plays before #${plays[0].seq} not shown: after_seq 0 reads from the first.` : `More plays after #${seq}: ask again with after_seq ${seq}.`);
  }
  lines.push(`Source: ${cleanOutside(state.source.name, 40)} (${state.source.url}), read ${stamp(state.observed)}. Play text is the source's own, quoted.`);

  const keep = { ...(a.only === 'scoring' ? { only: 'scoring' } : {}), ...(a.period !== undefined ? { period: a.period } : {}) };
  const next: Next | undefined = more && a.after_seq !== undefined ? { tool: 'get_plays', arguments: { game: state.key, after_seq: seq, ...keep }, why: 'more plays' } : nextFor(state, now, seq, keep);
  return ok(
    { type: 'plays', ...stateFields(state), ...(next ? { next } : {}), key: state.key, plays: plays.map((event) => playOut(event, state)), last_seq: seq, event_count: state.eventCount, more },
    lines.join('\n'),
  );
}

/** A per-isolate count: breaks a tie between two views made in the same millisecond. */
let viewSeq = 0;

/** The state for the view's first paint, at most VIEW_MAX characters: the oldest events go first when it is over. */
function viewState(state: GameState): GameState {
  let view = state;
  while (JSON.stringify(view).length > VIEW_MAX && view.events.length > 0) {
    view = { ...view, events: view.events.slice(Math.max(1, Math.floor(view.events.length / 4))) };
  }
  return view;
}

async function showRun(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const now = ctx.now();
  const read = readArgs<ShowArgs>(args, SHOW_DEF, now);
  if (!read.ok) return read.result;
  const a = read.value;
  const refused = checkDate(a.date, 'show_game', now);
  if (refused) return refused;
  const found = await pick(a.game, a.date, 'show_game', ctx, now);
  if ('result' in found) return found.result;

  let state: GameState;
  try {
    state = currentState(await readGame(ctx.env, found.key), ctx.now());
  } catch (err) {
    return engineFail(err, call('show_game', { game: found.key }), now);
  }
  const drawing = renderText(state); // clean() turned every backtick in feed text into a quote: nothing can close the fence
  const lines: string[] = [];
  lines.push('```text', drawing, '```');
  if (!SURFACES.has(state.sport)) lines.push(`No drawing of the playing surface for ${state.sport} yet: the scoreboard only.`);
  lines.push(`Read ${stamp(state.observed)}.${addressLine(state.source.url)}`);
  const next = nextFor(state, now);
  return ok(
    {
      type: 'drawing',
      ...stateFields(state),
      ...(next ? { next } : {}),
      key: found.key,
      seq: ++viewSeq,
      createdAt: now,
      // found.key passed the key pattern and the adapter before any read, so the address is built from nothing else.
      stream: `${SITE}/api/game/${found.key}/stream`,
    },
    lines.join('\n'),
    { [VIEW_META_KEY]: viewState(state) },
  );
}

export const listGames: Tool = { def: LIST_DEF, run: listRun };
export const getGame: Tool = { def: GAME_DEF, run: gameRun };
export const getPlays: Tool = { def: PLAYS_DEF, run: playsRun };
export const showGame: Tool = { def: SHOW_DEF, run: showRun };
