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
interface Word { text: string; sports: Set<string> | null; data: string | null }
interface Wanted { sport: string | null; family: Set<string>; data: string | null; competition: string; words: Word[] }

const STOP = new Set(['a', 'an', 'the', 'of', 'and', 'or', 'in', 'on', 'for', 'to', 'with', 'by', 'at', 'from', 'about', 'data', 'source', 'sources', 'feed', 'feeds']);
const HAYS = new WeakMap<object, { hay: string; comps: string[] }>();

function host(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function hay(f: Facts): { hay: string; comps: string[] } {
  let h = HAYS.get(f);
  if (!h) {
    h = { hay: ` ${fold([f.id, f.name, f.operator, host(f.homepage), ...f.competitions].join(' '))} `, comps: f.competitions.map(fold).filter(Boolean) };
    HAYS.set(f, h);
  }
  return h;
}

function wanted(q: SourceQuery, book: SportBook): Wanted {
  const sport = q.sport?.trim() ? (book.of(q.sport) ?? fold(q.sport).replace(/ /g, '-')) : null;
  const words: Word[] = [];
  const query = q.query ? fold(q.query) : '';
  const phrase = query ? book.of(query) : null;
  if (phrase) words.push({ text: query, sports: book.family(phrase), data: null });
  else {
    const t = query.split(' ').filter((w) => w && !STOP.has(w));
    for (let i = 0; i < t.length; i++) {
      const pair = i + 1 < t.length ? book.of(`${t[i]} ${t[i + 1]}`) : null;
      const text = pair ? `${t[i]} ${t[++i]}` : t[i];
      const id = pair ?? book.of(text);
      words.push({ text, sports: id ? book.family(id) : null, data: dataOf(text) });
    }
  }
  return { sport, family: sport ? book.family(sport) : new Set(), data: q.data?.trim() || null, competition: q.competition ? fold(q.competition) : '', words };
}

/** null when the source does not match; else how closely it meets the sport filter (0 names it, 1 related, 2 every sport). */
function relate(f: Facts, w: Wanted, book: SportBook): number | null {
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
  if (w.competition) {
    const c = ` ${w.competition} `;
    if (!h.comps.some((x) => ` ${x} `.includes(c) || (x.length > 1 && c.includes(` ${x} `))) && !h.hay.includes(c)) return null;
  }
  for (const word of w.words) {
    if (h.hay.includes(` ${word.text}`)) continue;
    if (word.data && f.data.includes(word.data)) continue;
    if (word.sports && [...sports].some((s) => word.sports!.has(s))) continue;
    return null;
  }
  return rank;
}

const MATCH = ['sport', 'related', 'every-sport'] as const;
// Unusable sources: the callable registry's first, then the unchecked, then blocked, then dead.
const GROUP: Record<string, number> = { candidate: 2, blocked: 3, dead: 4 };
const tierRank = (t: string) => (TIERS.includes(t) ? TIERS.indexOf(t) : TIERS.length);

/**
 * Every source that matches, ranked: readable now first; then how closely it names the sport (the sport itself,
 * a sport above or under it, every sport); then tier; then lower latency_s; then id. Reads the index of every
 * manifest only when includeUnusable is true.
 */
export async function matchSources(reg: Registry, q: SourceQuery, book: SportBook = SPORTS): Promise<SourceMatches> {
  const w = wanted(q, book);
  const ranked: Array<{ hit: SourceHit; group: number; rank: number; tier: number; lag: number }> = [];
  let hidden = 0;
  const add = (f: Facts, hit: Omit<SourceHit, 'id' | 'name' | 'tier'>, group: number, rank: number) =>
    ranked.push({ hit: { id: f.id, name: f.name, tier: f.tier, ...hit, ...(w.sport ? { match: MATCH[rank] } : {}) }, group, rank, tier: tierRank(f.tier), lag: f.latency_s ?? Infinity });
  for (const s of reg.sources) {
    const rank = relate(s, w, book);
    if (rank === null) continue;
    const u = usability(s);
    if (!u.usable && !q.includeUnusable) { hidden++; continue; }
    add(s, { status: s.status, usable: u.usable, ...(u.reason ? { reason: u.reason } : {}), source: s }, u.usable ? 0 : 1, rank);
  }
  let indexMissing = false;
  if (q.includeUnusable) {
    try {
      for (const e of await reg.index()) {
        if (reg.byId.has(e.id)) continue;
        const rank = relate(e, w, book);
        if (rank !== null) add(e, { status: e.status, usable: false, reason: indexReason(e), entry: e }, GROUP[e.status] ?? 1, rank);
      }
    } catch {
      indexMissing = true; // the registry's own sources still answer; the caller says the rest could not be read
    }
  }
  ranked.sort((a, b) => a.group - b.group || a.rank - b.rank || a.tier - b.tier || a.lag - b.lag || (a.hit.id < b.hit.id ? -1 : 1));
  return { hits: ranked.map((r) => r.hit), hidden, indexMissing };
}

/** The first `limit` matches, ranked as matchSources ranks them. */
export async function searchSources(reg: Registry, q: SourceQuery, book: SportBook = SPORTS): Promise<SourceHit[]> {
  return (await matchSources(reg, q, book)).hits.slice(0, Math.max(0, q.limit));
}
