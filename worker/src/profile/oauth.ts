// worker/src/profile/oauth.ts
// Sign-in (Part E, E3): the two metadata documents and the OAuth 2.1 server under /oauth/. Public clients only, PKCE
// S256 only, a client named by its metadata document's address or registered here (cli_), exact redirects except a
// loopback port (RFC 8252 7.3), iss on every redirect (RFC 9207), rotating refresh tokens, revoke answers 200 (RFC
// 7009). A redirect the person's own app owns and Shortstop knows (Claude's, ChatGPT's, Cursor's, or Claude Code's and
// ChatGPT's loopback) gets its code with no page; every other one gets a one-click page, and its errors a page with a
// plain link back, never a redirect. The store holds every code and token; this file holds none.
// No console line here holds a token, a code, a handle, an id, a label, a client address or a network address.

import { CAPS, ISSUER, RESOURCE, SCOPE, TOKEN_SHAPE, tokenCheck } from '../mcp/contracts.ts';
import type { ClientDoc, CodeRequest, ProfileEnv, ProfileReply, TokenSet } from '../mcp/contracts.ts';
import { USER_AGENT } from '../fetcher.ts';
import { readCapped } from '../mcp/protocol.ts';
import { admitOnce, macKeyOf, revokeIn, storeOp, tokenInUrl } from './gate.ts';
import { approvalPage, errorPage, noticePage } from './page.ts';

const PRM_PATHS: ReadonlySet<string> = new Set(['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']);
const AS_PATH = '/.well-known/oauth-authorization-server';

/** /oauth/* and the three metadata documents. */
export function isOAuthPath(path: string): boolean {
  return path.startsWith('/oauth/') || PRM_PATHS.has(path) || path === AS_PATH;
}

export const PROTECTED_RESOURCE = Object.freeze({
  resource: RESOURCE,
  authorization_servers: [ISSUER],
  scopes_supported: [SCOPE],
  bearer_methods_supported: ['header'],
  resource_name: 'Shortstop',
});

export const AUTHORIZATION_SERVER = Object.freeze({
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/oauth/authorize`,
  token_endpoint: `${ISSUER}/oauth/token`,
  registration_endpoint: `${ISSUER}/oauth/register`,
  revocation_endpoint: `${ISSUER}/oauth/revoke`,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
  scopes_supported: [SCOPE],
  client_id_metadata_document_supported: true,
  authorization_response_iss_parameter_supported: true,
});

// ---- who may get a code with no page ----

/** Redirects to an app's own callback on its own site: the code can only reach that app. Exact, but ChatGPT's id form. */
const HOSTED: ReadonlyArray<{ match: (u: string) => boolean; label: string }> = [
  { match: (u) => u === 'https://claude.ai/api/mcp/auth_callback', label: 'Claude' },
  { match: (u) => u === 'https://chatgpt.com/connector_platform_oauth_redirect', label: 'ChatGPT' },
  { match: (u) => /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,64}$/.test(u), label: 'ChatGPT' },
  { match: (u) => u === 'https://www.cursor.com/agents/mcp/oauth/callback', label: 'www.cursor.com' },
];
/** Client documents whose loopback redirects get no page: the app on this computer is theirs. */
const LOOPBACK_DOCS: ReadonlyMap<string, string> = new Map([
  ['https://claude.ai/oauth/claude-code-client-metadata', 'Claude Code'],
  ['https://chatgpt.com/oauth/client.json', 'ChatGPT'],
]);
const LOOPBACK: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);
const SHORTSTOP: ReadonlySet<string> = new Set(['shortstop.sh', 'www.shortstop.sh']);
const CLI_ID = /^cli_[0-9A-HJKMNP-TV-Z]{26}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;        // a code or a pending handle
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const MOST_URI = 2048;
const MOST_STATE = 1024;
const MOST_CLIENT_ID = 512;
const DOC_MS = 3_600_000;
const DOC_MOST = 200;
const DOC_TIMEOUT_MS = 5_000;

// ---- small helpers ----

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const addressOf = (request: Request): string => (request.headers.get('cf-connecting-ip') ?? '').slice(0, 100);

const JSON_HEADERS = { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' };
const PREFLIGHT = {
  'cache-control': 'no-store',
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version',
  'access-control-max-age': '86400',
};

function sendJson(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extra } });
}

/** RFC 6749 5.2's error body, never cached. */
function oauthError(error: string, description: string, status = 400, extra: Record<string, string> = {}): Response {
  return sendJson({ error, error_description: description }, status, extra);
}

const busyJson = (retryAfterS?: number): Response => {
  const wait = String(Math.max(1, Math.ceil(retryAfterS ?? 60)));
  return oauthError('temporarily_unavailable', 'Shortstop is busy. Try again in a minute.', retryAfterS === undefined ? 503 : 429, { 'retry-after': wait });
};

/** RFC 8252 7.3: a loopback redirect matches on any port. Everything else matches exactly. */
export function sameRedirect(requested: string, registered: string): boolean {
  let a: URL;
  let b: URL;
  try {
    a = new URL(requested);
    b = new URL(registered);
  } catch {
    return false;
  }
  if (a.protocol === 'http:' && LOOPBACK.has(a.hostname) && b.protocol === 'http:' && LOOPBACK.has(b.hostname)) {
    return a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search && !a.hash && !b.hash;
  }
  return requested === registered;
}

/** A redirect Shortstop will ever send a code to: https, or http on loopback; no fragment, no user info. */
function redirectOk(raw: string): URL | null {
  if (raw.length === 0 || raw.length > MOST_URI) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.hash || raw.includes('#') || url.username || url.password) return null;
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return url;
  return null;
}

/**
 * A client id that is a document's address: https, canonical (what URL prints is what was sent: no dot segment, no
 * default port, a lower-case host), a path, no query, fragment, user info or port, a named host that is not an IP
 * literal, not a local name and not Shortstop's own.
 */
export function docAddress(raw: string): URL | null {
  if (raw.length > MOST_CLIENT_ID) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.href !== raw || url.protocol !== 'https:') return null;
  if (raw.includes('?') || raw.includes('#') || url.username || url.password || url.port) return null;
  if (url.pathname === '/' || url.pathname === '') return null;
  if (url.pathname.split('/').some((s) => s === '.' || s === '..' || /^%2e(%2e)?$/i.test(s))) return null;
  const host = url.hostname;
  if (host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host) || !host.includes('.') || host.endsWith('.')) return null;
  if (SHORTSTOP.has(host) || host === 'localhost' || host.endsWith('.localhost')) return null;
  return url;
}

/** client_name as printable ASCII of at most 100 characters, else null. Never shown as the app's name. */
function nameOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/[^\x20-\x7e]/g, '').trim().slice(0, 100);
  return clean.length > 0 ? clean : null;
}

/** A public client: no method named, 'none' named, or 'none' among the methods it supports (ChatGPT's document). */
function isPublic(doc: Record<string, unknown>): boolean {
  const method = doc.token_endpoint_auth_method;
  if (method === undefined || method === 'none') return true;
  const supported = doc.token_endpoint_auth_methods_supported;
  return Array.isArray(supported) && supported.includes('none');
}

// ---- client documents, cached an hour in this isolate ----

interface Client { id: string; doc: ClientDoc; address: URL | null }
type Lookup = Client | 'unknown' | 'busy';

const docs = new Map<string, { doc: ClientDoc; until: number }>();

/** For tests: forget every fetched client document. */
export function resetClientDocs(): void {
  docs.clear();
}

/** The body, cut at `most` bytes: null when longer (the rest is never read). */
async function readMost(res: Response, most: number): Promise<string | null> {
  if (Number(res.headers.get('content-length') ?? '0') > most) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > most) {
      await reader.cancel().catch(() => {});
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
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/** Fetches a client document with the honest user agent: no redirect followed, 5 s, 5,120 bytes at most. */
async function fetchDoc(url: URL): Promise<ClientDoc | null> {
  try {
    const res = await fetch(url.href, {
      headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(DOC_TIMEOUT_MS),
    });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const text = await readMost(res, CAPS.clientDocBytes);
    if (text === null) return null;
    const doc: unknown = JSON.parse(text);
    if (!isObject(doc) || doc.client_id !== url.href) return null;
    const uris = doc.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 50 || !uris.every((u) => typeof u === 'string' && u.length <= MOST_URI)) return null;
    if (!isPublic(doc)) return null;
    return { redirectUris: uris as string[], name: nameOf(doc.client_name) };
  } catch {
    return null;
  }
}

/**
 * The client a client_id names. A cli_ id is read from the store. A document address is read from this isolate's
 * cache, or else costs one count op (at most ten fetches an hour per network) and then one fetch; busy means no fetch.
 */
async function clientFor(clientId: string, env: ProfileEnv, request: Request, now: () => number): Promise<Lookup> {
  if (CLI_ID.test(clientId)) {
    const reply = await storeOp<ClientDoc>(env, { op: 'client', clientId });
    if (reply.ok) return { id: clientId, doc: reply.value, address: null };
    return reply.code === 'busy' ? 'busy' : 'unknown';
  }
  const url = docAddress(clientId);
  if (url === null) return 'unknown';
  const hit = docs.get(clientId);
  if (hit && hit.until > now()) return { id: clientId, doc: hit.doc, address: url };
  const counted = await storeOp<Record<string, never>>(env, { op: 'count', address: addressOf(request), what: 'doc' });
  if (!counted.ok) return 'busy';
  const doc = await fetchDoc(url);
  if (doc === null) return 'unknown';
  if (docs.size >= DOC_MOST) {
    for (const [k, v] of docs) if (v.until <= now()) docs.delete(k);
    while (docs.size >= DOC_MOST) docs.delete(docs.keys().next().value as string);
  }
  docs.set(clientId, { doc, until: now() + DOC_MS });
  return { id: clientId, doc, address: url };
}

/** The resource this server serves, from what a client sent; null for any other. */
function resourceOf(raw: string | null): string | null {
  if (raw === null) return RESOURCE;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !SHORTSTOP.has(url.hostname) || url.port || url.search || url.hash || url.username) return null;
  return url.pathname === '/mcp' || url.pathname === '/mcp/' || url.pathname === '/' ? RESOURCE : null;
}

// ---- bodies ----

type Body = { ok: true; text: string } | { ok: false; why: 'too-large' | 'bad' };

/** A request body of at most 4,096 bytes; past that it is refused and the rest never read. */
async function bodyOf(request: Request): Promise<Body> {
  const bytes = await readCapped(request, CAPS.bodyBytes);
  if (bytes === null) {
    if (request.body && !request.body.locked) await request.body.cancel().catch(() => {});
    return { ok: false, why: 'too-large' };
  }
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { ok: false, why: 'bad' };
  }
}

const mediaOf = (request: Request): string => (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();

/** A form body's fields; null when a field is sent twice (RFC 6749 3.1). */
function formOf(text: string): Map<string, string> | null {
  const fields = new Map<string, string>();
  for (const [k, v] of new URLSearchParams(text)) {
    if (fields.has(k)) return null;
    fields.set(k, v);
  }
  return fields;
}

// ---- the routes ----

/** Every /oauth/* route and the metadata documents. index.ts sends here what isOAuthPath matches. */
export async function handleOAuth(request: Request, env: ProfileEnv, now: () => number): Promise<Response> {
  const started = now();
  const url = new URL(request.url);
  const path = url.pathname;
  const route = path === '/oauth/authorize' ? 'authorize' : path === '/oauth/approve' ? 'approve' : path === '/oauth/token' ? 'token'
    : path === '/oauth/register' ? 'register' : path === '/oauth/revoke' ? 'revoke' : isOAuthPath(path) && !path.startsWith('/oauth/') ? 'metadata' : 'other';
  const done = (code: string, res: Response): Response => {
    console.log(JSON.stringify({ oauth: route, code, status: res.status, ms: now() - started }));
    return res;
  };
  const admit = admitOnce(env, request, now);
  const page = route === 'authorize' || route === 'approve';

  const leaked = tokenInUrl(url);
  if (leaked !== null) {
    const { revoked } = await revokeIn(leaked, env, admit);
    if (request.body && !request.body.locked) await request.body.cancel().catch(() => {});
    const words = `Tokens go in the Authorization header, never in an address.${revoked ? ' This one is now revoked, because the address may be logged.' : ''}`;
    return done('token-in-url', page ? noticePage(400, 'A token was in the address', words) : oauthError('token_in_url', words));
  }

  if (route === 'metadata') {
    if (request.method === 'OPTIONS') return done('preflight', new Response(null, { status: 204, headers: PREFLIGHT }));
    if (request.method !== 'GET' && request.method !== 'HEAD') return done('method', oauthError('invalid_request', 'GET only.', 405, { allow: 'GET, HEAD, OPTIONS' }));
    const doc = path === AS_PATH ? AUTHORIZATION_SERVER : PROTECTED_RESOURCE;
    const res = new Response(request.method === 'HEAD' ? null : JSON.stringify(doc), {
      status: 200,
      headers: { ...JSON_HEADERS, 'cache-control': 'public, max-age=300' },
    });
    return done('ok', res);
  }
  if (request.method === 'OPTIONS' && !page) return done('preflight', new Response(null, { status: 204, headers: PREFLIGHT }));

  if (!(await admit())) {
    if (request.body && !request.body.locked) await request.body.cancel().catch(() => {});
    return done('limit', page
      ? noticePage(429, 'Too many tries', 'Too many sign-in requests came from this network this minute. Wait a minute, then start again from the app.', { 'retry-after': '60' })
      : oauthError('temporarily_unavailable', 'Too many requests from this network this minute. Try again in a minute.', 429, { 'retry-after': '60' }));
  }

  switch (route) {
    case 'authorize':
      if (request.method !== 'GET') return done('method', noticePage(405, 'Not available', 'Sign-in starts from the app.', { allow: 'GET' }));
      return authorize(request, url, env, now, done);
    case 'approve':
      if (request.method !== 'POST') return done('method', noticePage(405, 'Not available', 'Use the Allow button on the sign-in page.', { allow: 'POST' }));
      return approve(request, env, done);
    case 'token':
      if (request.method !== 'POST') return done('method', oauthError('invalid_request', 'POST only.', 405, { allow: 'POST, OPTIONS' }));
      return token(request, env, done);
    case 'register':
      if (request.method !== 'POST') return done('method', oauthError('invalid_request', 'POST only.', 405, { allow: 'POST, OPTIONS' }));
      return register(request, env, now, done);
    case 'revoke':
      if (request.method !== 'POST') return done('method', oauthError('invalid_request', 'POST only.', 405, { allow: 'POST, OPTIONS' }));
      return revoke(request, env, admit, done);
    default:
      return done('not-found', oauthError('not_found', 'No such address.', 404));
  }
}

type Done = (code: string, res: Response) => Response;

// ---- /oauth/authorize ----

const PARAMS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];

async function authorize(request: Request, url: URL, env: ProfileEnv, now: () => number, done: Done): Promise<Response> {
  const q = url.searchParams;
  const twice = PARAMS.find((p) => q.getAll(p).length > 1);
  const clientId = q.get('client_id');
  const redirectRaw = q.get('redirect_uri');
  // Until the app and its return address are known good, nothing redirects and no page links anywhere (RFC 6749 4.1.2.1).
  if (twice === 'client_id' || twice === 'redirect_uri' || clientId === null || clientId === '' || redirectRaw === null) {
    return done('bad-client', noticePage(400, 'This sign-in cannot start', 'The app did not say who it is or where to return. Start again from the app.'));
  }
  const redirect = redirectOk(redirectRaw);
  if (redirect === null) {
    return done('bad-redirect', noticePage(400, 'This sign-in cannot start', 'The app asked to return to an address Shortstop never sends a sign-in to: it must be https, or http on this computer. Start again from the app.'));
  }
  const client = await clientFor(clientId, env, request, now);
  if (client === 'busy') {
    return done('busy', noticePage(429, 'Shortstop is busy', 'Too many apps were checked from this network this hour, or Shortstop is busy. Wait a while, then start again from the app.', { 'retry-after': '60' }));
  }
  if (client === 'unknown') {
    return done('unknown-client', noticePage(400, 'Shortstop could not check this app', 'The app named itself in a way Shortstop could not confirm. Start again from the app; if it keeps happening, the app may not support Shortstop yet.'));
  }
  if (!client.doc.redirectUris.some((r) => sameRedirect(redirectRaw, r))) {
    return done('unregistered-redirect', noticePage(400, 'This sign-in cannot start', 'The app asked to return to an address it has not listed as its own. Start again from the app.'));
  }

  const hosted = HOSTED.find((h) => h.match(redirectRaw));
  const local = LOOPBACK.has(redirect.hostname);
  const known = LOOPBACK_DOCS.get(client.id);
  const noPage = hosted !== undefined || (local && known !== undefined);
  const label = hosted?.label ?? (local ? known : undefined) ?? client.address?.hostname ?? redirect.hostname;
  const state = q.get('state');
  const echoState = state !== null && state.length <= MOST_STATE ? state : null;

  const back = (params: Record<string, string>): string => {
    const to = new URL(redirectRaw);
    for (const [k, v] of Object.entries(params)) to.searchParams.set(k, v);
    if (echoState !== null) to.searchParams.set('state', echoState);
    to.searchParams.set('iss', ISSUER); // RFC 9207
    return to.href;
  };
  const failWith = (error: string, description: string, why: string): Response => {
    const to = back({ error, error_description: description });
    if (noPage) return done(why, redirectTo(to));
    return done(why, errorPage(redirect.host, to, error));
  };

  if (twice !== undefined) return failWith('invalid_request', `${twice} was sent more than once`, 'twice');
  const responseType = q.get('response_type');
  if (responseType === null) return failWith('invalid_request', 'response_type is required', 'response-type');
  if (responseType !== 'code') return failWith('unsupported_response_type', 'Only response_type=code', 'response-type');
  const challenge = q.get('code_challenge');
  if (q.get('code_challenge_method') !== 'S256' || challenge === null || !CHALLENGE.test(challenge)) {
    return failWith('invalid_request', 'PKCE with S256 is required', 'pkce');
  }
  if (state !== null && state.length > MOST_STATE) return failWith('invalid_request', 'state is over 1,024 characters', 'state');
  const resource = resourceOf(q.get('resource'));
  if (resource === null) return failWith('invalid_target', `The only resource is ${RESOURCE}`, 'resource');

  const codeRequest: CodeRequest = { clientId: client.id, redirectUri: redirectRaw, challenge, resource, scope: SCOPE, label, state };
  const reply = await storeOp<{ code?: string; handle?: string }>(env, { op: 'authorize', request: codeRequest, address: addressOf(request), pending: !noPage });
  if (!reply.ok) {
    if (reply.code === 'busy') return failWith('temporarily_unavailable', 'Too many sign-ins from this network, or Shortstop is busy. Try again later.', 'busy');
    return failWith('invalid_request', 'The sign-in request was refused', 'refused');
  }
  if (noPage) {
    const code = reply.value.code;
    if (typeof code !== 'string') return failWith('server_error', 'No code was made', 'no-code');
    return done('code', redirectTo(back({ code })));
  }
  const handle = reply.value.handle;
  if (typeof handle !== 'string') return failWith('server_error', 'No request was kept', 'no-handle');
  return done('page', approvalPage(redirect.host, handle, redirect.origin));
}

function redirectTo(location: string): Response {
  return new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
}

// ---- /oauth/approve ----

async function approve(request: Request, env: ProfileEnv, done: Done): Promise<Response> {
  // The page's own form only: a browser that says where the POST came from must say this site.
  const site = request.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin') {
    if (request.body && !request.body.locked) await request.body.cancel().catch(() => {});
    return done('cross-site', noticePage(403, 'This approval did not come from Shortstop', 'Use the Allow button on the sign-in page. Start again from the app.'));
  }
  const body = await bodyOf(request);
  if (!body.ok) {
    return done(body.why, noticePage(body.why === 'too-large' ? 413 : 400, 'This approval cannot be used', 'Start again from the app.'));
  }
  const fields = mediaOf(request) === 'application/x-www-form-urlencoded' ? formOf(body.text) : null;
  const handle = fields?.get('handle') ?? '';
  if (!SECRET.test(handle)) return done('bad-handle', noticePage(400, 'This approval cannot be used', 'Start again from the app.'));
  const reply = await storeOp<{ code: string; request: CodeRequest }>(env, { op: 'approve', handle });
  if (!reply.ok) {
    if (reply.code === 'busy') return done('busy', noticePage(503, 'Shortstop is busy', 'Wait a minute, then start again from the app.', { 'retry-after': '60' }));
    return done('expired', noticePage(400, 'This approval has expired', 'It was used already, or more than ten minutes passed. Start again from the app.'));
  }
  const { code, request: asked } = reply.value;
  const to = new URL(asked.redirectUri);
  to.searchParams.set('code', code);
  if (asked.state !== null && asked.state !== undefined) to.searchParams.set('state', asked.state);
  to.searchParams.set('iss', ISSUER);
  return done('code', redirectTo(to.href));
}

// ---- /oauth/token ----

async function token(request: Request, env: ProfileEnv, done: Done): Promise<Response> {
  if (mediaOf(request) !== 'application/x-www-form-urlencoded') {
    if (request.body && !request.body.locked) await request.body.cancel().catch(() => {});
    return done('media', oauthError('invalid_request', 'The body must be application/x-www-form-urlencoded.'));
  }
  const body = await bodyOf(request);
  if (!body.ok) return done(body.why, body.why === 'too-large' ? oauthError('invalid_request', 'The body is over 4,096 bytes.', 413) : oauthError('invalid_request', 'The body is not UTF-8.'));
  const f = formOf(body.text);
  if (f === null) return done('twice', oauthError('invalid_request', 'A parameter was sent more than once.'));
  // client_assertion and client_assertion_type are never read: every client here is public (ChatGPT sends them).
  const clientId = f.get('client_id') ?? '';
  if (clientId === '' || clientId.length > MOST_CLIENT_ID) return done('client', oauthError('invalid_request', 'client_id is required.'));
  const resource = resourceOf(f.get('resource') ?? null);
  if (resource === null) return done('resource', oauthError('invalid_target', `The only resource is ${RESOURCE}.`));

  const grant = f.get('grant_type');
  let reply: ProfileReply<TokenSet>;
  if (grant === 'authorization_code') {
    const code = f.get('code') ?? '';
    const verifier = f.get('code_verifier') ?? '';
    const redirectUri = f.get('redirect_uri') ?? '';
    if (!SECRET.test(code)) return done('code', oauthError('invalid_grant', 'The code is unknown, used or expired.'));
    if (!VERIFIER.test(verifier)) return done('verifier', oauthError('invalid_grant', 'code_verifier must be 43 to 128 unreserved characters.'));
    if (redirectUri === '' || redirectUri.length > MOST_URI) return done('redirect', oauthError('invalid_request', 'redirect_uri is required, the same as at authorize.'));
    reply = await storeOp<TokenSet>(env, { op: 'exchange', code, verifier, clientId, redirectUri, resource });
  } else if (grant === 'refresh_token') {
    const presented = f.get('refresh_token') ?? '';
    const key = await macKeyOf(env);
    if (key === null) return done('busy', busyJson());
    if ((await tokenCheck(presented, key)) !== 'r') return done('refresh', oauthError('invalid_grant', 'The refresh token is unknown, used or expired.'));
    reply = await storeOp<TokenSet>(env, { op: 'refresh', token: presented, clientId, resource });
  } else {
    return done('grant-type', oauthError('unsupported_grant_type', 'authorization_code or refresh_token.'));
  }
  if (reply.ok) return done('ok', sendJson(reply.value, 200, { pragma: 'no-cache' }));
  switch (reply.code) {
    case 'invalid_grant': return done('invalid-grant', oauthError('invalid_grant', reply.why));
    case 'invalid_client': return done('invalid-client', oauthError('invalid_client', reply.why, 401));
    case 'busy': return done('busy', busyJson(reply.retryAfterS));
    default: return done('refused', oauthError('invalid_request', reply.why));
  }
}

// ---- /oauth/register ----

async function register(request: Request, env: ProfileEnv, now: () => number, done: Done): Promise<Response> {
  if (mediaOf(request) !== 'application/json') {
    if (request.body && !request.body.locked) await request.body.cancel().catch(() => {});
    return done('media', oauthError('invalid_client_metadata', 'The body must be application/json.'));
  }
  const body = await bodyOf(request);
  if (!body.ok) return done(body.why, body.why === 'too-large' ? oauthError('invalid_client_metadata', 'The body is over 4,096 bytes.', 413) : oauthError('invalid_client_metadata', 'The body is not UTF-8.'));
  let doc: unknown;
  try {
    doc = JSON.parse(body.text);
  } catch {
    return done('json', oauthError('invalid_client_metadata', 'The body is not JSON.'));
  }
  if (!isObject(doc)) return done('json', oauthError('invalid_client_metadata', 'The body must be a JSON object.'));
  const uris = doc.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10) {
    return done('redirects', oauthError('invalid_redirect_uri', 'redirect_uris takes one to ten addresses.'));
  }
  if (!uris.every((u) => typeof u === 'string' && redirectOk(u) !== null)) {
    return done('redirects', oauthError('invalid_redirect_uri', 'Each redirect is https, or http on localhost, 127.0.0.1 or [::1], with no fragment.'));
  }
  const name = nameOf(doc.client_name);
  const reply = await storeOp<{ clientId: string }>(env, { op: 'register', doc: { redirectUris: uris as string[], name }, address: addressOf(request) });
  if (!reply.ok) return done(reply.code === 'busy' ? 'busy' : 'refused', reply.code === 'busy' ? busyJson(reply.retryAfterS) : oauthError('invalid_client_metadata', reply.why));
  return done('ok', sendJson({
    client_id: reply.value.clientId,
    client_id_issued_at: Math.floor(now() / 1000),
    redirect_uris: uris,
    ...(name === null ? {} : { client_name: name }),
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  }, 201));
}

// ---- /oauth/revoke ----

/** RFC 7009: 200 whatever the token was, and whatever the store said. */
async function revoke(request: Request, env: ProfileEnv, admit: () => Promise<boolean>, done: Done): Promise<Response> {
  const ok = (): Response => new Response(null, { status: 200, headers: { 'cache-control': 'no-store', 'access-control-allow-origin': '*' } });
  const body = await bodyOf(request);
  if (!body.ok) return done(body.why, body.why === 'too-large' ? oauthError('invalid_request', 'The body is over 4,096 bytes.', 413) : ok());
  const f = mediaOf(request) === 'application/x-www-form-urlencoded' ? formOf(body.text) : null;
  const presented = f?.get('token') ?? '';
  // Only a whole token is revoked, and this isolate's cached caller for it goes too (revokeIn does both).
  if (TOKEN_SHAPE.test(presented) && (await revokeIn(presented, env, admit)).real) return done('revoked', ok());
  return done('ignored', ok());
}
