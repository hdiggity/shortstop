// worker/test/profile-oauth.test.ts
// Sign-in (WP15): the metadata documents, /oauth/authorize's no-page callbacks and one-click page, the error pages,
// client documents, /oauth/approve, /oauth/token, /oauth/register and /oauth/revoke. The profile store is a recording
// stub, client documents come from a stubbed fetch (the two recorded ones are in fixtures/oauth/), and every token is
// minted here under a throwaway TOKEN_MAC_KEY.

import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import { PROFILES_OP } from '../src/mcp/contracts.ts';
import type { ProfileEnv, ProfileOp, ProfileReply } from '../src/mcp/contracts.ts';
import { USER_AGENT } from '../src/fetcher.ts';
import { resetCounts } from '../src/mcp/limit.ts';
import { resetCallers } from '../src/profile/gate.ts';
import { AUTHORIZATION_SERVER, PROTECTED_RESOURCE, docAddress, handleOAuth, isOAuthPath, resetClientDocs, sameRedirect } from '../src/profile/oauth.ts';
import { STYLE, STYLE_HASH, approvalPage, errorPage, pageCsp, pageHtml } from '../src/profile/page.ts';

// ---- a throwaway key and tokens minted under it ----

/** A response's JSON body, untyped: tests read fields straight off it. */
const read = async (res: Response | null | undefined): Promise<any> => (res ? res.json() : undefined);

const KEY_BYTES = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 255));
const TEST_KEY = KEY_BYTES.toString('base64');

function mint(kind: 'a' | 'r' | 'k', seed: string): string {
  const random = createHash('sha256').update(seed).digest().toString('base64url').slice(0, 43);
  const signed = `sst_${kind}_${random}`;
  return signed + createHmac('sha256', KEY_BYTES).update(signed).digest().subarray(0, 8).toString('base64url');
}
/** The right shape with a MAC that does not hold. */
const forged = (kind: 'a' | 'r' | 'k', seed: string): string => `${mint(kind, seed).slice(0, 49)}AAAAAAAAAAA`;

const CLI = 'cli_0123456789ABCDEFGHJKMNPQRS';
const CODE = 'c'.repeat(43);
const HANDLE = 'h'.repeat(43);
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const IP = '203.0.113.77';
const CHATGPT_DOC = readFileSync(new URL('./fixtures/oauth/chatgpt-client.json', import.meta.url), 'utf8');
const CLAUDE_CODE_DOC = readFileSync(new URL('./fixtures/oauth/claude-code-client-metadata.json', import.meta.url), 'utf8');
const TOKENS = { access_token: mint('a', 'issued'), token_type: 'Bearer', expires_in: 3600, refresh_token: mint('r', 'issued'), scope: 'profile' };

// ---- a recording store and environment ----

type Answer = (op: ProfileOp) => ProfileReply;
const ok = <T>(value: T): ProfileReply<T> => ({ ok: true, value });
const no = (code: 'invalid_token' | 'invalid_grant' | 'invalid_client' | 'bad-argument' | 'busy' | 'refused', why = 'no'): ProfileReply => ({ ok: false, code, why });

/** The store's usual answers: a cli_ client registered for `redirects`, codes and handles minted, tokens issued. */
function answers(redirects: string[], extra: Partial<Record<ProfileOp['op'], Answer>> = {}): Answer {
  return (op) => {
    const own = extra[op.op];
    if (own) return own(op);
    switch (op.op) {
      case 'client': return op.clientId === CLI ? ok({ redirectUris: redirects, name: null }) : no('invalid_client');
      case 'count': return ok({});
      case 'authorize': return ok(op.pending ? { handle: HANDLE } : { code: CODE });
      case 'approve': return ok({ code: CODE, request: { clientId: CLI, redirectUri: redirects[0], challenge: CHALLENGE, resource: 'https://shortstop.sh/mcp', scope: 'profile', label: 'app.example.com', state: 'st8' } });
      case 'exchange': case 'refresh': return ok(TOKENS);
      case 'register': return ok({ clientId: CLI });
      case 'revoke': return ok({});
      default: return no('bad-argument');
    }
  };
}

function setup(answer: Answer = answers(['https://claude.ai/api/mcp/auth_callback']), limit?: boolean) {
  const ops: ProfileOp[] = [];
  const env = {
    PROFILES: {
      getByName(name: string) {
        assert.equal(name, 'profiles');
        return {
          async fetch(url: string, init?: RequestInit): Promise<Response> {
            assert.equal(url, PROFILES_OP);
            const op = JSON.parse(String(init?.body)) as ProfileOp;
            ops.push(op);
            return Response.json(answer(op));
          },
        };
      },
    },
    TOKEN_MAC_KEY: TEST_KEY,
    ...(limit === undefined ? {} : { CALLS: { limit: async () => ({ success: limit }) } }),
  } as unknown as ProfileEnv;
  return { env, ops };
}

// ---- a stubbed fetch for client documents ----

interface Fetched { url: string; init: RequestInit | undefined }
let fetched: Fetched[] = [];
const realFetch = globalThis.fetch;
function serveDocs(docs: Record<string, string | (() => Response)>): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    fetched.push({ url, init });
    const doc = docs[url];
    if (doc === undefined) return new Response('not found', { status: 404 });
    return typeof doc === 'function' ? doc() : new Response(doc, { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

// ---- console lines, kept to check what they hold ----

let lines: string[] = [];
const realLog = console.log;
const realWarn = console.warn;
const realError = console.error;

beforeEach(() => {
  resetClientDocs();
  resetCallers();
  resetCounts();
  fetched = [];
  lines = [];
  const keep = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  console.log = keep;
  console.warn = keep;
  console.error = keep;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.log = realLog;
  console.warn = realWarn;
  console.error = realError;
});

const NOW = 1_800_000_000_000;
const now = () => NOW;

function authorizeUrl(params: Record<string, string | null>): string {
  const base: Record<string, string> = {
    response_type: 'code', client_id: CLI, redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 'st8', resource: 'https://shortstop.sh/mcp', scope: 'profile',
  };
  const merged = { ...base, ...params };
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(merged)) if (v !== null) q.set(k, v);
  return `https://shortstop.sh/oauth/authorize?${q}`;
}

const get = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers });
const form = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
  new Request(`https://shortstop.sh${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(fields).toString() });

function locationOf(res: Response): URL {
  const at = res.headers.get('location');
  assert.ok(at, 'a Location header');
  return new URL(at);
}

/** No console line holds any of these. */
function assertQuiet(secrets: string[]): void {
  for (const line of lines) for (const s of secrets) assert.ok(!line.includes(s), `a console line holds ${s.slice(0, 12)}...: ${line}`);
}

// ---- metadata ----

test('both protected resource documents and the authorization server document, field by field', async () => {
  const { env, ops } = setup();
  for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
    const res = await handleOAuth(get(`https://shortstop.sh${path}`), env, now);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=300');
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(await read(res), {
      resource: 'https://shortstop.sh/mcp',
      authorization_servers: ['https://shortstop.sh'],
      scopes_supported: ['profile'],
      bearer_methods_supported: ['header'],
      resource_name: 'Shortstop',
    });
  }
  const res = await handleOAuth(get('https://shortstop.sh/.well-known/oauth-authorization-server'), env, now);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=300');
  assert.deepEqual(await read(res), {
    issuer: 'https://shortstop.sh',
    authorization_endpoint: 'https://shortstop.sh/oauth/authorize',
    token_endpoint: 'https://shortstop.sh/oauth/token',
    registration_endpoint: 'https://shortstop.sh/oauth/register',
    revocation_endpoint: 'https://shortstop.sh/oauth/revoke',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['profile'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  });
  assert.deepEqual({ ...PROTECTED_RESOURCE }.resource, 'https://shortstop.sh/mcp');
  assert.equal(AUTHORIZATION_SERVER.issuer, 'https://shortstop.sh');
  assert.equal(ops.length, 0, 'metadata costs no store op');
});

test('isOAuthPath takes /oauth/* and the three metadata paths only', () => {
  for (const p of ['/oauth/authorize', '/oauth/token', '/oauth/x', '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server']) {
    assert.ok(isOAuthPath(p), p);
  }
  for (const p of ['/oauth', '/mcp', '/api/profile', '/.well-known/openid-configuration', '/.well-known/mcp']) assert.ok(!isOAuthPath(p), p);
});

// ---- no-page callbacks ----

test('every no-page callback gets a 302 with code, state and iss', async () => {
  const hosted = [
    ['https://claude.ai/api/mcp/auth_callback', 'Claude'],
    ['https://chatgpt.com/connector_platform_oauth_redirect', 'ChatGPT'],
    ['https://chatgpt.com/connector/oauth/abc_DEF-123', 'ChatGPT'],
    ['https://www.cursor.com/agents/mcp/oauth/callback', 'www.cursor.com'],
  ];
  for (const [redirect, label] of hosted) {
    const { env, ops } = setup(answers([redirect]));
    const res = await handleOAuth(get(authorizeUrl({ redirect_uri: redirect })), env, now);
    assert.equal(res.status, 302, redirect);
    const to = locationOf(res);
    assert.equal(`${to.origin}${to.pathname}`, redirect);
    assert.equal(to.searchParams.get('code'), CODE);
    assert.equal(to.searchParams.get('state'), 'st8');
    assert.equal(to.searchParams.get('iss'), 'https://shortstop.sh');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(ops.map((o) => o.op), ['client', 'authorize']);
    const asked = ops[1] as Extract<ProfileOp, { op: 'authorize' }>;
    assert.equal(asked.pending, false);
    assert.equal(asked.request.label, label);
    assert.equal(asked.request.redirectUri, redirect);
    assert.equal(asked.request.resource, 'https://shortstop.sh/mcp');
    assert.equal(asked.request.challenge, CHALLENGE);
  }
});

test("Claude Code's recorded client document is accepted, and its loopback redirect gets no page on any port", async () => {
  const id = 'https://claude.ai/oauth/claude-code-client-metadata';
  for (const redirect of ['http://localhost:53682/callback', 'http://127.0.0.1:61001/callback', 'http://localhost/callback']) {
    resetClientDocs();
    serveDocs({ [id]: CLAUDE_CODE_DOC });
    const { env, ops } = setup();
    const res = await handleOAuth(get(authorizeUrl({ client_id: id, redirect_uri: redirect }), { 'cf-connecting-ip': IP }), env, now);
    assert.equal(res.status, 302, redirect);
    const to = locationOf(res);
    assert.equal(to.href.split('?')[0], redirect);
    assert.equal(to.searchParams.get('code'), CODE);
    assert.equal(to.searchParams.get('iss'), 'https://shortstop.sh');
    assert.deepEqual(ops.map((o) => o.op), ['count', 'authorize']);
    assert.equal((ops[0] as Extract<ProfileOp, { op: 'count' }>).address, IP);
    assert.equal((ops[1] as Extract<ProfileOp, { op: 'authorize' }>).request.label, 'Claude Code');
  }
});

test("ChatGPT's recorded document is accepted though it names private_key_jwt, since it lists none", async () => {
  const id = 'https://chatgpt.com/oauth/client.json';
  serveDocs({ [id]: CHATGPT_DOC });
  const { env, ops } = setup();
  const res = await handleOAuth(get(authorizeUrl({ client_id: id, redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' })), env, now);
  assert.equal(res.status, 302);
  assert.equal(locationOf(res).searchParams.get('code'), CODE);
  assert.equal((ops.at(-1) as Extract<ProfileOp, { op: 'authorize' }>).request.label, 'ChatGPT');
});

test('a document naming private_key_jwt without none is refused', async () => {
  const id = 'https://app.example.com/oauth/client.json';
  const doc = JSON.parse(CHATGPT_DOC);
  doc.client_id = id;
  doc.redirect_uris = ['https://app.example.com/cb'];
  doc.token_endpoint_auth_methods_supported = ['private_key_jwt'];
  serveDocs({ [id]: JSON.stringify(doc) });
  const { env, ops } = setup();
  const res = await handleOAuth(get(authorizeUrl({ client_id: id, redirect_uri: 'https://app.example.com/cb' })), env, now);
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('location'), null);
  assert.ok(!ops.some((o) => o.op === 'authorize'));
  delete doc.token_endpoint_auth_methods_supported;
  resetClientDocs();
  serveDocs({ [id]: JSON.stringify(doc) });
  const again = await handleOAuth(get(authorizeUrl({ client_id: id, redirect_uri: 'https://app.example.com/cb' })), env, now);
  assert.equal(again.status, 400);
});

// ---- the one-click page ----

test('an unknown https redirect gets the one-click page, with its CSP and framing refused', async () => {
  const redirect = 'https://app.example.com/oauth/cb';
  const { env, ops } = setup(answers([redirect]));
  const res = await handleOAuth(get(authorizeUrl({ redirect_uri: redirect })), env, now);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('location'), null);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('cache-control'), 'no-store, no-transform');
  assert.equal(res.headers.get('set-cookie'), null);
  const csp = res.headers.get('content-security-policy') ?? '';
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.ok(csp.includes(`form-action 'self' https://app.example.com;`), csp);
  assert.ok(csp.includes(`style-src '${STYLE_HASH}'`), csp);
  const html = await res.text();
  assert.ok(html.includes('app.example.com'));
  assert.ok(html.includes(`name="handle" value="${HANDLE}"`));
  assert.ok(html.includes('action="/oauth/approve"'));
  assert.ok(html.includes('chosen favourites and settings, learns sports interests from user turns your app sends'));
  assert.ok(html.includes('Learning starts on; you can pause or clear it.'));
  assert.ok(html.includes('No full questions, transcripts, email or password are stored.'));
  assert.ok(html.includes('href="/privacy"'));
  assert.ok(!/<script/i.test(html));
  const asked = ops.at(-1) as Extract<ProfileOp, { op: 'authorize' }>;
  assert.equal(asked.pending, true);
  assert.equal(asked.request.label, 'app.example.com');
});

test('vscode.dev/redirect gets the page, not a code', async () => {
  const redirect = 'https://vscode.dev/redirect';
  const { env } = setup(answers([redirect]));
  const res = await handleOAuth(get(authorizeUrl({ redirect_uri: redirect })), env, now);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('location'), null);
  assert.ok((res.headers.get('content-security-policy') ?? '').includes("form-action 'self' https://vscode.dev;"));
});

test('a loopback redirect matches on any port; another path does not; another app on loopback gets the page', async () => {
  const { env } = setup(answers(['http://127.0.0.1/cb']));
  const res = await handleOAuth(get(authorizeUrl({ redirect_uri: 'http://127.0.0.1:61234/cb' })), env, now);
  assert.equal(res.status, 200, 'a cli_ app on this computer gets the page');
  assert.ok((res.headers.get('content-security-policy') ?? '').includes("form-action 'self' http://127.0.0.1:61234;"));
  assert.match(await res.text(), /an app on this computer/i);
  const other = await handleOAuth(get(authorizeUrl({ redirect_uri: 'http://127.0.0.1:61234/other' })), env, now);
  assert.equal(other.status, 400);
  assert.equal(other.headers.get('location'), null);
  assert.ok(sameRedirect('http://localhost:1/x', 'http://localhost/x'));
  assert.ok(!sameRedirect('http://localhost:1/x', 'http://127.0.0.1/x'));
  assert.ok(!sameRedirect('https://a.example/x', 'https://a.example/x/'));
  const v6 = setup(answers(['http://[::1]/cb']));
  const ipv6 = await handleOAuth(get(authorizeUrl({ redirect_uri: 'http://[::1]:5000/cb' })), v6.env, now);
  assert.equal(ipv6.status, 200);
  assert.ok((ipv6.headers.get('content-security-policy') ?? '').includes("form-action 'self' http:;"));
});

test('http off loopback, custom schemes and fragments are refused with no store op and no redirect', async () => {
  for (const redirect of ['http://app.example.com/cb', 'myapp://cb', 'https://app.example.com/cb#x', 'https://u:p@app.example.com/cb', 'javascript:alert(1)']) {
    const { env, ops } = setup(answers([redirect]));
    const res = await handleOAuth(get(authorizeUrl({ redirect_uri: redirect })), env, now);
    assert.equal(res.status, 400, redirect);
    assert.equal(res.headers.get('location'), null);
    assert.ok(!(await res.text()).includes('href="'), 'no link back to an unchecked address');
    assert.equal(ops.length, 0);
  }
});

test('every error to a page client is a 400 page with a plain link back and no Location; no-page callbacks 302', async () => {
  const page = 'https://app.example.com/cb';
  const hosted = 'https://claude.ai/api/mcp/auth_callback';
  const cases: Array<[string, Record<string, string | null>, Partial<Record<ProfileOp['op'], Answer>>]> = [
    ['unsupported_response_type', { response_type: 'token' }, {}],
    ['invalid_request', { response_type: null }, {}],
    ['invalid_request', { code_challenge_method: 'plain' }, {}],
    ['invalid_request', { code_challenge_method: null }, {}],
    ['invalid_request', { code_challenge: 'short' }, {}],
    ['invalid_target', { resource: 'https://other.example/mcp' }, {}],
    ['temporarily_unavailable', {}, { authorize: () => ({ ok: false, code: 'busy', why: 'Too many sign-ins from this network this hour.', retryAfterS: 900 }) }],
  ];
  for (const [error, params, extra] of cases) {
    const a = setup(answers([page, hosted], extra));
    const res = await handleOAuth(get(authorizeUrl({ ...params, redirect_uri: page })), a.env, now);
    assert.equal(res.status, 400, `${error} ${JSON.stringify(params)}`);
    assert.equal(res.headers.get('location'), null);
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    const html = await res.text();
    const link = /<a class="back" href="([^"]+)"/.exec(html);
    assert.ok(link, 'a plain link back');
    const back = new URL(link[1].replace(/&amp;/g, '&'));
    assert.equal(`${back.origin}${back.pathname}`, page);
    assert.equal(back.searchParams.get('error'), error);
    assert.equal(back.searchParams.get('state'), 'st8');
    assert.equal(back.searchParams.get('iss'), 'https://shortstop.sh');
    assert.ok(html.includes('app.example.com'), 'names the destination host');

    const b = setup(answers([page, hosted], extra));
    const hop = await handleOAuth(get(authorizeUrl({ ...params, redirect_uri: hosted })), b.env, now);
    assert.equal(hop.status, 302, `no-page ${error}`);
    const to = locationOf(hop);
    assert.equal(to.searchParams.get('error'), error);
    assert.equal(to.searchParams.get('state'), 'st8');
    assert.equal(to.searchParams.get('iss'), 'https://shortstop.sh');
    assert.equal(to.searchParams.get('code'), null);
  }
});

test('an unknown client or an unregistered redirect gets a 400 page with no link and no Location', async () => {
  const { env } = setup(answers(['https://app.example.com/cb']));
  const unknown = await handleOAuth(get(authorizeUrl({ client_id: 'cli_ZZZZZZZZZZZZZZZZZZZZZZZZZZ', redirect_uri: 'https://app.example.com/cb' })), env, now);
  assert.equal(unknown.status, 400);
  assert.equal(unknown.headers.get('location'), null);
  assert.ok(!(await unknown.text()).includes('<a '));
  const unlisted = await handleOAuth(get(authorizeUrl({ redirect_uri: 'https://evil.example/cb' })), env, now);
  assert.equal(unlisted.status, 400);
  assert.equal(unlisted.headers.get('location'), null);
  assert.ok(!(await unlisted.text()).includes('evil.example'));
  const missing: Array<Record<string, string | null>> = [{ client_id: null }, { redirect_uri: null }];
  for (const params of missing) {
    const res = await handleOAuth(get(authorizeUrl(params)), env, now);
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('location'), null);
  }
});

// ---- client documents ----

test('a client document is fetched with the honest user agent, no redirects, and must list the redirect', async () => {
  const id = 'https://app.example.com/oauth/client.json';
  const doc = JSON.stringify({ client_id: id, redirect_uris: ['https://app.example.com/cb'], client_name: 'App' });
  serveDocs({ [id]: doc });
  const { env, ops } = setup();
  const res = await handleOAuth(get(authorizeUrl({ client_id: id, redirect_uri: 'https://app.example.com/cb' })), env, now);
  assert.equal(res.status, 200);
  assert.equal(fetched.length, 1);
  const headers = new Headers(fetched[0].init?.headers);
  assert.equal(headers.get('user-agent'), USER_AGENT);
  assert.equal(USER_AGENT, 'ShortstopBot/0.1 (+https://shortstop.sh/bot)');
  assert.equal(fetched[0].init?.redirect, 'manual');
  assert.ok(fetched[0].init?.signal, 'a timeout');
  assert.equal((ops.at(-1) as Extract<ProfileOp, { op: 'authorize' }>).request.label, 'app.example.com', 'the label is the host, never client_name');

  const unlisted = await handleOAuth(get(authorizeUrl({ client_id: id, redirect_uri: 'https://app.example.com/other' })), env, now);
  assert.equal(unlisted.status, 400);
  assert.equal(fetched.length, 1, 'the document is cached for the hour');
});

test('an uncached document costs one count op before its fetch; busy means no fetch; cached costs neither', async () => {
  const id = 'https://app.example.com/oauth/client.json';
  serveDocs({ [id]: JSON.stringify({ client_id: id, redirect_uris: ['https://app.example.com/cb'] }) });
  const busy = setup(answers([], { count: () => ({ ok: false, code: 'busy', why: 'Too many.', retryAfterS: 600 }) }));
  const refused = await handleOAuth(get(authorizeUrl({ client_id: id, redirect_uri: 'https://app.example.com/cb' }), { 'cf-connecting-ip': IP }), busy.env, now);
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get('location'), null);
  assert.equal(fetched.length, 0, 'no fetch when the count is refused');
  assert.deepEqual(busy.ops.map((o) => o.op), ['count']);

  const fine = setup();
  const res = await handleOAuth(get(authorizeUrl({ client_id: id, redirect_uri: 'https://app.example.com/cb' }), { 'cf-connecting-ip': IP }), fine.env, now);
  assert.equal(res.status, 200);
  assert.deepEqual(fine.ops.map((o) => o.op), ['count', 'authorize']);
  assert.equal(fetched.length, 1);
  await handleOAuth(get(authorizeUrl({ client_id: id, redirect_uri: 'https://app.example.com/cb' })), fine.env, now);
  assert.deepEqual(fine.ops.map((o) => o.op), ['count', 'authorize', 'authorize']);
  assert.equal(fetched.length, 1);
  const later = () => NOW + 3_600_001;
  await handleOAuth(get(authorizeUrl({ client_id: id, redirect_uri: 'https://app.example.com/cb' })), fine.env, later);
  assert.equal(fetched.length, 2, 'fetched again after the hour');
});

test('a document over 5,120 bytes is cut off and refused, and the rest is never read', async () => {
  const id = 'https://app.example.com/oauth/client.json';
  let pulled = 0;
  let cancelled = false;
  serveDocs({
    [id]: () => new Response(new ReadableStream<Uint8Array>({
      pull(c) {
        pulled += 1024;
        c.enqueue(new TextEncoder().encode(' '.repeat(1024)));
        if (pulled >= 1_000_000) c.close();
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 })),
  });
  const { env } = setup();
  const res = await handleOAuth(get(authorizeUrl({ client_id: id, redirect_uri: 'https://app.example.com/cb' })), env, now);
  assert.equal(res.status, 400);
  assert.ok(cancelled, 'the stream was cancelled');
  assert.ok(pulled <= 6 * 1024, `read ${pulled} bytes`);

  resetClientDocs();
  const body = JSON.stringify({ client_id: id, redirect_uris: ['https://app.example.com/cb'], pad: 'x'.repeat(5200) });
  serveDocs({ [id]: body });
  const big = await handleOAuth(get(authorizeUrl({ client_id: id, redirect_uri: 'https://app.example.com/cb' })), env, now);
  assert.equal(big.status, 400);
  resetClientDocs();
  const fits = JSON.stringify({ client_id: id, redirect_uris: ['https://app.example.com/cb'], pad: 'x'.repeat(4900) });
  assert.ok(Buffer.byteLength(fits) <= 5120);
  serveDocs({ [id]: fits });
  assert.equal((await handleOAuth(get(authorizeUrl({ client_id: id, redirect_uri: 'https://app.example.com/cb' })), env, now)).status, 200);
});

test('a document whose client_id differs from its address is refused, as is a redirect or an error status', async () => {
  const id = 'https://app.example.com/oauth/client.json';
  for (const serve of [
    () => Response.json({ client_id: 'https://app.example.com/other.json', redirect_uris: ['https://app.example.com/cb'] }),
    () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/doc' } }),
    () => new Response('{}', { status: 500 }),
    () => new Response('not json'),
  ]) {
    resetClientDocs();
    serveDocs({ [id]: serve });
    const { env, ops } = setup();
    const res = await handleOAuth(get(authorizeUrl({ client_id: id, redirect_uri: 'https://app.example.com/cb' })), env, now);
    assert.equal(res.status, 400);
    assert.ok(!ops.some((o) => o.op === 'authorize'));
  }
});

test('a client_id address with a query, fragment, user info, port, dot segment, IP literal or Shortstop host is refused with no fetch', async () => {
  serveDocs({});
  const bad = [
    'https://app.example.com/doc?x=1', 'https://app.example.com/doc?', 'https://app.example.com/doc#f', 'https://u:p@app.example.com/doc',
    'https://app.example.com:8443/doc', 'https://app.example.com:443/doc', 'https://app.example.com/a/../doc', 'https://app.example.com/./doc',
    'https://app.example.com/a/%2e%2e/doc', 'https://192.0.2.1/doc', 'https://[2001:db8::1]/doc', 'https://shortstop.sh/doc',
    'https://www.shortstop.sh/doc', 'http://app.example.com/doc', 'https://app.example.com/', 'https://APP.example.com/doc',
    'https://localhost/doc', 'https://app.example.com./doc', 'https://intranet/doc', 'not a url',
  ];
  for (const id of bad) {
    assert.equal(docAddress(id), null, id);
    const { env, ops } = setup();
    const res = await handleOAuth(get(authorizeUrl({ client_id: id, redirect_uri: 'https://app.example.com/cb' })), env, now);
    assert.equal(res.status, 400, id);
    assert.equal(ops.length, 0, id);
  }
  assert.equal(fetched.length, 0);
  assert.ok(docAddress('https://app.example.com/oauth/client.json'));
});

// ---- /oauth/approve ----

test('approve turns a pending handle into a 302 with code, state and iss', async () => {
  const redirect = 'https://app.example.com/cb';
  const { env, ops } = setup(answers([redirect]));
  const res = await handleOAuth(form('/oauth/approve', { handle: HANDLE }, { 'sec-fetch-site': 'same-origin' }), env, now);
  assert.equal(res.status, 302);
  const to = locationOf(res);
  assert.equal(`${to.origin}${to.pathname}`, redirect);
  assert.equal(to.searchParams.get('code'), CODE);
  assert.equal(to.searchParams.get('state'), 'st8');
  assert.equal(to.searchParams.get('iss'), 'https://shortstop.sh');
  assert.deepEqual(ops, [{ op: 'approve', handle: HANDLE }]);
});

test('approve refuses a cross-site post, a bad handle and an expired one, without redirecting', async () => {
  const { env, ops } = setup(answers(['https://app.example.com/cb'], { approve: () => no('invalid_grant', 'This request is unknown, used or expired.') }));
  const cross = await handleOAuth(form('/oauth/approve', { handle: HANDLE }, { 'sec-fetch-site': 'cross-site' }), env, now);
  assert.equal(cross.status, 403);
  assert.equal(ops.length, 0);
  const bad = await handleOAuth(form('/oauth/approve', { handle: 'nope' }), env, now);
  assert.equal(bad.status, 400);
  assert.equal(ops.length, 0);
  const expired = await handleOAuth(form('/oauth/approve', { handle: HANDLE }), env, now);
  assert.equal(expired.status, 400);
  assert.equal(expired.headers.get('location'), null);
  const getIt = await handleOAuth(get('https://shortstop.sh/oauth/approve'), env, now);
  assert.equal(getIt.status, 405);
  const head = await handleOAuth(new Request(authorizeUrl({}), { method: 'HEAD' }), env, now);
  assert.equal(head.status, 405, 'authorize mints nothing on HEAD');
  assert.deepEqual(ops.map((o) => o.op), ['approve'], 'only the expired approval reached the store');
});

// ---- /oauth/token ----

test('the token endpoint exchanges a code and answers with no-store', async () => {
  const { env, ops } = setup();
  const res = await handleOAuth(form('/oauth/token', {
    grant_type: 'authorization_code', code: CODE, code_verifier: VERIFIER, redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    client_id: CLI, resource: 'https://shortstop.sh/mcp',
  }), env, now);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await read(res), TOKENS);
  assert.deepEqual(ops, [{ op: 'exchange', code: CODE, verifier: VERIFIER, clientId: CLI, redirectUri: 'https://claude.ai/api/mcp/auth_callback', resource: 'https://shortstop.sh/mcp' }]);
  assertQuiet([CODE, VERIFIER, CLI, TOKENS.access_token, TOKENS.refresh_token]);
});

test('client_assertion and client_assertion_type are ignored, as if absent', async () => {
  const fields = {
    grant_type: 'authorization_code', code: CODE, code_verifier: VERIFIER, redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
    client_id: 'https://chatgpt.com/oauth/client.json',
  };
  const plain = setup();
  const a = await handleOAuth(form('/oauth/token', fields), plain.env, now);
  const signed = setup();
  const b = await handleOAuth(form('/oauth/token', {
    ...fields,
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    client_assertion: 'eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJ4In0.c2ln',
  }), signed.env, now);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual(await read(b), await read(a));
  assert.deepEqual(signed.ops, plain.ops);
  assert.deepEqual(Object.keys(signed.ops[0]).sort(), ['clientId', 'code', 'op', 'redirectUri', 'resource', 'verifier']);
});

test('refresh needs client_id and a real refresh token; errors are RFC 6749 JSON', async () => {
  const { env, ops } = setup();
  const noClient = await handleOAuth(form('/oauth/token', { grant_type: 'refresh_token', refresh_token: mint('r', 'one') }), env, now);
  assert.equal(noClient.status, 400);
  assert.equal(noClient.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await read(noClient), { error: 'invalid_request', error_description: 'client_id is required.' });
  assert.equal(ops.length, 0);
  const forgedOne = await handleOAuth(form('/oauth/token', { grant_type: 'refresh_token', refresh_token: forged('r', 'one'), client_id: CLI }), env, now);
  assert.equal((await read(forgedOne)).error, 'invalid_grant');
  const access = await handleOAuth(form('/oauth/token', { grant_type: 'refresh_token', refresh_token: mint('a', 'one'), client_id: CLI }), env, now);
  assert.equal((await read(access)).error, 'invalid_grant');
  assert.equal(ops.length, 0, 'no store op for a forged or wrong-kind token');
  const fine = await handleOAuth(form('/oauth/token', { grant_type: 'refresh_token', refresh_token: mint('r', 'one'), client_id: CLI }), env, now);
  assert.equal(fine.status, 200);
  assert.deepEqual(ops, [{ op: 'refresh', token: mint('r', 'one'), clientId: CLI, resource: 'https://shortstop.sh/mcp' }]);
  const kinds = [
    [{ grant_type: 'password' }, 'unsupported_grant_type'],
    [{ grant_type: 'authorization_code', code: CODE, code_verifier: VERIFIER, client_id: CLI }, 'invalid_request'],
    [{ grant_type: 'authorization_code', code: CODE, code_verifier: 'short', redirect_uri: 'https://claude.ai/api/mcp/auth_callback', client_id: CLI }, 'invalid_grant'],
    [{ grant_type: 'authorization_code', code: CODE, code_verifier: VERIFIER, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', client_id: CLI, resource: 'https://other.example/mcp' }, 'invalid_target'],
  ] as const;
  for (const [fields, error] of kinds) {
    const res = await handleOAuth(form('/oauth/token', { client_id: CLI, ...fields }), env, now);
    assert.equal((await read(res)).error, error, JSON.stringify(fields));
  }
  const json = await handleOAuth(new Request('https://shortstop.sh/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }), env, now);
  assert.equal((await read(json)).error, 'invalid_request');
  const twice = await handleOAuth(new Request('https://shortstop.sh/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `grant_type=refresh_token&client_id=${CLI}&client_id=x` }), env, now);
  assert.equal((await read(twice)).error, 'invalid_request');
  const store = setup(answers([], { exchange: () => no('invalid_grant', 'The code is unknown, used or expired.'), refresh: () => ({ ok: false, code: 'busy', why: 'busy', retryAfterS: 30 }) }));
  const used = await handleOAuth(form('/oauth/token', { grant_type: 'authorization_code', code: CODE, code_verifier: VERIFIER, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', client_id: CLI }), store.env, now);
  assert.deepEqual(await read(used), { error: 'invalid_grant', error_description: 'The code is unknown, used or expired.' });
  const wait = await handleOAuth(form('/oauth/token', { grant_type: 'refresh_token', refresh_token: mint('r', 'two'), client_id: CLI }), store.env, now);
  assert.equal(wait.status, 429);
  assert.equal(wait.headers.get('retry-after'), '30');
  assert.equal((await read(wait)).error, 'temporarily_unavailable');
});

test('a 4,097-byte body is refused without reading on, by its length or by its stream', async () => {
  const { env, ops } = setup();
  let pulls = 0;
  let cancelled = false;
  const stream = () => new ReadableStream<Uint8Array>({
    pull(c) { pulls++; c.enqueue(new Uint8Array(1024).fill(97)); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const declared = new Request('https://shortstop.sh/oauth/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '4097' }, body: stream(), duplex: 'half',
  } as RequestInit);
  const res = await handleOAuth(declared, env, now);
  assert.equal(res.status, 413);
  assert.equal(pulls, 0, 'not one chunk read');
  assert.ok(cancelled);
  pulls = 0;
  cancelled = false;
  const endless = new Request('https://shortstop.sh/oauth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: stream(), duplex: 'half',
  } as RequestInit);
  const res2 = await handleOAuth(endless, env, now);
  assert.equal(res2.status, 413);
  assert.ok(cancelled);
  assert.ok(pulls <= 6, `${pulls} chunks read`);
  const exact = await handleOAuth(form('/oauth/revoke', { token: 'x'.repeat(4090) }), env, now);
  assert.equal(exact.status, 200, '4,096 bytes are read');
  assert.equal(ops.length, 0);
});

// ---- /oauth/register and /oauth/revoke ----

test('register takes https and loopback redirects only and answers a public client', async () => {
  const { env, ops } = setup();
  const send = (body: unknown, type = 'application/json') =>
    handleOAuth(new Request('https://shortstop.sh/oauth/register', { method: 'POST', headers: { 'content-type': type, 'cf-connecting-ip': IP }, body: JSON.stringify(body) }), env, now);
  const res = await send({ redirect_uris: ['http://127.0.0.1:33418/cb', 'https://app.example.com/cb'], client_name: 'An App\u0007', token_endpoint_auth_method: 'client_secret_basic' });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const doc = await read(res);
  assert.equal(doc.client_id, CLI);
  assert.equal(doc.token_endpoint_auth_method, 'none');
  assert.deepEqual(doc.redirect_uris, ['http://127.0.0.1:33418/cb', 'https://app.example.com/cb']);
  assert.equal(doc.client_name, 'An App');
  assert.deepEqual(ops, [{ op: 'register', doc: { redirectUris: ['http://127.0.0.1:33418/cb', 'https://app.example.com/cb'], name: 'An App' }, address: IP }]);
  for (const bad of [{ redirect_uris: ['myapp://cb'] }, { redirect_uris: ['http://app.example.com/cb'] }, { redirect_uris: [] }, { redirect_uris: Array(11).fill('https://a.example/cb') }, { client_name: 'x' }]) {
    const r = await send(bad);
    assert.equal(r.status, 400, JSON.stringify(bad).slice(0, 80));
    assert.equal((await read(r)).error, 'invalid_redirect_uri');
  }
  assert.equal((await read(await send({ redirect_uris: ['https://a.example/cb'] }, 'text/plain'))).error, 'invalid_client_metadata');
  assert.equal(ops.length, 1);
});

test('revoke answers 200 always and revokes only a real token', async () => {
  const { env, ops } = setup();
  for (const token of ['', 'junk', forged('a', 'r1'), mint('a', 'r1'), mint('r', 'r1')]) {
    const res = await handleOAuth(form('/oauth/revoke', { token, token_type_hint: 'access_token' }), env, now);
    assert.equal(res.status, 200);
  }
  assert.deepEqual(ops, [{ op: 'revoke', token: mint('a', 'r1') }, { op: 'revoke', token: mint('r', 'r1') }]);
  const busy = setup(answers([], { revoke: () => no('busy') }));
  assert.equal((await handleOAuth(form('/oauth/revoke', { token: mint('k', 'r2') }), busy.env, now)).status, 200);
});

// ---- the per-minute limit and tokens in addresses ----

test("Part A's limit refuses every /oauth/* route before any store op", async () => {
  const { env, ops } = setup(answers(['https://claude.ai/api/mcp/auth_callback']), false);
  const head = { 'cf-connecting-ip': IP };
  const requests = [
    get(authorizeUrl({}), head),
    form('/oauth/approve', { handle: HANDLE }, head),
    form('/oauth/token', { grant_type: 'refresh_token', refresh_token: mint('r', 'x'), client_id: CLI }, head),
    new Request('https://shortstop.sh/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json', ...head }, body: '{"redirect_uris":["https://a.example/cb"]}' }),
    form('/oauth/revoke', { token: mint('a', 'x') }, head),
  ];
  for (const request of requests) {
    const res = await handleOAuth(request, env, now);
    assert.equal(res.status, 429, new URL(request.url).pathname);
    assert.equal(res.headers.get('retry-after'), '60');
  }
  assert.equal(ops.length, 0);
  assert.equal(fetched.length, 0);
  assertQuiet([IP]);
});

test('a token in the address is refused on every /oauth/* route, and revoked once when its MAC holds', async () => {
  const real = mint('a', 'leaked');
  const { env, ops } = setup();
  const cases = [
    'https://shortstop.sh/oauth/token?access_token=abc',
    'https://shortstop.sh/oauth/register?key=',
    'https://shortstop.sh/oauth/revoke?token=x',
    `https://shortstop.sh/oauth/token?other=${forged('a', 'leaked')}`,
    'https://shortstop.sh/.well-known/oauth-authorization-server?token=1',
  ];
  for (const url of cases) {
    const res = await handleOAuth(new Request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: '' }), env, now);
    assert.equal(res.status, 400, url);
    assert.equal((await read(res)).error, 'token_in_url');
  }
  assert.equal(ops.length, 0, 'nothing real, nothing revoked');
  const page = await handleOAuth(get(`${authorizeUrl({})}&x=${real}`), env, now);
  assert.equal(page.status, 400);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  assert.match(await page.text(), /now revoked/);
  const json = await handleOAuth(form(`/oauth/token?token=${real}`, {}), env, now);
  assert.match((await read(json)).error_description, /now revoked/);
  assert.deepEqual(ops, [{ op: 'revoke', token: real }, { op: 'revoke', token: real }]);
  assertQuiet([real]);
});

// ---- what the console holds ----

test('no console line holds a token, code, handle, client id, label, address or network address', async () => {
  const id = 'https://claude.ai/oauth/claude-code-client-metadata';
  serveDocs({ [id]: CLAUDE_CODE_DOC });
  const { env } = setup(answers(['https://app.example.com/cb']));
  const head = { 'cf-connecting-ip': IP };
  await handleOAuth(get(authorizeUrl({ client_id: id, redirect_uri: 'http://localhost:4444/callback' }), head), env, now);
  await handleOAuth(get(authorizeUrl({ redirect_uri: 'https://app.example.com/cb' }), head), env, now);
  await handleOAuth(get(authorizeUrl({ redirect_uri: 'https://app.example.com/cb', response_type: 'token' }), head), env, now);
  await handleOAuth(form('/oauth/approve', { handle: HANDLE }, head), env, now);
  await handleOAuth(form('/oauth/token', { grant_type: 'refresh_token', refresh_token: mint('r', 'c'), client_id: CLI }, head), env, now);
  await handleOAuth(form('/oauth/revoke', { token: mint('a', 'c') }, head), env, now);
  assert.ok(lines.length >= 6);
  for (const line of lines) assert.doesNotThrow(() => JSON.parse(line), line);
  assertQuiet([IP, CODE, HANDLE, CLI, id, 'claude-code', 'Claude Code', 'app.example.com', 'localhost', 'st8', CHALLENGE, mint('r', 'c'), mint('a', 'c'), TOKENS.access_token]);
});

// ---- the pages themselves ----

test('the style hash is the SHA-256 of the one style block, and the pages carry nothing else to run', () => {
  assert.equal(STYLE_HASH, `sha256-${createHash('sha256').update(STYLE, 'utf8').digest('base64')}`);
  const html = pageHtml('app.example.com', HANDLE, 'https://app.example.com');
  assert.equal(html.match(/<style>/g)?.length, 1);
  assert.ok(html.includes(`<style>${STYLE}</style>`));
  assert.ok(!/<script|\son[a-z]+=|<img|<iframe|https?:\/\/(?!app\.example\.com)/i.test(html.replace(/<style>[\s\S]*<\/style>/, '')));
  assert.equal(pageCsp('https://app.example.com'), `default-src 'none'; style-src '${STYLE_HASH}'; font-src 'self'; form-action 'self' https://app.example.com; frame-ancestors 'none'; base-uri 'none'`);
  assert.ok(pageCsp(null).includes("form-action 'none'"));
  const injected = pageHtml('<b>x</b>', '"><script>', 'https://a.example');
  assert.ok(!injected.includes('<b>x</b>') && !injected.includes('"><script>'));
});

test('errorPage is a 400 with a plain link back and no Location; approvalPage is a 200 with its CSP', async () => {
  const back = 'https://app.example.com/cb?error=invalid_request&state=a%22b&iss=https%3A%2F%2Fshortstop.sh';
  const res = errorPage('app.example.com', back, 'invalid_request');
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('location'), null);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  const html = await res.text();
  assert.ok(html.includes(`href="${back.replace(/&/g, '&amp;')}"`));
  assert.ok(html.includes('Go back to app.example.com'));
  const noLink = await errorPage('app.example.com', 'javascript:alert(1)', 'invalid_request').text();
  assert.ok(!noLink.includes('href='));
  const page = approvalPage('app.example.com', HANDLE, 'https://app.example.com');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-security-policy'), pageCsp('https://app.example.com'));
});
