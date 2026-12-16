// get_odds: the current prices for one game from a sportsbook and a prediction market that publish them openly,
// read only through the Reader (worker/src/odds/read.ts), at most three reads a call: Kambi's league list (Unibet's
// book), then Kalshi by a ticker built for the game, then Polymarket by a slug built the same way, only when Kalshi
// matched nothing. With movement: true and a Polymarket market matched, one more read: that market's own price
// history. Each price that changed is kept in OddsBook, so an answer can say how a price moved since Shortstop first
// saw it. Facts only: every answer says it gives no picks, and nothing says where betting is legal.
//
// It runs as a tool and inside ask_sports too, so it never assumes the model called it: everything it
// needs is in its arguments and its context, and a bare ToolContext (no profile, no store) still answers.

import { EngineError, getBoard, getGame as readGame } from '../engine.ts';
import type { GameRef } from '../model.ts';
import { TEAMS, teamsNamed } from '../teams.ts';
import type { Team } from '../teams.ts';
import { fold } from '../registry.ts';
import { annotations, cleanBody, cleanOutside, fail, ok, outputSchema, readArgs, stamp } from './answer.ts';
import { ODDS_OP, OPEN, idParts, personal, quoteKey } from './contracts.ts';
import type { Form, MarketKind, OddsBoard, OddsFormat, OddsQuote, PersonalContext } from './contracts.ts';
import { currentSlate, matchTeam } from './games.ts';
import { freshReadReply } from './read.ts';
import { isFresh } from '../freshness.ts';
import type { SourceCite, Tool, ToolContext, ToolDef, ToolResult } from './types.ts';
import { defaultFormat, price, regionOf } from '../odds/convert.ts';
import { extractHistory, extractKalshi, extractKambi, extractPolymarket, teamOf } from '../odds/extract.ts';
import type { OddsGame } from '../odds/extract.ts';
import { OddsReadError, readEndpoint } from '../odds/read.ts';
import type { OddsRead } from '../odds/read.ts';
import { sha256hex } from '../profile/tokens.ts';
import {
  HISTORY_INTERVAL, KALSHI, KAMBI, LEAGUES, LEAGUE_NAMES, LEAGUE_SPORT, PICKS, POLYMARKET, POLYMARKET_HISTORY, WHERE,
  kalshiTicker, kambiPick, marketCode, polymarketSlug, usDay,
} from '../odds/where.ts';

const TITLE = 'Odds and market prices';
const BUDGET = 2_500; // characters of answer text
const MOST_READS = 3; // a fourth only for a matched market's price history
const AHEAD_MS = 8 * 86_400_000; // a team's next game, with no date
const STARTED_MS = 4 * 3_600_000; // a game that started this long ago still counts as now (prices in play)
const WINDOW_MS = 12 * 3_600_000; // with a date: a start within 12 hours of that day
const START_TOLERANCE_MS = 15 * 60_000; // source starts can differ slightly; never choose between two games in this window
const KEY_SHAPE = /^[a-z0-9-]{1,20}\.[a-z0-9-]{1,20}\.[A-Za-z0-9_-]{1,40}$/;
// A competition or an award rather than one game: a futures question, which ask_sports routes (E6).
const FUTURES = /\b(super\s*bowl|stanley\s*cup|world\s*series|(?:nba\s+)?finals|championships?|champions?|title|mvp|cy\s*young|heisman|rookie\s+of\s+the\s+year|to\s+win\s+the|futures?|outrights?|pennant|playoffs?|conference|division|awards?|golden\s+boot|ballon\s+d.?or|(?:fa|league|mls|world|gold|carabao)?\s*cup)\b/i;
// A market lists a game by its US day only: taken as an evening start there (23:00Z is 6 PM Eastern) to order it.
const DAY_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const startOf = (start: string) => Date.parse(DAY_ONLY.test(start) ? `${start}T23:00:00Z` : start);
const VERSUS = /\s(?:vs?\.?|versus|at|@|-)\s/i;

const SOURCE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  [KAMBI]: 'Unibet', [KALSHI]: 'Kalshi', [POLYMARKET]: 'Polymarket', [POLYMARKET_HISTORY]: 'Polymarket',
});

const DEF: ToolDef = {
  name: 'get_odds',
  title: TITLE,
  description: 'Returns current moneyline prices for one game from sportsbooks and prediction markets that publish them openly, each with its source and when it was read, and with movement: true how the prices have moved. Spread and total markets are not covered yet. Prices print as American, decimal or fractional odds, or as a probability. Facts only: no picks, predictions or advice, and nothing about where betting is legal. Takes a game key or a team name; season-long futures such as championship or award odds go through ask_sports. Leagues: NHL, MLB, NFL, NBA, college football, Premier League, MLS.',
  inputSchema: {
    type: 'object',
    properties: {
      game: { type: 'string', minLength: 2, maxLength: 60, description: 'Game key from list_games, or a team name, city or code.' },
      league: { type: 'string', enum: [...LEAGUES], description: "Needed only with a college team; other teams' leagues are known from their names." },
      date: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$', description: "With a team name only: the game day. Without it, the team's next game in the coming 8 days." },
      market: { type: 'string', enum: ['moneyline', 'spread', 'total'], description: "Default 'moneyline'. Spread and total currently return not-covered with a moneyline next step." },
      odds_format: { type: 'string', enum: ['american', 'decimal', 'fractional', 'probability'], description: "Default: the profile's, else by the app's or profile's region (fractional in GB and IE, American in US and CA, decimal elsewhere), else American." },
      movement: { type: 'boolean', description: 'Also show how the prices have moved. Default false.' },
      timezone: { type: 'string', maxLength: 40, description: "IANA time zone for the start time, e.g. 'America/New_York'. Default: the app's, else the profile's, else UTC." },
      width: { type: 'string', enum: ['narrow', 'wide'], description: "Table width: 'narrow' (34 columns) or 'wide' (72)." },
    },
    required: ['game'],
    additionalProperties: false,
  },
  outputSchema: outputSchema({ board: { type: 'object' } }),
  annotations: annotations(TITLE),
  securitySchemes: OPEN,
  _meta: { securitySchemes: OPEN, 'openai/toolInvocation/invoking': 'Reading prices', 'openai/toolInvocation/invoked': 'Prices read' },
};

interface OddsArgs {
  game: string; league?: string; date?: string; market?: MarketKind; odds_format?: OddsFormat; movement?: boolean;
  timezone?: string; width?: 'narrow' | 'wide';
}

/** The game the prices are for, once it is known. */
interface Target { key: string | null; away: string; home: string; start: string; awayName?: string; homeName?: string; identity?: string; dayUnique?: boolean;
  validation?: { observed: string; freshUntil?: string } | OddsRead }

/** Everything the reads gave, for the answer. */
interface Reads {
  count: number;
  quotes: OddsQuote[];
  missing: Array<{ source: string; why: string }>;
  failures: OddsReadError[];
  done: Array<{ source: string; read: OddsRead }>;
  history: { selection: string; points: Array<{ at: number; decimal: number }>; read: OddsRead } | null;
}

const call = (tool: string, args: Record<string, unknown>) => `${tool} ${JSON.stringify(args)}`;
// Addresses in the Reader's reasons, as read_sports_source removes them.
const LINK = /(?<![a-z0-9+.-])[a-z0-9+.-]*:\/\/\S*|\bwww\.\S+/gi;

/** A Reader's reason as one short line: nothing hidden, no link, hosts kept whole (cleanOutside would split them). */
function reasonLine(text: string, max = 160): string {
  const t = cleanBody(String(text).slice(0, 2048)).replace(LINK, '(link removed)').replace(/`/g, "'").replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}
const nameOf = (source: string) => SOURCE_NAMES[source] ?? source;
const label = (q: OddsQuote) => (q.label ? q.label.replace(' (Kambi)', '') : nameOf(q.source));
const iso = (at: number) => new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z');

// ---- the zone, the format ----

function zoneOk(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The zone a start prints in: the call's, the app's hint, the profile's, else UTC. */
function zoneOf(a: OddsArgs, ctx: PersonalContext): string {
  for (const zone of [a.timezone, ctx.surface.hints?.timezone, ctx.caller?.prefs.timezone]) if (typeof zone === 'string' && zone && zoneOk(zone)) return zone;
  return 'UTC';
}

/** The format: the call's, the profile's, the region of the language resolved (the app's hint, else the profile's), else American. */
function formatOf(a: OddsArgs, ctx: PersonalContext): OddsFormat {
  if (a.odds_format) return a.odds_format;
  const saved = ctx.caller?.prefs.odds;
  if (saved && saved !== 'off') return saved;
  return defaultFormat(regionOf(ctx.surface.hints?.locale ?? ctx.caller?.prefs.locale));
}

const DAY_FORMAT = (zone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });

/** 'tonight 7:00 PM EST', 'tomorrow 1:00 PM EST', 'Sunday 1:00 PM EST', 'Dec 27 1:00 PM EST', 'started 7:08 PM EST'. */
function when(start: string, now: number, zone: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(start)) {
    const at = Date.parse(`${start}T12:00:00Z`);
    return `on ${new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(at)}`;
  }
  const at = Date.parse(start);
  const time = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(at)
    .replace(/\bGMT\+0(?![\d:])/, 'GMT');
  if (at <= now) return `started ${time}`;
  const days = DAY_FORMAT(zone);
  const dayNumber = (t: number) => Date.parse(`${days.format(t)}T00:00:00Z`) / 86_400_000;
  const ahead = dayNumber(at) - dayNumber(now);
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', hourCycle: 'h23' }).format(at));
  if (ahead === 0) return `${hour >= 17 ? 'tonight' : 'today'} ${time}`;
  if (ahead === 1) return `tomorrow ${time}`;
  if (ahead < 7) return `${new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'long' }).format(at)} ${time}`;
  return `${new Intl.DateTimeFormat('en-US', { timeZone: zone, month: 'short', day: 'numeric' }).format(at)} ${time}`;
}

// ---- the game asked about ----

type Asked =
  | { league: string; team: Team | null; rival: Team | null; words: string; key: string | null }
  | { result: ToolResult };

const COVERED = Object.keys(WHERE);
const TEAM_LEAGUES = new Set(['nhl', 'mlb', 'nfl', 'nba', 'premier-league', 'mls']);

/** The league and team(s) a call names, from a key, the league argument or the team vocabulary; or the refusal. */
function asked(a: OddsArgs, now: number): Asked {
  const query = a.game.trim();
  const shown = KEY_SHAPE.test(query) ? query : cleanOutside(query, 60);
  if (KEY_SHAPE.test(query)) {
    const prefix = query.split('.').slice(0, 2).join('.');
    const league = COVERED.find((l) => WHERE[l].prefix === prefix);
    if (!league) {
      return { result: fail('not-covered', `Prices are read for NHL and MLB game keys, and "${shown}" is neither.`,
        `For other leagues give a team name (${COVERED.map((l) => LEAGUE_NAMES[l]).join(', ')}). Other odds sources are in find_sports_sources.`,
        call('find_sports_sources', { data: 'odds' }), now) };
    }
    return { league, team: null, rival: null, words: query, key: query };
  }
  if (FUTURES.test(query)) {
    const question = /\b(odds|futures?|outrights?)\b/i.test(query) ? shown : `${shown} odds`;
    return { result: fail('not-covered', `"${shown}" is a competition or an award, not one game: get_odds prices one game.`,
      'Season-long futures, such as championship or award odds, are answered by ask_sports from a futures source.',
      call('ask_sports', { question }), now) };
  }
  if (a.league && !WHERE[a.league]) {
    return { result: fail('not-covered', `No ${LEAGUE_NAMES[a.league] ?? a.league} prices are read yet: its book list held no prices when it was checked.`,
      'Other odds sources for it are in find_sports_sources.', call('find_sports_sources', { data: 'odds', sport: LEAGUE_SPORT[a.league] ?? 'basketball' }), now) };
  }
  const named = teamsNamed(query);
  const leagues = a.league ? [a.league] : [...new Set(named.map((t) => t.league))];
  const covered = leagues.filter((l) => WHERE[l]);
  if (!covered.length) {
    if (leagues.length) {
      const l = leagues[0];
      return { result: fail('not-covered', `No ${LEAGUE_NAMES[l] ?? l.toUpperCase()} prices are read here: get_odds covers ${COVERED.map((x) => LEAGUE_NAMES[x]).join(', ')}.`,
        'Other odds sources are in find_sports_sources.', call('find_sports_sources', { data: 'odds', sport: LEAGUE_SPORT[l] ?? 'all' }), now) };
    }
    return { result: fail('no-match', `No team Shortstop knows is named "${shown}".`,
      'A team name, city or code; a college team needs league (college-football).', call('list_games', a.date ? { date: a.date } : {}), now) };
  }
  if (covered.length > 1) {
    const each = covered.map((l) => `${named.filter((t) => t.league === l).map((t) => t.name).join(', ')} (${LEAGUE_NAMES[l]})`).join('; ');
    return { result: fail('bad-argument', `"${shown}" names teams in ${covered.length} leagues: ${each}.`, 'Give the league, or the full team name.',
      call('get_odds', { game: shown, league: covered[0], ...(a.date ? { date: a.date } : {}) }), now) };
  }
  const league = covered[0];
  const mine = named.filter((t) => t.league === league);
  if (!TEAM_LEAGUES.has(league)) return { league, team: null, rival: null, words: query, key: null };
  if (mine.length === 0) {
    return { result: fail('no-match', `No ${LEAGUE_NAMES[league]} team is named "${shown}".`, 'A team name, city or code.',
      call('list_games', a.date ? { date: a.date } : {}), now) };
  }
  if (mine.length === 2 && VERSUS.test(` ${query} `)) return { league, team: mine[0], rival: mine[1], words: query, key: null };
  if (mine.length > 1) {
    const one = teamOf(query, league);
    if (one) return { league, team: one, rival: null, words: query, key: null };
    return { result: fail('bad-argument', `"${shown}" names ${mine.length} ${LEAGUE_NAMES[league]} teams: ${mine.map((t) => t.name).join(', ')}.`,
      'Give the full team name or its code.', call('get_odds', { game: mine[0].name, ...(a.league ? { league } : {}), ...(a.date ? { date: a.date } : {}) }), now) };
  }
  return { league, team: mine[0], rival: null, words: query, key: null };
}

/** The game on Part A's slate, for an NHL or MLB key or team: its key, codes and start. Null when it is not there. */
async function onSlate(ctx: PersonalContext, league: string, team: Team | null, key: string | null, date: string | undefined): Promise<Target | null> {
  const prefix = WHERE[league].prefix;
  if (!prefix || (!team && !key)) return null;
  try {
    const slate = currentSlate(await getBoard(ctx.env, date), ctx.now());
    const games = slate.games.filter((g) => g.key.startsWith(`${prefix}.`));
    const asTarget = (g: GameRef): Target => ({
      key: g.key, away: g.away.code, home: g.home.code, start: g.start, awayName: g.away.name, homeName: g.home.name,
      validation: { observed: g.observed, freshUntil: g.freshUntil },
      dayUnique: games.some((other) => other.key === g.key)
        && games.filter((other) => other.away.code === g.away.code && other.home.code === g.home.code && usDay(other.start) === usDay(g.start)).length === 1,
    });
    if (key) {
      const found = games.find((g) => g.key === key);
      if (found) return asTarget(found);
      const state = await readGame(ctx.env, key);
      return isFresh(state, ctx.now()) ? asTarget(state) : null;
    }
    const found = matchTeam(team!.code, games).filter((g) => g.home.code === team!.code || g.away.code === team!.code);
    return found[0] ? asTarget(found[0]) : null;
  } catch (err) {
    if (key && err instanceof EngineError && err.status !== 404) throw err;
    return null; // the engine is busy or the key is unknown: the books' own lists still find the game
  }
}

/** Whether a side of a listed game is the team asked about: by code, else by its folded name (college). */
function isTeam(side: string, sideName: string | undefined, team: Team | null, words: string): boolean {
  if (team) return side === team.code;
  const w = fold(words);
  const n = fold(sideName ?? side);
  return w.length >= 3 && (` ${n} `.includes(` ${w} `) || ` ${w} `.includes(` ${n} `));
}

/** The game in a book's list: the asked team's (and rival's) next one, on the date when one is given. */
function findGame(games: OddsGame[], want: { team: Team | null; rival: Team | null; words: string; target: Target | null }, date: string | undefined, now: number, zone: string): OddsGame | null {
  const at = (g: OddsGame) => startOf(g.start);
  if (want.target) {
    const target = want.target;
    if (DAY_ONLY.test(target.start) || !Number.isFinite(Date.parse(target.start))) return null;
    const matches = games.filter((g) => g.away === target.away && g.home === target.home && !DAY_ONLY.test(g.start)
      && Math.abs(Date.parse(g.start) - Date.parse(target.start)) <= START_TOLERANCE_MS);
    return matches.length === 1 ? matches[0] : null;
  }
  const matches = games.filter((g) => {
    const has = (t: Team | null, words: string) => isTeam(g.away, g.awayName, t, words) || isTeam(g.home, g.homeName, t, words);
    if (!has(want.team, want.words)) return false;
    return !want.rival || has(want.rival, want.rival.name);
  });
  const timed = matches.filter((g) => Number.isFinite(at(g))).sort((x, y) => at(x) - at(y));
  const unique = (game: OddsGame | undefined) => game
    && timed.filter((other) => other.away === game.away && other.home === game.home && at(other) === at(game)).length === 1 ? game : null;
  if (date) {
    const local = timed.find((g) => (DAY_ONLY.test(g.start) ? g.start === date : DAY_FORMAT(zone).format(at(g)) === date));
    if (local) return unique(local);
    const day = Date.parse(`${date}T00:00:00Z`);
    return unique(timed.find((g) => at(g) >= day - WINDOW_MS && at(g) < day + 86_400_000 + WINDOW_MS));
  }
  return unique(timed.find((g) => at(g) >= now - STARTED_MS && at(g) <= now + AHEAD_MS));
}

// ---- the reads ----

/** One read, counted; a failure becomes a missing line and is kept for the refusal. */
async function attempt(ctx: PersonalContext, reads: Reads, source: string, endpoint: string, params: Record<string, string>, pick: string): Promise<OddsRead | null> {
  reads.count++;
  try {
    const read = await readEndpoint(ctx, source, endpoint, params, pick);
    reads.done.push({ source, read });
    return read;
  } catch (err) {
    const e = err instanceof OddsReadError ? err : new OddsReadError('source-down', 'the read failed');
    reads.failures.push(e);
    const what = e.code === 'not-found' ? `no game at ${Object.values(params)[0] ?? 'that address'}` : reasonLine(e.message);
    reads.missing.push({ source, why: what });
    return null;
  }
}

const stamped = (quotes: OddsQuote[], read: OddsRead): OddsQuote[] => quotes.map((q) => ({ ...q, readAt: read.readAt, url: read.url }));

/** Later reads and store operations must not extend an earlier source's deadline. */
function currentReads(reads: Reads, started: number, now: number): void {
  for (const done of reads.done) {
    if (freshReadReply(done.read, started, now)) continue;
    reads.missing.push({ source: done.source, why: 'its source validation expired during this request' });
    reads.failures.push(new OddsReadError('source-down', 'source validation expired', done.read.url));
  }
  reads.done = reads.done.filter((done) => freshReadReply(done.read, started, now));
  reads.quotes = reads.quotes.filter((quote) => reads.done.some((done) => done.source === quote.source && done.read.url === quote.url && done.read.readAt === quote.readAt));
  if (reads.history && !reads.done.some((done) => done.read === reads.history!.read)) reads.history = null;
}

// ---- the answer ----

const FAVOURITE = '*';

/** The codes of the caller's favourite teams. */
function favourites(ctx: PersonalContext, league: string): Set<string> {
  const out = new Set<string>();
  for (const id of ctx.caller?.prefs.favorites.teams ?? []) {
    const parts = idParts(id);
    const team = parts?.kind === 'team' ? TEAMS.find((t) => t.id === id) : undefined;
    if (team && team.league === league) out.add(team.code);
  }
  return out;
}

function sentences(rows: Array<{ name: string; prices: Array<[string, string]> }>): string[] {
  return rows.map((r) => `${r.name}: ${r.prices.map(([sel, p]) => `${sel} ${p}`).join(', ')}.`);
}

async function run(args: Record<string, unknown>, ctx0: ToolContext): Promise<ToolResult> {
  const ctx = personal(ctx0);
  const now = ctx.now();
  const read = readArgs<OddsArgs>(args, DEF, now);
  if (!read.ok) return read.result;
  const a = read.value;
  if (a.timezone !== undefined && !zoneOk(a.timezone)) {
    return fail('bad-argument', `"${cleanOutside(a.timezone, 40)}" is not a time zone.`, "An IANA zone such as 'America/New_York' or 'Europe/London'.",
      call('get_odds', { ...a, timezone: '<timezone>' }), now);
  }
  if (a.date !== undefined && (Number.isNaN(Date.parse(`${a.date}T00:00:00Z`)) || new Date(`${a.date}T00:00:00Z`).toISOString().slice(0, 10) !== a.date)) {
    return fail('bad-argument', `"${a.date}" is not a date.`, 'A date as YYYY-MM-DD.', call('get_odds', { ...a, date: '<date>' }), now);
  }
  const market: MarketKind = a.market ?? 'moneyline';
  const zone = zoneOf(a, ctx);
  const format = formatOf(a, ctx);

  const who = asked(a, now);
  if ('result' in who) return who.result;
  const { league } = who;
  const where = WHERE[league];

  if (market !== 'moneyline') {
    return fail('not-covered', `${market === 'spread' ? 'Spread' : 'Total'} prices are not read yet: Unibet's league list carries only its main market, and the Kalshi and Polymarket markets read here are moneylines.`,
      'The moneyline for the same game is read now; other odds sources are in find_sports_sources.',
      call('get_odds', { game: a.game.trim(), ...(a.league ? { league: a.league } : {}), ...(a.date ? { date: a.date } : {}), market: 'moneyline' }), now);
  }

  const reads: Reads = { count: 0, quotes: [], missing: [], failures: [], done: [], history: null };
  let target: Target | null;
  try { target = await onSlate(ctx, league, who.team, who.key, a.date); }
  catch (err) {
    return fail(err instanceof EngineError && err.status === 503 ? 'busy' : 'source-down', 'The requested game could not be validated.', 'No expired game state is used to select its prices.', call('get_odds', { ...a }), now);
  }
  if (who.key && !target) {
    return fail('no-match', `No game with the key "${who.key}" is on the slate now.`, 'A key from list_games, or a team name.',
      call('list_games', {}), now);
  }

  // 1. Kambi's league list: the game (when the slate did not give it) and the book's price.
  const kambi = await attempt(ctx, reads, KAMBI, where.kambi.endpoint, where.kambi.params, kambiPick(league));
  if (kambi) {
    const games = extractKambi(kambi.json, market, league);
    const game = findGame(games, { team: who.team, rival: who.rival, words: who.words, target }, a.date, now, zone);
    if (game) {
      target ??= { key: null, away: game.away, home: game.home, start: game.start, awayName: game.awayName, homeName: game.homeName,
        validation: kambi,
        dayUnique: games.filter((other) => other.away === game.away && other.home === game.home && usDay(other.start) === usDay(game.start)).length === 1 };
      if (game.quotes.length) reads.quotes.push(...stamped(game.quotes, kambi));
      else reads.missing.push({ source: KAMBI, why: 'lists no price for this game now' });
    } else if (target) {
      reads.missing.push({ source: KAMBI, why: 'does not list this game now' });
    }
  }

  // 2. Kalshi: by the ticker built for the game; its games list only when no ticker can be built.
  let marketMatched = false;
  if (where.kalshi && reads.count < MOST_READS) {
    const series = where.kalshi;
    const code = (c: string) => marketCode('kalshi', league, c);
    const ticker = target ? kalshiTicker(series, target.start, code(target.away), code(target.home)) : '';
    const unambiguous = !ticker || target?.dayUnique === true;
    if (!unambiguous) reads.missing.push({ source: KALSHI, why: 'a day-only market cannot distinguish this game from another same-day game' });
    const got = !unambiguous ? null : ticker
      ? await attempt(ctx, reads, KALSHI, 'event', { eventTicker: ticker }, PICKS.kalshiEvent)
      : who.team ? await attempt(ctx, reads, KALSHI, 'games', { series, limit: '20' }, PICKS.kalshiGames) : null;
    if (got) {
      const games = extractKalshi(got.json, league);
      const game = ticker
        ? target?.dayUnique === true ? games.find((g) => g.id === ticker) : undefined
        : findGame(games, { team: who.team, rival: who.rival, words: who.words, target: null }, a.date ? usDay(a.date) : undefined, now, 'America/New_York');
      if (game && !target) target = { key: null, away: game.away, home: game.home, start: game.start, validation: got, identity: game.id ? `${KALSHI}:${game.id}` : undefined };
      if (game?.quotes.length) {
        reads.quotes.push(...stamped(game.quotes, got));
        marketMatched = true;
      } else {
        reads.missing.push({ source: KALSHI, why: game ? 'lists no price for this game now' : 'lists no market for this game' });
      }
    }
  }

  // 3. Polymarket, only when Kalshi matched nothing: the moneyline market by the slug built for the game.
  let tokens: Record<string, string> | undefined;
  if (where.polymarket && !marketMatched && reads.count < MOST_READS) {
    const code = (c: string) => marketCode('polymarket', league, c);
    const slug = target ? polymarketSlug(where.polymarket, code(target.away), code(target.home), usDay(target.start)) : '';
    if (slug) {
      const got = await attempt(ctx, reads, POLYMARKET, 'market', { slug }, PICKS.polymarketMarket);
      if (got) {
        const game = findGame(extractPolymarket(got.json, league), { team: who.team, rival: who.rival, words: who.words, target }, a.date, now, zone);
        if (game?.quotes.length) {
          reads.quotes.push(...stamped(game.quotes, got));
          marketMatched = true;
          tokens = game.tokens;
        } else {
          reads.missing.push({ source: POLYMARKET, why: game ? 'its market is closed or has no price now' : 'lists no market for this game' });
        }
      }
    } else if (!target) {
      reads.missing.push({ source: POLYMARKET, why: 'no game was found to build its address from' });
    }
  }

  currentReads(reads, now, ctx.now());
  // Every read failed: the Reader busy, else the sources down, each with its reason. Else the lists read had no game.
  const everyFailed = reads.count > 0 && reads.done.length === 0;
  const busy = reads.failures.find((f) => f.code === 'busy');
  if (!target || !reads.quotes.length) {
    if (everyFailed && busy) return busyResult(busy, a, now);
    if (everyFailed || (target && !reads.quotes.length)) {
      const what = target ? `${target.away} at ${target.home}` : `${LEAGUE_NAMES[league]} games`;
      return fail('source-down', `No price could be read for ${what}: ${missingWords(reads.missing) || 'no source answered'}.`,
        'Try again shortly; other odds sources are in find_sports_sources.', call('find_sports_sources', { data: 'odds', sport: LEAGUE_SPORT[league] }), now);
    }
    const team = who.team ? who.team.name : `"${cleanOutside(who.words, 60)}"`;
    const failed = reads.missing.length ? ` Not read: ${missingWords(reads.missing)}.` : '';
    return fail('no-match', `No ${LEAGUE_NAMES[league]} game for ${team} ${a.date ? `on ${a.date}` : 'in the coming 8 days'} in the lists read.${failed}`,
      a.date ? 'Another date, or no date for the next game.' : 'A game key or another team.', call('list_games', a.date ? { date: a.date } : {}), now);
  }

  // 4. With movement asked and a market matched: that market's own price history, the only fourth read.
  if (a.movement && marketMatched && tokens) {
    const selection = target.away in tokens ? target.away : Object.keys(tokens)[0];
    const got = await attempt(ctx, reads, POLYMARKET_HISTORY, 'price-history', { tokenId: tokens[selection], interval: HISTORY_INTERVAL }, PICKS.history);
    if (got) reads.history = { selection, points: extractHistory(got.json), read: got };
  }

  // Keep the prices that changed, and read back what is kept for this game.
  const bookGame = await historyGame(league, target);
  currentReads(reads, now, ctx.now());
  const kept = bookGame && reads.quotes.length ? await record(ctx, bookGame, reads.quotes, now) : { series: {}, recorded: null };

  const reg = await ctx.registry().catch(() => null);
  const tiers = Object.fromEntries(reads.done.map((d) => [d.source, reg?.byId.get(d.source)?.tier ?? '']));
  currentReads(reads, now, ctx.now());
  if (!reads.quotes.length) return fail('source-down', 'No currently validated prices are available.', 'Expired prices are not served. Try again when the sources can be read.', call('get_odds', { ...a }), now);
  if (target.validation && !('readAt' in target.validation ? freshReadReply(target.validation, now, ctx.now()) : isFresh(target.validation, ctx.now()))) {
    return fail('source-down', 'The game identity could no longer be validated while prices were read.', 'No expired game facts are served. Try again when the sources can be read.', call('get_odds', { ...a }), now);
  }
  return answer(ctx, a, { league, market, format, zone, target, reads, kept, now, tiers });
}

function busyResult(busy: OddsReadError, a: OddsArgs, now: number): ToolResult {
  const wait = busy.retryAfterS !== undefined ? Math.max(1, Math.ceil(busy.retryAfterS)) : 30;
  return fail('busy', `The Reader is busy: ${reasonLine(busy.message, 120) || 'its reads are paced'}.`, 'The Reader paces its reads of every source for every caller together.',
    call('get_odds', { ...a }), now, wait);
}

function missingWords(missing: Array<{ source: string; why: string }>): string {
  return missing.map((m) => `${nameOf(m.source)}, ${m.why}`).join('; ');
}

/** A doubleheader has two histories: use the actual key, else a precise start or the source's own event identity. */
async function historyGame(league: string, target: Target): Promise<string | null> {
  if (target.key) return target.key;
  const at = Date.parse(target.start);
  const identity = DAY_ONLY.test(target.start) ? target.identity : Number.isFinite(at) ? iso(at) : undefined;
  if (!identity) return null;
  const key = `${league}:${target.away}-${target.home}:${identity}`;
  return key.length <= 120 && /^[\p{L}\p{N} .:_'&-]+$/u.test(key) ? key : `${league}:${await sha256hex(key)}`;
}

/** One record op to OddsBook. With no store (a bare context, or the store failing), nothing is kept and nothing breaks. */
async function record(ctx: PersonalContext, game: string, quotes: OddsQuote[], now: number): Promise<{ series: Record<string, Array<{ at: number; decimal: number }>>; recorded: boolean | null }> {
  try {
    const res = await ctx.odds.fetch(ODDS_OP, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'record', game, quotes, at: now }),
    });
    const body = (await res.json()) as { ok?: unknown; series?: unknown; recorded?: unknown };
    if (body.ok !== true || !body.series || typeof body.series !== 'object') return { series: {}, recorded: null };
    return { series: body.series as Record<string, Array<{ at: number; decimal: number }>>, recorded: body.recorded === false ? false : true };
  } catch {
    return { series: {}, recorded: null };
  }
}

interface Facts {
  league: string; market: MarketKind; format: OddsFormat; zone: string; target: Target; reads: Reads;
  kept: { series: Record<string, Array<{ at: number; decimal: number }>>; recorded: boolean | null }; now: number;
  tiers: Record<string, string>;
}

/** When a kept price was seen: '14:02Z' on this UTC day, 'Dec 14 14:02Z' before it. */
function seen(at: number, now: number): string {
  const time = `${iso(at).slice(11, 16)}Z`;
  if (iso(at).slice(0, 10) === iso(now).slice(0, 10)) return time;
  return `${new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(at)} ${time}`;
}

function answer(ctx: PersonalContext, a: OddsArgs, f: Facts): ToolResult {
  const { target, reads, format, kept } = f;
  const mine = favourites(ctx, f.league);
  const shownSide = (sel: string) => `${cleanOutside(sel, 40)}${mine.has(sel) ? FAVOURITE : ''}`;
  const awayShown = shownSide(target.away);
  const homeShown = shownSide(target.home);

  // One row a source, in the order read.
  const bySource = new Map<string, OddsQuote[]>();
  for (const q of reads.quotes) bySource.set(q.source, [...(bySource.get(q.source) ?? []), q]);
  const rows = [...bySource.values()].map((qs) => ({
    name: `${label(qs[0])}${qs[0].kind === 'market' ? ', market price' : ''}`,
    prices: qs.map((q) => [shownSide(q.selection), price(q.decimal, format)] as [string, string]),
  }));

  const first = `${awayShown} at ${homeShown}, ${when(target.start, f.now, f.zone)}. Moneyline; prices only, no picks.`;
  const form: Form = ctx.choose({ tool: 'get_odds', forms: ['narrow', 'text'], ...(a.width ? { width: a.width } : {}) });
  const fenced = (lines: string[]) => ['```text', ...lines, '```'];

  // A table only with 3 or more sources (decide()'s table count): each row is a source.
  let table: string[] | null = null;
  if (rows.length >= 3) {
    const sels = [...new Set(reads.quotes.map((q) => q.selection))];
    const drawn = ctx.draw(
      { kind: 'table', title: 'Moneyline', header: ['SOURCE', ...sels.map(shownSide)], keep: 1, align: ['left', ...sels.map(() => 'right' as const)],
        rows: [...bySource.values()].map((qs) => [label(qs[0]), ...sels.map((s) => { const q = qs.find((x) => x.selection === s); return q ? price(q.decimal, format) : '-'; })]) },
      form, { kind: 'table', count: rows.length, asked: false },
    );
    if (drawn && drawn.lines.length) table = [...fenced(drawn.lines), drawn.words];
  }
  const yours = [target.away, target.home].some((s) => mine.has(s)) ? [`${FAVOURITE} your team`] : [];

  // How prices moved since Shortstop first kept them: at most one clause unless movement was asked.
  const moved: string[] = [];
  const firsts: string[] = [];
  for (const q of reads.quotes) {
    const earliest = (kept.series[quoteKey(q)] ?? [])[0];
    const observed = Date.parse(q.readAt);
    if (!earliest || earliest.at >= (Number.isFinite(observed) ? observed : f.now)) continue; // this copy is not an earlier observation
    const then = price(earliest.decimal, format);
    const nowPrice = price(q.decimal, format);
    const side = cleanOutside(q.selection, 40);
    if (then !== nowPrice) moved.push(`${label(q)} ${side} was ${then} at ${seen(earliest.at, f.now)}.`);
    firsts.push(then === nowPrice
      ? `${label(q)} ${side}: ${nowPrice}, unchanged since first seen by Shortstop at ${seen(earliest.at, f.now)}.`
      : `${label(q)} ${side}: first seen by Shortstop at ${then} (${seen(earliest.at, f.now)}), now ${nowPrice}.`);
  }
  const movement: string[] = [];
  let spark: string[] | null = null;
  if (a.movement) {
    movement.push(...(firsts.length ? firsts : ['No earlier price kept for this game: Shortstop keeps a price when it changes, from the first time it is asked.']));
    if (kept.recorded === false) movement.push("Prices not recorded today: the day's ceiling for kept prices was reached.");
    const h = reads.history;
    if (h && h.points.length >= 2) {
      const pct = (d: number) => `${Math.round(1000 / d) / 10}%`;
      const p0 = h.points[0];
      const pn = h.points[h.points.length - 1];
      const title = `Polymarket, market price, ${cleanOutside(h.selection, 40)}`;
      movement.push(`${title}: ${pct(p0.decimal)} at ${stamp(iso(p0.at))} to ${pct(pn.decimal)} at ${stamp(iso(pn.at))}, ${h.points.length} points.`);
      if (h.points.length >= 5) {
        const drawn = ctx.draw(
          { kind: 'sparkline', title, values: h.points.map((p) => Math.round(10_000 / p.decimal) / 100), from: stamp(iso(p0.at)), to: stamp(iso(pn.at)), unit: '%' },
          form, { kind: 'series', count: h.points.length, asked: true },
        );
        if (drawn && drawn.lines.length) spark = [...fenced(drawn.lines), drawn.words];
      }
    } else if (h) {
      movement.push('Polymarket gave no price history for this market.');
    }
  } else if (moved.length) {
    movement.push(moved[0]);
  }

  const missing = reads.missing.length ? [`Not read: ${missingWords(reads.missing)}.`] : [];
  const readAts = reads.done.map((d) => d.read.readAt).sort((a, b) => Date.parse(a) - Date.parse(b));
  const asOf = readAts[0] ?? iso(f.now);
  const urls = [...new Set(reads.done.map((d) => d.read.url))];
  const footer = `Read ${stamp(asOf)} from ${urls.join(', ')}.`;

  // The budget: drop the pictures, then the missing line, before ever cutting a price.
  const compose = (pictures: boolean, withMissing: boolean) => [
    first, ...(pictures && table ? table : sentences(rows)), ...yours, ...movement, ...(pictures && spark ? spark : []),
    ...(withMissing ? missing : []), footer,
  ].join('\n');
  let text = compose(true, true);
  if (text.length > BUDGET) text = compose(false, true);
  if (text.length > BUDGET) text = compose(false, false);
  if (text.length > BUDGET) text = `${text.slice(0, BUDGET - 1)}…`;

  const board: OddsBoard = {
    game: { key: target.key, league: f.league, away: target.away, home: target.home, start: DAY_ONLY.test(target.start) ? null : target.start },
    market: f.market,
    quotes: reads.quotes,
    // The earliest snapshot Shortstop held before this read: one kept by this very call says nothing yet.
    first: Object.fromEntries(reads.quotes.flatMap((q) => {
      const earliest = kept.series[quoteKey(q)]?.[0];
      const observed = Date.parse(q.readAt);
      return earliest && earliest.at < (Number.isFinite(observed) ? observed : f.now) ? [[quoteKey(q), { at: iso(earliest.at), decimal: earliest.decimal }]] : [];
    })),
    missing: reads.missing,
  };
  const sources: SourceCite[] = reads.done
    .filter((d, i) => reads.done.findIndex((x) => x.read.url === d.read.url) === i)
    .map((d) => ({ id: d.source, name: nameOf(d.source), url: d.read.url, ...(f.tiers[d.source] ? { tier: f.tiers[d.source] } : {}), read_at: d.read.readAt }));
  const age = Math.max(0, ...reads.done.map((d) => d.read.ageS));
  const freshness = reads.done.map(({ read }) => ({ readAt: read.readAt, expiresAt: read.expiresAt, reusable: read.reusable, stale: false, ageS: read.ageS }));
  // The source that selected the game is a constituent too, even when a different source supplies its prices.
  if (target.validation && !('readAt' in target.validation)) freshness.push({ readAt: target.validation.observed,
    expiresAt: target.validation.freshUntil!, reusable: true, stale: false, ageS: Math.max(0, Math.floor((ctx.now() - Date.parse(target.validation.observed)) / 1000)) });
  const freshUntil = freshness.map((read) => read.expiresAt).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  return ok({ type: 'odds', as_of: asOf, fresh_until: freshUntil, reusable: freshness.every((read) => read.reusable), freshness, partial: reads.missing.length > 0, missing: reads.missing,
    stale: false, lag: { basis: 'cache', seconds: age }, sources, board, format }, text);
}

export const getOdds: Tool = { def: DEF, run };
