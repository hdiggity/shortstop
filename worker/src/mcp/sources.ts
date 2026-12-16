// find_sports_sources: who covers a sport, a competition or a kind of data, from Shortstop's source registry. It
// reads the registry the Worker serves and the bundled sport list, and never a source itself. Every string taken
// from the registry is cleaned before an agent sees it, and no key is ever written in: a needs-key source is listed
// as unusable, and a URL keeps its {NAME} placeholder.

import { annotations, cleanBody, cleanOutside, fail, ok, outputSchema, readArgs, stamp } from './answer.ts';
import type { IndexSource, Registry, RegistryEndpoint, RegistryParam, RegistrySource, SourceCite, Tool, ToolDef, ToolResult } from './types.ts';
import { DATA, INDEX_URL, RegistryUnavailable, SPORTS, TIERS, endpointReadable, indexReason, matchSources, nearest, usability } from '../registry.ts';
import type { SourceHit, SportBook } from '../registry.ts';

const TITLE = 'Find sports data sources';
const BUDGET_FULL = 4000; // characters of one source in full (A3)
const BUDGET_LIST = 4500; // characters of a list at the most (A3: 170 a source)
const LINE_MAX = 160; // characters of one source's line in a list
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

/** Readable endpoints with their parameters, as many as fit in `room` characters, then how many more. */
function endpointsLine(src: RegistrySource, room: number): string {
  const eps = src.endpoints.filter(endpointReadable);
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

/** A read of one endpoint, every required parameter set to the manifest's example; null when one has none. */
function callFor(src: RegistrySource, ep: RegistryEndpoint): Call | null {
  if (!endpointReadable(ep)) return null;
  const params: string[] = [];
  for (const n of required(ep)) {
    const v = shown(ep.params[n].example);
    if (v === null) return null;
    params.push(`${n}=${v}`);
  }
  return { source: src.id, endpoint: ep.name, ...(params.length ? { params } : {}) };
}

/** The example read for a source: its first readable endpoint that needs nothing, else the first that can be filled. */
function exampleCall(src: RegistrySource): Call | null {
  const eps = src.endpoints.filter(endpointReadable);
  const plain = eps.find((ep) => required(ep).length === 0);
  if (plain) return callFor(src, plain);
  for (const ep of eps) {
    const call = callFor(src, ep);
    if (call) return call;
  }
  return null;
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

function fullEndpoint(src: RegistrySource, ep: RegistryEndpoint) {
  const readable = endpointReadable(ep);
  const call = readable ? callFor(src, ep) : null;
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

function item(hit: SourceHit, book: SportBook, full: boolean) {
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
    const eps = src.endpoints.filter(endpointReadable);
    const call = hit.usable ? exampleCall(src) : null;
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
  const call = hit.usable ? exampleCall(src) : null;
  return {
    ...base, ...extra, docs: safeUrl(src.docs), attribution: typeof src.attribution === 'string' ? cleanOutside(src.attribution, 300) : '',
    basis: src.basis, endpoints: src.endpoints.map((ep) => fullEndpoint(src, ep)), ...(call ? { call } : {}),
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
      if (given(a.source)) return one(reg, book, a.source!.trim(), a.include_unusable === true, now);
      return many(reg, book, a, now);
    },
  };
}

export const findSportsSources: Tool = makeFindSportsSources();

async function one(reg: Registry, book: SportBook, id: string, unusable: boolean, now: number): Promise<ToolResult> {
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
  if (src) {
    const access = src.auth === 'none' && src.env.length === 0 ? 'no key' : 'a key';
    const limits = typeof src.limits === 'string' ? cleanOutside(src.limits, 100) : '';
    lines.push(`Freshness: ${lagText(src.latency_s)} · Access: ${access}${src.basis ? ` (${src.basis})` : ''}${limits ? ` · Limits: ${limits}` : ''}`);
    const attribution = typeof src.attribution === 'string' ? cleanOutside(src.attribution, 200) : '';
    lines.push(`Attribution: ${attribution || 'none asked'}`);
    call = hit.usable ? exampleCall(src) : null;
  } else {
    lines.push(`Freshness: ${lagText(entry!.latency_s)} · robots.txt: ${cleanOutside(entry!.robots, 20) || 'not recorded'}${entry!.checked ? ` · checked ${cleanOutside(entry!.checked, 10)}` : ''}`);
  }
  const tail = [...(call ? [`Example: ${callText(call)}`] : []), footer(reg.built)];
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
    results: [item(hit, book, true)], total: 1, shown: 1,
  }, text);
}

async function many(reg: Registry, book: SportBook, a: FindArgs, now: number): Promise<ToolResult> {
  const limit = a.limit ?? 10;
  const unusable = a.include_unusable === true;
  let sport: string | null = null;
  if (a.sport?.trim()) {
    sport = book.of(a.sport);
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
  const lines = hits.map((h) => listLine(h, book, first, a.data ?? null));
  const top = hits.find((h) => h.usable && h.source);
  const call = top?.source ? exampleCall(top.source) : null;
  const compose = (n: number) => {
    const header = `Sources for ${what}: ${m.hits.length} ${match(m.hits.length)}${unusable ? `, ${usableCount} readable now` : ''}${everySport ? ` (${m.hits.length - everySport} name ${book.name(sport!).toLowerCase()}, ${everySport} cover every sport)` : ''}${n < m.hits.length ? `; the first ${n} shown` : ''}.`;
    const notes = [
      ...(n < m.hits.length ? [`${m.hits.length - n} more: narrow with sport, data, competition or query${limit < 25 ? ', or raise limit (most 25)' : ''}.`] : []),
      ...(call ? [`Example: ${callText(call)}`] : []),
      ...(m.hidden ? [`${plural(m.hidden, 'more source')} ${match(m.hidden)} but cannot be read now: include_unusable true lists them.`] : []),
      ...(m.indexMissing ? ['The index of blocked, dead and unchecked sources could not be read this time; only the callable registry was searched.'] : []),
    ];
    return [header, ...lines.slice(0, n), ...notes, footer(reg.built)].join('\n');
  };
  // The whole list stays inside its budget: drop sources from the end, never cut one in half.
  let n = lines.length;
  let text = compose(n);
  while (text.length > BUDGET_LIST && n > 1) text = compose(--n);
  return ok({
    type: 'sources', as_of: reg.built, stale: false, sources: [REGISTRY_CITE],
    ...(call ? { next: { tool: 'read_sports_source', arguments: { ...call }, why: `An example read of ${call.source}, the first source listed that can be read now.` } } : {}),
    results: hits.slice(0, n).map((h) => item(h, book, false)), total: m.hits.length, shown: n,
  }, text);
}

/** One source on one line of at most LINE_MAX characters: the name, sports and kinds of data give way first. */
function listLine(h: SourceHit, book: SportBook, first: Set<string>, data: string | null): string {
  const f = (h.source ?? h.entry) as RegistrySource | IndexSource;
  const make = (name: number, sports: number, kinds: number) => {
    const head = `${h.id} · ${cleanOutside(f.name, name)} (${tierOf(f.tier)}) · ${sportsPart(f.sports, book, first, sports)}: ${dataPart(f.data, data, kinds)}`;
    if (!h.usable || !h.source) return `${head} · ${h.reason}`;
    const pre = `${head} · ${lagText(f.latency_s)} · endpoints: `;
    return pre + endpointsLine(h.source, LINE_MAX - pre.length);
  };
  let line = make(36, 2, 3);
  if (line.length > LINE_MAX) line = make(28, 1, 2);
  if (line.length > LINE_MAX) line = make(20, 1, 1);
  return line;
}

/** The arguments as a caller gave them, for a corrected call. */
function strip(a: FindArgs): Record<string, unknown> {
  return Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined && v !== ''));
}

function describe(a: FindArgs, sport: string | null, book: SportBook): string {
  const parts = [
    sport ? book.name(sport).toLowerCase() : '',
    a.data ?? '',
    a.competition?.trim() ? `competition "${cleanOutside(a.competition, 60)}"` : '',
    a.query?.trim() ? `"${cleanOutside(a.query, 80)}"` : '',
  ].filter(Boolean);
  return parts.join(' · ');
}
