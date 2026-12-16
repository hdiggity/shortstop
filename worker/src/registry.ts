// The source registry as the Worker reads it. site/data/registry.json lists the sources read_sports_source may
// call, each with the endpoints it may read; site/data/sources.json indexes every manifest, blocked and dead ones
// included. `node scripts/sources.mjs index` writes both, and the Worker serves them as static files. The registry
// is read once per isolate through the assets binding, the index only when a caller asks for unusable sources, and
// a failed read is never kept, so the next call tries again. The sport vocabulary (ids, names, aliases, parents) is
// sources/sports.json, bundled. Nothing here fetches a source.

import sportsFile from '../../sources/sports.json' with { type: 'json' };
import type { IndexSource, McpEnv, Registry, RegistryEndpoint, RegistrySource } from './mcp/types.ts';

export const REGISTRY_ASSET = 'https://assets.local/data/registry.json';
export const INDEX_ASSET = 'https://assets.local/data/sources.json';
/** The public index: what every answer built from the registry cites. */
export const INDEX_URL = 'https://shortstop.sh/data/sources.json';

/** Kinds of data a source covers: DATA in scripts/sources.mjs (a test keeps the two equal). */
export const DATA: readonly string[] = ['live', 'play-by-play', 'scores', 'schedule', 'stats', 'history', 'odds', 'markets',
  'news', 'injuries', 'transactions', 'social', 'video', 'identity', 'venues', 'weather', 'officials', 'tickets',
  'rankings', 'search'];
/** Tiers in the order a list of sources ranks them. */
export const TIERS: readonly string[] = ['official', 'licensed', 'market', 'aggregator', 'editorial', 'community', 'social', 'search'];
/** Formats read_sports_source reads (geojson as JSON). pdf, xlsx and wss streams are not read. */
export const READABLE_FORMATS: ReadonlySet<string> = new Set(['json', 'geojson', 'html', 'xml', 'rss', 'atom', 'csv', 'text']);
export const NEEDS_KEY = "needs a key; read only inside Shortstop's own tools";

const SOURCE_ID = /^[a-z0-9][a-z0-9-]{1,63}$/; // read_sports_source's `source` pattern
const ENDPOINT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/; // and its `endpoint` pattern

/** The registry cannot be read: not built, or not what the index command writes. The message says which. */
export class RegistryUnavailable extends Error {}

// ---- Loading ----

type Assets = { ASSETS: McpEnv['ASSETS'] };
// The parsed registry, never a promise: a promise begun in one request and awaited by another is not safe on Workers.
let cached: Registry | null = null;

/** The registry, read from the static assets once per isolate. Rejects with RegistryUnavailable, and keeps nothing. */
export async function loadRegistry(env: Assets): Promise<Registry> {
  if (cached) return cached;
  const reg = build(await readAsset(env, REGISTRY_ASSET, 'registry'), env);
  cached = reg;
  return reg;
}

/** Forget the registry and its index (tests). */
export function resetRegistryCache(): void {
  cached = null;
}

async function readAsset(env: Assets, url: string, what: string): Promise<unknown> {
  const res = await env.ASSETS.fetch(new Request(url));
  if (res.status === 404) throw new RegistryUnavailable(`the ${what} is not built: node scripts/sources.mjs index`);
  if (!res.ok) throw new RegistryUnavailable(`the ${what} could not be read (HTTP ${res.status})`);
  try {
    return await res.json();
  } catch {
    throw new RegistryUnavailable(`the ${what} is not JSON: node scripts/sources.mjs index`);
  }
}

const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function build(data: unknown, env: Assets): Registry {
  const d = (data ?? {}) as { built?: unknown; sources?: unknown };
  if (typeof d.built !== 'string' || Number.isNaN(Date.parse(d.built)) || !Array.isArray(d.sources)) {
    throw new RegistryUnavailable('the registry is not what the index command writes: node scripts/sources.mjs index');
  }
  const byId = new Map<string, RegistrySource>();
  for (const raw of d.sources as Array<Record<string, unknown>>) {
    const s = tidy(raw);
    if (s && !byId.has(s.id)) byId.set(s.id, s);
  }
  let index: IndexSource[] | null = null;
  return {
    built: d.built,
    sources: [...byId.values()],
    byId,
    async index(): Promise<IndexSource[]> {
      if (index) return index;
      const file = (await readAsset(env, INDEX_ASSET, 'source index')) as { sources?: unknown } | null;
      if (!file || !Array.isArray(file.sources)) throw new RegistryUnavailable('the source index is not what the index command writes');
      index = (file.sources as Array<Record<string, unknown>>).map(tidyEntry).filter((e): e is IndexSource => e !== null);
      return index;
    },
  };
}

/** One registry source with every list a list, or null when its id could not be named to read_sports_source. */
function tidy(raw: Record<string, unknown> | null): RegistrySource | null {
  if (!raw || typeof raw.id !== 'string' || !SOURCE_ID.test(raw.id)) return null;
  const endpoints = (Array.isArray(raw.endpoints) ? raw.endpoints : [])
    .filter((ep): ep is RegistryEndpoint => !!ep && typeof ep.name === 'string' && typeof ep.url === 'string' && typeof ep.format === 'string')
    .map((ep) => ({
      name: ep.name, url: ep.url, format: ep.format, about: typeof ep.about === 'string' ? ep.about : '',
      cadence_s: num(ep.cadence_s), params: ep.params && typeof ep.params === 'object' && !Array.isArray(ep.params) ? ep.params : {},
    }));
  return {
    ...(raw as unknown as RegistrySource),
    sports: list(raw.sports), competitions: list(raw.competitions), data: list(raw.data), env: list(raw.env),
    latency_s: num(raw.latency_s), crawl_delay_s: num(raw.crawl_delay_s), endpoints,
  };
}

function tidyEntry(raw: Record<string, unknown> | null): IndexSource | null {
  if (!raw || typeof raw.id !== 'string' || !SOURCE_ID.test(raw.id) || typeof raw.status !== 'string') return null;
  return { ...(raw as unknown as IndexSource), sports: list(raw.sports), competitions: list(raw.competitions), data: list(raw.data), latency_s: num(raw.latency_s) };
}

// ---- What can be read ----

/** An endpoint read_sports_source can read: an https URL on a host the registry fixes, a format it converts, a name it can be asked by. */
export function endpointReadable(ep: RegistryEndpoint): boolean {
  return ep.url.startsWith('https://') && !hostTakesValue(ep.url) && READABLE_FORMATS.has(ep.format) && ENDPOINT_NAME.test(ep.name);
}

/** Whether an endpoint's host comes from a parameter ({region}.example): the reader reads only hosts the registry fixes. */
export function hostTakesValue(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*\{/i.test(url);
}

/** Whether read_sports_source can read the source now, and if not, why. */
export function usability(src: RegistrySource): { usable: boolean; reason?: string } {
  if (src.status !== 'verified' || src.auth !== 'none' || src.env.length > 0) {
    return { usable: false, reason: src.status === 'verified' || src.status === 'needs-key' ? NEEDS_KEY : `${src.status}: not readable` };
  }
  if (src.endpoints.some(endpointReadable)) return { usable: true };
  if (src.endpoints.length > 0 && src.endpoints.every((ep) => hostTakesValue(ep.url))) {
    return { usable: false, reason: 'its endpoints take their host from a value, and read_sports_source reads only hosts the registry fixes' };
  }
  const other = [...new Set(src.endpoints.map((ep) => (ep.url.startsWith('wss:') ? 'wss' : ep.format)))];
  return { usable: false, reason: other.length ? `no endpoint in a format read_sports_source reads (${other.join(', ')})` : 'lists no endpoint read_sports_source can read yet' };
}

/** Why a source the callable registry leaves out cannot be read, from its index entry. */
export function indexReason(e: IndexSource): string {
  if (e.status === 'blocked') return e.robots === 'disallowed' ? 'blocked: its robots.txt disallows this reader' : 'blocked: a usage preference or its servers refuse this reader';
  if (e.status === 'dead') return 'dead: gone';
  if (e.status === 'candidate') return 'candidate: not checked yet';
  if (e.status === 'needs-key') return NEEDS_KEY;
  return 'not in the callable registry yet';
}

// ---- Words ----

/** Text as the lookups compare it: lower case, accents dropped, anything but letters and digits one space. */
export function fold(text: string): string {
  return text.slice(0, 200).normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Edit distance, for the nearest names a refusal offers. Inputs are short (ids and sport names). */
function distance(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

/** The `n` candidates closest to `word`: ones holding it (or held by it) first, then by edit distance. */
export function nearest(word: string, candidates: Iterable<string>, n = 3): string[] {
  const w = fold(word).slice(0, 64);
  const scored = [...new Set(candidates)].map((c) => {
    const f = fold(c).slice(0, 64);
    const near = w.length > 1 && (f.includes(w) || w.includes(f)) ? -100 + Math.abs(f.length - w.length) : distance(w, f);
    return { c, near };
  });
  return scored.sort((x, y) => x.near - y.near || x.c.localeCompare(y.c)).slice(0, n).map((x) => x.c);
}

// Words that name a kind of data, as people type them.
const DATA_WORDS: Record<string, string> = {
  pbp: 'play-by-play', plays: 'play-by-play', score: 'scores', results: 'scores', result: 'scores',
  schedules: 'schedule', fixtures: 'schedule', fixture: 'schedule', calendar: 'schedule', stat: 'stats',
  statistics: 'stats', historical: 'history', archive: 'history', betting: 'odds', market: 'markets',
  prediction: 'markets', predictions: 'markets', injury: 'injuries', transfers: 'transactions', transfer: 'transactions',
  trades: 'transactions', signings: 'transactions', videos: 'video', highlights: 'video', venue: 'venues',
  stadiums: 'venues', referees: 'officials', umpires: 'officials', ticket: 'tickets', standings: 'rankings',
  ranking: 'rankings', tables: 'rankings',
};

/** The kind of data a word names (`standings` → `rankings`, `transfers` → `transactions`), or null. */
export function dataOf(word: string): string | null {
  const w = fold(word);
  const kebab = w.replace(/ /g, '-');
  return DATA.includes(kebab) ? kebab : (DATA_WORDS[w] ?? null);
}

// ---- Competitions people name as if they were sports ----

/** A competition by the names the registry and people give it (the first as manifests most often write it), and its sport. */
export interface Competition { sport: string; names: string[] }

const COMPETITIONS: readonly Competition[] = [
  { sport: 'basketball', names: ['NBA', 'National Basketball Association'] },
  { sport: 'basketball', names: ['WNBA', "Women's National Basketball Association"] },
  { sport: 'basketball', names: ['NBA G League', 'G League'] },
  { sport: 'basketball', names: ['EuroLeague', 'Euroleague Basketball'] },
  { sport: 'american-football', names: ['NFL', 'National Football League'] },
  { sport: 'ice-hockey', names: ['NHL', 'National Hockey League'] },
  { sport: 'ice-hockey', names: ['AHL', 'American Hockey League'] },
  { sport: 'ice-hockey', names: ['KHL', 'Kontinental Hockey League'] },
  { sport: 'baseball', names: ['MLB', 'Major League Baseball'] },
  { sport: 'baseball', names: ['NPB', 'Nippon Professional Baseball'] },
  { sport: 'baseball', names: ['KBO', 'KBO League'] },
  { sport: 'soccer', names: ['Premier League', 'English Premier League', 'EPL'] },
  { sport: 'soccer', names: ['MLS', 'Major League Soccer'] },
  { sport: 'soccer', names: ['UEFA Champions League', 'Champions League', 'UCL'] },
  { sport: 'soccer', names: ['La Liga', 'LaLiga'] },
  { sport: 'soccer', names: ['Serie A'] },
  { sport: 'soccer', names: ['Bundesliga'] },
  { sport: 'soccer', names: ['Ligue 1'] },
  { sport: 'motorsport', names: ['Formula 1', 'Formula One', 'F1'] },
  { sport: 'motorsport', names: ['NASCAR', 'NASCAR Cup Series'] },
  { sport: 'motorsport', names: ['IndyCar', 'IndyCar Series'] },
  { sport: 'motorcycle-racing', names: ['MotoGP'] },
  { sport: 'cricket', names: ['Big Bash League', 'BBL', 'Big Bash'] },
  { sport: 'cricket', names: ['Indian Premier League', 'IPL'] },
  { sport: 'australian-football', names: ['AFL', 'Australian Football League'] },
  { sport: 'rugby-league', names: ['NRL', 'National Rugby League'] },
  { sport: 'tennis', names: ['ATP', 'ATP Tour'] },
  { sport: 'tennis', names: ['WTA', 'WTA Tour'] },
  { sport: 'golf', names: ['PGA Tour'] },
  { sport: 'golf', names: ['LPGA', 'LPGA Tour'] },
  { sport: 'mma', names: ['UFC', 'Ultimate Fighting Championship'] },
];
const COMPETITION_WORDS = new Map<string, Competition>();
for (const c of COMPETITIONS) for (const n of c.names) COMPETITION_WORDS.set(fold(n), c);

/** The competition a word or phrase names ('nba', 'F1', 'premier league'), with its sport; null when it names none. */
export function competitionOf(text: string): Competition | null {
  if (typeof text !== 'string' || text.length > 80) return null;
  return COMPETITION_WORDS.get(fold(text)) ?? null;
}

// ---- Which endpoint answers a kind of data ----

/** Words in an endpoint's name or what it is about that say it gives a kind of data. */
const KIND_FIT: Record<string, RegExp> = {
  live: /\b(?:live|scoreboard|now|in progress)\b/,
  'play-by-play': /\b(?:play by play|plays|pbp|timeline|race control)\b/,
  scores: /\b(?:scoreboard|scores?|results?|finals?|classification)\b/,
  schedule: /\b(?:schedules?|fixtures?|calendar|draw|games)\b/,
  stats: /\b(?:stats?|statistics|leaders?|box ?scores?|splits|laps?)\b/,
  history: /\b(?:history|historical|archive|records?|all time)\b/,
  odds: /\b(?:odds|lines?|markets?|events?|prices?|betting|spreads?|moneylines?)\b/,
  markets: /\b(?:markets?|odds|events?|prices?|trades?|order ?books?)\b/,
  news: /\b(?:news|stories|articles?|headlines|rss)\b/,
  injuries: /\b(?:injur\w*|lineups?|availability|news)\b/,
  transactions: /\b(?:transactions?|transfers?|trades?|signings?)\b/,
  social: /\b(?:social|posts?)\b/,
  video: /\b(?:videos?|highlights?|clips?)\b/,
  identity: /\b(?:teams?|players?|rosters?|athletes?|clubs?|drivers?|ids?)\b/,
  venues: /\b(?:venues?|stadiums?|arenas?|grounds?|circuits?|tracks?|ballparks?)\b/,
  weather: /\b(?:weather|forecasts?)\b/,
  officials: /\b(?:officials?|referees?|umpires?|assignments?)\b/,
  tickets: /\btickets?\b/,
  rankings: /\b(?:standings?|(?<!injury )tables?|rankings?|ladder|order of merit|leaderboards?|championship)\b/,
  search: /\b(?:search|ask)\b/,
};

/** What a caller wants of an endpoint: a kind of data, and other words from the query. */
export interface EndpointWant { kind: string | null; words: string[] }

/** Whether folded text holds a word, or the word less a plural s, at the start of one of its words. */
function holds(text: string, word: string): boolean {
  if (` ${text}`.includes(` ${word}`)) return true;
  return word.length >= 4 && word.endsWith('s') && ` ${text}`.includes(` ${word.slice(0, -1)}`);
}

/**
 * How well an endpoint gives what is wanted: 4 when its name says the kind of data, 2 when what it is about does,
 * then 2 for each query word in its name and 1 for each in what it is about. 0 when nothing fits.
 */
export function endpointFit(ep: RegistryEndpoint, want: EndpointWant): number {
  const name = fold(ep.name);
  const about = fold(ep.about ?? '');
  const re = want.kind ? KIND_FIT[want.kind] : undefined;
  let fit = re ? (re.test(name) ? 4 : re.test(about) ? 2 : 0) : 0;
  for (const w of want.words) fit += holds(name, w) ? 2 : holds(about, w) ? 1 : 0;
  return fit;
}

// ---- Sports ----

export interface Sport { name: string; aliases?: string[]; parent?: string }
export type SportsVocab = Record<string, Sport>;
export interface SportBook {
  ids: string[];
  /** The sport id a word or phrase names (id, kebab-case, name or alias, any case or accent), or null. */
  of(word: string): string | null;
  name(id: string): string;
  /** The sport, the sports above it and every sport under it. */
  family(id: string): Set<string>;
  /** Sport ids whose names come closest to a word. */
  nearest(word: string, n?: number): string[];
}

export function makeSportBook(vocab: SportsVocab): SportBook {
  const ids = Object.keys(vocab);
  const words = new Map<string, string>();
  // Aliases, then names, then ids: an id always means itself.
  for (const id of ids) for (const a of vocab[id].aliases ?? []) words.set(fold(a), id);
  for (const id of ids) words.set(fold(vocab[id].name ?? id), id);
  for (const id of ids) words.set(fold(id), id);
  const children = new Map<string, string[]>();
  for (const id of ids) {
    const p = vocab[id].parent;
    if (p) children.set(p, [...(children.get(p) ?? []), id]);
  }
  const of = (word: string): string | null => {
    if (typeof word !== 'string' || word.length > 80) return null;
    const w = fold(word);
    if (!w) return null;
    return words.get(w) ?? (w.endsWith('s') ? words.get(w.slice(0, -1)) : undefined) ?? words.get(`${w}s`) ?? null;
  };
  const family = (id: string): Set<string> => {
    const out = new Set<string>([id]);
    for (let p = vocab[id]?.parent; p && !out.has(p); p = vocab[p]?.parent) out.add(p);
    const down = [...(children.get(id) ?? [])];
    for (let c; (c = down.pop());) if (!out.has(c)) { out.add(c); down.push(...(children.get(c) ?? [])); }
    return out;
  };
  return {
    ids, of, family,
    name: (id) => vocab[id]?.name ?? id,
    nearest: (word, n = 3) => {
      const picked: string[] = [];
      for (const key of nearest(word, words.keys(), 40)) {
        const id = words.get(key);
        if (id && !picked.includes(id)) picked.push(id);
        if (picked.length === n) break;
      }
      return picked;
    },
  };
}

/** The bundled vocabulary: sources/sports.json. */
export const SPORTS: SportBook = makeSportBook(sportsFile as SportsVocab);

/** The sport id for a word or phrase, from sources/sports.json ids, names and aliases; null when it names none. */
export function sportOf(word: string): string | null {
  return SPORTS.of(word);
}

// ---- Search ----

export interface SourceQuery { sport?: string; data?: string; competition?: string; query?: string; includeUnusable?: boolean; limit: number }
export interface SourceHit {
  id: string; name: string; tier: string; status: string; usable: boolean; reason?: string;
  source?: RegistrySource; entry?: IndexSource;
  /** How it meets a sport filter: it names the sport, a sport above or under it, or covers every sport. */
  match?: 'sport' | 'related' | 'every-sport';
}
export interface SourceMatches {
  hits: SourceHit[]; // every match, ranked; unusable ones only when includeUnusable
  hidden: number; // registry sources that match but cannot be read now, left out because includeUnusable is false
  indexMissing: boolean; // includeUnusable was asked, but the index of every manifest could not be read
}

/** The fields a source is matched on, the same in the registry and in the index. */
type Facts = Pick<RegistrySource, 'id' | 'name' | 'operator' | 'homepage' | 'tier' | 'sports' | 'competitions' | 'data' | 'latency_s'>;
/**
 * One part of a query: a sport ('hockey'), a competition ('nba', 'formula 1'), a kind of data ('standings') or any
 * other word. Sports and competitions must match; the other words rank, and at least one of them must match when
 * the query names no sport or competition.
 */
interface Term { text: string; kind: 'sport' | 'competition' | 'data' | 'word'; sports: Set<string> | null; data: string | null; names: string[] }
interface Wanted {
  sport: string | null; family: Set<string>; explicit: boolean; // the sport filter; explicit when the caller gave sport
  data: string | null;
  competition: string[]; // the competition filter: what the caller gave, and its other names, folded
  comps: Set<string>; // every competition asked for, by all its names, folded: a source listing one ranks first
  terms: Term[];
  kind: string | null; // the kind of data wanted of an endpoint: data, else a data word in the query
  words: string[]; // query words that are not a sport, a competition or a kind of data
}

const STOP = new Set(['a', 'an', 'the', 'of', 'and', 'or', 'in', 'on', 'for', 'to', 'with', 'by', 'at', 'from', 'about', 'data', 'source', 'sources', 'feed', 'feeds']);
interface Hay { hay: string; comps: string[]; idName: string; opHost: string; compText: string; epNames: string | null; endpoints: string | null }
const HAYS = new WeakMap<object, Hay>();

function host(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function hay(f: Facts): Hay {
  let h = HAYS.get(f);
  if (!h) {
    const comps = f.competitions.map(fold).filter(Boolean);
    const eps = (f as Partial<RegistrySource>).endpoints;
    h = {
      hay: ` ${fold([f.id, f.name, f.operator, host(f.homepage), ...f.competitions].join(' '))} `, comps,
      idName: ` ${fold(`${f.id} ${f.name}`)} `, opHost: ` ${fold(`${f.operator} ${host(f.homepage)}`)} `, compText: ` ${comps.join(' ')} `,
      epNames: Array.isArray(eps) ? ` ${eps.map((ep) => fold(ep.name)).join(' ')} ` : null,
      endpoints: Array.isArray(eps) ? ` ${eps.map((ep) => fold(`${ep.name} ${ep.about ?? ''}`)).join(' ')} ` : null,
    };
    HAYS.set(f, h);
  }
  return h;
}

/** A query read as its terms: competitions and sports first (up to four words each), then kinds of data, then words. */
function termsOf(query: string, book: SportBook): Term[] {
  const t = fold(query).split(' ').filter(Boolean).slice(0, 24);
  const terms: Term[] = [];
  for (let i = 0; i < t.length;) {
    let took = 0;
    for (let len = Math.min(4, t.length - i); len >= 1 && !took; len--) {
      const text = t.slice(i, i + len).join(' ');
      if (len === 1 && STOP.has(text)) break;
      const comp = competitionOf(text);
      const sport = comp ? null : book.of(text);
      const data = comp || sport ? null : dataOf(text);
      if (comp) terms.push({ text, kind: 'competition', sports: book.ids.includes(comp.sport) ? book.family(comp.sport) : null, data: null, names: comp.names.map(fold) });
      else if (sport) terms.push({ text, kind: 'sport', sports: book.family(sport), data: null, names: [] });
      else if (data) terms.push({ text, kind: 'data', sports: null, data, names: [] });
      if (comp || sport || data) took = len;
    }
    if (!took) {
      if (!STOP.has(t[i])) terms.push({ text: t[i], kind: 'word', sports: null, data: null, names: [] });
      took = 1;
    }
    i += took;
  }
  return terms;
}

function wanted(q: SourceQuery, book: SportBook): Wanted {
  const comps = new Set<string>();
  const addComp = (c: Competition | null) => c?.names.forEach((n) => comps.add(fold(n)));
  // A competition given as the sport or as the competition is matched and ranked as one named in the query: it must
  // match, and a source with it in its id or name, then its operator or host, comes first.
  const given: Term[] = [];
  const termOf = (text: string, names: string[], sport: string | undefined): Term =>
    ({ text, kind: 'competition', sports: sport && book.ids.includes(sport) ? book.family(sport) : null, data: null, names });
  let sport: string | null = null;
  if (q.sport?.trim()) {
    const named = competitionOf(q.sport); // 'formula 1' and 'nba' name a competition as well as a sport: both
    addComp(named);
    sport = book.of(q.sport) ?? (named && book.ids.includes(named.sport) ? named.sport : fold(q.sport).replace(/ /g, '-'));
    if (named) given.push(termOf(fold(q.sport), named.names.map(fold), named.sport));
  }
  const competition: string[] = [];
  if (q.competition?.trim()) {
    const named = competitionOf(q.competition);
    addComp(named);
    competition.push(...new Set([fold(q.competition), ...(named?.names.map(fold) ?? [])].filter(Boolean)));
    competition.forEach((c) => comps.add(c));
    if (competition.length) given.push(termOf(competition[0], competition, named?.sport));
  }
  const terms = [...given, ...(q.query ? termsOf(q.query, book) : [])];
  for (const t of terms) if (t.kind === 'competition') t.names.forEach((n) => comps.add(n));
  // A competition named in the query with no sport anywhere stands for its sport: 'premier league' is soccer's.
  let explicit = sport !== null;
  if (!sport && !terms.some((t) => t.kind === 'sport')) {
    const of = [...new Set(terms.filter((t) => t.kind === 'competition').map((t) => competitionOf(t.text)?.sport))];
    if (of.length === 1 && of[0] && book.ids.includes(of[0])) sport = of[0];
    explicit = false;
  }
  return {
    sport, family: sport ? book.family(sport) : new Set(), explicit, data: q.data?.trim() || null, competition, comps, terms,
    kind: q.data?.trim() || terms.find((t) => t.kind === 'data')?.data || null,
    words: terms.filter((t) => t.kind === 'word').map((t) => t.text),
  };
}

/** What a search asks of a source's endpoints and parameters: the sport, the competitions, the kind of data, the other words. */
export interface SearchWant extends EndpointWant { sport: string | null; comps: string[] }

/** The search as find_sports_sources reads it, for choosing a source's endpoint and filling its parameters. */
export function searchWant(q: Omit<SourceQuery, 'limit'>, book: SportBook = SPORTS): SearchWant {
  const w = wanted({ ...q, limit: 0 }, book);
  return { sport: w.sport, comps: [...w.comps], kind: w.kind, words: w.words };
}

/** A source's competitions hold one, or its names and operator do, as whole words either way. */
function compMatch(h: Hay, c: string): boolean {
  const pad = ` ${c} `;
  return h.comps.some((x) => ` ${x} `.includes(pad) || (x.length > 1 && pad.includes(` ${x} `))) || h.hay.includes(pad);
}

/** How a source meets a search, or null when it does not. */
interface Fit {
  rank: number; // the sport filter: 0 names the sport, 1 a sport above or under it, 2 every sport
  exact: boolean; // lists a competition asked for, by one of its names
  met: number; // kinds of data and other words of the query it has anywhere: names, competitions, data, endpoints
  weight: number; // where it has them: 4 a word in its id or name, 3 operator, host or competitions, 2 an endpoint's name, 1 what an endpoint is about or a kind of data
  b: number; // query terms in its id or name
  c: number; // query terms in its operator, host or competitions
  spec: number; // with exact: 0 lists that competition alone, 1 up to 4, 2 up to 10, 3 more; else 4
  d: number; // query words in its endpoints, kinds of data it has
}

function relate(f: Facts, w: Wanted, book: SportBook): Fit | null {
  const sports = new Set(f.sports.map((s) => book.of(s) ?? s)); // a manifest may use an alias, such as rugby
  let rank = 0;
  if (w.sport) {
    if (sports.has(w.sport)) rank = 0;
    else if ([...sports].some((s) => w.family.has(s))) rank = 1;
    else if (sports.has('all')) rank = 2;
    else return null;
  }
  if (w.data && !f.data.includes(w.data)) return null;
  const h = hay(f);
  if (w.competition.length && !w.competition.some((c) => compMatch(h, c))) return null;
  let b = 0;
  let c = 0;
  let d = 0;
  let needed = 0; // sports and competitions, which must each match
  let loose = 0; // kinds of data and other words
  let met = 0;
  let weight = 0;
  for (const t of w.terms) {
    if (t.kind === 'sport') {
      needed++;
      if (![...sports].some((s) => t.sports!.has(s)) && !h.hay.includes(` ${t.text}`)) return null;
    } else if (t.kind === 'competition') {
      needed++;
      if (!t.names.some((n) => compMatch(h, n))) return null;
      if (t.names.some((n) => h.idName.includes(` ${n} `))) b++;
      else if (t.names.some((n) => h.opHost.includes(` ${n} `))) c++;
    } else {
      loose++;
      const inId = holds(h.idName, t.text);
      const inOp = !inId && (holds(h.opHost, t.text) || holds(h.compText, t.text));
      const inData = t.data !== null && f.data.includes(t.data);
      const epName = h.epNames !== null && holds(h.epNames, t.text);
      const epAbout = !epName && h.endpoints !== null && holds(h.endpoints, t.text);
      if (inId) b++;
      else if (inOp) c++;
      if (inData || epName || epAbout) d++;
      const at = inId ? 4 : inOp ? 3 : epName ? 2 : epAbout || inData ? 1 : 0;
      if (at) {
        met++;
        weight += at;
      }
    }
  }
  if (!needed && loose && !met) return null;
  const exact = f.competitions.some((x) => w.comps.has(fold(x)));
  const n = f.competitions.length;
  return { rank, exact, met, weight, b, c, spec: exact ? (n <= 1 ? 0 : n <= 4 ? 1 : n <= 10 ? 2 : 3) : 4, d };
}

const MATCH = ['sport', 'related', 'every-sport'] as const;
// Unusable sources: the callable registry's first, then the unchecked, then blocked, then dead.
const GROUP: Record<string, number> = { candidate: 2, blocked: 3, dead: 4 };
const tierRank = (t: string) => (TIERS.includes(t) ? TIERS.indexOf(t) : TIERS.length);

/**
 * Every source that matches, ranked by how readable it is, then how relevant, then how good: readable now first;
 * then the sources that list a competition asked for, by any of its names; then readable endpoints that name the
 * requested kind of data; then those that have more of the
 * query's other words and kinds of data anywhere (an endpoint about laps counts for 'lap times'), and have them in a
 * better place (the id or name, then the operator, host or competitions, then an endpoint's name, then what an
 * endpoint is about); then query terms in the id or name, then in the operator, host or competitions; then how
 * closely it names the sport (the sport itself, a sport above or under it, every sport); then those listing fewer
 * competitions; then query words in its endpoints and kinds of data it has; then tier; then lower latency_s; then
 * id. Reads the index of every manifest only when includeUnusable is true.
 */
export async function matchSources(reg: Registry, q: SourceQuery, book: SportBook = SPORTS): Promise<SourceMatches> {
  const w = wanted(q, book);
  const ranked: Array<{ hit: SourceHit; group: number; fit: Fit; kindFit: number; tier: number; lag: number }> = [];
  let hidden = 0;
  const add = (f: Facts, hit: Omit<SourceHit, 'id' | 'name' | 'tier'>, group: number, fit: Fit) => {
    const kindFit = w.kind && hit.source ? Math.max(0, ...hit.source.endpoints.filter(endpointReadable)
      .map((ep) => endpointFit(ep, { kind: w.kind, words: [] }))) : 0;
    ranked.push({ hit: { id: f.id, name: f.name, tier: f.tier, ...hit, ...(w.sport && w.explicit ? { match: MATCH[fit.rank] } : {}) },
      group, fit, kindFit, tier: tierRank(f.tier), lag: f.latency_s ?? Infinity });
  };
  for (const s of reg.sources) {
    const fit = relate(s, w, book);
    if (fit === null) continue;
    const u = usability(s);
    if (!u.usable && !q.includeUnusable) { hidden++; continue; }
    add(s, { status: s.status, usable: u.usable, ...(u.reason ? { reason: u.reason } : {}), source: s }, u.usable ? 0 : 1, fit);
  }
  let indexMissing = false;
  if (q.includeUnusable) {
    try {
      for (const e of await reg.index()) {
        if (reg.byId.has(e.id)) continue;
        const fit = relate(e, w, book);
        if (fit !== null) add(e, { status: e.status, usable: false, reason: indexReason(e), entry: e }, GROUP[e.status] ?? 1, fit);
      }
    } catch {
      indexMissing = true; // the registry's own sources still answer; the caller says the rest could not be read
    }
  }
  ranked.sort((x, y) =>
    x.group - y.group || Number(y.fit.exact) - Number(x.fit.exact) || y.kindFit - x.kindFit || y.fit.met - x.fit.met || y.fit.weight - x.fit.weight || y.fit.b - x.fit.b || y.fit.c - x.fit.c ||
    x.fit.rank - y.fit.rank || x.fit.spec - y.fit.spec || y.fit.d - x.fit.d || x.tier - y.tier || x.lag - y.lag || (x.hit.id < y.hit.id ? -1 : 1));
  return { hits: ranked.map((r) => r.hit), hidden, indexMissing };
}

/** The first `limit` matches, ranked as matchSources ranks them. */
export async function searchSources(reg: Registry, q: SourceQuery, book: SportBook = SPORTS): Promise<SourceHit[]> {
  return (await matchSources(reg, q, book)).hits.slice(0, Math.max(0, q.limit));
}
