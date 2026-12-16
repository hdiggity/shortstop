// The front door. It only routes: every read of a source and every parse of what comes back
// happens in a Durable Object, so a request costs this Worker a few string checks. The same
// checks and objects are open to code inside the Worker, as data, in engine.ts.
//
// /mcp is the MCP server (mcp/protocol.ts speaking for mcp/server.ts). /api/ask, /api/sources and
// /api/source/ are three of its tools over plain GET, behind the same per-client limit. /mcp/server-card
// and the /.well-known/ documents tell programs what is here. Everything else is a static file.

import { adapters } from './adapters/index.ts';
import { AI_CATALOG_PATH, API_CATALOG_PATH, SERVER_CARD_PATH, aiCatalog, apiCatalog, serverCard } from './discovery.ts';
import { FORMATS, ask, boardOf, roomOf } from './engine.ts';
import type { Env } from './engine.ts';
import { CACHE, SSE_HEADERS, badDate, badFormat, findGame, json, methodNotAllowed, notFound, slateDateOk, unavailable } from './http.ts';
import { askSports } from './mcp/ask.ts';
import { fail } from './mcp/answer.ts';
import { makeAdmit } from './mcp/limit.ts';
import { handleMcp } from './mcp/protocol.ts';
import { readSportsSource } from './mcp/read.ts';
import { SERVER } from './mcp/server.ts';
import { findSportsSources } from './mcp/sources.ts';
import type { ErrorCode, McpEnv, Tool, ToolContext, ToolResult } from './mcp/types.ts';
import { loadRegistry } from './registry.ts';
import { DIRECTORY_PATH, directory } from './sign.ts';

export { Board } from './board.ts';
export { Reader } from './reader/reader.ts';
export { Room } from './room.ts';
export type { Env } from './engine.ts';

/** The Worker's bindings: the engine's, and the MCP server's (wrangler.jsonc). Code that drives only the engine may leave those out. */
export type WorkerEnv = Env & Partial<Omit<McpEnv, keyof Env>>;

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
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    // protocol.ts writes the MCP endpoint's own log lines.
    if (path === '/mcp' || path === '/mcp/') return handleMcp(request, SERVER, contextOf(env, request));
    // Static files are served before this Worker runs. What is left outside these is a missing page.
    const documents = path.startsWith('/mcp/') || path.startsWith('/.well-known/');
    if (!documents && !path.startsWith('/api/')) return env.ASSETS.fetch(request);

    const started = Date.now();
    const trace: Trace = { route: 'other' };
    const res = await answer(request, url, env, documents, trace);
    console.log(JSON.stringify({ http: request.method === 'HEAD' ? 'HEAD' : request.method === 'GET' ? 'GET' : 'other', route: trace.route, status: res.status, ms: Date.now() - started }));
    return res;
  },
};

async function answer(request: Request, url: URL, env: WorkerEnv, documents: boolean, trace: Trace): Promise<Response> {
  if (documents) return discovery(request, url.pathname, env, trace);
  if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed();
  const head = request.method === 'HEAD';
  try {
    const res = await route(request, url, env, head, trace);
    if (!head) return res;
    await res.body?.cancel();
    return new Response(null, { status: res.status, headers: res.headers });
  } catch (err) {
    // A Durable Object could not be reached or failed. The reason goes to the log, never into the answer.
    console.error('route failed:', err instanceof Error ? err.message : 'unknown error');
    return unavailable();
  }
}

async function route(request: Request, url: URL, env: WorkerEnv, head: boolean, trace: Trace): Promise<Response> {
  const path = url.pathname;
  if (path === '/api/ask') {
    trace.route = path;
    return mirror(askSports, { question: query(url, 'q'), timezone: query(url, 'tz') }, request, env);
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
    }, request, env);
  }
  const one = SOURCE_ONE.exec(path);
  if (one) {
    trace.route = '/api/sources/{id}';
    return mirror(findSportsSources, { source: segment(one[1]) }, request, env);
  }
  const read = SOURCE_READ.exec(path);
  if (read) {
    trace.route = '/api/source/{id}/{endpoint}';
    return mirror(readSportsSource, readArgsOf(url, segment(read[1]), segment(read[2])), request, env);
  }

  const board = boardOf(env);
  if (path === '/api/health') {
    trace.route = path;
    return board.fetch('https://board/health');
  }
  if (path === '/api/board') {
    trace.route = path;
    const date = url.searchParams.get('date');
    if (date === null) return board.fetch('https://board/slate');
    return slateDateOk(date, Date.now()) ? board.fetch(`https://board/slate?date=${date}`) : badDate();
  }

  const [, key, view = 'state'] = GAME.exec(path) ?? [];
  if (key !== undefined) trace.route = view === 'state' ? '/api/game/{key}' : `/api/game/{key}/${view}`;
  // A key is taken only when its shape, adapter, league and id all check out, and the board has listed it.
  // Anything else stops here: no room is made for it and no source is asked about it.
  if (key === undefined || !findGame(key, adapters)) return notFound();
  const format = view === 'state' ? url.searchParams.get('format') : null;
  if (format !== null && !FORMATS.has(format)) return badFormat();
  if (!(await roomOf(env, key))) return notFound();

  // A HEAD request must not hold a stream open.
  if (view === 'stream' && head) return new Response(null, { headers: SSE_HEADERS });
  return ask(env, key, view === 'events' || view === 'stream' ? view : 'state', format ?? undefined);
}

/** The same context a tool gets on /mcp: the bindings, the clock, the registry, and this request's admission. */
function contextOf(env: WorkerEnv, request: Request): ToolContext {
  const mcpEnv = env as McpEnv;
  const now = (): number => Date.now();
  return { env: mcpEnv, now, registry: () => loadRegistry(mcpEnv), admit: makeAdmit(mcpEnv, request, now) };
}

/**
 * A tool over GET: one admission, one run, the tool's structuredContent as JSON. A tool error answers with the
 * status its code means; over the per-client limit it is 429 with Retry-After, as a plain HTTP client expects.
 */
async function mirror(tool: Tool, args: Record<string, unknown>, request: Request, env: WorkerEnv): Promise<Response> {
  const ctx = contextOf(env, request);
  if (!(await ctx.admit(tool.def.name))) {
    const refused = fail(
      'busy',
      'Too many calls came from this address in the last minute.',
      'Calls are limited per address per minute.',
      `make the same request again in ${BUSY_S} seconds.`,
      ctx.now(),
      BUSY_S,
    );
    return json(refused.structuredContent, CACHE.none, 429, { 'retry-after': String(BUSY_S) });
  }
  let result: ToolResult;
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
  const error = result.isError ? result.structuredContent.error : undefined;
  if (!error) return json(result.structuredContent, CACHE.none);
  const extra: Record<string, string> = error.code === 'busy' ? { 'retry-after': String(error.retry_after_s ?? BUSY_S) } : {};
  return json(result.structuredContent, CACHE.none, STATUS[error.code] ?? 502, extra);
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
