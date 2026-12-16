#!/usr/bin/env node
// The source registry's own tools. No dependencies.
//   node scripts/sources.mjs validate            check every manifest against the schema
//   node scripts/sources.mjs robots <url>        what robots.txt says about one URL
//   node scripts/sources.mjs probe [id|category] re-fetch each manifest's probe and compare
//   node scripts/sources.mjs index               write sources/index.json and site/data/sources.json
//   node scripts/sources.mjs env                 write .env.example: the name of every key a manifest asks for
//   node scripts/sources.mjs call <id> <endpoint> [name=value ...]   read one callable endpoint, politely
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIR = join(ROOT, 'sources');
export const UA = 'ShortstopBot/0.1 (+https://shortstop.sh/bot)';
const AGENT = 'ShortstopBot';

const KINDS = ['stream', 'poll', 'crawl', 'bulk', 'search'];
const TIERS = ['official', 'licensed', 'market', 'aggregator', 'editorial', 'community', 'social', 'search'];
const DATA = ['live', 'play-by-play', 'scores', 'schedule', 'stats', 'history', 'odds', 'markets', 'news', 'injuries',
  'transactions', 'social', 'video', 'identity', 'venues', 'weather', 'officials', 'tickets', 'rankings', 'search'];
const AUTH = ['none', 'key', 'oauth', 'login', 'license'];
const COST = ['free', 'free-tier', 'paid', 'unknown'];
const STATUS = ['verified', 'needs-key', 'candidate', 'blocked', 'dead'];
const ROBOTS = ['allowed', 'disallowed', 'none', 'unreachable'];
// What may block a source, as its notes word it; the coverage matrix uses the same test (termsOnly).
const BLOCK_REASON = /\b[45]\d\d\b|refus|challenge|reset|time[sd]? ?out|no bytes|interstitial|Pardon Our|by location|unavailable from your location|login wall|does not serve|Disallow:|disallows? (every|the|its|\/)|Content-Signal|Content-Usage|usage preference|could not be read|unreachable/i;
const DISPLAY = ['yes', 'no', 'unclear'];
const BASIS = ['measured', 'documented', 'estimated', 'unknown'];
// What the operator's own rules rest on: an API it documents for outside programs, a page, or an endpoint it does not document.
const ACCESS_BASIS = ['documented-api', 'public-page', 'public-endpoint'];
const PARAM_TYPES = ['int', 'year', 'date', 'slug', 'enum', 'text'];
const DATE_FORMATS = ['YYYY-MM-DD', 'YYYYMMDD', 'YYYY/MM/DD', 'YYYYMM', 'YYYY-MM', 'DDMMYYYY', 'DD-MM-YYYY', 'DD/MM/YYYY', 'MM/DD/YYYY', 'MMDDYYYY'];
const PARAM_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const TOP = ['id', 'name', 'operator', 'homepage', 'docs', 'kind', 'tier', 'covers', 'access', 'endpoints', 'robots',
  'terms', 'freshness', 'probe', 'status', 'notes'];

// The sport vocabulary: every name covers.sports may use. One name per sport (`soccer`, never `football` beside it;
// `ice-hockey`, never `hockey`): a new sport is added here on purpose, never a second name for one already here.
// "all" is a source that covers every sport. Plain words a person types are mapped to these names by the tools.
export const SPORTS = Object.freeze([
  '3x3-basketball', 'all', 'alpine-skiing', 'american-football', 'archery', 'artistic-swimming', 'athletics',
  'australian-football', 'badminton', 'baseball', 'baseball5', 'basketball', 'beach-handball', 'beach-volleyball',
  'biathlon', 'bobsleigh', 'boxing', 'brazilian-jiu-jitsu', 'call-of-duty', 'canadian-football', 'chess', 'climbing',
  'counter-strike', 'cricket', 'cross-country', 'cross-country-skiing', 'curling', 'cycling', 'darts', 'diving',
  'dota-2', 'drag-racing', 'equestrian', 'esports', 'fencing', 'field-hockey', 'fighting-games', 'figure-skating',
  'floorball', 'freestyle-skiing', 'futsal', 'gaelic-football', 'golf', 'greyhound-racing', 'gymnastics', 'handball',
  'harness-racing', 'high-diving', 'horse-racing', 'hurling', 'ice-hockey', 'judo', 'kabaddi', 'kickboxing',
  'lacrosse', 'league-of-legends', 'mma', 'motorcycle-racing', 'motorsport', 'muay-thai', 'netball',
  'nordic-combined', 'open-water-swimming', 'overwatch', 'rallying', 'rocket-league', 'rowing', 'rugby-league',
  'rugby-union', 'sailing', 'ski-jumping', 'snooker', 'snowboard', 'soccer', 'softball', 'speed-skating', 'squash',
  'submission-grappling', 'sumo', 'surfing', 'swimming', 'table-tennis', 'teamfight-tactics', 'tennis', 'triathlon',
  'ultimate', 'valorant', 'volleyball', 'water-polo', 'weightlifting', 'winter-sports', 'wrestling',
]);

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const ENV = /^[A-Z][A-Z0-9_]*$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?Z$/;
// A credential written into a URL. A placeholder such as {THE_ODDS_API_KEY} is fine.
const URL_SECRET = /[?&](api_?key|apikey|key|token|access_token|secret|password|auth|sig|signature)=(?![{<])[^&\s"]{6,}/i;
const BEARER = /bearer\s+[a-z0-9._~+/-]{20,}/i;

async function load() {
  const out = [];
  for (const cat of (await readdir(DIR, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    for (const f of (await readdir(join(DIR, cat))).filter((f) => f.endsWith('.json')).sort()) {
      const file = join(DIR, cat, f);
      const raw = await readFile(file, 'utf8');
      let m = null, parseError = null;
      try { m = JSON.parse(raw); } catch (e) { parseError = e.message; }
      out.push({ file, rel: `sources/${cat}/${f}`, cat, raw, m, parseError });
    }
  }
  return out;
}

const isUrl = (s, schemes = ['https:']) => { try { return schemes.includes(new URL(s).protocol); } catch { return false; } };
const str = (v) => typeof v === 'string' && v.trim().length > 0;

export function validate(m, rel, cat, raw) {
  const e = [];
  const need = (ok, msg) => { if (!ok) e.push(msg); };
  if (!m || typeof m !== 'object' || Array.isArray(m)) return ['not a JSON object'];
  for (const k of Object.keys(m)) need(TOP.includes(k), `unknown field "${k}"`);
  for (const k of TOP) need(k in m, `missing field "${k}"`);
  if (e.length) return e;

  need(SLUG.test(m.id), 'id must be kebab-case');
  need(`${m.id}.json` === basename(rel), 'id must equal the file name');
  need(SLUG.test(cat), 'category folder must be kebab-case');
  need(str(m.name), 'name is empty');
  need(str(m.operator), 'operator is empty');
  need(isUrl(m.homepage), 'homepage must be an https URL');
  need(m.docs === null || isUrl(m.docs), 'docs must be null or an https URL');
  need(KINDS.includes(m.kind), `kind must be one of ${KINDS.join(', ')}`);
  need(TIERS.includes(m.tier), `tier must be one of ${TIERS.join(', ')}`);

  const c = m.covers ?? {};
  need(Array.isArray(c.sports) && c.sports.length > 0 && c.sports.every((s) => SLUG.test(s)), 'covers.sports must be a non-empty list of kebab-case sports ("all" for every sport)');
  const unknownSports = Array.isArray(c.sports) ? c.sports.filter((s) => SLUG.test(s) && !SPORTS.includes(s)) : [];
  need(!unknownSports.length, `covers.sports: ${unknownSports.join(', ')} not in the sport vocabulary (SPORTS in scripts/sources.mjs); add a new sport there, never a second name for one already listed`);
  need(Array.isArray(c.competitions) && c.competitions.every(str), 'covers.competitions must be a list of names (may be empty)');
  need(Array.isArray(c.data) && c.data.length > 0 && c.data.every((d) => DATA.includes(d)), `covers.data must be a non-empty subset of ${DATA.join(', ')}`);

  const a = m.access ?? {};
  need(AUTH.includes(a.auth), `access.auth must be one of ${AUTH.join(', ')}`);
  need(Array.isArray(a.env) && a.env.every((n) => ENV.test(n)), 'access.env must be a list of UPPER_SNAKE_CASE variable names');
  need(a.auth === 'none' || (Array.isArray(a.env) && a.env.length > 0), 'a source that needs a login or key must name its variable in access.env');
  need(a.signup === null || isUrl(a.signup), 'access.signup must be null or an https URL');
  need(COST.includes(a.cost), `access.cost must be one of ${COST.join(', ')}`);
  need(typeof a.documented === 'boolean', 'access.documented must be true or false');
  need(typeof a.limits === 'string', 'access.limits must be a string (may be empty)');
  need(a.basis === undefined || ACCESS_BASIS.includes(a.basis), `access.basis must be one of ${ACCESS_BASIS.join(', ')}`);
  need(a.basis !== 'documented-api' || m.docs !== null, 'a documented API names its documentation in docs');

  need(Array.isArray(m.endpoints), 'endpoints must be a list');
  for (const [i, ep] of (m.endpoints ?? []).entries()) {
    need(str(ep?.name), `endpoints[${i}].name is empty`);
    need(isUrl(ep?.url, ['https:', 'wss:']), `endpoints[${i}].url must be https or wss`);
    need(str(ep?.format), `endpoints[${i}].format is empty`);
    need(ep?.cadence_s === undefined || ep.cadence_s === null || (typeof ep.cadence_s === 'number' && ep.cadence_s >= 0), `endpoints[${i}].cadence_s must be a number of seconds`);
    need(ep?.about === undefined || typeof ep.about === 'string', `endpoints[${i}].about must be a string`);
    if (ep?.params !== undefined) for (const msg of paramProblems(ep, a.env ?? [])) need(false, `endpoints[${i}] ${msg}`);
  }
  const names = (m.endpoints ?? []).filter((ep) => ep?.params !== undefined).map((ep) => ep.name);
  need(new Set(names).size === names.length, 'callable endpoints need distinct names');
  need(['blocked', 'dead', 'candidate'].includes(m.status) || (m.endpoints ?? []).length > 0, 'a usable source needs at least one endpoint');

  const r = m.robots ?? {};
  need(r.url === null || isUrl(r.url), 'robots.url must be null or an https URL');
  need(ROBOTS.includes(r.verdict), `robots.verdict must be one of ${ROBOTS.join(', ')}`);
  need(DATE.test(r.checked ?? ''), 'robots.checked must be YYYY-MM-DD');
  need(typeof r.note === 'string', 'robots.note must be a string');

  const t = m.terms ?? {};
  need(t.url === null || isUrl(t.url), 'terms.url must be null or an https URL');
  need(typeof t.summary === 'string', 'terms.summary must be a string');
  need(DISPLAY.includes(t.public_display), `terms.public_display must be one of ${DISPLAY.join(', ')}`);
  need(typeof t.attribution === 'string', 'terms.attribution must be a string (may be empty)');
  need(DATE.test(t.checked ?? ''), 'terms.checked must be YYYY-MM-DD');

  const f = m.freshness ?? {};
  need(f.latency_s === null || (typeof f.latency_s === 'number' && f.latency_s >= 0), 'freshness.latency_s must be null or seconds');
  need(BASIS.includes(f.basis), `freshness.basis must be one of ${BASIS.join(', ')}`);

  const p = m.probe;
  if (p !== null) {
    need(ISO.test(p?.at ?? ''), 'probe.at must be an ISO UTC time ending in Z');
    need(isUrl(p?.url, ['https:', 'wss:']), 'probe.url must be https or wss');
    need(Number.isInteger(p?.status), 'probe.status must be an HTTP status');
    need(typeof p?.content_type === 'string', 'probe.content_type must be a string');
    need(Number.isInteger(p?.bytes) && p.bytes >= 0, 'probe.bytes must be a byte count');
    need(Array.isArray(p?.sample_fields) && p.sample_fields.every(str), 'probe.sample_fields must be a list of field paths');
  }

  need(STATUS.includes(m.status), `status must be one of ${STATUS.join(', ')}`);
  need(typeof m.notes === 'string', 'notes must be a string');
  if (m.status === 'verified') {
    need(a.auth === 'none', 'verified means answered today with no login; a keyed source is needs-key');
    need(p !== null && p.status >= 200 && p.status < 300, 'verified needs a probe that returned 2xx');
    need(['allowed', 'none'].includes(r.verdict) || apiExcepted(m, r), 'verified needs robots.txt to allow it (or no robots.txt), unless it is a documented API that only the group for every crawler (*) refuses');
  }
  if (m.status === 'needs-key') need(a.auth !== 'none', 'needs-key means access.auth is not none');
  if (m.status === 'blocked') {
    need(str(m.notes), 'a blocked source says why in notes');
    // The wording of terms never blocks (2026-12-15 20:55Z): robots.txt, a usage preference or the servers' refusal must.
    need(r.verdict === 'disallowed' || BLOCK_REASON.test(`${m.notes ?? ''} ${r.note ?? ''}`), 'blocked needs a reason other than the wording of terms: robots.txt, a usage preference (Content-Signal, Content-Usage), or a refusal by its servers (a 401 or 403, a reset, a challenge, a login wall)');
  }
  if (r.verdict === 'disallowed') need(m.status === 'blocked' || m.status === 'dead' || apiExcepted(m, r), 'robots.txt disallows it, so status must be blocked (the exception: a documented API that only the group for every crawler (*) refuses; a group naming ShortstopBot, a usage preference or the three-makers rule refuses it too)');

  need(!URL_SECRET.test(raw), 'a credential is written into a URL: use a {VARIABLE_NAME} placeholder');
  need(!BEARER.test(raw), 'a bearer token is written into the file');
  need(!/[a-z0-9._%+-]+:[^@\s/"]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(raw.replace(/"[^"]*mailto:[^"]*"/g, '')), 'a user:password@host URL is written into the file');
  return e;
}

// ---- callable endpoints ----
// An endpoint with `params` can be read through Shortstop. Every {placeholder} in its URL is either a
// declared, typed parameter or the name of a key in access.env. Nothing else reaches a URL.
const placeholders = (url) => [...url.matchAll(/\{([^{}]+)\}/g)].map((x) => x[1]);
function paramProblems(ep, env) {
  const out = [];
  const params = ep.params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return ['params must be an object (empty when the URL takes none)'];
  for (const [name, p] of Object.entries(params)) {
    if (!PARAM_NAME.test(name)) out.push(`param "${name}" has a bad name`);
    if (!p || typeof p !== 'object') { out.push(`param "${name}" must be an object`); continue; }
    if (!PARAM_TYPES.includes(p.type)) out.push(`param "${name}" type must be one of ${PARAM_TYPES.join(', ')}`);
    if (p.type === 'enum' && !(Array.isArray(p.values) && p.values.length > 0 && p.values.length <= 200 && p.values.every((v) => typeof v === 'string' && v.length <= 80))) out.push(`param "${name}" needs values`);
    if (p.type === 'date' && p.format !== undefined && !DATE_FORMATS.includes(p.format)) out.push(`param "${name}" format must be one of ${DATE_FORMATS.join(', ')}`);
    if (p.about !== undefined && typeof p.about !== 'string') out.push(`param "${name}" about must be a string`);
    if (p.example === undefined) out.push(`param "${name}" needs an example`);
    else if (PARAM_TYPES.includes(p.type) && paramValue(p, p.example) === null) out.push(`param "${name}" example does not pass its own type`);
    if (p.default !== undefined && PARAM_TYPES.includes(p.type) && paramValue(p, p.default) === null) out.push(`param "${name}" default does not pass its own type`);
  }
  for (const name of placeholders(ep.url ?? '')) {
    if (!(name in params) && !env.includes(name)) out.push(`URL placeholder {${name}} is neither a declared param nor a key in access.env`);
  }
  for (const name of Object.keys(params)) {
    if (!placeholders(ep.url ?? '').includes(name)) out.push(`param "${name}" is not in the URL`);
  }
  // The reader reads only hosts fixed in the manifest: a host may take a value only from a fixed list (an enum).
  const host = (ep.url ?? '').replace(/^[a-z]+:\/\//i, '').split(/[/?#]/)[0];
  for (const name of placeholders(host)) {
    if (!(name in params) || params[name]?.type !== 'enum') out.push(`the host takes {${name}}, which is not an enum: the reader reads only fixed hosts`);
  }
  return out;
}
/** A caller's value as it goes into the URL, or null when it does not pass the parameter's type. */
export function paramValue(p, raw) {
  const v = String(raw ?? '').trim();
  if (v.length === 0 || v.length > 120) return null;
  if (p.type === 'int') return /^\d{1,15}$/.test(v) ? v : null;
  if (p.type === 'year') return /^(18|19|20)\d{2}$/.test(v) ? v : null;
  if (p.type === 'slug') return /^[A-Za-z0-9][A-Za-z0-9._~-]{0,79}$/.test(v) ? v : null;
  if (p.type === 'enum') return Array.isArray(p.values) && p.values.includes(v) ? encodeURIComponent(v) : null;
  if (p.type === 'text') return /^[\p{L}\p{N} .,'&+:_-]{1,100}$/u.test(v) ? encodeURIComponent(v) : null;
  if (p.type === 'date') {
    const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    if (!d || Number.isNaN(Date.parse(`${v}T00:00:00Z`)) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) return null;
    const [, Y, M, D] = d;
    return (p.format ?? 'YYYY-MM-DD').replace('YYYY', Y).replace('MM', M).replace('DD', D);
  }
  return null;
}
/** The URL for one call, or the reason it cannot be made. Keys come from `secrets`, never from the caller. */
export function callUrl(m, endpointName, given = {}, secrets = {}) {
  const ep = (m.endpoints ?? []).find((e) => e.name === endpointName && e.params !== undefined);
  if (!ep) return { error: `no callable endpoint "${endpointName}": ${(m.endpoints ?? []).filter((e) => e.params !== undefined).map((e) => e.name).join(', ') || 'this source has none'}` };
  for (const name of Object.keys(given)) if (!(name in ep.params)) return { error: `unknown parameter "${name}": ${Object.keys(ep.params).join(', ') || 'this endpoint takes none'}` };
  let url = ep.url;
  for (const name of placeholders(ep.url)) {
    let value;
    if (name in ep.params) {
      const p = ep.params[name];
      const raw = given[name] ?? p.default;
      if (raw === undefined) return { error: `missing parameter "${name}" (${p.type}${p.type === 'enum' ? `: ${p.values.join(', ')}` : ''}), for example ${p.example}` };
      value = paramValue(p, raw);
      if (value === null) return { error: `parameter "${name}" must be ${p.type === 'enum' ? `one of ${p.values.join(', ')}` : p.type === 'date' ? 'a date as YYYY-MM-DD' : `a ${p.type}`}, for example ${p.example}` };
    } else {
      value = secrets[name];
      if (!value) return { error: `this source needs the key ${name}, which this deployment does not have` };
      value = encodeURIComponent(value);
    }
    url = url.split(`{${name}}`).join(value);
  }
  return { url, endpoint: ep };
}
/** The outline of a JSON value: keys, types and array lengths, to a depth. What an agent needs to ask for a part. */
export function shape(v, depth = 3) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return v.length === 0 ? '[]' : depth <= 0 ? `[${v.length} items]` : [`${v.length} items, each like`, shape(v[0], depth - 1)];
  if (typeof v === 'object') {
    if (depth <= 0) return `{${Object.keys(v).length} keys}`;
    const out = {};
    for (const [k, x] of Object.entries(v).slice(0, 40)) out[k] = shape(x, depth - 1);
    if (Object.keys(v).length > 40) out['...'] = `${Object.keys(v).length - 40} more keys`;
    return out;
  }
  return typeof v === 'string' && v.length > 40 ? `string(${v.length})` : v;
}
async function call(id, endpointName, pairs) {
  const it = (await load()).find((x) => x.m?.id === id);
  if (!it) { console.error(`no source "${id}"`); return 2; }
  const given = Object.fromEntries(pairs.map((p) => { const i = p.indexOf('='); return [p.slice(0, i), p.slice(i + 1)]; }));
  const r = callUrl(it.m, endpointName, given);
  if (r.error) { console.error(r.error); return 2; }
  if (r.url.startsWith('wss:')) { console.error('a stream is not read with call'); return 2; }
  const robots = await robotsVerdict(r.url);
  const excepted = apiExcepted(it.m, robots);
  // RFC 9309: a robots.txt that cannot be read (server or network error) means complete disallow, as in the Worker.
  const robotsNo = robots.verdict === 'disallowed' || robots.verdict === 'unreachable';
  console.log(`robots: ${robots.verdict} (${robots.note})${excepted ? '; a documented API refused only by the group for every crawler, so its own documentation decides' : ''}`);
  if (robotsNo && !excepted) { console.error(robots.verdict === 'unreachable' ? 'robots.txt could not be read, which RFC 9309 reads as disallow: not read' : 'robots.txt disallows this path: not read'); return 1; }
  if (robots.visit_now === false) { console.error(`outside the hours the host allows visits (${robots.visit_time} UTC): not read`); return 1; }
  let res, body;
  try {
    res = await fetch(r.url, { headers: { 'user-agent': UA, accept: '*/*' }, redirect: 'follow', signal: AbortSignal.timeout(25000) });
    body = await res.text();
  } catch (err) { console.error(`fetch failed: ${err.cause?.code ?? err.name}`); return 1; }
  const type = (res.headers.get('content-type') ?? '').split(';')[0];
  console.log(`${res.status} ${type} ${body.length} bytes  cache-control: ${res.headers.get('cache-control') ?? '-'}  age: ${res.headers.get('age') ?? '-'}`);
  const refused = headerRefuses(res);
  if (refused) { console.error(`the response refuses this use: ${refused}`); return 1; }
  console.log(`url: ${r.url.replace(/([?&](?:api_?key|key|token|access_token|secret)=)[^&]+/gi, '$1...')}`);
  if (type.includes('json')) {
    try { console.log(JSON.stringify(shape(JSON.parse(body)), null, 1).slice(0, 6000)); } catch { console.log('body is not JSON'); }
  } else console.log(body.slice(0, 1500));
  return res.status >= 200 && res.status < 300 ? 0 : 1;
}

// ---- robots.txt (RFC 9309) ----
function parseRobots(text) {
  const groups = [];
  let cur = null, lastWasAgent = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const i = line.indexOf(':');
    if (!line || i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase(), v = line.slice(i + 1).trim();
    if (k === 'user-agent') {
      if (!lastWasAgent) { cur = { agents: [], rules: [], pace: {}, signals: [] }; groups.push(cur); }
      cur.agents.push(v.toLowerCase());
      lastWasAgent = true;
    } else if ((k === 'allow' || k === 'disallow') && cur) {
      cur.rules.push({ allow: k === 'allow', pattern: v });
      lastWasAgent = false;
    } else if (['crawl-delay', 'request-rate', 'visit-time'].includes(k) && cur) {
      // Not in RFC 9309, but a site that writes them means them.
      cur.pace[k] = v;
      lastWasAgent = false;
    } else if (k === 'content-signal' || k === 'content-usage') {
      // What the content may be used for (Content Signals; the IETF AI-preferences draft). Written above
      // every group, it is taken to speak to every reader.
      if (!cur) { cur = { agents: ['*'], rules: [], pace: {}, signals: [] }; groups.push(cur); }
      const path = /^([/*]\S*)\s+(.*)$/.exec(v);
      cur.signals.push({ pattern: path ? path[1] : '', prefs: parsePrefs(path ? path[2] : v) });
      lastWasAgent = false;
    } else lastWasAgent = false;
  }
  return groups;
}
/** "search=yes, ai-train=no" or "train-ai=n" as { search: true, 'ai-train': false }. Unknown values are left out. */
export function parsePrefs(text) {
  const prefs = {};
  for (const part of String(text ?? '').split(',')) {
    const m = /^\s*([a-z0-9_.*-]+)\s*=\s*([^;\s]+)/i.exec(part);
    if (!m) continue;
    const v = m[2].toLowerCase();
    if (['y', 'yes', 'true', '?1'].includes(v)) prefs[m[1].toLowerCase()] ??= true;
    else if (['n', 'no', 'false', '?0'].includes(v)) prefs[m[1].toLowerCase()] = false;
  }
  return prefs;
}
/**
 * Does a stated preference refuse this reader? It reads one response to answer one question: content as
 * input to an AI answer. It does not train on anything, so a line about training says nothing about it.
 * A source that says yes to AI input has answered. One that says no to it, or says no to search or to
 * bots and is silent on AI input, has refused.
 */
export function prefsRefuse(prefs) {
  const input = prefs['ai-input'] ?? prefs['ai-use'] ?? prefs['ai-output'];
  if (input !== undefined) return input ? null : 'AI input';
  const no = Object.keys(prefs).find((k) => prefs[k] === false && !k.includes('train'));
  return no ?? null;
}
const prefsText = (prefs) => Object.entries(prefs).map(([k, v]) => `${k}=${v ? 'yes' : 'no'}`).join(', ');
/** The usage preferences robots.txt states for a path: the longest matching rule, a "no" winning a tie. */
export function robotsSignals(text, path, agent = AGENT) {
  const groups = parseRobots(text), a = agent.toLowerCase();
  const own = groups.filter((g) => g.agents.includes(a));
  const rules = (own.length ? own : groups.filter((g) => g.agents.includes('*'))).flatMap((g) => g.signals)
    .filter((r) => r.pattern === '' || patternRegex(r.pattern).test(path));
  if (!rules.length) return { prefs: {}, text: '', refuses: null };
  const longest = Math.max(...rules.map((r) => r.pattern.length));
  const prefs = {};
  for (const r of rules.filter((x) => x.pattern.length === longest)) {
    for (const [k, v] of Object.entries(r.prefs)) prefs[k] = prefs[k] === false ? false : v;
  }
  return { prefs, text: prefsText(prefs), refuses: prefsRefuse(prefs) };
}
function patternRegex(p) {
  const anchored = p.endsWith('$');
  const body = (anchored ? p.slice(0, -1) : p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`);
}
export function robotsAllows(text, path, agent = AGENT) {
  const groups = parseRobots(text), a = agent.toLowerCase();
  const own = groups.filter((g) => g.agents.includes(a));
  const rules = (own.length ? own : groups.filter((g) => g.agents.includes('*'))).flatMap((g) => g.rules).filter((r) => r.pattern);
  let best = null;
  for (const r of rules) {
    if (!patternRegex(r.pattern).test(path)) continue;
    if (!best || r.pattern.length > best.pattern.length || (r.pattern.length === best.pattern.length && r.allow)) best = r;
  }
  return { allowed: !best || best.allow, rule: best ? `${best.allow ? 'Allow' : 'Disallow'}: ${best.pattern}` : 'no rule matches', group: own.length ? agent : '*', ...robotsPace(text, agent) };
}
// The agents that fetch a page for a person's question in an AI assistant, by maker. A file that refuses them by name
// for a path across three or more makers refuses this kind of reader, and so ShortstopBot, though it is not named
// (AGENTS.md, 2026-12-15). One or two makers named is about those makers.
const FETCHER_MAKERS = { 'chatgpt-user': 'OpenAI', 'claude-user': 'Anthropic', 'claude-web': 'Anthropic', 'perplexity-user': 'Perplexity',
  'mistralai-user': 'Mistral', 'duckassistbot': 'DuckDuckGo', 'meta-externalfetcher': 'Meta', 'amzn-user': 'Amazon',
  'gemini-deep-research': 'Google', 'googleagent-mariner': 'Google', 'google-notebooklm': 'Google' };
export function fetcherMakersRefusing(text, path) {
  const makers = new Set();
  for (const [agent, maker] of Object.entries(FETCHER_MAKERS)) {
    const r = robotsAllows(text, path, agent);
    if (r.group !== '*' && !r.allowed) makers.add(maker);
  }
  return [...makers];
}
/** What the file asks of a reader's pace: seconds between requests, and the UTC hours it may visit. */
export function robotsPace(text, agent = AGENT) {
  const groups = parseRobots(text), a = agent.toLowerCase();
  const own = groups.filter((g) => g.agents.includes(a));
  const pace = Object.assign({}, ...(own.length ? own : groups.filter((g) => g.agents.includes('*'))).map((g) => g.pace));
  let delay = null;
  const cd = Number.parseFloat(pace['crawl-delay']);
  if (Number.isFinite(cd) && cd > 0) delay = cd;
  // Request-rate: <requests>/<seconds>, optionally with a unit, e.g. 1/5 or 1/10s or 6/1m.
  const rr = /^(\d+)\s*\/\s*(\d+)\s*([smh]?)/i.exec(pace['request-rate'] ?? '');
  if (rr && Number(rr[1]) > 0) {
    const per = Number(rr[2]) * ({ m: 60, h: 3600 }[rr[3].toLowerCase()] ?? 1) / Number(rr[1]);
    if (per > (delay ?? 0)) delay = per;
  }
  const vt = /^(\d{2})(\d{2})\s*-\s*(\d{2})(\d{2})/.exec(pace['visit-time'] ?? '');
  const visit = vt ? { from: Number(vt[1]) * 60 + Number(vt[2]), to: Number(vt[3]) * 60 + Number(vt[4]), text: pace['visit-time'] } : null;
  return { delay, visit };
}
const inVisitTime = (visit, now = new Date()) => {
  if (!visit) return true;
  const m = now.getUTCHours() * 60 + now.getUTCMinutes();
  return visit.from <= visit.to ? m >= visit.from && m <= visit.to : m >= visit.from || m <= visit.to;
};
const robotsFiles = new Map();
/** One read of a host's robots.txt per run, however many of its URLs are checked. */
function robotsFile(origin) {
  if (!robotsFiles.has(origin)) {
    robotsFiles.set(origin, (async () => {
      try {
        const res = await fetch(`${origin}/robots.txt`, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(15000) });
        // The body is read here too: a broken encoding is a failed read, not a crash.
        return { status: res.status, text: await res.text() };
      } catch (err) {
        return { error: String(err.cause?.code ?? err.name ?? err.message) };
      }
    })());
  }
  return robotsFiles.get(origin);
}
/**
 * Whether a robots refusal is aimed at this reader (a group naming ShortstopBot, a usage preference that refuses
 * AI input, search or bots, or the three-makers rule) rather than at every crawler. Only a refusal aimed at every
 * crawler leaves a documented API readable. A stored record carries no flag, so its note decides: robotsVerdict
 * writes "(group *)" for the group every crawler reads.
 */
export function refusalAimed(robots) {
  if (typeof robots?.aimed === 'boolean') return robots.aimed;
  const note = robots?.note ?? '';
  return !/\(group \*\)/.test(note) || /refuses by name the agents|so not read/.test(note);
}
/** A documented API refused only by the group for every crawler: its own documentation decides. */
export const apiExcepted = (m, robots) => m.access?.basis === 'documented-api' && robots?.verdict === 'disallowed' && !refusalAimed(robots);
export async function robotsVerdict(target) {
  const u = new URL(target.replace(/^wss:/, 'https:'));
  const url = `${u.origin}/robots.txt`;
  const file = await robotsFile(u.origin);
  if (file.error) return { url, verdict: 'unreachable', note: file.error };
  if (file.status >= 500) return { url, verdict: 'unreachable', note: `HTTP ${file.status}` };
  if (file.status >= 400) return { url, verdict: 'none', note: `HTTP ${file.status}` };
  // A file of usage-preference lines alone still speaks (as in the Worker's reader): only a body with no directive at all,
  // such as a page served for every address, is no file.
  if (!/^\s*(user-agent|allow|disallow|sitemap|content-signal|content-usage)\s*:/im.test(file.text)) return { url, verdict: 'none', note: 'no rules in the file served' };
  const r = robotsAllows(file.text, u.pathname + u.search);
  // Read on a disallowed path too: a documented API is excepted only from a refusal aimed at every crawler.
  const s = robotsSignals(file.text, u.pathname + u.search);
  const makers = fetcherMakersRefusing(file.text, u.pathname + u.search);
  const aiNo = makers.length >= 3;
  const aimed = (!r.allowed && r.group !== '*') || Boolean(s.refuses) || aiNo;
  const asks = [r.delay ? `asks ${r.delay} s between requests` : '', r.visit ? `visits only ${r.visit.text} UTC` : ''].filter(Boolean).join(', ');
  const says = s.text ? `; usage: ${s.text}${s.refuses ? ` (no to ${s.refuses}, so not read)` : ''}` : '';
  return {
    url, verdict: r.allowed && !s.refuses && !aiNo ? 'allowed' : 'disallowed', aimed,
    note: `${r.rule} (group ${r.group})${asks ? `; ${asks}` : ''}${says}${aiNo ? `; refuses by name the agents that fetch for a person's AI question from ${makers.length} makers (${makers.join(', ')}), so this reader too` : ''}`,
    ...(r.delay ? { crawl_delay_s: r.delay } : {}), ...(r.visit ? { visit_time: r.visit.text, visit_now: inVisitTime(r.visit) } : {}),
    ...(s.text ? { signals: s.text } : {}),
  };
}
/** The same preferences sent as a response header (Content-Usage, Content-Signal): what refuses this reader, or null. */
function headerRefuses(res) {
  for (const name of ['content-usage', 'content-signal']) {
    const no = prefsRefuse(parsePrefs(res.headers.get(name)));
    if (no) return `${name}: ${res.headers.get(name)} (no to ${no})`;
  }
  return null;
}

// ---- probe ----
function hasPath(value, path) {
  let nodes = [value];
  for (const part of path.split('.')) {
    const many = part.endsWith('[]'), key = many ? part.slice(0, -2) : part;
    const next = [];
    for (const n of nodes) {
      if (n === null || typeof n !== 'object') continue;
      const v = key === '' ? n : n[key];
      if (v === undefined) continue;
      if (many) { if (Array.isArray(v)) next.push(...v.slice(0, 50)); } else next.push(v);
    }
    if (!next.length) return false;
    nodes = next;
  }
  return true;
}
async function probeOne({ m, rel }) {
  const p = m.probe;
  if (!p) return { id: m.id, rel, ok: null, note: 'no probe recorded' };
  if (p.url.startsWith('wss:')) return { id: m.id, rel, ok: null, note: 'stream: not probed over HTTP' };
  const robots = await robotsVerdict(p.url);
  const wait = robots.crawl_delay_s ?? 0;
  if ((robots.verdict === 'disallowed' || robots.verdict === 'unreachable') && !apiExcepted(m, robots)) {
    return { id: m.id, rel, ok: false, wait, note: robots.verdict === 'unreachable' ? `robots.txt could not be read (${robots.note}), which RFC 9309 reads as disallow` : `robots.txt disallows: ${robots.note}` };
  }
  if (robots.visit_now === false) return { id: m.id, rel, ok: null, wait, note: `outside the hours the host allows visits (${robots.visit_time} UTC)` };
  let res, body;
  try {
    res = await fetch(p.url, { headers: { 'user-agent': UA, accept: '*/*' }, redirect: 'follow', signal: AbortSignal.timeout(25000) });
    body = await res.text();
  } catch (err) {
    return { id: m.id, rel, ok: false, wait, note: `fetch failed: ${err.cause?.code ?? err.name}` };
  }
  const type = (res.headers.get('content-type') ?? '').split(';')[0];
  const refused = headerRefuses(res);
  if (refused) return { id: m.id, rel, ok: false, status: res.status, wait, note: `the response refuses this use: ${refused}` };
  if (m.access.auth !== 'none') {
    return { id: m.id, rel, ok: res.status === p.status, status: res.status, wait, note: res.status === p.status ? `needs a login, answered ${res.status} as recorded` : `recorded ${p.status}, got ${res.status}` };
  }
  if (res.status < 200 || res.status >= 300) return { id: m.id, rel, ok: false, status: res.status, wait, note: `HTTP ${res.status}` };
  const missing = [];
  if (type.includes('json') && p.sample_fields.length) {
    let json;
    try { json = JSON.parse(body); } catch { return { id: m.id, rel, ok: false, status: res.status, wait, note: 'body is not JSON' }; }
    for (const f of p.sample_fields) if (!hasPath(json, f)) missing.push(f);
  } else {
    for (const f of p.sample_fields) if (!body.includes(f.split('.').pop().replace('[]', ''))) missing.push(f);
  }
  return { id: m.id, rel, ok: missing.length === 0, status: res.status, bytes: body.length, type, wait, note: missing.length ? `fields missing: ${missing.join(', ')}` : 'ok' };
}
async function probeAll(filter) {
  const items = (await load()).filter((x) => x.m && (!filter || x.m.id === filter || x.cat === filter));
  const byHost = new Map();
  for (const it of items) {
    const host = it.m.probe ? new URL(it.m.probe.url.replace(/^wss:/, 'https:')).host : '-';
    (byHost.get(host) ?? byHost.set(host, []).get(host)).push(it);
  }
  const results = [];
  const queues = [...byHost.values()];
  // One host at a time per queue, eight hosts at once. Between two requests to one host: a second,
  // or longer when its robots.txt asks for longer.
  await Promise.all(Array.from({ length: Math.min(8, queues.length) }, async () => {
    for (let q; (q = queues.pop());) {
      for (const [i, it] of q.entries()) {
        const r = await probeOne(it);
        results.push(r);
        if (i < q.length - 1) await new Promise((done) => setTimeout(done, Math.max(1, r.wait ?? 0) * 1000));
      }
    }
  }));
  results.sort((a, b) => a.rel.localeCompare(b.rel));
  for (const r of results) console.log(`${r.ok === true ? 'PASS' : r.ok === false ? 'FAIL' : 'SKIP'}  ${r.rel}  ${r.note}`);
  const fail = results.filter((r) => r.ok === false).length;
  console.log(`\n${results.filter((r) => r.ok === true).length} pass, ${fail} fail, ${results.filter((r) => r.ok === null).length} skipped`);
  return fail;
}

// ---- index ----
async function buildIndex() {
  const items = (await load()).filter((x) => x.m);
  const count = (key) => items.reduce((acc, x) => { const k = key(x); acc[k] = (acc[k] ?? 0) + 1; return acc; }, {});
  const coverage = {};
  for (const { m } of items) {
    if (!['verified', 'needs-key'].includes(m.status)) continue;
    for (const s of m.covers.sports) for (const d of m.covers.data) ((coverage[s] ??= {})[d] ??= []).push(m.id);
  }
  const index = {
    counts: { total: items.length, byStatus: count((x) => x.m.status), byCategory: count((x) => x.cat), byTier: count((x) => x.m.tier) },
    coverage,
    sources: items.map(({ m, cat }) => ({
      id: m.id, category: cat, name: m.name, operator: m.operator, homepage: m.homepage, tier: m.tier, kind: m.kind,
      status: m.status, sports: m.covers.sports, competitions: m.covers.competitions, data: m.covers.data,
      auth: m.access.auth, cost: m.access.cost, latency_s: m.freshness.latency_s, robots: m.robots.verdict,
      public_display: m.terms.public_display, checked: m.probe?.at?.slice(0, 10) ?? m.terms.checked,
      basis: m.access.basis ?? null,
      callable: m.endpoints.filter((ep) => ep.params !== undefined).length,
    })),
  };
  const text = `${JSON.stringify(index, null, 1)}\n`;
  await writeFile(join(DIR, 'index.json'), text);
  await mkdir(join(ROOT, 'site', 'data'), { recursive: true });
  await writeFile(join(ROOT, 'site', 'data', 'sources.json'), text);
  // What the server reads: usable sources only, with the endpoints it may call and what each asks of a reader.
  const registry = {
    built: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    sources: items.filter(({ m }) => ['verified', 'needs-key'].includes(m.status)).map(({ m, cat }) => ({
      id: m.id, category: cat, name: m.name, operator: m.operator, homepage: m.homepage, docs: m.docs, tier: m.tier, kind: m.kind,
      status: m.status, sports: m.covers.sports, competitions: m.covers.competitions, data: m.covers.data,
      auth: m.access.auth, env: m.access.env, basis: m.access.basis ?? null, limits: m.access.limits,
      latency_s: m.freshness.latency_s, crawl_delay_s: m.robots.crawl_delay_s ?? null,
      attribution: m.terms.attribution,
      endpoints: m.endpoints.filter((ep) => ep.params !== undefined).map((ep) => ({ name: ep.name, url: ep.url, format: ep.format, about: ep.about ?? '', cadence_s: ep.cadence_s ?? null, params: ep.params })),
    })),
  };
  await writeFile(join(ROOT, 'site', 'data', 'registry.json'), `${JSON.stringify(registry)}\n`);
  console.log(`${items.length} sources: ${Object.entries(index.counts.byStatus).map(([k, v]) => `${v} ${k}`).join(', ')}`);
}

// ---- env ----
// .env.example holds names only. Every name comes from a manifest's access.env.
async function buildEnv() {
  // A source that refuses the bot, or is gone, asks for no key.
  const items = (await load()).filter((x) => x.m && x.m.access.env.length > 0 && !['blocked', 'dead'].includes(x.m.status));
  const order = ['free', 'free-tier', 'paid', 'unknown'];
  const title = { free: 'Free with an account', 'free-tier': 'Free up to a limit', paid: 'Paid', unknown: 'Cost not known' };
  const vars = new Map();
  for (const { m } of items) {
    for (const name of m.access.env) {
      const v = vars.get(name) ?? { name, cost: m.access.cost, sources: [] };
      if (order.indexOf(m.access.cost) < order.indexOf(v.cost)) v.cost = m.access.cost;
      v.sources.push(`${m.name} (${m.status}) ${m.access.signup ?? m.docs ?? m.homepage}`);
      vars.set(name, v);
    }
  }
  const lines = [
    '# Names only. Copy nothing from here: set each value with `scripts/secret.sh set NAME`,',
    '# which asks for it without echoing and writes .env (mode 600, never committed).',
    '# Written by `node scripts/sources.mjs env` from the manifests under sources/.',
    '',
    '# Deploy only. Never sent to the Worker (`scripts/secret.sh push` skips every CLOUDFLARE_* name).',
    'CLOUDFLARE_API_TOKEN=',
    'CLOUDFLARE_ACCOUNT_ID=',
    '',
    "# ---- The Worker's own ----",
    '',
    '# The Ed25519 key ShortstopBot signs its requests with (Web Bot Auth). Made by `node scripts/botkey.mjs new`,',
    '# never typed; then `scripts/secret.sh push BOT_SIGNING_JWK`.',
    'BOT_SIGNING_JWK=',
    '',
    '# TOKEN_MAC_KEY signs sign-in tokens. `scripts/deploy.sh` makes it once, straight into the Worker, and it is kept in',
    '# no file: never set it here (`scripts/secret.sh` refuses it). Losing it only signs every connected app out.',
  ];
  for (const cost of order) {
    const group = [...vars.values()].filter((v) => v.cost === cost).sort((a, b) => a.name.localeCompare(b.name));
    if (!group.length) continue;
    lines.push('', `# ---- ${title[cost]} ----`);
    for (const v of group) {
      lines.push('');
      for (const s of v.sources.sort()) lines.push(`# ${s}`);
      lines.push(`${v.name}=`);
    }
  }
  await writeFile(join(ROOT, '.env.example'), `${lines.join('\n')}\n`);
  console.log(`${vars.size} names from ${items.length} sources`);
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'validate') {
    const items = await load();
    const ids = new Map();
    let bad = 0;
    for (const it of items) {
      const errs = it.parseError ? [`not valid JSON: ${it.parseError}`] : validate(it.m, it.rel, it.cat, it.raw);
      if (it.m?.id) {
        if (ids.has(it.m.id)) errs.push(`id is also used by ${ids.get(it.m.id)}`);
        else ids.set(it.m.id, it.rel);
      }
      if (errs.length && (!arg || it.cat === arg || it.m?.id === arg)) { bad++; console.log(`FAIL ${it.rel}\n  - ${errs.join('\n  - ')}`); }
    }
    console.log(`${items.length} manifests, ${bad} failing${arg ? ` in ${arg}` : ''}`);
    process.exit(bad ? 1 : 0);
  } else if (cmd === 'robots' && arg) {
    console.log(JSON.stringify(await robotsVerdict(arg)));
  } else if (cmd === 'probe') {
    process.exit((await probeAll(arg)) ? 1 : 0);
  } else if (cmd === 'index') {
    await buildIndex();
  } else if (cmd === 'env') {
    await buildEnv();
  } else if (cmd === 'call' && arg && process.argv[4]) {
    process.exit(await call(arg, process.argv[4], process.argv.slice(5)));
  } else {
    console.error('usage: node scripts/sources.mjs validate [category|id] | robots <url> | probe [category|id] | index | env | call <id> <endpoint> [name=value ...]');
    process.exit(2);
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
