// read_sports_source: one endpoint that a source in Shortstop's registry lists, read through the Reader Durable
// Object and quoted back as data. It is never an open proxy. Everything that can be checked without the network is
// checked here first, in this order: the arguments (readArgs: types, lengths, and no web address in any of them);
// the source is in the callable registry, verified, and needs no key; the endpoint is one it lists, over https, in
// a format the reader converts; each parameter is declared and fits its type (rules.ts callUrl); and the address
// built from them keeps its template's host and climbs no directory (builtUrlOk). Only then is the Reader asked,
// with a JSON body, and its reply becomes the answer: a header naming the source, its address, when it was read
// and its attribution; the body between two lines carrying a nonce minted for this answer; and a cut line when
// the body was cut. A keyed source never reaches the Reader. Nothing here fetches anything itself, and nothing a
// source wrote is printed outside the nonce block but the Reader's short reasons and the JSON's top field names,
// each cleaned first.

import { addressLine, annotations, cleanBody, cleanOutside, fail, ok, outputSchema, readArgs, sourceText, stamp } from './answer.ts';
import type { ErrorCode, Next, Registry, RegistryEndpoint, RegistryParam, RegistrySource, Tool, ToolContext, ToolDef, ToolResult } from './types.ts';
import { DATA, RegistryUnavailable, TIERS, endpointReadable, hostTakesValue, nearest, searchSources, usability } from '../registry.ts';
import type { SourceQuery } from '../registry.ts';
import { builtUrlOk, callUrl, hostsOf } from '../reader/rules.ts';
import { CONVERT_MAX, FORMATS } from '../reader/convert.ts';
import type { BodyFormat } from '../reader/convert.ts';
import { LIMITS } from '../reader/reader.ts';
import type { ReadReply, ReadRequest } from '../reader/reader.ts';
import { MAX_FRESH_MS, readTime } from '../freshness.ts';

const TITLE = 'Read a registry source';
const DEFAULT_CHARS = 4000; // body characters when max_chars is left out (A3)
const MODEL_MAX = 30_000; // content[0].text plus structuredContent as JSON, at the most (A3)
const READER_URL = 'https://reader/read';
const MAX_PARAMS = 12;
const PARAM_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
// Addresses in registry prose and in the Reader's reasons, as text.ts finds them in feed text.
const LINK = /(?<![a-z0-9+.-])[a-z0-9+.-]*:\/\/\S*|\bwww\.\S+/gi;
// A registry value (a default or an example) as it may be printed: one short run of plain characters.
const SAFE_VALUE = /^[\p{L}\p{N} .,'&+:_~/-]{1,100}$/u;
// A top field from convert.ts outline() as it may be printed outside the nonce block: a key of plain characters,
// no spaces, with its list length or key count. Any other key (a sentence, markup) stays inside the body only.
// A field name a source chose is its own text, printed outside the source block: only a short, plain key passes,
// with no colon or dot that could make it read as an address or a sentence.
const FIELD = /^(?:\[\] \(\d{1,9}\)|\.\.\. \(\d{1,9} more keys\)|(?:\[\]\.)?[\p{L}\p{N}_$@-]{1,32}(?:\[\] \(\d{1,9}\)|\{\} \(\d{1,9} keys\))?)$/u;
const FIELDS_KEPT = 30; // top fields in structuredContent
const FIELDS_LINE = 300; // characters of top fields in the cut line
// A record line from outline(): a list inside the body, as a pick path, its length and its first object's plain keys,
// a nested object's own in braces ('tables[].entries[] (20): position, team{name, shortName}'). Printed outside the
// nonce block too, so only that shape passes, built from the same plain keys as FIELD, and only RECORDS_KEPT of them.
// A path needs its dots ('liveData.plays.allPlays[]'), so a path with a run that reads as a host name (a key, a dot,
// then two or three letters, as in 'evil.example.com[]', or www.) is left out instead.
const KEY = String.raw`[\p{L}\p{N}_$@-]{1,32}`;
const ITEM = String.raw`${KEY}(?:\[\] \(\d{1,9}\)|\{(?:${KEY}(?:, ${KEY}){0,4}(?:, …)?|…)?\})?`;
const RECORD = new RegExp(String.raw`^((?:\[\]\.)?(?:${KEY}(?:\[\])?\.){0,6}${KEY}\[\]) \(\d{1,9}\): ${ITEM}(?:, ${ITEM}){0,11}(?:, …)?$`, 'u');
const HOSTLIKE = /(?:^|[.\]])www\.|[\p{L}\p{N}_$@-]\.[A-Za-z]{2,3}(?:\[\]|\.)/u;
const RECORDS_KEPT = 3;
const RECORD_MAX = 480; // characters of one record line
const HIDDEN = /[\p{C}\p{Default_Ignorable_Code_Point}]/gu;

/** The pick path of a record line that may be printed, else undefined. */
function recordPath(f: string): string | undefined {
  const path = f.length <= RECORD_MAX ? RECORD.exec(f)?.[1] : undefined;
  return path === undefined || HOSTLIKE.test(path) ? undefined : path;
}

const DEF: ToolDef = {
  name: 'read_sports_source',
  title: TITLE,
  description: "Reads one endpoint that a source in Shortstop's registry lists, and returns what it says, trimmed to fit: JSON as compact JSON, feeds as items, pages and tables as text. It reaches only the endpoints listed at https://shortstop.sh/data/registry.json, which names each source's operator and homepage and, where one exists, its API documentation, each parameter checked against the type that endpoint declares (int, year, date, slug, enum, text); it takes no address and fetches nothing else. Sources are read politely: their robots.txt and usage signals are checked, reads are paced and cached, so an answer can be up to an hour old for slow-changing pages, and it says how old. The answer names the source, when it was read and its attribution terms; the body is the source's own content, quoted as data. Long answers are cut: narrow with pick, or continue with offset.",
  inputSchema: {
    type: 'object',
    properties: {
      source: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{1,63}$', description: "Source id from find_sports_sources, e.g. 'nhl-api-web'." },
      endpoint: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,63}$', description: "Endpoint name from that source, e.g. 'standings'." },
      params: { type: 'array', maxItems: MAX_PARAMS, items: { type: 'string', maxLength: 140 }, description: "The endpoint's parameters, one 'name=value' each, e.g. ['date=2026-12-14']. Dates are YYYY-MM-DD. Parameters with a default may be left out." },
      pick: { type: 'string', maxLength: 240, description: "JSON answers only: comma-separated field paths to keep, e.g. 'standings[].teamAbbrev,standings[].points'." },
      offset: { type: 'integer', minimum: 0, description: 'Character position to continue from after a cut answer.' },
      max_chars: { type: 'integer', minimum: 500, maximum: 12000, description: 'Size of the body in characters. Default 4000.' },
    },
    required: ['source', 'endpoint'],
    additionalProperties: false,
  },
  outputSchema: outputSchema({
    source: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, tier: { type: 'string' }, attribution: { type: 'string' } } },
    endpoint: { type: 'string' },
    format: { type: 'string' },
    total_chars: { type: 'integer' },
    offset: { type: 'integer' },
    returned_chars: { type: 'integer' },
    truncated: { type: 'boolean' },
    next_offset: { type: ['integer', 'null'] },
    fields: { type: 'array', items: { type: 'string' } },
    cache_age_s: { type: 'integer' },
  }),
  annotations: annotations(TITLE),
  _meta: { 'openai/toolInvocation/invoking': 'Reading the source', 'openai/toolInvocation/invoked': 'Source read' },
};

interface ReadArgs { source: string; endpoint: string; params?: string[]; pick?: string; offset?: number; max_chars?: number }
interface CallArgs { source: string; endpoint: string; params?: string[]; pick?: string; offset?: number; max_chars?: number }
/** A next call as text, and whether it is complete (no <placeholder> in it), so it may also go out as data. */
interface NextCall { text: string; complete: boolean }
type Failure = Extract<ReadReply, { ok: false }>;
type Reply = Extract<ReadReply, { ok: true }>;

// ---- params ----

/**
 * The params argument as a map: each item 'name=value', split at its first '=', name and value trimmed. A name
 * is a parameter name (a letter, then letters, digits, '_' or '-'); a value is never empty (a parameter with a
 * default is left out instead); no name comes twice. Whether the endpoint declares the name, and whether the value
 * fits its type, is callUrl's to say. Nothing given ({} too) is no parameters.
 */
export function parseParams(list: unknown): { ok: true; value: Record<string, string> } | { ok: false; why: string } {
  if (list === undefined || list === null) return { ok: true, value: {} };
  if (!Array.isArray(list)) return { ok: false, why: "params is a list of 'name=value' strings." };
  if (list.length > MAX_PARAMS) return { ok: false, why: `params holds at most ${MAX_PARAMS} items; it has ${list.length}.` };
  const seen = new Map<string, string>();
  for (let i = 0; i < list.length; i++) {
    const item: unknown = list[i];
    const which = `params item ${i + 1}`;
    if (typeof item !== 'string') return { ok: false, why: `${which} is not a string: each item is 'name=value'.` };
    const at = item.indexOf('=');
    if (at < 0) return { ok: false, why: `${which} has no '=': each item is 'name=value', such as 'date=2026-12-14'.` };
    const name = item.slice(0, at).trim();
    const value = item.slice(at + 1).trim();
    if (!PARAM_NAME.test(name)) return { ok: false, why: `${which} does not start with a parameter name before its '='.` };
    if (!value) return { ok: false, why: `"${name}" is given no value: leave a parameter out to take its default.` };
    if (seen.has(name)) return { ok: false, why: `"${name}" is given twice.` };
    seen.set(name, value);
  }
  return { ok: true, value: Object.fromEntries(seen) }; // own keys only, so even 'constructor' stays a plain name
}

/** For a corrected call: every item that reads as name=value with a parameter name, first one of each kept. */
function pairsOf(list: unknown): Record<string, string> {
  const out = new Map<string, string>();
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item !== 'string' || !item.includes('=')) continue;
    const name = item.slice(0, item.indexOf('=')).trim();
    const value = item.slice(item.indexOf('=') + 1).trim();
    if (PARAM_NAME.test(name) && value && !out.has(name)) out.set(name, value);
  }
  return Object.fromEntries(out);
}

// ---- small parts of an answer ----

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;
const grouped = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const capital = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) : text);
const sentence = (text: string) => (/[.!?…]$/.test(text) ? text : `${text}.`);
const shownBack = (text: string) => text.replace(HIDDEN, '').slice(0, 240);

/**
 * Registry prose and the Reader's reasons as one line: nothing hidden or able to move the text (cleanBody), no
 * link, backticks made quotes, at most `max` characters. Dotted names (hosts, field paths) are kept whole, which
 * cleanOutside would split. A source's name and attribution go through cleanOutside, as find_sports_sources prints
 * them, so a host in a name is never a link in either tool.
 */
function oneLine(text: unknown, max: number): string {
  if (typeof text !== 'string') return '';
  const t = cleanBody(text.slice(0, 2048)).replace(LINK, '(link removed)').replace(/`/g, "'").replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  let end = max - 1;
  if (isHigh(t.charCodeAt(end - 1))) end -= 1; // never half a character
  return `${t.slice(0, end).trimEnd()}…`;
}

/** How old a copy is, in words: '20 s', '12 min', '3 h', '2 days'. */
function ago(s: number): string {
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 129_600) return `${Math.round(s / 3600)} h`;
  const days = Math.round(s / 86_400);
  return `${days} day${days === 1 ? '' : 's'}`;
}

const tierOf = (tier: unknown) => (typeof tier === 'string' && TIERS.includes(tier) ? tier : oneLine(tier, 20) || 'unknown');
const nameOf = (src: RegistrySource) => cleanOutside(src.name, 80) || src.id;
const valueOf = (v: unknown) => ((typeof v === 'string' || typeof v === 'number') && SAFE_VALUE.test(String(v)) ? String(v) : null);
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

const declared = (ep: RegistryEndpoint) => Object.keys(ep.params).filter((n) => PARAM_NAME.test(n));

/** `scoreboard(date)`, `club-stats(team, season?)`: an endpoint and its parameters, '?' on those with a default. */
function signature(ep: RegistryEndpoint): string {
  const names = declared(ep).map((n) => (ep.params[n].default === undefined ? n : `${n}?`));
  return names.length ? `${ep.name}(${names.join(', ')})` : ep.name;
}

/** Signatures of endpoints, at most 12, then how many more. */
function signatures(eps: RegistryEndpoint[]): string {
  const shown = eps.slice(0, 12).map(signature).join(', ');
  return eps.length > 12 ? `${shown} +${eps.length - 12} more` : shown;
}

/** What a value of this parameter looks like, for a placeholder: 'YYYY-MM-DD', 'one of nhl | ahl'. */
function typeHint(p: RegistryParam): string {
  if (p.type === 'date') return 'YYYY-MM-DD';
  if (p.type === 'int') return 'whole number';
  if (p.type === 'year') return 'year';
  if (p.type === 'slug') return 'slug';
  if (p.type === 'text') return 'words';
  if (p.type === 'enum') {
    const values = (p.values ?? []).map((v) => oneLine(v, 30)).filter(Boolean);
    return values.length ? `one of ${values.slice(0, 6).join(' | ')}${values.length > 6 ? ' | …' : ''}` : 'one of its values';
  }
  return 'value';
}

/** What an endpoint takes, each parameter with its type, whether it is required or its default, and an example. */
function takes(ep: RegistryEndpoint): string {
  const names = declared(ep);
  if (!names.length) return `${ep.name} takes no parameters.`;
  const each = names.map((n) => {
    const p = ep.params[n];
    const dflt = valueOf(p.default);
    const example = valueOf(p.example);
    const need = p.default === undefined ? 'required' : dflt ? `default ${dflt}` : 'has a default';
    return `${n} (${typeHint(p)}, ${need}${example ? `, e.g. ${example}` : ''})`;
  });
  return `${ep.name} takes ${each.join('; ')}, each as 'name=value' in params.`;
}

// ---- calls offered as the next step ----

const callText = (call: CallArgs) => `read_sports_source ${JSON.stringify(call)}`;
const findText = (args: Record<string, unknown>) => `find_sports_sources ${JSON.stringify(args)}`;
const pickOf = (a: ReadArgs) => (typeof a.pick === 'string' && a.pick.trim() ? a.pick : undefined);

/** The call as it was made, values shown back without hidden characters. */
function asGiven(a: ReadArgs): CallArgs {
  const pick = pickOf(a);
  return {
    source: a.source,
    endpoint: a.endpoint,
    ...(a.params?.length ? { params: a.params.map(shownBack) } : {}),
    ...(pick ? { pick: shownBack(pick) } : {}),
    ...(a.offset !== undefined ? { offset: a.offset } : {}),
    ...(a.max_chars !== undefined ? { max_chars: a.max_chars } : {}),
  };
}

/**
 * A call that reads `ep`: the given values it declares kept (except those in `bad`), and each required one that
 * is missing or bad shown as name=<what it takes>. pick and max_chars carry over; offset starts again.
 */
function callFor(src: RegistrySource, ep: RegistryEndpoint, given: Record<string, string>, a: ReadArgs, bad: ReadonlySet<string> = new Set()): NextCall {
  const params: string[] = [];
  let complete = true;
  for (const n of declared(ep)) {
    const p = ep.params[n];
    if (Object.hasOwn(given, n) && !bad.has(n)) params.push(`${n}=${shownBack(given[n])}`);
    else if (p.default === undefined || bad.has(n)) {
      params.push(`${n}=<${typeHint(p)}>`);
      complete = false;
    }
  }
  const pick = pickOf(a);
  const json = formatOf(ep) === 'json';
  const call: CallArgs = {
    source: src.id,
    endpoint: ep.name,
    ...(params.length ? { params } : {}),
    ...(pick && json ? { pick: shownBack(pick) } : {}),
    ...(a.max_chars !== undefined ? { max_chars: a.max_chars } : {}),
  };
  return { text: callText(call), complete };
}

/**
 * An error result whose next step is `next`. fail() reads a complete `tool {json}` call into structuredContent.next;
 * a call with a placeholder in it stays words only, so nothing that follows next as data sends a placeholder.
 */
function failWith(code: ErrorCode, wrong: string, accepted: string, next: NextCall, now: number, retryAfterS?: number): ToolResult {
  const result = fail(code, wrong, accepted, next.text, now, retryAfterS);
  const sc = result.structuredContent;
  if (!next.complete && sc.next) {
    const { tool: _tool, arguments: _args, ...rest } = sc.next;
    if (rest.after_s === undefined) delete sc.next;
    else sc.next = rest;
  }
  return result;
}

// ---- the source and the endpoint ----

/** The format the Reader reads an endpoint as, or why it is not read. geojson is read as json. */
function formatOf(ep: RegistryEndpoint): BodyFormat | null {
  const format = ep.format === 'geojson' ? 'json' : ep.format;
  return (FORMATS as readonly string[]).includes(format) ? (format as BodyFormat) : null;
}

/** A source's sport and kind of data, for a search for another source like it. */
function likeness(src: RegistrySource): { sport?: string; data?: string } {
  const sport = src.sports.find((s) => s !== 'all' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(s));
  const data = src.data.find((d) => DATA.includes(d));
  return { ...(sport ? { sport } : {}), ...(data ? { data } : {}) };
}

/**
 * The next best source to read instead of `src`: the first find_sports_sources would list for its sport and each
 * kind of data it covers, then its sport alone, that is readable now and is not `src`.
 */
async function alternative(reg: Registry, src: RegistrySource): Promise<RegistrySource | null> {
  const { sport } = likeness(src);
  const kinds = src.data.filter((d) => DATA.includes(d)).slice(0, 3);
  const tries: SourceQuery[] = kinds.map((data) => ({ ...(sport ? { sport } : {}), data, limit: 5 }));
  if (sport) tries.push({ sport, limit: 5 });
  for (const q of tries) {
    for (const hit of await searchSources(reg, q)) if (hit.usable && hit.id !== src.id && hit.source) return hit.source;
  }
  return null;
}

/** What a source covers, in words, for a refusal: 'ice-hockey odds', 'odds', 'this'. */
function coverage(src: RegistrySource): string {
  const { sport, data } = likeness(src);
  return [sport, data].filter(Boolean).join(' ') || 'this';
}

/** The next step after a source that cannot be read: its next best source in full, else a search like it. */
async function elsewhere(reg: Registry, src: RegistrySource): Promise<{ said: string; next: NextCall }> {
  const alt = await alternative(reg, src);
  if (alt) {
    return {
      said: `Next best for ${coverage(src)}: ${nameOf(alt)} (${alt.id}, ${tierOf(alt.tier)}), readable now.`,
      next: { text: findText({ source: alt.id }), complete: true },
    };
  }
  const like = likeness(src);
  return {
    said: `No other source readable now covers ${coverage(src)}.`,
    next: { text: findText(Object.keys(like).length ? { ...like, include_unusable: true } : { query: src.id.replace(/-/g, ' ') }), complete: true },
  };
}

// ---- the tool ----

async function run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const now = ctx.now();
  const read = readArgs<ReadArgs>(args, DEF, now);
  if (!read.ok) return read.result; // an address anywhere is refused here, before anything else is looked at
  const a = read.value;

  let reg: Registry;
  try {
    reg = await ctx.registry();
  } catch (err) {
    const why = err instanceof RegistryUnavailable ? err.message : 'the registry could not be read';
    return failWith('source-down', `${capital(why)}.`, 'The registry is built before every deploy.', { text: callText(asGiven(a)), complete: true }, now);
  }

  // The source: in the callable registry, verified, and keyless.
  const src = reg.byId.get(a.source);
  if (!src) return unknownSource(reg, a, now);
  const keyed = src.auth !== 'none' || src.env.length > 0 || src.status === 'needs-key';
  if (keyed || src.status !== 'verified') {
    const { said, next } = await elsewhere(reg, src);
    const wrong = keyed
      ? `${src.id} needs a key; Shortstop reads keyed feeds only inside its own tools and never passes their answers on.`
      : `${src.id} is ${oneLine(src.status, 20) || 'unchecked'}, not verified, so it is not read.`;
    return failWith('refused', wrong, said, next, now);
  }

  // The endpoint: one the source lists, over https, in a format the reader converts.
  const ep = src.endpoints.find((e) => e.name === a.endpoint);
  if (!ep) return unknownEndpoint(src, a, now);
  const format = formatOf(ep);
  const others = src.endpoints.filter((e) => e !== ep && endpointReadable(e));
  const notRead = ep.url.startsWith('wss:')
    ? `${src.id} ${ep.name} is a live stream (wss), which read_sports_source does not read.`
    : !ep.url.startsWith('https://')
      ? `${src.id} ${ep.name} is not served over https, and read_sports_source reads https only.`
      : !format
        ? `${src.id} ${ep.name} answers ${oneLine(ep.format, 12) || 'an unnamed format'}, which read_sports_source does not read.`
        : typeof ep.params !== 'object' || ep.params === null
          ? `${src.id} ${ep.name} declares no typed parameters, so it is not callable.`
          : '';
  if (notRead || !format) {
    const reads = 'It reads json, geojson (as json), html, xml, rss, atom, csv and text over https.';
    if (others[0]) {
      return failWith('not-covered', notRead, `${reads} ${src.id} also lists ${signatures(others)}.`, callFor(src, others[0], pairsOf(a.params), a), now);
    }
    const { said, next } = await elsewhere(reg, src);
    return failWith('not-covered', notRead, `${reads} ${said}`, next, now);
  }

  // A host filled in from a value is never read, whatever the value: the reader reads only hosts the registry fixes.
  if (hostTakesValue(ep.url)) {
    const wrong = `${src.id} ${ep.name} takes its host from a value, and read_sports_source reads only hosts the registry fixes.`;
    if (others[0]) return failWith('refused', wrong, `${src.id} also lists ${signatures(others)}.`, callFor(src, others[0], pairsOf(a.params), a), now);
    const { said, next } = await elsewhere(reg, src);
    return failWith('refused', wrong, said, next, now);
  }

  // pick is for JSON; elsewhere it would be dropped without a word.
  const pick = pickOf(a);
  if (pick && format !== 'json') {
    return failWith('bad-argument', `pick works on JSON answers only, and ${ep.name} answers ${ep.format}.`,
      'Leave pick out; max_chars and offset choose the part to read.', { text: callText({ ...asGiven(a), pick: undefined }), complete: true }, now);
  }
  if (pick && pick.length > 240) {
    return failWith('bad-argument', 'pick is over 240 characters as the reader counts them.', 'Fewer or shorter paths.', callFor(src, ep, pairsOf(a.params), { ...a, pick: undefined }), now);
  }

  // The parameters, then the address they build.
  const given = parseParams(a.params);
  if (!given.ok) return failWith('bad-argument', given.why, takes(ep), callFor(src, ep, pairsOf(a.params), a), now);
  const keys = [...ep.url.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1] ?? '').filter((n) => !Object.hasOwn(ep.params, n));
  if (keys.length) {
    const { said, next } = await elsewhere(reg, src);
    return failWith('refused', `${src.id} ${ep.name} needs a key; Shortstop reads keyed feeds only inside its own tools and never passes their answers on.`, said, next, now);
  }
  const built = callUrl(src, ep.name, given.value);
  if ('error' in built) {
    const named = /parameter "([^"]+)"/.exec(built.error)?.[1];
    const bad = new Set(named && Object.hasOwn(ep.params, named) ? [named] : []);
    return failWith('bad-argument', sentence(capital(oneLine(built.error, 400))), takes(ep), callFor(src, ep, given.value, a, bad), now);
  }
  if (!builtUrlOk(built.url, ep.url)) {
    const dots = new Set(Object.keys(given.value).filter((n) => /^(?:\.|%2e){1,2}$/i.test(given.value[n])));
    return failWith('refused', `Those values would take the address off ${ep.name}'s own host or path.`,
      "Each value fills its own place in the endpoint's address; another host, or a '.' or '..' step in the path, is never read.",
      callFor(src, ep, given.value, a, dots.size ? dots : new Set(declared(ep).filter((n) => Object.hasOwn(given.value, n)))), now);
  }

  const request: ReadRequest = {
    sourceId: src.id,
    url: built.url,
    hosts: hostsOf(src).slice(0, 64),
    basis: typeof src.basis === 'string' ? src.basis : null,
    hasDocs: typeof src.docs === 'string' && src.docs.trim() !== '',
    format,
    cadenceS: count(ep.cadence_s),
    crawlDelayS: count(src.crawl_delay_s),
    ...(pick ? { pick } : {}),
    offset: a.offset ?? 0,
    maxChars: a.max_chars ?? DEFAULT_CHARS,
    // A value the caller wrote is in the address: a refusal of it says nothing about the source's own fixed calls.
    callerValues: Object.keys(given.value).length > 0,
  };

  const started = ctx.now();
  let reply: ReadReply | null;
  try {
    reply = await askReader(ctx, request);
  } catch {
    reply = null; // the binding is missing or the object did not answer: the cause stays out of the answer
  }
  if (!reply) {
    return failWith('source-down', 'The reader did not answer this time.', 'Nothing was read.', { text: callText(asGiven(a)), complete: true }, now);
  }
  if (!reply.ok) return refusedRead(reg, src, ep, a, reply, now);
  if (!freshReadReply(reply, started, ctx.now())) {
    return failWith('source-down', 'The reader returned no currently validated source copy.', 'Expired, stale or unverified copies are not served. Try again when the source can be read.', { text: callText(asGiven(a)), complete: true }, now);
  }
  if (reply.total > 0 && request.offset >= reply.total) {
    return failWith('bad-argument', `offset ${request.offset} is past the end: this answer has ${grouped(reply.total)} characters.`,
      'An offset from 0 to the length less one.', { text: callText({ ...asGiven(a), offset: 0 }), complete: true }, now);
  }
  return answer(src, ep, a, request, reply);
}

export const readSportsSource: Tool = { def: DEF, run };

function unknownSource(reg: Registry, a: ReadArgs, now: number): ToolResult {
  const near = nearest(a.source, reg.byId.keys(), 3);
  const best = near[0] ? reg.byId.get(near[0]) : undefined;
  const ep = best && usability(best).usable ? best.endpoints.find((e) => e.name === a.endpoint && endpointReadable(e)) : undefined;
  const next = best && ep ? callFor(best, ep, pairsOf(a.params), a) : { text: findText(near[0] ? { source: near[0] } : { query: a.source.replace(/-/g, ' ') }), complete: true };
  return failWith('no-match', `No source "${a.source}" in the callable registry.`,
    `Nearest ids: ${near.join(', ') || 'none'}. Blocked, dead and unchecked sources are not in it; find_sports_sources with include_unusable true lists them with the reason.`,
    next, now);
}

function unknownEndpoint(src: RegistrySource, a: ReadArgs, now: number): ToolResult {
  const readable = src.endpoints.filter(endpointReadable);
  const near = nearest(a.endpoint, readable.map((e) => e.name), 1)[0];
  const ep = readable.find((e) => e.name === near);
  return failWith('no-match', `${src.id} lists no endpoint "${a.endpoint}".`,
    readable.length ? `Endpoints read_sports_source reads there: ${signatures(readable)}.` : `${src.id} lists no endpoint read_sports_source can read yet.`,
    ep ? callFor(src, ep, pairsOf(a.params), a) : { text: findText({ source: src.id }), complete: true }, now);
}

/** A read the Reader did not make, or could not: its reason, cleaned, and the step that fits. */
async function refusedRead(reg: Registry, src: RegistrySource, ep: RegistryEndpoint, a: ReadArgs, reply: Failure, now: number): Promise<ToolResult> {
  const why = oneLine(reply.reason, 300) || 'no reason given';
  const what = `${src.id} ${ep.name}`;
  const again: NextCall = { text: callText({ ...asGiven(a) }), complete: true };
  const retry = reply.retryAfterS !== undefined && Number.isFinite(reply.retryAfterS) ? Math.max(1, Math.ceil(reply.retryAfterS)) : undefined;
  const wait = retry !== undefined ? `Try again in ${retry} s.` : 'Try again shortly.';
  switch (reply.code) {
    case 'busy':
      return failWith('busy', `${what} was not read just now: ${sentence(why)}`,
        `Reads are paced: one at a time a host, at least a second apart or as the site asks, and 20 a minute in all. ${wait}`, again, now, retry);
    case 'source-down':
      return failWith('source-down', `${what} could not be read: ${sentence(why)}`,
        `${retry !== undefined ? wait : 'Try again later.'} find_sports_sources names other sources for the same data.`, again, now, retry);
    case 'refused': {
      const { said, next } = await elsewhere(reg, src);
      return failWith('refused', `${what} was not read: ${sentence(why)}`,
        `Shortstop keeps to each source's robots.txt, usage signals and refusals, holds a refusal for a day and never reads around one. ${said}`, next, now);
    }
    default:
      return failWith('not-covered', `${what} is not read here: ${sentence(why)}`, 'Another endpoint or source may have it.',
        { text: findText({ source: src.id }), complete: true }, now);
  }
}

// ---- the Reader ----

/** One POST to the Reader object, its reply checked: null when it is not a ReadReply. */
async function askReader(ctx: ToolContext, request: ReadRequest): Promise<ReadReply | null> {
  const res = await ctx.env.READER.getByName('reader').fetch(READER_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(ctx.client ? { ...request, client: ctx.client } : request),
  });
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return null;
  }
  return replyOf(body);
}

const CODES: ReadonlySet<string> = new Set(['refused', 'source-down', 'busy', 'not-covered']);
const whole = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/** Exact Reader validity, including a no-cache answer validated during this RPC only. Missing legacy metadata fails closed. */
export function freshReadReply(reply: Pick<Reply, 'readAt' | 'ageS' | 'stale' | 'expiresAt' | 'reusable'>, started: number, now: number): boolean {
  const read = readTime(reply.readAt, now);
  const until = readTime(reply.expiresAt, Number.MAX_SAFE_INTEGER);
  if (read === null || until === null || reply.stale !== false || !whole(reply.ageS) || !Number.isSafeInteger(started) || now < started) return false;
  if (reply.reusable === false) return now - started <= MAX_FRESH_MS && read >= started && until === read && reply.ageS === 0;
  return reply.reusable === true && until > now && until > read && until - read <= LIMITS.ttlMaxS * 1000
    && reply.ageS * 1000 < until - read;
}

function replyOf(body: unknown): ReadReply | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const r = body as Record<string, unknown>;
  if (r.ok === false) {
    if (typeof r.code !== 'string' || !CODES.has(r.code) || typeof r.reason !== 'string') return null;
    const retry = typeof r.retryAfterS === 'number' && Number.isFinite(r.retryAfterS) && r.retryAfterS >= 0 ? r.retryAfterS : undefined;
    return { ok: false, code: r.code as Failure['code'], reason: r.reason, ...(retry !== undefined ? { retryAfterS: retry } : {}) };
  }
  if (r.ok !== true) return null;
  if (typeof r.text !== 'string' || !whole(r.total) || !whole(r.offset) || !whole(r.returned) || typeof r.truncated !== 'boolean') return null;
  if (!(r.nextOffset === null || whole(r.nextOffset)) || !Array.isArray(r.fields) || typeof r.partial !== 'boolean') return null;
  if (typeof r.readAt !== 'string' || !stamp(r.readAt) || !whole(r.ageS)) return null;
  return {
    ok: true, text: r.text, total: r.total, offset: r.offset, returned: r.returned, truncated: r.truncated, nextOffset: r.nextOffset,
    fields: r.fields.filter((f): f is string => typeof f === 'string'), partial: r.partial, readAt: r.readAt, ageS: Math.floor(r.ageS),
    ...(typeof r.stale === 'boolean' ? { stale: r.stale } : {}),
    ...(typeof r.expiresAt === 'string' ? { expiresAt: r.expiresAt } : {}),
    ...(typeof r.reusable === 'boolean' ? { reusable: r.reusable } : {}),
    finalUrl: typeof r.finalUrl === 'string' ? r.finalUrl : '', contentType: typeof r.contentType === 'string' ? r.contentType : '',
  };
}

// ---- the answer ----

/**
 * A pick to suggest: inside the longest record list ('tables[].entries[].<key>') when there is one, else from the top
 * fields, 'standings[].<key>' for the first list, else the first plain field.
 */
function pickHint(fields: string[]): string {
  const record = fields.map(recordPath).find((p) => p !== undefined);
  if (record) return `${record}.<key>`;
  for (const f of fields) {
    const list = /^((?:\[\]\.)?[^\s[\]{}]+)\[\] \(\d+\)$/u.exec(f);
    if (list) return `${list[1]}[].<key>`;
  }
  if (fields.some((f) => /^\[\] \(\d+\)$/.test(f))) return '[].<key>';
  return fields.find((f) => !/[\s[\]{}]/.test(f)) ?? '<path>';
}

/** The top fields joined, as many as fit in `room` characters. */
function fieldList(fields: string[], room: number): string {
  let out = '';
  for (const f of fields) {
    const next = out ? `${out}, ${f}` : f;
    if (next.length > room) return `${out}, …`;
    out = next;
  }
  return out;
}

/** 'Top fields: a, b[] (3)', then '. Records: path[] (n): x, y; …' when there are records. */
function fieldsText(fields: string[]): string {
  const records = fields.filter((f) => recordPath(f) !== undefined);
  const top = fields.filter((f) => recordPath(f) === undefined);
  return [
    ...(top.length ? [`Top fields: ${fieldList(top, FIELDS_LINE)}`] : []),
    ...(records.length ? [`Records: ${records.join('; ')}`] : []),
  ].join('. ');
}

/** The line after a cut body: where it was cut, the offset to continue from, a pick to narrow with, the top fields. */
function cutLine(start: number, shown: number, total: number, nextOffset: number | null, json: boolean, fields: string[]): string {
  if (nextOffset === null) return start > 0 ? `[The end: characters ${grouped(start)} to ${grouped(start + shown)} of ${grouped(total)}.]` : '';
  const parts = [`Cut at ${grouped(nextOffset)} of ${grouped(total)} characters${start > 0 ? ` (this part began at ${grouped(start)})` : ''}.`, `Continue: offset=${nextOffset}.`];
  if (json && fields.length) parts.push(`Narrow: pick="${pickHint(fields)}".`, fieldsText(fields));
  return `[${parts.join(' ')}]`;
}

/**
 * The answer from what the Reader read: a header, the body between nonce lines, notes, the cut line. The body is
 * cut further, from its end, if the result would otherwise pass MODEL_MAX, so offsets still continue exactly.
 */
function answer(src: RegistrySource, ep: RegistryEndpoint, a: ReadArgs, request: ReadRequest, reply: Reply): ToolResult {
  const name = nameOf(src);
  const tier = tierOf(src.tier);
  const attribution = typeof src.attribution === 'string' ? cleanOutside(src.attribution, 200) : '';
  const age = reply.ageS;
  const json = request.format === 'json';
  const fields = [
    ...reply.fields.filter((f) => FIELD.test(f)).slice(0, FIELDS_KEPT),
    ...reply.fields.filter((f) => recordPath(f) !== undefined).slice(0, RECORDS_KEPT),
  ];
  const header = [
    `Source: ${name} (${tier}), ${ep.name}, read ${stamp(reply.readAt)}${age > 0 ? ` (cached ${ago(age)})` : ''}.${addressLine(request.url)}${attribution ? ` Attribution: ${sentence(attribution)}` : ''}`,
  ];
  const pick = request.pick;
  const empty = pick !== undefined && reply.offset === 0 && (reply.text === '{}' || reply.text === '[]');
  const notes = [
    ...(reply.total === 0 ? ['The source answered with no text.'] : []),
    ...(empty ? [`pick "${oneLine(pick, 120)}" matched nothing here.${fields.length ? ` ${fieldsText(fields)}` : ''}`] : []),
    ...(reply.partial ? [`The page is over ${CONVERT_MAX / 1024} KiB: only its first ${CONVERT_MAX / 1024} KiB were converted.`] : []),
  ];
  const cite = { id: src.id, name, url: request.url, tier, read_at: reply.readAt };

  const build = (shown: number): ToolResult => {
    const nextOffset = shown < reply.text.length ? reply.offset + shown : reply.nextOffset;
    const body = reply.text.slice(0, shown);
    const cut = cutLine(reply.offset, shown, reply.total, nextOffset, json, fields);
    const text = [...header, sourceText(cleanBody(body)), ...notes, ...(cut ? [cut] : [])].join('\n');
    const next: Next | undefined = nextOffset === null ? undefined : {
      tool: DEF.name,
      arguments: { ...asGiven(a), offset: nextOffset },
      why: 'The next part of this answer, from where it was cut.',
    };
    return ok({
      type: 'read', as_of: reply.readAt, stale: false, fresh_until: reply.expiresAt, reusable: reply.reusable, lag: { basis: 'cache', seconds: age }, sources: [cite],
      ...(next ? { next } : {}),
      source: { id: src.id, name, tier, attribution },
      endpoint: ep.name, format: request.format, total_chars: reply.total, offset: reply.offset, returned_chars: shown,
      truncated: nextOffset !== null, next_offset: nextOffset, fields, cache_age_s: age,
    }, text);
  };

  let shown = reply.text.length;
  for (let tries = 0; ; tries++) {
    const result = build(shown);
    const size = result.content[0].text.length + JSON.stringify(result.structuredContent).length;
    if (size <= MODEL_MAX || shown === 0 || tries >= 8) return result;
    // Every body character is in the answer twice, once escaped; cut what is over, and a little more.
    let cut = Math.max(0, shown - Math.ceil((size - MODEL_MAX) / 2) - 16);
    if (cut > 0 && isHigh(reply.text.charCodeAt(cut - 1)) && isLow(reply.text.charCodeAt(cut))) cut -= 1;
    shown = cut;
  }
}
