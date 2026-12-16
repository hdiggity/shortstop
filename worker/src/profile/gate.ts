// worker/src/profile/gate.ts
// Who is calling, before any tool runs (Part E, E3 "The gate"). gate() stands in front of handleMcp: it reads the body
// once (64 KiB at most), works out the surface the answer is shaped for, and on tools/call checks the token. bearer()
// does the token part alone for the HTTP API, where only keys pass. Both share one cache of verified callers per
// isolate (60 s, 1,000 at most), which forget(profileId) empties for a profile after a change. tokenInUrl() is the
// leak check every route runs first: a token in an address is refused, and revoked when it is real.
// No console line here holds a token, an id, a label, a setting or an address.

import { fail } from '../mcp/answer.ts';
import {
  PRM_URL, PROFILE_TOOLS, PROFILES_OBJECT, PROFILES_OP, RESOURCE, SCOPE, TOKEN_ANYWHERE, macKey, tokenCheck,
} from '../mcp/contracts.ts';
import type { Caller, ProfileEnv, ProfileOp, ProfileReply, Surface } from '../mcp/contracts.ts';
import { CACHE, json } from '../http.ts';
import { makeAdmit } from '../mcp/limit.ts';
import { HOSTS, MAX_BODY, MODERN, SUPPORTED, hostOf, originOk, readCapped } from '../mcp/protocol.ts';
import { SERVER_INFO } from '../mcp/server.ts';
import type { ToolResult } from '../mcp/types.ts';

export interface Gate { request: Request; caller: Caller | null; surface: Surface; refusal: Response | null }

const PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_INFO = 'io.modelcontextprotocol/clientInfo';
const CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const SERVER_INFO_KEY = 'io.modelcontextprotocol/serverInfo';
const UI_EXTENSION = 'io.modelcontextprotocol/ui';
const MCP_APP = 'text/html;profile=mcp-app';
const CACHE_MS = 60_000;
const CACHE_MOST = 1_000;
const LEAKED_MOST = 8; // bound WebCrypto work and store subrequests even for a body full of genuine old tokens
const PROFILE_TOOL_SET: ReadonlySet<string> = new Set(PROFILE_TOOLS);
const URL_NAMES: ReadonlySet<string> = new Set(['access_token', 'key', 'token']);

const INVALID = 'The token expired or was revoked';
const REQUIRED = 'Authentication required for this tool';
const IN_ADDRESS = 'Tokens go in the Authorization header, never in an address.';
const REVOKED_NOTE = ' This one is now revoked, because the address may be logged.';
const PASTED = 'A Shortstop token was pasted into this conversation, so it has been revoked. Never paste tokens into a chat.';
const PASTED_KEPT = 'A Shortstop token was pasted into this conversation. Never paste tokens into a chat: disconnect that app or key and connect it again to replace it.';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const clip = (text: string | null, most: number): string | null => (text === null ? null : text.slice(0, most));

// ---- the store ----

/** One op on the Profiles object. A missing binding, a dropped call or a reply of the wrong shape reads as busy. */
export async function storeOp<T>(env: ProfileEnv, op: ProfileOp): Promise<ProfileReply<T>> {
  try {
    const stub = env.PROFILES.getByName(PROFILES_OBJECT);
    const res = await stub.fetch(PROFILES_OP, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(op),
    });
    const reply: unknown = await res.json();
    if (isObject(reply) && (reply.ok === true || (reply.ok === false && typeof reply.code === 'string'))) {
      return reply as ProfileReply<T>;
    }
  } catch {
    // reported below as busy
  }
  return { ok: false, code: 'busy', why: 'The profile store did not answer.' };
}

// ---- the MAC key, once per isolate ----

let keyFor: { secret: string; key: Promise<CryptoKey | null> } | null = null;
let keyWarned = false;

/** The HMAC key from TOKEN_MAC_KEY, or null when the secret is missing or unusable (said once, without the value). */
export function macKeyOf(env: ProfileEnv): Promise<CryptoKey | null> {
  const secret = typeof env.TOKEN_MAC_KEY === 'string' ? env.TOKEN_MAC_KEY : '';
  if (keyFor === null || keyFor.secret !== secret) {
    keyFor = {
      secret,
      key: macKey(secret).catch(() => {
        if (!keyWarned) console.warn(JSON.stringify({ profile: 'mac-key', code: 'unusable' }));
        keyWarned = true;
        return null;
      }),
    };
  }
  return keyFor.key;
}

// ---- the callers this isolate has verified ----

const callers = new Map<string, { caller: Caller; until: number }>();

async function hashOf(token: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

function cached(hash: string, at: number): Caller | null {
  const hit = callers.get(hash);
  if (!hit) return null;
  if (hit.until > at) return hit.caller;
  callers.delete(hash);
  return null;
}

function remember(hash: string, caller: Caller, at: number): void {
  if (callers.size >= CACHE_MOST) {
    for (const [k, v] of callers) if (v.until <= at) callers.delete(k);
    while (callers.size >= CACHE_MOST) callers.delete(callers.keys().next().value as string);
  }
  callers.set(hash, { caller, until: at + CACHE_MS });
}

/** Drops every cached caller of this profile in this isolate, in the gate's cache and bearer()'s (one cache). */
export function forget(profileId: string): void {
  for (const [k, v] of callers) if (v.caller.profileId === profileId) callers.delete(k);
}

/** For tests: an empty cache and a fresh key. */
export function resetCallers(): void {
  callers.clear();
  admissions = new WeakMap();
  keyFor = null;
  keyWarned = false;
}

// ---- tokens in addresses and in arguments ----

/**
 * A token-looking part of the address, or null: the value of a query parameter named access_token, key or token
 * (empty included), or any parameter name, value or path segment holding a token's shape.
 */
export function tokenInUrl(url: URL): string | null {
  for (const [name, value] of url.searchParams) {
    if (URL_NAMES.has(name)) return value;
    const found = TOKEN_ANYWHERE.exec(value) ?? TOKEN_ANYWHERE.exec(name);
    if (found) return found[0];
  }
  let pathText = url.pathname;
  try {
    pathText = decodeURIComponent(pathText);
  } catch {
    // a malformed escape: the raw path is still checked
  }
  const found = TOKEN_ANYWHERE.exec(pathText);
  return found ? found[0] : null;
}

/** A bounded set of distinct candidates whose MAC holds, and whether some could not be checked. */
async function realTokens(text: string, key: CryptoKey | null): Promise<{ tokens: string[]; limited: boolean }> {
  if (key === null) return { tokens: [], limited: false };
  const all = [...new Set(text.match(new RegExp(TOKEN_ANYWHERE.source, 'g')) ?? [])];
  const real: string[] = [];
  for (const token of all.slice(0, LEAKED_MOST)) if ((await tokenCheck(token, key)) !== null) real.push(token);
  return { tokens: real, limited: all.length > LEAKED_MOST };
}

/**
 * Revokes every real token in the text, one revoke op each, when the per-minute limit admits. `real`: the text held a
 * token whose MAC holds; `revoked`: every such token was revoked (the limit admitted and the store said yes).
 */
export async function revokeIn(text: string, env: ProfileEnv, admit: (spendMore?: boolean) => Promise<boolean>): Promise<{ real: boolean; revoked: boolean; limited: boolean }> {
  const { tokens, limited } = await realTokens(text, await macKeyOf(env));
  if (tokens.length === 0) return { real: false, revoked: false, limited };
  let revoked = !limited;
  for (const [i, token] of tokens.entries()) {
    if (!(await admit(i > 0))) return { real: true, revoked: false, limited };
    forgetToken(await hashOf(token));
    revoked = (await storeOp(env, { op: 'revoke', token })).ok && revoked;
  }
  return { real: true, revoked, limited };
}

function forgetToken(hash: string): void {
  callers.delete(hash);
}

interface Admission { ask: (tool: string) => Promise<boolean>; checked: Promise<boolean> | null; claimed: boolean }
let admissions = new WeakMap<Request, Admission>();

function admission(env: ProfileEnv, request: Request, now: () => number): Admission {
  let held = admissions.get(request);
  if (!held) {
    held = { ask: makeAdmit(env, request, now), checked: null, claimed: false };
    admissions.set(request, held);
  }
  return held;
}

/** Auth and the HTTP handler share one admission, before any store read. */
export function admitOnce(env: ProfileEnv, request: Request, now: () => number): (spendMore?: boolean) => Promise<boolean> {
  const held = admission(env, request, now);
  return (spendMore = false) => spendMore ? held.ask('profile') : (held.checked ??= held.ask('profile'));
}

/** The first tool uses auth's admission; each further call in a batch spends its own, including concurrent calls. */
export function toolAdmit(env: ProfileEnv, request: Request, now: () => number): (tool: string) => Promise<boolean> {
  const held = admission(env, request, now);
  return (tool) => {
    if (!held.claimed && held.checked !== null) {
      held.claimed = true;
      return held.checked;
    }
    return held.ask(tool);
  };
}

// ---- the surface ----

const LEGACY: readonly string[] = SUPPORTED.filter((v) => !MODERN.includes(v));

/** The era exactly as handleMcp reads it: no version is legacy, a modern one modern, a legacy one legacy, any other modern. */
function eraOf(version: unknown, header: string | null): 'modern' | 'legacy' {
  if (version === undefined && header === null) return 'legacy';
  if ((typeof version === 'string' && MODERN.includes(version)) || (header !== null && MODERN.includes(header))) return 'modern';
  const declared = version === undefined ? header : version;
  return typeof declared === 'string' && LEGACY.includes(declared) ? 'legacy' : 'modern';
}

function timezoneOf(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return undefined;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

function localeOf(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 35) return undefined;
  try {
    const [canonical] = Intl.getCanonicalLocales(value);
    return canonical && canonical.length <= 35 && /^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|\d{3}))?$/.test(canonical) ? canonical : undefined;
  } catch {
    return undefined;
  }
}

const isToolsCall = (m: unknown): m is Json => isObject(m) && m.method === 'tools/call';

/**
 * What the answer is shaped for. On /mcp: the era as handleMcp reads it, clientInfo.name and whether an MCP Apps card
 * will draw (modern calls only), ChatGPT's openai/ keys, and the time zone and locale hints ChatGPT sends, kept only
 * when Intl accepts them. On /api only the request's own headers.
 */
export function surfaceOf(body: unknown, request: Request, route: 'mcp' | 'api'): Surface {
  const surface: Surface = {
    route, era: null, client: null, ui: null, chatgpt: false, hints: {},
    accept: clip(request.headers.get('accept'), 256), userAgent: clip(request.headers.get('user-agent'), 256),
  };
  if (route === 'api') return surface;
  const batch = Array.isArray(body);
  const messages = batch ? body : [body];
  const msg = (batch ? messages.find(isToolsCall) ?? messages[0] : body) as unknown;
  if (!isObject(msg)) return surface;
  const params = isObject(msg.params) ? msg.params : {};
  const meta = isObject(params._meta) ? params._meta : undefined;
  const era = batch || msg.method === 'initialize' ? 'legacy' : eraOf(meta?.[PROTOCOL_VERSION], request.headers.get('mcp-protocol-version'));
  surface.era = era;
  if (era === 'modern') {
    const info = meta?.[CLIENT_INFO];
    surface.client = isObject(info) && typeof info.name === 'string' ? info.name.slice(0, 100) : null;
    const caps = meta?.[CLIENT_CAPABILITIES];
    const extensions = isObject(caps) && isObject(caps.extensions) ? caps.extensions : undefined;
    const ui = extensions?.[UI_EXTENSION];
    surface.ui = isObject(ui) && Array.isArray(ui.mimeTypes) && ui.mimeTypes.includes(MCP_APP);
  }
  for (const m of messages) {
    const p = isObject(m) && isObject(m.params) ? m.params : undefined;
    const mm = p && isObject(p._meta) ? p._meta : undefined;
    if (mm && Object.keys(mm).some((k) => k.startsWith('openai/'))) surface.chatgpt = true;
  }
  if (meta) {
    const where = meta['openai/userLocation'];
    const timezone = timezoneOf(isObject(where) ? where.timezone : undefined);
    const locale = localeOf(meta['openai/locale']);
    if (timezone) surface.hints.timezone = timezone;
    if (locale) surface.hints.locale = locale;
  }
  return surface;
}

// ---- replies ----

const MCP_HEADERS = { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' };

function rpcRefusal(status: number, code: number, message: string, data?: Json, extra: Record<string, string> = {}): Response {
  const error = data === undefined ? { code, message } : { code, message, data };
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error }), { status, headers: { ...MCP_HEADERS, ...extra } });
}

function challenge(description: string, scope: boolean): string {
  return `Bearer error="invalid_token", error_description="${description}", resource_metadata="${PRM_URL}"${scope ? `, scope="${SCOPE}"` : ''}`;
}

function unauthorized(description: string, scope: boolean): Response {
  return rpcRefusal(401, -32600, description, { error: 'invalid_token' }, {
    'www-authenticate': challenge(description, scope),
    'access-control-expose-headers': 'www-authenticate',
  });
}

/** A tool result for one message, in the shape its era takes. */
function toolReply(era: Surface['era'], id: unknown, result: ToolResult): Json {
  const shaped = era === 'modern'
    ? { resultType: 'complete', ...result, _meta: { ...(isObject(result._meta) ? result._meta : {}), [SERVER_INFO_KEY]: SERVER_INFO } }
    : result;
  return { jsonrpc: '2.0', id, result: shaped };
}

/** The same tool result for every tools/call in the request that has an id; a batch gets an array. */
function answerCalls(body: unknown, era: Surface['era'], result: ToolResult): Response {
  const calls = (Array.isArray(body) ? body : [body]).filter((m): m is Json => isToolsCall(m) && 'id' in m);
  const replies = calls.map((m) => toolReply(era, m.id, result));
  const out = Array.isArray(body) ? replies : replies[0] ?? null;
  if (out === null) return new Response(null, { status: 202, headers: MCP_HEADERS });
  return new Response(JSON.stringify(out), { status: 200, headers: MCP_HEADERS });
}

function log(code: string, tool: string | null, era: Surface['era'], ms: number, what = 'tools/call'): void {
  console.log(JSON.stringify({ mcp: what, tool, code, era, ms }));
}

// ---- the gate ----

type Auth = { kind: 'none' } | { kind: 'token'; token: string } | { kind: 'malformed' };

function authOf(request: Request): Auth {
  const raw = request.headers.get('authorization');
  if (raw === null || raw.trim() === '' || /^bearer$/i.test(raw.trim())) return { kind: 'none' };
  const m = /^Bearer[ \t]+(.*)$/i.exec(raw.trim());
  if (!m) return { kind: 'malformed' };
  const token = m[1].trim();
  if (token === '') return { kind: 'none' };
  return /\s/.test(token) ? { kind: 'malformed' } : { kind: 'token', token };
}

/**
 * Runs before handleMcp. Non-POST requests and requests with a forbidden Host or Origin pass through untouched, read
 * by nobody, for handleMcp to answer. Otherwise the body is read once (a body over 64 KiB gets handleMcp's own 413
 * from here) and the request handed on is rebuilt from the same bytes.
 */
export async function gate(request: Request, env: ProfileEnv, now: () => number): Promise<Gate> {
  const started = now();
  const admit = admitOnce(env, request, now);
  const pass = (req: Request, surface: Surface = surfaceOf(undefined, req, 'mcp')): Gate => ({ request: req, caller: null, surface, refusal: null });
  const refuse = (req: Request, surface: Surface, refusal: Response): Gate => ({ request: req, caller: null, surface, refusal });

  const leaked = tokenInUrl(new URL(request.url));
  if (leaked !== null) {
    const { revoked } = await revokeIn(leaked, env, admit);
    log('token-in-url', null, null, now() - started, 'http');
    if (request.body && !request.body.locked) await request.body.cancel().catch(() => {});
    return refuse(request, surfaceOf(undefined, request, 'mcp'),
      rpcRefusal(400, -32600, IN_ADDRESS + (revoked ? REVOKED_NOTE : ''), { error: 'token_in_url' }));
  }
  if (request.method !== 'POST') return pass(request);
  const host = hostOf(request);
  if (!HOSTS.has(host)) return pass(request);
  const origin = request.headers.get('origin');
  if (origin !== null && !originOk(origin, host)) return pass(request);

  const bytes = await readCapped(request, MAX_BODY);
  if (bytes === null) {
    if (request.body && !request.body.locked) await request.body.cancel().catch(() => {});
    log('too-large', null, null, now() - started, 'http');
    return refuse(request, surfaceOf(undefined, request, 'mcp'), rpcRefusal(413, -32600, 'Request body over 64 KiB'));
  }
  const rebuilt = new Request(request.url, { method: 'POST', headers: request.headers, body: bytes });
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return pass(rebuilt); // handleMcp answers the parse error
  }
  const surface = surfaceOf(body, rebuilt, 'mcp');
  const calls = (Array.isArray(body) ? body : [body]).filter(isToolsCall);
  if (calls.length === 0) return pass(rebuilt, surface);

  const names = calls.map((m) => (isObject(m.params) && typeof m.params.name === 'string' ? m.params.name : ''));
  const profileTool = names.find((n) => PROFILE_TOOL_SET.has(n)) ?? null;

  // A real token pasted into a tool's arguments: revoked, and the call answered with the reason, whatever else it holds.
  const args = calls.map((m) => (isObject(m.params) ? JSON.stringify(m.params.arguments ?? null) : '')).join('\n');
  const pasted = TOKEN_ANYWHERE.test(args) ? await revokeIn(args, env, admit) : { real: false, revoked: false };
  if (pasted.real || ('limited' in pasted && pasted.limited)) {
    log('pasted-token', profileTool, surface.era, now() - started);
    const result = fail('refused', 'limited' in pasted && pasted.limited
      ? 'Too many token-shaped values were pasted to check them all. Some may still be usable; disconnect the affected apps or keys and connect again.'
      : pasted.revoked ? PASTED : PASTED_KEPT, 'Tokens travel only in the Authorization header, which the app sets itself.',
      'connect the app again from its settings to get a new token', now());
    return refuse(rebuilt, surface, answerCalls(body, surface.era, result));
  }

  const auth = authOf(rebuilt);
  if (auth.kind === 'none') {
    if (profileTool !== null && !surface.chatgpt) {
      log('sign-in', profileTool, surface.era, now() - started);
      return refuse(rebuilt, surface, unauthorized(REQUIRED, true));
    }
    return pass(rebuilt, surface);
  }
  if (auth.kind === 'malformed') {
    log('invalid-token', profileTool, surface.era, now() - started);
    return refuse(rebuilt, surface, unauthorized(INVALID, false));
  }

  const key = await macKeyOf(env);
  if (key === null) return busyOrPass(rebuilt, body, surface, profileTool, started, now);
  const kind = await tokenCheck(auth.token, key);
  if (kind === null || kind === 'r') {
    log('invalid-token', profileTool, surface.era, now() - started);
    return refuse(rebuilt, surface, unauthorized(INVALID, false));
  }
  const hash = await hashOf(auth.token);
  const hit = cached(hash, now());
  if (hit) return { request: rebuilt, caller: hit, surface, refusal: null };
  // Asked before verify, so a flood of tokens costs no store read; refused, the call goes on and handleMcp says busy.
  if (!(await admit())) return pass(rebuilt, surface);
  const reply = await storeOp<Caller>(env, { op: 'verify', token: auth.token, resource: RESOURCE, where: 'mcp' });
  if (reply.ok) {
    remember(hash, reply.value, now());
    return { request: rebuilt, caller: reply.value, surface, refusal: null };
  }
  if (reply.code === 'invalid_token') {
    log('invalid-token', profileTool, surface.era, now() - started);
    return refuse(rebuilt, surface, unauthorized(INVALID, false));
  }
  return busyOrPass(rebuilt, body, surface, profileTool, started, now, reply.retryAfterS);
}

/** The store could not say who is calling: sports tools go on without a caller; a profile tool is told to wait. */
function busyOrPass(request: Request, body: unknown, surface: Surface, profileTool: string | null, started: number,
  now: () => number, retryAfterS?: number): Gate {
  if (profileTool === null) return { request, caller: null, surface, refusal: null };
  log('busy', profileTool, surface.era, now() - started);
  const wait = retryAfterS ?? 60;
  const result = fail('busy', 'Your Shortstop profile could not be read just now.', 'The profile tools work once the store answers.', '', now(), wait);
  return { request, caller: null, surface, refusal: answerCalls(body, surface.era, result) };
}

// ---- bearer(), for the HTTP API ----

function apiRefusal(status: number, error: string, message: string, extra: Record<string, string> = {}): Response {
  const response = json({ error, message }, CACHE.none, status, extra);
  response.headers.delete('access-control-allow-origin');
  return response;
}

const API_INVALID = (message: string): Response =>
  apiRefusal(401, 'invalid_token', message, { 'www-authenticate': 'Bearer error="invalid_token"', 'access-control-expose-headers': 'www-authenticate' });

/**
 * The token part of the gate alone, for /api/ask and /api/profile*: only sst_k_ keys pass (where 'api'), so a token a
 * host holds for /mcp cannot export or delete over HTTP. No Authorization: no caller and no refusal.
 */
export async function bearer(request: Request, env: ProfileEnv, now: () => number): Promise<{ caller: Caller | null; refusal: Response | null }> {
  const started = now();
  const admit = admitOnce(env, request, now);
  const done = (code: string, refusal: Response): { caller: null; refusal: Response } => {
    console.log(JSON.stringify({ api: 'bearer', code, ms: now() - started }));
    return { caller: null, refusal };
  };
  const leaked = tokenInUrl(new URL(request.url));
  if (leaked !== null) {
    const { revoked } = await revokeIn(leaked, env, admit);
    return done('token-in-url', apiRefusal(400, 'token_in_url', IN_ADDRESS + (revoked ? REVOKED_NOTE : '')));
  }
  const auth = authOf(request);
  if (auth.kind === 'none') return { caller: null, refusal: null };
  if (auth.kind === 'malformed') return done('invalid-token', API_INVALID('Send the key as Authorization: Bearer sst_k_...'));
  const key = await macKeyOf(env);
  if (key === null) return done('busy', apiRefusal(503, 'busy', 'Keys cannot be checked just now. Try again in a minute.', { 'retry-after': '60' }));
  const kind = await tokenCheck(auth.token, key);
  if (kind === null) return done('invalid-token', API_INVALID(`${INVALID}.`));
  if (kind !== 'k') return done('invalid-token', API_INVALID('OAuth tokens are for the MCP endpoint; use a key here.'));
  const hash = await hashOf(auth.token);
  const hit = cached(hash, now());
  if (hit) return { caller: hit, refusal: null };
  if (!(await admit())) {
    return done('busy', apiRefusal(429, 'busy', 'Too many calls from this network this minute. Try again in a minute.', { 'retry-after': '60' }));
  }
  const reply = await storeOp<Caller>(env, { op: 'verify', token: auth.token, resource: RESOURCE, where: 'api' });
  if (reply.ok) {
    remember(hash, reply.value, now());
    return { caller: reply.value, refusal: null };
  }
  if (reply.code === 'invalid_token') return done('invalid-token', API_INVALID(`${INVALID}.`));
  const wait = String(Math.max(1, Math.ceil(reply.retryAfterS ?? 60)));
  return done('busy', apiRefusal(503, 'busy', 'The profile store did not answer. Try again in a minute.', { 'retry-after': wait }));
}
