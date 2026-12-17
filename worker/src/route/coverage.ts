// The coverage map: for a question type and a place (a competition, else a sport), the one registry endpoint that
// answers it best, or why none can. Built from the registry loaded at run time, one cell at a time on first use and
// memoized per isolate (the whole map is for tests only), because its counts move with every re-judging. Candidates
// are callable endpoints (verified, no key, typed params, a readable format) of sources that pass the type's predicate
// (coverage-matrix.mjs QTYPES, ported), ranked: the competition matches; every required parameter can be filled; the
// endpoint fits the type; tier; measured latency. A recorded recipe overrides the ranking for its cell.

import { READABLE_FORMATS, SPORTS as SPORT_BOOK, competitionOf, fold } from '../registry.ts';
import { TEAM_LEAGUES } from '../teams.ts';
import { QUESTION_TYPES } from '../mcp/contracts.ts';
import type { CoverageCell, QuestionType, SportTier } from '../mcp/contracts.ts';
import type { Registry, RegistryEndpoint, RegistryParam, RegistrySource } from '../mcp/types.ts';
import { recipeFor } from './recipes.ts';

/**
 * Where a question is about and what it gives: a competition, else a sport; futures; odds off (no priced source);
 * a team named (a team parameter can be filled); a person named (an endpoint that takes the question as words answers
 * a player's question best); sources the question names by name ('polymarket'), which are tried alone.
 */
export interface Place { competition?: string; sport?: string; futures?: boolean; noPrices?: boolean; team?: boolean; teamValues?: readonly string[]; words?: boolean; sources?: readonly string[] }

// ---- the type predicates (coverage-matrix.mjs QTYPES) ----

const RX = {
  standings: /standings?|league table|\btable\b|ladder|bracket|playoff picture|tournament draw|seeding/i,
  box: /box ?score|game-summary|summary of one game|game-events|play-by-play|\bpbp\b|events of one/i,
  h2h: /head-to-head|\bh2h\b/i,
  lineup: /lineup|line-up|starting|probable|availability|inactive|injur|depth chart/i,
  fantasy: /fantasy|\badp\b|dynasty|projection|\bdfs\b|sleeper|fleaflicker|ottoneu|myfantasyleague/i,
  rules: /\brules?\b|rulebook|laws of the game|playing conditions/i,
};
const PRICES = new Set(['odds-and-sportsbooks', 'prediction-markets-and-exchanges']);
const has = (s: RegistrySource, kind: string) => s.data.includes(kind);
const epText = (s: RegistrySource) => s.endpoints.map((e) => `${e.name} ${e.about ?? ''}`).join(' | ');
const words = (s: RegistrySource) => `${s.id} ${s.name} ${epText(s)}`;
const fantasyOrPrices = (s: RegistrySource) => RX.fantasy.test(words(s)) || PRICES.has(s.category);
const priced = (s: RegistrySource) => PRICES.has(s.category) || s.tier === 'market';

export const QTYPES: Readonly<Record<QuestionType, (s: RegistrySource) => boolean>> = Object.freeze({
  live: (s) => has(s, 'live'),
  schedule: (s) => has(s, 'schedule'),
  standings: (s) => (has(s, 'rankings') || RX.standings.test(epText(s))) && !fantasyOrPrices(s),
  box: (s) => (has(s, 'play-by-play') || RX.box.test(epText(s))) && !RX.fantasy.test(words(s)),
  stats: (s) => has(s, 'stats'),
  history: (s) => has(s, 'history'),
  compare: (s) => (has(s, 'stats') && has(s, 'history')) || RX.h2h.test(epText(s)),
  odds: (s) => has(s, 'odds'),
  markets: (s) => s.category === 'prediction-markets-and-exchanges' && has(s, 'markets'),
  injuries: (s) => has(s, 'injuries') || RX.lineup.test(epText(s)),
  news: (s) => has(s, 'transactions') || has(s, 'news'),
  fantasy: (s) => RX.fantasy.test(words(s)),
  rules: (s) => RX.rules.test(epText(s)) && !has(s, 'markets'),
  venue: (s) => has(s, 'venues') || has(s, 'weather'),
  social: (s) => has(s, 'social') || has(s, 'video'),
});

// ---- endpoint fit ----

/** Words in an endpoint's name or about that say it answers the type. */
const FIT: Readonly<Record<QuestionType | 'futures', RegExp>> = Object.freeze({
  live: /\b(?:live|scoreboard|scores?|now|in progress|results?|matches|games)\b/,
  schedule: /\b(?:schedules?|fixtures?|calendar|games|matches|scoreboard|events?|season matches)\b/,
  standings: /\b(?:standings?|tables?|rankings?|ladder|leaderboards?|order of merit|brackets?)\b/,
  box: /\b(?:box ?scores?|play by play|plays|pbp|summary|timeline|game|match)\b/,
  stats: /\b(?:stats?|statistics|leaders?|leaderboards?|splits|totals|season)\b/,
  compare: /\b(?:stats?|statistics|head to head|h2h|compare|leaders?)\b/,
  history: /\b(?:history|historical|archive|records?|all time|seasons|champions|winners|past)\b/,
  odds: /\b(?:odds|lines?|markets?|prices?|betting|spreads?|moneylines?|offering)\b/,
  futures: /\b(?:futures?|outrights?|winners?|champions?|championship|to win)\b/,
  markets: /\b(?:markets?|events?|prices?|odds|contracts?|search)\b/,
  injuries: /\b(?:injur\w*|lineups?|availability|inactives?|transactions?|player news|news)\b/,
  news: /\b(?:news|stories|articles?|headlines|rss|feed|transactions?|latest)\b/,
  fantasy: /\b(?:fantasy|adp|projections?|rankings?|players?|draft)\b/,
  rules: /\b(?:rules?|rulebook|laws)\b/,
  venue: /\b(?:venues?|stadiums?|arenas?|ballparks?|grounds?|circuits?|tracks?|forecasts?|weather|points?|gridpoints?)\b/,
  social: /\b(?:posts?|social|videos?|highlights?|clips?|feed|search)\b/,
});

/** A text parameter that takes words as a person types them (a search box, a question), not a name or a coordinate. */
export function asksWords(name: string, p: RegistryParam, ep: RegistryEndpoint): boolean {
  if (p.type !== 'text') return false;
  if (/^(?:ask|search|query|question)$/i.test(ep.name)) return true;
  return /^(?:q|query|question|search|terms?|keywords?)$/i.test(name) && /\b(?:search|words|question|as typed|free text|ask)\b/i.test(p.about ?? '');
}

/** A text parameter that takes a team's name ('team', 'Team name or part of it'): filled when the question names a team. */
export function takesTeam(name: string, p: RegistryParam): boolean {
  return p.type === 'text' && (/^(?:team|club|teamname|team_name)$/i.test(name) || /\bteam(?:'s)? name\b/i.test(p.about ?? ''));
}

/** A catalogued team's exact code/name/alias, allowing feed slugs such as Red Sox -> redsox. */
export function teamParamValue(name: string, p: RegistryParam, words: readonly string[]): string | null {
  if (!/^(?:team|club|teamabbr|abbr)$/i.test(name) || !['enum', 'slug'].includes(p.type)) return null;
  const compact = (value: string) => fold(value).replace(/[ _-]/g, '');
  const wanted = new Set(words.filter(Boolean).map(compact));
  const hit = p.values?.find((value) => wanted.has(compact(String(value))));
  return hit === undefined ? null : String(hit);
}

/** One required parameter, of words as typed, and nothing else required: a question can be asked of it as it is. */
export function freeText(ep: RegistryEndpoint): boolean {
  const required = Object.entries(ep.params ?? {}).filter(([, p]) => p.default === undefined);
  return required.length === 1 && asksWords(required[0][0], required[0][1], ep);
}

/** 2 when the endpoint's name says it answers the type, 1 when its about does or it takes free text for a lookup. */
export function typeFit(ep: RegistryEndpoint, type: QuestionType, futures = false): number {
  const re = futures ? FIT.futures : FIT[type];
  const name = fold(ep.name.replace(/[-_]/g, ' '));
  const about = fold(ep.about ?? '');
  const own = re.test(name) ? 2 : re.test(about) ? 1 : 0;
  const text = (type === 'stats' || type === 'history' || type === 'compare') && freeText(ep) ? 1 : 0;
  return Math.max(own, text);
}

// ---- places ----

const T1_COMP: Record<string, RegExp> = {
  'american-football': /\bNFL\b|NCAA (?:FBS|football)|college football|College Football Playoff/i,
  basketball: /\bNBA\b(?!\s*G League)|NCAA (?:Division I )?men'?s basketball|NCAA basketball|college basketball/i,
  baseball: /\bMLB\b/,
  'ice-hockey': /\bNHL\b/,
  soccer: /(?<!Indian )Premier League|\bEPL\b|La ?Liga|Primera Divisi|(?<!2\. |Frauen )\bBundesliga\b|Serie A(?! Women)|Ligue 1|Champions League|Europa League|\bMLS\b|Major League Soccer|(?<!Women's )(?:FIFA )?World Cup|UEFA Euro\b(?! Women)|European Championship|Copa Am[eé]rica|FA Cup|Copa del Rey|Coppa Italia|EFL Cup/i,
};
const T2_COMP: Record<string, RegExp> = {
  basketball: /\bWNBA\b/,
  'ice-hockey': /\bPWHL\b/,
  soccer: /NWSL|Women's|Frauen|Liga F\b|Serie A Women|Liga MX|Brasileir|Eredivisie|Primeira Liga|Scottish Premiership|J\.?\s?League|Saudi|Liga Profesional|Indian Super/i,
};
const T1_SPORTS = new Set(['american-football', 'basketball', 'baseball', 'ice-hockey', 'soccer']);
const T2_SPORTS = new Set(['tennis', 'golf', 'motorsport', 'motorcycle-racing', 'rallying', 'mma', 'boxing', 'cricket', 'rugby-union',
  'rugby-league', 'rugby', 'australian-football', 'horse-racing', 'athletics', 'swimming']);
const T3_SPORTS = new Set(['canadian-football', 'flag-football', 'futsal', 'beach-soccer', '3x3-basketball', 'baseball5']);
const GENERAL = new Set(['all', 'multi-sport']);
export const TIERS: readonly SportTier[] = Object.freeze(['T1', 'T2', 'T3', 'T4', 'G'] as SportTier[]);

/** A sport's tier; a T1 sport's own tier is T1 (its top leagues), the levels below are reached by competition. */
export function sportTier(sport: string): SportTier {
  if (GENERAL.has(sport)) return 'G';
  if (T1_SPORTS.has(sport)) return 'T1';
  if (T2_SPORTS.has(sport)) return 'T2';
  if (T3_SPORTS.has(sport)) return 'T3';
  return 'T4';
}

/** A competition's tier, from its sport and its name (coverage-matrix.mjs tiersOf). */
export function competitionTier(competition: string, sport: string | null): SportTier {
  if (sport && T1_COMP[sport]?.test(competition)) return 'T1';
  if (sport && T2_COMP[sport]?.test(competition)) return 'T2';
  if (!sport) for (const re of Object.values(T1_COMP)) if (re.test(competition)) return 'T1';
  if (sport && !T1_SPORTS.has(sport)) return sportTier(sport);
  return 'T3';
}

/** Every folded name a competition goes by: its own, and the other names registry.ts and teams.ts give it. */
export function competitionKeys(competition: string): Set<string> {
  const keys = new Set<string>([fold(competition), fold(competition.replace(/\([^)]*\)/g, ' '))]);
  const known = competitionOf(competition);
  if (known) for (const n of known.names) keys.add(fold(n));
  for (const league of Object.values(TEAM_LEAGUES)) if (league.names.some((n) => keys.has(fold(n)))) for (const n of league.names) keys.add(fold(n));
  keys.delete('');
  return keys;
}

/** The sport a competition is played in, by registry.ts's names; null when it does not know it. */
function sportOfCompetition(competition: string): string | null {
  return competitionOf(competition)?.sport ?? null;
}

/** Whether a source lists the competition by one of its names. */
export function listsCompetition(src: RegistrySource, keys: Set<string>): boolean {
  return src.competitions.some((c) => keys.has(fold(c)) || keys.has(fold(c.replace(/\([^)]*\)/g, ' '))));
}

// The home time zone of competitions played outside North America, for 'today' when the asker gave no zone: a Big
// Bash match 'today' is the day in Sydney, not in New York. Narrowest first ('Indian Premier League' before 'Premier
// League'). A competition not listed takes the asker's zone, US Eastern without one.
const ZONES: ReadonlyArray<readonly [RegExp, string]> = Object.freeze([
  [/\bipl\b|indian premier league|indian super league|pro kabaddi/i, 'Asia/Kolkata'],
  [/\bpsl\b|pakistan super league/i, 'Asia/Karachi'],
  [/\bnpb\b|nippon professional|j\.? ?league|\bb\.? ?league\b/i, 'Asia/Tokyo'],
  [/\bkbo\b|\bk ?league\b|\bkbl\b/i, 'Asia/Seoul'],
  [/big bash|\bw?bbl\b|sheffield shield|one-day cup|\bwncl\b|a-league|\bafl\b|\bnrl\b|super netball|\bnbl\b|australian/i, 'Australia/Sydney'],
  [/super rugby|\bnpc\b|new zealand/i, 'Pacific/Auckland'],
  [/premier league|\bepl\b|efl|fa cup|scottish|\bspfl\b|super league|premiership|the hundred|county championship|vitality blast|wimbledon|\bpdc\b|english/i, 'Europe/London'],
  [/la ?liga|copa del rey|\bacb\b|liga f\b/i, 'Europe/Madrid'],
  [/bundesliga|dfb|\bdel\b/i, 'Europe/Berlin'],
  [/serie a|coppa italia|lega ?basket/i, 'Europe/Rome'],
  [/ligue 1|coupe de france|top 14|roland|\blnh\b/i, 'Europe/Paris'],
  [/champions league|europa league|conference league|euroleague|eurocup|uefa/i, 'Europe/Paris'],
  [/eredivisie/i, 'Europe/Amsterdam'],
  [/primeira liga/i, 'Europe/Lisbon'],
  [/\bshl\b|allsvenskan/i, 'Europe/Stockholm'],
  [/liiga/i, 'Europe/Helsinki'],
  [/brasileir/i, 'America/Sao_Paulo'],
  [/liga profesional|argentin/i, 'America/Argentina/Buenos_Aires'],
  [/liga mx/i, 'America/Mexico_City'],
]);

/** The home time zone of a competition played outside North America, or null (the asker's zone, else US Eastern). */
export function competitionZone(competition: string | null | undefined): string | null {
  if (typeof competition !== 'string' || !competition) return null;
  for (const [re, zone] of ZONES) if (re.test(competition)) return zone;
  return null;
}

function coversSport(src: RegistrySource, sport: string): boolean {
  const family = SPORT_BOOK.family(sport);
  return src.sports.some((s) => s === sport || family.has(s));
}

// ---- candidates ----

const TIER_ORDER = ['official', 'licensed', 'aggregator', 'community', 'editorial', 'market', 'social', 'search'];
const tierRank = (tier: string) => {
  const i = TIER_ORDER.indexOf(tier);
  return i < 0 ? TIER_ORDER.length : i;
};

/** Whether every parameter without a default can be given by a question, a profile or the slate. */
export function fillable(ep: RegistryEndpoint, keys: Set<string>, sport: string | null, team = false, teamValues: readonly string[] = []): boolean {
  for (const [name, p] of Object.entries(ep.params ?? {})) {
    if (p.default !== undefined) continue;
    if (p.type === 'date' || p.type === 'year' || asksWords(name, p, ep) || (team && takesTeam(name, p))) continue;
    if (p.type === 'enum' || p.type === 'slug') {
      if (team && teamValues.length && /^(?:team|club|teamabbr|abbr)$/i.test(name)) {
        if (teamParamValue(name, p, teamValues) !== null) continue;
        return false;
      }
      const values = (p.values ?? []).map((v) => fold(String(v)));
      const wants = [...keys, ...(sport ? [fold(sport.replace(/-/g, ' ')), fold(SPORT_BOOK.name(sport))] : [])];
      if (values.some((v) => wants.includes(v) || wants.includes(v.replace(/ /g, '-')))) continue;
      // A team's code is given by the team the question names.
      if (/^(?:team|club|teamabbr|abbr)$/i.test(name) && values.length >= 8) continue;
      return false;
    }
    return false; // an id (int) nobody can give from words
  }
  return true;
}

const callableSource = (s: RegistrySource) => s.status === 'verified' && s.auth === 'none' && !s.env.length;
const readableEndpoint = (ep: RegistryEndpoint) => READABLE_FORMATS.has(ep.format) && /^https:\/\//.test(ep.url) && !!ep.params;

interface Candidate { src: RegistrySource; ep: RegistryEndpoint; comp: number; fill: number; fit: number; words: number; breadth: number; team: number }

// The competition is a filter first (another league's source never answers); among the sources that cover it, an
// endpoint the question can fill outranks one it cannot, whatever its tier, because an endpoint nobody can fill is a
// dead end (second pass A6); for a person's question, an endpoint that takes the question as words ('Ohtani's 2025
// season' to statmuse ask), since no player id can be given; then the sources that name the competition before those
// that cover every one.
function better(a: Candidate, b: Candidate): number {
  return b.fill - a.fill || b.words - a.words || b.comp - a.comp || b.fit - a.fit || b.breadth - a.breadth || tierRank(a.src.tier) - tierRank(b.src.tier) || b.team - a.team ||
    (a.src.latency_s ?? Infinity) - (b.src.latency_s ?? Infinity) || (a.src.id < b.src.id ? -1 : a.src.id > b.src.id ? 1 : 0) ||
    (a.ep.name < b.ep.name ? -1 : a.ep.name > b.ep.name ? 1 : 0);
}

/** A type in a sentence: 'no source Shortstop can call gives injury reports for NFL'. */
const WHAT: Readonly<Record<QuestionType, string>> = Object.freeze({
  live: 'live scores', schedule: 'schedules', standings: 'standings', box: 'box scores and plays', stats: 'stats', compare: 'stats to compare',
  history: 'history and records', odds: 'odds', markets: 'market prices', injuries: 'injury reports', news: 'news', fantasy: 'fantasy data',
  rules: 'rules', venue: 'venue and weather facts', social: 'posts',
});

const CELLS = new WeakMap<Registry, Map<string, CoverageCell>>();

/**
 * The one cell a question needs, keyed type|competition (type|sport only for a question that names a sport and no
 * league), computed on first use and kept per isolate. A source that names no competitions covers every competition
 * of its sports, after the sources that name this one; a source that names other competitions only never answers.
 */
export function coverageCell(registry: Registry, type: QuestionType, place: Place): CoverageCell {
  const key = `${type}|${place.futures ? 'f' : ''}|${place.noPrices ? 'n' : ''}|${place.team ? 't' : ''}|${place.words ? 'w' : ''}|` +
    `${place.teamValues?.join(',') ?? ''}|${place.sources?.length ? place.sources.join(',') : ''}|${place.competition ? fold(place.competition) : ''}|${place.competition ? '' : (place.sport ?? '')}`;
  let cells = CELLS.get(registry);
  if (!cells) CELLS.set(registry, (cells = new Map()));
  const hit = cells.get(key);
  if (hit) return hit;
  const cell = Object.freeze(build(registry, type, place));
  cells.set(key, cell);
  return cell;
}

function build(registry: Registry, type: QuestionType, place: Place): CoverageCell {
  const competition = place.competition ?? null;
  const sport = place.sport ?? (competition ? sportOfCompetition(competition) : null);
  const tier: SportTier = competition ? competitionTier(competition, sport) : sport ? sportTier(sport) : 'G';
  const base = { type, sport: sport ?? 'all', competition, tier, params: null, pick: null, rows: null };
  const where = competition ?? (sport ? SPORT_BOOK.name(sport) : 'any sport');
  const what = place.futures ? 'futures prices' : WHAT[type];

  if (!place.futures && !place.noPrices) {
    const recipe = recipeFor(registry, type, competition ?? undefined);
    if (recipe && (!place.sources?.length || place.sources.includes(recipe.source))) {
      return {
        ...base, source: recipe.source, endpoint: recipe.endpoint, params: { ...recipe.params }, pick: recipe.pick || null,
        rows: recipe.rows || null, cannot: null,
      };
    }
  }

  const keys = competition ? competitionKeys(competition) : new Set<string>();
  const pass = place.futures ? (s: RegistrySource) => QTYPES.odds(s) || QTYPES.markets(s) : QTYPES[type];
  const found: Candidate[] = [];
  const keyed: string[] = [];
  for (const src of registry.sources) {
    if (!pass(src)) continue;
    // Prices answer only price questions: a book's or a market's own 'history' or 'events' is not a sport's.
    if ((place.noPrices || (type !== 'odds' && type !== 'markets' && !place.futures)) && priced(src)) continue;
    if (place.sources?.length && !place.sources.includes(src.id)) continue;
    let comp: number;
    if (competition) {
      if (listsCompetition(src, keys)) comp = 3;
      else if (!src.competitions.length && (sport ? coversSport(src, sport) || src.sports.includes('all') : src.sports.includes('all'))) comp = src.sports.includes('all') ? 1 : 2;
      else continue;
    } else if (sport) {
      if (coversSport(src, sport)) comp = src.sports.length === 1 ? 3 : 2;
      else if (src.sports.includes('all')) comp = 1;
      else continue;
    } else comp = src.sports.includes('all') ? 2 : 1;
    if (!callableSource(src)) {
      for (const e of src.env) if (!keyed.includes(e)) keyed.push(e);
      continue;
    }
    for (const ep of src.endpoints) {
      if (!readableEndpoint(ep)) continue;
      const fit = typeFit(ep, type, place.futures);
      if (fit === 0) continue;
      // With no league or sport given, a broad major-sports feed is likelier to hold the named person's news than
      // a regional feed. Once a place is known, only that place decides: breadth never overrides its competition.
      const breadth = !competition && !sport && src.sports.includes('all')
        ? src.competitions.filter((c) => competitionTier(c, null) === 'T1').length : 0;
      const team = type === 'news' && place.team && Object.entries(ep.params).some(([name, p]) =>
        takesTeam(name, p) || teamParamValue(name, p, place.teamValues ?? []) !== null) ? 1 : 0;
      found.push({ src, ep, comp, fill: fillable(ep, keys, sport, place.team, place.teamValues) ? 1 : 0, fit, words: place.words && freeText(ep) ? 1 : 0, breadth, team });
    }
  }
  if (!found.length) {
    const cannot = keyed.length
      ? `the sources that give ${what} for ${where} need a key (${keyed.slice(0, 3).join(', ')}), read only inside Shortstop's own tools`
      : `no source Shortstop can call gives ${what} for ${where}`;
    return { ...base, source: null, endpoint: null, cannot };
  }
  found.sort(better);
  const best = found[0];
  return { ...base, source: best.src.id, endpoint: best.ep.name, cannot: null };
}

/** The leagues whose cells the map lists by competition: the T1 leagues people ask about most, and the other teams.ts ones. */
export const MAP_COMPETITIONS: readonly string[] = Object.freeze(['NFL', 'NBA', 'MLB', 'NHL', 'Premier League', 'MLS', 'WNBA',
  'College football', "Men's college basketball", 'La Liga', 'Bundesliga', 'Serie A', 'Ligue 1', 'UEFA Champions League']);

/** Every cell: each type by each listed competition and each sport the registry names. Tests only: the request path builds one cell. */
export function coverageMap(registry: Registry): Map<string, CoverageCell> {
  const map = new Map<string, CoverageCell>();
  const sports = new Set<string>();
  for (const s of registry.sources) for (const sp of s.sports) sports.add(sp);
  for (const type of QUESTION_TYPES) {
    for (const competition of MAP_COMPETITIONS) map.set(`${type}|${competition}`, coverageCell(registry, type, { competition }));
    for (const sport of sports) map.set(`${type}|${sport}`, coverageCell(registry, type, { sport }));
  }
  return map;
}
