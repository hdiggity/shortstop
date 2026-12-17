// The plain HTTP profile API (PLAN E3): /api/profile and the routes under it, for a person or a program holding a key
// (Authorization: Bearer sst_k_...; an OAuth token is for /mcp and is refused here). JSON only, no cross-site
// permission, never cached, every error { error, message }, a body over 4,096 bytes refused unread. Part A's
// per-minute limit is asked first, then an address holding a token is refused and the token revoked. Every op names
// the key's grant, never a profile id; a change that succeeds calls forget(profileId) once. The one console line per
// request names the route's pattern, the outcome and the time: never a token, id, label, value or address.

import { CAPS, PROFILES_OBJECT, TOKEN_ANYWHERE, macKey, tokenCheck, tokenKind } from '../mcp/contracts.ts';
import type { Caller, DoStub, ProfileEnv, ProfileReply, ProfileView } from '../mcp/contracts.ts';
import { readCapped } from '../mcp/protocol.ts';
import { askStore, linkCodeOf, resolveChange, unusedOf, viewOf } from './prefs.ts';
import { VOCAB } from './vocab.ts';
import { admitOnce } from './gate.ts';
import { learningChange, userTurnOf } from './observe.ts';

const BUSY_S = 60;
const KEY_HELP = 'POST /api/profile makes a profile and its key.';
const APP_ID = /^grt_[A-Za-z0-9]{1,40}$/;

/** True for /api/profile and every path under it: the paths handleProfileApi answers. */
export function isProfileApiPath(path: string): boolean {
  return path === '/api/profile' || path.startsWith('/api/profile/');
}

interface Route { pattern: string; name: 'create' | 'get' | 'set' | 'delete' | 'export' | 'link' | 'claim' | 'disconnect' | 'observe'; key: boolean; body: boolean }
const ROUTES: Record<string, Record<string, Route>> = {
  '/api/profile': {
    POST: { pattern: '/api/profile', name: 'create', key: false, body: false },
    GET: { pattern: '/api/profile', name: 'get', key: true, body: false },
    PATCH: { pattern: '/api/profile', name: 'set', key: true, body: true },
    DELETE: { pattern: '/api/profile', name: 'delete', key: true, body: false },
  },
  '/api/profile/export': { GET: { pattern: '/api/profile/export', name: 'export', key: true, body: false } },
  '/api/profile/link': { POST: { pattern: '/api/profile/link', name: 'link', key: true, body: false } },
  '/api/profile/claim': { POST: { pattern: '/api/profile/claim', name: 'claim', key: false, body: true } },
  '/api/profile/observe': { POST: { pattern: '/api/profile/observe', name: 'observe', key: true, body: true } },
  '/api/profile/apps/{id}': { DELETE: { pattern: '/api/profile/apps/{id}', name: 'disconnect', key: true, body: false } },
};

interface Trace { route: string; outcome: string }

function send(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  const headers: Record<string, string> = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra };
  if (body === null) return new Response(null, { status, headers });
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function refuse(trace: Trace, status: number, error: string, message: string, extra: Record<string, string> = {}): Response {
  trace.outcome = error;
  return send(status, { error, message }, extra);
}

/** The token-looking value an address holds ('' for a parameter named like one that holds none), or null when it holds none. */
function tokenInAddress(url: URL): string | null {
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // an undecodable path is searched as sent
  }
  const inPath = TOKEN_ANYWHERE.exec(path);
  if (inPath) return inPath[0];
  for (const [name, value] of url.searchParams) {
    const found = TOKEN_ANYWHERE.exec(value) ?? TOKEN_ANYWHERE.exec(name);
    if (found) return found[0];
    if (name === 'access_token' || name === 'key' || name === 'token') return '';
  }
  return null;
}

let keyCache: { secret: string; key: Promise<CryptoKey> } | null = null;

/** TOKEN_MAC_KEY as a key, imported once per isolate; a key that will not import is not kept. */
function macKeyOf(secret: string): Promise<CryptoKey> {
  if (keyCache?.secret !== secret) {
    const key = macKey(secret);
    keyCache = { secret, key };
    key.catch(() => {
      if (keyCache?.key === key) keyCache = null;
    });
  }
  return keyCache.key;
}

function storeOf(env: ProfileEnv): DoStub | null {
  try {
    return env.PROFILES.getByName(PROFILES_OBJECT);
  } catch {
    return null;
  }
}

/** One revoke op when the token's MAC holds; true only when the store confirms it. */
async function revokeLeaked(env: ProfileEnv, token: string): Promise<boolean> {
  try {
    if ((await tokenCheck(token, await macKeyOf(env.TOKEN_MAC_KEY))) === null) return false;
  } catch {
    console.error('token_in_url: TOKEN_MAC_KEY is not usable; the token was not checked');
    return false;
  }
  const store = storeOf(env);
  if (!store) return false;
  return (await askStore(store, { op: 'revoke', token })).ok;
}

/** The token after `Bearer `, or null when no Authorization header was sent. */
function sentToken(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (header === null) return null;
  const m = /^\s*bearer\s+(\S+)\s*$/i.exec(header);
  return m ? m[1] : header.trim();
}

const isJson = (type: string | null): boolean => type !== null && /^application\/(?:[\w.+-]+\+)?json\s*(?:;|$)/i.test(type.trim());

/** The body as a JSON object: null for no body; a Response when it is refused (415, 413 or 400). */
async function bodyOf(request: Request, trace: Trace, required: boolean): Promise<Record<string, unknown> | null | Response> {
  const type = request.headers.get('content-type');
  if (type !== null ? !isJson(type) : required) {
    return refuse(trace, 415, 'unsupported_media_type', 'Send JSON with content-type: application/json.');
  }
  const bytes = await readCapped(request, CAPS.bodyBytes);
  if (bytes === null) return refuse(trace, 413, 'too_large', `A body is at most ${CAPS.bodyBytes} bytes.`);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
  } catch {
    return refuse(trace, 400, 'bad_request', 'The body is not UTF-8.');
  }
  if (!text) return required ? refuse(trace, 400, 'bad_request', 'This route takes a JSON object.') : null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return refuse(trace, 400, 'bad_request', 'The body is not JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return refuse(trace, 400, 'bad_request', 'The body is one JSON object.');
  return parsed as Record<string, unknown>;
}

/** A store refusal as HTTP: invalid_token 401, bad-argument 400, no-match 404 (400 for a code), refused 403, busy 429. */
function storeRefusal(trace: Trace, route: Route, reply: Extract<ProfileReply, { ok: false }>): Response {
  switch (reply.code) {
    case 'invalid_token':
      return refuse(trace, 401, 'invalid_token', 'The key expired or was revoked.', { 'www-authenticate': 'Bearer error="invalid_token"' });
    case 'bad-argument':
      return refuse(trace, 400, 'bad-argument', route.name === 'observe'
        ? 'Not observed: send an original user_input, opaque turn_id and bounded evidence-linked inferences; the full turn is at most 3,500 UTF-8 bytes.'
        : 'Not saved: the change exceeds the profile or learning limits. Chosen favourites hold at most 25 teams, 10 leagues and 10 sports in 2,048 bytes.');
    case 'no-match':
      return route.name === 'claim'
        ? refuse(trace, 400, 'no-match', 'That code did not work: a code lasts 10 minutes and works once. Make a new one in the app that holds the profile.')
        : refuse(trace, 404, 'no-match', 'No such app on this profile.');
    case 'refused':
      return refuse(trace, 403, 'refused', 'The profile store refused this change.');
    case 'busy': {
      const wait = String(Math.max(1, reply.retryAfterS ?? BUSY_S));
      return refuse(trace, 429, 'busy', 'The profile store is busy, or a limit for this address or this profile was reached. Nothing was changed.', { 'retry-after': wait });
    }
    default:
      return refuse(trace, 503, 'busy', 'The profile store could not answer.', { 'retry-after': String(BUSY_S) });
  }
}

/** A view as the API returns it: the store's fields an answer has, plus the settings it holds that no answer reads yet. */
function viewBody(view: ProfileView): Record<string, unknown> {
  return {
    profileId: view.profileId,
    how: view.how,
    created: view.created,
    prefs: view.prefs,
    apps: view.apps,
    unused: unusedOf(view.prefs),
    ...(view.memory ? { learning: view.memory.learning, context: view.memory.context } : {}),
  };
}

/**
 * The profile API. `caller` is the key's caller, from bearer() (WP15), or null; `forget` drops this isolate's cached
 * callers of a profile (WP15's), and is called once after each successful PATCH, DELETE, claim and app removal.
 */
export async function handleProfileApi(request: Request, env: ProfileEnv, caller: Caller | null, now: () => number,
  forget: (profileId: string) => void): Promise<Response> {
  const started = now();
  const trace: Trace = { route: 'other', outcome: 'ok' };
  try {
    return await answer(request, env, caller, now, forget, trace);
  } catch {
    // Never the error's own words: they could hold a value from the body.
    return refuse(trace, 503, 'busy', 'The profile API failed before it could answer.', { 'retry-after': String(BUSY_S) });
  } finally {
    console.log(JSON.stringify({ api: trace.route, outcome: trace.outcome, ms: Math.max(0, now() - started) }));
  }
}

async function answer(request: Request, env: ProfileEnv, caller: Caller | null, now: () => number,
  forget: (profileId: string) => void, trace: Trace): Promise<Response> {
  // Part A's per-minute limit first, before anything is read or looked up (E1 25).
  if (!(await admitOnce(env, request, now)())) {
    return refuse(trace, 429, 'busy', 'Too many calls came from this address in the last minute.', { 'retry-after': String(BUSY_S) });
  }
  const url = new URL(request.url);
  const leaked = tokenInAddress(url);
  if (leaked !== null) {
    const revoked = leaked !== '' && (await revokeLeaked(env, leaked));
    return refuse(trace, 400, 'token_in_url',
      `Tokens and keys go in the Authorization header, never in an address.${revoked ? ' This one is now revoked, because addresses are kept in logs and histories.' : ''}`);
  }

  const path = url.pathname;
  const appPath = /^\/api\/profile\/apps\/([^/]+)$/.exec(path);
  const pattern = appPath ? '/api/profile/apps/{id}' : path;
  const methods = ROUTES[pattern];
  if (!methods) return refuse(trace, 404, 'not_found', 'No such route. The profile routes are under /api/profile.');
  trace.route = pattern;
  const route = methods[request.method];
  if (!route) return refuse(trace, 405, 'method_not_allowed', `${pattern} takes ${Object.keys(methods).join(', ')}.`, { allow: Object.keys(methods).join(', ') });

  // A key on every route that needs one; an OAuth token, or anything else that is not a key, on none (Part E review S11).
  const sent = sentToken(request);
  if (sent !== null && tokenKind(sent) !== 'k') {
    return refuse(trace, 401, 'invalid_token', `OAuth tokens are for the MCP endpoint; use a key here. ${KEY_HELP}`, { 'www-authenticate': 'Bearer error="invalid_token"' });
  }
  if (route.key && (caller === null || caller.via !== 'key')) {
    return sent === null
      ? refuse(trace, 401, 'invalid_token', `This route needs a key: send Authorization: Bearer <key>. ${KEY_HELP}`, { 'www-authenticate': 'Bearer' })
      : refuse(trace, 401, 'invalid_token', 'The key expired or was revoked.', { 'www-authenticate': 'Bearer error="invalid_token"' });
  }

  let body: Record<string, unknown> | null = null;
  if (request.method !== 'GET') {
    const read = await bodyOf(request, trace, route.body);
    if (read instanceof Response) return read;
    body = read;
    if (!route.body && body !== null && Object.keys(body).length > 0) {
      return refuse(trace, 400, 'bad_request',
        `${request.method} ${pattern} takes no body.${route.name === 'create' ? ' Set favourites and settings afterwards with PATCH /api/profile.' : ''}`);
    }
  }

  const store = storeOf(env);
  if (!store) return refuse(trace, 503, 'busy', 'The profile store is not connected.', { 'retry-after': String(BUSY_S) });
  const address = request.headers.get('cf-connecting-ip') ?? '';
  const key = caller; // narrowed below, on the routes that need it

  switch (route.name) {
    case 'create': {
      const reply = await askStore<{ view?: unknown; key?: unknown }>(store, { op: 'create', address });
      if (!reply.ok) return storeRefusal(trace, route, reply);
      const view = viewOf(reply.value?.view);
      const made = reply.value?.key;
      if (!view || typeof made !== 'string' || tokenKind(made) !== 'k') return refuse(trace, 503, 'busy', 'The profile store gave no key.');
      return send(201, { profile: viewBody(view), key: made, note: 'The key is shown once. Send it as Authorization: Bearer <key>, never in an address.' });
    }
    case 'claim': {
      const code = linkCodeOf(body?.code);
      if (!code || Object.keys(body ?? {}).some((name) => name !== 'code')) {
        return refuse(trace, 400, 'bad-argument', 'The body is { "code": "<link code>" }: eight letters and digits such as EP9K-WAFV, made in the app that holds the profile.');
      }
      const reply = await askStore<{ view?: unknown; key?: unknown }>(store, { op: 'claim', code, address });
      if (!reply.ok) return storeRefusal(trace, route, reply);
      const view = viewOf(reply.value?.view);
      const made = reply.value?.key;
      if (!view || typeof made !== 'string' || tokenKind(made) !== 'k') return refuse(trace, 503, 'busy', 'The profile store gave no key.');
      if (typeof view.profileId === 'string') forget(view.profileId);
      return send(201, { profile: viewBody(view), key: made, note: 'The key is shown once. Send it as Authorization: Bearer <key>, never in an address.' });
    }
  }

  if (key === null) return refuse(trace, 401, 'invalid_token', `This route needs a key. ${KEY_HELP}`, { 'www-authenticate': 'Bearer' });
  const grantId = key.grantId;
  switch (route.name) {
    case 'get': {
      const reply = await askStore<unknown>(store, { op: 'get', grantId });
      if (!reply.ok) return storeRefusal(trace, route, reply);
      const view = viewOf(reply.value);
      return view ? send(200, viewBody(view)) : refuse(trace, 503, 'busy', 'The profile store gave no profile.');
    }
    case 'set': {
      if (body && Object.hasOwn(body, 'learning')) {
        const change = learningChange(body.learning);
        if (!change || Object.keys(body).some((name) => name !== 'learning')) {
          return refuse(trace, 400, 'bad-argument', 'Send a nonempty learning object by itself; ordinary favourites or settings use a separate request.');
        }
        const reply = await askStore<unknown>(store, { op: 'memory-control', grantId, change });
        if (!reply.ok) return storeRefusal(trace, route, reply);
        forget(key.profileId);
        const view = viewOf(reply.value);
        return view ? send(200, viewBody(view)) : send(200, { saved: true });
      }
      const resolved = resolveChange(body ?? {}, VOCAB, key.prefs);
      if (!resolved.ok) return refuse(trace, 400, resolved.code, resolved.why);
      const reply = await askStore<unknown>(store, { op: 'set', grantId, change: resolved.change });
      if (!reply.ok) return storeRefusal(trace, route, reply);
      forget(key.profileId);
      const view = viewOf(reply.value);
      return view ? send(200, viewBody(view)) : send(200, { saved: true });
    }
    case 'observe': {
      const turn = userTurnOf(body);
      if (!turn) return refuse(trace, 400, 'bad-argument', 'Send user_input (at most 2,000 characters), an opaque turn_id, and optional evidence-linked inferences. The full turn is at most 3,500 UTF-8 bytes.');
      const reply = await askStore<{ view?: unknown; duplicate?: unknown; learned?: unknown }>(store, { op: 'observe', grantId, turn });
      if (!reply.ok) return storeRefusal(trace, route, reply);
      const view = viewOf(reply.value?.view);
      if (!view || typeof reply.value.duplicate !== 'boolean' || !Number.isSafeInteger(reply.value.learned) || (reply.value.learned as number) < 0) {
        return refuse(trace, 503, 'busy', 'The profile store gave no observation result.');
      }
      forget(key.profileId);
      return send(200, { ...viewBody(view), observation: { duplicate: reply.value.duplicate, learned: reply.value.learned, enabled: view.memory?.learning.enabled !== false } });
    }
    case 'delete': {
      const reply = await askStore<unknown>(store, { op: 'delete', grantId });
      if (!reply.ok) return storeRefusal(trace, route, reply);
      forget(key.profileId);
      return send(204, null);
    }
    case 'export': {
      const reply = await askStore<unknown>(store, { op: 'export', grantId });
      if (!reply.ok) return storeRefusal(trace, route, reply);
      return send(200, reply.value ?? {}, { 'content-disposition': 'attachment; filename="shortstop-profile.json"' });
    }
    case 'link': {
      const reply = await askStore<{ code?: unknown; expiresIn?: unknown }>(store, { op: 'link-make', grantId });
      if (!reply.ok) return storeRefusal(trace, route, reply);
      const code = linkCodeOf(reply.value?.code);
      if (!code) return refuse(trace, 503, 'busy', 'The profile store gave no code.');
      const expires = typeof reply.value.expiresIn === 'number' && reply.value.expiresIn > 0 ? Math.round(reply.value.expiresIn) : 600;
      return send(201, { code, expires_in: expires });
    }
    case 'disconnect': {
      let target = appPath?.[1] ?? '';
      try {
        target = decodeURIComponent(target);
      } catch {
        // refused below by its shape
      }
      if (!APP_ID.test(target)) return refuse(trace, 404, 'no-match', 'No such app on this profile.');
      if (target === grantId) {
        return refuse(trace, 400, 'bad-argument', 'That is the key making this request. DELETE /api/profile deletes the profile and this key; POST /oauth/revoke with this key ends only the key.');
      }
      const reply = await askStore<unknown>(store, { op: 'disconnect', grantId, target });
      if (!reply.ok) return storeRefusal(trace, route, reply);
      forget(key.profileId);
      return send(204, null);
    }
  }
  return refuse(trace, 404, 'not_found', 'No such route.');
}
