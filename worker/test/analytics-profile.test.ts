// Consent, identity, races and durable erasure use disposable in-memory SQLite and a local vendor stub only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { AnalyticsEnv } from '../src/analytics/mixpanel.ts';
import type { AnalyticsEvent, MixpanelEvent } from '../src/analytics/schema.ts';
import { handleAnalyticsEvent } from '../src/analytics/browser.ts';
import { PROFILES_OP, RESOURCE, macKey } from '../src/mcp/contracts.ts';
import type { Caller, CodeRequest, ProfileOp, ProfileReply, ProfileView, TokenSet } from '../src/mcp/contracts.ts';
import { AnalyticsDelivery, withProfileAnalytics } from '../src/profile/analytics.ts';
import { Profiles, SCHEMA, STORE_LIMITS, handleOp, recordProfileAnalytics, sweep } from '../src/profile/store.ts';
import type { ProfileExport, ProfilesState } from '../src/profile/store.ts';
import { base64url, pkceChallenge } from '../src/profile/tokens.ts';
import { sqliteSql, sqliteStorage } from './fixtures/sqlite.ts';
import type { TestSql } from './fixtures/sqlite.ts';

const T0 = Date.UTC(2026, 11, 16, 10);
const DAY = 86_400_000;
const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString('base64');
const READY: AnalyticsEnv = { ANALYTICS_ENABLED: 'true', MIXPANEL_TRANSPORT_READY: 'true', ANALYTICS_PROFILE_ENABLED: 'true', ANALYTICS_PRIVACY_READY: 'true',
  ANALYTICS_ID_KEY: Buffer.alloc(32, 19).toString('base64'), MIXPANEL_REGION: 'us', MIXPANEL_PROJECT_ID: '1',
  MIXPANEL_INGEST_USERNAME: 'local-fixture', MIXPANEL_INGEST_SECRET: 'local-fixture',
  MIXPANEL_PROJECT_TOKEN: 'local-fixture', MIXPANEL_GDPR_TOKEN: 'local-fixture' };
const CLIENT = 'https://client.example/app.json';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

function seeded(seed = 23): (n: number) => Uint8Array {
  let x = seed;
  return (n) => Uint8Array.from({ length: n }, () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x & 255; });
}
function value<T>(reply: ProfileReply<unknown>): T {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return (reply as { ok: true; value: T }).value;
}
function event(now: number): AnalyticsEvent {
  return { event: 'shortstop_request', distinctId: `r_${crypto.randomUUID()}`, insertId: crypto.randomUUID(), time: now,
    identityKind: 'request', traffic: 'test', properties: { surface: 'mcp', tool: 'ask_sports', host: 'unknown',
      outcome: 'success', duration_ms: 1, connected: true } };
}
const opRequest = (op: ProfileOp) => new Request(PROFILES_OP, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(op) });
const requestStatus = (reply: ProfileReply) => value<{ status: string }>(reply).status;
const count = (sql: TestSql, table: string) => sql.one<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)!.n;

interface Harness {
  sql: TestSql; now: number; random: (n: number) => Uint8Array; key: CryptoKey;
  env: AnalyticsEnv; imported: MixpanelEvent[][]; calls: string[]; fetch: typeof fetch;
  tick(ms?: number): void;
  op<T = unknown>(op: ProfileOp): Promise<ProfileReply<T>>;
  record(grantId: string, started?: number, env?: AnalyticsEnv): Promise<ProfileReply>;
}
async function harness(t: TestContext): Promise<Harness> {
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  const sql = sqliteSql(); sql.run(SCHEMA);
  t.after(() => { t.mock.timers.reset(); sql.db.close(); });
  const h: Harness = {
    sql, now: T0, key: await macKey(KEY), random: seeded(), env: { ...READY }, imported: [], calls: [],
    tick: (ms = 1) => { h.now += ms; t.mock.timers.setTime(h.now); },
    op: <T>(op: ProfileOp) => handleOp(sql, op, h.now, h.random, h.key) as Promise<ProfileReply<T>>,
    record: (grantId, started = h.now, env = h.env) => recordProfileAnalytics(sql, env,
      { op: 'analytics-record', grantId, started, event: event(h.now) }, () => h.now, { now: () => h.now, fetch: h.fetch }),
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/import') {
        h.calls.push('import'); h.imported.push(JSON.parse(String(init?.body)));
        return Response.json({ code: 200, status: 'OK', num_records_imported: h.imported.at(-1)!.length });
      }
      assert.ok(url.pathname.startsWith('/api/app/data-deletions/v3.0/'));
      h.calls.push(init?.method === 'GET' ? 'poll' : 'erase');
      return init?.method === 'GET' ? Response.json({ status: 'ok', results: { status: 'SUCCESS' } })
        : Response.json({ status: 'ok', results: [{ tracking_id: 'local-job', status: 'PENDING' }] });
    },
  };
  return h;
}
async function makeKey(h: Harness, address = '192.0.2.20'): Promise<{ key: string; view: ProfileView; caller: Caller }> {
  const made = value<{ key: string; view: ProfileView }>(await h.op({ op: 'create', address }));
  const caller = value<Caller>(await h.op({ op: 'verify', token: made.key, resource: RESOURCE, where: 'api' }));
  return { ...made, caller };
}
async function connect(h: Harness): Promise<{ tokens: TokenSet; caller: Caller }> {
  const verifier = base64url(h.random(32));
  const request: CodeRequest = { clientId: CLIENT, redirectUri: REDIRECT, challenge: await pkceChallenge(verifier),
    resource: RESOURCE, scope: 'profile', label: 'Local test app', state: 'state' };
  const { code } = value<{ code: string }>(await h.op({ op: 'authorize', request, address: '192.0.2.21', pending: false }));
  const tokens = value<TokenSet>(await h.op({ op: 'exchange', code, verifier, clientId: CLIENT, redirectUri: REDIRECT, resource: RESOURCE }));
  const caller = value<Caller>(await h.op({ op: 'verify', token: tokens.access_token, resource: RESOURCE, where: 'mcp' }));
  return { tokens, caller };
}
const subject = (h: Harness, profileId: string) => h.sql.one<{ distinct_id: string }>('SELECT distinct_id FROM analytics_subjects WHERE profile_id = ?', profileId)?.distinct_id;
const consent = (h: Harness, grantId: string, setting: 'on' | 'off') => h.op({ op: 'set', grantId, change: { set: { analytics: setting } } });

function runtime(h: Harness) {
  let alarm: number | null = null;
  const pending: Promise<unknown>[] = [];
  const state: ProfilesState = { storage: { ...sqliteStorage(h.sql.db), getAlarm: async () => alarm, setAlarm: async (at) => { alarm = at; } },
    blockConcurrencyWhile: (fn) => fn(), waitUntil: (task) => { pending.push(task); } };
  return { pending, profiles: new Profiles(state, { ...h.env, TOKEN_MAC_KEY: KEY }, { now: () => h.now, random: h.random, fetch: h.fetch }),
    async op<T = unknown>(op: ProfileOp): Promise<ProfileReply<T>> {
      const response = await this.profiles.fetch(opRequest(op)); assert.equal(response.status, 200);
      return response.json() as Promise<ProfileReply<T>>;
    } };
}

test('fresh consent uses a persistent random-generation pseudonym across calls and key rotation', async (t) => {
  const h = await harness(t), person = await makeKey(h); h.tick();
  assert.equal(requestStatus(await h.record(person.caller.grantId)), 'sent');
  const first = h.imported[0][0].properties.distinct_id;
  assert.match(first, /^p_[a-f0-9]{64}$/);
  assert.equal(subject(h, person.caller.profileId), first);
  h.tick();
  await h.record(person.caller.grantId, h.now, { ...h.env, ANALYTICS_ID_KEY: Buffer.alloc(32, 44).toString('base64') });
  assert.equal(h.imported[1][0].properties.distinct_id, first, 'rotation preserves the stored vendor subject and its erasure target');
  assert.equal(h.imported[0][0].properties.identity_kind, 'connected_profile');
  for (const secret of [person.caller.profileId, person.caller.grantId, person.key]) assert.ok(!JSON.stringify(h.imported).includes(secret));
});

test('request-only collection still checks connected consent when stable profile identity is disabled', async (t) => {
  const h = await harness(t), person = await makeKey(h); h.tick();
  const env = { ...h.env, ANALYTICS_PROFILE_ENABLED: 'false' };
  assert.equal(requestStatus(await h.record(person.caller.grantId, h.now, env)), 'sent');
  assert.equal(h.imported[0][0].properties.identity_kind, 'request');
  assert.equal(count(h.sql, 'analytics_subjects'), 0);
  h.tick(); value(await consent(h, person.caller.grantId, 'off')); h.tick();
  assert.equal(requestStatus(await h.record(person.caller.grantId, h.now, env)), 'suppressed');
  assert.equal(h.imported.length, 1, 'opt-out cannot be bypassed by anonymous fallback');
});

test('opt-out persists an erasure, blocks delayed work across re-enable, and uses a new subject for future work', async (t) => {
  const h = await harness(t), person = await makeKey(h); h.tick();
  await h.record(person.caller.grantId); const oldSubject = subject(h, person.caller.profileId)!;
  const oldStarted = h.now; h.tick(); value(await consent(h, person.caller.grantId, 'off'));
  assert.equal(subject(h, person.caller.profileId), undefined);
  assert.equal(h.sql.one<{ distinct_id: string }>('SELECT distinct_id FROM analytics_erasures')!.distinct_id, oldSubject);
  assert.equal(requestStatus(await h.record(person.caller.grantId, oldStarted)), 'suppressed');
  h.tick(); value(await consent(h, person.caller.grantId, 'on'));
  assert.equal(requestStatus(await h.record(person.caller.grantId, oldStarted)), 'suppressed');
  assert.equal(requestStatus(await h.record(person.caller.grantId, h.now)), 'suppressed', 'same-tick pre-control work stays behind the barrier');
  h.tick(); assert.equal(requestStatus(await h.record(person.caller.grantId)), 'sent');
  const newSubject = subject(h, person.caller.profileId)!;
  assert.notEqual(newSubject, oldSubject);
  h.tick(); value(await consent(h, person.caller.grantId, 'on')); h.tick(); await h.record(person.caller.grantId);
  assert.equal(subject(h, person.caller.profileId), newSubject, 'saving the same consent is not a new generation');
  assert.equal(count(h.sql, 'analytics_erasures'), 1);
});

test('analytics consent and adaptive sports learning remain independent controls', async (t) => {
  const h = await harness(t), person = await makeKey(h);
  value(await consent(h, person.caller.grantId, 'off')); h.tick();
  const learned = value<{ view: ProfileView; learned: number }>(await h.op({ op: 'observe', grantId: person.caller.grantId,
    turn: { turnId: 'local-turn', text: 'I follow the Boston Bruins and hockey.' } }));
  assert.ok(learned.learned > 0);
  assert.equal(learned.view.memory?.learning.enabled, true);
  assert.equal(requestStatus(await h.record(person.caller.grantId)), 'suppressed');
  h.tick(); value(await consent(h, person.caller.grantId, 'on')); h.tick();
  value(await h.op({ op: 'memory-control', grantId: person.caller.grantId, change: { enabled: false } }));
  assert.equal(requestStatus(await h.record(person.caller.grantId)), 'sent', 'pausing sports learning does not silently change usage consent');
});

test('standalone analytics opt-out remains available at write ceilings without opening a settings bypass', async (t) => {
  for (const limit of ['profile', 'global'] as const) await t.test(limit, async (sub) => {
    const h = await harness(sub), person = await makeKey(h); h.tick(); await h.record(person.caller.grantId);
    const before = subject(h, person.caller.profileId); h.tick(); const day = new Date(h.now).toISOString().slice(0, 10);
    if (limit === 'profile') h.sql.run('UPDATE profiles SET writes = ?, writes_day = ? WHERE id = ?', STORE_LIMITS.changesPerDay, day, person.caller.profileId);
    else h.sql.run("INSERT INTO meta(k,v) VALUES('rows',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", JSON.stringify({ day, n: STORE_LIMITS.rowsPerDay }));
    const mixed = await h.op({ op: 'set', grantId: person.caller.grantId, change: { set: { analytics: 'off', units: 'imperial' } } });
    assert.equal(mixed.ok, false); assert.equal(subject(h, person.caller.profileId), before); assert.equal(count(h.sql, 'analytics_erasures'), 0);
    const view = value<ProfileView>(await consent(h, person.caller.grantId, 'off'));
    assert.equal(view.prefs.analytics, 'off'); assert.equal(view.prefs.units, undefined);
    assert.equal(subject(h, person.caller.profileId), undefined); assert.equal(count(h.sql, 'analytics_erasures'), 1);
  });
});

/** Hold only analytics HMAC generation, leaving token and ordinary store work available. */
function holdIdentity(t: TestContext): { entered: Promise<void>; release(): void } {
  const entered = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
  const realSign = crypto.subtle.sign.bind(crypto.subtle); let intercepted = false;
  t.mock.method(crypto.subtle, 'sign', async (...args: Parameters<SubtleCrypto['sign']>) => {
    if (!intercepted && new TextDecoder().decode(args[2]).startsWith('shortstop:analytics:profile:v1')) {
      intercepted = true; entered.resolve(); await held.promise;
    }
    return realSign(...args);
  });
  t.after(() => held.resolve());
  return { entered: entered.promise, release: () => held.resolve() };
}

test('asynchronous identity work cannot resurrect a revoked, deleted, moved or newly opted-out profile', async (t) => {
  for (const action of ['off', 'off-on', 'revoke', 'delete', 'link', 'sweep'] as const) await t.test(action, async (sub) => {
    const h = await harness(sub), person = await makeKey(h), target = action === 'link' ? await makeKey(h, '192.0.2.22') : null;
    h.tick(); const held = holdIdentity(sub), pending = h.record(person.caller.grantId); await held.entered;
    h.tick();
    if (action === 'off' || action === 'off-on') value(await consent(h, person.caller.grantId, 'off'));
    if (action === 'off-on') { h.tick(); value(await consent(h, person.caller.grantId, 'on')); }
    if (action === 'revoke') value(await h.op({ op: 'revoke', token: person.key }));
    if (action === 'delete') value(await h.op({ op: 'delete', grantId: person.caller.grantId }));
    if (action === 'link') {
      const made = value<{ code: string }>(await h.op({ op: 'link-make', grantId: target!.caller.grantId }));
      value(await h.op({ op: 'link-use', grantId: person.caller.grantId, code: made.code, replace: false, address: '192.0.2.23' }));
    }
    if (action === 'sweep') { h.tick(181 * DAY); sweep(h.sql, h.now); }
    held.release(); assert.equal(requestStatus(await pending), 'suppressed');
    assert.equal(h.imported.length, 0); assert.equal(count(h.sql, 'analytics_subjects'), 0);
  });
});

test('all orphan cleanup paths persist subject erasure and leave no profile identifier in its job', async (t) => {
  for (const action of ['revoke', 'disconnect', 'delete', 'sweep'] as const) await t.test(action, async (sub) => {
    const h = await harness(sub), person = await makeKey(h); h.tick(); await h.record(person.caller.grantId);
    const oldSubject = subject(h, person.caller.profileId); h.tick();
    if (action === 'revoke') value(await h.op({ op: 'revoke', token: person.key }));
    if (action === 'disconnect') value(await h.op({ op: 'disconnect', grantId: person.caller.grantId, target: person.caller.grantId }));
    if (action === 'delete') value(await h.op({ op: 'delete', grantId: person.caller.grantId }));
    if (action === 'sweep') { h.tick(181 * DAY); sweep(h.sql, h.now); }
    assert.equal(count(h.sql, 'profiles'), 0); assert.equal(count(h.sql, 'analytics_subjects'), 0);
    const job = h.sql.one<{ distinct_id: string; profile_id: string | null; state: string }>('SELECT distinct_id, profile_id, state FROM analytics_erasures')!;
    assert.equal(job.distinct_id, oldSubject); assert.equal(job.profile_id, null); assert.equal(job.state, 'QUEUED');
    assert.equal(requestStatus(await h.record(person.caller.grantId)), 'suppressed'); assert.equal(h.imported.length, 1);
  });
});

test('linking erases an orphaned source subject and suppresses old work without changing the target subject', async (t) => {
  const h = await harness(t), source = await makeKey(h), target = await makeKey(h, '192.0.2.24'); h.tick();
  await h.record(source.caller.grantId); await h.record(target.caller.grantId);
  const sourceSubject = subject(h, source.caller.profileId), targetSubject = subject(h, target.caller.profileId), oldStarted = h.now;
  const made = value<{ code: string }>(await h.op({ op: 'link-make', grantId: target.caller.grantId })); h.tick();
  value(await h.op({ op: 'link-use', grantId: source.caller.grantId, code: made.code, replace: false, address: '192.0.2.25' }));
  assert.equal(subject(h, source.caller.profileId), undefined); assert.equal(subject(h, target.caller.profileId), targetSubject);
  assert.equal(h.sql.one<{ distinct_id: string }>('SELECT distinct_id FROM analytics_erasures')!.distinct_id, sourceSubject);
  assert.equal(requestStatus(await h.record(source.caller.grantId, oldStarted)), 'suppressed'); h.tick();
  assert.equal(requestStatus(await h.record(source.caller.grantId)), 'sent');
  assert.equal(h.imported.at(-1)![0].properties.distinct_id, targetSubject);
});

test('OAuth delete preserves opt-out on the retained empty profile and erases the prior subject', async (t) => {
  const h = await harness(t), person = await connect(h); h.tick(); await h.record(person.caller.grantId);
  const oldSubject = subject(h, person.caller.profileId); h.tick(); value(await consent(h, person.caller.grantId, 'off')); h.tick();
  assert.equal(value<{ kept: boolean }>(await h.op({ op: 'delete', grantId: person.caller.grantId })).kept, true);
  const current = value<ProfileView>(await h.op({ op: 'get', grantId: person.caller.grantId }));
  assert.notEqual(current.profileId, person.caller.profileId); assert.equal(current.prefs.analytics, 'off'); h.tick();
  assert.equal(requestStatus(await h.record(person.caller.grantId)), 'suppressed');
  const job = h.sql.one<{ distinct_id: string; profile_id: string | null }>('SELECT distinct_id, profile_id FROM analytics_erasures')!;
  assert.equal(job.distinct_id, oldSubject); assert.equal(job.profile_id, null); assert.equal(count(h.sql, 'analytics_subjects'), 0);
});

test('local profile export includes analytics consent, the current pseudonym and erasure receipts', async (t) => {
  const h = await harness(t), person = await makeKey(h); h.tick(); await h.record(person.caller.grantId);
  const exported = value<ProfileExport>(await h.op({ op: 'export', grantId: person.caller.grantId }));
  assert.equal(exported.analytics.subject?.distinct_id, subject(h, person.caller.profileId));
  assert.match(exported.analytics.note, /does not include the vendor event archive/);
  h.tick(); value(await consent(h, person.caller.grantId, 'off'));
  const optedOut = value<ProfileExport>(await h.op({ op: 'export', grantId: person.caller.grantId }));
  assert.equal(optedOut.preferences.analytics, 'off'); assert.equal(optedOut.analytics.subject, null); assert.equal(optedOut.analytics.erasures.length, 1);
});

test('intrinsic profile creation records one bounded lifecycle event and ordinary reads do not repeat it', async (t) => {
  const h = await harness(t), live = runtime(h);
  const made = value<{ key: string; view: ProfileView }>(await live.op({ op: 'create', address: '192.0.2.30',
    analytics: { enabled: true, traffic: 'internal', surface: 'api' } }));
  await Promise.all(live.pending);
  assert.equal(h.imported.length, 1); assert.equal(h.imported[0][0].event, 'shortstop_profile');
  assert.equal(h.imported[0][0].properties.action, 'create'); assert.equal(h.imported[0][0].properties.identity_kind, 'connected_profile');
  const own = made.view.apps.find((app) => app.self)!;
  await live.op({ op: 'get', grantId: own.id }); await Promise.all(live.pending);
  assert.equal(h.imported.length, 1);
  for (const secret of [made.key, made.view.profileId, own.id, '192.0.2.30']) assert.ok(!JSON.stringify(h.imported).includes(secret));
});

test('the intrinsic successful link counts once under its proven target while generic pre-link work remains suppressed', async (t) => {
  const h = await harness(t), source = await makeKey(h), target = await makeKey(h, '192.0.2.31'); h.tick();
  await h.record(source.caller.grantId); await h.record(target.caller.grantId); const targetSubject = subject(h, target.caller.profileId);
  const made = value<{ code: string }>(await h.op({ op: 'link-make', grantId: target.caller.grantId })); h.tick();
  const started = h.now, live = runtime(h);
  value(await live.op({ op: 'link-use', grantId: source.caller.grantId, code: made.code, replace: false, address: '192.0.2.32',
    analytics: { enabled: true, traffic: 'internal', surface: 'mcp' } }));
  await Promise.all(live.pending);
  const links = h.imported.flat().filter((item) => item.event === 'shortstop_profile' && item.properties.action === 'link');
  assert.equal(links.length, 1); assert.equal(links[0].properties.distinct_id, targetSubject);
  assert.equal(requestStatus(await h.record(source.caller.grantId, started)), 'suppressed');
  assert.ok(!JSON.stringify(links).includes(made.code));
});

test('an intrinsic link proof cannot bypass a consent change during asynchronous identity generation', async (t) => {
  const h = await harness(t), source = await makeKey(h), target = await makeKey(h, '192.0.2.33');
  const made = value<{ code: string }>(await h.op({ op: 'link-make', grantId: target.caller.grantId })); h.tick();
  const held = holdIdentity(t), live = runtime(h);
  value(await live.op({ op: 'link-use', grantId: source.caller.grantId, code: made.code, replace: false, address: '192.0.2.34',
    analytics: { enabled: true, traffic: 'internal', surface: 'mcp' } }));
  await held.entered; h.tick(); value(await consent(h, target.caller.grantId, 'off'));
  held.release(); await Promise.all(live.pending);
  assert.equal(h.imported.length, 0); assert.equal(count(h.sql, 'analytics_subjects'), 0);
});

test('intrinsic lifecycle events honor DNT, GPC and internal/test request admission without raw header forwarding', async (t) => {
  for (const mode of ['dnt', 'gpc', 'internal', 'test', 'production'] as const) await t.test(mode, async (sub) => {
    const h = await harness(sub), live = runtime(h);
    const headers: Record<string, string> = { 'user-agent': 'private agent name', authorization: 'private authorization' };
    if (mode === 'dnt') headers.dnt = '1';
    if (mode === 'gpc') headers['sec-gpc'] = '1';
    if (mode === 'internal' || mode === 'test') headers['x-shortstop-traffic'] = mode;
    const admitted: Record<string, unknown>[] = [];
    const stub = withProfileAnalytics({ fetch: async (input, init) => {
      admitted.push(JSON.parse(String(init?.body))); return live.profiles.fetch(new Request(input, init));
    } }, new Request('https://shortstop.sh/api/profiles', { headers }), { ...h.env, ANALYTICS_TRAFFIC: 'production' }, 'api');
    const response = await stub.fetch(PROFILES_OP, { method: 'POST', body: JSON.stringify({ op: 'create', address: '192.0.2.35',
      analytics: { enabled: true, traffic: 'production', surface: 'oauth', unsafe: 'private property' } }) });
    assert.equal(response.status, 200); await Promise.all(live.pending);
    assert.deepEqual(admitted[0].analytics, { enabled: mode !== 'dnt' && mode !== 'gpc',
      traffic: mode === 'internal' || mode === 'test' ? mode : 'production', surface: 'api' });
    assert.ok(!JSON.stringify(admitted).includes('private'));
    if (mode === 'dnt' || mode === 'gpc') assert.equal(h.imported.length, 0);
    else { assert.equal(h.imported.length, 1); assert.equal(h.imported[0][0].properties.traffic, mode); }
  });
});

test('missing intrinsic admission context suppresses lifecycle collection and a request cannot promote internal traffic', async (t) => {
  const h = await harness(t), live = runtime(h);
  value(await live.op({ op: 'create', address: '192.0.2.36' })); await Promise.all(live.pending);
  assert.equal(h.imported.length, 0);
  const bodies: Array<Record<string, unknown>> = [];
  const stub = { fetch: async (_input: string, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return Response.json({ ok: true }); } };
  const request = new Request('https://shortstop.sh/api/profiles', { headers: { 'x-shortstop-traffic': 'production' } });
  await withProfileAnalytics(stub, request, h.env, 'api').fetch(PROFILES_OP, { method: 'POST', body: JSON.stringify({ op: 'health' }) });
  assert.deepEqual(bodies[0].analytics, { enabled: true, traffic: 'internal', surface: 'api' });
  assert.equal(withProfileAnalytics(stub, request, {}, 'api'), stub, 'no configuration keeps the original internal request untouched');
});

test('an explicit test deployment stays test for profile and browser events despite an internal request hint', async (t) => {
  const h = await harness(t), env = { ...h.env, ANALYTICS_TRAFFIC: 'test' };
  const bodies: Array<Record<string, unknown>> = [];
  const stub = withProfileAnalytics({ fetch: async (_input, init) => { bodies.push(JSON.parse(String(init?.body))); return Response.json({ ok: true }); } },
    new Request('https://shortstop.sh/api/profile', { headers: { 'x-shortstop-traffic': 'internal' } }), env, 'api');
  await stub.fetch(PROFILES_OP, { method: 'POST', body: JSON.stringify({ op: 'health' }) });
  assert.deepEqual(bodies[0].analytics, { enabled: true, traffic: 'test', surface: 'api' });
  const imported: MixpanelEvent[] = [], pending: Promise<unknown>[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
    imported.push(...JSON.parse(String(init?.body))); return Response.json({ code: 200, status: 'OK', num_records_imported: 1 });
  });
  const response = await handleAnalyticsEvent(new Request('https://shortstop.sh/api/analytics/events', { method: 'POST',
    headers: { origin: 'https://shortstop.sh', 'content-type': 'application/json', 'x-shortstop-traffic': 'internal' },
    body: JSON.stringify({ sessionId: crypto.randomUUID(), action: 'page_view', page: 'home' }) }), env, { waitUntil: (task) => { pending.push(task); } });
  assert.equal(response.status, 204); await Promise.all(pending); assert.equal(imported.length, 1); assert.equal(imported[0].properties.traffic, 'test');
});

test('a real OAuth exchange records one bounded connection action with its current grant', async (t) => {
  const h = await harness(t), verifier = base64url(h.random(32));
  const request: CodeRequest = { clientId: CLIENT, redirectUri: REDIRECT, challenge: await pkceChallenge(verifier), resource: RESOURCE,
    scope: 'profile', label: 'Local OAuth app', state: 'local-state' };
  const authorized = value<{ code: string }>(await h.op({ op: 'authorize', request, address: '192.0.2.39', pending: false }));
  h.tick(); const live = runtime(h);
  const tokens = value<TokenSet>(await live.op({ op: 'exchange', code: authorized.code, verifier, clientId: CLIENT, redirectUri: REDIRECT,
    resource: RESOURCE, analytics: { enabled: true, traffic: 'test', surface: 'oauth' } }));
  for (let seen = 0; seen < live.pending.length;) { const batch = live.pending.slice(seen); seen += batch.length; await Promise.all(batch); }
  const connected = h.imported.flat().filter((item) => item.event === 'shortstop_profile' && item.properties.action === 'connect');
  assert.equal(connected.length, 1); assert.equal(connected[0].properties.surface, 'oauth'); assert.equal(connected[0].properties.traffic, 'test');
  assert.equal(connected[0].properties.identity_kind, 'connected_profile');
  const caller = value<Caller>(await h.op({ op: 'verify', token: tokens.access_token, resource: RESOURCE, where: 'mcp' }));
  assert.equal(connected[0].properties.distinct_id, subject(h, caller.profileId));
  for (const secret of [tokens.access_token, tokens.refresh_token, authorized.code, verifier, caller.profileId, caller.grantId]) assert.ok(!JSON.stringify(connected).includes(secret));
});

test('a publish flood stays bounded while a coalesced erasure flush retains its reserved queue slot', async (t) => {
  const h = await harness(t), person = await makeKey(h); h.tick(); await h.record(person.caller.grantId); h.tick();
  value(await consent(h, person.caller.grantId, 'off'));
  const held = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>(); t.after(() => held.resolve());
  const delivery = new AnalyticsDelivery(h.sql, h.env, () => {}, { now: () => h.now, fetch: h.fetch });
  let runs = 0;
  const jobs = Array.from({ length: 8 }, (_, i) => delivery.publish(async () => { runs++; if (i === 0) { entered.resolve(); await held.promise; } return i; }));
  await entered.promise;
  const overflow = await Promise.all(Array.from({ length: 40 }, () => delivery.publish(async () => { runs++; return 'overflow'; })));
  assert.ok(overflow.every((result) => result === undefined)); assert.equal(runs, 1);
  const firstFlush = delivery.flush(); assert.equal(delivery.flush(), firstFlush, 'reserved privacy work is coalesced under normal saturation');
  held.resolve(); assert.deepEqual(await Promise.all(jobs), [0, 1, 2, 3, 4, 5, 6, 7]); await firstFlush;
  assert.equal(runs, 8); assert.equal(h.calls.filter((call) => call === 'erase').length, 1);
  assert.equal(h.sql.one<{ state: string }>('SELECT state FROM analytics_erasures')!.state, 'PENDING');
  assert.equal(await delivery.publish(async () => 'capacity restored'), 'capacity restored');
});

test('erasure failures and vendor pending jobs survive delivery instance replacement and retry to completion', async (t) => {
  const h = await harness(t), person = await makeKey(h); h.tick(); await h.record(person.caller.grantId); h.tick();
  value(await consent(h, person.caller.grantId, 'off'));
  const failed = new AnalyticsDelivery(h.sql, h.env, () => {}, { now: () => h.now, fetch: async () => { throw new Error('local network failure'); } });
  await failed.flush();
  const first = h.sql.one<{ attempts: number; state: string; next_attempt: number }>('SELECT attempts, state, next_attempt FROM analytics_erasures')!;
  assert.equal(first.attempts, 1); assert.equal(first.state, 'QUEUED'); assert.ok(first.next_attempt > h.now);
  h.tick(first.next_attempt - h.now);
  const recreated = new AnalyticsDelivery(h.sql, h.env, () => {}, { now: () => h.now, fetch: h.fetch });
  await recreated.flush();
  const pending = h.sql.one<{ tracking_id: string; state: string; next_attempt: number }>('SELECT tracking_id, state, next_attempt FROM analytics_erasures')!;
  assert.equal(pending.tracking_id, 'local-job'); assert.equal(pending.state, 'PENDING');
  h.tick(pending.next_attempt - h.now);
  await new AnalyticsDelivery(h.sql, h.env, () => {}, { now: () => h.now, fetch: h.fetch }).flush();
  assert.equal(h.sql.one<{ state: string }>('SELECT state FROM analytics_erasures')!.state, 'SUCCESS');
  assert.deepEqual(h.calls, ['import', 'erase', 'poll']);
});

test('an erasure waits for an already-publishing event, while opt-out commits immediately', async (t) => {
  const h = await harness(t), person = await makeKey(h); h.tick(); await h.record(person.caller.grantId); h.tick();
  const entered = Promise.withResolvers<void>(), held = Promise.withResolvers<void>(), order: string[] = [];
  t.after(() => held.resolve());
  const localFetch: typeof fetch = async (input, init) => {
    if (new URL(String(input)).pathname === '/import') {
      order.push('publish-start'); entered.resolve(); await held.promise; order.push('publish-finish');
      return Response.json({ code: 200, status: 'OK', num_records_imported: 1 });
    }
    order.push('erase'); return h.fetch(input, init);
  };
  const delivery = new AnalyticsDelivery(h.sql, h.env, () => {}, { now: () => h.now, fetch: localFetch });
  const publishing = delivery.publish(() => recordProfileAnalytics(h.sql, h.env, { op: 'analytics-record', grantId: person.caller.grantId,
    started: h.now, event: event(h.now) }, () => h.now, { now: () => h.now, fetch: localFetch }));
  await entered.promise; h.tick(); value(await consent(h, person.caller.grantId, 'off'));
  assert.equal(value<ProfileView>(await h.op({ op: 'get', grantId: person.caller.grantId })).prefs.analytics, 'off');
  assert.equal(count(h.sql, 'analytics_erasures'), 1);
  const flushing = delivery.flush(); await Promise.resolve(); assert.deepEqual(order, ['publish-start']);
  held.resolve(); await publishing; await flushing;
  assert.deepEqual(order, ['publish-start', 'publish-finish', 'erase']);
});

test('the Durable Object retains failed erasures and schedules an alarm retry across restart', async (t) => {
  const h = await harness(t), person = await makeKey(h); h.tick(); await h.record(person.caller.grantId); h.tick();
  let alarm: number | null = null;
  const pending: Promise<unknown>[] = [];
  const state: ProfilesState = { storage: { ...sqliteStorage(h.sql.db), getAlarm: async () => alarm, setAlarm: async (at) => { alarm = at; } },
    blockConcurrencyWhile: (fn) => fn(), waitUntil: (task) => { pending.push(task); } };
  const profiles = new Profiles(state, { ...h.env, TOKEN_MAC_KEY: KEY }, { now: () => h.now, random: h.random,
    fetch: async () => { throw new Error('local vendor outage'); } });
  const response = await profiles.fetch(opRequest({ op: 'set', grantId: person.caller.grantId, change: { set: { analytics: 'off' } } }));
  assert.equal(response.status, 200); assert.equal((await response.json() as ProfileReply).ok, true);
  assert.equal(count(h.sql, 'analytics_erasures'), 1); await Promise.all(pending);
  const next = h.sql.one<{ next_attempt: number }>('SELECT next_attempt FROM analytics_erasures')!.next_attempt;
  assert.equal(alarm, next);
  h.tick(next - h.now);
  const restarted = new Profiles(state, { ...h.env, TOKEN_MAC_KEY: KEY }, { now: () => h.now, random: h.random, fetch: h.fetch });
  await restarted.alarm();
  assert.equal(h.sql.one<{ state: string }>('SELECT state FROM analytics_erasures')!.state, 'PENDING');
  assert.ok(alarm !== null && alarm > h.now);
});
