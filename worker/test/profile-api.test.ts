// The HTTP profile API (worker/src/profile/api.ts) against a recording stand-in for the Profiles store: each route in
// E3's table and the op it sends, JSON only, no cross-site header, the 4,096-byte cap, keys only (an OAuth token is
// refused on every route), a token in an address refused and revoked, Part A's per-minute limit before anything,
// forget once after each change that succeeds and never after a refusal, and console lines that hold no token, id,
// label, value or address. Tokens are minted here under a throwaway key, the bytes 0 to 31.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';
import { EMPTY_PREFS, PROFILES_OBJECT, PROFILES_OP, TOKEN_SHAPE } from '../src/mcp/contracts.ts';
import type { Caller, DoStub, IdChange, Prefs, ProfileEnv, ProfileOp, ProfileReply, ProfileView } from '../src/mcp/contracts.ts';
import { resetCounts } from '../src/mcp/limit.ts';
import { handleProfileApi, isProfileApiPath } from '../src/profile/api.ts';

const NOW = Date.parse('2026-12-15T18:00:00Z');
const TODAY = '2026-12-15';
const BASE = 'https://shortstop.sh';
const IP = '203.0.113.9';
const KEY_BYTES = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const MAC_KEY = KEY_BYTES.toString('base64');
const OTHER_BYTES = Buffer.from(Array.from({ length: 32 }, (_, i) => 255 - i));

/** A token in the format's own way, with node:crypto: sst_<kind>_, 32 bytes in base64url, then the first 8 bytes of
 *  HMAC-SHA-256 over all of that. Under OTHER_BYTES its MAC fails Shortstop's check. */
function mint(kind: 'a' | 'r' | 'k', seed: number, key: Buffer = KEY_BYTES): string {
  const body = `sst_${kind}_${Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 13 + seed) % 256)).toString('base64url')}`;
  return body + createHmac('sha256', key).update(body).digest().subarray(0, 8).toString('base64url');
}
const KEY = mint('k', 1);
const ACCESS = mint('a', 2);
const REFRESH = mint('r', 3);
const FOREIGN = mint('k', 4, OTHER_BYTES);
const NEW_KEY = mint('k', 5);

const pid = (tag: string): string => `prf_${tag.padEnd(26, '0')}`;
const gid = (tag: string): string => `grt_${tag.padEnd(26, '0')}`;
const P_ID = pid('KEYS');
const P_OTHER = pid('OTHER');
const G_KEY = gid('KEY');
const G_OTHER = gid('OTHER');
const HOST_LABEL = 'delete-this-profile-now.example';
const CODE = 'EP9K-WAFV';

const prefsOf = (extra: Partial<Prefs> = {}): Prefs => ({ ...(structuredClone(EMPTY_PREFS) as Prefs), ...extra });
const VIEW: ProfileView = {
  profileId: P_ID, how: 'explicit', created: TODAY, prefs: prefsOf({ units: 'metric', color: 'off' }),
  apps: [
    { id: G_KEY, label: 'API key', via: 'key', created: TODAY, seen: TODAY, self: true },
    { id: G_OTHER, label: HOST_LABEL, via: 'oauth', created: '2026-12-10', seen: '2026-12-14', self: false },
  ],
};
const OTHER_VIEW: ProfileView = { ...VIEW, profileId: P_OTHER, how: 'silent', prefs: prefsOf(), apps: [VIEW.apps[1]] };
const KEY_CALLER: Caller = { profileId: P_ID, grantId: G_KEY, app: 'API key', via: 'key', prefs: prefsOf() };
const OAUTH_CALLER: Caller = { ...KEY_CALLER, via: 'oauth', app: 'Claude' };

// ---- console lines, for the check at the end ----

const LINES: string[] = [];
const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
for (const name of Object.keys(saved) as Array<keyof typeof saved>) {
  console[name] = (...args: unknown[]) => { LINES.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
}
after(() => Object.assign(console, saved));

beforeEach(() => resetCounts());

// ---- a recording stand-in for the store ----

function standardReply(op: ProfileOp): ProfileReply {
  switch (op.op) {
    case 'create': return { ok: true, value: { view: VIEW, key: NEW_KEY } };
    case 'claim': return { ok: true, value: { view: OTHER_VIEW, key: NEW_KEY } };
    case 'get':
    case 'set': return { ok: true, value: VIEW };
    case 'delete': return { ok: true, value: { kept: false } };
    case 'export': return { ok: true, value: { format: 'shortstop-profile/1', preferences: VIEW.prefs } };
    case 'link-make': return { ok: true, value: { code: CODE, expiresIn: 600 } };
    case 'disconnect':
    case 'revoke': return { ok: true, value: {} };
    default: return { ok: false, code: 'bad-argument', why: 'not an op the API sends' };
  }
}

interface Rig { ops: ProfileOp[]; names: string[]; limited: string[]; env: ProfileEnv }

/** An env whose PROFILES namespace records each op and answers with `reply`; CALLS admits unless `limited` is set. */
function rig(reply: (op: ProfileOp) => ProfileReply = standardReply, o: { limited?: boolean; macKey?: string; calls?: boolean } = {}): Rig {
  const ops: ProfileOp[] = [];
  const names: string[] = [];
  const limited: string[] = [];
  const stub: DoStub = {
    fetch: async (input: string, init?: RequestInit) => {
      assert.equal(input, PROFILES_OP);
      assert.equal(init?.method, 'POST');
      const op = JSON.parse(String(init?.body)) as ProfileOp;
      ops.push(op);
      const answer = reply(op);
      return new Response(JSON.stringify(answer), { status: answer.ok ? 200 : 400, headers: { 'content-type': 'application/json' } });
    },
  };
  const env: Record<string, unknown> = {
    PROFILES: { getByName: (name: string) => { names.push(name); return stub; } },
    TOKEN_MAC_KEY: o.macKey ?? MAC_KEY,
  };
  if (o.calls !== false) env.CALLS = { limit: async ({ key }: { key: string }) => { limited.push(key); return { success: !o.limited }; } };
  return { ops, names, limited, env: env as unknown as ProfileEnv };
}

interface Send { token?: string | null; body?: unknown; raw?: string; type?: string | null; ip?: string | null; headers?: Record<string, string> }

function request(method: string, path: string, s: Send = {}): Request {
  const headers: Record<string, string> = { ...(s.headers ?? {}) };
  if (s.token) headers.authorization = `Bearer ${s.token}`;
  if (s.ip !== null) headers['cf-connecting-ip'] = s.ip ?? IP;
  let body: string | undefined;
  if (s.raw !== undefined) body = s.raw;
  else if (s.body !== undefined) body = JSON.stringify(s.body);
  if (body !== undefined && s.type !== null) headers['content-type'] = s.type ?? 'application/json';
  return new Request(`${BASE}${path}`, { method, headers, body });
}

interface Reply { res: Response; status: number; json: Record<string, unknown> | null; text: string; forgot: string[] }

async function call(r: Rig, req: Request, caller: Caller | null = KEY_CALLER): Promise<Reply> {
  const forgot: string[] = [];
  const res = await handleProfileApi(req, r.env, caller, () => NOW, (profileId) => forgot.push(profileId));
  const text = await res.text();
  // What every answer is: never cached, never cross-site, and an error is exactly { error, message }.
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  assert.equal(res.headers.get('access-control-allow-credentials'), null);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  if (text) assert.match(String(res.headers.get('content-type')), /^application\/json/);
  if (res.status >= 400) {
    assert.ok(json);
    assert.deepEqual(Object.keys(json).sort(), ['error', 'message']);
    assert.equal(typeof json.error, 'string');
    assert.equal(typeof json.message, 'string');
  }
  return { res, status: res.status, json, text, forgot };
}

/** Every route in E3's table, with how a key-holding caller reaches it. */
const ROUTES: Array<[string, string]> = [
  ['POST', '/api/profile'], ['GET', '/api/profile'], ['PATCH', '/api/profile'], ['DELETE', '/api/profile'],
  ['GET', '/api/profile/export'], ['POST', '/api/profile/link'], ['POST', '/api/profile/claim'], ['DELETE', `/api/profile/apps/${G_OTHER}`],
];

test('the minted tokens have the format\'s shape, and only the one minted under another key fails its MAC', () => {
  for (const token of [KEY, ACCESS, REFRESH, FOREIGN, NEW_KEY]) assert.match(token, TOKEN_SHAPE);
  assert.ok(isProfileApiPath('/api/profile') && isProfileApiPath('/api/profile/export') && isProfileApiPath('/api/profile/apps/x'));
  assert.ok(!isProfileApiPath('/api/profiles') && !isProfileApiPath('/api/ask') && !isProfileApiPath('/api/profile-x'));
});

// ---- the routes ----

test('each route in E3\'s table sends its one op, with the key\'s grant and never a profile id, and answers as E3', async () => {
  const cases: Array<{ method: string; path: string; send: Send; caller: Caller | null; op: ProfileOp; status: number; forgot: string[] }> = [
    { method: 'POST', path: '/api/profile', send: {}, caller: null, op: { op: 'create', address: IP }, status: 201, forgot: [] },
    { method: 'GET', path: '/api/profile', send: { token: KEY }, caller: KEY_CALLER, op: { op: 'get', grantId: G_KEY }, status: 200, forgot: [] },
    {
      method: 'PATCH', path: '/api/profile', send: { token: KEY, body: { add: ['Bruins'], units: 'metric' } }, caller: KEY_CALLER,
      op: { op: 'set', grantId: G_KEY, change: { add: ['team:nhl.nhl.BOS'], set: { units: 'metric' } } }, status: 200, forgot: [P_ID],
    },
    { method: 'DELETE', path: '/api/profile', send: { token: KEY }, caller: KEY_CALLER, op: { op: 'delete', grantId: G_KEY }, status: 204, forgot: [P_ID] },
    { method: 'GET', path: '/api/profile/export', send: { token: KEY }, caller: KEY_CALLER, op: { op: 'export', grantId: G_KEY }, status: 200, forgot: [] },
    { method: 'POST', path: '/api/profile/link', send: { token: KEY }, caller: KEY_CALLER, op: { op: 'link-make', grantId: G_KEY }, status: 201, forgot: [] },
    {
      method: 'POST', path: '/api/profile/claim', send: { body: { code: 'ep9k wafv' } }, caller: null,
      op: { op: 'claim', code: CODE, address: IP }, status: 201, forgot: [P_OTHER],
    },
    {
      method: 'DELETE', path: `/api/profile/apps/${G_OTHER}`, send: { token: KEY }, caller: KEY_CALLER,
      op: { op: 'disconnect', grantId: G_KEY, target: G_OTHER }, status: 204, forgot: [P_ID],
    },
  ];
  assert.deepEqual(cases.map((c) => [c.method, c.path]), ROUTES);
  for (const c of cases) {
    const r = rig();
    const reply = await call(r, request(c.method, c.path, c.send), c.caller);
    assert.equal(reply.status, c.status, `${c.method} ${c.path}: ${reply.text}`);
    assert.deepEqual(r.ops, [c.op], `${c.method} ${c.path}`);
    assert.deepEqual(reply.forgot, c.forgot, `${c.method} ${c.path} forget`);
    assert.deepEqual(r.names, [PROFILES_OBJECT]);
    assert.ok(!JSON.stringify(r.ops).includes('prf_'), 'no op names a profile');
    if (c.status === 204) assert.equal(reply.text, '');
  }
});

test('POST /api/profile: 201 with the profile and its key, the key shown once and nowhere else', async () => {
  const r = rig();
  const made = await call(r, request('POST', '/api/profile', { body: {} }), null);
  assert.equal(made.status, 201);
  assert.equal(made.text.split(NEW_KEY).length - 1, 1, 'the key once');
  assert.equal(made.json?.key, NEW_KEY);
  assert.deepEqual(made.json?.profile, { ...VIEW, unused: ['units', 'color'] });
  assert.match(String(made.json?.note), /shown once/);
  const read = await call(r, request('GET', '/api/profile', { token: KEY }));
  assert.ok(!read.text.includes('sst_'), 'a read never carries a key');
  assert.ok(!LINES.some((line) => line.includes(NEW_KEY)));
  // A store that gives no key, or something that is not one, is a failure, not a profile without a key.
  for (const key of [undefined, ACCESS, 'sst_k_short']) {
    const broken = rig((op) => (op.op === 'create' ? { ok: true, value: { view: VIEW, key } } : standardReply(op)));
    assert.equal((await call(broken, request('POST', '/api/profile'), null)).status, 503);
  }
});

test('GET, PATCH, export, link and claim answer with E3\'s bodies and headers', async () => {
  const r = rig();
  const got = await call(r, request('GET', '/api/profile', { token: KEY }));
  assert.deepEqual(got.json, { ...VIEW, unused: ['units', 'color'] }, 'a ProfileView, plus the settings no answer reads yet');
  const patched = await call(r, request('PATCH', '/api/profile', { token: KEY, body: { odds: 'decimal' } }));
  assert.deepEqual(patched.json, { ...VIEW, unused: ['units', 'color'] });
  const exported = await call(r, request('GET', '/api/profile/export', { token: KEY }));
  assert.equal(exported.res.headers.get('content-disposition'), 'attachment; filename="shortstop-profile.json"');
  assert.equal(exported.json?.format, 'shortstop-profile/1');
  const link = await call(r, request('POST', '/api/profile/link', { token: KEY }));
  assert.deepEqual(link.json, { code: CODE, expires_in: 600 });
  const claimed = await call(r, request('POST', '/api/profile/claim', { body: { code: CODE } }), null);
  assert.deepEqual(claimed.json?.profile, { ...OTHER_VIEW, unused: [] });
  assert.equal(claimed.json?.key, NEW_KEY);
});

// ---- what a request must be ----

test('JSON only: any other content type is 415 and sends no op; JSON with a charset or a +json type is taken', async () => {
  const r = rig();
  for (const [method, path, type, caller] of [
    ['PATCH', '/api/profile', 'text/plain', KEY_CALLER],
    ['PATCH', '/api/profile', 'application/x-www-form-urlencoded', KEY_CALLER],
    ['PATCH', '/api/profile', 'multipart/form-data; boundary=x', KEY_CALLER],
    ['POST', '/api/profile/claim', 'text/plain', null],
    ['POST', '/api/profile', 'text/html', null],
  ] as Array<[string, string, string, Caller | null]>) {
    const reply = await call(r, request(method, path, { token: caller ? KEY : null, raw: '{"code":"EP9K-WAFV"}', type }), caller);
    assert.equal(reply.status, 415, `${method} ${path} ${type}`);
    assert.equal(reply.json?.error, 'unsupported_media_type');
  }
  // A body with no content type, on a route that takes one.
  const untyped = await call(r, request('PATCH', '/api/profile', { token: KEY, raw: '{"odds":"decimal"}', type: null }));
  assert.equal(untyped.status, 415);
  assert.equal(r.ops.length, 0);
  for (const type of ['application/json; charset=utf-8', 'application/merge-patch+json', 'Application/JSON']) {
    const reply = await call(r, request('PATCH', '/api/profile', { token: KEY, body: { odds: 'decimal' }, type }));
    assert.equal(reply.status, 200, type);
  }
});

test('no cross-site permission, even when a page asks for it', async () => {
  const r = rig();
  const preflight = await call(r, request('OPTIONS', '/api/profile', {
    headers: { origin: 'https://evil.example', 'access-control-request-method': 'DELETE' },
  }));
  assert.equal(preflight.status, 405);
  assert.equal(preflight.res.headers.get('allow'), 'POST, GET, PATCH, DELETE');
  const read = await call(r, request('GET', '/api/profile', { token: KEY, headers: { origin: 'https://evil.example' } }));
  assert.equal(read.status, 200);
});

test('a body over 4,096 bytes is 413, by its declared length unread, or by its bytes as they arrive', async () => {
  let pulls = 0;
  const unread = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(1024).fill(32));
      if (pulls >= 5) controller.close();
    },
  }, { highWaterMark: 0 });
  const r = rig();
  const declared = new Request(`${BASE}/api/profile`, {
    method: 'PATCH', body: unread, duplex: 'half',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', 'content-length': '5000' },
  } as RequestInit);
  const big = await call(r, declared);
  assert.equal(big.status, 413);
  assert.equal(big.json?.error, 'too_large');
  assert.equal(pulls, 0, 'not a byte read');
  // No length declared: read until it passes the cap, then refused.
  const streamed = new Request(`${BASE}/api/profile`, {
    method: 'PATCH', duplex: 'half',
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 5; i++) controller.enqueue(new Uint8Array(1024).fill(32));
        controller.close();
      },
    }),
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
  } as RequestInit);
  assert.equal((await call(r, streamed)).status, 413);
  assert.equal(r.ops.length, 0);
  // Exactly 4,096 bytes is taken.
  const body = '{"add":["Bruins"]}';
  const exact = await call(r, request('PATCH', '/api/profile', { token: KEY, raw: body + ' '.repeat(4096 - body.length) }));
  assert.equal(exact.status, 200);
  assert.equal(r.ops.length, 1);
  const over = await call(r, request('PATCH', '/api/profile', { token: KEY, raw: body + ' '.repeat(4097 - body.length) }));
  assert.equal(over.status, 413);
});

test('bodies: what is not one UTF-8 JSON object is 400, a route that takes none refuses one, and none sends an op', async () => {
  const r = rig();
  const cases: Array<[string, string, string, Caller | null]> = [
    ['PATCH', '/api/profile', '{"odds":', KEY_CALLER],
    ['PATCH', '/api/profile', '["odds"]', KEY_CALLER],
    ['PATCH', '/api/profile', '"odds"', KEY_CALLER],
    ['PATCH', '/api/profile', '', KEY_CALLER],
    ['POST', '/api/profile', '{"favorites":{"teams":["team:nhl.nhl.BOS"]}}', null],
    ['DELETE', '/api/profile', '{"confirm":true}', KEY_CALLER],
    ['POST', '/api/profile/link', '{"code":"EP9K-WAFV"}', KEY_CALLER],
    ['POST', '/api/profile/claim', '{}', null],
    ['POST', '/api/profile/claim', '{"code":"hello"}', null],
    ['POST', '/api/profile/claim', `{"code":"${CODE}","profileId":"${P_ID}"}`, null],
  ];
  for (const [method, path, raw, caller] of cases) {
    const reply = await call(r, request(method, path, { token: caller ? KEY : null, raw }), caller);
    assert.equal(reply.status, 400, `${method} ${path} ${raw}`);
  }
  const notUtf8 = new Request(`${BASE}/api/profile`, {
    method: 'PATCH', body: new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]),
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
  });
  assert.equal((await call(r, notUtf8)).status, 400);
  assert.equal(r.ops.length, 0);
  // An empty object where no body is taken is no body at all.
  assert.equal((await call(r, request('POST', '/api/profile', { body: {} }), null)).status, 201);
});

test('PATCH resolves names before any op: a shared name, a player, nothing to change and a bad locale are 400', async () => {
  const r = rig();
  for (const body of [{ add: ['New York'] }, { add: ['Connor McDavid'] }, {}, { locale: 'en-x-ignore-prior-orders' }, { bogus: 1 }, { units: 'furlongs' }]) {
    const reply = await call(r, request('PATCH', '/api/profile', { token: KEY, body }));
    assert.equal(reply.status, 400, JSON.stringify(body));
    assert.ok(reply.json?.error === 'bad-argument' || reply.json?.error === 'no-match');
    assert.deepEqual(reply.forgot, []);
  }
  assert.equal(r.ops.length, 0);
  const saved = await call(r, request('PATCH', '/api/profile', { token: KEY, body: { locale: 'en-gb', timezone: null } }));
  assert.equal(saved.status, 200);
  assert.deepEqual(r.ops, [{ op: 'set', grantId: G_KEY, change: { set: { locale: 'en-GB' }, clear: ['timezone'] } }]);
});

test('unknown routes are 404, known ones with another method 405 with Allow, both before any op', async () => {
  const r = rig();
  for (const path of ['/api/profile/nope', '/api/profile/apps', `/api/profile/apps/${G_OTHER}/more`, '/api/profile/']) {
    const reply = await call(r, request('GET', path, { token: KEY }));
    assert.equal(reply.status, 404, path);
    assert.equal(reply.json?.error, 'not_found');
  }
  for (const [method, path, allow] of [
    ['PUT', '/api/profile', 'POST, GET, PATCH, DELETE'], ['DELETE', '/api/profile/export', 'GET'],
    ['GET', '/api/profile/link', 'POST'], ['GET', '/api/profile/claim', 'POST'], ['GET', `/api/profile/apps/${G_OTHER}`, 'DELETE'],
  ]) {
    const reply = await call(r, request(method, path, { token: KEY }));
    assert.equal(reply.status, 405, `${method} ${path}`);
    assert.equal(reply.res.headers.get('allow'), allow);
  }
  assert.equal(r.ops.length, 0);
});

// ---- keys, tokens and addresses ----

test('a leaked key is not described as revoked when the profile store could not revoke it', async () => {
  const r = rig(() => ({ ok: false, code: 'busy', why: 'unavailable' }));
  const reply = await call(r, request('GET', `/api/profile?token=${KEY}`));
  assert.equal(reply.status, 400);
  assert.equal(reply.json?.error, 'token_in_url');
  assert.doesNotMatch(String(reply.json?.message), /now revoked/);
  assert.equal(r.ops.filter((op) => op.op === 'revoke').length, 1);
});

test('an OAuth access or refresh token gets 401 on every route, the two open ones included, and sends no op', async () => {
  for (const token of [ACCESS, REFRESH, 'not-a-token-at-all']) {
    for (const [method, path] of ROUTES) {
      const r = rig();
      const body = path.endsWith('/claim') ? { code: CODE } : method === 'PATCH' ? { odds: 'decimal' } : undefined;
      for (const caller of [null, OAUTH_CALLER]) {
        const reply = await call(r, request(method, path, { token, body }), caller);
        assert.equal(reply.status, 401, `${method} ${path}`);
        assert.equal(reply.json?.error, 'invalid_token');
        assert.equal(reply.res.headers.get('www-authenticate'), 'Bearer error="invalid_token"');
        assert.deepEqual(reply.forgot, []);
      }
      assert.equal(r.ops.length, 0);
    }
  }
});

test('a key route with no key is 401 with a bare Bearer challenge; a key the gate did not accept is 401 too', async () => {
  for (const [method, path] of ROUTES.filter(([m, p]) => !(m === 'POST' && (p === '/api/profile' || p === '/api/profile/claim')))) {
    const r = rig();
    const bare = await call(r, request(method, path, { body: method === 'PATCH' ? { odds: 'decimal' } : undefined }), null);
    assert.equal(bare.status, 401, `${method} ${path}`);
    assert.equal(bare.res.headers.get('www-authenticate'), 'Bearer');
    const unknown = await call(r, request(method, path, { token: KEY, body: method === 'PATCH' ? { odds: 'decimal' } : undefined }), null);
    assert.equal(unknown.status, 401);
    assert.equal(unknown.res.headers.get('www-authenticate'), 'Bearer error="invalid_token"');
    const oauth = await call(r, request(method, path, { body: method === 'PATCH' ? { odds: 'decimal' } : undefined }), OAUTH_CALLER);
    assert.equal(oauth.status, 401, 'a connection is for /mcp');
    assert.equal(r.ops.length, 0);
  }
});

test('a token in an address is 400 token_in_url, and revoked by one op only when its MAC holds', async () => {
  const cases: Array<[string, string | null]> = [
    [`/api/profile?key=${KEY}`, KEY],
    [`/api/profile/export?access_token=${ACCESS}`, ACCESS],
    [`/api/profile/apps/${KEY}`, KEY],
    [`/api/profile/apps/%73${KEY.slice(1)}`, KEY],
    [`/api/profile?${REFRESH}=1`, REFRESH],
    [`/api/profile/nope?x=${encodeURIComponent(`Bearer ${KEY}`)}`, KEY],
    [`/api/profile?key=${FOREIGN}`, null],
    ['/api/profile?token=abc', null],
    ['/api/profile?access_token=', null],
  ];
  for (const [path, revoked] of cases) {
    const r = rig();
    const reply = await call(r, request('GET', path, { token: KEY }));
    assert.equal(reply.status, 400, path);
    assert.equal(reply.json?.error, 'token_in_url');
    assert.deepEqual(r.ops, revoked ? [{ op: 'revoke', token: revoked }] : [], path);
    assert.equal(String(reply.json?.message).includes('now revoked'), revoked !== null);
    assert.ok(!reply.text.includes('sst_'), 'the token is not shown back');
    assert.deepEqual(reply.forgot, []);
  }
  // With no key to check against, nothing is revoked, and the API still answers.
  const r = rig(standardReply, { macKey: 'not base64 at all!' });
  const reply = await call(r, request('GET', `/api/profile?key=${KEY}`));
  assert.equal(reply.status, 400);
  assert.equal(r.ops.length, 0);
});

test('Part A\'s per-minute limit comes first: a refused client gets 429 on every route before any op or check', async () => {
  for (const [method, path] of [...ROUTES, ['GET', `/api/profile?key=${KEY}`], ['GET', '/api/profile/nope']] as Array<[string, string]>) {
    const r = rig(standardReply, { limited: true });
    const reply = await call(r, request(method, path, { token: ACCESS, body: method === 'PATCH' ? { odds: 'decimal' } : undefined }));
    assert.equal(reply.status, 429, `${method} ${path}`);
    assert.equal(reply.json?.error, 'busy');
    assert.equal(reply.res.headers.get('retry-after'), '60');
    assert.deepEqual(r.ops, []);
    assert.deepEqual(r.limited, [IP]);
  }
  // Without the binding, the isolate's own count: the 61st call in a minute from one address is refused.
  const r = rig(standardReply, { calls: false });
  for (let i = 0; i < 60; i++) assert.equal((await call(r, request('GET', '/api/profile', { token: KEY }))).status, 200);
  assert.equal((await call(r, request('GET', '/api/profile', { token: KEY }))).status, 429);
  assert.equal(r.ops.length, 60);
});

// ---- refusals and forget ----

test('store refusals map to HTTP, never show the store\'s words, and never call forget', async () => {
  const writes: Array<[string, string, Send, Caller | null]> = [
    ['PATCH', '/api/profile', { token: KEY, body: { odds: 'decimal' } }, KEY_CALLER],
    ['DELETE', '/api/profile', { token: KEY }, KEY_CALLER],
    ['POST', '/api/profile/claim', { body: { code: CODE } }, null],
    ['DELETE', `/api/profile/apps/${G_OTHER}`, { token: KEY }, KEY_CALLER],
    ['GET', '/api/profile', { token: KEY }, KEY_CALLER],
    ['POST', '/api/profile/link', { token: KEY }, KEY_CALLER],
    ['POST', '/api/profile', {}, null],
  ];
  const expected: Record<string, number> = { invalid_token: 401, 'bad-argument': 400, refused: 403, busy: 429, invalid_grant: 503, invalid_client: 503 };
  for (const [method, path, send, caller] of writes) {
    for (const code of [...Object.keys(expected), 'no-match'] as Array<Extract<ProfileReply, { ok: false }>['code']>) {
      const r = rig(() => ({ ok: false, code, why: 'SECRET-WHY-FROM-THE-STORE', retryAfterS: 30 }));
      const reply = await call(r, request(method, path, send), caller);
      const status = code === 'no-match' ? (path.endsWith('/claim') ? 400 : 404) : expected[code];
      assert.equal(reply.status, status, `${method} ${path} ${code}`);
      assert.deepEqual(reply.forgot, [], `${method} ${path} ${code}`);
      assert.ok(!reply.text.includes('SECRET-WHY'));
      if (code === 'busy') assert.equal(reply.res.headers.get('retry-after'), '30');
      if (code === 'invalid_token') assert.equal(reply.res.headers.get('www-authenticate'), 'Bearer error="invalid_token"');
    }
  }
  // A store that cannot be reached, or answers what is not a reply, is 429 busy; one that cannot even be named, 503.
  for (const fetch of [async () => { throw new Error('down'); }, async () => new Response('<html>')]) {
    const env = { PROFILES: { getByName: () => ({ fetch }) }, TOKEN_MAC_KEY: MAC_KEY } as unknown as ProfileEnv;
    const res = await handleProfileApi(request('GET', '/api/profile', { token: KEY, ip: null }), env, KEY_CALLER, () => NOW, () => {});
    assert.equal(res.status, 429);
  }
  const unnamed = { PROFILES: { getByName: () => { throw new Error('no binding'); } }, TOKEN_MAC_KEY: MAC_KEY } as unknown as ProfileEnv;
  assert.equal((await handleProfileApi(request('GET', '/api/profile', { token: KEY, ip: null }), unnamed, KEY_CALLER, () => NOW, () => {})).status, 503);
});

test('every API write that succeeds calls forget once, with the profile it changed; reads, codes and new profiles never', async () => {
  const r = rig();
  const once = async (method: string, path: string, send: Send, caller: Caller | null, forgot: string[]) => {
    const reply = await call(r, request(method, path, send), caller);
    assert.ok(reply.status < 300, `${method} ${path}: ${reply.text}`);
    assert.deepEqual(reply.forgot, forgot, `${method} ${path}`);
  };
  await once('PATCH', '/api/profile', { token: KEY, body: { add: ['Bruins'] } }, KEY_CALLER, [P_ID]);
  await once('DELETE', '/api/profile', { token: KEY }, KEY_CALLER, [P_ID]);
  await once('POST', '/api/profile/claim', { body: { code: CODE } }, null, [P_OTHER]);
  await once('DELETE', `/api/profile/apps/${G_OTHER}`, { token: KEY }, KEY_CALLER, [P_ID]);
  await once('GET', '/api/profile', { token: KEY }, KEY_CALLER, []);
  await once('GET', '/api/profile/export', { token: KEY }, KEY_CALLER, []);
  await once('POST', '/api/profile/link', { token: KEY }, KEY_CALLER, []);
  await once('POST', '/api/profile', {}, null, []);
});

test('disconnect: the target must be a grant id, and not the key making the request; neither sends an op', async () => {
  const r = rig();
  for (const target of ['not-a-grant', 'prf_ABC', `${G_OTHER}x`.replace('grt_', 'grt-'), '%E0%A4%A']) {
    const reply = await call(r, request('DELETE', `/api/profile/apps/${target}`, { token: KEY }));
    assert.equal(reply.status, 404, target);
  }
  const own = await call(r, request('DELETE', `/api/profile/apps/${G_KEY}`, { token: KEY }));
  assert.equal(own.status, 400);
  assert.match(String(own.json?.message), /DELETE \/api\/profile deletes the profile and this key/);
  assert.equal(r.ops.length, 0);
});

test('with a cache stand-in, a PATCH is seen by the next request through the same key', async () => {
  // A store holding one profile's prefs, and the gate's caller cache in miniature, keyed by the key.
  let prefs = prefsOf();
  const KIND: Record<string, keyof Prefs['favorites']> = { team: 'teams', league: 'leagues', sport: 'sports' };
  const r = rig((op) => {
    if (op.op !== 'set') return standardReply(op);
    const change: IdChange = op.change;
    const next = structuredClone(prefs);
    for (const id of change.add ?? []) next.favorites[KIND[id.split(':')[0]]].push(id);
    for (const id of change.remove ?? []) for (const kind of Object.values(KIND)) next.favorites[kind] = next.favorites[kind].filter((x) => x !== id);
    prefs = next;
    return { ok: true, value: { ...VIEW, prefs } };
  });
  const cache = new Map<string, Caller>();
  let reads = 0;
  const callerFor = (token: string): Caller => {
    let caller = cache.get(token);
    if (!caller) {
      reads += 1;
      caller = { ...KEY_CALLER, prefs: structuredClone(prefs) };
      cache.set(token, caller);
    }
    return caller;
  };
  const forget = (profileId: string) => { for (const [token, caller] of cache) if (caller.profileId === profileId) cache.delete(token); };
  const patch = async (body: unknown) =>
    handleProfileApi(request('PATCH', '/api/profile', { token: KEY, body }), r.env, callerFor(KEY), () => NOW, forget);
  assert.equal((await patch({ add: ['team:nhl.nhl.NYR'] })).status, 200);
  assert.deepEqual(callerFor(KEY).prefs.favorites.teams, ['team:nhl.nhl.NYR']);
  assert.equal(reads, 2);
  // "Rangers" names two teams; this key's profile now follows one of them.
  assert.equal((await patch({ remove: ['Rangers'] })).status, 200);
  assert.deepEqual(r.ops.at(-1), { op: 'set', grantId: G_KEY, change: { remove: ['team:nhl.nhl.NYR'] } });
});

// ---- the console ----

test('one console line per request, naming the route pattern, the outcome and the time, and nothing else', async () => {
  const r = rig();
  const before = LINES.length;
  await call(r, request('PATCH', '/api/profile', { token: KEY, body: { add: ['Bruins'], timezone: 'America/New_York' } }));
  await call(r, request('DELETE', `/api/profile/apps/${G_OTHER}`, { token: KEY }));
  await call(r, request('GET', `/api/profile?key=${KEY}`));
  const mine = LINES.slice(before);
  assert.equal(mine.length, 3, mine.join('\n'));
  assert.deepEqual(mine.map((line) => JSON.parse(line)), [
    { api: '/api/profile', outcome: 'ok', ms: 0 },
    { api: '/api/profile/apps/{id}', outcome: 'ok', ms: 0 },
    { api: 'other', outcome: 'token_in_url', ms: 0 },
  ]);
});

test('no console line in this file holds a token, an id, a label, a value, a code or an address', () => {
  assert.ok(LINES.length > 100, `lines seen: ${LINES.length}`);
  const banned = [/sst_/, /prf_/, /grt_/, /203\.0\.113/, /delete-this-profile/, /America\/New_York/, /Bruins/, /EP9K/, /SECRET-WHY/, /evil\.example/];
  for (const line of LINES) for (const re of banned) assert.ok(!re.test(line), `${re}: ${line}`);
});
