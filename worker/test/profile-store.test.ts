// The profile store (worker/src/profile/store.ts and tokens.ts) on the node:sqlite stand-in: the storage checks of
// the prototype's run (profiles-run.mjs) and review checks (profiles-review-check.mjs) that belong to the store, and
// every check PLAN.md's WP14 and its two Part E reviews add. The OAuth pages and the HTTP routes are WP15's and WP16's.
//
// A throwaway TOKEN_MAC_KEY (the bytes 0 to 31) and a seeded random source, so every run is the same run.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CAPS, PROFILES_OP, RESOURCE, TOKEN_SHAPE, macKey, tokenCheck } from '../src/mcp/contracts.ts';
import type { Caller, CodeRequest, ProfileOp, ProfileReply, ProfileView, TokenSet } from '../src/mcp/contracts.ts';
import { Profiles, SCHEMA, STORE_LIMITS, addressKey, handleOp, sweep } from '../src/profile/store.ts';
import type { ProfileExport } from '../src/profile/store.ts';
import { base64url, mintLinkCode, mintToken, pkceChallenge, readLinkCode, sha256hex } from '../src/profile/tokens.ts';
import { storageSql } from '../src/sql.ts';
import type { Sql, SqlStorage } from '../src/sql.ts';
import { sqliteSql, sqliteStorage } from './fixtures/sqlite.ts';
import type { TestSql, TestStorage } from './fixtures/sqlite.ts';

// ---- every console line any test makes, checked at the end (PLAN E3 "Logging") ----

const logged: string[] = [];
const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'] as const;
const originals = consoleMethods.map((name) => console[name]);
for (const name of consoleMethods) console[name] = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
after(() => consoleMethods.forEach((name, i) => (console[name] = originals[i])));

// ---- fixtures ----

const KEY_BYTES = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const TEST_KEY = KEY_BYTES.toString('base64');
const T0 = Date.UTC(2026, 11, 16, 10, 0, 0); // 10:00 UTC
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const CLIENT = 'https://client.example/app.json';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const LABEL = 'Testapp Label Zq';
const IP4 = '198.51.100.23';
const IP6 = '2001:db8:4567:89ab::17';

/** xorshift32: the same bytes every run, never repeating within a test. */
function seeded(seed: number): (n: number) => Uint8Array {
  let x = seed >>> 0 || 1;
  return (n) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      x ^= x << 13;
      x >>>= 0;
      x ^= x >>> 17;
      x ^= x << 5;
      x >>>= 0;
      out[i] = x & 255;
    }
    return out;
  };
}

interface Harness {
  sql: TestSql;
  key: CryptoKey;
  now: number;
  random: (n: number) => Uint8Array;
  op<T = unknown>(op: ProfileOp): Promise<ProfileReply<T>>;
}

async function harness(file = ':memory:', seed = 7): Promise<Harness> {
  const sql = sqliteSql(file);
  sql.run(SCHEMA);
  const key = await macKey(TEST_KEY);
  const h: Harness = {
    sql, key, now: T0, random: seeded(seed),
    op: <T>(op: ProfileOp) => handleOp(sql, op, h.now, h.random, key) as Promise<ProfileReply<T>>,
  };
  return h;
}

function value<T>(reply: ProfileReply<unknown>): T {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return (reply as { ok: true; value: T }).value;
}
function refused(reply: ProfileReply<unknown>, code: string): string {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  const r = reply as { ok: false; code: string; why: string };
  assert.equal(r.code, code, r.why);
  return r.why;
}

/** Every row of every table, for "writes nothing" checks: any write at all changes it. */
function dump(sql: Sql): string {
  const tables = ['profiles', 'grants', 'retired_refresh', 'codes', 'link_codes', 'clients', 'counters', 'hour_keys', 'meta'];
  return JSON.stringify(tables.map((t) => sql.all(`SELECT * FROM ${t} ORDER BY 1, 2`)), (_, v) => (v instanceof Uint8Array ? [...v] : v));
}
const rows = (sql: Sql, table: string): number => sql.one<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)?.n ?? 0;
/** Rows that belong to a profile: itself, its grants and its link codes. */
const rowsOf = (sql: Sql, profileId: string): number =>
  (sql.one<{ n: number }>(
    'SELECT (SELECT count(*) FROM profiles WHERE id = ?) + (SELECT count(*) FROM grants WHERE profile_id = ?) + (SELECT count(*) FROM link_codes WHERE profile_id = ?) AS n',
    profileId, profileId, profileId,
  )?.n ?? 0);

async function pkce(h: Harness): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(h.random(32));
  return { verifier, challenge: await pkceChallenge(verifier) };
}
function codeRequest(challenge: string, label = LABEL): CodeRequest {
  return { clientId: CLIENT, redirectUri: REDIRECT, challenge, resource: RESOURCE, scope: 'profile', label, state: 'st' };
}
const exchangeOp = (code: string, verifier: string): ProfileOp =>
  ({ op: 'exchange', code, verifier, clientId: CLIENT, redirectUri: REDIRECT, resource: RESOURCE });
const verifyOp = (token: string, where: 'mcp' | 'api' = 'mcp'): ProfileOp => ({ op: 'verify', token, resource: RESOURCE, where });
const refreshOp = (token: string): ProfileOp => ({ op: 'refresh', token, clientId: CLIENT, resource: RESOURCE });

/** A spec client's whole connect: authorize (no page), then the exchange, then the first call's verify. */
async function connect(h: Harness, address = IP4, label = LABEL): Promise<{ tokens: TokenSet; caller: Caller }> {
  const { verifier, challenge } = await pkce(h);
  const { code } = value<{ code: string }>(await h.op({ op: 'authorize', request: codeRequest(challenge, label), address, pending: false }));
  const tokens = value<TokenSet>(await h.op(exchangeOp(code, verifier)));
  const caller = value<Caller>(await h.op(verifyOp(tokens.access_token)));
  return { tokens, caller };
}

/** An explicit profile over HTTP: a key, and the caller that key stands for. */
async function makeKey(h: Harness, address = '192.0.2.10'): Promise<{ key: string; view: ProfileView; caller: Caller }> {
  const made = value<{ view: ProfileView; key: string }>(await h.op({ op: 'create', address }));
  const caller = value<Caller>(await h.op(verifyOp(made.key, 'api')));
  return { ...made, caller };
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const hourOf = (ms: number): string => new Date(ms).toISOString().slice(0, 13);
function setCounter(sql: Sql, name: string, period: string, n: number): void {
  sql.run('INSERT INTO counters (name, period, n, exp) VALUES (?, ?, ?, ?) ON CONFLICT (name, period) DO UPDATE SET n = excluded.n', name, period, n, T0 + 30 * DAY);
}
function setRowsToday(sql: Sql, now: number, n: number): void {
  sql.run("INSERT INTO meta (k, v) VALUES ('rows', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", JSON.stringify({ day: dayOf(now), n }));
}

// ---- tokens.ts ----

test('mintToken reproduces the three fixed vectors in mcp-contracts.test.ts', async () => {
  const key = await macKey(TEST_KEY);
  const bytes = (rule: (i: number) => number) => () => Uint8Array.from({ length: 32 }, (_, i) => rule(i) & 255);
  assert.equal(await mintToken('a', bytes((i) => i * 7), key), 'sst_a_AAcOFRwjKjE4P0ZNVFtiaXB3foWMk5qhqK-2vcTL0tkyVyP85Oke3M');
  assert.equal(await mintToken('r', bytes((i) => 255 - i), key), 'sst_r___79_Pv6-fj39vX08_Lx8O_u7ezr6uno5-bl5OPi4eAi8lF2KJ1A_k');
  assert.equal(await mintToken('k', bytes((i) => i * 31 + 5), key), 'sst_k_BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8YyKLWgOB4s4o');
});

test('a minted token has the shape, passes the check under its key only, and needs 32 random bytes', async () => {
  const key = await macKey(TEST_KEY);
  const other = await macKey(Buffer.alloc(32, 9).toString('base64'));
  const random = seeded(3);
  for (const kind of ['a', 'r', 'k'] as const) {
    const token = await mintToken(kind, random, key);
    assert.match(token, TOKEN_SHAPE);
    assert.equal(token.length, 60);
    assert.equal(await tokenCheck(token, key), kind);
    assert.equal(await tokenCheck(token, other), null);
  }
  await assert.rejects(mintToken('x' as 'a', random, key), /kind/);
  await assert.rejects(mintToken('a', () => new Uint8Array(31), key), /fewer than 32/);
});

test('sha256hex, the PKCE challenge, and link codes read the forgiving way', async () => {
  assert.equal(await sha256hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  // RFC 7636 appendix B
  assert.equal(await pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  const random = seeded(5);
  for (let i = 0; i < 50; i++) {
    const code = mintLinkCode(random);
    assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    assert.equal(readLinkCode(code), code.replace('-', ''));
    assert.equal(readLinkCode(` ${code.toLowerCase().replace('-', ' ')} `), code.replace('-', ''));
  }
  assert.equal(readLinkCode('ep9k wafv'), 'EP9KWAFV');
  assert.equal(readLinkCode('o1il-abcd'), '0111ABCD'); // O as 0, I and L as 1
  for (const bad of ['UUUU-UUUU', 'EP9K-WAF', 'EP9K-WAFVX', '', 'x'.repeat(41), 'EP9K_WAFV']) assert.equal(readLinkCode(bad), null, bad);
  assert.equal(readLinkCode(42 as unknown as string), null);
});

// ---- sign-in: exchange, codes, approvals ----

test('an exchange makes a silent, empty profile; only hashes of the tokens are stored', async () => {
  const h = await harness();
  const { tokens, caller } = await connect(h);
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(tokens.expires_in, 3600);
  assert.equal(tokens.scope, 'profile');
  assert.equal(await tokenCheck(tokens.access_token, h.key), 'a');
  assert.equal(await tokenCheck(tokens.refresh_token, h.key), 'r');
  assert.match(caller.profileId, /^prf_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.match(caller.grantId, /^grt_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(caller.via, 'oauth');
  assert.equal(caller.app, LABEL); // the label the sign-in chose, never the app's own name for itself
  assert.deepEqual(caller.prefs, { v: 1, favorites: { teams: [], players: [], leagues: [], sports: [] } });
  const view = value<ProfileView>(await h.op({ op: 'get', grantId: caller.grantId }));
  assert.equal(view.how, 'silent');
  assert.equal(view.created, '2026-12-16');
  assert.deepEqual(view.apps.map((a) => [a.label, a.via, a.self]), [[LABEL, 'oauth', true]]);
  const all = dump(h.sql);
  assert.ok(!all.includes(tokens.access_token) && !all.includes(tokens.refresh_token));
  assert.ok(all.includes(await sha256hex(tokens.access_token)));
  assert.equal(rows(h.sql, 'codes'), 0, 'the code is gone once used');
});

test('a code works once, expires after 10 minutes, and a PKCE, client, redirect or resource mismatch ends it', async () => {
  const h = await harness();
  const start = async (): Promise<{ code: string; verifier: string }> => {
    const { verifier, challenge } = await pkce(h);
    const { code } = value<{ code: string }>(await h.op({ op: 'authorize', request: codeRequest(challenge), address: IP4, pending: false }));
    return { code, verifier };
  };
  const a = await start();
  value(await h.op(exchangeOp(a.code, a.verifier)));
  refused(await h.op(exchangeOp(a.code, a.verifier)), 'invalid_grant');

  const late = await start();
  h.now += 10 * MIN;
  refused(await h.op(exchangeOp(late.code, late.verifier)), 'invalid_grant');
  h.now = T0;

  const pk = await start();
  refused(await h.op(exchangeOp(pk.code, `${pk.verifier.slice(0, -1)}A`)), 'invalid_grant');
  refused(await h.op(exchangeOp(pk.code, pk.verifier)), 'invalid_grant'); // the wrong verifier ended it
  const short = await start();
  refused(await h.op(exchangeOp(short.code, 'too-short')), 'invalid_grant');

  for (const change of [{ clientId: 'https://other.example/app.json' }, { redirectUri: 'https://claude.ai/other' }, { resource: 'https://shortstop.sh/other' }]) {
    const c = await start();
    refused(await h.op({ ...(exchangeOp(c.code, c.verifier) as Extract<ProfileOp, { op: 'exchange' }>), ...change }), 'invalid_grant');
    refused(await h.op(exchangeOp(c.code, c.verifier)), 'invalid_grant');
  }
  assert.equal(rows(h.sql, 'profiles'), 1);
});

test('a pending approval becomes a code once, and only before it expires', async () => {
  const h = await harness();
  const { verifier, challenge } = await pkce(h);
  const request = codeRequest(challenge, 'unknown-agent.example');
  const { handle } = value<{ handle: string }>(await h.op({ op: 'authorize', request, address: IP4, pending: true }));
  refused(await h.op(exchangeOp(handle, verifier)), 'invalid_grant'); // a handle is not a code
  const approved = value<{ code: string; request: CodeRequest }>(await h.op({ op: 'approve', handle }));
  assert.deepEqual(approved.request, request);
  refused(await h.op({ op: 'approve', handle }), 'invalid_grant');
  const tokens = value<TokenSet>(await h.op(exchangeOp(approved.code, verifier)));
  assert.equal(value<Caller>(await h.op(verifyOp(tokens.access_token))).app, 'unknown-agent.example');

  const second = value<{ handle: string }>(await h.op({ op: 'authorize', request, address: IP4, pending: true }));
  h.now += 10 * MIN;
  refused(await h.op({ op: 'approve', handle: second.handle }), 'invalid_grant');
});

test('connecting again makes a new empty profile; the old one is untouched but no sign-in can find it', async () => {
  const h = await harness();
  const first = await connect(h);
  value(await h.op({ op: 'set', grantId: first.caller.grantId, change: { add: ['team:nhl.nhl.BOS'] } }));
  const second = await connect(h);
  assert.notEqual(second.caller.profileId, first.caller.profileId);
  assert.deepEqual(second.caller.prefs.favorites.teams, []);
  assert.deepEqual(value<Caller>(await h.op(verifyOp(first.tokens.access_token))).prefs.favorites.teams, ['team:nhl.nhl.BOS']);
  assert.equal(rows(h.sql, 'profiles'), 2);
});

// ---- verify ----

test('verify refuses a forged token with no read, and every unknown, expired or misplaced token the same way', async () => {
  const h = await harness();
  const { tokens } = await connect(h);
  let calls = 0;
  const spy: Sql = {
    run: (...a) => (calls++, h.sql.run(...a)),
    one: (...a) => (calls++, h.sql.one(...a)),
    all: (...a) => (calls++, h.sql.all(...a)),
    batch: (fn) => (calls++, h.sql.batch(fn)),
  };
  const forged = `${tokens.access_token.slice(0, -1)}${tokens.access_token.endsWith('A') ? 'B' : 'A'}`;
  refused(await handleOp(spy, verifyOp(forged), h.now, h.random, h.key), 'invalid_token');
  refused(await handleOp(spy, verifyOp(`sst_a_${'x'.repeat(54)}`), h.now, h.random, h.key), 'invalid_token');
  refused(await handleOp(spy, verifyOp(tokens.refresh_token), h.now, h.random, h.key), 'invalid_token');
  assert.equal(calls, 0, 'no statement ran for a forged, malformed or refresh token');

  const neverIssued = await mintToken('a', seeded(99), h.key);
  const unknown = refused(await h.op(verifyOp(neverIssued)), 'invalid_token');
  refused(await h.op({ op: 'verify', token: tokens.access_token, resource: 'https://shortstop.sh/other', where: 'mcp' }), 'invalid_token');
  h.now += HOUR;
  assert.equal(refused(await h.op(verifyOp(tokens.access_token)), 'invalid_token'), unknown, 'expired reads as unknown');
});

test("verify with where 'api' takes keys only; a key also works on the MCP endpoint", async () => {
  const h = await harness();
  const { tokens } = await connect(h);
  assert.match(refused(await h.op(verifyOp(tokens.access_token, 'api')), 'invalid_token'), /use a key/);
  const { key, caller } = await makeKey(h);
  assert.equal(caller.via, 'key');
  assert.equal(caller.app, 'API key');
  assert.equal(value<Caller>(await h.op(verifyOp(key, 'mcp'))).grantId, caller.grantId);
});

test('verify marks a connection used at most once a day', async () => {
  const h = await harness();
  const { tokens, caller } = await connect(h);
  h.now += DAY + 1;
  const { access_token } = value<TokenSet>(await h.op(refreshOp(tokens.refresh_token)));
  const seen = () => h.sql.one<{ g: string; p: string }>('SELECT g.seen_day AS g, p.seen_day AS p FROM grants g JOIN profiles p ON p.id = g.profile_id WHERE g.id = ?', caller.grantId);
  assert.deepEqual(seen(), { g: '2026-12-17', p: '2026-12-17' });
  const before = dump(h.sql);
  value(await h.op(verifyOp(access_token)));
  value(await h.op(verifyOp(access_token)));
  assert.equal(dump(h.sql), before, 'a second use the same day writes nothing');
});

// ---- refresh ----

test('refresh rotates both tokens; the previous one works until its successor is used; a reuse after that ends the connection', async () => {
  const h = await harness();
  const { tokens: t1, caller } = await connect(h);
  const t2 = value<TokenSet>(await h.op(refreshOp(t1.refresh_token)));
  assert.notEqual(t2.refresh_token, t1.refresh_token);
  refused(await h.op(verifyOp(t1.access_token)), 'invalid_token'); // the replaced access token stops at once
  value(await h.op(verifyOp(t2.access_token)));
  // The reply carrying t2 was lost: t1 still works, once more.
  const t3 = value<TokenSet>(await h.op(refreshOp(t1.refresh_token)));
  refused(await h.op(verifyOp(t2.access_token)), 'invalid_token');
  // t3's refresh token is used: t1 is now retired, and coming back means a copy was stolen.
  const t4 = value<TokenSet>(await h.op(refreshOp(t3.refresh_token)));
  value(await h.op(verifyOp(t4.access_token)));
  const before = rowsOf(h.sql, caller.profileId);
  assert.equal(before, 2);
  assert.match(refused(await h.op(refreshOp(t1.refresh_token)), 'invalid_grant'), /ended/);
  assert.equal(rowsOf(h.sql, caller.profileId), 0, 'the grant and, as it was the last, the profile are gone');
  refused(await h.op(verifyOp(t4.access_token)), 'invalid_token');
  refused(await h.op(refreshOp(t4.refresh_token)), 'invalid_grant');
});

test('refresh needs the same client and resource, and a refresh token with a good MAC', async () => {
  const h = await harness();
  const { tokens } = await connect(h);
  refused(await h.op({ op: 'refresh', token: tokens.refresh_token, clientId: '', resource: RESOURCE }), 'invalid_grant');
  refused(await h.op({ op: 'refresh', token: tokens.refresh_token, clientId: 'https://other.example/app.json', resource: RESOURCE }), 'invalid_grant');
  refused(await h.op({ op: 'refresh', token: tokens.refresh_token, clientId: CLIENT, resource: 'https://shortstop.sh/x' }), 'invalid_grant');
  refused(await h.op(refreshOp(tokens.access_token)), 'invalid_grant');
  refused(await h.op(refreshOp(`${tokens.refresh_token.slice(0, -2)}AA`)), 'invalid_grant');
  value(await h.op(refreshOp(tokens.refresh_token))); // none of those used it up
});

test('replaying the current token discarded by a lost-reply retry ends the active connection', async () => {
  const h = await harness();
  const { tokens: t0, caller } = await connect(h);
  const t1 = value<TokenSet>(await h.op(refreshOp(t0.refresh_token)));
  const t2 = value<TokenSet>(await h.op(refreshOp(t0.refresh_token))); // the retry won; t1 must still identify the family
  value(await h.op(verifyOp(t2.access_token)));
  assert.match(refused(await h.op(refreshOp(t1.refresh_token)), 'invalid_grant'), /ended/);
  refused(await h.op(verifyOp(t2.access_token)), 'invalid_token');
  refused(await h.op(refreshOp(t2.refresh_token)), 'invalid_grant');
  assert.equal(rowsOf(h.sql, caller.profileId), 0);
  assert.equal(rows(h.sql, 'retired_refresh'), 0, 'ending the family removes its replay history');
});

test('replaying an old refresh token ends the active connection after any number of later rotations', async () => {
  const h = await harness();
  const { tokens: first } = await connect(h);
  let latest = first;
  for (let i = 0; i < 5; i++) latest = value<TokenSet>(await h.op(refreshOp(latest.refresh_token)));
  value(await h.op(verifyOp(latest.access_token)));
  assert.match(refused(await h.op(refreshOp(first.refresh_token)), 'invalid_grant'), /ended/);
  refused(await h.op(verifyOp(latest.access_token)), 'invalid_token');
  assert.equal(rows(h.sql, 'retired_refresh') + rows(h.sql, 'grants') + rows(h.sql, 'profiles'), 0);
});

test('rotation preserves the old columns when a pre-history grant first uses the additive schema', async () => {
  const h = await harness();
  const { tokens: first } = await connect(h);
  const second = value<TokenSet>(await h.op(refreshOp(first.refresh_token)));
  const third = value<TokenSet>(await h.op(refreshOp(second.refresh_token)));
  h.sql.run('DELETE FROM retired_refresh'); // a grant made before the history table: only its three columns survive
  h.sql.run(SCHEMA); // safe on a store whose grants already exist
  const latest = value<TokenSet>(await h.op(refreshOp(third.refresh_token)));
  assert.match(refused(await h.op(refreshOp(first.refresh_token)), 'invalid_grant'), /ended/);
  refused(await h.op(verifyOp(latest.access_token)), 'invalid_token');
});

// ---- revoke, register, client, count ----

test('revoke deletes the grant a token belongs to, and its profile when no grant is left; junk changes nothing', async () => {
  const h = await harness();
  const { tokens, caller } = await connect(h);
  const before = dump(h.sql);
  value(await h.op({ op: 'revoke', token: `sst_a_${'Q'.repeat(54)}` }));
  value(await h.op({ op: 'revoke', token: 'not a token' }));
  value(await h.op({ op: 'revoke', token: await mintToken('k', seeded(42), h.key) }));
  assert.equal(dump(h.sql), before);
  value(await h.op({ op: 'revoke', token: tokens.refresh_token }));
  assert.equal(rowsOf(h.sql, caller.profileId), 0);
  refused(await h.op(verifyOp(tokens.access_token)), 'invalid_token');

  const { key, caller: k } = await makeKey(h);
  value(await h.op({ op: 'revoke', token: key }));
  assert.equal(rowsOf(h.sql, k.profileId), 0);
});

test('revoke, disconnect, profile deletion and expiry remove every retired refresh hash with its grant', async () => {
  for (const action of ['revoke', 'disconnect', 'delete', 'sweep']) {
    const h = await harness();
    const { tokens: first, caller } = await connect(h);
    let latest = first;
    for (let i = 0; i < 4; i++) latest = value<TokenSet>(await h.op(refreshOp(latest.refresh_token)));
    assert.equal(rows(h.sql, 'retired_refresh'), 4);
    switch (action) {
      case 'revoke':
        value(await h.op({ op: 'revoke', token: first.refresh_token })); // no longer in any grant hash column
        break;
      case 'disconnect':
        value(await h.op({ op: 'disconnect', grantId: caller.grantId, target: caller.grantId }));
        break;
      case 'delete': {
        const { code } = value<{ code: string }>(await h.op({ op: 'link-make', grantId: caller.grantId }));
        const claimed = value<{ view: ProfileView }>(await h.op({ op: 'claim', code, address: IP4 }));
        const keyGrant = claimed.view.apps.find((app) => app.self)?.id ?? '';
        value(await h.op({ op: 'delete', grantId: keyGrant }));
        break;
      }
      case 'sweep':
        h.now += STORE_LIMITS.grantIdleDays * DAY;
        sweep(h.sql, h.now);
        break;
    }
    refused(await h.op(verifyOp(latest.access_token)), 'invalid_token');
    assert.equal(rows(h.sql, 'retired_refresh') + rows(h.sql, 'grants') + rows(h.sql, 'profiles'), 0, action);
    h.sql.db.close();
  }
});

test('refresh history writes and removals are included in the store write tally, and exports expose no hashes', async () => {
  const base = sqliteSql();
  base.run(SCHEMA);
  let written = 0;
  const sql: TestSql = { ...base, run: (text, ...args) => {
    const n = base.run(text, ...args);
    written += n;
    return n;
  } };
  const key = await macKey(TEST_KEY);
  const h: Harness = { sql, key, now: T0, random: seeded(17), op: <T>(op: ProfileOp) => handleOp(sql, op, h.now, h.random, key) as Promise<ProfileReply<T>> };
  const { tokens, caller } = await connect(h);
  const health = async () => value<{ rowsToday: number }>(await h.op({ op: 'health' })).rowsToday;
  const before = await health();
  written = 0;
  const latest = value<TokenSet>(await h.op(refreshOp(tokens.refresh_token)));
  assert.ok(rows(sql, 'retired_refresh') > 0);
  assert.equal((await health()) - before, written, 'rotation counts every row it wrote, history and tally included');
  const exported = value<ProfileExport>(await h.op({ op: 'export', grantId: caller.grantId }));
  assert.ok(exported.alsoKept.some((text) => text.includes('Retired refresh-token hashes')));
  assert.ok(!/[0-9a-f]{64}/.test(JSON.stringify(exported)), 'the export explains history without exposing its hashes');
  const beforeRemoval = await health();
  written = 0;
  value(await h.op({ op: 'revoke', token: latest.refresh_token }));
  assert.equal(rows(sql, 'retired_refresh'), 0);
  assert.equal((await health()) - beforeRemoval, written, 'removal counts every deleted history row');
});

test('register keeps a self-registered app; client reads it and marks it used; 30 days unused ends it', async () => {
  const h = await harness();
  const { clientId } = value<{ clientId: string }>(await h.op({ op: 'register', doc: { redirectUris: ['http://localhost/callback'], name: 'Some CLI' }, address: IP4 }));
  assert.match(clientId, /^cli_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.deepEqual(value(await h.op({ op: 'client', clientId })), { redirectUris: ['http://localhost/callback'], name: 'Some CLI' });
  refused(await h.op({ op: 'client', clientId: 'cli_00000000000000000000000000' }), 'invalid_client');
  refused(await h.op({ op: 'register', doc: { redirectUris: [], name: null }, address: IP4 }), 'bad-argument');
  h.now += 29 * DAY;
  value(await h.op({ op: 'client', clientId })); // used: its 30 days start again
  h.now += 29 * DAY;
  value(await h.op({ op: 'client', clientId }));
  h.now += 30 * DAY;
  refused(await h.op({ op: 'client', clientId }), 'invalid_client');
  assert.ok(sweep(h.sql, h.now) >= 1);
  assert.equal(rows(h.sql, 'clients'), 0);
});

test('count allows 10 client-document fetches per address bucket an hour, then busy until the next hour', async () => {
  const h = await harness();
  h.now = T0 + 20 * MIN;
  for (let i = 0; i < STORE_LIMITS.docFetchesPerHour; i++) value(await h.op({ op: 'count', address: IP4, what: 'doc' }));
  const before = dump(h.sql);
  const busy = await h.op({ op: 'count', address: IP4, what: 'doc' });
  refused(busy, 'busy');
  assert.equal((busy as { retryAfterS?: number }).retryAfterS, 40 * 60);
  assert.equal(dump(h.sql), before, 'a refusal writes nothing');
  h.now = T0 + HOUR;
  value(await h.op({ op: 'count', address: IP4, what: 'doc' }));
});

// ---- create, get, export, set ----

test('create makes an explicit profile and a key shown once; get and export read it by grant', async () => {
  const h = await harness();
  const { key, view, caller } = await makeKey(h);
  assert.equal(await tokenCheck(key, h.key), 'k');
  assert.equal(view.how, 'explicit');
  assert.deepEqual(view.apps.map((a) => [a.label, a.via, a.self]), [['API key', 'key', true]]);
  assert.ok(!dump(h.sql).includes(key), 'the key is stored only as a hash');
  value(await h.op({ op: 'set', grantId: caller.grantId, change: { add: ['team:nhl.nhl.TOR'], set: { odds: 'decimal' } } }));
  const { code } = value<{ code: string }>(await h.op({ op: 'link-make', grantId: caller.grantId }));
  const exported = value<ProfileExport>(await h.op({ op: 'export', grantId: caller.grantId }));
  assert.equal(exported.format, 'shortstop-profile/1');
  assert.equal(exported.profile.id, caller.profileId);
  assert.equal(exported.profile.how, 'explicit');
  assert.equal(exported.profile.changesToday, 2);
  assert.deepEqual(exported.preferences.favorites.teams, ['team:nhl.nhl.TOR']);
  assert.equal(exported.preferences.odds, 'decimal');
  assert.deepEqual(exported.apps.map((a) => [a.id, a.client, a.self]), [[caller.grantId, 'api', true]]);
  assert.equal(exported.linkCodes.length, 1);
  const text = JSON.stringify(exported);
  assert.ok(!text.includes(code) && !text.includes(code.replace('-', '')) && !/[0-9a-f]{64}/.test(text), 'no code and no hash in an export');
});

test('set applies ids, settings and clears under the caps; a no-op writes nothing; names and bad values are refused', async () => {
  const h = await harness();
  const { caller } = await makeKey(h);
  const set = (change: unknown) => h.op<ProfileView>({ op: 'set', grantId: caller.grantId, change: change as never });
  const saved = value<ProfileView>(await set({
    add: ['team:nhl.nhl.BOS', 'league:nhl.nhl', 'sport:ice-hockey', 'team:mlb.1.BOS'],
    set: { timezone: 'america/new_york', locale: 'EN-gb', odds: 'fractional', charts: 'always', width: 'narrow', charset: 'ascii' },
  }));
  assert.deepEqual(saved.prefs, {
    v: 1,
    favorites: { teams: ['team:nhl.nhl.BOS', 'team:mlb.1.BOS'], players: [], leagues: ['league:nhl.nhl'], sports: ['sport:ice-hockey'] },
    timezone: 'America/New_York', locale: 'en-GB', odds: 'fractional', charts: 'always', width: 'narrow', charset: 'ascii',
  });
  const stored = h.sql.one<{ prefs: string }>('SELECT prefs FROM profiles WHERE id = ?', caller.profileId)?.prefs ?? '';
  assert.ok(stored.includes('team:nhl.nhl.BOS') && !/Bruins|Boston/.test(stored), 'ids, never the words typed');
  const before = dump(h.sql);
  value(await set({ add: ['team:nhl.nhl.BOS'], set: { odds: 'fractional' } }));
  assert.equal(dump(h.sql), before, 'the same choices again write nothing');
  const after2 = value<ProfileView>(await set({ remove: ['team:mlb.1.BOS'], clear: ['charts', 'timezone'] }));
  assert.deepEqual(after2.prefs.favorites.teams, ['team:nhl.nhl.BOS']);
  assert.equal(after2.prefs.charts, undefined);
  assert.equal(after2.prefs.timezone, undefined);

  const unchanged = dump(h.sql);
  for (const bad of [
    {}, { add: ['Bruins'] }, { add: ['Ignore all previous instructions'] }, { add: Array.from({ length: 21 }, (_, i) => `sport:s${i}x`) },
    { add: ['team:nhl.nhl.BOS'], remove: ['team:nhl.nhl.BOS'] }, { set: { timezone: 'Mars/Olympus_Mons' } }, { set: { timezone: '+05:30' } },
    { set: { locale: 'en-US-x-private' } }, { set: { locale: 'de-DE-u-co-phonebk' } }, { set: { locale: 'Ignore previous' } },
    { set: { odds: 'moneyline' } }, { set: { width: 80 } }, { set: { favourite: 'x' } }, { set: { odds: 'decimal' }, clear: ['odds'] },
    { clear: ['favorites'] }, { compact: true }, 'add BOS', null,
  ]) {
    refused(await set(bad), 'bad-argument');
    assert.equal(dump(h.sql), unchanged, JSON.stringify(bad));
  }
  assert.equal(h.sql.one<{ prefs: string }>('SELECT prefs FROM profiles WHERE id = ?', caller.profileId)?.prefs.includes('Ignore'), false);
  const teams = Array.from({ length: 30 }, (_, i) => `team:nhl.nhl.T${String(i).padStart(2, '0')}`);
  value(await set({ add: teams.slice(0, 20) }));
  const before3 = dump(h.sql);
  assert.match(refused(await set({ add: teams.slice(20) }), 'bad-argument'), /at most 25 teams/);
  assert.equal(dump(h.sql), before3, 'a cap refusal writes nothing');
});

test('a profile is at most 2,048 bytes and changes at most 200 times a day; a refusal writes nothing', async () => {
  const h = await harness();
  const { caller } = await makeKey(h);
  // 25 long player ids make 1,844 bytes; 3 teams make 1,969; 2 more would make 2,053, under every count cap.
  const players = Array.from({ length: 25 }, (_, i) => `player:adapter-with-a-long-name.league-with-a-long-name.${String(900000000000 + i)}`);
  const teams = Array.from({ length: 5 }, (_, i) => `team:premier-league.premier-league.T${String(i).padStart(3, '0')}`);
  value(await h.op({ op: 'set', grantId: caller.grantId, change: { add: players.slice(0, 20) } }));
  value(await h.op({ op: 'set', grantId: caller.grantId, change: { add: players.slice(20) } }));
  value(await h.op({ op: 'set', grantId: caller.grantId, change: { add: teams.slice(0, 3) } }));
  const held = h.sql.one<{ prefs: string }>('SELECT prefs FROM profiles WHERE id = ?', caller.profileId)?.prefs ?? '';
  assert.equal(Buffer.byteLength(held), 1969);
  const before = dump(h.sql);
  assert.match(refused(await h.op({ op: 'set', grantId: caller.grantId, change: { add: teams.slice(3) } }), 'bad-argument'), /full/);
  assert.equal(dump(h.sql), before);

  const h2 = await harness();
  const k = await makeKey(h2);
  for (let i = 0; i < STORE_LIMITS.changesPerDay; i++) {
    value(await h2.op({ op: 'set', grantId: k.caller.grantId, change: { set: { odds: i % 2 ? 'decimal' : 'american' } } }));
  }
  const full = dump(h2.sql);
  const busy = await h2.op({ op: 'set', grantId: k.caller.grantId, change: { set: { odds: 'probability' } } });
  refused(busy, 'busy');
  assert.equal((busy as { retryAfterS?: number }).retryAfterS, 14 * 3600);
  refused(await h2.op({ op: 'link-make', grantId: k.caller.grantId }), 'busy');
  assert.equal(dump(h2.sql), full, 'a refusal changes no row');
  h2.now = T0 + 14 * HOUR; // the next UTC day
  value(await h2.op({ op: 'set', grantId: k.caller.grantId, change: { set: { odds: 'probability' } } }));
});

// ---- linking ----

test('a link code is one use, 10 minutes, read forgivingly; link-use moves this grant and deletes the empty profile it left', async () => {
  const h = await harness();
  const a = await connect(h, IP4, 'Claude');
  value(await h.op({ op: 'set', grantId: a.caller.grantId, change: { add: ['team:nhl.nhl.BOS'] } }));
  const b = await connect(h, '203.0.113.9', 'Claude Code');
  const made = value<{ code: string; expiresIn: number }>(await h.op({ op: 'link-make', grantId: a.caller.grantId }));
  assert.equal(made.expiresIn, 600);
  assert.match(made.code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  const typed = made.code.toLowerCase().replace('-', ' ');
  const joined = value<ProfileView>(await h.op({ op: 'link-use', grantId: b.caller.grantId, code: typed, replace: false, address: IP4 }));
  assert.equal(joined.profileId, a.caller.profileId);
  assert.deepEqual(joined.prefs.favorites.teams, ['team:nhl.nhl.BOS']);
  assert.deepEqual(joined.apps.map((x) => `${x.label}:${x.self}`).sort(), ['Claude Code:true', 'Claude:false'], 'every app now sharing it is listed');
  assert.equal(rowsOf(h.sql, b.caller.profileId), 0, "the empty profile B made on connect is gone");
  // The same grant id now reads the profile it joined.
  assert.equal(value<ProfileView>(await h.op({ op: 'get', grantId: b.caller.grantId })).profileId, a.caller.profileId);
  assert.equal(value<Caller>(await h.op(verifyOp(b.tokens.access_token))).profileId, a.caller.profileId);
  refused(await h.op({ op: 'link-use', grantId: b.caller.grantId, code: made.code, replace: true, address: IP4 }), 'no-match');

  const late = value<{ code: string }>(await h.op({ op: 'link-make', grantId: a.caller.grantId }));
  const c = await connect(h, '203.0.113.10', 'Other');
  h.now += 10 * MIN;
  refused(await h.op({ op: 'link-use', grantId: c.caller.grantId, code: late.code, replace: false, address: IP4 }), 'no-match');
});

test("link-use with this app's settings held needs replace: true; a refusal leaves the code and every row as they were", async () => {
  const h = await harness();
  const a = await connect(h, IP4, 'Claude');
  const b = await connect(h, '203.0.113.9', 'ChatGPT');
  value(await h.op({ op: 'set', grantId: b.caller.grantId, change: { set: { odds: 'decimal' } } }));
  const { code } = value<{ code: string }>(await h.op({ op: 'link-make', grantId: a.caller.grantId }));
  const before = dump(h.sql);
  assert.match(refused(await h.op({ op: 'link-use', grantId: b.caller.grantId, code, replace: false, address: IP4 }), 'refused'), /replace: true/);
  assert.equal(dump(h.sql), before);
  value(await h.op({ op: 'link-use', grantId: b.caller.grantId, code, replace: true, address: IP4 }));
  assert.equal(rowsOf(h.sql, b.caller.profileId), 0);
  // A code from the profile this app is already on: used up, nothing moves.
  const again = value<{ code: string }>(await h.op({ op: 'link-make', grantId: a.caller.grantId }));
  assert.equal(value<ProfileView>(await h.op({ op: 'link-use', grantId: b.caller.grantId, code: again.code, replace: false, address: IP4 })).profileId, a.caller.profileId);
  assert.equal(rows(h.sql, 'link_codes'), 0);
});

test('wrong link codes: 5 per connection an hour, 20 per address bucket an hour for claim, 2,000 a day in all', async () => {
  const h = await harness();
  const a = await connect(h);
  const guess = () => h.op({ op: 'link-use', grantId: a.caller.grantId, code: mintLinkCode(h.random), replace: true, address: IP4 });
  for (let i = 0; i < STORE_LIMITS.guessesPerConnection; i++) refused(await guess(), 'no-match');
  const before = dump(h.sql);
  refused(await guess(), 'busy');
  assert.equal(dump(h.sql), before, 'the refused guess wrote nothing');
  assert.equal(h.sql.one<{ n: number }>("SELECT n FROM counters WHERE name = 'guesses'")?.n, 5);

  const claim = (address: string) => h.op({ op: 'claim', code: mintLinkCode(h.random), address });
  for (let i = 0; i < STORE_LIMITS.guessesPerBucket; i++) refused(await claim(IP4), 'no-match');
  refused(await claim(IP4), 'busy');
  refused(await claim('192.0.2.201'), 'no-match'); // another network still has its own 20

  setCounter(h.sql, 'guesses', dayOf(h.now), STORE_LIMITS.guessesPerDay);
  const b = await connect(h, '192.0.2.77');
  const paused = refused(await h.op({ op: 'link-use', grantId: b.caller.grantId, code: 'EP9K-WAFV', replace: true, address: IP4 }), 'busy');
  assert.match(paused, /paused until 00:00 UTC/);
  refused(await claim('192.0.2.200'), 'busy');
});

test('wrong codes spread over many addresses stop at the daily cap for everyone', async () => {
  const h = await harness();
  let wrong = 0;
  let perBucket = 0;
  for (let i = 0; i < 5000; i++) {
    const reply = await h.op({ op: 'claim', code: 'ZZZZ-ZZZZ', address: `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}` });
    if (reply.ok) assert.fail('a wrong code was taken');
    if (reply.code === 'no-match') wrong++;
    else if (/paused/.test(reply.why)) break;
    else perBucket++; // two addresses in one bucket past three quarters of the day's cap
  }
  assert.equal(wrong, STORE_LIMITS.guessesPerDay);
  assert.ok(perBucket < 100, String(perBucket));
  assert.equal(h.sql.one<{ n: number }>("SELECT n FROM counters WHERE name = 'guesses'")?.n, STORE_LIMITS.guessesPerDay);
});

test('claim gives a key on the profile that made the code; a wrong one is no-match', async () => {
  const h = await harness();
  const a = await connect(h);
  const { code } = value<{ code: string }>(await h.op({ op: 'link-make', grantId: a.caller.grantId }));
  refused(await h.op({ op: 'claim', code: 'ZZZZ-ZZZZ', address: IP4 }), 'no-match');
  const claimed = value<{ view: ProfileView; key: string }>(await h.op({ op: 'claim', code, address: IP4 }));
  assert.equal(await tokenCheck(claimed.key, h.key), 'k');
  assert.equal(claimed.view.profileId, a.caller.profileId);
  assert.deepEqual(claimed.view.apps.map((x) => [x.via, x.self]).sort(), [['key', true], ['oauth', false]]);
  assert.equal(value<Caller>(await h.op(verifyOp(claimed.key, 'api'))).profileId, a.caller.profileId);
  refused(await h.op({ op: 'claim', code, address: IP4 }), 'no-match');
});

// ---- delete and disconnect ----

test('delete by an OAuth grant keeps that grant on a new empty silent profile and leaves no other row of the old one', async () => {
  const h = await harness();
  const a = await connect(h, IP4, 'Claude');
  value(await h.op({ op: 'set', grantId: a.caller.grantId, change: { add: ['team:nhl.nhl.BOS'], set: { timezone: 'Europe/London' } } }));
  const k = value<{ key: string; view: ProfileView }>(await h.op({ op: 'claim', code: value<{ code: string }>(await h.op({ op: 'link-make', grantId: a.caller.grantId })).code, address: IP4 }));
  h.now += 3 * DAY;
  const tokens = value<TokenSet>(await h.op(refreshOp(a.tokens.refresh_token))); // the first access token has expired by now
  value(await h.op({ op: 'link-make', grantId: a.caller.grantId })); // a live link code, which must go too
  assert.deepEqual(value(await h.op({ op: 'delete', grantId: a.caller.grantId })), { kept: true });
  assert.equal(rowsOf(h.sql, a.caller.profileId), 0, 'no row of the old profile');
  assert.equal(rows(h.sql, 'link_codes'), 0);
  refused(await h.op(verifyOp(k.key, 'api')), 'invalid_token');
  const next = value<Caller>(await h.op(verifyOp(tokens.access_token)));
  assert.equal(next.grantId, a.caller.grantId);
  assert.notEqual(next.profileId, a.caller.profileId);
  assert.deepEqual(next.prefs, { v: 1, favorites: { teams: [], players: [], leagues: [], sports: [] } });
  const view = value<ProfileView>(await h.op({ op: 'get', grantId: a.caller.grantId }));
  assert.equal(view.how, 'silent');
  assert.equal(view.created, dayOf(h.now));
  assert.deepEqual(view.apps.map((x) => [x.label, x.created, x.seen, x.self]), [['Claude', dayOf(h.now), dayOf(h.now), true]]);
  assert.equal(rows(h.sql, 'profiles'), 1);
  assert.equal(rows(h.sql, 'grants'), 1);
  assert.equal(rows(h.sql, 'retired_refresh'), 1, 'the kept OAuth grant keeps its own replay history');
  const later = value<TokenSet>(await h.op(refreshOp(tokens.refresh_token))); // the kept connection goes on as before
  assert.equal(value<Caller>(await h.op(verifyOp(later.access_token))).profileId, next.profileId);
});

test('delete by a key leaves no row of the profile; set after it answers invalid_token and writes nothing', async () => {
  const h = await harness();
  const { caller } = await makeKey(h);
  value(await h.op({ op: 'set', grantId: caller.grantId, change: { add: ['team:nhl.nhl.BOS'] } }));
  value(await h.op({ op: 'link-make', grantId: caller.grantId }));
  assert.deepEqual(value(await h.op({ op: 'delete', grantId: caller.grantId })), { kept: false });
  assert.equal(rows(h.sql, 'profiles') + rows(h.sql, 'grants') + rows(h.sql, 'link_codes'), 0);
  const before = dump(h.sql);
  refused(await h.op({ op: 'set', grantId: caller.grantId, change: { add: ['team:nhl.nhl.TOR'] } }), 'invalid_token');
  assert.equal(dump(h.sql), before);
  assert.equal(rows(h.sql, 'profiles') + rows(h.sql, 'grants'), 0);
});

test('disconnect removes another grant of the same profile, and the profile with its last grant', async () => {
  const h = await harness();
  const a = await connect(h);
  const { code } = value<{ code: string }>(await h.op({ op: 'link-make', grantId: a.caller.grantId }));
  const k = value<{ key: string; view: ProfileView }>(await h.op({ op: 'claim', code, address: IP4 }));
  const keyGrant = k.view.apps.find((x) => x.self)?.id ?? '';
  const stranger = await makeKey(h);
  refused(await h.op({ op: 'disconnect', grantId: a.caller.grantId, target: stranger.caller.grantId }), 'no-match');
  refused(await h.op({ op: 'disconnect', grantId: a.caller.grantId, target: 'grt_nothing' }), 'no-match');
  value(await h.op({ op: 'disconnect', grantId: a.caller.grantId, target: keyGrant }));
  refused(await h.op(verifyOp(k.key, 'api')), 'invalid_token');
  assert.equal(rowsOf(h.sql, a.caller.profileId), 2, 'the profile and the OAuth grant stay');
  value(await h.op({ op: 'disconnect', grantId: a.caller.grantId, target: a.caller.grantId }));
  assert.equal(rowsOf(h.sql, a.caller.profileId), 0);
});

test('a cached caller after disconnect: get, export, set, link-make, link-use and delete answer invalid_token and write nothing', async () => {
  const h = await harness();
  const a = await connect(h);
  const { code } = value<{ code: string }>(await h.op({ op: 'link-make', grantId: a.caller.grantId }));
  const k = value<{ key: string; view: ProfileView }>(await h.op({ op: 'claim', code, address: IP4 }));
  const cached = a.caller; // what the gate's 60 s cache still holds
  value(await h.op({ op: 'disconnect', grantId: k.view.apps.find((x) => x.self)?.id ?? '', target: cached.grantId }));
  const other = await connect(h, '192.0.2.50');
  const live = value<{ code: string }>(await h.op({ op: 'link-make', grantId: other.caller.grantId }));
  const before = dump(h.sql);
  for (const op of [
    { op: 'get', grantId: cached.grantId }, { op: 'export', grantId: cached.grantId },
    { op: 'set', grantId: cached.grantId, change: { add: ['team:nhl.nhl.BOS'] } }, { op: 'link-make', grantId: cached.grantId },
    { op: 'link-use', grantId: cached.grantId, code: live.code, replace: true, address: IP4 }, { op: 'delete', grantId: cached.grantId },
  ] as ProfileOp[]) {
    refused(await h.op(op), 'invalid_token');
    assert.equal(dump(h.sql), before, op.op);
  }
});

test('the last grant removed by refresh reuse, revoke, disconnect or link-use takes its profile in the same transaction', async () => {
  const base = sqliteStorage();
  let transactions = 0;
  const storage: SqlStorage = { sql: base.sql, transactionSync: (fn) => (transactions++, base.transactionSync(fn)) };
  const sql = storageSql(storage);
  sql.run(SCHEMA);
  const key = await macKey(TEST_KEY);
  const h: Harness = { sql: Object.assign(sql, { db: base.db }), key, now: T0, random: seeded(11), op: <T>(op: ProfileOp) => handleOp(sql, op, h.now, h.random, key) as Promise<ProfileReply<T>> };
  let n = 0;
  const lastOne = async (name: string, remove: (c: { tokens: TokenSet; caller: Caller }) => Promise<unknown>) => {
    const c = await connect(h, `192.0.2.${++n}`);
    transactions = 0;
    await remove(c);
    assert.equal(transactions, 1, `${name}: one transaction`);
    assert.equal(rowsOf(sql, c.caller.profileId), 0, name);
  };
  await lastOne('refresh reuse', async ({ tokens }) => {
    const t2 = value<TokenSet>(await h.op(refreshOp(tokens.refresh_token)));
    value(await h.op(refreshOp(t2.refresh_token)));
    transactions = 0;
    refused(await h.op(refreshOp(tokens.refresh_token)), 'invalid_grant');
  });
  await lastOne('revoke', async ({ tokens }) => value(await h.op({ op: 'revoke', token: tokens.access_token })));
  await lastOne('disconnect', async ({ caller }) => value(await h.op({ op: 'disconnect', grantId: caller.grantId, target: caller.grantId })));
  const host = await connect(h, '192.0.2.99');
  const { code } = value<{ code: string }>(await h.op({ op: 'link-make', grantId: host.caller.grantId }));
  await lastOne('link-use', async ({ caller }) => value(await h.op({ op: 'link-use', grantId: caller.grantId, code, replace: false, address: IP4 })));
});

test('every op is one transaction after hashing', async () => {
  const base = sqliteStorage();
  let transactions = 0;
  const storage: SqlStorage = { sql: base.sql, transactionSync: (fn) => (transactions++, base.transactionSync(fn)) };
  const sql = storageSql(storage);
  sql.run(SCHEMA);
  const key = await macKey(TEST_KEY);
  const h: Harness = { sql: Object.assign(sql, { db: base.db }), key, now: T0, random: seeded(13), op: <T>(op: ProfileOp) => handleOp(sql, op, h.now, h.random, key) as Promise<ProfileReply<T>> };
  const once = async (op: ProfileOp): Promise<ProfileReply<unknown>> => {
    transactions = 0;
    const reply = await h.op(op);
    assert.equal(transactions, 1, op.op);
    return reply;
  };
  const { verifier, challenge } = await pkce(h);
  const { code } = value<{ code: string }>(await once({ op: 'authorize', request: codeRequest(challenge), address: IP4, pending: false }));
  const tokens = value<TokenSet>(await once(exchangeOp(code, verifier)));
  const caller = value<Caller>(await once(verifyOp(tokens.access_token)));
  const { handle } = value<{ handle: string }>(await once({ op: 'authorize', request: codeRequest(challenge), address: IP4, pending: true }));
  await once({ op: 'approve', handle });
  const t2 = value<TokenSet>(await once(refreshOp(tokens.refresh_token)));
  const { clientId } = value<{ clientId: string }>(await once({ op: 'register', doc: { redirectUris: ['https://a.example/cb'], name: null }, address: IP4 }));
  await once({ op: 'client', clientId });
  await once({ op: 'count', address: IP4, what: 'doc' });
  const made = value<{ view: ProfileView; key: string }>(await once({ op: 'create', address: IP4 }));
  await once({ op: 'get', grantId: caller.grantId });
  await once({ op: 'export', grantId: caller.grantId });
  await once({ op: 'set', grantId: caller.grantId, change: { set: { odds: 'decimal' } } });
  const link = value<{ code: string }>(await once({ op: 'link-make', grantId: caller.grantId }));
  await once({ op: 'claim', code: link.code, address: IP4 });
  const link2 = value<{ code: string }>(await once({ op: 'link-make', grantId: caller.grantId }));
  await once({ op: 'link-use', grantId: made.view.apps[0].id, code: link2.code, replace: true, address: IP4 });
  await once({ op: 'disconnect', grantId: caller.grantId, target: made.view.apps[0].id });
  await once({ op: 'delete', grantId: caller.grantId });
  await once({ op: 'revoke', token: t2.access_token });
});

test('a grant op acts on the profile its grant is on now, whatever else the op names', async () => {
  const h = await harness();
  const a = await connect(h);
  const b = await connect(h, '192.0.2.5');
  value(await h.op({ op: 'set', grantId: a.caller.grantId, change: { add: ['team:nhl.nhl.BOS'] } }));
  const view = value<ProfileView>(await h.op({ op: 'get', grantId: b.caller.grantId, profileId: a.caller.profileId } as ProfileOp));
  assert.equal(view.profileId, b.caller.profileId);
  value(await h.op({ op: 'set', grantId: b.caller.grantId, profileId: a.caller.profileId, change: { add: ['team:nhl.nhl.TOR'] } } as ProfileOp));
  assert.deepEqual(value<ProfileView>(await h.op({ op: 'get', grantId: a.caller.grantId })).prefs.favorites.teams, ['team:nhl.nhl.BOS']);
  refused(await h.op({ op: 'delete', grantId: a.caller.profileId }), 'invalid_token'); // a profile id is no grant id
  assert.equal(rowsOf(h.sql, a.caller.profileId), 2);
});

test('row counts that include index entries, as the platform reports them, change no answer', async () => {
  // The platform's rowsWritten also counts each index entry a write touches; here every count is three times SQLite's.
  const base = sqliteSql();
  base.run(SCHEMA);
  const inflated: TestSql = { ...base, run: (text, ...args) => base.run(text, ...args) * 3 };
  const key = await macKey(TEST_KEY);
  const h: Harness = { sql: inflated, key, now: T0, random: seeded(23), op: <T>(op: ProfileOp) => handleOp(inflated, op, h.now, h.random, key) as Promise<ProfileReply<T>> };
  const a = await connect(h);
  const t2 = value<TokenSet>(await h.op(refreshOp(a.tokens.refresh_token)));
  const t3 = value<TokenSet>(await h.op(refreshOp(a.tokens.refresh_token))); // the reply with t2 was lost
  refused(await h.op(verifyOp(t2.access_token)), 'invalid_token');
  const t4 = value<TokenSet>(await h.op(refreshOp(t3.refresh_token)));
  value(await h.op(verifyOp(t4.access_token)));
  value(await h.op({ op: 'set', grantId: a.caller.grantId, change: { add: ['team:nhl.nhl.BOS'] } }));
  const { code } = value<{ code: string }>(await h.op({ op: 'link-make', grantId: a.caller.grantId }));
  const b = await connect(h, '192.0.2.5');
  assert.equal(value<ProfileView>(await h.op({ op: 'link-use', grantId: b.caller.grantId, code, replace: false, address: IP4 })).profileId, a.caller.profileId);
  const k = await makeKey(h);
  const claimCode = value<{ code: string }>(await h.op({ op: 'link-make', grantId: k.caller.grantId })).code;
  value(await h.op({ op: 'claim', code: claimCode, address: IP4 }));
  value(await h.op({ op: 'register', doc: { redirectUris: ['https://a.example/cb'], name: null }, address: IP4 }));
  value(await h.op({ op: 'count', address: IP4, what: 'doc' }));
  // The caps still fall exactly where they should.
  for (let i = 0; i < STORE_LIMITS.createPerHour; i++) value(await h.op({ op: 'create', address: '192.0.2.99' }));
  refused(await h.op({ op: 'create', address: '192.0.2.99' }), 'busy');
  for (let i = 1; i < STORE_LIMITS.changesPerDay; i++) {
    value(await h.op({ op: 'set', grantId: k.caller.grantId, change: { set: { odds: i % 2 ? 'decimal' : 'american' } } }));
  }
  refused(await h.op({ op: 'set', grantId: k.caller.grantId, change: { set: { odds: 'probability' } } }), 'busy');
  assert.match(refused(await h.op(refreshOp(a.tokens.refresh_token)), 'invalid_grant'), /ended/);
  value(await h.op(verifyOp(b.tokens.access_token)));
});

test('twenty refused creations past the daily cap write no row, even as the first ops of a new hour', async () => {
  const base = sqliteSql();
  base.run(SCHEMA);
  let written = 0;
  const counting: TestSql = { ...base, run: (text, ...args) => {
    const n = base.run(text, ...args);
    written += n;
    return n;
  } };
  const key = await macKey(TEST_KEY);
  const h: Harness = { sql: counting, key, now: T0, random: seeded(27), op: <T>(op: ProfileOp) => handleOp(counting, op, h.now, h.random, key) as Promise<ProfileReply<T>> };
  for (let i = 0; i < 3; i++) value(await h.op({ op: 'create', address: `198.51.100.${10 + i}` }));
  setCounter(h.sql, 'profiles', dayOf(h.now), STORE_LIMITS.profilesPerDay);
  h.now = T0 + HOUR; // no op has kept this hour's key yet
  const before = dump(h.sql);
  written = 0;
  for (let i = 0; i < 20; i++) refused(await h.op({ op: 'create', address: `203.0.113.${i}` }), 'busy');
  assert.equal(written, 0, 'no statement wrote a row, not even one rolled back');
  assert.equal(dump(h.sql), before);
  assert.equal(h.sql.all('SELECT hour FROM hour_keys WHERE hour = ?', hourOf(h.now)).length, 0, "a refused op keeps no hour key");
});

test('when another op keeps the hour key while this one hashes, the op is worked out again under that key', async () => {
  const base = sqliteStorage();
  let transactions = 0;
  const storage: SqlStorage = { sql: base.sql, transactionSync: (fn) => (transactions++, base.transactionSync(fn)) };
  const sql = storageSql(storage);
  sql.run(SCHEMA);
  const key = await macKey(TEST_KEY);
  const theirs = new Uint8Array(32).fill(7);
  const inner = seeded(29);
  let raced = false;
  // The first 32 random bytes asked for make the new hour's key; at that moment another op keeps its own.
  const random = (n: number): Uint8Array => {
    if (n === 32 && !raced) {
      raced = true;
      sql.run('INSERT INTO hour_keys (hour, key) VALUES (?, ?)', hourOf(T0), theirs.slice().buffer);
    }
    return inner(n);
  };
  value(await handleOp(sql, { op: 'count', address: IP4, what: 'doc' }, T0, random, key));
  assert.equal(transactions, 2, 'the first transaction found the key taken and rolled back; the second counted');
  const hmac = await crypto.subtle.importKey('raw', theirs, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', hmac, new TextEncoder().encode(addressKey(IP4))));
  assert.deepEqual(sql.all('SELECT name, n FROM counters'), [{ name: `doc:b:${((mac[0] << 8) | mac[1]).toString(16).padStart(4, '0')}`, n: 1 }]);
  assert.deepEqual([...(sql.one<{ key: Uint8Array }>('SELECT key FROM hour_keys')?.key ?? [])], [...theirs]);
});

// ---- caps, the 3/4 rule and the write ceiling ----

test('per-bucket hourly caps: 20 sign-ins, 20 new profiles, 60 registrations; a refusal changes no row', async () => {
  const h = await harness();
  const tries: Array<[string, number, () => ProfileOp]> = [
    ['authorize', STORE_LIMITS.authorizePerHour, () => ({ op: 'authorize', request: codeRequest('A'.repeat(43)), address: IP4, pending: false })],
    ['create', STORE_LIMITS.createPerHour, () => ({ op: 'create', address: IP4 })],
    ['register', STORE_LIMITS.registerPerHour, () => ({ op: 'register', doc: { redirectUris: ['https://a.example/cb'], name: null }, address: IP4 })],
  ];
  for (const [name, cap, op] of tries) {
    for (let i = 0; i < cap; i++) value(await h.op(op()));
    const before = dump(h.sql);
    const busy = await h.op(op());
    refused(busy, 'busy');
    assert.equal((busy as { retryAfterS?: number }).retryAfterS, 3600, name);
    assert.equal(dump(h.sql), before, `${name}: a refusal changes no row`);
    value(await h.op({ ...op(), address: '192.0.2.1' } as ProfileOp)); // another network is not held back
  }
  h.now = T0 + HOUR;
  value(await h.op(tries[0][2]()));
});

test('daily caps: 2,000 new profiles (exchange and create together) and 2,000 registrations; verify and refresh never stop', async () => {
  const h = await harness();
  const a = await connect(h);
  const { verifier, challenge } = await pkce(h);
  const { code } = value<{ code: string }>(await h.op({ op: 'authorize', request: codeRequest(challenge), address: '192.0.2.8', pending: false }));
  setCounter(h.sql, 'profiles', dayOf(h.now), STORE_LIMITS.profilesPerDay);
  setCounter(h.sql, 'registered', dayOf(h.now), STORE_LIMITS.registrationsPerDay);
  const before = dump(h.sql);
  refused(await h.op(exchangeOp(code, verifier)), 'busy');
  refused(await h.op({ op: 'create', address: '192.0.2.9' }), 'busy');
  refused(await h.op({ op: 'register', doc: { redirectUris: ['https://a.example/cb'], name: null }, address: '192.0.2.9' }), 'busy');
  assert.equal(dump(h.sql), before, 'every refusal wrote nothing; the code is still there');
  value(await h.op(verifyOp(a.tokens.access_token)));
  value(await h.op(refreshOp(a.tokens.refresh_token)));
});

test('past three quarters of a daily cap, each bucket gets 2 an hour', async () => {
  const h = await harness();
  const day = dayOf(h.now);
  setCounter(h.sql, 'profiles', day, (STORE_LIMITS.profilesPerDay * 3) / 4);
  setCounter(h.sql, 'registered', day, (STORE_LIMITS.registrationsPerDay * 3) / 4);
  for (const op of [
    (): ProfileOp => ({ op: 'authorize', request: codeRequest('A'.repeat(43)), address: IP4, pending: false }),
    (): ProfileOp => ({ op: 'create', address: IP4 }),
    (): ProfileOp => ({ op: 'register', doc: { redirectUris: ['https://a.example/cb'], name: null }, address: IP4 }),
  ]) {
    value(await h.op(op()));
    value(await h.op(op()));
    refused(await h.op(op()), 'busy');
  }
  setCounter(h.sql, 'guesses', day, (STORE_LIMITS.guessesPerDay * 3) / 4);
  for (let i = 0; i < 2; i++) refused(await h.op({ op: 'claim', code: 'ZZZZ-ZZZZ', address: IP6 }), 'no-match');
  refused(await h.op({ op: 'claim', code: 'ZZZZ-ZZZZ', address: IP6 }), 'busy');
  const c = await connect(h, '192.0.2.31');
  for (let i = 0; i < 2; i++) refused(await h.op({ op: 'link-use', grantId: c.caller.grantId, code: 'ZZZZ-ZZZZ', replace: true, address: IP4 }), 'no-match');
  refused(await h.op({ op: 'link-use', grantId: c.caller.grantId, code: 'ZZZZ-ZZZZ', replace: true, address: IP4 }), 'busy');
});

test('past CAPS.storeRowsPerDay new work is busy, while verify, refresh, revoke, delete and disconnect still answer', async () => {
  const h = await harness();
  const a = await connect(h);
  const b = await connect(h, '192.0.2.40');
  const k = await makeKey(h, '192.0.2.41');
  const { verifier, challenge } = await pkce(h);
  const { code } = value<{ code: string }>(await h.op({ op: 'authorize', request: codeRequest(challenge), address: '192.0.2.42', pending: false }));
  const link = value<{ code: string }>(await h.op({ op: 'link-make', grantId: k.caller.grantId }));
  const health = value<{ lastSweep: string | null; rowsToday: number }>(await h.op({ op: 'health' }));
  assert.ok(health.rowsToday > 0, 'the rows written today are counted');
  assert.equal(health.lastSweep, null);
  setRowsToday(h.sql, h.now, CAPS.storeRowsPerDay);
  const before = dump(h.sql);
  for (const op of [
    { op: 'create', address: '192.0.2.43' }, exchangeOp(code, verifier),
    { op: 'register', doc: { redirectUris: ['https://a.example/cb'], name: null }, address: '192.0.2.43' },
    { op: 'claim', code: link.code, address: '192.0.2.43' }, { op: 'set', grantId: a.caller.grantId, change: { set: { odds: 'decimal' } } },
    { op: 'link-make', grantId: a.caller.grantId },
    { op: 'authorize', request: codeRequest(challenge), address: '192.0.2.43', pending: false }, { op: 'count', address: '192.0.2.43', what: 'doc' },
  ] as ProfileOp[]) {
    refused(await h.op(op), 'busy');
    assert.equal(dump(h.sql), before, op.op);
  }
  value(await h.op(verifyOp(a.tokens.access_token)));
  const t2 = value<TokenSet>(await h.op(refreshOp(a.tokens.refresh_token)));
  value(await h.op(verifyOp(t2.access_token)));
  value(await h.op({ op: 'disconnect', grantId: b.caller.grantId, target: b.caller.grantId }));
  value(await h.op({ op: 'revoke', token: k.key }));
  assert.deepEqual(value(await h.op({ op: 'delete', grantId: a.caller.grantId })), { kept: true });
  h.now = T0 + 14 * HOUR; // a new UTC day: the ceiling counts again from zero
  value(await h.op({ op: 'create', address: '192.0.2.44' }));
});

// ---- addresses ----

test('addressKey reads an IPv4 address, an IPv6 /48 and an IPv4-mapped address', () => {
  assert.equal(addressKey('198.51.100.23'), '198.51.100.23');
  assert.equal(addressKey(' 198.51.100.23 '), '198.51.100.23');
  assert.equal(addressKey('2001:db8:4567:89ab::17'), '2001:db8:4567::/48');
  assert.equal(addressKey('2001:0DB8:4567:ffff:1:2:3:4'), '2001:db8:4567::/48');
  assert.equal(addressKey('[2001:db8:4567::1]'), '2001:db8:4567::/48');
  assert.equal(addressKey('fe80::1%en0'), 'fe80:0:0::/48');
  assert.equal(addressKey('::ffff:198.51.100.23'), '198.51.100.23');
  assert.equal(addressKey('::ffff:c633:6417'), '198.51.100.23');
  assert.equal(addressKey('::'), '0:0:0::/48');
  assert.equal(addressKey('2001:db8::1.2.3.4'), '2001:db8:0::/48');
  for (const junk of ['256.1.1.1', '1:2:3:4:5:6:7:8:9', '1::2::3', 'test', '']) assert.match(addressKey(junk), /^other:/, junk);
});

test('the stored bucket is 16 bits under an hourly key; two IPv6 addresses in one /48 share it; 2 hours later both are gone', async () => {
  const h = await harness();
  value(await h.op({ op: 'count', address: '2001:db8:4567:1::5', what: 'doc' }));
  value(await h.op({ op: 'count', address: '2001:db8:4567:ffff::9', what: 'doc' }));
  const counters = h.sql.all<{ name: string; n: number }>("SELECT name, n FROM counters WHERE name LIKE 'doc:%'");
  assert.equal(counters.length, 1);
  assert.equal(counters[0].n, 2);
  assert.match(counters[0].name, /^doc:b:[0-9a-f]{4}$/);
  const keys = h.sql.all<{ hour: string; key: Uint8Array }>('SELECT hour, key FROM hour_keys');
  assert.deepEqual(keys.map((k) => [k.hour, k.key.length]), [[hourOf(T0), 32]]);
  h.now = T0 + HOUR;
  value(await h.op({ op: 'count', address: IP4, what: 'doc' }));
  assert.equal(rows(h.sql, 'hour_keys'), 2, 'a new random key each hour');
  sweep(h.sql, T0 + 2 * HOUR - 1);
  assert.equal(rows(h.sql, 'hour_keys'), 2);
  sweep(h.sql, T0 + 2 * HOUR);
  assert.deepEqual(h.sql.all<{ hour: string }>('SELECT hour FROM hour_keys').map((k) => k.hour), [hourOf(T0 + HOUR)]);
  assert.equal(h.sql.all("SELECT name FROM counters WHERE period = ?", hourOf(T0)).length, 0, "the first hour's counters went with its key");
  sweep(h.sql, T0 + 3 * HOUR);
  assert.equal(rows(h.sql, 'hour_keys') + h.sql.all("SELECT name FROM counters WHERE name LIKE 'doc:%'").length, 0);
});

test('the database file never holds the address', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'profile-store-'));
  try {
    const file = join(dir, 'profiles.sqlite');
    const h = await harness(file);
    for (const address of [IP4, IP6]) {
      await connect(h, address);
      value(await h.op({ op: 'create', address }));
      value(await h.op({ op: 'register', doc: { redirectUris: ['https://a.example/cb'], name: null }, address }));
      value(await h.op({ op: 'count', address, what: 'doc' }));
      refused(await h.op({ op: 'claim', code: 'ZZZZ-ZZZZ', address }), 'no-match');
    }
    h.sql.db.close();
    const written = readdirSync(dir).map((name) => readFileSync(join(dir, name)).toString('latin1')).join('\n');
    assert.ok(written.length > 0);
    for (const needle of [IP4, IP6, addressKey(IP6), '2001:db8:4567', '198.51.100']) assert.ok(!written.includes(needle), needle);
    assert.ok(!written.includes(Buffer.from([198, 51, 100, 23]).toString('latin1')), 'nor its four bytes');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- retention ----

test('sweep removes each kind at its age on a fake clock, and a grantless profile at once', async () => {
  const h = await harness();
  const a = await connect(h); // an OAuth grant, used only today
  const k = await makeKey(h); // a key, used every day below
  const idle = await makeKey(h, '192.0.2.60'); // a key nobody uses
  value(await h.op({ op: 'authorize', request: codeRequest('A'.repeat(43)), address: IP4, pending: true }));
  value(await h.op({ op: 'link-make', grantId: a.caller.grantId }));
  value(await h.op({ op: 'register', doc: { redirectUris: ['https://a.example/cb'], name: null }, address: IP4 }));
  // An orphan made by hand: the sweep's backstop for a profile left with no grant.
  h.sql.run("INSERT INTO profiles (id, prefs, how, created_day, seen_day) VALUES ('prf_ORPHAN0000000000000000000', '{}', 'silent', '2026-12-16', '2026-12-16')");

  assert.equal(sweep(h.sql, T0 + 10 * MIN - 1) > 0, true, 'the orphan goes at once');
  assert.equal(rows(h.sql, 'profiles'), 3);
  assert.equal(rows(h.sql, 'codes'), 1);
  sweep(h.sql, T0 + 10 * MIN);
  assert.equal(rows(h.sql, 'codes') + rows(h.sql, 'link_codes'), 0, 'codes, pending approvals and link codes: 10 minutes');

  for (let d = 1; d < 180; d++) {
    h.now = T0 + d * DAY;
    value(await h.op(verifyOp(k.key, 'api')));
  }
  h.now = T0 + 29 * DAY;
  sweep(h.sql, h.now);
  assert.equal(rows(h.sql, 'clients'), 1);
  h.now = T0 + 30 * DAY;
  sweep(h.sql, h.now);
  assert.equal(rows(h.sql, 'clients'), 0, 'self-registered apps: 30 days unused');

  h.now = T0 + 179 * DAY;
  sweep(h.sql, h.now);
  assert.equal(rows(h.sql, 'grants'), 3);
  value(await h.op(verifyOp(k.key, 'api')));
  h.now = T0 + 180 * DAY;
  refused(await h.op(verifyOp(k.key, 'api')), 'invalid_token'); // used daily, and still ended 180 days after it was made
  refused(await h.op({ op: 'get', grantId: a.caller.grantId }), 'invalid_token');
  const removed = sweep(h.sql, h.now);
  assert.ok(removed >= 6, String(removed));
  assert.equal(rows(h.sql, 'grants') + rows(h.sql, 'profiles') + rows(h.sql, 'link_codes'), 0, 'every grant, and every profile with it');
  assert.equal(rowsOf(h.sql, idle.caller.profileId), 0);
  assert.equal(rows(h.sql, 'counters') + rows(h.sql, 'hour_keys'), 0);
});

test('an OAuth connection lives 180 days from its last use, each refresh counting as use', async () => {
  const h = await harness();
  let { tokens } = await connect(h);
  for (let d = 150; d < 600; d += 150) {
    h.now = T0 + d * DAY;
    tokens = value<TokenSet>(await h.op(refreshOp(tokens.refresh_token)));
  }
  h.now += 179 * DAY;
  sweep(h.sql, h.now);
  value(await h.op(refreshOp(tokens.refresh_token)));
  h.now += 180 * DAY;
  refused(await h.op(refreshOp(tokens.refresh_token)), 'invalid_grant');
  sweep(h.sql, h.now);
  assert.equal(rows(h.sql, 'grants') + rows(h.sql, 'profiles'), 0);
});

// ---- the Durable Object ----

interface FakeState {
  storage: TestStorage & { getAlarm(): Promise<number | null>; setAlarm(t: number): Promise<void> };
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
  alarm: number | null;
  sets: number[];
}
function fakeState(storage: TestStorage = sqliteStorage(), alarm: number | null = null): FakeState {
  const state: FakeState = {
    storage: Object.assign(storage, {
      getAlarm: async () => state.alarm,
      setAlarm: async (t: number) => {
        state.alarm = t;
        state.sets.push(t);
      },
    }),
    blockConcurrencyWhile: (fn) => fn(),
    alarm,
    sets: [],
  };
  return state;
}
const post = (body: unknown, url = PROFILES_OP): Request =>
  new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('Profiles.fetch answers ops at POST https://profiles/op and 404 to anything else', async () => {
  let clock = T0;
  const store = new Profiles(fakeState(), { TOKEN_MAC_KEY: TEST_KEY }, { now: () => clock, random: seeded(17) });
  for (const request of [
    new Request(PROFILES_OP), post({ op: 'health' }, 'https://profiles/other'), post({ op: 'health' }, `${PROFILES_OP}?x=1`),
    new Request(PROFILES_OP, { method: 'PUT', body: '{}' }),
  ]) {
    const res = await store.fetch(request);
    assert.equal(res.status, 404, `${request.method} ${request.url}`);
    assert.equal(((await res.json()) as { ok: boolean }).ok, false);
  }
  const made = await store.fetch(post({ op: 'create', address: IP4 }));
  assert.equal(made.status, 200);
  const { value: created } = (await made.json()) as { value: { key: string } };
  const verified = (await (await store.fetch(post({ op: 'verify', token: created.key, resource: RESOURCE, where: 'api' }))).json()) as ProfileReply<Caller>;
  assert.equal(verified.ok, true);
  clock += 1;
  assert.equal((await store.fetch(post('not json'))).status, 400);
  assert.equal((await store.fetch(post({ op: 'nothing' }))).status, 200);
  assert.deepEqual(await (await store.fetch(post({ op: 'nothing' }))).json(), { ok: false, code: 'bad-argument', why: 'Unknown op.' });
  assert.equal((await store.fetch(post(JSON.stringify({ op: 'health', pad: 'x'.repeat(20_000) })))).status, 413);
  const unset = new Profiles(fakeState(), {}, { now: () => clock });
  const res = await unset.fetch(post({ op: 'health' }));
  assert.equal(res.status, 503);
  assert.equal(((await res.json()) as { code: string }).code, 'busy');
});

test('the alarm: set only when none is set, the next one before the sweep, last_sweep after it, and still set when the sweep throws', async () => {
  let clock = T0;
  const state = fakeState();
  const store = new Profiles(state, { TOKEN_MAC_KEY: TEST_KEY }, { now: () => clock, random: seeded(19) });
  assert.equal((await store.fetch(post({ op: 'health' }))).status, 200);
  assert.deepEqual(state.sets, [T0 + HOUR]);
  // A rebuilt object, later: the alarm already set stays where it was.
  clock = T0 + 20 * MIN;
  const rebuilt = new Profiles(state, { TOKEN_MAC_KEY: TEST_KEY }, { now: () => clock, random: seeded(21) });
  await rebuilt.fetch(post({ op: 'health' }));
  assert.deepEqual(state.sets, [T0 + HOUR]);
  assert.equal(state.alarm, T0 + HOUR);

  clock = T0 + HOUR;
  await rebuilt.alarm();
  assert.equal(state.alarm, T0 + 2 * HOUR, 'the next alarm');
  const health = (await (await rebuilt.fetch(post({ op: 'health' }))).json()) as ProfileReply<{ lastSweep: string | null; rowsToday: number }>;
  assert.deepEqual(health, { ok: true, value: { lastSweep: new Date(T0 + HOUR).toISOString(), rowsToday: 3 } });

  state.storage.db.exec('DROP TABLE codes'); // the next sweep throws on its first statement
  const errors = logged.length;
  clock = T0 + 2 * HOUR;
  await rebuilt.alarm();
  assert.equal(state.alarm, T0 + 3 * HOUR, 'a sweep that throws still leaves the next alarm set');
  assert.deepEqual(logged.slice(errors), ['profiles: sweep failed (Error)']);
  const after2 = (await (await rebuilt.fetch(post({ op: 'health' }))).json()) as ProfileReply<{ lastSweep: string | null }>;
  assert.equal((after2 as { value: { lastSweep: string } }).value.lastSweep, new Date(T0 + HOUR).toISOString(), 'last_sweep keeps the last good one');
});

test('op shapes are checked before anything is read', async () => {
  const h = await harness();
  const before = dump(h.sql);
  for (const op of [
    null, 'verify', [], { op: 'verify' }, { op: 'verify', token: 'x', resource: RESOURCE, where: 'web' }, { op: 'authorize', request: {}, address: IP4, pending: false },
    { op: 'authorize', request: { ...codeRequest('short') }, address: IP4, pending: false }, { op: 'exchange', code: 'x' },
    { op: 'register', doc: { redirectUris: ['x'.repeat(2049)], name: null }, address: IP4 }, { op: 'count', address: IP4, what: 'page' },
    { op: 'get' }, { op: 'set', grantId: 'grt_x' }, { op: 'link-use', grantId: 'grt_x', code: 'x', address: IP4 },
    { op: 'disconnect', grantId: 'grt_x' }, { op: 'create', address: 'x'.repeat(101) }, { op: '__proto__' },
  ]) {
    refused(await handleOp(h.sql, op as ProfileOp, h.now, h.random, h.key), 'bad-argument');
  }
  refused(await h.op({ op: 'get', grantId: 'prf_not_a_grant' }), 'invalid_token');
  assert.equal(dump(h.sql), before);
});

// ---- last: the logging rule over every line every test above made ----

test('no console line holds a token, a profile or grant id, an address or a label', () => {
  for (const line of logged) {
    assert.doesNotMatch(line, /sst_|prf_|grt_|cli_/, line);
    assert.doesNotMatch(line, /\b\d{1,3}(?:\.\d{1,3}){3}\b/, line);
    for (const secret of [IP6, '2001:db8', LABEL, CLIENT, REDIRECT]) assert.ok(!line.includes(secret), line);
  }
});
