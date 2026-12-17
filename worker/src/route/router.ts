// The question router: classify() reads which of the fifteen question types a question is, and plan() turns it into
// one step: a live game tool, get_odds, a read of the registry endpoint the coverage map chose for the type and the
// competition, a hand-off naming the source and what is missing, or no call at all (settled rules). Words, the
// registry, the slate's games, the profile and the clock in; a RoutePlan out. Nothing here makes a request.

import type { GameRef } from '../model.ts';
import { SPORTS as SPORT_BOOK, competitionOf as namedCompetition, dataOf, fold } from '../registry.ts';
import { TEAMS, TEAM_LEAGUES, teamsNamed } from '../teams.ts';
import type { Team, TeamLeague } from '../teams.ts';
import type { Prefs, QuestionType, RoutePlan, RouteTool, SearchKind } from '../mcp/contracts.ts';
import type { Registry, RegistryEndpoint, RegistryParam, RegistrySource } from '../mcp/types.ts';
import { asksWords, competitionZone, coverageCell, takesTeam, teamParamValue } from './coverage.ts';
import { recipeParams } from './recipes.ts';
import { COMPARE_WORDS, FOLLOW, FUTURES, HOW_DOING, MODE, MOVE, NEXT, OURS, RULES, SLATE_ASK, WHY, pictureHint } from './words.ts';

export interface Classified { type: QuestionType | 'unknown'; kind: SearchKind; picture: boolean; futures: boolean; movement: boolean }

const norm = (question: string) => String(question ?? '').slice(0, 400).toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();

/** The question's type, the kind of search that answers it, and whether a picture may help. No model, no request. */
export function classify(question: string): Classified {
  const q = norm(question);
  let type: QuestionType | 'unknown' = 'unknown';
  let futures = false;
  for (const [rule, rx] of RULES) {
    if (!rx.test(q)) continue;
    if (rule === 'futures') {
      type = 'odds';
      futures = true;
    } else if (rule === 'weather') type = 'venue';
    else if (rule === 'result') type = 'live';
    else type = rule;
    break;
  }
  if (type === 'markets' && FUTURES.test(q)) futures = true;
  // 'Islanders vs Devils' is their game; 'Jokic vs Embiid' is a comparison.
  if (type === 'compare' && !COMPARE_WORDS.test(q) && teamsNamed(question).length >= 2) type = 'live';
  let kind: SearchKind = type === 'unknown' ? 'lookup' : MODE[type];
  if (FOLLOW.test(q) && (type === 'live' || type === 'box' || type === 'schedule' || type === 'unknown')) {
    if (type === 'unknown') type = 'live';
    kind = 'follow';
  }
  if (WHY.test(q) && kind !== 'follow') kind = 'deep';
  const movement = (type === 'odds' || type === 'markets') && MOVE.test(q);
  if (movement) kind = 'deep';
  return { type, kind, picture: pictureHint(type, q, kind), futures, movement };
}

// ---- what a question names ----

/** The leagues Part A follows live, by the TeamLeague they are in teams.ts. */
export const LIVE_TEAM_LEAGUES: ReadonlySet<TeamLeague> = new Set<TeamLeague>(['nhl', 'mlb']);
/** The sports Part A follows live. */
const LIVE_SPORT_IDS: ReadonlySet<string> = new Set(['ice-hockey', 'baseball']);
/** A TeamLeague's competition as the registry's sources write it. */
export const LEAGUE_COMPETITION: Readonly<Record<TeamLeague, string>> = Object.freeze({
  nhl: 'NHL', mlb: 'MLB', nfl: 'NFL', nba: 'NBA', wnba: 'WNBA', mls: 'MLS', 'premier-league': 'Premier League',
});
const LEAGUE_SPORT: Readonly<Record<TeamLeague, string>> = Object.freeze({
  nhl: 'ice-hockey', mlb: 'baseball', nfl: 'american-football', nba: 'basketball', wnba: 'basketball', mls: 'soccer', 'premier-league': 'soccer',
});

export interface Named {
  teams: Team[];
  league: TeamLeague | null;      // a teams.ts league, named or given by the teams
  competition: string | null;     // as the registry writes it: 'NHL', 'Premier League', 'Big Bash League'
  sport: string | null;
  person: string | null;          // capitalized words no team, league, competition or sport took: a player, as asked
  year: number | null;
  sources: string[];              // registry sources the question names ('polymarket', 'statmuse'), tried alone
}

const LEAGUE_WORDS: Array<{ f: string; league: TeamLeague }> = Object.entries(TEAM_LEAGUES)
  .flatMap(([league, v]) => v.names.map((n) => ({ f: fold(n), league: league as TeamLeague })))
  .sort((a, b) => b.f.length - a.f.length);
// Words that start a sentence or name a time, never a person.
const NOT_A_NAME = new Set(['who', 'what', 'when', 'where', 'why', 'how', 'is', 'are', 'did', 'does', 'do', 'will', 'can', 'the', 'a',
  'any', 'which', 'whats', 'whos', 'show', 'tell', 'give', 'has', 'have', 'should', 'monday', 'tuesday', 'wednesday', 'thursday',
  'friday', 'saturday', 'sunday', 'tonight', 'today', 'tomorrow', 'i', 'odds', 'best', 'live', 'last', 'next', 'super', 'bowl',
  'world', 'series', 'stanley', 'cup', 'mvp', 'premier', 'league', 'nfl', 'nba', 'nhl', 'mlb', 'mls', 'wnba', 'epl', 'al', 'nl',
  'afc', 'nfc', 'east', 'west', 'north', 'south', 'central', 'christmas', 'thanksgiving', 'boxing', 'day', 'january', 'february',
  'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december', 'please', 'thanks', 'hey',
  'hi', 'was', 'were', 'could', 'would', 'why', 'compare', 'rank', 'list', 'top', 'most', 'whats', 'wheres', 'hows', 'did', 'if',
  'and', 'or', 'but', 'vs', 'at', 'in', 'on', 'for', 'of', 'to', 'it', 'he', 'she', 'they', 'we', 'you', 'my', 'our', 'his', 'her',
  'their', 'tv', 'eastern', 'pacific', 'mountain', 'gmt', 'utc', 'est', 'pst', 'cst']);
// Words a run naming a competition never starts or ends with: 'the world' is not The World Games.
const EDGE = new Set(['the', 'a', 'an', 'of', 'in', 'on', 'at', 'for', 'and', 'or', 'to', 'vs', 'v', 'versus', 'did', 'do', 'does',
  'when', 'who', 'what', 'where', 'why', 'how', 'is', 'are', 'was', 'were', 'will', 'last', 'next', 'this', 'that', 'win', 'won',
  'wins', 'today', 'tonight', 'tomorrow', 'yesterday', 'my', 'our', 'your', 'their', 'his', 'her', 'its', 'score', 'scores', 'odds',
  'any', 'all', 'with', 'from', 'by', 'has', 'have', 'had', 'be', 'been', 'it', 'he', 'she', 'they', 'we', 'you', 'me', 'us', 'whats']);
// Championships and awards that belong to one league: 'the Super Bowl' names the NFL.
const EVENT_LEAGUE: ReadonlyArray<readonly [RegExp, TeamLeague]> = Object.freeze([
  [/\bsuper ?bowl\b|\b(?:afc|nfc)\b(?! (?:champions|cup|asian))|\bpro bowl\b/, 'nfl'],
  [/\bstanley cup\b|\bpresidents? trophy\b|\bconn smythe\b|\bart ross\b|\bvezina\b|\bnorris trophy\b|\bhart trophy\b|\bmetro(?:politan)?(?: division)?\b/, 'nhl'],
  [/\bworld series\b|\b(?:al|nl|american league|national league) (?:pennant|east|west|central)\b|\bcy young\b/, 'mlb'],
  [/\bnba finals\b|\blarry o ?brien\b/, 'nba'],
  [/\bwnba finals\b/, 'wnba'],
  [/\bmls cup\b|\bsupporters shield\b/, 'mls'],
] as Array<readonly [RegExp, TeamLeague]>);
// Words people use of football (soccer) clubs: on a name two leagues share ('Spurs'), they mean the football club.
const SOCCER_WORDS = /\b(?:league table|table|fixtures?|pitch|kick ?off|clean sheets?|derby|relegat\w*|promot\w*|premier|epl|footy|nil)\b/;
// First words of source ids that are everyday words: as a question's word they name no source.
const COMMON_IDS = new Set(['start', 'glory', 'japan', 'brave', 'visual', 'penny', 'total', 'super', 'trade', 'action', 'sports',
  'little', 'major', 'threads', 'rolling', 'diamond', 'european', 'international', 'world', 'champion', 'atlantic', 'americas',
  'scouting', 'athletes', 'over', 'podcast', 'fantasy', 'premier', 'australian', 'formula', 'connecticut', 'illinois', 'maryland',
  'nevada', 'iowa', 'hippodata', 'longines', 'rolex', 'tissot', 'fanatics', 'overtime', 'limitless', 'manifold', 'kick']);

const COMPS = new WeakMap<Registry, Array<{ name: string; f: string; sports: string[] }>>();
function registryCompetitions(reg: Registry) {
  let out = COMPS.get(reg);
  if (!out) {
    const by = new Map<string, { name: string; f: string; sports: string[] }>();
    for (const s of reg.sources) {
      for (const name of s.competitions) {
        const f = fold(name);
        if (f.length < 3) continue;
        const c = by.get(f) ?? { name, f, sports: [] };
        c.sports.push(...s.sports);
        by.set(f, c);
      }
    }
    out = [...by.values()];
    COMPS.set(reg, out);
  }
  return out;
}
const GENERIC = new Set(['league', 'cup', 'open', 'championship', 'championships', 'world', 'series', 'tour', 'national', 'international',
  'premier', 'super', 'grand', 'prix', 'trophy', 'bowl', 'classic', 'division', 'conference', 'women', 'womens', 'men', 'mens', 'junior',
  'senior', 'pro', 'professional', 'liga', 'serie', 'copa', 'american', 'european', 'asian', 'african', 'british', 'english',
  'australian', 'canadian', 'major', 'minor', 'first', 'second', 'college', 'football', 'basketball', 'baseball', 'hockey', 'soccer',
  'game', 'games', 'season', 'final', 'finals', 'team', 'teams', 'club', 'clubs', 'standings', 'table', 'scores', 'news', 'odds', 'stats',
  // Words of the kinds of data people ask for: alone they name no competition ('transfer' is not 'transfer portal').
  'transfer', 'transfers', 'window', 'trade', 'trades', 'injury', 'injuries', 'schedule', 'results', 'latest', 'deadline', 'draft',
  'playoff', 'playoffs', 'players', 'player', 'leaders', 'record', 'records', 'history', 'weather', 'tickets', 'live', 'today', 'tonight']);

/** Every run of one to four words of the folded question, longest first at each place. */
function* runs(words: string[], max = 4): Generator<{ at: number; len: number; f: string }> {
  for (let at = 0; at < words.length; at++) for (let len = Math.min(max, words.length - at); len >= 1; len--) yield { at, len, f: words.slice(at, at + len).join(' ') };
}

/** What the question names: teams (teams.ts), a league, a competition, a sport, a person, a year, sources by name. */
export function namedIn(question: string, registry: Registry | null, oneGame = false): Named {
  const text = String(question ?? '').slice(0, 400);
  const f = fold(text);
  const words = f.split(' ').filter(Boolean);
  let teams = teamsNamed(text);
  // A question typed all in lower case about one game: a nickname after 'the' is the team ('the lightning tonight').
  if (!teams.length && oneGame && !/\p{Lu}/u.test(text)) {
    teams = teamsNamed(text.replace(/\b(the) (\p{L}+)/gu, (_m, the: string, w: string) => `${the} ${w[0].toUpperCase()}${w.slice(1)}`));
  }
  // A league by its own words, the NFL's broadcast nights, or a championship that is one league's.
  let league: TeamLeague | null = null;
  for (const w of LEAGUE_WORDS) if (` ${f} `.includes(` ${w.f} `)) { league = w.league; break; }
  if (!league && /\b(?:monday|thursday|sunday) night football\b|\b(?:tnf|snf|mnf)\b/.test(f)) league = 'nfl';
  if (!league) for (const [re, l] of EVENT_LEAGUE) if (re.test(f)) { league = l; break; }
  let competition: string | null = league ? LEAGUE_COMPETITION[league] : null;
  let sport: string | null = league ? LEAGUE_SPORT[league] : null;
  const edged = (r: { at: number; len: number }) => EDGE.has(words[r.at]) || EDGE.has(words[r.at + r.len - 1]);
  // Words of the teams named never name a competition ('Man United' is not the United Rugby Championship); one word
  // names one only whole, or written with a capital ('Sheffield'), so 'anthony davis' is not the Davis Cup.
  const teamWords = new Set(teams.flatMap((t) => [t.name, t.city, t.nickname, ...t.alt]).flatMap((n) => fold(n).split(' ')).filter((w) => words.includes(w)));
  const caps = new Set((text.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).filter((w) => /^\p{Lu}/u.test(w)).map((w) => fold(w)));
  const ownWords = (r: { at: number; len: number }) => words.slice(r.at, r.at + r.len).some((w) => teamWords.has(w));
  if (!competition) {
    for (const r of runs(words)) {
      if (edged(r) || ownWords(r) || (r.len === 1 && (GENERIC.has(r.f) || SPORT_BOOK.of(r.f)))) continue;
      const c = namedCompetition(r.f);
      if (c) { competition = c.names[0]; sport = c.sport; break; }
    }
  }
  if (!competition && registry) {
    const comps = registryCompetitions(registry);
    let best: { name: string; f: string; sports: string[] } | null = null;
    for (const r of runs(words, 6)) {
      if (edged(r) || ownWords(r)) continue;
      if (r.len === 1 && (GENERIC.has(r.f) || r.f.length < 4 || SPORT_BOOK.of(r.f))) continue;
      if (r.len > 1 && (GENERIC.has(words[r.at]) && GENERIC.has(words[r.at + r.len - 1]))) continue;
      for (const c of comps) {
        const whole = c.f === r.f;
        const part = !whole && ` ${c.f} `.includes(` ${r.f} `) && (r.len >= 2 ? r.f.length * 2 >= c.f.length : caps.has(r.f) && c.f.startsWith(`${r.f} `));
        if ((whole || part) && (!best || whole || c.f.length < best.f.length)) best = c;
      }
      if (best) break;
    }
    if (best) {
      competition = best.name;
      const ids = new Set(best.sports.map((s) => SPORT_BOOK.of(s) ?? s).filter((s) => s !== 'all'));
      if (!sport && ids.size === 1) sport = [...ids][0];
    }
  }
  if (teams.length) {
    const leagues = new Set(teams.map((t) => t.league));
    // 'Rangers' is the NHL's and MLB's: the league named, else a football club for football words ('where are spurs
    // in the league table'), else a live league first.
    const fit = league ? teams.filter((t) => t.league === league) : [];
    if (fit.length) teams = fit;
    else if (!league) {
      const soccer = leagues.size > 1 && SOCCER_WORDS.test(f) ? teams.filter((t) => t.league === 'premier-league' || t.league === 'mls') : [];
      if (soccer.length) teams = [...soccer, ...teams.filter((t) => !soccer.includes(t))];
      if (leagues.size === 1) league = teams[0].league;
      else league = (soccer[0] ?? teams.find((t) => LIVE_TEAM_LEAGUES.has(t.league)) ?? teams[0]).league;
      competition ??= LEAGUE_COMPETITION[league];
      sport ??= LEAGUE_SPORT[league];
    }
  }
  if (!sport) {
    for (const r of runs(words, 3)) {
      if (r.len === 1 && GENERIC.has(r.f) && !['football', 'basketball', 'baseball', 'hockey', 'soccer'].includes(r.f)) continue;
      const id = SPORT_BOOK.of(r.f);
      if (id && id !== 'all') { sport = id; break; }
    }
  }
  const year = /\b(19\d{2}|20\d{2})\b(?![-/]\d)/.exec(text);
  const taken = new Set([
    ...teams.flatMap((t) => [t.name, t.city, t.nickname, ...t.alt]),
    ...(competition ? [competition] : []),
    ...(league ? TEAM_LEAGUES[league].names : []),
  ].flatMap((n) => fold(n).split(' ')).filter(Boolean));
  for (const w of words) if (competition && fold(competition).split(' ').includes(w)) taken.add(w);
  return {
    teams, league, competition, sport, person: personOf(text, taken), year: year ? Number(year[1]) : null,
    sources: registry ? sourcesNamed(words, registry) : [],
  };
}

/**
 * A person the question names: a run of capitalized words ('Patrick Mahomes', 'Connor McDavid'), or one ('Mahomes',
 * 'McDavid'), that no team, league, competition or sport took. A capital that only starts the sentence counts when
 * the run is two words or more, or the word is possessive ('Ohtani's 2025 season'). Codes in capitals ('KC') are not
 * names. A question typed in lower case names nobody this way.
 */
function personOf(text: string, taken: Set<string>): string | null {
  const tokens = [...text.matchAll(/\p{L}[\p{L}\p{M}'’.-]*/gu)].map((m) => m[0]);
  const found: Array<{ at: number; words: string[]; possessive: boolean }> = [];
  let run: string[] = [];
  let start = 0;
  const close = (possessive: boolean) => {
    if (run.length) found.push({ at: start, words: run, possessive });
    run = [];
  };
  tokens.forEach((raw, i) => {
    const possessive = /['’]s$/u.test(raw);
    const word = raw.replace(/['’]s$/u, '').replace(/[.'’-]+$/u, '');
    const f = fold(word);
    const name = /^\p{Lu}/u.test(word) && /\p{Ll}/u.test(word) && f.length >= 2 && !NOT_A_NAME.has(f) && !taken.has(f) &&
      !GENERIC.has(f) && !EDGE.has(f) && !(SPORT_BOOK.of(f) && SPORT_BOOK.of(f) !== 'all') && dataOf(f) === null;
    if (!name) return close(false);
    if (!run.length) start = i;
    run.push(word);
    if (possessive) close(true);
  });
  close(false);
  for (const r of found) {
    if (r.at === 0 && r.words.length < 2 && !r.possessive) continue;
    return r.words.join(' ');
  }
  // A status question can name its player entirely in lower case. Read only these explicit name slots; capital
  // letters elsewhere remain the signal, so ordinary words never become a person or displace a favourite team.
  const status = /^(?:is|was|will)\s+([\p{L}][\p{L}\p{M}'’ .-]{1,60}?)\s+(?:on (?:the )?injury report|healthy|hurt|injured|questionable|doubtful|playing|out)\b/iu.exec(text) ??
    /^([\p{L}][\p{L}\p{M}'’ .-]{1,60}?)\s+(?:injury status|injury news|injury report|injuries)\b/iu.exec(text);
  if (status) {
    const name = status[1].trim();
    const words = fold(name).split(' ');
    if (words.some((w) => !taken.has(w) && !NOT_A_NAME.has(w) && !GENERIC.has(w) && !EDGE.has(w))) return name;
  }
  return null;
}

const SOURCE_WORDS = new WeakMap<Registry, Map<string, string[]>>();

/** Registry sources a question names by the first word of their id ('polymarket', 'kalshi', 'statmuse'). */
function sourcesNamed(words: string[], registry: Registry): string[] {
  let byWord = SOURCE_WORDS.get(registry);
  if (!byWord) {
    byWord = new Map();
    const leagueWords = new Set(LEAGUE_WORDS.map((l) => l.f));
    for (const src of registry.sources) {
      const w = src.id.split('-')[0];
      if (w.length < 5 || COMMON_IDS.has(w) || GENERIC.has(w) || NOT_A_NAME.has(w) || leagueWords.has(w) || dataOf(w) !== null) continue;
      if (SPORT_BOOK.of(w)) continue;
      byWord.set(w, [...(byWord.get(w) ?? []), src.id]);
    }
    SOURCE_WORDS.set(registry, byWord);
  }
  for (const w of words) {
    const ids = byWord.get(w);
    if (ids) return ids;
  }
  return [];
}

// ---- the plan ----

export interface PlanContext {
  prefs: Prefs | null;
  registry: Registry;
  teams: GameRef[];
  now: number;
  timezone?: string;
  /** The day the question means (YYYY-MM-DD), when the caller read its date words; else today where it is asked. */
  day?: string;
}

/** The registry kind of data each type asks find_sports_sources for, in a hand-off. */
export const DATA_OF: Readonly<Record<QuestionType, string>> = Object.freeze({
  live: 'scores', schedule: 'schedule', standings: 'rankings', box: 'play-by-play', stats: 'stats', compare: 'stats', history: 'history',
  odds: 'odds', markets: 'markets', injuries: 'injuries', news: 'news', fantasy: 'stats', rules: 'news', venue: 'venues', social: 'social',
});

/** The leagues get_odds prices; a team of another league is priced through the coverage map. */
export const ODDS_LEAGUES: ReadonlySet<TeamLeague> = new Set<TeamLeague>(['nhl', 'mlb', 'nfl', 'nba', 'premier-league', 'mls']);
/** Before this hour, local time, 'today' is still the night that began the day before: one slate a night. */
const EARLY_HOUR = 5;
/** The zone of a question's day when neither the asker nor the competition gives one: the NHL's and MLB's. */
export const DEFAULT_ZONE = 'America/New_York';
/** Characters of a read whose lines are kept only when they name the team or person asked about, or of a recipe. */
export const WIDE_READ = 12_000;

/** The favourite teams of a profile, as teams.ts teams, in the order kept. */
export function favoriteTeams(prefs: Prefs | null): Team[] {
  const ids = prefs?.favorites?.teams ?? [];
  return ids.flatMap((id) => TEAMS.find((t) => t.id === id) ?? []);
}

/** A day as YYYY-MM-DD in a zone (UTC for none or a bad one). */
export function dayIn(now: number, zone: string | undefined): string {
  try {
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: zone ?? 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    return p.slice(0, 10);
  } catch {
    return new Date(now).toISOString().slice(0, 10);
  }
}

/** The day a question with no date words means where it is asked: the local date, or the day before until 05:00. */
export function askedDay(now: number, zone: string): string {
  let hour = 12;
  try {
    hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: '2-digit', hourCycle: 'h23' }).format(now)) % 24;
  } catch {
    hour = new Date(now).getUTCHours();
  }
  const day = dayIn(now, zone);
  return hour < EARLY_HOUR ? new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) : day;
}

/** The zone a question's day is read in: the asker's, else the competition's own, else US Eastern. */
export function zoneOf(timezone: string | undefined, named: Pick<Named, 'competition'>): string {
  return timezone ?? competitionZone(named.competition) ?? DEFAULT_ZONE;
}

/** The market a one-game odds question asks about. */
function marketOf(q: string): 'moneyline' | 'spread' | 'total' | undefined {
  if (/spread|\bline\b(?! ?up)|handicap|against the spread|\bats\b|puck line|run line/.test(q) && !/money ?line/.test(q)) return 'spread';
  if (/\btotal\b|over ?\/? ?under|\bo\/u\b|the (?:over|under)\b/.test(q)) return 'total';
  if (/money ?line/.test(q)) return 'moneyline';
  return undefined;
}

export interface Filled { params: Record<string, string>; missing: string[] }

/**
 * Values for an endpoint's parameters from the question: a text parameter takes the question as asked; a date the
 * day asked about; a year the year named, else the season's; an enum or slug the league, sport or team named when
 * one of its values is that. A parameter with a default is left out; an id nobody can give is missing.
 */
export function fillParams(ep: RegistryEndpoint, question: string, named: Named, day: string, now: number, given: Record<string, string | number> = {}): Filled {
  const params: Record<string, string> = {};
  const missing: string[] = [];
  for (const [name, p] of Object.entries(ep.params ?? {})) {
    if (given[name] !== undefined) { params[name] = String(given[name]); continue; }
    const value = valueFor(ep, name, p, question, named, day, now);
    if (value !== null) params[name] = value;
    else if (p.default === undefined) missing.push(name);
  }
  return { params, missing };
}

function valueFor(ep: RegistryEndpoint, name: string, p: RegistryParam, question: string, named: Named, day: string, now: number): string | null {
  switch (p.type) {
    case 'text': {
      if (takesTeam(name, p) && named.teams[0]) return named.teams[0].name;
      if (!asksWords(name, p, ep)) return null;
      const room = Math.max(10, 139 - name.length);
      const q = String(question).replace(/\s+/g, ' ').trim();
      return q.length > room ? q.slice(0, room).replace(/\s+\S*$/, '') : q;
    }
    case 'date':
      return p.default === undefined ? day : null;
    case 'year':
      if (named.year) return String(named.year);
      return p.default === undefined ? String(new Date(now).getUTCFullYear()) : null;
    case 'enum':
    case 'slug': {
      const teamValue = teamParamValue(name, p, named.teams.flatMap((t) => [t.code, t.name, t.nickname ?? '', ...t.alt]));
      if (teamValue !== null) return teamValue;
      const values = p.values ?? [];
      const want = [
        ...named.teams.map((t) => t.code),
        ...(named.league ? [named.league, LEAGUE_COMPETITION[named.league]] : []),
        ...(named.competition ? [named.competition] : []),
        ...(named.sport ? [named.sport, SPORT_BOOK.name(named.sport)] : []),
      ].map((v) => fold(v).replace(/ /g, '-'));
      for (const w of want) {
        const hit = values.find((v) => fold(String(v)).replace(/ /g, '-') === w);
        if (hit !== undefined) return String(hit);
      }
      return null;
    }
    default:
      return null;
  }
}

/** 'the Bruins', or a team's whole name when it has no nickname. */
export const sentenceName = (t: Team): string => (t.nickname ? `the ${t.nickname}` : t.name);

/**
 * One step for a question: which tool, with which arguments, and why. Odds and markets for one game go to get_odds;
 * futures to the map's futures cell; settled rules need no call; every other type to the coverage map's cell for
 * the type and the competition (a recipe where one is recorded), read when every parameter can be filled, else a
 * hand-off naming the source and what is missing. A question that names no team, player, league, competition, sport
 * or source, and is not about a whole slate, takes the profile's favourite team for live, box, schedule and one-game
 * odds questions, never for futures. A read_sports_source plan's params is an object; the caller sends it as
 * 'name=value' items.
 */
export function plan(question: string, ctx: PlanContext): RoutePlan {
  const q = norm(question);
  const c = classify(question);
  const oneGame = (['live', 'box', 'odds', 'markets', 'schedule', 'injuries', 'venue'] as string[]).includes(c.type) && !c.futures;
  const named = namedIn(question, ctx.registry, oneGame);
  const profile: RoutePlan['profile'] = [];
  const base = { type: c.type, kind: c.kind, picture: c.picture, movement: c.movement, futures: c.futures, profile };
  const nothingNamed = !named.teams.length && !named.league && !named.competition && !named.sport && !named.person && !named.sources.length;
  const fills = !c.futures && ['live', 'box', 'schedule', 'odds'].includes(c.type) && (OURS.test(q) || !SLATE_ASK.test(q));
  if (nothingNamed && fills) {
    const fav = favoriteTeams(ctx.prefs);
    if (fav.length) {
      const team = ['live', 'box'].includes(c.type) ? fav.find((t) => ctx.teams.some((g) => sameTeam(g, t))) ?? fav[0] : fav[0];
      named.teams = [team];
      named.league = team.league;
      named.competition = LEAGUE_COMPETITION[team.league];
      named.sport = LEAGUE_SPORT[team.league];
      profile.push('teams');
    }
  }
  if (ctx.timezone) profile.push('timezone');
  const oddsOff = ctx.prefs?.odds === 'off';
  if (oddsOff && c.type !== 'odds' && c.type !== 'markets') profile.push('odds');
  const day = ctx.day ?? askedDay(ctx.now, zoneOf(ctx.timezone, named));
  const team = named.teams[0];
  const out = (tool: RouteTool, args: Record<string, unknown>, why: string, type: QuestionType | 'unknown' = c.type): RoutePlan =>
    ({ ...base, type, tool, arguments: args, why });
  const fromProfile = profile.includes('teams') && team ? `, ${sentenceName(team)}, your team from your Shortstop profile` : '';

  if (c.type === 'rules') return out('none', {}, 'a settled rule is general knowledge: no source is read');

  // One game's prices go to get_odds; a championship or award is a futures question for the map.
  if ((c.type === 'odds' || c.type === 'markets') && !c.futures && team && ODDS_LEAGUES.has(team.league)) {
    const market = marketOf(q);
    const other = named.teams.find((t) => t !== team && t.league === team.league);
    return out('get_odds', {
      game: other ? `${team.name} vs ${other.name}`.slice(0, 60) : team.name,
      league: team.league,
      ...(ctx.day ? { date: ctx.day } : {}),
      ...(market ? { market } : {}),
      ...(c.movement ? { movement: true } : {}),
    }, `prices for ${team.name}'s next game${fromProfile}`);
  }

  // How a team is doing: live while it plays, else where it stands.
  const type: QuestionType | 'unknown' = c.type === 'live' && HOW_DOING.test(q) && team &&
    !ctx.teams.some((g) => sameTeam(g, team) && (g.phase === 'live' || g.phase === 'break')) ? 'standings' : c.type;

  // The live engine's own leagues: Part A's tools answer games, plays and slates.
  if (team && LIVE_TEAM_LEAGUES.has(team.league) && ['live', 'box', 'schedule', 'unknown'].includes(type)) {
    const next = type === 'schedule' && (NEXT.test(q) || profile.includes('teams'));
    const tool: RouteTool = c.kind === 'follow' ? 'show_game' : type === 'box' ? 'get_plays' : type === 'schedule' ? 'list_games' : 'get_game';
    return out(tool, tool === 'list_games' ? { team: team.nickname || team.name } : { game: team.nickname || team.name },
      `${next ? 'the next game of ' : ''}${team.name} on the live feed${fromProfile}`, type);
  }

  // A live league or sport with no team: the live slate.
  const liveLeague = (named.league && LIVE_TEAM_LEAGUES.has(named.league)) || (!named.league && !named.competition && named.sport !== null && LIVE_SPORT_IDS.has(named.sport));
  if (!team && liveLeague && ['live', 'box', 'schedule'].includes(type)) {
    return out('list_games', { ...(named.league ? { league: LEAGUE_COMPETITION[named.league] } : { sport: named.sport }) }, 'the live slate for the league asked about', type);
  }

  if (type === 'unknown') {
    if (named.sources.length) return out('find_sports_sources', { source: named.sources[0] }, 'the source named, with no question type to choose an endpoint');
    const args = { ...(named.sport ? { sport: named.sport } : {}), ...(named.competition ? { competition: named.competition } : {}),
      ...(named.person ? { query: named.person } : {}) };
    return Object.keys(args).length ? out('find_sports_sources', args, 'no question type was read: the sources for what it names') : out('none', {}, 'no question type and nothing named');
  }
  // A player's, a team's or a year's own numbers or past: an endpoint that takes the question as words answers it,
  // where a fixed table answers only itself. An injuries or news question about a person with no team: a search.
  const words = (['stats', 'history', 'compare'].includes(type) && (!!named.person || !!team || named.year !== null || (!named.competition && !named.sport))) ||
    (!!named.person && !team && ['fantasy', 'injuries', 'news'].includes(type));
  const place = {
    ...(named.competition ? { competition: named.competition } : {}),
    ...(named.sport ? { sport: named.sport } : {}),
    ...(c.futures ? { futures: true } : {}),
    ...(oddsOff && type !== 'odds' && type !== 'markets' ? { noPrices: true } : {}),
    ...(team ? { team: true, ...(type === 'news' ? { teamValues: [team.code, team.name, team.nickname ?? '', ...team.alt] } : {}) } : {}),
    ...(words ? { words: true } : {}),
  };
  // A source named by name is tried alone first; when it gives nothing for this type, the map's choice.
  let cell = named.sources.length ? coverageCell(ctx.registry, type, { ...place, sources: named.sources }) : null;
  if (!cell?.source) cell = coverageCell(ctx.registry, type, place);
  const hand = (why: string) => out('find_sports_sources', {
    ...(named.sport ? { sport: named.sport } : {}), data: DATA_OF[type], ...(named.competition ? { competition: named.competition } : {}),
    ...(c.futures ? { query: 'futures' } : named.person ? { query: named.person } : {}),
  }, why, type);
  if (!cell.source || !cell.endpoint) return hand(cell.cannot ?? 'no callable source covers this');
  const src = ctx.registry.byId.get(cell.source);
  const ep = src?.endpoints.find((e) => e.name === cell.endpoint);
  if (!src || !ep) return hand('the coverage map named a source the registry does not hold');
  const given = cell.params ? recipeParams(cell, ctx.now) : {};
  const filled = fillParams(ep, question, named, day, ctx.now, given);
  if (filled.missing.length) {
    return out('find_sports_sources', { source: src.id }, `${src.id} ${ep.name} needs ${filled.missing.join(', ')}, which the question does not give`, type);
  }
  // A recipe's table, and an injuries or news read about a team or a person, are read wide: their lines are kept or
  // drawn, never cut at the default 4,000.
  const wide = !!cell.rows || ((type === 'injuries' || type === 'news') && (!!team || !!named.person));
  const args: Record<string, unknown> = {
    source: src.id, endpoint: ep.name,
    ...(Object.keys(filled.params).length ? { params: filled.params } : {}),
    ...(cell.pick ? { pick: cell.pick } : {}),
    ...(wide ? { max_chars: WIDE_READ } : {}),
  };
  return out('read_sports_source', args, `${type} for ${named.competition ?? (named.sport ? SPORT_BOOK.name(named.sport) : 'any sport')}: ${src.id} ${ep.name}${fromProfile}`, type);
}

/** Whether a slate game is a teams.ts team's (its code, in the same league's adapter). */
export function sameTeam(g: GameRef, team: Team): boolean {
  const prefix = team.id.slice('team:'.length, team.id.lastIndexOf('.') + 1);
  return g.key.startsWith(prefix) && (g.home.code === team.code || g.away.code === team.code);
}
