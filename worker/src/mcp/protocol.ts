// The MCP endpoint's wire rules: JSON-RPC over one HTTP POST, both protocol eras on the same URL, no session and no
// stream. A modern client (2026-07-28) sends every request whole: its version and capabilities in params._meta, and the
// version, method and tool or resource name again in headers. A legacy client (2024-11-05 to 2025-11-25) opens with
// initialize and then names its version in a header. Nothing here knows about sports: the server handed in holds the
// tools and the resources. The checks run in the order the transport rules list them (docs/mcp.md).

import { fail, guardToolResult } from './answer.ts';
import type { McpServer, Tool, ToolContext, ToolResult } from './types.ts';

export const MODERN: readonly string[] = Object.freeze(['2026-07-28']);
const LEGACY: readonly string[] = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
export const SUPPORTED: readonly string[] = Object.freeze([...MODERN, ...LEGACY]);

const PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const SERVER_INFO = 'io.modelcontextprotocol/serverInfo';
// The one revision with JSON-RPC batches (added in it, removed in 2025-06-18), and what a client naming no version is read as.
const BATCH_VERSION = '2025-03-26';
export const MAX_BODY = 65_536;
// A batch's messages run one after another in one Worker request, and a tool call can cost a few subrequests (Free: 50).
const MAX_BATCH = 10;
const LIST_TTL_MS = 3_600_000;
const READ_TTL_MS = 86_400_000; // a resource's URI carries its version
const BUSY_RETRY_S = 60;

export const HOSTS: ReadonlySet<string> = new Set(['shortstop.sh', 'www.shortstop.sh', 'localhost', '127.0.0.1', '[::1]']);
const LOCAL: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);
const MODERN_METHODS: ReadonlySet<string> = new Set([
  'server/discover', 'tools/list', 'tools/call', 'resources/list', 'resources/read', 'resources/templates/list',
]);
const LEGACY_METHODS: ReadonlySet<string> = new Set([
  'initialize', 'ping', 'tools/list', 'tools/call', 'resources/list', 'resources/read', 'resources/templates/list',
]);
// Methods whose Mcp-Name header must repeat the tool name or resource URI (prompts/get is the third; there are no prompts).
const NAMED: ReadonlySet<string> = new Set(['tools/call', 'resources/read']);
// The only method names a log line may hold. Anything else a client sends is written as "other": a method name is
// the client's own text, and could be a question.
const LOGGED: ReadonlySet<string> = new Set([
  ...MODERN_METHODS, ...LEGACY_METHODS,
  'notifications/initialized', 'notifications/cancelled', 'notifications/progress', 'notifications/roots/list_changed',
]);

// On every reply. Credentials travel only in an explicit bearer header, never in cross-site cookies.
const COMMON = { 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' };
const PREFLIGHT = {
  ...COMMON,
  'access-control-allow-methods': 'POST, OPTIONS',
  // Authorization is not covered by the wildcard (Fetch's CORS non-wildcard request-header name).
  'access-control-allow-headers': '*, Authorization',
  'access-control-max-age': '86400',
};

type Era = 'modern' | 'legacy';
type Json = Record<string, unknown>;
type Id = string | number;
/** What one JSON-RPC message comes to: an HTTP status and a reply, or no reply (a notification, or a response posted back). */
interface Outcome { status: number; body: Json | null; tool?: { name: string; started: number } }
/** The one log line's fields. Never an argument, a question, a body read from a source, or an address. */
interface Trace { method: string | null; tool: string | null; code: string | number | null; era: Era | null }

const ACCEPTED: Outcome = { status: 202, body: null };

/** Answers one HTTP request to /mcp or /mcp/. Stateless: no session is issued, and Mcp-Session-Id and Last-Event-ID are ignored. */
export async function handleMcp(request: Request, server: McpServer, ctx: ToolContext): Promise<Response> {
  const started = ctx.now();
  const refuse = (status: number, code: number, message: string, why: string, extra?: Record<string, string>): Response => {
    log({ method: 'http', tool: null, code: why, era: null }, ctx.now() - started);
    return send(status, rpcError(null, code, message), extra);
  };

  if (request.method === 'OPTIONS') {
    log({ method: 'http', tool: null, code: 'preflight', era: null }, ctx.now() - started);
    return new Response(null, { status: 204, headers: PREFLIGHT });
  }
  const host = hostOf(request);
  if (!HOSTS.has(host)) return refuse(403, -32600, 'Forbidden host', 'forbidden-host');
  const origin = request.headers.get('origin');
  if (origin !== null && !originOk(origin, host)) return refuse(403, -32600, 'Forbidden origin', 'forbidden-origin');
  // GET (the old standalone stream) and DELETE (the old session end) do not exist here.
  if (request.method !== 'POST') return refuse(405, -32600, 'Method not allowed', 'method-not-allowed', { allow: 'POST, OPTIONS' });

  const bytes = await readCapped(request, MAX_BODY);
  if (bytes === null) return refuse(413, -32600, 'Request body over 64 KiB', 'too-large');
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return refuse(400, -32700, 'Parse error', 'parse-error');
  }

  try {
    if (!Array.isArray(body)) return reply(seal(await message(body, request.headers, server, ctx, false), server, ctx, true));
    // Batches came and went with 2025-03-26; a modern or later legacy client never sends one.
    const version = request.headers.get('mcp-protocol-version');
    if (version !== null && version !== BATCH_VERSION) {
      return refuse(400, -32600, `Invalid Request: batches are taken only from ${BATCH_VERSION} clients`, 'batch');
    }
    if (body.length === 0) return refuse(400, -32600, 'Invalid Request: empty batch', 'batch');
    if (body.length > MAX_BATCH) return refuse(400, -32600, `Invalid Request: a batch holds at most ${MAX_BATCH} messages`, 'batch');
    const outcomes: Array<{ out: Outcome; last: boolean }> = [];
    for (const [index, item] of body.entries()) {
      const out = await message(item, request.headers, server, ctx, true);
      if (out.body !== null) outcomes.push({ out, last: index === body.length - 1 });
    }
    // No await may follow this pass: earlier results can expire while a later message is running.
    const replies = outcomes.map(({ out, last }) => seal(out, server, ctx, last).body!);
    return replies.length === 0 ? reply(ACCEPTED) : send(200, replies);
  } catch {
    // A fault in this server, not in the request. What it was goes nowhere: it could quote a tool's data.
    return refuse(500, -32603, 'Internal error', 'internal');
  }
}

/** One JSON-RPC message, start to finish, with its one log line. */
async function message(msg: unknown, headers: Headers, server: McpServer, ctx: ToolContext, inBatch: boolean): Promise<Outcome> {
  const started = ctx.now();
  const trace: Trace = { method: null, tool: null, code: null, era: null };
  const out = await settle(msg, headers, server, ctx, inBatch, trace);
  log(trace, ctx.now() - started);
  return out;
}

async function settle(msg: unknown, headers: Headers, server: McpServer, ctx: ToolContext, inBatch: boolean, trace: Trace): Promise<Outcome> {
  if (!isObject(msg) || msg.jsonrpc !== '2.0') {
    return failure(trace, 400, isObject(msg) && validId(msg.id) ? msg.id : null, -32600, 'Invalid Request');
  }
  if (typeof msg.method !== 'string') {
    // A response posted back. This server asks a client nothing, so it is accepted and dropped.
    if ('result' in msg || 'error' in msg) return ACCEPTED;
    return failure(trace, 400, validId(msg.id) ? msg.id : null, -32600, 'Invalid Request');
  }
  const method = msg.method;
  trace.method = LOGGED.has(method) ? method : 'other';
  if (!('id' in msg)) return ACCEPTED; // a notification
  if (!validId(msg.id)) return failure(trace, 400, null, -32600, 'Invalid Request: id must be a string or a number');
  const id = msg.id;

  const params = msg.params === undefined ? {} : msg.params;
  const meta = isObject(params) && isObject(params._meta) ? params._meta : undefined;
  const header = headers.get('mcp-protocol-version');
  // A version header this server does not take, with no version in _meta to judge it by, is refused before the era is
  // chosen: both eras' transports answer an unsupported MCP-Protocol-Version with 400 (a request with _meta is judged
  // the modern way, below, in the conformance suite's order).
  if (!inBatch && meta?.[PROTOCOL_VERSION] === undefined && header !== null && !SUPPORTED.includes(header)) {
    return failure(trace, 400, id, -32022, 'Unsupported protocol version', { supported: SUPPORTED, requested: clip(header, 64) });
  }
  // initialize opens the legacy handshake whatever version header or _meta a dual-era client keeps on it.
  const era: Era = inBatch || method === 'initialize' ? 'legacy' : eraOf(meta?.[PROTOCOL_VERSION], header);
  trace.era = era;
  if (era === 'modern') {
    const refused = checkModern(method, id, params, meta, headers, trace);
    if (refused) return refused;
  } else if (!LEGACY_METHODS.has(method)) {
    // server/discover lands here too: it exists only in the modern era.
    return failure(trace, 200, id, -32601, `Method not found: ${clip(method, 64)}`);
  }
  if (!isObject(params)) return failure(trace, 200, id, -32602, 'Invalid params: params must be an object');
  return dispatch(era, id, method, params, server, ctx, trace);
}

/**
 * Which era a request belongs to. A modern version in the header or in _meta makes it modern. No version at all is
 * legacy: initialize, or a 2025-03-26 client that sends no header. A legacy version is legacy. Any other version is
 * checked the modern way, which refuses it with -32022 and the list of versions this server takes.
 */
function eraOf(body: unknown, header: string | null): Era {
  if (body === undefined && header === null) return 'legacy';
  if ((typeof body === 'string' && MODERN.includes(body)) || (header !== null && MODERN.includes(header))) return 'modern';
  const declared = body === undefined ? header : body;
  return typeof declared === 'string' && LEGACY.includes(declared) ? 'legacy' : 'modern';
}

/**
 * The modern request's own checks: the method, _meta, the version header, the version, then the Mcp-Method and
 * Mcp-Name headers. The version is checked before the two method headers, because what a client must send in them
 * is fixed by the version it speaks (the conformance suite's order). Null when the request may go on.
 */
function checkModern(method: string, id: Id, params: unknown, meta: Json | undefined, headers: Headers, trace: Trace): Outcome | null {
  if (!MODERN_METHODS.has(method)) return failure(trace, 404, id, -32601, `Method not found: ${clip(method, 64)}`);
  const version = meta?.[PROTOCOL_VERSION];
  if (typeof version !== 'string' || !isObject(meta?.[CLIENT_CAPABILITIES])) {
    return failure(trace, 400, id, -32602, `Invalid params: _meta must hold ${PROTOCOL_VERSION} and ${CLIENT_CAPABILITIES}`);
  }
  const header = headers.get('mcp-protocol-version');
  if (header === null) return failure(trace, 400, id, -32020, 'Header mismatch: MCP-Protocol-Version is missing');
  if (header !== version) return failure(trace, 400, id, -32020, 'Header mismatch: MCP-Protocol-Version does not equal the version in _meta');
  if (!MODERN.includes(version)) {
    return failure(trace, 400, id, -32022, 'Unsupported protocol version', { supported: SUPPORTED, requested: version });
  }
  if (headerValue(headers.get('mcp-method')) !== method) {
    return failure(trace, 400, id, -32020, 'Header mismatch: Mcp-Method is missing or does not equal the method');
  }
  if (NAMED.has(method)) {
    const named = isObject(params) ? (method === 'tools/call' ? params.name : params.uri) : undefined;
    const got = headerValue(headers.get('mcp-name'));
    if (got === null || typeof named !== 'string' || got !== named) {
      const what = method === 'tools/call' ? 'the tool name' : 'the resource URI';
      return failure(trace, 400, id, -32020, `Header mismatch: Mcp-Name is missing or does not equal ${what}`);
    }
  }
  return null;
}

async function dispatch(era: Era, id: Id, method: string, params: Json, server: McpServer, ctx: ToolContext, trace: Trace): Promise<Outcome> {
  const done = (result: Json, ttlMs?: number): Outcome => ({
    status: 200,
    body: { jsonrpc: '2.0', id, result: era === 'modern' ? modernResult(result, server, ttlMs) : result },
  });
  switch (method) {
    case 'initialize': {
      // Only a legacy version is agreed here: 2026-07-28 has no handshake, so a client naming it is offered the newest legacy one.
      const asked = params.protocolVersion;
      const protocolVersion = typeof asked === 'string' && LEGACY.includes(asked) ? asked : LEGACY[0];
      return done({
        protocolVersion,
        capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
        serverInfo: server.info,
        instructions: server.instructions,
      });
    }
    case 'ping':
      return done({});
    case 'server/discover':
      // The server's name rides in _meta, as on every modern result: a discover result has no serverInfo of its own.
      return done({ supportedVersions: SUPPORTED, capabilities: { tools: {}, resources: {} }, instructions: server.instructions }, LIST_TTL_MS);
    case 'tools/list':
      return done({ tools: server.tools.map((tool) => tool.def) }, LIST_TTL_MS); // one page, the same order every time
    case 'resources/list':
      return done({ resources: server.resources }, LIST_TTL_MS);
    case 'resources/templates/list':
      return done({ resourceTemplates: [] }, LIST_TTL_MS);
    case 'resources/read': {
      const uri = params.uri;
      if (typeof uri !== 'string') return failure(trace, 200, id, -32602, 'Invalid params: uri must be a string');
      const content = server.read(uri);
      // 2026-07-28 moved "not found" from -32002 to -32602; a legacy client still gets -32002.
      if (!content) return failure(trace, 200, id, era === 'modern' ? -32602 : -32002, 'Resource not found', { uri: clip(uri, 2048) });
      return done({ contents: [content] }, READ_TTL_MS);
    }
    case 'tools/call': {
      const name = params.name;
      if (typeof name !== 'string') return failure(trace, 200, id, -32602, 'Invalid params: name must be a string');
      const tool = server.tools.find((t) => t.def.name === name);
      if (!tool) return failure(trace, 200, id, -32602, `Unknown tool: ${clip(name, 64)}`);
      trace.tool = tool.def.name;
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!isObject(args)) return failure(trace, 200, id, -32602, 'Invalid params: arguments must be an object');
      const started = ctx.now();
      return { ...done({ ...(await call(tool, args, ctx, trace)) }), tool: { name, started } };
    }
  }
  return failure(trace, 200, id, -32601, `Method not found: ${clip(method, 64)}`); // not reached: both eras checked the method
}

/**
 * Runs one tool once the client is admitted. A refusal is an ordinary result at HTTP 200, never a 429, which Claude
 * would read as being blocked. A tool that throws becomes a source-down result: never a stack, never the error's own
 * words, which could hold a source's text or an argument.
 */
async function call(tool: Tool, args: Json, ctx: ToolContext, trace: Trace): Promise<ToolResult> {
  const name = tool.def.name;
  let admitted = false;
  try {
    admitted = (await ctx.admit(name)) === true;
  } catch {
    trace.code = 'admit-failed';
  }
  if (!admitted) {
    trace.code ??= 'busy';
    return fail(
      'busy',
      'Shortstop is busy: too many calls came from this client in the last minute.',
      `Calls are limited per client per minute; this one can be made again in ${BUSY_RETRY_S} seconds.`,
      again(name, args),
      ctx.now(),
      BUSY_RETRY_S,
    );
  }
  try {
    const result = await tool.run(args, ctx);
    if (result.isError) trace.code = result.structuredContent.error?.code ?? 'error';
    return result;
  } catch {
    trace.code = 'threw';
    return fail(
      'source-down',
      `${name} failed inside Shortstop before it could answer.`,
      'The call was well formed; it can be made again in a minute.',
      again(name, args),
      ctx.now(),
    );
  }
}

/** The same call again, written the way answer.ts reads a call ('tool {...}'), or in words when its arguments are long. */
function again(name: string, args: Json): string {
  const json = JSON.stringify(args);
  return json.length <= 600 ? `${name} ${json}` : `Call ${name} again with the same arguments.`;
}

/** A modern result: resultType, the cache fields on list and read results, and the server's name in _meta beside the result's own. */
function modernResult(result: Json, server: McpServer, ttlMs?: number): Json {
  const own = isObject(result._meta) ? result._meta : {};
  return {
    resultType: 'complete',
    ...result,
    ...(ttlMs === undefined ? {} : { ttlMs, cacheScope: 'public' }),
    _meta: { ...own, [SERVER_INFO]: server.info },
  };
}

function failure(trace: Trace, status: number, id: Id | null, code: number, message: string, data?: unknown): Outcome {
  trace.code = code;
  return { status, body: rpcError(id, code, message, data) };
}

function rpcError(id: Id | null, code: number, message: string, data?: unknown): Json {
  return { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } };
}

function reply(out: Outcome): Response {
  if (out.body === null) return new Response(null, { status: 202, headers: COMMON });
  return send(out.status, out.body);
}

/** Keep the original RPC id and transport envelope; an expired tool result is not a protocol error. */
function seal(out: Outcome, server: McpServer, ctx: ToolContext, allowOneShot: boolean): Outcome {
  if (!out.tool || !out.body || !isObject(out.body.result)) return out;
  const original = out.body.result as unknown as ToolResult;
  const finished = ctx.now();
  const guarded = guardToolResult(original, finished, { started: out.tool.started, tool: out.tool.name, allowOneShot });
  // Observers cannot hold a reply open or change whether a source fact is safe to serve.
  try { ctx.onUsage?.({ tool: out.tool.name, started: out.tool.started, finished, status: out.status, result: guarded }); } catch { /* analytics is optional */ }
  if (guarded === original) return out;
  const result = out.body.result.resultType === 'complete' ? modernResult({ ...guarded }, server) : guarded;
  return { ...out, body: { ...out.body, result } };
}

function send(status: number, body: unknown, extra?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...COMMON, ...extra } });
}

/** One line per message: method, tool, error code, era and milliseconds. Method and tool only when they are names this server knows. */
function log(trace: Trace, ms: number): void {
  console.log(JSON.stringify({ mcp: trace.method ?? 'other', tool: trace.tool, code: trace.code, era: trace.era, ms }));
}

/** The host the request was sent to, without its port, so wrangler dev's localhost:8787 passes. */
export function hostOf(request: Request): string {
  const raw = request.headers.get('host') ?? new URL(request.url).host;
  return raw.toLowerCase().replace(/:\d*$/, '').replace(/\.$/, '');
}

/**
 * The public host takes any Origin, web page or not (an extension, a webview, an app, a sandboxed page's "null"): it
 * holds no cookie, no login and only read-only tools, every reply is Access-Control-Allow-Origin * without credentials,
 * and DNS rebinding is already stopped by the Host check, since a rebound request carries the attacker's Host. A
 * server on this machine takes only web pages on this machine.
 */
export function originOk(origin: string, host: string): boolean {
  if (!LOCAL.has(host)) return true;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false; // "null" (a sandboxed page or a file) included
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  return LOCAL.has(url.hostname);
}

/** The body, read no further than max bytes; null when it is longer. */
export async function readCapped(request: Request, max: number): Promise<Uint8Array | null> {
  if (Number(request.headers.get('content-length') ?? '0') > max) return null;
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/** A header value as sent, or decoded from the =?base64?...?= form a non-ASCII value travels in; null when absent or not decodable. */
function headerValue(raw: string | null): string | null {
  if (raw === null) return null;
  const encoded = /^=\?base64\?(.*)\?=$/.exec(raw); // the markers are case-sensitive: lowercase only
  if (!encoded) return raw;
  const text = encoded[1];
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(text), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** MCP request ids are strings or numbers, never null. */
function validId(id: unknown): id is Id {
  return typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
