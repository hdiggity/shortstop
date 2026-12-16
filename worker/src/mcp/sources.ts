// find_sports_sources: who covers a sport, a competition or a kind of data, from Shortstop's source registry. It
// reads the registry the Worker serves and the bundled sport list, and never a source itself. Every string taken
// from the registry is cleaned before an agent sees it, and no key is ever written in: a needs-key source is listed
// as unusable, and a URL keeps its {NAME} placeholder.

import { annotations, cleanBody, cleanOutside, fail, ok, outputSchema, readArgs, stamp } from './answer.ts';
import type { IndexSource, Registry, RegistryEndpoint, RegistryParam, RegistrySource, SourceCite, Tool, ToolDef, ToolResult } from './types.ts';
import {
  DATA, INDEX_URL, RegistryUnavailable, SPORTS, TIERS, competitionOf, endpointFit, endpointReadable, fold, indexReason, matchSources, nearest,
  searchWant, usability,
} from '../registry.ts';
import type { SearchWant, SourceHit, SportBook } from '../registry.ts';

const TITLE = 'Find sports data sources';
const BUDGET_FULL = 4000; // characters of one source in full (A3)
const BUDGET_LIST = 4500; // characters of a list at the most (A3: 170 a source)
const LINE_MAX = 160; // characters of one source's line in a list
const NAME_MAX = 45; // characters of a source's name in a list line, clipped at a word
const LIST_ENDPOINTS = 8; // endpoints per source in a list's structuredContent
const PARAM_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ENDPOINT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
// A registry URL as it may be printed: https or wss, no space, quote, angle bracket or control character.
const SAFE_URL = /^(?:https|wss):\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:[/?#][A-Za-z0-9\-._~%!$&'()*+,;=:@/?#[\]{}]*)?$/;
// An example value as it may be printed: one short run of visible characters.
const SAFE_VALUE = /^[\p{L}\p{N} .,'&+:_~/-]{1,100}$/u;
// Addresses in registry prose, as text.ts finds them in feed text.
const LINK = /(?<![a-z0-9+.-])[a-z0-9+.-]*:\/\/\S*|\bwww\.\S+/gi;

export const REGISTRY_CITE: SourceCite = { id: 'shortstop-registry', name: 'Shortstop source registry', url: INDEX_URL };

interface FindArgs { sport?: string; data?: string; competition?: string; query?: string; source?: string; include_unusable?: boolean; limit?: number }
interface Call { source: string; endpoint: string; params?: string[] }

const DEF: ToolDef = {
  name: 'find_sports_sources',
  title: TITLE,
  description: "Searches Shortstop's registry of sports data sources (league and federation feeds, stats sites, odds and prediction markets, news) for a sport, competition or kind of data, and says how fresh each source is and which of its endpoints read_sports_source can read, with an example call. Covers sports and data the live game tools do not, such as standings, stats, odds, injuries, news, history and minor leagues. With source it returns one source in full. Only sources readable now are listed unless include_unusable is true; blocked and dead ones then come with the reason. The registry is public at https://shortstop.sh/data/sources.json.",
  inputSchema: {
    type: 'object',
    properties: {
      sport: { type: 'string', maxLength: 40, description: "Sport in plain words or kebab-case, e.g. 'cricket', 'ice-hockey', 'table tennis'." },
      data: { type: 'string', enum: [...DATA], description: 'The kind of data needed.' },
      competition: { type: 'string', maxLength: 60, description: "League or tournament, e.g. 'Big Bash League', 'AHL'." },
      query: { type: 'string', maxLength: 80, description: 'Words matched against source names, operators and competitions.' },
      source: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{1,63}$', description: "A source id from an earlier answer, e.g. 'nhl-api-web': returns that source in full." },
      include_unusable: { type: 'boolean', description: 'Also list blocked, dead, unchecked and key-only sources, with the reason. Default false.' },
      limit: { type: 'integer', minimum: 1, maximum: 25, description: 'Default 10.' },
    },
    additionalProperties: false,
  },
  outputSchema: outputSchema({
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' }, name: { type: 'string' }, tier: { type: 'string' }, status: { type: 'string' },
          usable: { type: 'boolean' }, reason: { type: 'string' },
          sports: { type: 'array', items: { type: 'string' } }, data: { type: 'array', items: { type: 'string' } },
          latency_s: { type: ['number', 'null'] }, endpoints: { type: 'array', items: { type: 'object' } },
          match: { type: 'string', enum: ['sport', 'related', 'every-sport'] },
          call: { type: 'object' }, operator: { type: 'string' }, homepage: { type: ['string', 'null'] },
          docs: { type: ['string', 'null'] }, competitions: { type: 'array', items: { type: 'string' } }, attribution: { type: 'string' },
        },
        required: ['id', 'name', 'status', 'usable'],
      },
    },
    total: { type: 'integer' },
    shown: { type: 'integer' },
  }),
  annotations: annotations(TITLE, false),
};

// ---- Small parts of an answer ----

/**
 * Registry prose (what an endpoint or a parameter is about): one line, nothing hidden, no link, but a dotted field
 * name such as standings[].teamAbbrev.default kept whole, because it is what read_sports_source's pick takes.
 * cleanOutside would print it as 'teamAbbrev. default'. Names, operators and attribution go through cleanOutside.
 */
function prose(text: unknown, max: number): string {
  if (typeof text !== 'string') return '';
  const t = cleanBody(text.slice(0, 2048)).replace(LINK, '(link removed)').replace(/`/g, "'").replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const match = (n: number) => (n === 1 ? 'matches' : 'match');
const safeUrl = (url: unknown): string | null => (typeof url === 'string' && url.length <= 300 && SAFE_URL.test(url) ? url : null);
const callText = (call: Call) => `read_sports_source ${JSON.stringify(call)}`;
const findText = (args: Record<string, unknown>) => `find_sports_sources ${JSON.stringify(args)}`;
const tierOf = (t: string) => (TIERS.includes(t) ? t : cleanOutside(t, 20) || 'unknown');

function lagText(s: number | null): string {
  if (s === null) return 'lag not stated';
  if (s < 90) return `about ${Math.round(s)} s behind`;
  if (s < 5400) return `about ${Math.round(s / 60)} min behind`;
  if (s < 129_600) return `about ${Math.round(s / 3600)} h behind`;
  return `about ${plural(Math.round(s / 86_400), 'day')} behind`;
}

/** Sport ids, the one asked about first, at most `max` named. */
function sportsPart(sports: string[], book: SportBook, first: Set<string>, max = 2): string {
  if (sports.includes('all')) return 'all sports';
  const ids = [...new Set(sports.map((s) => book.of(s) ?? s).filter((s) => SLUG.test(s)))];
  ids.sort((a, b) => Number(first.has(b)) - Number(first.has(a)));
  return ids.length > max ? `${ids.slice(0, max).join(', ')} +${ids.length - max}` : ids.join(', ') || 'sports not stated';
}

/** Kinds of data, the one asked about first, at most `max` named. */
function dataPart(data: string[], first: string | null, max = 4): string {
  const kinds = data.filter((d) => DATA.includes(d));
  kinds.sort((a, b) => Number(b === first) - Number(a === first));
  return kinds.length > max ? `${kinds.slice(0, max).join(', ')} +${kinds.length - max}` : kinds.join(', ');
}

const paramNames = (ep: RegistryEndpoint) => Object.keys(ep.params).filter((n) => PARAM_NAME.test(n));
const required = (ep: RegistryEndpoint) => paramNames(ep).filter((n) => ep.params[n].default === undefined);
/** `scoreboard(date, league?)`: the name and its parameters, a `?` on those with a default. */
const signature = (ep: RegistryEndpoint) => {
  const names = paramNames(ep).map((n) => (ep.params[n].default === undefined ? n : `${n}?`));
  return names.length ? `${ep.name}(${names.join(', ')})` : ep.name;
};

/** A source's readable endpoints, those that best give what is wanted first, else in the registry's order. */
function rankedEndpoints(src: RegistrySource, want: SearchWant): RegistryEndpoint[] {
  return src.endpoints
    .filter(endpointReadable)
    .map((ep, i) => ({ ep, i, fit: endpointFit(ep, want) }))
    .sort((a, b) => b.fit - a.fit || a.i - b.i)
    .map((x) => x.ep);
}

/** Readable endpoints with their parameters, in the order given, as many as fit in `room` characters, then how many more. */
function endpointsLine(eps: RegistryEndpoint[], room: number): string {
  let out = '';
  let n = 0;
  for (const ep of eps) {
    const more = eps.length - n - 1 > 0 ? ` +${eps.length - n - 1} more` : '';
    let s = signature(ep);
    if (n === 0 && s.length + more.length > room) s = paramNames(ep).length ? `${ep.name}(…)` : ep.name; // the first always shows
    const next = out ? `${out}, ${s}` : s;
    if (n > 0 && next.length + more.length > room) break;
    out = next;
    n++;
  }
  return n < eps.length ? `${out} +${eps.length - n} more` : out;
}

const shown = (v: unknown) => (typeof v === 'string' || typeof v === 'number') && SAFE_VALUE.test(String(v)) ? String(v) : null;
const SEASON = /^\d{4}(?:[-_/]\d{2,4})?$/; // a season written as a slug: 2026, 2026-27

/** Whether a value names the sport asked about: its id or name first (exact), else one of its aliases. */
function namesSport(v: string, want: SearchWant, book: SportBook, alias: boolean): boolean {
  if (!want.sport) return false;
  const f = fold(v);
  return alias ? book.of(v) === want.sport : f === fold(want.sport) || f === fold(book.name(want.sport));
}

/**
 * A league written as the source writes it ('nba', 'premier-league'), filled with the competition asked about, in
 * the example's spelling: the source's own name for it when it lists it, else the competition's one-word name
 * ('nhl', 'epl') when the source covers its sport. Null when the example is not a league, no competition was asked
 * about, the source does not cover it, or its name cannot be spelt the example's way.
 */
function leagueValue(src: RegistrySource, example: string, want: SearchWant, book: SportBook): string | null {
  const ex = fold(example);
  if (want.comps.includes(ex) || namesSport(example, want, book, false)) return example; // it names what was asked already
  const comps = src.competitions.map(fold);
  if (!comps.includes(ex) && !competitionOf(example)) return null; // not a league: an id, a name, a path
  // A name in the example's spelling: its separator, and capitals when the example is in capitals.
  const spell = (name: string): string | null => {
    const sep = example.includes('-') ? '-' : example.includes('_') ? '_' : name.includes(' ') ? null : '';
    if (sep === null) return null;
    const value = name.replace(/ /g, sep);
    return shown(/[A-Z]/.test(example) && example === example.toUpperCase() ? value.toUpperCase() : value);
  };
  const own = comps.find((c) => want.comps.includes(c)); // the source's own name for the competition asked about
  const value = own ? spell(own) : null;
  if (value !== null) return value;
  const comp = want.comps.map((c) => competitionOf(c)).find((c) => c !== null);
  const sports = new Set(src.sports.map((s) => book.of(s) ?? s));
  if (!comp || (!own && !sports.has(comp.sport))) return null;
  const word = comp.names.map(fold).filter((n) => !n.includes(' ')).sort((a, b) => a.length - b.length)[0];
  return word ? spell(word) : null;
}

/**
 * The value a required parameter can take without asking the question again: a day or a season (the manifest's
 * example; ask_sports sets the day asked about), an enum value or a league that names the sport or competition
 * asked about, or a value the query itself names. Null when it depends on the question: an id, a name, words, or
 * another competition's value.
 */
function valueFor(src: RegistrySource, p: RegistryParam, want: SearchWant, book: SportBook): string | null {
  const example = shown(p.example);
  if (p.type === 'date' || p.type === 'year') return example;
  if (p.type === 'slug' && example && SEASON.test(example)) return example;
  if (p.type === 'enum') {
    const values = (p.values ?? []).filter((v): v is string => typeof v === 'string');
    const comp = values.find((v) => want.comps.includes(fold(v)));
    const pick = comp ?? values.find((v) => namesSport(v, want, book, false)) ?? values.find((v) => namesSport(v, want, book, true)) ?? values.find((v) => want.words.includes(fold(v)));
    return pick === undefined ? null : shown(pick);
  }
  if (p.type === 'slug' && example) return leagueValue(src, example, want, book);
  return null;
}

/** Where a parameter's value comes from, when what it is about names another endpoint of the source: 'gameId from scoreboard'. */
function placeholder(src: RegistrySource, name: string, p: RegistryParam): string {
  const about = typeof p.about === 'string' ? p.about.slice(0, 300) : '';
  const names = new Set(src.endpoints.map((ep) => ep.name).filter((n) => ENDPOINT_NAME.test(n)));
  const from = [...about.matchAll(/\b(?:[Ff]rom|[Ii]n) (?:the |an? )?([a-z0-9][a-z0-9_-]{0,63})/g)].map((m) => m[1]).find((n) => names.has(n));
  return `<${name}${from ? ` from ${from}` : ''}>`;
}

/** A read of one endpoint: ready when every required parameter can be filled, else a template with a <placeholder> for each that cannot. */
function readOf(src: RegistrySource, ep: RegistryEndpoint, want: SearchWant, book: SportBook): { call: Call | null; template: Call } {
  const params: string[] = [];
  let ready = true;
  for (const n of required(ep)) {
    const v = valueFor(src, ep.params[n], want, book);
    if (v === null) ready = false;
    params.push(`${n}=${v ?? placeholder(src, n, ep.params[n])}`);
  }
  const call: Call = { source: src.id, endpoint: ep.name, ...(params.length ? { params } : {}) };
  return { call: ready ? call : null, template: call };
}

/** A source's readable endpoints in the order to list them, and the read to offer. */
interface Plan { eps: RegistryEndpoint[]; call: Call | null; template: Call | null }

/**
 * The read to offer for a source, and its endpoints in the order to list them. The endpoints that best give the
 * kind of data and the words asked for come first, and the read is one of those only: a source never offers a read
 * of another kind of data than the one asked for. Among them, one that needs nothing, else the first whose
 * parameters can all be filled. With nothing asked, or nothing that fits, any readable endpoint that needs nothing,
 * else the first that can be filled. `call` is null when no read can be offered whole; `template` then holds the
 * best one with a <placeholder> for each value to find. The endpoint read is listed first.
 */
function planOf(src: RegistrySource, want: SearchWant, book: SportBook): Plan {
  const ranked = rankedEndpoints(src, want);
  if (!ranked.length) return { eps: ranked, call: null, template: null };
  const best = endpointFit(ranked[0], want);
  const pool = best > 0 ? ranked.filter((ep) => endpointFit(ep, want) === best) : ranked;
  const reads = pool.map((ep) => readOf(src, ep, want, book));
  const plain = pool.findIndex((ep) => required(ep).length === 0);
  const call = plain >= 0 ? reads[plain].call : (reads.find((r) => r.call)?.call ?? null);
  const template = call ? null : reads[0].template;
  const lead = (call ?? template)!.endpoint;
  return { eps: [...ranked.filter((ep) => ep.name === lead), ...ranked.filter((ep) => ep.name !== lead)], call, template };
}

/** A name for a list line: up to its first ' (', then clipped at a word near `max` characters, never inside one. */
function shortName(text: string, max: number): string {
  let t = cleanOutside(text, 120);
  const paren = t.indexOf(' (');
  if (paren > 0) t = t.slice(0, paren);
  if (t.length <= max) return t;
  const cut = t.lastIndexOf(' ', max - 1);
  const end = t.indexOf(' ', max);
  // The whole first word when it alone runs past `max`, unless it is past all reason.
  const kept = cut >= max / 3 ? t.slice(0, cut) : end > 0 && end <= max + 15 ? t.slice(0, end) : t.slice(0, max - 1);
  return `${kept.replace(/[\s,;:·&/–—-]+$/, '')}…`;
}

function typeWords(p: RegistryParam): string {
  if (p.type === 'int') return 'whole number';
  if (p.type === 'year') return 'four-digit year';
  if (p.type === 'date') return 'date as YYYY-MM-DD';
  if (p.type === 'slug') return 'slug (letters, digits, . _ ~ -)';
  if (p.type === 'text') return 'words';
  if (p.type === 'enum') {
    const values = (p.values ?? []).map((v) => cleanOutside(v, 40)).filter(Boolean);
    return `one of ${values.slice(0, 8).join(', ')}${values.length > 8 ? ` (+${values.length - 8} more)` : ''}`;
  }
  return 'value';
}

function paramLine(name: string, p: RegistryParam): string {
  const dflt = shown(p.default);
  const example = shown(p.example);
  const about = prose(p.about, 100);
  return `  ${name}: ${typeWords(p)}${p.default !== undefined ? (dflt ? `, default ${dflt}` : ', has a default') : ', required'}${example ? `, e.g. ${example}` : ''}${about ? `. ${about}` : ''}`;
}

function endpointBlock(ep: RegistryEndpoint): string {
  const readable = endpointReadable(ep);
  const about = prose(ep.about, 160);
  const how = [ep.format === 'geojson' ? 'geojson, read as json' : cleanOutside(ep.format, 12), ep.cadence_s ? `changes about every ${ep.cadence_s} s` : '', readable ? '' : 'not read here'].filter(Boolean).join(', ');
  return [`- ${readable ? signature(ep) : cleanOutside(ep.name, 64)} (${how})${about ? `: ${about}` : ''}`, ...(readable ? paramNames(ep).map((n) => paramLine(n, ep.params[n])) : [])].join('\n');
}

function footer(built: string): string {
  return `Source: ${REGISTRY_CITE.name}, ${INDEX_URL}, built ${built.slice(0, 10)} ${stamp(built)}.`;
}

// ---- What structuredContent carries ----

function listEndpoint(ep: RegistryEndpoint) {
  return { name: ep.name, format: ep.format, params: Object.fromEntries(paramNames(ep).map((n) => [n, ep.params[n].type])) };
}

function fullEndpoint(src: RegistrySource, ep: RegistryEndpoint, want: SearchWant, book: SportBook) {
  const readable = endpointReadable(ep);
  const call = readable ? readOf(src, ep, want, book).call : null;
  return {
    name: cleanOutside(ep.name, 64), format: cleanOutside(ep.format, 12), readable, about: prose(ep.about, 300),
    cadence_s: ep.cadence_s, url: safeUrl(ep.url),
    params: Object.fromEntries(paramNames(ep).map((n) => {
      const p = ep.params[n];
      return [n, {
        type: p.type, required: p.default === undefined,
        ...(shown(p.default) !== null ? { default: shown(p.default) } : {}),
        ...(shown(p.example) !== null ? { example: shown(p.example) } : {}),
        ...(Array.isArray(p.values) ? { values: p.values.slice(0, 30).map((v) => cleanOutside(v, 40)), ...(p.values.length > 30 ? { more_values: p.values.length - 30 } : {}) } : {}),
        ...(typeof p.about === 'string' && p.about ? { about: prose(p.about, 200) } : {}),
      }];
    })),
    ...(call ? { call } : {}),
  };
}

function item(hit: SourceHit, book: SportBook, full: boolean, want: SearchWant) {
  const f = (hit.source ?? hit.entry) as RegistrySource | IndexSource;
  const base = {
    id: hit.id, name: cleanOutside(f.name, 120), tier: tierOf(f.tier), status: hit.status, usable: hit.usable,
    ...(hit.reason ? { reason: hit.reason } : {}),
    sports: [...new Set(f.sports.map((s) => book.of(s) ?? s).filter((s) => SLUG.test(s)))],
    data: f.data.filter((d) => DATA.includes(d)), latency_s: f.latency_s,
    ...(hit.match ? { match: hit.match } : {}),
  };
  const src = hit.source;
  if (!full) {
    if (!src) return base;
    // The endpoints that best give what was asked first, so the read offered is always among those listed.
    const { eps, call: ready } = planOf(src, want, book);
    const call = hit.usable ? ready : null;
    return { ...base, endpoints: eps.slice(0, LIST_ENDPOINTS).map(listEndpoint), ...(eps.length > LIST_ENDPOINTS ? { more_endpoints: eps.length - LIST_ENDPOINTS } : {}), ...(call ? { call } : {}) };
  }
  const extra = {
    operator: cleanOutside(f.operator, 120), homepage: safeUrl(f.homepage),
    competitions: f.competitions.map((c) => cleanOutside(c, 60)).filter(Boolean).slice(0, 40),
  };
  if (!src) {
    const e = hit.entry!;
    return { ...base, ...extra, robots: cleanOutside(e.robots, 20), checked: typeof e.checked === 'string' ? cleanOutside(e.checked, 10) : null };
  }
  const call = hit.usable ? planOf(src, want, book).call : null;
  return {
    ...base, ...extra, docs: safeUrl(src.docs), attribution: typeof src.attribution === 'string' ? cleanOutside(src.attribution, 300) : '',
    basis: src.basis, endpoints: src.endpoints.map((ep) => fullEndpoint(src, ep, want, book)), ...(call ? { call } : {}),
  };
}

// ---- The tool ----

/** The tool over a sport vocabulary: the bundled sources/sports.json in the Worker, a fixture in tests. */
export function makeFindSportsSources(book: SportBook = SPORTS): Tool {
  return {
    def: DEF,
    async run(args, ctx): Promise<ToolResult> {
      const now = ctx.now();
      const read = readArgs<FindArgs>(args, DEF, now);
      if (!read.ok) return read.result;
      const a = read.value;
      const given = (v: unknown) => typeof v === 'string' && v.trim() !== '';
      if (![a.sport, a.data, a.competition, a.query, a.source].some(given)) {
        return fail('bad-argument', 'No filter was given.', 'Give sport, data, competition, query or source.', findText({ sport: 'cricket', data: 'live' }), now);
      }
      let reg: Registry;
      try {
        reg = await ctx.registry();
      } catch (err) {
        const why = err instanceof RegistryUnavailable ? err.message : 'the registry could not be read';
        return fail('source-down', `${why[0].toUpperCase()}${why.slice(1)}.`, 'The registry is built before every deploy.', findText(args), now);
      }
      const want = searchWant({ sport: a.sport, data: a.data, competition: a.competition, query: a.query }, book);
      if (given(a.source)) return one(reg, book, a.source!.trim(), a.include_unusable === true, now, want);
      return many(reg, book, a, now, want);
    },
  };
}

export const findSportsSources: Tool = makeFindSportsSources();

/** How a read that cannot be offered whole is shown: the call with a <placeholder> for each value to find. */
const templateText = (t: Call) => `Example, each <…> filled in first: ${callText(t)}`;

async function one(reg: Registry, book: SportBook, id: string, unusable: boolean, now: number, want: SearchWant): Promise<ToolResult> {
  const src = reg.byId.get(id);
  let entry: IndexSource | undefined;
  let indexMissing = false;
  if (!src && unusable) {
    try {
      entry = (await reg.index()).find((e) => e.id === id);
    } catch {
      indexMissing = true; // answered from the registry alone, and the answer says so
    }
  }
  if (!src && !entry) {
    const near = nearest(id, reg.byId.keys(), 3);
    return fail('no-match', `No source "${id}" in the callable registry.`,
      `Nearest ids: ${near.join(', ') || 'none'}.${unusable ? '' : ' A blocked, dead or unchecked source is found only with include_unusable true.'}${indexMissing ? ' The index of blocked, dead and unchecked sources could not be read this time.' : ''}`,
      near[0] ? findText({ source: near[0] }) : findText({ query: id }), now);
  }
  const u = src ? usability(src) : { usable: false, reason: undefined };
  const hit: SourceHit = src
    ? { id, name: src.name, tier: src.tier, status: src.status, usable: u.usable, ...(u.reason ? { reason: u.reason } : {}), source: src }
    : { id, name: entry!.name, tier: entry!.tier, status: entry!.status, usable: false, reason: indexReason(entry!), entry };
  const f = (src ?? entry)!;
  const all = new Set<string>();
  const lines = [
    `${id} · ${cleanOutside(f.name, 80)} (${tierOf(f.tier)}) · ${hit.status}, ${hit.usable ? 'readable now' : hit.reason}`,
    [`Operator: ${cleanOutside(f.operator, 80) || 'not stated'}`, safeUrl(f.homepage) && `Home: ${f.homepage}`, src && `Docs: ${safeUrl(src.docs) ?? 'none listed'}`].filter(Boolean).join(' · '),
    `Covers: ${sportsPart(f.sports, book, all, 6)}${f.competitions.length ? ` · ${f.competitions.slice(0, 6).map((c) => cleanOutside(c, 40)).join(', ')}${f.competitions.length > 6 ? ` +${f.competitions.length - 6}` : ''}` : ''} · ${dataPart(f.data, null, 20)}`,
  ];
  let call: Call | null = null;
  let template: Call | null = null;
  if (src) {
    const access = src.auth === 'none' && src.env.length === 0 ? 'no key' : 'a key';
    const limits = typeof src.limits === 'string' ? cleanOutside(src.limits, 100) : '';
    lines.push(`Freshness: ${lagText(src.latency_s)} · Access: ${access}${src.basis ? ` (${src.basis})` : ''}${limits ? ` · Limits: ${limits}` : ''}`);
    const attribution = typeof src.attribution === 'string' ? cleanOutside(src.attribution, 200) : '';
    lines.push(`Attribution: ${attribution || 'none asked'}`);
    if (hit.usable) ({ call, template } = planOf(src, want, book));
  } else {
    lines.push(`Freshness: ${lagText(entry!.latency_s)} · robots.txt: ${cleanOutside(entry!.robots, 20) || 'not recorded'}${entry!.checked ? ` · checked ${cleanOutside(entry!.checked, 10)}` : ''}`);
  }
  const tail = [...(call ? [`Example: ${callText(call)}`] : template ? [templateText(template)] : []), footer(reg.built)];
  if (src && src.endpoints.length) {
    // Endpoints in full while they fit the budget, then the rest by name.
    const room = BUDGET_FULL - [...lines, ...tail].join('\n').length - 120;
    const blocks: string[] = [];
    let used = 0;
    for (const ep of src.endpoints) {
      const block = endpointBlock(ep);
      if (used + block.length + 1 > room) break;
      blocks.push(block);
      used += block.length + 1;
    }
    const rest = src.endpoints.slice(blocks.length).map((ep) => ep.name).filter((n) => ENDPOINT_NAME.test(n));
    lines.push(`Endpoints (${src.endpoints.length}; read_sports_source reads ${src.endpoints.filter(endpointReadable).length}):`, ...blocks);
    if (rest.length) lines.push(`More endpoints: ${rest.join(', ')}. Each is listed at ${INDEX_URL.replace('sources.json', 'registry.json')}.`);
  } else if (src) {
    lines.push('Endpoints: none that read_sports_source can read yet.');
  } else {
    lines.push(`Not readable through Shortstop: ${hit.reason}.`);
  }
  const text = [...lines, ...tail].join('\n');
  return ok({
    type: 'sources', as_of: reg.built, stale: false, sources: [REGISTRY_CITE],
    ...(call ? { next: { tool: 'read_sports_source', arguments: { ...call }, why: `An example read of ${id}.` } } : {}),
    results: [item(hit, book, true, want)], total: 1, shown: 1,
  }, text);
}

async function many(reg: Registry, book: SportBook, a: FindArgs, now: number, want: SearchWant): Promise<ToolResult> {
  const limit = a.limit ?? 10;
  const unusable = a.include_unusable === true;
  let sport: string | null = null;
  if (a.sport?.trim()) {
    // A competition people name as a sport ('nba', 'formula 1') stands for its sport, and ranks its own sources first.
    const comp = competitionOf(a.sport);
    sport = book.of(a.sport) ?? (comp && book.ids.includes(comp.sport) ? comp.sport : null);
    if (!sport) {
      const near = book.nearest(a.sport, 3);
      return fail('bad-argument', `sport "${cleanOutside(a.sport, 40)}" is not in Shortstop's list of sports.`,
        `A sport's name, alias or id, such as ${near.map((id) => `'${book.name(id)}' (${id})`).join(', ') || "'cricket'"}.`,
        findText({ ...strip(a), sport: near[0] ?? 'cricket' }), now);
    }
  }
  const m = await matchSources(reg, { sport: a.sport, data: a.data, competition: a.competition, query: a.query, includeUnusable: unusable, limit }, book);
  const what = describe(a, sport, book);
  if (!m.hits.length) {
    const retry = m.hidden ? { ...strip(a), include_unusable: true } : sport && (a.data || a.competition || a.query) ? { sport } : { ...strip(a), include_unusable: true };
    return fail('no-match', `No source ${unusable ? '' : 'readable now '}matches ${what}.`,
      m.hidden ? `${plural(m.hidden, 'source')} ${match(m.hidden)} but cannot be read now; include_unusable true lists them with the reason.` : 'A broader filter: the sport alone, or another kind of data.',
      findText(retry), now);
  }
  const hits = m.hits.slice(0, limit);
  const usableCount = m.hits.filter((h) => h.usable).length;
  const first = sport ? book.family(sport) : new Set<string>();
  const everySport = sport ? m.hits.filter((h) => h.match === 'every-sport').length : 0;
  const lines = hits.map((h) => listLine(h, book, first, a.data ?? want.kind, want));
  // The example is the first readable source's: a whole read when nothing in it depends on the question, else the
  // read with a <placeholder> for each value to find, and that source in full as the next step.
  const top = hits.find((h) => h.usable && h.source);
  const { call, template } = top?.source ? planOf(top.source, want, book) : { call: null, template: null };
  const compose = (n: number) => {
    const header = `Sources for ${what}: ${m.hits.length} ${match(m.hits.length)}${unusable ? `, ${usableCount} readable now` : ''}${everySport ? ` (${m.hits.length - everySport} name ${book.name(sport!).toLowerCase()}, ${everySport} cover every sport)` : ''}${n < m.hits.length ? `; the first ${n} shown` : ''}.`;
    const notes = [
      ...(n < m.hits.length ? [`${m.hits.length - n} more: narrow with sport, data, competition or query${limit < 25 ? ', or raise limit (most 25)' : ''}.`] : []),
      ...(call ? [`Example: ${callText(call)}`] : template ? [templateText(template)] : []),
      ...(m.hidden ? [`${plural(m.hidden, 'more source')} ${match(m.hidden)} but cannot be read now: include_unusable true lists them.`] : []),
      ...(m.indexMissing ? ['The index of blocked, dead and unchecked sources could not be read this time; only the callable registry was searched.'] : []),
    ];
    return [header, ...lines.slice(0, n), ...notes, footer(reg.built)].join('\n');
  };
  // The whole list stays inside its budget: drop sources from the end, never cut one in half.
  let n = lines.length;
  let text = compose(n);
  while (text.length > BUDGET_LIST && n > 1) text = compose(--n);
  const next = call
    ? { tool: 'read_sports_source', arguments: { ...call }, why: `An example read of ${call.source}, the first source listed that can be read now.` }
    : template
      ? { tool: 'find_sports_sources', arguments: { source: template.source }, why: `${template.source} in full: what each parameter of its read takes.` }
      : null;
  return ok({
    type: 'sources', as_of: reg.built, stale: false, sources: [REGISTRY_CITE],
    ...(next ? { next } : {}),
    results: hits.slice(0, n).map((h) => item(h, book, false, want)), total: m.hits.length, shown: n,
  }, text);
}

/** One source on one line of at most LINE_MAX characters: the name, sports and kinds of data give way first. */
function listLine(h: SourceHit, book: SportBook, first: Set<string>, data: string | null, want: SearchWant): string {
  const f = (h.source ?? h.entry) as RegistrySource | IndexSource;
  const eps = h.usable && h.source ? planOf(h.source, want, book).eps : [];
  const make = (name: number, sports: number, kinds: number) => {
    const head = `${h.id} · ${shortName(f.name, name)} (${tierOf(f.tier)}) · ${sportsPart(f.sports, book, first, sports)}: ${dataPart(f.data, data, kinds)}`;
    if (!h.usable || !h.source) return `${head} · ${h.reason}`;
    const pre = `${head} · ${lagText(f.latency_s)} · endpoints: `;
    return pre + endpointsLine(eps, LINE_MAX - pre.length);
  };
  let line = make(NAME_MAX, 2, 3);
  if (line.length > LINE_MAX) line = make(36, 1, 2);
  if (line.length > LINE_MAX) line = make(28, 1, 1);
  return line;
}

/** The arguments as a caller gave them, for a corrected call. */
function strip(a: FindArgs): Record<string, unknown> {
  return Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined && v !== ''));
}

function describe(a: FindArgs, sport: string | null, book: SportBook): string {
  const comp = a.sport ? competitionOf(a.sport) : null; // 'nba' or 'formula 1' given as the sport names a competition
  const parts = [
    comp ? comp.names[0] : sport ? book.name(sport).toLowerCase() : '',
    a.data ?? '',
    a.competition?.trim() ? `competition "${cleanOutside(a.competition, 60)}"` : '',
    a.query?.trim() ? `"${cleanOutside(a.query, 80)}"` : '',
  ].filter(Boolean);
  return parts.join(' · ');
}
