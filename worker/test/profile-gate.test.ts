// worker/test/profile-gate.test.ts
// The gate in front of handleMcp and bearer() for the HTTP API (WP15): the 401s and their exact headers, ChatGPT's
// pass-through, the cache of verified callers and forget(profileId), the surface, what passes through untouched, the
// 64 KiB cap, Part A's limit before verify, tokens in addresses and pasted into arguments, and what the console holds.
// The profile store is a recording stub; tokens are minted here under a throwaway TOKEN_MAC_KEY.

import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import { PROFILES_OP } from '../src/mcp/contracts.ts';
import type { Caller, ProfileEnv, ProfileOp, ProfileReply } from '../src/mcp/contracts.ts';
import { resetCounts } from '../src/mcp/limit.ts';
import { handleMcp } from '../src/mcp/protocol.ts';
import { SERVER_INFO } from '../src/mcp/server.ts';
import type { McpServer, ToolContext } from '../src/mcp/types.ts';
import { admitOnce, bearer, forget, gate, resetCallers, surfaceOf, tokenInUrl, toolAdmit } from '../src/profile/gate.ts';

/** A response's JSON body, untyped: tests read fields straight off it. */
const read = async (res: Response | null | undefined): Promise<any> => (res ? res.json() : undefined);

const KEY_BYTES = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 11 + 5) & 255));
const TEST_KEY = KEY_BYTES.toString('base64');

function mint(kind: 'a' | 'r' | 'k', seed: string): string {
  const random = createHash('sha256').update(seed).digest().toString('base64url').slice(0, 43);
  const signed = `sst_${kind}_${random}`;
  return signed + createHmac('sha256', KEY_BYTES).update(signed).digest().subarray(0, 8).toString('base64url');
}
const forged = (kind: 'a' | 'r' | 'k', seed: string): string => `${mint(kind, seed).slice(0, 49)}AAAAAAAAAAA`;

const PRM = 'https://shortstop.sh/.well-known/oauth-protected-resource/mcp';
const REQUIRED = `Bearer error="invalid_token", error_description="Authentication required for this tool", resource_metadata="${PRM}", scope="profile"`;
const INVALID = `Bearer error="invalid_token", error_description="The token expired or was revoked", resource_metadata="${PRM}"`;
const IP = '198.51.100.23';
const PROFILE_A = 'prf_AAAAAAAAAAAAAAAAAAAAAAAAAA';
const PROFILE_B = 'prf_BBBBBBBBBBBBBBBBBBBBBBBBBB';
const callerOf = (profileId: string, grant: string, via: 'oauth' | 'key' = 'oauth'): Caller => ({
  profileId, grantId: grant, app: via === 'key' ? 'API key' : 'Claude', via, prefs: { v: 1, favorites: { teams: ['team:nhl.nhl.BOS'], players: [], leagues: [], sports: [] } },
});

/** The store: `who` maps a token to its caller; anything else is invalid_token. */
function setup(who: Record<string, Caller> = {}, opts: { limit?: boolean; verify?: (op: ProfileOp) => ProfileReply } = {}) {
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
            if (op.op === 'verify') {
              if (opts.verify) return Response.json(opts.verify(op));
              const caller = who[op.token];
              return Response.json(caller ? { ok: true, value: caller } : { ok: false, code: 'invalid_token', why: 'unknown, revoked or expired' });
            }
            return Response.json({ ok: true, value: {} });
          },
        };
      },
    },
    TOKEN_MAC_KEY: TEST_KEY,
    ...(opts.limit === undefined ? {} : { CALLS: { limit: async () => ({ success: opts.limit }) } }),
  } as unknown as ProfileEnv;
  return { env, ops };
}

let lines: string[] = [];
const realLog = console.log;
const realWarn = console.warn;
beforeEach(() => {
  resetCallers();
  resetCounts();
  lines = [];
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  console.warn = console.log;
});
afterEach(() => {
  console.log = realLog;
  console.warn = realWarn;
});

let clock = 1_800_000_000_000;
const now = () => clock;

const MODERN = '2026-07-28';
function call(name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>): Record<string, unknown> {
  return { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } };
}
function post(body: unknown, headers: Record<string, string> = {}, url = 'https://shortstop.sh/mcp'): Request {
  return new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) });
}
const auth = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

function assertQuiet(secrets: string[]): void {
  for (const line of lines) for (const s of secrets) assert.ok(!line.includes(s), `a console line holds ${s.slice(0, 12)}...: ${line}`);
}

// ---- the 401s ----

test('a profile tool with no token gets the exact 401 that makes the host connect, with no store read', async () => {
  const { env, ops } = setup();
  for (const tool of ['get_profile', 'set_profile', 'link_profile', 'delete_profile']) {
    const g = await gate(post(call(tool)), env, now);
    assert.ok(g.refusal);
    assert.equal(g.refusal.status, 401);
    assert.equal(g.refusal.headers.get('www-authenticate'), REQUIRED);
    assert.match(g.refusal.headers.get('access-control-expose-headers') ?? '', /www-authenticate/i);
    assert.equal(g.caller, null);
  }
  assert.equal(ops.length, 0);
  const sports = await gate(post(call('list_games')), env, now);
  assert.equal(sports.refusal, null, 'sports tools need no token');
});

test("ChatGPT's calls (openai/ keys) pass with no caller and chatgpt set", async () => {
  const { env, ops } = setup();
  const g = await gate(post(call('get_profile', {}, { 'openai/subject': 'abc', 'openai/locale': 'en-US' })), env, now);
  assert.equal(g.refusal, null);
  assert.equal(g.caller, null);
  assert.equal(g.surface.chatgpt, true);
  assert.equal(g.surface.hints.locale, 'en-US');
  assert.equal(ops.length, 0);
});

test('a well-shaped token with a bad MAC, a refresh token or a junk header gets 401 with no store read', async () => {
  const { env, ops } = setup();
  for (const headers of [auth(forged('a', 'one')), auth(mint('r', 'one')), auth('sst_a_tooshort'), { authorization: 'Basic dXNlcjpwYXNz' }, auth('two words')]) {
    const g = await gate(post(call('list_games'), headers), env, now);
    assert.ok(g.refusal, JSON.stringify(headers));
    assert.equal(g.refusal.status, 401);
    assert.equal(g.refusal.headers.get('www-authenticate'), INVALID);
  }
  assert.equal(ops.length, 0);
});

test('a token the store does not know gets the invalid 401 after one verify', async () => {
  const { env, ops } = setup();
  const g = await gate(post(call('list_games'), auth(mint('a', 'gone'))), env, now);
  assert.equal(g.refusal?.status, 401);
  assert.equal(g.refusal?.headers.get('www-authenticate'), INVALID);
  assert.deepEqual(ops, [{ op: 'verify', token: mint('a', 'gone'), resource: 'https://shortstop.sh/mcp', where: 'mcp' }]);
});

// ---- callers and the cache ----

test('a good token gives its caller; a second call within 60 s does not reach the store; after 60 s it does', async () => {
  const token = mint('a', 'good');
  const caller = callerOf(PROFILE_A, 'grt_A1');
  const { env, ops } = setup({ [token]: caller });
  const first = await gate(post(call('list_games'), auth(token)), env, now);
  assert.deepEqual(first.caller, caller);
  assert.equal(first.refusal, null);
  clock += 59_000;
  const second = await gate(post(call('get_profile'), auth(token)), env, now);
  assert.deepEqual(second.caller, caller);
  assert.equal(ops.length, 1);
  clock += 2_000;
  await gate(post(call('list_games'), auth(token)), env, now);
  assert.equal(ops.length, 2);
  const key = mint('k', 'key-on-mcp');
  const keyed = setup({ [key]: callerOf(PROFILE_A, 'grt_K', 'key') });
  assert.equal((await gate(post(call('list_games'), auth(key)), keyed.env, now)).caller?.via, 'key', 'a key works on /mcp too');
});

test('tools/list and other methods with a token cost no store read and carry no caller', async () => {
  const token = mint('a', 'list');
  const { env, ops } = setup({ [token]: callerOf(PROFILE_A, 'grt_L') });
  for (const body of [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }, { jsonrpc: '2.0', method: 'notifications/initialized' }]) {
    const g = await gate(post(body, auth(token)), env, now);
    assert.equal(g.caller, null);
    assert.equal(g.refusal, null);
  }
  assert.equal(ops.length, 0);
});

test('forget(profileId) drops every cached caller of that profile, in the gate and in bearer(), and no other', async () => {
  const a1 = mint('a', 'a1');
  const a2 = mint('k', 'a2');
  const b1 = mint('a', 'b1');
  const { env, ops } = setup({ [a1]: callerOf(PROFILE_A, 'grt_A1'), [a2]: callerOf(PROFILE_A, 'grt_A2', 'key'), [b1]: callerOf(PROFILE_B, 'grt_B1') });
  const apiCall = (token: string) => new Request('https://shortstop.sh/api/profile', { headers: auth(token) });
  await gate(post(call('list_games'), auth(a1)), env, now);
  await bearer(apiCall(a2), env, now);
  await gate(post(call('list_games'), auth(b1)), env, now);
  assert.equal(ops.length, 3);
  await gate(post(call('list_games'), auth(a1)), env, now);
  await bearer(apiCall(a2), env, now);
  await gate(post(call('list_games'), auth(a2)), env, now);
  assert.equal(ops.length, 3, 'all cached, the key shared between bearer() and the gate');
  forget(PROFILE_A);
  await gate(post(call('list_games'), auth(b1)), env, now);
  assert.equal(ops.length, 3, "profile B's caller stays");
  await gate(post(call('list_games'), auth(a1)), env, now);
  await bearer(apiCall(a2), env, now);
  assert.equal(ops.length, 5, "both of profile A's callers were dropped");
  assert.deepEqual(ops.slice(3).map((o) => (o as Extract<ProfileOp, { op: 'verify' }>).token), [a1, a2]);
});

// ---- the surface ----

test('surfaces from modern and legacy bodies', () => {
  const modernMeta = {
    'io.modelcontextprotocol/protocolVersion': MODERN,
    'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '2.1' },
    'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
  };
  const request = (headers: Record<string, string> = {}) => new Request('https://shortstop.sh/mcp', { method: 'POST', headers: { accept: 'application/json', 'user-agent': 'test-agent/1', ...headers } });
  const modern = surfaceOf(call('list_games', {}, modernMeta), request({ 'mcp-protocol-version': MODERN }), 'mcp');
  assert.deepEqual(modern, { route: 'mcp', era: 'modern', client: 'claude-code', ui: true, chatgpt: false, hints: {}, accept: 'application/json', userAgent: 'test-agent/1' });
  const noUi = surfaceOf(call('list_games', {}, { ...modernMeta, 'io.modelcontextprotocol/clientCapabilities': {} }), request(), 'mcp');
  assert.equal(noUi.era, 'modern');
  assert.equal(noUi.ui, false);
  const legacy = surfaceOf(call('list_games'), request({ 'mcp-protocol-version': '2025-06-18' }), 'mcp');
  assert.deepEqual({ era: legacy.era, client: legacy.client, ui: legacy.ui }, { era: 'legacy', client: null, ui: null });
  const bare = surfaceOf(call('list_games'), request(), 'mcp');
  assert.equal(bare.era, 'legacy');
  const init = surfaceOf({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { _meta: modernMeta } }, request({ 'mcp-protocol-version': MODERN }), 'mcp');
  assert.equal(init.era, 'legacy', 'initialize is always legacy');
  const legacyClientInfo = surfaceOf(call('list_games', {}, { 'io.modelcontextprotocol/clientInfo': { name: 'x' } }), request(), 'mcp');
  assert.equal(legacyClientInfo.client, null, 'clientInfo is read on modern calls only');
  const chatgpt = surfaceOf(call('list_games', {}, { 'openai/userLocation': { timezone: 'America/Chicago', city: 'X' }, 'openai/locale': 'en-us' }), request(), 'mcp');
  assert.equal(chatgpt.chatgpt, true);
  assert.deepEqual(chatgpt.hints, { timezone: 'America/Chicago', locale: 'en-US' });
  const badHints = surfaceOf(call('list_games', {}, { 'openai/userLocation': { timezone: 'Mars/Olympus' }, 'openai/locale': 'en-US-x-private' }), request(), 'mcp');
  assert.deepEqual(badHints.hints, {});
  const api = surfaceOf(undefined, request(), 'api');
  assert.deepEqual(api, { route: 'api', era: null, client: null, ui: null, chatgpt: false, hints: {}, accept: 'application/json', userAgent: 'test-agent/1' });
});

// ---- what passes through untouched ----

test('GET, a forbidden Host and a forbidden Origin pass through untouched: no read, no store op', async () => {
  const token = mint('a', 'pass');
  const { env, ops } = setup({ [token]: callerOf(PROFILE_A, 'grt_P') });
  const requests = [
    new Request('https://shortstop.sh/mcp', { headers: auth(token) }),
    new Request('https://shortstop.sh/mcp', { method: 'DELETE', headers: auth(token) }),
    new Request('https://evil.example/mcp', { method: 'POST', headers: { ...auth(token), 'content-type': 'application/json' }, body: JSON.stringify(call('get_profile')) }),
    new Request('http://localhost:8787/mcp', { method: 'POST', headers: { ...auth(token), origin: 'https://evil.example', 'content-type': 'application/json' }, body: JSON.stringify(call('get_profile')) }),
  ];
  for (const request of requests) {
    const g = await gate(request, env, now);
    assert.equal(g.request, request, 'the same request object');
    assert.equal(g.refusal, null);
    assert.equal(g.caller, null);
    assert.equal(request.bodyUsed, false);
  }
  assert.equal(ops.length, 0);
});

test("a 70,000-byte body and a 10 MB chunked body get handleMcp's own 413 from the gate, the stream cancelled", async () => {
  const { env, ops } = setup();
  const ctx = { now } as unknown as ToolContext;
  const server = {} as McpServer;
  const big = () => new Request('https://shortstop.sh/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(70_000) });
  const theirs = await handleMcp(big(), server, ctx);
  const g = await gate(big(), env, now);
  assert.ok(g.refusal);
  assert.equal(g.refusal.status, 413);
  assert.equal(g.refusal.status, theirs.status);
  assert.deepEqual(await read(g.refusal), await read(theirs));
  assert.deepEqual([...g.refusal.headers].sort(), [...theirs.headers].sort());

  let sent = 0;
  let cancelled = false;
  const chunk = new Uint8Array(16_384).fill(32);
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent >= 10 * 1024 * 1024) return c.close();
      sent += chunk.byteLength;
      c.enqueue(chunk);
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const chunked = new Request('https://shortstop.sh/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: stream, duplex: 'half' } as RequestInit);
  assert.equal(chunked.headers.get('content-length'), null);
  const g2 = await gate(chunked, env, now);
  assert.equal(g2.refusal?.status, 413);
  assert.deepEqual(await read(g2.refusal), { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request body over 64 KiB' } });
  assert.ok(cancelled, 'the stream was cancelled');
  assert.ok(sent <= 65_536 + 2 * chunk.byteLength, `read ${sent} bytes`);
  assert.equal(ops.length, 0);
});

test('the request handed on carries the same bytes and headers, and handleMcp answers it', async () => {
  const { env } = setup();
  const body = { jsonrpc: '2.0', id: 3, method: 'ping' };
  const original = post(body, { 'mcp-protocol-version': '2025-06-18' });
  const g = await gate(original, env, now);
  assert.notEqual(g.request, original);
  assert.equal(await g.request.clone().text(), JSON.stringify(body));
  assert.equal(g.request.headers.get('mcp-protocol-version'), '2025-06-18');
  assert.equal(g.request.url, original.url);
  const ctx = { now, admit: async () => true } as unknown as ToolContext;
  const res = await handleMcp(g.request, { info: SERVER_INFO, tools: [], resources: [] } as unknown as McpServer, ctx);
  assert.equal(res.status, 200);
  assert.deepEqual(await read(res), { jsonrpc: '2.0', id: 3, result: {} });
  const bad = await gate(new Request('https://shortstop.sh/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' }), env, now);
  assert.equal(bad.refusal, null, 'handleMcp answers the parse error');
  assert.equal(await bad.request.text(), '{not json');
});

// ---- Part A's limit ----

test('auth admission is shared by the HTTP handler and the first MCP call, while later batch calls each count', async () => {
  const { env } = setup();
  let calls = 0;
  env.CALLS = { limit: async () => ({ success: ++calls <= 3 }) };
  const request = post(call('get_profile'), { 'cf-connecting-ip': IP });
  assert.equal(await admitOnce(env, request, now)(), true);
  assert.equal(await admitOnce(env, request, now)(), true);
  assert.equal(calls, 1);
  const admit = toolAdmit(env, request, now);
  assert.deepEqual(await Promise.all([admit('get_profile'), admit('get_game'), admit('list_games'), admit('get_plays')]),
    [true, true, true, false]);
  assert.equal(calls, 4, 'one auth check and three further tools');
});

test('an unauthenticated batch counts each tool without a prepaid auth check', async () => {
  const { env } = setup();
  let calls = 0;
  env.CALLS = { limit: async () => ({ success: ++calls <= 2 }) };
  const request = post(call('list_games'), { 'cf-connecting-ip': IP });
  const admit = toolAdmit(env, request, now);
  assert.deepEqual(await Promise.all([admit('get_game'), admit('list_games'), admit('get_plays')]), [true, true, false]);
  assert.equal(calls, 3);
});

test('HTTP bearer refusals are never cached or exposed to a cross-origin browser', async () => {
  const { env } = setup();
  const result = await bearer(new Request('https://shortstop.sh/api/profile', { headers: auth('invalid') }), env, now);
  assert.equal(result.refusal?.status, 401);
  assert.equal(result.refusal?.headers.get('access-control-allow-origin'), null);
  assert.equal(result.refusal?.headers.get('cache-control'), 'no-store');
});

test('a body of genuine old tokens cannot turn one available admission into many store writes', async () => {
  const { env, ops } = setup();
  let admissions = 0;
  env.CALLS = { limit: async () => ({ success: ++admissions === 1 }) };
  const tokens = Array.from({ length: 80 }, (_, i) => mint('a', `old-${i}`));
  const result = await gate(post(call('get_profile', { pasted: tokens }), { 'cf-connecting-ip': IP }), env, now);
  assert.equal(result.refusal?.status, 200);
  assert.equal(ops.filter((op) => op.op === 'revoke').length, 1);
  assert.equal(admissions, 2, 'the second revoke asks for its own admission and is refused');
  assert.match((await read(result.refusal)).result.content[0].text, /Some may still be usable/);
});

test('leaked-token processing has a hard bound even when the network allowance is unlimited', async () => {
  const { env, ops } = setup();
  const tokens = Array.from({ length: 80 }, (_, i) => mint('a', `many-${i}`));
  const result = await gate(post(call('get_profile', { pasted: tokens })), env, now);
  assert.equal(ops.filter((op) => op.op === 'revoke').length, 8);
  assert.match((await read(result.refusal)).result.content[0].text, /Some may still be usable/);
});

test("Part A's limit is asked before verify: refused, the call goes on with no caller and no store op", async () => {
  const token = mint('a', 'limited');
  const { env, ops } = setup({ [token]: callerOf(PROFILE_A, 'grt_X') }, { limit: false });
  const g = await gate(post(call('list_games'), { ...auth(token), 'cf-connecting-ip': IP }), env, now);
  assert.equal(g.refusal, null);
  assert.equal(g.caller, null);
  assert.equal(ops.length, 0);
  const b = await bearer(new Request('https://shortstop.sh/api/ask', { headers: { ...auth(mint('k', 'limited')), 'cf-connecting-ip': IP } }), env, now);
  assert.equal(b.refusal?.status, 429);
  assert.equal(ops.length, 0);
  const open = setup({ [token]: callerOf(PROFILE_A, 'grt_X') }, { limit: true });
  assert.ok((await gate(post(call('list_games'), { ...auth(token), 'cf-connecting-ip': IP }), open.env, now)).caller);
  assert.equal(open.ops.length, 1);
});

test('a busy store: sports tools go on without a caller, a profile tool is told to wait', async () => {
  const token = mint('a', 'busy');
  const { env } = setup({}, { verify: () => ({ ok: false, code: 'busy', why: 'busy', retryAfterS: 20 }) });
  const sports = await gate(post(call('list_games'), auth(token)), env, now);
  assert.equal(sports.refusal, null);
  assert.equal(sports.caller, null);
  const profile = await gate(post(call('get_profile'), auth(token)), env, now);
  assert.equal(profile.refusal?.status, 200);
  const reply = await read(profile.refusal);
  assert.equal(reply.id, 7);
  assert.equal(reply.result.isError, true);
  assert.equal(reply.result.structuredContent.error.code, 'busy');
  assert.equal(reply.result.structuredContent.error.retry_after_s, 20);
});

// ---- tokens in addresses ----

test('?access_token=, ?key=, ?token= or a token-shaped value is refused on /mcp and in bearer(), revoked once when real', async () => {
  const real = mint('a', 'url');
  const { env, ops } = setup();
  const urls = [
    'https://shortstop.sh/mcp?access_token=abc',
    'https://shortstop.sh/mcp?key=',
    'https://shortstop.sh/mcp?token=x',
    `https://shortstop.sh/mcp?q=${forged('k', 'url')}`,
  ];
  for (const url of urls) {
    const g = await gate(post(call('list_games'), {}, url), env, now);
    assert.equal(g.refusal?.status, 400, url);
    const body = await read(g.refusal);
    assert.equal(body.error.data.error, 'token_in_url');
    const b = await bearer(new Request(url.replace('/mcp', '/api/ask')), env, now);
    assert.equal(b.refusal?.status, 400);
    assert.equal((await read(b.refusal)).error, 'token_in_url');
  }
  assert.equal(ops.length, 0, 'nothing real, nothing revoked');
  const g = await gate(new Request(`https://shortstop.sh/mcp?other=${real}`), env, now);
  assert.equal(g.refusal?.status, 400);
  assert.match((await read(g.refusal)).error.message, /now revoked/);
  assert.deepEqual(ops, [{ op: 'revoke', token: real }]);
  const key = mint('k', 'url');
  const b = await bearer(new Request(`https://shortstop.sh/api/profile?token=${key}`), env, now);
  assert.equal(b.refusal?.status, 400);
  assert.deepEqual(ops.at(-1), { op: 'revoke', token: key });
  assert.equal(ops.length, 2);
  assert.equal(tokenInUrl(new URL(`https://shortstop.sh/mcp/${real}`)), real, 'in the path too');
  assert.equal(tokenInUrl(new URL('https://shortstop.sh/mcp?team=BOS')), null);
  assertQuiet([real, key]);
});

// ---- pasted tokens ----

test('a real token pasted into a tool argument is revoked and answered with the never-paste error', async () => {
  const pasted = mint('a', 'pasted');
  const { env, ops } = setup();
  const g = await gate(post(call('list_games', { query: `my token is ${pasted} ok` })), env, now);
  assert.equal(g.refusal?.status, 200);
  const reply = await read(g.refusal);
  assert.equal(reply.id, 7);
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.content[0].text, /pasted into this conversation, so it has been revoked\. Never paste tokens into a chat\./);
  assert.equal(reply.result.resultType, undefined, 'a legacy result');
  assert.deepEqual(ops, [{ op: 'revoke', token: pasted }]);

  const modernMeta = { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientCapabilities': {} };
  const m = await gate(post(call('get_profile', { note: pasted }, modernMeta), { 'mcp-protocol-version': MODERN }), env, now);
  const modern = await read(m.refusal);
  assert.equal(modern.result.resultType, 'complete');
  assert.deepEqual(modern.result._meta['io.modelcontextprotocol/serverInfo'], SERVER_INFO);

  const fake = await gate(post(call('list_games', { query: forged('a', 'pasted') })), env, now);
  assert.equal(fake.refusal, null, 'a token whose MAC fails is only text');
  assert.equal(ops.length, 2);
  assertQuiet([pasted]);
});

// ---- bearer() ----

test('bearer() takes keys only, sends where api, and refuses in JSON with WWW-Authenticate', async () => {
  const key = mint('k', 'api');
  const caller = callerOf(PROFILE_A, 'grt_K', 'key');
  const { env, ops } = setup({ [key]: caller });
  const req = (headers: Record<string, string>) => new Request('https://shortstop.sh/api/profile', { headers });
  assert.deepEqual(await bearer(req({}), env, now), { caller: null, refusal: null });
  const ok = await bearer(req(auth(key)), env, now);
  assert.deepEqual(ok, { caller, refusal: null });
  assert.deepEqual(ops, [{ op: 'verify', token: key, resource: 'https://shortstop.sh/mcp', where: 'api' }]);
  for (const token of [mint('a', 'api'), mint('r', 'api'), forged('k', 'api')]) {
    const r = await bearer(req(auth(token)), env, now);
    assert.equal(r.refusal?.status, 401);
    assert.equal(r.refusal?.headers.get('www-authenticate'), 'Bearer error="invalid_token"');
    const body = await read(r.refusal);
    assert.equal(body.error, 'invalid_token');
    assert.equal(typeof body.message, 'string');
  }
  assert.equal(ops.length, 1, 'access, refresh and forged tokens cost no store read');
  const gone = await bearer(req(auth(mint('k', 'gone'))), env, now);
  assert.equal(gone.refusal?.status, 401);
  assert.equal(ops.length, 2);
});

// ---- the console ----

test('no console line holds a token, an id, a label or an address', async () => {
  const token = mint('a', 'quiet');
  const key = mint('k', 'quiet');
  const { env } = setup({ [token]: callerOf(PROFILE_A, 'grt_Q'), [key]: callerOf(PROFILE_B, 'grt_R', 'key') });
  const head = { 'cf-connecting-ip': IP };
  await gate(post(call('get_profile'), head), env, now);
  await gate(post(call('get_profile'), { ...auth(forged('a', 'quiet')), ...head }), env, now);
  await gate(post(call('get_profile'), { ...auth(mint('a', 'unknown')), ...head }), env, now);
  await gate(post(call('list_games', { q: token }), head), env, now);
  await gate(post(call('list_games'), { ...auth(token), ...head }, `https://shortstop.sh/mcp?token=${key}`), env, now);
  await bearer(new Request('https://shortstop.sh/api/profile', { headers: { ...auth(mint('a', 'x')), ...head } }), env, now);
  await bearer(new Request('https://shortstop.sh/api/profile', { headers: { ...auth(key), ...head } }), env, now);
  const tooBig = await gate(new Request('https://shortstop.sh/mcp', { method: 'POST', headers: head, body: 'x'.repeat(70_000) }), env, now);
  assert.equal(tooBig.refusal?.status, 413);
  assert.ok(lines.length >= 6);
  for (const line of lines) assert.doesNotThrow(() => JSON.parse(line), line);
  assertQuiet([token, key, mint('a', 'unknown'), forged('a', 'quiet'), PROFILE_A, PROFILE_B, 'grt_Q', 'grt_R', 'Claude', 'API key', IP, 'team:nhl']);
});

test('a pasted token the limit keeps from revoking is still refused, and the answer does not claim a revoke', async () => {
  const pasted = mint('k', 'kept');
  const { env, ops } = setup({}, { limit: false });
  const g = await gate(post(call('list_games', { q: pasted }), { 'cf-connecting-ip': IP }), env, now);
  const reply = await read(g.refusal);
  assert.equal(reply.result.isError, true);
  assert.doesNotMatch(reply.result.content[0].text, /revoked/);
  assert.match(reply.result.content[0].text, /Never paste tokens into a chat/);
  assert.equal(ops.length, 0);
  const u = await gate(post(call('list_games'), { 'cf-connecting-ip': IP }, `https://shortstop.sh/mcp?token=${pasted}`), env, now);
  assert.doesNotMatch((await read(u.refusal)).error.message, /revoked/);
});

test('a bare "Bearer" reads as no token', async () => {
  const { env, ops } = setup();
  for (const value of ['Bearer', 'Bearer ', 'bearer   ']) {
    assert.equal((await gate(post(call('list_games'), { authorization: value }), env, now)).refusal, null);
    const profile = await gate(post(call('get_profile'), { authorization: value }), env, now);
    assert.equal(profile.refusal?.headers.get('www-authenticate'), REQUIRED);
    assert.deepEqual(await bearer(new Request('https://shortstop.sh/api/ask', { headers: { authorization: value } }), env, now), { caller: null, refusal: null });
  }
  assert.equal(ops.length, 0);
});
