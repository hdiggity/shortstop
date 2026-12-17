// The front door. It only routes: every read of a source and every parse of what comes back
// happens in a Durable Object, so a request costs this Worker a few string checks. The same
// checks and objects are open to code inside the Worker, as data, in engine.ts.
//
// /mcp is the MCP server (mcp/protocol.ts speaking for mcp/server.ts). /api/ask, /api/sources and
// /api/source/ are three of its tools over plain GET, behind the same per-client limit. /mcp/server-card
// and the /.well-known/ documents tell programs what is here. Everything else is a static file.

import { adapters } from './adapters/index.ts';
import { handleAnalyticsConfig, handleAnalyticsEvent } from './analytics/browser.ts';
import type { BrowserAnalyticsEnv } from './analytics/browser.ts';
import { createUsageObserver } from './analytics/instrument.ts';
import type { AnalyticsExecutionContext, InstrumentationEnv } from './analytics/instrument.ts';
import { AI_CATALOG_PATH, API_CATALOG_PATH, SERVER_CARD_PATH, aiCatalog, apiCatalog, serverCard } from './discovery.ts';
import { chooseForm } from './display.ts';
import { cachePublic } from './edge-cache.ts';
import { FORMATS, ask, boardOf, roomOf } from './engine.ts';
import type { Env } from './engine.ts';
import { CACHE, SSE_HEADERS, badDate, badFormat, findGame, json, methodNotAllowed, notFound, slateDateOk, unavailable } from './http.ts';
import { fail, guardToolResult } from './mcp/answer.ts';
import { ODDS_OBJECT, PROFILES_OBJECT, personal } from './mcp/contracts.ts';
import type { Caller, DoNamespace, PersonalContext, ProfileEnv, Surface } from './mcp/contracts.ts';
import { clientTag, makeAdmit, readerTag } from './mcp/limit.ts';
import { handleMcp } from './mcp/protocol.ts';
import { readSportsSource } from './mcp/read.ts';
import { SERVER } from './mcp/server.ts';
import { findSportsSources } from './mcp/sources.ts';
import type { ErrorCode, McpEnv, Tool, ToolResult } from './mcp/types.ts';
import { handleProfileApi, isProfileApiPath } from './profile/api.ts';
import { dispatchConnectedAnalytics, profileAnalyticsEnv, withProfileAnalytics } from './profile/analytics.ts';
import { bearer, forget, gate, storeOp, surfaceOf, toolAdmit } from './profile/gate.ts';
import { handleOAuth, isOAuthPath } from './profile/oauth.ts';
import { loadRegistry } from './registry.ts';
import { handleOps } from './ops.ts';
import type { OpsEnv } from './ops.ts';
import { DIRECTORY_PATH, directory } from './sign.ts';
import { draw } from './viz/rule.ts';

export { Board } from './board.ts';
export { Reader } from './reader/reader.ts';
export { Room } from './room.ts';
export { Profiles } from './profile/store.ts';
export { OddsBook } from './odds/book.ts';
export type { Env } from './engine.ts';

/** The engine, MCP and profile bindings (wrangler.jsonc). Code that drives only the engine may leave the others out. */
export type WorkerEnv = Env & Partial<Omit<ProfileEnv, keyof Env>> & InstrumentationEnv & BrowserAnalyticsEnv & OpsEnv;

const GAME = /^\/api\/game\/([^/]+)(?:\/(events|stream))?$/;
const SOURCE_ONE = /^\/api\/sources\/([^/]+)$/;
const SOURCE_READ = /^\/api\/source\/([^/]+)\/([^/]+)$/;
const REGISTRY_AUTH_PATH = '/.well-known/mcp-registry-auth';
// The MCP Registry's proof of the domain (v=MCPv1; k=...; p=...): one line of printable ASCII, public by design.
const PROOF_LINE = /^v=MCPv1;[\x20-\x7e]{1,500}$/;
// Query names /api/source/{id}/{endpoint} keeps for itself. Any other name is the endpoint's own parameter; an
// endpoint parameter with one of these names is sent as params=<name>=<value>.
const READ_OPTIONS = new Set(['pick', 'offset', 'max_chars', 'params']);
const BUSY_S = 60;
// A tool's error code as an HTTP status, for the GET mirrors.
const STATUS: Record<ErrorCode, number> = {
  'bad-argument': 400,
  'no-match': 404,
  'not-covered': 404,
  refused: 403,
  'source-down': 502,
  busy: 503,
  'sign-in': 401,
};

/** What a request's log line holds: the route's pattern, never the path or query a client sent. */
interface Trace { route: string }

export default {
  async fetch(request: Request, env: WorkerEnv, execution?: AnalyticsExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const profileEnv = profileAnalyticsEnv(env, request, path.startsWith('/oauth/') ? 'oauth' : path.startsWith('/mcp') ? 'mcp' : 'api') as ProfileEnv;
    const now = (): number => Date.now();
    if (path === '/api/ops') return handleOps(request, env);
    if (path === '/api/analytics/config') return handleAnalyticsConfig(request, env);
    if (path === '/api/analytics/events') return handleAnalyticsEvent(request, env, execution);
    // protocol.ts writes the MCP endpoint's own log lines.
    if (path === '/mcp' || path === '/mcp/') {
      const auth = await gate(request, profileEnv, now);
      return auth.refusal ?? handleMcp(auth.request, SERVER, await contextOf(env, request, auth, execution));
    }
    // These handlers own their method and privacy rules, including POST; keep them before static routing and GET-only mirrors.
    if (isOAuthPath(path)) return handleOAuth(request, profileEnv, now);
    if (isProfileApiPath(path)) {
      const auth = await bearer(request, profileEnv, now);
      return auth.refusal ?? handleProfileApi(request, profileEnv, auth.caller, now, forget);
    }
    // Static files are served before this Worker runs. What is left outside these is a missing page.
    const documents = path.startsWith('/mcp/') || path.startsWith('/.well-known/');
    if (!documents && !path.startsWith('/api/')) return env.ASSETS.fetch(request);

    const started = Date.now();
    const trace: Trace = { route: 'other' };
    const res = await answer(request, url, env, documents, trace, execution);
    console.log(JSON.stringify({ http: request.method === 'HEAD' ? 'HEAD' : request.method === 'GET' ? 'GET' : 'other', route: trace.route, status: res.status, ms: Date.now() - started }));
    return res;
  },
};

async function answer(request: Request, url: URL, env: WorkerEnv, documents: boolean, trace: Trace, execution?: AnalyticsExecutionContext): Promise<Response> {
  if (documents) return discovery(request, url.pathname, env, trace);
  if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed();
  const head = request.method === 'HEAD';
  try {
    const res = await route(request, url, env, head, trace, execution);
    if (!head) return res;
    await res.body?.cancel();
    return new Response(null, { status: res.status, headers: res.headers });
  } catch (err) {
    // A Durable Object could not be reached or failed. The reason goes to the log, never into the answer.
    console.error('route failed:', err instanceof Error ? err.message : 'unknown error');
    return unavailable();
  }
}

async function route(request: Request, url: URL, env: WorkerEnv, head: boolean, trace: Trace, execution?: AnalyticsExecutionContext): Promise<Response> {
  const path = url.pathname;
  if (path === '/api/ask') {
    trace.route = path;
    const auth = await bearer(request, env as ProfileEnv, () => Date.now());
    if (auth.refusal) return auth.refusal;
    return mirror(SERVER.tools[0], { question: query(url, 'q'), timezone: query(url, 'tz') }, request, env, auth.caller, execution);
  }
  if (path === '/api/sources') {
    trace.route = path;
    return mirror(findSportsSources, {
      sport: query(url, 'sport'),
      data: query(url, 'data'),
      competition: query(url, 'competition'),
      query: query(url, 'query'),
      include_unusable: boolean(query(url, 'unusable')),
      limit: integer(query(url, 'limit')),
    }, request, env, null, execution);
  }
  const one = SOURCE_ONE.exec(path);
  if (one) {
    trace.route = '/api/sources/{id}';
    return mirror(findSportsSources, { source: segment(one[1]) }, request, env, null, execution);
  }
  const read = SOURCE_READ.exec(path);
  if (read) {
    trace.route = '/api/source/{id}/{endpoint}';
    return mirror(readSportsSource, readArgsOf(url, segment(read[1]), segment(read[2])), request, env, null, execution);
  }

  if (path === '/api/health') {
    trace.route = path;
    const refusal = await engineAdmission(request, env, 'health');
    if (refusal) return refusal;
    const res = await boardOf(env).fetch('https://board/health');
    if (!res.ok) return res;
    return json({ ...await res.json() as Record<string, unknown>, profiles: await profilesHealth(env, Date.now()) }, CACHE.none);
  }
  if (path === '/api/board') {
    trace.route = path;
    const refusal = await engineAdmission(request, env, 'board');
    if (refusal) return refusal;
    const date = url.searchParams.get('date');
    const board = boardOf(env);
    if (date !== null && !slateDateOk(date, Date.now())) return badDate();
    return cachePublic(request, () => board.fetch(date === null ? 'https://board/slate' : `https://board/slate?date=${date}`));
  }

  const [, key, view = 'state'] = GAME.exec(path) ?? [];
  if (key !== undefined) trace.route = view === 'state' ? '/api/game/{key}' : `/api/game/{key}/${view}`;
  // A key is taken only when its shape, adapter, league and id all check out, and the board has listed it.
  // Anything else stops here: no room is made for it and no source is asked about it.
  if (key === undefined || !findGame(key, adapters)) return notFound();
  const format = view === 'state' ? url.searchParams.get('format') : null;
  if (format !== null && !FORMATS.has(format)) return badFormat();
  const refusal = await engineAdmission(request, env, view, view === 'stream' && !head ? 5 : 1);
  if (refusal) return refusal;

  // A HEAD request must not hold a stream open.
  if (view === 'stream' && head) return await roomOf(env, key) ? new Response(null, { headers: SSE_HEADERS }) : notFound();
  if (view === 'stream') return ask(env, key, 'stream', undefined, await clientTag(request));
  return cachePublic(request, () => ask(env, key, view === 'events' ? 'events' : 'state', format ?? undefined));
}

/** The same plain context over MCP and HTTP; spreads inside ask_sports retain the whole personal layer. */
async function contextOf(env: WorkerEnv, request: Request, auth?: { caller: Caller | null; surface?: Surface }, execution?: AnalyticsExecutionContext): Promise<PersonalContext> {
  const mcpEnv = env as McpEnv;
  const now = (): number => Date.now();
  const caller = auth?.caller ?? null;
  const surface = auth?.surface ?? surfaceOf(undefined, request, 'api');
  const base = personal({ env: mcpEnv, now, registry: () => loadRegistry(mcpEnv), admit: toolAdmit(env as ProfileEnv, request, now), client: await readerTag(request) });
  return {
    ...base, caller, surface,
    onUsage: createUsageObserver({ env, request, surface, execution, caller,
      connected: (event, info) => dispatchConnectedAnalytics(env, event, info) }),
    choose: (req) => chooseForm(req, caller?.prefs ?? null, surface),
    draw,
    profiles: env.PROFILES ? withProfileAnalytics(env.PROFILES.getByName(PROFILES_OBJECT), request, env, surface.route) : base.profiles,
    odds: env.ODDS?.getByName(ODDS_OBJECT) ?? base.odds,
    forget: () => { if (caller) forget(caller.profileId); },
  };
}

/** The live routes are admissions too; a new stream spends five calls before it reaches an object. */
async function engineAdmission(request: Request, env: WorkerEnv, name: string, weight = 1): Promise<Response | null> {
  const admit = makeAdmit(env as McpEnv, request, () => Date.now());
  for (let i = 0; i < weight; i++) if (!(await admit(name))) return tooMany(Date.now());
  return null;
}

function tooMany(now: number, observe?: (result: ToolResult) => void): Response {
  const refused = fail('busy', 'Too many calls came from this address in the last minute.', 'Calls are limited per address per minute.',
    `make the same request again in ${BUSY_S} seconds.`, now, BUSY_S);
  try { observe?.(refused); } catch { /* analytics is optional */ }
  return json(refused.structuredContent, CACHE.none, 429, { 'retry-after': String(BUSY_S) });
}

interface ProfileHealth { sweep_age_s: number | null; rows_today: number | null }
interface HealthRecord { lastSweep: string | null; rowsToday: number }
const healthCache = new WeakMap<DoNamespace, { until: number; reply: Promise<HealthRecord | null> }>();

/** One health op a minute, including a failed one; callers never pay one store request per health probe. */
async function profilesHealth(env: WorkerEnv, now: number): Promise<ProfileHealth> {
  const store = env.PROFILES;
  if (!store) return { sweep_age_s: null, rows_today: null };
  let cached = healthCache.get(store);
  if (!cached || cached.until <= now) {
    const reply = storeOp<HealthRecord>(env as ProfileEnv, { op: 'health' }).then((result) => result.ok ? result.value : null);
    cached = { until: now + 60_000, reply };
    healthCache.set(store, cached);
  }
  const result = await cached.reply;
  const swept = typeof result?.lastSweep === 'string' ? Date.parse(result.lastSweep) : NaN;
  return {
    sweep_age_s: Number.isFinite(swept) ? Math.max(0, Math.floor((now - swept) / 1_000)) : null,
    rows_today: typeof result?.rowsToday === 'number' && Number.isFinite(result.rowsToday) ? Math.max(0, Math.floor(result.rowsToday)) : null,
  };
}

/**
 * A tool over GET: one admission, one run, the tool's structuredContent as JSON. A tool error answers with the
 * status its code means; over the per-client limit it is 429 with Retry-After, as a plain HTTP client expects.
 */
async function mirror(tool: Tool, args: Record<string, unknown>, request: Request, env: WorkerEnv, caller: Caller | null = null, execution?: AnalyticsExecutionContext): Promise<Response> {
  const ctx = await contextOf(env, request, { caller }, execution);
  const requestedAt = ctx.now();
  if (!(await ctx.admit(tool.def.name))) {
    const finished = ctx.now();
    return tooMany(finished, (result) => { ctx.onUsage?.({ tool: tool.def.name, started: requestedAt, finished, status: 429, result }); });
  }
  let result: ToolResult;
  const started = ctx.now();
  try {
    result = await tool.run(args, ctx);
  } catch {
    // Never the error's own words: they could hold a source's text or an argument.
    console.error(`${tool.def.name} threw on a GET request`);
    result = fail(
      'source-down',
      `${tool.def.name} failed inside Shortstop before it could answer.`,
      'The request was well formed.',
      'make the same request again in a minute.',
      ctx.now(),
    );
  }
  const finished = ctx.now();
  result = guardToolResult(result, finished, { started, tool: tool.def.name, allowOneShot: true });
  const error = result.isError ? result.structuredContent.error : undefined;
  const status = error ? STATUS[error.code] ?? 502 : 200;
  try { ctx.onUsage?.({ tool: tool.def.name, started: requestedAt, finished, status, result }); } catch { /* analytics is optional */ }
  if (!error) return json(result.structuredContent, CACHE.none);
  const extra: Record<string, string> = error.code === 'busy' ? { 'retry-after': String(error.retry_after_s ?? BUSY_S) } : {};
  return json(result.structuredContent, CACHE.none, status, extra);
}

/** read_sports_source's arguments from /api/source/{id}/{endpoint}?<name>=<value>&pick=&offset=&max_chars= */
function readArgsOf(url: URL, source: string, endpoint: string): Record<string, unknown> {
  const params: string[] = [];
  for (const [name, value] of url.searchParams) {
    if (value === '') continue;
    if (name === 'params') params.push(value);
    else if (!READ_OPTIONS.has(name)) params.push(`${name}=${value}`);
  }
  return {
    source,
    endpoint,
    params: params.length > 0 ? params : undefined,
    pick: query(url, 'pick'),
    offset: integer(query(url, 'offset')),
    max_chars: integer(query(url, 'max_chars')),
  };
}

/** A query value; empty and absent both mean left out. */
function query(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name);
  return value === null || value === '' ? undefined : value;
}

/** A whole number when the text is one; otherwise the text, which the tool's own check refuses in its usual words. */
function integer(value: string | undefined): number | string | undefined {
  return value !== undefined && /^-?\d{1,15}$/.test(value) ? Number(value) : value;
}

/** true or false when the text says so (true, 1, false, 0); otherwise the text, for the tool to refuse. */
function boolean(value: string | undefined): boolean | string | undefined {
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return value;
}

/** A path segment, decoded; one that does not decode is passed on as sent, for the tool's pattern to refuse. */
function segment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * /mcp/server-card and /.well-known/: the documents that say what is here. A /.well-known/ path not named below is
 * a static file (or the site's 404 page); a /mcp/ path not named below does not exist.
 */
async function discovery(request: Request, path: string, env: WorkerEnv, trace: Trace): Promise<Response> {
  const named = [SERVER_CARD_PATH, AI_CATALOG_PATH, API_CATALOG_PATH, REGISTRY_AUTH_PATH, DIRECTORY_PATH];
  if (!named.includes(path)) {
    if (path.startsWith('/.well-known/')) return env.ASSETS.fetch(request);
    return missing('No such route. The MCP endpoint is /mcp, and its server card is /mcp/server-card.');
  }
  trace.route = path;
  if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed();
  const head = request.method === 'HEAD';
  if (path === API_CATALOG_PATH) return apiCatalog(head, request);
  const res = await document(request, path, env);
  if (!head) return res;
  await res.body?.cancel();
  return new Response(null, { status: res.status, headers: res.headers });
}

async function document(request: Request, path: string, env: WorkerEnv): Promise<Response> {
  if (path === SERVER_CARD_PATH) return serverCard(request);
  if (path === AI_CATALOG_PATH) return aiCatalog(request);
  if (path === REGISTRY_AUTH_PATH) {
    const proof = (env.MCP_REGISTRY_AUTH ?? '').trim();
    if (!proof) return missing('No MCP Registry proof is published.');
    if (!PROOF_LINE.test(proof)) {
      console.error('MCP_REGISTRY_AUTH is not a proof line; not served');
      return missing('No MCP Registry proof is published.');
    }
    return new Response(proof, {
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'public, max-age=300',
        'access-control-allow-origin': '*',
        'x-content-type-options': 'nosniff',
      },
    });
  }
  // The key directory: served only while the signing key is set and usable, so "unsigned until it answers" holds.
  const secret = env.BOT_SIGNING_JWK;
  if (!secret) return missing('No signing key is published: requests are not signed.');
  try {
    return await directory(request, secret);
  } catch {
    console.error('BOT_SIGNING_JWK is not a usable Ed25519 key; the key directory is not served');
    return missing('No signing key is published: requests are not signed.');
  }
}

function missing(message: string): Response {
  return json({ error: 'not_found', message }, CACHE.none, 404);
}
