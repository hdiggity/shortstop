// ask_sports, the front door: a plain-language sports question, routed without a model to the tool that answers it.
// It reads date words and team names itself, then runs list_games, get_game, get_plays, show_game or
// find_sports_sources and hands back that tool's answer with the route it took. It reads no source and makes no
// request of its own beyond the slate the game tools read, and one call is one admission: the tools it runs
// inside are never admitted again.

import { adapters } from '../adapters/index.ts';
import { EngineError, getBoard } from '../engine.ts';
import type { Objects } from '../engine.ts';
import { findGame, slateDate, slateDateOk } from '../http.ts';
import type { GameRef, TeamSide } from '../model.ts';
import { SPORTS as SPORT_BOOK, dataOf } from '../registry.ts';
import type { SportBook } from '../registry.ts';
import { annotations, cleanOutside, cutText, fail, looksLikeAddress, ok, outputSchema, readArgs, stamp } from './answer.ts';
import { SPORTS as LIVE_SPORTS, getGame, getPlays, listGames, matchTeam, showGame } from './games.ts';
import { REGISTRY_CITE, makeFindSportsSources } from './sources.ts';
import type { AnswerLag, McpEnv, Next, Registry, Tool, ToolContext, ToolDef, ToolResult } from './types.ts';

const TITLE = 'Ask a sports question';
const CAP = 4_000; // characters of one answer at the most (A3: budget 1,500, cap 4,000)
const SLATE_LIMIT = 10; // games in a slate answer: about 1,100 characters
const PLAYS_LAST = 8; // plays in a plays answer: about 1,200 characters
const SOURCES_SHOWN = 3; // registry sources named in a hand-off
const FIND_LIMIT = 10; // sources asked of find_sports_sources, so that SOURCES_SHOWN are left after ask_sports' filters
const EARLY_HOUR = 5; // before 05:00 local time, 'today' and 'tonight' are still the night that began the day before
// Without a time zone the day is the live leagues' own: the NHL and MLB date their games in US Eastern time.
const LEAGUE_ZONE = 'America/New_York';
// A question that is a hand-off by its words (data no live feed has, or a pick) waits no longer than this on the
// slate, which only narrows its registry search: a cold board read can take twenty seconds.
const HANDOFF_SLATE_MS = 1_500;
const BUSY_S = 15;
const DAY_MS = 86_400_000;

const DEF: ToolDef = {
  name: 'ask_sports',
  title: TITLE,
  description:
    "Answers a plain-language sports question from live data: a score, what is happening in a game, whether and when a team plays, who won. It reads team names and words like 'tonight' or 'tomorrow' itself, so no game key is needed. The answer is one to three lines with the time it was true, how far behind the play it is, and the source's name and address. For a question no live feed here covers, it names registry sources that do, each with a ready read_sports_source call. It states facts only: no picks or predictions. It takes no web address.",
  inputSchema: {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        minLength: 3,
        maxLength: 400,
        description: "The question as asked, with any team, player, league or date in it. Examples: 'Bruins score', 'what time do the Leafs play tomorrow'.",
      },
      timezone: {
        type: 'string',
        maxLength: 40,
        description: "The person's IANA time zone, e.g. 'Europe/London', used for the day a question means and for printed times. Without one the day is US Eastern, the NHL's and MLB's, times print in UTC, and the answer says so.",
      },
    },
    required: ['question'],
    additionalProperties: false,
  },
  outputSchema: outputSchema({
    answered: { type: 'boolean' },
    route: { type: 'string', enum: ['game', 'plays', 'slate', 'drawing', 'sources', 'refused'] },
    games: { type: 'array', items: { type: 'string' } },
  }),
  annotations: annotations(TITLE),
};

// ---- The route ----

/**
 * Where a question goes. The plan's four shapes; a slate may also carry a sport and a phase, and a pick request
 * is a hand-off to odds and market sources (`pick`), with the team whose facts it gives.
 */
export type Route =
  | { kind: 'game' | 'plays' | 'drawing'; team: string; date?: string }
  | { kind: 'slate'; date?: string; league?: string; team?: string; sport?: string; phase?: SlatePhase }
  | { kind: 'sources'; sport?: string; data?: string; competition?: string; pick?: true; team?: string }
  | { kind: 'refuse'; code: 'bad-argument' | 'refused'; why: string };

/** What route() reads beside the question: the slate's games, and optionally the sport list and the registry. */
export interface RouteOptions {
  timezone?: string;
  now: number;
  teams: GameRef[];
  /** The sport vocabulary: sources/sports.json in the Worker, a fixture in tests. */
  book?: SportBook;
  /** With the registry, a competition it lists (such as 'Big Bash League') is recognised. */
  registry?: Registry;
}

type SlatePhase = 'live' | 'upcoming' | 'final';
type CueKind = 'game' | 'plays' | 'slate' | 'drawing' | 'pick';
type RouteName = 'game' | 'plays' | 'slate' | 'drawing' | 'sources' | 'refused';

/** Everything route() decides, and what the run needs beyond it. */
interface Plan {
  kind: 'game' | 'plays' | 'drawing' | 'slate' | 'sources' | 'pick' | 'refuse';
  refusal?: { code: 'bad-argument' | 'refused'; why: string };
  date?: string;
  dateWord?: string; // the date words as asked, when the date came from words
  team?: string; // the team as asked: the first mention on the slate, or the words that matched nothing
  keys: string[]; // the games to answer about
  matches: GameRef[]; // the games the team words matched
  league?: string;
  sport?: string;
  sportStrong: boolean; // named by its own name or id, not an alias
  liveSport: boolean;
  data?: string;
  dataWord?: string;
  hardData: boolean; // a kind of data no live feed here carries, asked for by name
  competition?: string;
  phrase?: string; // words that matched nothing: a team off the slate, a player, a competition
  only: 'scoring' | 'all';
  phase?: SlatePhase;
}

// ---- Words ----

const list = (text: string) => text.split(',').map((w) => w.trim()).filter(Boolean);

const STOP = new Set(list(
  'a, an, the, and, or, of, in, on, at, to, for, from, by, with, vs, versus, v, against, about, into, is, are, was, were, be, ' +
  'been, being, am, do, does, did, has, have, had, will, would, can, could, should, shall, may, might, must, what, which, ' +
  'who, whom, whose, how, why, where, me, my, i, you, your, we, our, us, they, their, them, he, him, his, she, her, it, its, ' +
  'this, that, these, those, there, here, s, t, d, ll, re, ve, m, please, tell, give, get, got, know, let, lets, any, ' +
  'anything, some, all, every, much, many, more, most, just, still, yet, so, too, very, really, also, then, than, if, as, ' +
  'out, off, not, no, yes, ok, okay, hi, hello, hey, thanks, thank, game, match, team, teams, sport, sports, league, ' +
  'season, playoff, playoffs, night, morning, evening, afternoon, day, days, week, weekend, last, next, go, going, gonna, ' +
  'latest, current, recent, update, updates, info, information, like, see, look, find, check, want, need',
));
// Team codes that are everyday words in lower case: as a code they count only when written in capitals.
const COMMON_CODES = new Set(list('car, pit, van, sea, min, mil, col, tex, ana, mia, la, ath'));
// Words a competition's name shares with many others: alone they name no competition.
const GENERIC = new Set(list(
  'league, cup, open, championship, championships, world, series, tour, national, international, premier, super, grand, ' +
  'prix, trophy, bowl, classic, division, conference, women, womens, men, mens, junior, senior, pro, professional, liga, ' +
  'serie, copa, american, european, asian, african, british, english, australian, canadian, major, minor, first, second',
));
// One-word league names that are everyday words.
const LEAGUE_SKIP = new Set(['rookie']);

const CUES = new Map<string, CueKind>();
const cue = (kind: CueKind, words: string) => list(words).forEach((w) => CUES.set(w, kind));
cue('pick', 'pick, picks, bet, bets, bet on, best bet, should i bet, who will win, who ll win, will win, will they win, ' +
  'going to win, gonna win, who wins, predict, prediction, predictions, parlay, parlays, favorite to win, favourite to win, ' +
  'over under, spread, point spread, puck line, run line, moneyline, money line');
cue('drawing', 'show, show me, watch, follow, track, draw, live view, scoreboard');
cue('plays', 'what happened, recap, goal, goals, run, runs, home run, home runs, homer, homers, scored, who scored, scoring, ' +
  'scoring plays, play by play, last play, latest play, all plays, every play, pbp');
cue('game', 'score, scores, final score, winning, losing, leading, trailing, ahead, behind, up, down, tied, who won, won, ' +
  'win, wins, lost, lose, beat, beaten, final, result, results, inning, innings, period, intermission, overtime, ot, ' +
  'shootout, now, right now, live, currently, status, how are, how is, how s, doing, count, outs, time left, over, ' +
  'finished, ended, started, in progress, going on, happening');
cue('slate', 'when, what time, time, schedule, scheduled, next game, next match, who plays, who is playing, who s playing, ' +
  'play, plays, playing, games, matches, fixture, fixtures, start, starts, starting, kick off, kickoff, puck drop, ' +
  'first pitch, tip off, slate, upcoming');
const ALL_PLAYS = new Set(list('play by play, last play, latest play, all plays, every play, pbp'));
const PHASE_OF = new Map<string, SlatePhase>([
  ...list('now, right now, live, currently, in progress, going on, happening, winning, losing, leading, trailing, tied, ahead, behind')
    .map((w) => [w, 'live'] as const),
  ...list('final, final score, result, results, won, who won, lost, beat, beaten, ended, finished').map((w) => [w, 'final'] as const),
  ...list('upcoming, start, starts, starting, next game, next match').map((w) => [w, 'upcoming'] as const),
]);
// Kinds of data the live game tools carry; any other kind asked for by name goes to the registry.
const LIVE_DATA = new Set(['live', 'scores', 'schedule', 'play-by-play']);
const SOFT_DATA: Record<string, string> = { game: 'scores', plays: 'play-by-play', slate: 'schedule', drawing: 'live' };

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const YESTERDAY = new Set(['yesterday', 'yesterdays', 'last night']);
const TOMORROW = new Set(['tomorrow', 'tomorrows', 'tmrw']);
const TONIGHT = new Set(['tonight', 'tonights', 'tonite', 'this evening']);
const TODAY = new Set(['today', 'todays', 'this morning', 'this afternoon']);
const PAST = new Set(['won', 'did', 'was', 'were', 'happened', 'lost', 'beat', 'scored', 'recap', 'final', 'result', 'results']);

/** Folded as list_games folds a team: no accents, lower case, one space between words. */
const fold = (text: unknown) =>
  typeof text === 'string'
    ? text.slice(0, 200).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    : '';

/** At most `max` characters, never splitting a character. */
const clip = (text: string, max: number) => [...text].slice(0, max).join('');

interface Tok { raw: string; f: string; caps: boolean; tag: string | null }

/** The question's words, folded one by one; `caps` marks a short word in capitals, such as 'PHI'. */
function tokens(question: string): Tok[] {
  const out: Tok[] = [];
  for (const raw of question.slice(0, 1_000).normalize('NFC').match(/[\p{L}\p{M}\p{N}]+/gu) ?? []) {
    const f = fold(raw).replace(/ /g, '');
    if (!f) continue;
    out.push({ raw, f, caps: /^\p{Lu}[\p{Lu}\p{N}]{1,3}$/u.test(raw), tag: null });
    if (out.length === 60) break;
  }
  return out;
}

/**
 * Tags the longest runs of free words, left to right, that `hit` accepts (at most `max` words a run), and returns
 * what each run gave. A word is free while it has no tag, unless `free` says otherwise.
 */
function scan<T>(toks: Tok[], max: number, tag: string, hit: (f: string, run: Tok[]) => T | null, free = (t: Tok) => t.tag === null) {
  const found: Array<{ at: number; len: number; value: T; raw: string }> = [];
  for (let i = 0; i < toks.length; i++) {
    for (let len = Math.min(max, toks.length - i); len >= 1; len--) {
      const run = toks.slice(i, i + len);
      if (!run.every(free)) continue;
      const value = hit(run.map((t) => t.f).join(' '), run);
      if (value === null || value === undefined) continue;
      for (const t of run) t.tag ??= tag;
      found.push({ at: i, len, value, raw: run.map((t) => t.raw).join(' ') });
      i += len - 1;
      break;
    }
  }
  return found;
}

// ---- Dates ----

const shift = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

function realDay(date: string): boolean {
  const at = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === date;
}

/** The date, hour and weekday (0 Sunday) in a time zone; UTC for none, or for one Intl does not know. */
function localDay(now: number, zone: string | undefined): { date: string; hour: number; weekday: number } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', { timeZone: zone ?? 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  } catch {
    return localDay(now, 'UTC');
  }
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const date = `${part('year')}-${part('month')}-${part('day')}`;
  return { date, hour: Number(part('hour')) % 24, weekday: new Date(`${date}T00:00:00Z`).getUTCDay() };
}

/**
 * The asker's day: the date in their zone (US Eastern without one), or the day before until 05:00 there, since a
 * night of games is one slate. 'today', 'tonight' and a question with no day all mean it.
 */
function askerDay(now: number, zone: string | undefined): string {
  const local = localDay(now, zone ?? LEAGUE_ZONE);
  return local.hour < EARLY_HOUR ? shift(local.date, -1) : local.date;
}

/** The first date the question names, and the words it was named in; tags every date word. */
function anchorOf(question: string, toks: Tok[], zone: string | undefined, now: number): { date?: string; word?: string } {
  const iso = /(?<![\d-])(\d{4}-\d{2}-\d{2})(?![\d-])/.exec(question);
  let found: { date?: string; word?: string } = iso && realDay(iso[1]) ? { date: iso[1] } : {};
  const local = localDay(now, zone ?? LEAGUE_ZONE);
  const past = toks.some((t) => PAST.has(t.f));
  for (let i = 0; i < toks.length; i++) {
    const two = i + 1 < toks.length ? `${toks[i].f} ${toks[i + 1].f}` : '';
    const len = YESTERDAY.has(two) || TONIGHT.has(two) || TODAY.has(two) ? 2 : 1;
    const w = len === 2 ? two : toks[i].f;
    let start = i;
    let date: string;
    if (YESTERDAY.has(w)) date = shift(local.date, -1);
    else if (TOMORROW.has(w)) date = shift(local.date, 1);
    else if (TONIGHT.has(w) || TODAY.has(w)) date = askerDay(now, zone);
    else if (WEEKDAYS.includes(w)) {
      const day = WEEKDAYS.indexOf(w);
      const ahead = (day - local.weekday + 7) % 7;
      const back = (local.weekday - day + 7) % 7;
      const before = toks[i - 1]?.f;
      if (before === 'next' || before === 'last' || before === 'this') start = i - 1;
      date = shift(local.date, before === 'next' ? ahead || 7 : before === 'last' ? -(back || 7) : past ? -back : ahead);
    } else continue;
    for (let k = i; k < i + len; k++) toks[k].tag = 'date';
    if (!found.date) found = { date, word: toks.slice(start, i + len).map((t) => t.raw).join(' ') };
    i += len - 1;
  }
  return found;
}

/**
 * The slate day a question means, as YYYY-MM-DD in `timezone` (US Eastern, the NHL's and MLB's, when none): an ISO
 * date in it, or today, tonight, last night, yesterday, tomorrow or a weekday (the coming one, or the last one when
 * the question asks about the past). Before 05:00 local time 'today' and 'tonight' are the night before. Undefined
 * when it names no day: ask_sports then takes the asker's day, the same one 'today' means.
 */
export function anchorDate(question: string, timezone: string | undefined, now: number): string | undefined {
  return anchorOf(question, tokens(question), timezone, now).date;
}

// ---- Teams, leagues and competitions ----

interface Mention { at: number; len: number; text: string; strength: number; games: GameRef[] }

/** How a run of words names one team, as games.ts scores it: 100 its code, 90 its name, 70 whole words, 40 a word's start. */
function sideScore(q: string, team: TeamSide, asCode: boolean, asName: boolean, asPrefix: boolean): number {
  const name = fold(team.name);
  if (asCode && q === fold(team.code)) return 100;
  if (!asName) return 0;
  if (q === name) return 90;
  if (` ${name} `.includes(` ${q} `)) return 70;
  if (asPrefix && ` ${name}`.includes(` ${q}`)) return 40;
  return 0;
}

/**
 * Team names on the slate the question uses, with list_games's matcher: every run of up to four words that names
 * a team, the strongest and longest first, none overlapping. Stricter than the matcher alone: a word in capitals
 * counts only as a code, an everyday word only as a code in capitals, and a word's start only from four letters.
 */
function mentionsOf(toks: Tok[], games: GameRef[]): Mention[] {
  if (!games.length) return [];
  const words = new Set<string>();
  for (const g of games) for (const team of [g.home, g.away]) for (const w of fold(team.name).split(' ')) if (w) words.add(w);
  const found: Mention[] = [];
  for (let i = 0; i < toks.length; i++) {
    for (let len = 1; len <= 4 && i + len <= toks.length; len++) {
      const run = toks.slice(i, i + len);
      if (!run.every((t) => t.tag === null)) break;
      const one = len === 1 ? run[0] : null;
      if (one ? STOP.has(one.f) && !one.caps : STOP.has(run[0].f) || STOP.has(run[len - 1].f) || !run.every((t) => !t.caps && words.has(t.f))) continue;
      const asCode = one !== null && (one.caps || (!COMMON_CODES.has(one.f) && !STOP.has(one.f)));
      const asName = one === null || (!one.caps && one.f.length >= 3);
      const asPrefix = one !== null && !one.caps && one.f.length >= 4;
      const q = run.map((t) => t.f).join(' ');
      const score = new Map<string, number>();
      for (const g of games) {
        const s = Math.max(sideScore(q, g.home, asCode, asName, asPrefix), sideScore(q, g.away, asCode, asName, asPrefix));
        if (s > 0) score.set(g.key, s);
      }
      const best = Math.max(0, ...score.values());
      if (!best) continue;
      const top = matchTeam(q, games).filter((g) => score.get(g.key) === best);
      if (top.length) found.push({ at: i, len, text: run.map((t) => t.raw).join(' '), strength: best, games: top });
    }
  }
  found.sort((a, b) => Number(b.strength >= 70) - Number(a.strength >= 70) || b.len - a.len || b.strength - a.strength || a.at - b.at);
  const taken: Mention[] = [];
  for (const m of found) if (!taken.some((t) => m.at < t.at + t.len && t.at < m.at + m.len)) taken.push(m);
  const strong = taken.filter((m) => m.strength >= 70);
  const kept = (strong.length ? strong : taken).sort((a, b) => a.at - b.at);
  for (const m of kept) for (let k = m.at; k < m.at + m.len; k++) toks[k].tag = 'team';
  return kept;
}

/** The games the mentions mean: one game they share, or each team's own game (three at most). */
function gamesOf(mentions: Mention[], keep: (g: GameRef) => boolean): { keys: string[]; matches: GameRef[] } {
  const lists = mentions.map((m) => {
    const kept = m.games.filter(keep);
    return kept.length ? kept : m.games;
  });
  const common = lists[0].filter((g) => lists.every((l) => l.includes(g)));
  if (common.length) return { keys: common.length === 1 ? [common[0].key] : [], matches: common };
  const each = [...new Set(lists.map((l) => l[0]))].slice(0, 3);
  return { keys: each.map((g) => g.key), matches: each };
}

/** A game's league as the slate names it and as its adapter does: 'nhl', 'winter leagues'. */
function leagueNames(g: GameRef): string[] {
  const found = findGame(g.key, adapters);
  return [fold(g.league), ...(found ? [fold(found.league), fold(found.adapter.leagues[found.league])] : [])].filter(Boolean);
}

/** The leagues followed live, by every name the question may use: name, letter code, the slate's own names. */
function liveLeagues(games: GameRef[]): Map<string, string> {
  const out = new Map<string, string>();
  const add = (phrase: string, name: string) => {
    const f = fold(phrase);
    if (f && !LEAGUE_SKIP.has(f)) out.set(f, name);
  };
  for (const adapter of Object.values(adapters)) {
    for (const [code, name] of Object.entries(adapter.leagues)) {
      add(name, name);
      if (/^[a-z]{2,}$/i.test(code)) add(code, name);
    }
  }
  for (const g of games) {
    const name = cleanOutside(g.league, 60);
    if (!name) continue;
    add(name, name);
    const words = fold(name).split(' ');
    if (words.length >= 3) add(words.map((w) => w[0]).join(''), name);
  }
  return out;
}

interface Competition { name: string; f: string; sports: string[] }
const COMPETITIONS = new WeakMap<Registry, Competition[]>();

/** Every competition the registry's sources list, once each, with the sports of the sources that list it. */
function competitionsOf(reg: Registry): Competition[] {
  let comps = COMPETITIONS.get(reg);
  if (!comps) {
    const byName = new Map<string, Competition>();
    for (const src of reg.sources) {
      for (const name of src.competitions) {
        const f = fold(name);
        if (!f) continue;
        const c = byName.get(f) ?? { name: cleanOutside(name, 60), f, sports: [] };
        c.sports.push(...src.sports);
        byName.set(f, c);
      }
    }
    comps = [...byName.values()];
    COMPETITIONS.set(reg, comps);
  }
  return comps;
}

/**
 * The competition a run of words names: its whole name; or part of it, when the run is two or more words and at
 * least half the name, or one word of four letters or more, not a generic one, that starts the name or is half
 * of it. The shortest name wins a tie.
 */
function competitionOf(f: string, run: Tok[], comps: Competition[]): Competition | null {
  if (STOP.has(run[0].f) || STOP.has(run[run.length - 1].f)) return null;
  let best: Competition | null = null;
  let bestScore = 0;
  for (const c of comps) {
    let score = 0;
    if (c.f === f) score = 2;
    else if (` ${c.f} `.includes(` ${f} `)) {
      const part = run.length >= 2
        ? f.length * 2 >= c.f.length
        : !GENERIC.has(f) && f.length >= 4 && (c.f.startsWith(`${f} `) || f.length * 2 >= c.f.length);
      if (part) score = 1;
    }
    if (score > bestScore || (score > 0 && score === bestScore && best !== null && c.f.length < best.f.length)) {
      best = c;
      bestScore = score;
    }
  }
  return best;
}

/** The first run of words nothing else took: up to four, as asked. */
function leftover(toks: Tok[]): string | undefined {
  const run: Tok[] = [];
  for (const t of toks) {
    if (t.tag === null && !STOP.has(t.f) && !/^\d+$/.test(t.f) && t.f.length >= 2) {
      if (run.length < 4) run.push(t);
    } else if (run.length) break;
  }
  return run.length ? clip(run.map((t) => t.raw).join(' '), 40) : undefined;
}

// ---- Routing ----

/** The whole decision, from the words alone: no request is made here. */
function plan(question: string, o: RouteOptions): Plan {
  const book = o.book ?? SPORT_BOOK;
  const p: Plan = { kind: 'refuse', keys: [], matches: [], sportStrong: false, liveSport: false, hardData: false, only: 'scoring' };
  if (looksLikeAddress(question)) {
    p.refusal = { code: 'refused', why: 'The question holds a web address. No Shortstop tool takes one: it reads only the sources its registry lists.' };
    return p;
  }
  const toks = tokens(question);
  const has = (word: string) => toks.some((t) => t.f === word);
  const anchor = anchorOf(question, toks, o.timezone, o.now);
  if (anchor.date) p.date = anchor.date;
  if (anchor.word) p.dateWord = anchor.word;

  // Teams on the slate first, so no word of a team's name is read as anything else.
  const mentions = mentionsOf(toks, o.teams);
  const leagues = liveLeagues(o.teams);
  const league = scan(toks, 6, 'league', (f, run) => (run.length === 1 && STOP.has(f) ? null : (leagues.get(f) ?? null)))[0];
  const sport = scan(toks, 3, 'sport', (f, run) => {
    if (run.length === 1 && STOP.has(f)) return null;
    const id = book.of(f);
    return id && id !== 'all' ? { id, strong: f === fold(id) || f === fold(book.name(id)) } : null;
  })[0];
  const cues = scan(toks, 4, 'cue', (f) => (CUES.has(f) ? f : null));
  const data = scan(toks, 3, 'data', (f) => dataOf(f), (t) => t.tag === null || t.tag === 'cue');

  if (league) p.league = league.value;
  if (sport) {
    p.sport = sport.value.id;
    p.sportStrong = sport.value.strong;
    p.liveSport = LIVE_SPORTS.includes(sport.value.id);
  }
  const hard = data.find((d) => !LIVE_DATA.has(d.value));
  const kinds = new Set(cues.map((c) => CUES.get(c.value) as CueKind));
  const lead = (['drawing', 'plays', 'game', 'slate'] as const).find((k) => kinds.has(k));
  const pick = kinds.has('pick') || (has('will') && (has('win') || has('beat') || has('lose')));
  if (hard) {
    p.hardData = true;
    p.data = hard.value;
    p.dataWord = hard.raw;
  } else if (data.length) p.data = data[0].value;
  else if (lead) p.data = SOFT_DATA[lead];
  if (cues.some((c) => ALL_PLAYS.has(c.value))) p.only = 'all';

  if (mentions.length) {
    const keep = (g: GameRef) => (!p.league || leagueNames(g).includes(fold(p.league))) && (!p.liveSport || g.sport === p.sport);
    Object.assign(p, gamesOf(mentions, keep), { team: mentions[0].text });
  } else if (o.registry) {
    const comps = competitionsOf(o.registry);
    const comp = scan(toks, 6, 'competition', (f, run) => competitionOf(f, run, comps))[0];
    if (comp) {
      p.competition = comp.value.name;
      const ids = new Set(comp.value.sports.map((s) => book.of(s) ?? s).filter((s) => s !== 'all'));
      if (!p.sport && ids.size === 1) p.sport = [...ids][0];
    }
  }
  const phrase = leftover(toks);
  if (phrase) p.phrase = phrase;

  const nonLive = p.sport !== undefined && !p.liveSport;
  if (pick) p.kind = 'pick';
  else if (p.hardData) p.kind = 'sources';
  else if (nonLive && (!mentions.length || p.sportStrong)) p.kind = 'sources';
  else if (mentions.length) p.kind = lead ?? 'game';
  else if (p.league || p.liveSport) p.kind = 'slate';
  else if (p.competition) p.kind = 'sources';
  else if (phrase) {
    p.kind = lead ?? 'game';
    p.team = phrase;
  } else if (kinds.size || p.date) p.kind = 'slate';
  else p.refusal = { code: 'bad-argument', why: 'The question names no team, league or sport.' };

  if (p.kind === 'slate') {
    const phases = new Set(cues.flatMap((c) => PHASE_OF.get(c.value) ?? []));
    if (phases.size === 1) p.phase = [...phases][0];
  }
  if ((p.kind === 'sources' || p.kind === 'pick') && !nonLive) {
    // A team's sport and league, or a league's sport on the slate, narrow the registry search.
    const g = p.matches[0];
    if (!p.sport && g && p.matches.every((m) => m.sport === g.sport)) p.sport = g.sport;
    p.competition ??= p.league ?? (g ? cleanOutside(g.league, 60) || undefined : undefined);
    if (!p.sport && p.league) p.sport = o.teams.find((t) => leagueNames(t).includes(fold(p.league)))?.sport;
    if (p.competition === undefined) delete p.competition;
    if (p.sport === undefined) delete p.sport;
  }
  return p;
}

/**
 * Where a question goes, from its words and the slate's games alone (no model, no request): a game, its plays,
 * its drawing, a slate, or registry sources; or a refusal for an address or for no team, league or sport.
 */
export function route(question: string, opts: RouteOptions): Route {
  const p = plan(question, opts);
  const date = p.date ? { date: p.date } : {};
  switch (p.kind) {
    case 'refuse':
      return { kind: 'refuse', code: p.refusal!.code, why: p.refusal!.why };
    case 'game':
    case 'plays':
    case 'drawing':
      return { kind: p.kind, team: p.team ?? '', ...date };
    case 'slate':
      return {
        kind: 'slate', ...date, ...(p.league ? { league: p.league } : {}), ...(p.team ? { team: p.team } : {}),
        ...(p.liveSport && p.sport ? { sport: p.sport } : {}), ...(p.phase ? { phase: p.phase } : {}),
      };
    case 'pick':
      return { kind: 'sources', data: 'odds', pick: true, ...(p.sport ? { sport: p.sport } : {}), ...(p.team ? { team: p.team } : {}) };
    case 'sources':
      return { kind: 'sources', ...(p.sport ? { sport: p.sport } : {}), ...(p.data ? { data: p.data } : {}), ...(p.competition ? { competition: p.competition } : {}) };
  }
}

// ---- Answers ----

interface AskArgs { question: string; timezone?: string }
interface Hit {
  id: string; name: string; tier?: string; usable: boolean; reason?: string; latency_s?: number | null; data?: string[];
  endpoints?: Array<{ name: string; params: Record<string, string> }>;
  call?: { source: string; endpoint: string; params?: string[] };
}

const LIVE_KINDS = new Set(['game', 'plays', 'drawing', 'slate']);
const LEAGUE_EXAMPLES = Object.values(adapters).map((a) => `"${Object.values(a.leagues)[0]}"`).join(' or ');
const routeName = (p: Plan): RouteName => (p.kind === 'pick' ? 'sources' : p.kind === 'refuse' ? 'refused' : p.kind);
const again = (question: string, timezone?: string) => `ask_sports ${JSON.stringify({ question: cleanOutside(question, 400), ...(timezone ? { timezone } : {}) })}`;
const registryLine = (built: string) => `Source: ${REGISTRY_CITE.name}, ${REGISTRY_CITE.url}, built ${built.slice(0, 10)} ${stamp(built)}.`;
/** 'Cricket' as 'cricket' in a sentence; a name with another capital, such as 'Counter-Strike', as it is. */
const sportWords = (name: string) => (/^\p{Lu}[^\p{Lu}]*$/u.test(name) ? name[0].toLowerCase() + name.slice(1) : name);

function zoneOk(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function lagText(s: number | null | undefined): string {
  if (typeof s !== 'number' || !Number.isFinite(s)) return 'lag not stated';
  if (s < 90) return `about ${Math.round(s)} s behind`;
  if (s < 5_400) return `about ${Math.round(s / 60)} min behind`;
  if (s < 129_600) return `about ${Math.round(s / 3_600)} h behind`;
  const days = Math.round(s / 86_400);
  return `about ${days} day${days === 1 ? '' : 's'} behind`;
}

/**
 * The environment with the board's slate reads kept for this one call, so the read that routes a question and the
 * read of the tool it runs are one request to the board. Every other request passes through.
 */
function sharedBoard(env: McpEnv): McpEnv {
  const kept = new Map<string, Promise<Response>>();
  const BOARD: Objects = {
    getByName(name: string) {
      const stub = env.BOARD.getByName(name);
      return {
        fetch(url: string): Promise<Response> {
          if (!url.startsWith('https://board/slate')) return stub.fetch(url);
          const id = `${name} ${url}`;
          let hit = kept.get(id);
          if (!hit) kept.set(id, (hit = stub.fetch(url)));
          return hit.then((res) => res.clone());
        },
      };
    },
  };
  return { ...env, BOARD };
}

/**
 * The answer as ask_sports returns it: the inner tool's text (and any notes, unless it is an error) cut at the cap,
 * its contract fields, and the route, the games and whether the question was answered. Never the inner tool's own
 * fields or _meta.
 */
function finish(r: ToolResult, route: RouteName, games: string[], answered: boolean, notes: string[] = []): ToolResult {
  const sc = r.structuredContent;
  const whole = [r.content[0].text, ...(r.isError ? [] : notes.filter(Boolean))].join('\n');
  const { text } = cutText(whole, CAP, (shown, total) => `Cut at ${shown} of ${total} characters: ask a narrower question.`);
  const out = ok(
    {
      type: sc.type, as_of: sc.as_of, stale: sc.stale, sources: sc.sources,
      ...(sc.lag ? { lag: sc.lag } : {}), ...(sc.conflicts ? { conflicts: sc.conflicts } : {}),
      ...(sc.next ? { next: sc.next } : {}), ...(sc.error ? { error: sc.error } : {}),
      answered: answered && !r.isError, route, games,
    },
    text,
  );
  if (r.isError) out.isError = true;
  return out;
}

function boardFail(err: unknown, question: string, timezone: string | undefined, now: number): ToolResult {
  if (!(err instanceof EngineError)) throw err;
  const retry = again(question, timezone);
  if (err.status === 503) return fail('busy', 'Shortstop is busy with this request.', `The same call again in ${BUSY_S} seconds.`, retry, now, BUSY_S);
  return fail('source-down', 'The slate could not be read: the source did not answer.', 'The same call again shortly: the source is read again when its pace allows.', retry, now);
}

function refuse(p: Plan, question: string, now: number): ToolResult {
  const why = p.refusal!;
  if (why.code === 'refused') {
    return finish(fail('refused', why.why, 'Ask in plain words: a team, league or sport, and a date word if one is meant.', 'list_games {}', now), 'refused', [], false);
  }
  const shown = cleanOutside(question, 80);
  return finish(
    fail(
      'bad-argument',
      shown ? `No team, league or sport was found in "${shown}".` : 'The question is empty.',
      `Name a team (such as "Flyers" or "PHI"), a league (such as ${LEAGUE_EXAMPLES}) or a sport (such as "cricket"), with a date word if one is meant (such as "tonight").`,
      'list_games {}',
      now,
    ),
    'refused',
    [],
    false,
  );
}

/** The game argument for a game tool: the key found on the slate, else the team as asked (and its day). */
function gameArg(p: Plan): Record<string, unknown> {
  if (p.keys.length) return { game: p.keys[0] };
  return { game: clip(p.team ?? '', 60), ...(p.date ? { date: p.date } : {}) };
}

/** One game's line, several games' lines (each team's own game), or get_game's answer for a team it must look up. */
async function gameAnswer(p: Plan, inner: ToolContext): Promise<{ r: ToolResult; games: string[] }> {
  if (p.keys.length > 1) {
    const results = await Promise.all(p.keys.map((game) => getGame.run({ game, format: 'line' }, inner)));
    const good = results.filter((r) => !r.isError);
    if (!good.length) return { r: results[0], games: [] };
    const scs = good.map((r) => r.structuredContent);
    const lag = scs
      .map((sc) => sc.lag)
      .filter((l): l is AnswerLag => l !== undefined)
      .reduce<AnswerLag | undefined>((worst, l) => (!worst || (l.seconds ?? -1) > (worst.seconds ?? -1) ? l : worst), undefined);
    const sources = [...new Map(scs.flatMap((sc) => sc.sources).map((s) => [s.id, s])).values()];
    const next = scs.find((sc) => sc.next)?.next;
    const r = ok(
      { type: 'feed', as_of: scs.map((sc) => sc.as_of).sort()[0], stale: scs.some((sc) => sc.stale), sources, ...(lag ? { lag } : {}), ...(next ? { next } : {}) },
      results.map((one) => one.content[0].text).join('\n'),
    );
    return { r, games: scs.map((sc) => sc.key).filter((k): k is string => typeof k === 'string') };
  }
  const r = await getGame.run({ ...gameArg(p), format: 'line' }, inner);
  return { r, games: gamesOf1(r, p) };
}

/** The games a game-tool answer is about: its key, or the matches it lists when the team was ambiguous. */
function gamesOf1(r: ToolResult, p: Plan): string[] {
  const key = r.structuredContent.key;
  if (typeof key === 'string') return [key];
  return r.isError ? [] : p.matches.map((g) => g.key);
}

/** A source's ready call: a read with its date parameters set to the day asked about, else a full listing. */
function callFor(h: Hit, date: string): { tool: string; arguments: Record<string, unknown> } {
  if (h.usable && h.call) {
    const types = h.endpoints?.find((e) => e.name === h.call!.endpoint)?.params ?? {};
    const params = h.call.params?.map((pair) => {
      const name = pair.slice(0, pair.indexOf('='));
      return types[name] === 'date' ? `${name}=${date}` : pair;
    });
    return { tool: 'read_sports_source', arguments: { ...h.call, ...(params ? { params } : {}) } };
  }
  return { tool: 'find_sports_sources', arguments: { source: h.id } };
}

/** Numbered lines, one a source, each with its call; and the first readable call as the next step. */
function sourceLines(hits: Hit[], date: string): { lines: string[]; next: Next } {
  const calls = hits.map((h) => callFor(h, date));
  const lines = hits.map((h, i) => {
    const about = [cleanOutside(h.tier, 20), h.usable ? lagText(h.latency_s) : cleanOutside(h.reason, 100)].filter(Boolean).join(', ');
    return `${i + 1}. ${cleanOutside(h.name, 60) || h.id} (${about}): ${calls[i].tool} ${JSON.stringify(calls[i].arguments)}`;
  });
  const at = Math.max(0, calls.findIndex((c) => c.tool === 'read_sports_source'));
  const why = calls[at].tool === 'read_sports_source' ? `a read of ${hits[at].id}, the first source listed that can be read now` : `the full listing of ${hits[at].id}`;
  return { lines, next: { ...calls[at], why } };
}

/**
 * The sources of a find_sports_sources answer that are in the callable registry: those it lists with endpoints. An
 * index-only source (unchecked, blocked or dead) is never offered as one that covers the question.
 */
function callable(r: ToolResult): Hit[] {
  const results = r.structuredContent.results;
  return !r.isError && Array.isArray(results) ? (results as Hit[]).filter((h) => Array.isArray(h.endpoints)) : [];
}

/**
 * find_sports_sources over each set of arguments in turn, readable sources first: the first search that lists a
 * callable source `keep` takes. With none, the first error find gave, or null when every search listed only sources
 * left out here.
 */
async function registryHits(find: Tool, attempts: Array<Record<string, unknown>>, inner: ToolContext, keep: (h: Hit) => boolean): Promise<{ hits: Hit[]; r: ToolResult | null }> {
  let first: ToolResult | null = null;
  for (const args of attempts) {
    const r = await find.run({ ...args, limit: FIND_LIMIT }, inner);
    const hits = callable(r).filter(keep);
    if (hits.length) return { hits: hits.slice(0, SOURCES_SHOWN), r };
    if (r.isError) first ??= r;
    if (r.structuredContent.error?.code === 'source-down') break; // the registry itself could not be read
  }
  return { hits: [], r: first };
}

/**
 * The searches for a hand-off, narrowest first. A kind of data asked for by name is kept to the end, and the sport
 * with it; a kind only implied by the question ('who won' is scores) is dropped before the sport is. Then the same
 * searches again with unreadable sources included.
 */
function attemptsFor(p: Plan): Array<Record<string, unknown>> {
  const s = p.sport ? { sport: p.sport } : {};
  const d = p.data ? { data: p.data } : {};
  const c = p.competition ? { competition: p.competition } : {};
  const all = p.hardData ? [{ ...s, ...d, ...c }, { ...s, ...d }] : [{ ...s, ...d, ...c }, { ...s, ...c }, { ...s, ...d }, s, c];
  const seen = new Set<string>();
  const readable = all.filter((a) => {
    const id = JSON.stringify(a);
    if (!Object.keys(a).length || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return [...readable, ...readable.map((a) => ({ ...a, include_unusable: true }))];
}

/** 'cricket', 'ice hockey standings', 'the NBA', 'NHL standings', 'odds'. */
function subjectOf(p: Plan, book: SportBook): string {
  const what = p.hardData ? cleanOutside(p.dataWord ?? p.data, 30) : '';
  if (p.sport) return [sportWords(book.name(p.sport)), what].filter(Boolean).join(' ');
  if (p.competition) return what ? `${p.competition} ${what}` : `the ${p.competition}`;
  return what || 'this';
}

async function sourcesAnswer(p: Plan, inner: ToolContext, find: Tool, book: SportBook, date: string, notes: string[]): Promise<ToolResult> {
  // A question about games is pointed only at sources with game data: one with only odds covers the sport, not this.
  const keep = (h: Hit) => !!p.hardData || !Array.isArray(h.data) || h.data.some((d) => LIVE_DATA.has(d));
  const attempts = attemptsFor(p);
  const { hits, r } = await registryHits(find, attempts, inner, keep);
  if (!r || !hits.length) {
    if (r) return finish(r, 'sources', [], false);
    const wider = attempts.at(-1) ?? { include_unusable: true };
    return finish(fail('no-match', `No source Shortstop can call covers ${subjectOf(p, book)}.`,
      'Sources the registry only indexes, and ones with other kinds of data, are not offered for it.',
      `find_sports_sources ${JSON.stringify(wider)}`, inner.now()), 'sources', [], false);
  }
  const { lines, next } = sourceLines(hits, date);
  const readable = hits.some((h) => h.usable);
  const text = [
    `No live feed here covers ${subjectOf(p, book)}. ${readable ? 'Sources that do:' : 'Registry sources that do, none of them readable here now:'}`,
    ...lines,
    registryLine(r.structuredContent.as_of),
  ].join('\n');
  return finish(ok({ type: 'handoff', as_of: r.structuredContent.as_of, stale: false, sources: [REGISTRY_CITE], next }, text), 'sources', [], false, notes);
}

/** Odds then market sources, readable ones first; unreadable ones only when no readable one lists either. */
async function priceSources(p: Plan, inner: ToolContext, find: Tool): Promise<{ hits: Hit[]; built?: string }> {
  for (const unusable of [false, true]) {
    const hits: Hit[] = [];
    let built: string | undefined;
    for (const data of ['odds', 'markets']) {
      const r = await find.run({ ...(p.sport ? { sport: p.sport } : {}), data, limit: FIND_LIMIT, ...(unusable ? { include_unusable: true } : {}) }, inner);
      if (r.isError) continue;
      built ??= r.structuredContent.as_of;
      for (const h of callable(r)) if (!hits.some((x) => x.id === h.id)) hits.push(h);
    }
    if (hits.length) return { hits: hits.slice(0, SOURCES_SHOWN), built };
  }
  return { hits: [] };
}

/** A pick request: the facts there are, where odds and market prices are, and no pick. */
async function pickAnswer(p: Plan, inner: ToolContext, find: Tool, book: SportBook, date: string, notes: string[]): Promise<ToolResult> {
  const lines = ['Shortstop gives no picks or predictions, only facts.'];
  let facts: ToolResult | null = null;
  let games: string[] = [];
  if (p.keys.length || p.matches.length) {
    const g = await gameAnswer(p, inner);
    if (!g.r.isError) {
      facts = g.r;
      games = g.games;
      lines.push(g.r.content[0].text);
    }
  }
  const { hits, built } = await priceSources(p, inner, find);
  let next: Next | undefined = facts?.structuredContent.next;
  if (hits.length) {
    const shown = sourceLines(hits, date);
    lines.push("Odds and market prices are in these registry sources (Shortstop reads no price itself):", ...shown.lines);
    next = shown.next;
  } else {
    lines.push(`No source in Shortstop's registry lists odds or market prices${p.sport ? ` for ${sportWords(book.name(p.sport))}` : ''}.`);
  }
  if (built) lines.push(registryLine(built));
  const sc = facts?.structuredContent;
  const result = ok(
    {
      type: 'handoff',
      as_of: sc?.as_of ?? built ?? new Date(inner.now()).toISOString(),
      stale: sc?.stale ?? false,
      sources: [...(sc?.sources ?? []), ...(built ? [REGISTRY_CITE] : [])],
      ...(sc?.lag ? { lag: sc.lag } : {}),
      ...(next ? { next } : {}),
    },
    lines.join('\n'),
  );
  return finish(result, 'sources', games, false, notes);
}

/** The slate's games if the board answers within `ms`, else none: a failed or slow read only leaves a hand-off wider. */
async function within(read: Promise<GameRef[]>, ms: number): Promise<GameRef[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<GameRef[]>((done) => {
    timer = setTimeout(() => done([]), ms);
  });
  try {
    return await Promise.race([read.catch((): GameRef[] => []), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function ask(args: Record<string, unknown>, ctx: ToolContext, book: SportBook, find: Tool): Promise<ToolResult> {
  const now = ctx.now();
  const read = readArgs<AskArgs>(args, DEF, now);
  if (!read.ok) return finish(read.result, 'refused', [], false);
  const { question, timezone } = read.value;
  if (timezone !== undefined && !zoneOk(timezone)) {
    return finish(
      fail('bad-argument', `timezone "${cleanOutside(timezone, 40)}" is not an IANA time zone.`, 'A name such as "America/New_York", or leave timezone out for UTC.', again(question), now),
      'refused',
      [],
      false,
    );
  }
  // The tools run inside this call were admitted with it: none of them is admitted again.
  const inner: ToolContext = { ...ctx, env: sharedBoard(ctx.env), admit: async () => true };
  const opts: RouteOptions = { ...(timezone ? { timezone } : {}), now, teams: [], book };

  // Words first. The slate is read unless nothing in the question could be a team on it: a sport named that no
  // live feed covers, or a registry question with no words left over once the registry's competitions are read.
  let first = plan(question, opts);
  if (first.kind === 'refuse') return refuse(first, question, now);
  let registry: Registry | undefined;
  if (first.phrase !== undefined && !first.league && !first.liveSport) {
    registry = await ctx.registry().catch(() => undefined);
    const named = registry ? plan(question, { ...opts, registry }) : null;
    if (named && (named.kind === 'sources' || named.kind === 'pick') && named.phrase === undefined && !named.liveSport) first = named;
  }
  const dateOk = first.date === undefined || slateDateOk(first.date, now);
  const elsewhere = first.sport !== undefined && first.sportStrong && !first.liveSport && !first.league;
  const registryOnly = (first.kind === 'sources' || first.kind === 'pick') && first.phrase === undefined;
  // A question with no day means the asker's, as 'today' does; the current slate when that is the one.
  const asked = askerDay(now, timezone);
  const slateDay = first.date ?? (asked === slateDate(now) ? undefined : asked);
  let teams: GameRef[] = [];
  if (dateOk && !elsewhere && !registryOnly) {
    const read = getBoard(inner.env, slateDay).then((board) => board.games);
    if (first.kind === 'sources' || first.kind === 'pick') teams = await within(read, HANDOFF_SLATE_MS);
    else {
      try {
        teams = await read;
      } catch (err) {
        return finish(boardFail(err, question, timezone, now), routeName(first), [], false);
      }
    }
  }
  let p = plan(question, { ...opts, teams });
  if (!p.matches.length && p.phrase !== undefined) {
    // Words that are no team on the slate may name a competition the registry lists.
    registry ??= await ctx.registry().catch(() => undefined);
    if (registry) p = plan(question, { ...opts, teams, registry });
  }
  if (p.date === undefined && slateDay !== undefined) p.date = slateDay;
  if (p.kind === 'refuse') return refuse(p, question, now);
  if (!dateOk && LIVE_KINDS.has(p.kind)) return finish(await listGames.run({ date: p.date }, inner), routeName(p), [], false);

  const notes = p.dateWord && timezone === undefined ? [`"${cleanOutside(p.dateWord, 30)}" taken as ${p.date} in US Eastern time, since no timezone was given.`] : [];
  const day = p.date ?? asked;
  switch (p.kind) {
    case 'game': {
      const { r, games } = await gameAnswer(p, inner);
      return finish(r, 'game', games, games.length > 0, notes);
    }
    case 'plays': {
      const r = await getPlays.run({ ...gameArg(p), only: p.only, last: PLAYS_LAST }, inner);
      const games = gamesOf1(r, p);
      return finish(r, 'plays', games, games.length > 0, notes);
    }
    case 'drawing': {
      // show_game's view state rides in its _meta for apps that draw its card; ask_sports has no card, so finish
      // leaves it out and the answer names the call that draws one.
      const r = await showGame.run(gameArg(p), inner);
      const games = gamesOf1(r, p);
      const card = games.length === 1 ? `For the live card in apps that draw one: show_game ${JSON.stringify({ game: games[0] })}.` : '';
      return finish(r, 'drawing', games, games.length > 0, [card, ...notes]);
    }
    case 'slate': {
      const r = await listGames.run(
        {
          ...(p.date ? { date: p.date } : {}), ...(p.league ? { league: p.league } : {}),
          ...(p.liveSport && p.sport ? { sport: p.sport } : {}), ...(p.team ? { team: clip(p.team, 40) } : {}),
          ...(p.phase ? { phase: p.phase } : {}), ...(timezone ? { timezone } : {}), limit: SLATE_LIMIT,
        },
        inner,
      );
      const shown = r.structuredContent.games;
      const games = Array.isArray(shown) ? shown.map((g: { key: string }) => g.key) : [];
      return finish(r, 'slate', games, games.length > 0 || p.team === undefined, notes);
    }
    case 'sources':
      return sourcesAnswer(p, inner, find, book, day, notes);
    case 'pick':
      return pickAnswer(p, inner, find, book, day, notes);
  }
}

/** The tool over a sport vocabulary: the bundled sources/sports.json in the Worker, a fixture in tests. */
export function makeAskSports(book: SportBook = SPORT_BOOK): Tool {
  const find = makeFindSportsSources(book);
  return { def: DEF, run: (args, ctx) => ask(args, ctx, book, find) };
}

export const askSports: Tool = makeAskSports();
