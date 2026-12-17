// Memory persistence on disposable SQLite: current grants, shared context, privacy controls and bounded writes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { CAPS, PROFILES_OP, RESOURCE, macKey } from '../src/mcp/contracts.ts';
import type { Caller, CodeRequest, ProfileOp, ProfileReply, ProfileView, TokenSet } from '../src/mcp/contracts.ts';
import { MEMORY_LIMITS, emptyMemory } from '../src/profile/memory.ts';
import type { ConversationFocus, MemoryState } from '../src/profile/memory.ts';
import { Profiles, SCHEMA, STORE_LIMITS, handleOp, sweep } from '../src/profile/store.ts';
import type { ProfileExport, ProfilesState } from '../src/profile/store.ts';
import { base64url, pkceChallenge, sha256hex } from '../src/profile/tokens.ts';
import type { Sql } from '../src/sql.ts';
import { TEAMS } from '../src/teams.ts';
import { sqliteSql, sqliteStorage } from './fixtures/sqlite.ts';
import type { TestSql } from './fixtures/sqlite.ts';

const T0 = Date.UTC(2026, 11, 16, 10);
const DAY = 24 * 60 * 60_000;
const TEST_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString('base64');
const CLIENT = 'https://client.example/app.json';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const BRUINS = 'team:nhl.nhl.BOS';
const LEAFS = 'team:nhl.nhl.TOR';

function seeded(seed = 17): (n: number) => Uint8Array {
  let x = seed;
  return (n) => Uint8Array.from({ length: n }, () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x & 255;
  });
}

interface Harness {
  sql: TestSql;
  store: Sql;
  key: CryptoKey;
  now: number;
  random: (n: number) => Uint8Array;
  op<T = unknown>(op: ProfileOp): Promise<ProfileReply<T>>;
}

async function harness(t: TestContext): Promise<Harness> {
  const sql = sqliteSql();
  t.after(() => sql.db.close());
  sql.run(SCHEMA);
  const h: Harness = {
    sql, store: sql, key: await macKey(TEST_KEY), now: T0, random: seeded(),
    op: <T>(op: ProfileOp) => handleOp(h.store, op, h.now, h.random, h.key) as Promise<ProfileReply<T>>,
  };
  return h;
}

function value<T>(reply: ProfileReply<unknown>): T {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return (reply as { ok: true; value: T }).value;
}
function refusal(reply: ProfileReply, code: string): void {
  assert.equal(reply.ok, false);
  assert.equal((reply as { ok: false; code: string }).code, code);
}
const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10);
const count = (sql: Sql, table: string) => sql.one<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)?.n ?? 0;
function dump(sql: Sql): string {
  const tables = ['profiles', 'profile_memory', 'grants', 'retired_refresh', 'codes', 'link_codes', 'clients', 'counters', 'hour_keys', 'meta'];
  return JSON.stringify(tables.map((table) => sql.all(`SELECT * FROM ${table} ORDER BY 1`)), (_, v) => v instanceof Uint8Array ? [...v] : v);
}
function setRows(h: Harness, n: number): void {
  h.sql.run("INSERT INTO meta (k, v) VALUES ('rows', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", JSON.stringify({ day: dayOf(h.now), n }));
}
function setObservationCount(h: Harness, profileId: string, n: number): void {
  h.sql.run('INSERT INTO counters (name, period, n, exp) VALUES (?, ?, ?, ?) ON CONFLICT (name, period) DO UPDATE SET n = excluded.n', `observe:${profileId}`, dayOf(h.now), n, h.now + DAY);
}
const observations = (h: Harness, profileId: string) =>
  h.sql.one<{ n: number }>('SELECT n FROM counters WHERE name = ? AND period = ?', `observe:${profileId}`, dayOf(h.now))?.n ?? 0;
function stored(h: Harness, profileId: string): MemoryState {
  const row = h.sql.one<{ state: string }>('SELECT state FROM profile_memory WHERE profile_id = ?', profileId);
  assert.ok(row);
  return JSON.parse(row.state) as MemoryState;
}

async function makeKey(h: Harness, address = '192.0.2.20'): Promise<{ key: string; view: ProfileView; caller: Caller }> {
  const made = value<{ key: string; view: ProfileView }>(await h.op({ op: 'create', address }));
  const caller = value<Caller>(await h.op({ op: 'verify', token: made.key, resource: RESOURCE, where: 'api' }));
  return { ...made, caller };
}
async function connect(h: Harness): Promise<{ tokens: TokenSet; caller: Caller }> {
  const verifier = base64url(h.random(32));
  const request: CodeRequest = {
    clientId: CLIENT, redirectUri: REDIRECT, challenge: await pkceChallenge(verifier), resource: RESOURCE,
    scope: 'profile', label: 'Memory test app', state: 'st',
  };
  const { code } = value<{ code: string }>(await h.op({ op: 'authorize', request, address: '192.0.2.21', pending: false }));
  const tokens = value<TokenSet>(await h.op({ op: 'exchange', code, verifier, clientId: CLIENT, redirectUri: REDIRECT, resource: RESOURCE }));
  const caller = value<Caller>(await h.op({ op: 'verify', token: tokens.access_token, resource: RESOURCE, where: 'mcp' }));
  return { tokens, caller };
}
interface Observed { view: ProfileView; turnKey: string; duplicate: boolean; learned: number }
const observe = (h: Harness, grantId: string, turnId: string, text = 'I follow the Boston Bruins and hockey stats') =>
  h.op<Observed>({ op: 'observe', grantId, turn: { turnId, text } });
const focus = (h: Harness, game = 'nhl.nhl.2026020532', cursor = '1'): ConversationFocus =>
  ({ kind: 'game', game, cursor: `seq:${cursor}`, readAt: new Date(h.now).toISOString() });

/** Hold just this turn's real hash, so later synchronous transactions can complete first. */
function holdTurnHash(t: TestContext, grantId: string, turnId: string): { entered: Promise<void>; release(): void } {
  const held = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  let intercepted = false;
  t.mock.method(crypto.subtle, 'digest', async (...args: Parameters<SubtleCrypto['digest']>) => {
    if (!intercepted && new TextDecoder().decode(args[1]) === `${grantId}:${turnId}`) {
      intercepted = true;
      entered.resolve();
      await held.promise;
    }
    return digest(...args);
  });
  t.after(() => held.resolve());
  return { entered: entered.promise, release: () => held.resolve() };
}

function profilesFor(h: Harness): Profiles {
  let alarm: number | null = null;
  const state: ProfilesState = {
    storage: { ...sqliteStorage(h.sql.db), getAlarm: async () => alarm, setAlarm: async at => { alarm = at; } },
    blockConcurrencyWhile: fn => fn(),
  };
  return new Profiles(state, { TOKEN_MAC_KEY: TEST_KEY }, { now: () => h.now, random: h.random });
}
const postOp = (op: ProfileOp) => new Request(PROFILES_OP, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(op),
});

/** A small valid body whose second chunk cannot arrive until a privacy change has committed. */
function deferredBody(op: ProfileOp): { request: Request; reading: Promise<void>; release(): void } {
  const bytes = new TextEncoder().encode(JSON.stringify(op));
  const held = Promise.withResolvers<void>(), reading = Promise.withResolvers<void>();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(bytes.slice(0, 8)); },
    async pull(controller) {
      reading.resolve();
      await held.promise;
      controller.enqueue(bytes.slice(8));
      controller.close();
    },
  });
  const request = new Request(PROFILES_OP, { method: 'POST', body: stream, duplex: 'half',
    headers: { 'content-type': 'application/json' } } as RequestInit);
  return { request, reading: reading.promise, release: () => held.resolve() };
}

test('the additive memory schema preserves existing preferences and keys and is idempotent', async (t) => {
  const h = await harness(t);
  const { caller, key } = await makeKey(h);
  value(await h.op({ op: 'set', grantId: caller.grantId, change: { add: [LEAFS] } }));
  const before = h.sql.one<{ prefs: string }>('SELECT prefs FROM profiles WHERE id = ?', caller.profileId);
  h.sql.run('DROP TABLE profile_memory'); // disposable stand-in for the previously shipped schema
  h.sql.run(SCHEMA);
  h.sql.run(SCHEMA);
  const verified = value<Caller>(await h.op({ op: 'verify', token: key, resource: RESOURCE, where: 'api' }));
  assert.deepEqual(verified.prefs.favorites.teams, [LEAFS]);
  assert.deepEqual(h.sql.one('SELECT prefs FROM profiles WHERE id = ?', caller.profileId), before);
  assert.equal(verified.memory?.learning.enabled, true);
  assert.equal(count(h.sql, 'profile_memory'), 0);
  assert.throws(() => h.sql.run('INSERT INTO profile_memory (profile_id, state) VALUES (?, ?)', caller.profileId, 'é'.repeat(MEMORY_LIMITS.bytes / 2 + 1)), /CHECK constraint failed/);
  assert.equal(count(h.sql, 'profile_memory'), 0);
});

test('observation stores normalized interests and turn hashes, never raw input or a chosen favourite', async (t) => {
  const h = await harness(t);
  const { caller } = await makeKey(h);
  const turnId = 'logical-turn-private-marker-0001';
  const text = 'I follow the Boston Bruins. PROMPT_NEVER_STORE_987';
  const observed = value<Observed>(await observe(h, caller.grantId, turnId, text));
  assert.equal(observed.duplicate, false);
  assert.ok(observed.learned > 0);
  assert.ok(observed.view.memory?.learning.interests.some((interest) => interest.id === BRUINS));
  assert.deepEqual(observed.view.prefs.favorites.teams, []);
  assert.equal(observations(h, caller.profileId), 1);
  assert.equal(h.sql.one<{ writes: number }>('SELECT writes FROM profiles WHERE id = ?', caller.profileId)?.writes, 0);
  const memory = stored(h, caller.profileId);
  assert.equal(memory.learning.recentTurns[0].key, await sha256hex(`${caller.grantId}:${turnId}`));
  assert.ok(Buffer.byteLength(JSON.stringify(memory)) <= MEMORY_LIMITS.bytes);
  const all = dump(h.sql);
  assert.ok(!all.includes(text));
  assert.ok(!all.includes('PROMPT_NEVER_STORE_987'));
  assert.ok(!all.includes(turnId));
  assert.ok(!('recentTurns' in (observed.view.memory?.learning ?? {})));
  assert.ok(!('activeTurn' in (observed.view.memory ?? {})));
});

test('a retried logical turn is a no-write duplicate, even when the observation allowance is spent', async (t) => {
  const h = await harness(t);
  const { caller } = await makeKey(h);
  const first = value<Observed>(await observe(h, caller.grantId, 'turn-retry-0001'));
  setObservationCount(h, caller.profileId, STORE_LIMITS.observationsPerDay);
  setRows(h, STORE_LIMITS.rowsPerDay);
  const before = dump(h.sql);
  const duplicate = value<Observed>(await observe(h, caller.grantId, 'turn-retry-0001', 'I follow the Toronto Maple Leafs instead'));
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.turnKey, first.turnKey);
  assert.equal(dump(h.sql), before);
  assert.ok(!duplicate.view.memory?.learning.interests.some((interest) => interest.id === LEAFS));
});

test('identical questions on two distinct turns are separate evidence without consuming manual changes', async (t) => {
  const h = await harness(t);
  const { caller } = await makeKey(h);
  value(await observe(h, caller.grantId, 'turn-same-question-0001'));
  h.now += 1000;
  const second = value<Observed>(await observe(h, caller.grantId, 'turn-same-question-0002'));
  assert.equal(second.duplicate, false);
  assert.equal(observations(h, caller.profileId), 2);
  assert.ok((second.view.memory?.learning.interests.find((interest) => interest.id === BRUINS)?.mentions ?? 0) >= 2);
  assert.equal(h.sql.one<{ writes: number }>('SELECT writes FROM profiles WHERE id = ?', caller.profileId)?.writes, 0);
});

test('an unrelated turn writes nothing, even when both daily allowances are spent', async (t) => {
  const h = await harness(t);
  const { caller } = await makeKey(h);
  setObservationCount(h, caller.profileId, STORE_LIMITS.observationsPerDay);
  setRows(h, STORE_LIMITS.rowsPerDay);
  const before = dump(h.sql);
  const observed = value<Observed>(await observe(h, caller.grantId, 'turn-no-signal-0001', 'Thank you, have a nice day.'));
  assert.equal(observed.learned, 0);
  assert.equal(observed.duplicate, false);
  assert.equal(dump(h.sql), before);
});

test('linked connections share the latest game reference and use independent turn-id namespaces', async (t) => {
  const h = await harness(t);
  const a = await makeKey(h);
  const aTurn = value<Observed>(await observe(h, a.caller.grantId, 'shared-turn-0001'));
  value(await h.op({ op: 'remember-context', grantId: a.caller.grantId, turnKey: aTurn.turnKey, focus: focus(h) }));
  const { code } = value<{ code: string }>(await h.op({ op: 'link-make', grantId: a.caller.grantId }));
  const made = value<{ key: string; view: ProfileView }>(await h.op({ op: 'claim', code, address: '192.0.2.22' }));
  const b = value<Caller>(await h.op({ op: 'verify', token: made.key, resource: RESOURCE, where: 'api' }));
  assert.equal(b.profileId, a.caller.profileId);
  assert.equal(b.memory?.context?.game, 'nhl.nhl.2026020532');
  const bTurn = value<Observed>(await observe(h, b.grantId, 'shared-turn-0001', 'And then what?'));
  assert.equal(bTurn.duplicate, false);
  assert.notEqual(bTurn.turnKey, aTurn.turnKey);
  assert.equal(bTurn.view.memory?.context?.cursor, 'seq:1');
  h.now += 1000;
  const remembered = value<{ remembered: boolean }>(await h.op({ op: 'remember-context', grantId: b.grantId, turnKey: bTurn.turnKey, focus: focus(h, 'nhl.nhl.2026020532', '2') }));
  assert.equal(remembered.remembered, true);
  const seenFromA = value<ProfileView>(await h.op({ op: 'get', grantId: a.caller.grantId }));
  assert.equal(seenFromA.memory?.context?.cursor, 'seq:2');
});

test('a slow earlier answer cannot overwrite a newer question, including after an old-turn retry', async (t) => {
  const h = await harness(t);
  const { caller } = await makeKey(h);
  const earlier = value<Observed>(await observe(h, caller.grantId, 'turn-older-answer-0001', 'Boston Bruins score?'));
  h.now += 1000;
  const newer = value<Observed>(await observe(h, caller.grantId, 'turn-newer-answer-0002', 'New York Yankees score?'));
  value(await h.op({ op: 'remember-context', grantId: caller.grantId, turnKey: newer.turnKey, focus: focus(h, 'mlb.1.869914', '2') }));
  value(await observe(h, caller.grantId, 'turn-older-answer-0001', 'Boston Bruins score?'));
  const before = dump(h.sql);
  const late = value<{ remembered: boolean; view: ProfileView }>(await h.op({ op: 'remember-context', grantId: caller.grantId, turnKey: earlier.turnKey, focus: focus(h) }));
  assert.equal(late.remembered, false);
  assert.equal(late.view.memory?.context?.game, 'mlb.1.869914');
  assert.equal(dump(h.sql), before);
});

test('queued observations cannot restore memory after reset or pause followed by resume', async (t) => {
  for (const control of ['reset', 'same-ms-reset', 'pause-resume'] as const) {
    await t.test(control, async (sub) => {
      const h = await harness(sub);
      const { caller } = await makeKey(h);
      value(await observe(h, caller.grantId, 'turn-before-control-0001'));
      h.now += 1000;
      const turnId = 'turn-queued-before-control-0002';
      const hash = holdTurnHash(sub, caller.grantId, turnId);
      const queued = observe(h, caller.grantId, turnId, 'I love the Toronto Maple Leafs');
      try {
        await hash.entered;
        h.now += control === 'same-ms-reset' ? 0 : 1000;
        if (control === 'pause-resume') {
          value(await h.op({ op: 'memory-control', grantId: caller.grantId, change: { enabled: false } }));
          h.now += 1000;
          value(await h.op({ op: 'memory-control', grantId: caller.grantId, change: { enabled: true } }));
        } else value(await h.op({ op: 'memory-control', grantId: caller.grantId, change: { reset: true } }));
        const afterControl = dump(h.sql);
        hash.release();
        const late = value<Observed>(await queued);
        assert.equal(late.duplicate, false);
        assert.equal(late.learned, 0);
        assert.equal(dump(h.sql), afterControl);
        assert.equal(stored(h, caller.profileId).controlAt, h.now);
        assert.equal(stored(h, caller.profileId).activeTurn, null);
        assert.equal(observations(h, caller.profileId), 1);
        assert.ok(!late.view.memory?.learning.interests.some(interest => interest.id === LEAFS));
        h.now += 1;
        const next = value<Observed>(await observe(h, caller.grantId, 'turn-new-after-control-0003', 'I love the Toronto Maple Leafs'));
        assert.ok(next.learned > 0);
        assert.ok(next.view.memory?.learning.interests.some(interest => interest.id === LEAFS));
      } finally {
        hash.release();
        await queued;
      }
    });
  }
});

test('Profiles.fetch uses request arrival to stop a slow observation body from undoing a later reset', async (t) => {
  const h = await harness(t);
  const { caller } = await makeKey(h);
  value(await observe(h, caller.grantId, 'turn-before-slow-body-0001'));
  const profiles = profilesFor(h);
  value((await (await profiles.fetch(postOp({ op: 'get', grantId: caller.grantId }))).json()) as ProfileReply);
  h.now += 1000;
  const body = deferredBody({ op: 'observe', grantId: caller.grantId,
    turn: { turnId: 'turn-with-slow-body-0002', text: 'I love the Toronto Maple Leafs' } });
  const pending = profiles.fetch(body.request);
  try {
    await body.reading;
    h.now += 1000;
    value((await (await profiles.fetch(postOp({ op: 'memory-control', grantId: caller.grantId, change: { reset: true } }))).json()) as ProfileReply);
    const afterReset = dump(h.sql);
    h.now += 1;
    body.release();
    const result = value<Observed>((await (await pending).json()) as ProfileReply);
    assert.equal(result.learned, 0);
    assert.equal(result.duplicate, false);
    assert.equal(dump(h.sql), afterReset);
    assert.deepEqual(result.view.memory?.learning.interests, []);
    h.now += 1;
    const next = value<Observed>((await (await profiles.fetch(postOp({ op: 'observe', grantId: caller.grantId,
      turn: { turnId: 'turn-after-slow-body-reset-0003', text: 'Toronto Maple Leafs score?' } }))).json()) as ProfileReply);
    assert.ok(next.learned > 0);
  } finally {
    body.release();
    await pending;
  }
});

test('Profiles.fetch still checks current grant expiry and current-day quotas after a slow body', async (t) => {
  for (const condition of ['expired-grant', 'new-day-quota'] as const) {
    await t.test(condition, async sub => {
      const h = await harness(sub);
      const { caller } = await makeKey(h);
      const profiles = profilesFor(h);
      value((await (await profiles.fetch(postOp({ op: 'get', grantId: caller.grantId }))).json()) as ProfileReply);
      const midnight = Date.parse(dayOf(T0));
      h.now = midnight + (condition === 'expired-grant' ? STORE_LIMITS.keyLifeDays : 1) * DAY - 1;
      const body = deferredBody({ op: 'observe', grantId: caller.grantId,
        turn: { turnId: `turn-slow-body-${condition}`, text: 'Toronto Maple Leafs score?' } });
      const pending = profiles.fetch(body.request);
      try {
        await body.reading;
        h.now += 1;
        if (condition === 'new-day-quota') setObservationCount(h, caller.profileId, STORE_LIMITS.observationsPerDay);
        const before = dump(h.sql);
        body.release();
        const result = (await (await pending).json()) as ProfileReply;
        refusal(result, condition === 'expired-grant' ? 'invalid_token' : 'busy');
        assert.equal(dump(h.sql), before);
      } finally {
        body.release();
        await pending;
      }
    });
  }
});

test('an older observation finishing after a newer turn keeps the newer focus and rejects its own late answer', async (t) => {
  const h = await harness(t);
  const { caller } = await makeKey(h);
  const turnId = 'turn-old-observation-0001';
  const hash = holdTurnHash(t, caller.grantId, turnId);
  const queued = observe(h, caller.grantId, turnId, 'Boston Bruins score?');
  try {
    await hash.entered;
    h.now += 1000;
    const newer = value<Observed>(await observe(h, caller.grantId, 'turn-new-observation-0002', 'Toronto Maple Leafs score?'));
    value(await h.op({ op: 'remember-context', grantId: caller.grantId, turnKey: newer.turnKey, focus: focus(h, 'nhl.nhl.2026020533', '20') }));
    const currentFocus = stored(h, caller.profileId).context;
    hash.release();
    const late = value<Observed>(await queued);
    assert.equal(late.duplicate, false);
    assert.equal(stored(h, caller.profileId).activeTurn, newer.turnKey);
    assert.deepEqual(stored(h, caller.profileId).context, currentFocus);
    assert.equal(observations(h, caller.profileId), 2);
    const beforeLateAnswer = dump(h.sql);
    const remembered = value<{ remembered: boolean }>(await h.op({ op: 'remember-context', grantId: caller.grantId, turnKey: late.turnKey, focus: focus(h) }));
    assert.equal(remembered.remembered, false);
    assert.equal(dump(h.sql), beforeLateAnswer);
    const current = value<ProfileView>(await h.op({ op: 'get', grantId: caller.grantId }));
    assert.equal(current.memory?.context?.game, 'nhl.nhl.2026020533');
    assert.equal(current.memory?.context?.cursor, 'seq:20');
  } finally {
    hash.release();
    await queued;
  }
});

test('paused learning is re-read for stale callers, and privacy controls work with spent allowances', async (t) => {
  const h = await harness(t);
  const { caller } = await makeKey(h);
  const turn = value<Observed>(await observe(h, caller.grantId, 'turn-before-pause-0001'));
  assert.equal(caller.memory?.learning.enabled, true); // a cached caller, deliberately stale below
  setObservationCount(h, caller.profileId, STORE_LIMITS.observationsPerDay);
  h.sql.run('UPDATE profiles SET writes = ?, writes_day = ? WHERE id = ?', CAPS.changesPerDay, dayOf(h.now), caller.profileId);
  setRows(h, STORE_LIMITS.rowsPerDay);
  const paused = value<ProfileView>(await h.op({ op: 'memory-control', grantId: caller.grantId, change: { enabled: false } }));
  assert.equal(paused.memory?.learning.enabled, false);
  const before = dump(h.sql);
  const later = value<Observed>(await observe(h, caller.grantId, 'turn-after-pause-0002'));
  assert.equal(later.learned, 0);
  assert.equal(later.view.memory?.learning.enabled, false);
  const lateAnswer = value<{ remembered: boolean }>(await h.op({ op: 'remember-context', grantId: caller.grantId, turnKey: turn.turnKey, focus: focus(h) }));
  assert.equal(lateAnswer.remembered, false);
  assert.equal(dump(h.sql), before);
  refusal(await h.op({ op: 'memory-control', grantId: caller.grantId, change: { enabled: true } }), 'busy');
});

test('automatic allowance exhaustion refuses without writes and reset does not bypass the daily allowance', async (t) => {
  const h = await harness(t);
  const { caller } = await makeKey(h);
  value(await observe(h, caller.grantId, 'turn-before-daily-cap-0001'));
  setObservationCount(h, caller.profileId, STORE_LIMITS.observationsPerDay);
  const before = dump(h.sql);
  refusal(await observe(h, caller.grantId, 'turn-after-daily-cap-0002'), 'busy');
  assert.equal(dump(h.sql), before);
  const reset = value<ProfileView>(await h.op({ op: 'memory-control', grantId: caller.grantId, change: { reset: true } }));
  assert.deepEqual(reset.memory?.learning.interests, []);
  const afterReset = dump(h.sql);
  h.now += 1;
  refusal(await observe(h, caller.grantId, 'turn-after-reset-cap-0003'), 'busy');
  assert.equal(dump(h.sql), afterReset);
});

test('a cumulative suppression overflow is a checked refusal and leaves every row unchanged', async (t) => {
  const h = await harness(t);
  const { caller } = await makeKey(h);
  const ids = TEAMS.slice(0, MEMORY_LIMITS.suppressed + 1).map(team => team.id);
  assert.equal(ids.length, MEMORY_LIMITS.suppressed + 1);
  value(await h.op({ op: 'memory-control', grantId: caller.grantId, change: { suppress: ids.slice(0, -1) } }));
  const before = dump(h.sql);
  refusal(await h.op({ op: 'memory-control', grantId: caller.grantId, change: { suppress: ids.slice(-1) } }), 'bad-argument');
  assert.equal(dump(h.sql), before);
  const corrected = value<ProfileView>(await h.op({ op: 'memory-control', grantId: caller.grantId, change: { remove: ids.slice(0, 1), suppress: ids.slice(-1) } }));
  assert.equal(corrected.memory?.learning.suppressed.length, MEMORY_LIMITS.suppressed);
  assert.ok(corrected.memory?.learning.suppressed.includes(ids.at(-1)!));
});

test('global write accounting rolls back an observation that would cross the actual billed-row ceiling', async (t) => {
  const h = await harness(t);
  const { caller } = await makeKey(h);
  setRows(h, STORE_LIMITS.rowsPerDay - 4);
  const before = dump(h.sql);
  h.store = {
    ...h.sql,
    run(text, ...args) { const n = h.sql.run(text, ...args); return n > 0 ? n + 2 : 0; },
  };
  refusal(await observe(h, caller.grantId, 'turn-index-billing-0001'), 'busy');
  assert.equal(dump(h.sql), before);
});

test('an unexpected memory write failure rolls back counters and partial state', async (t) => {
  const h = await harness(t);
  const { caller } = await makeKey(h);
  const before = dump(h.sql);
  h.store = {
    ...h.sql,
    run(text, ...args) {
      if (text.startsWith('INSERT INTO profile_memory')) throw new Error('injected memory write failure');
      return h.sql.run(text, ...args);
    },
  };
  await assert.rejects(observe(h, caller.grantId, 'turn-rollback-0001'), /injected memory write failure/);
  assert.equal(dump(h.sql), before);
});

test('learned state never changes explicit preferences, and export includes memory without hashes or raw input', async (t) => {
  const h = await harness(t);
  const { caller } = await makeKey(h);
  value(await h.op({ op: 'set', grantId: caller.grantId, change: { add: [LEAFS], set: { spoilers: 'hide-favorites' } } }));
  const turn = value<Observed>(await observe(h, caller.grantId, 'turn-export-0001', 'Boston Bruins stats. NO_TRANSCRIPT_739'));
  value(await h.op({ op: 'remember-context', grantId: caller.grantId, turnKey: turn.turnKey, focus: focus(h) }));
  const exported = value<ProfileExport>(await h.op({ op: 'export', grantId: caller.grantId }));
  assert.deepEqual(exported.preferences.favorites.teams, [LEAFS]);
  assert.equal(exported.preferences.spoilers, 'hide-favorites');
  assert.ok(exported.memory.learning.interests.some((interest) => interest.id === BRUINS));
  assert.equal(exported.memory.context?.game, 'nhl.nhl.2026020532');
  assert.equal(exported.memoryDetails.observationsToday, 1);
  assert.equal(exported.memoryDetails.recentTurnTimes.length, 1);
  assert.equal(exported.memoryDetails.controlAt, null);
  const text = JSON.stringify(exported);
  assert.ok(!text.includes(turn.turnKey));
  assert.ok(!text.includes('NO_TRANSCRIPT_739'));
  assert.ok(!text.includes('turn-export-0001'));
});

test('export includes the retained control timestamp without exposing turn hashes', async (t) => {
  const h = await harness(t);
  const { caller } = await makeKey(h);
  const turn = value<Observed>(await observe(h, caller.grantId, 'turn-before-control-export-0001'));
  h.now += 1000;
  value(await h.op({ op: 'memory-control', grantId: caller.grantId, change: { reset: true } }));
  const exported = value<ProfileExport>(await h.op({ op: 'export', grantId: caller.grantId }));
  assert.equal(exported.memoryDetails.controlAt, new Date(h.now).toISOString());
  assert.equal(exported.memoryDetails.recentTurnTimes.length, 1);
  assert.equal(JSON.stringify(exported).includes(turn.turnKey), false);
});

test('inferred-only, context-only and paused profiles require explicit replacement when linking', async (t) => {
  for (const held of ['inferred', 'context', 'paused'] as const) {
    await t.test(held, async (sub) => {
      const h = await harness(sub);
      const a = await makeKey(h);
      const b = await makeKey(h, '192.0.2.23');
      if (held === 'inferred') value(await observe(h, b.caller.grantId, 'turn-link-held-0001'));
      if (held === 'paused') value(await h.op({ op: 'memory-control', grantId: b.caller.grantId, change: { enabled: false } }));
      if (held === 'context') {
        const state = emptyMemory();
        state.context = { ...focus(h), updatedAt: h.now, expiresAt: h.now + MEMORY_LIMITS.contextMs };
        h.sql.run('INSERT INTO profile_memory (profile_id, state) VALUES (?, ?)', b.caller.profileId, JSON.stringify(state));
      }
      const { code } = value<{ code: string }>(await h.op({ op: 'link-make', grantId: a.caller.grantId }));
      const before = dump(h.sql);
      refusal(await h.op({ op: 'link-use', grantId: b.caller.grantId, code, replace: false, address: '192.0.2.23' }), 'refused');
      assert.equal(dump(h.sql), before);
      const linked = value<ProfileView>(await h.op({ op: 'link-use', grantId: b.caller.grantId, code, replace: true, address: '192.0.2.23' }));
      assert.equal(linked.profileId, a.caller.profileId);
      assert.equal(h.sql.one('SELECT state FROM profile_memory WHERE profile_id = ?', b.caller.profileId), null);
      assert.equal(observations(h, b.caller.profileId), 0);
    });
  }
});

test('an observation from a cached caller follows its grant after relinking and cannot modify the old profile', async (t) => {
  const h = await harness(t);
  const a = await makeKey(h);
  const b = await makeKey(h, '192.0.2.24');
  const { code } = value<{ code: string }>(await h.op({ op: 'link-make', grantId: a.caller.grantId }));
  value(await h.op({ op: 'link-use', grantId: b.caller.grantId, code, replace: true, address: '192.0.2.24' }));
  h.now += 1;
  const observed = value<Observed>(await observe(h, b.caller.grantId, 'turn-stale-caller-0001'));
  assert.equal(observed.view.profileId, a.caller.profileId);
  assert.ok(observed.learned > 0);
  assert.equal(h.sql.one('SELECT state FROM profile_memory WHERE profile_id = ?', b.caller.profileId), null);
});

test('a queued pre-link observation cannot teach the target, while other grants and timely new turns still work', async (t) => {
  const h = await harness(t);
  const a = await makeKey(h), b = await makeKey(h, '192.0.2.25');
  const aTurn = value<Observed>(await observe(h, a.caller.grantId, 'turn-on-target-0001', 'Boston Bruins score?'));
  const { code } = value<{ code: string }>(await h.op({ op: 'link-make', grantId: a.caller.grantId }));
  h.now += 1000;
  const turnId = 'turn-queued-before-link-0002';
  const hash = holdTurnHash(t, b.caller.grantId, turnId);
  const queued = observe(h, b.caller.grantId, turnId, 'I love the Toronto Maple Leafs');
  try {
    await hash.entered;
    h.now += 1000;
    const linkedAt = h.now;
    value(await h.op({ op: 'link-use', grantId: b.caller.grantId, code, replace: true, address: '192.0.2.25' }));
    assert.equal(stored(h, a.caller.profileId).controlAt, null); // moving one grant never pauses its other connections
    const otherGrant = value<{ remembered: boolean }>(await h.op({ op: 'remember-context', grantId: a.caller.grantId, turnKey: aTurn.turnKey, focus: focus(h) }));
    assert.equal(otherGrant.remembered, true);
    const afterLink = dump(h.sql);
    hash.release();
    const late = value<Observed>(await queued);
    assert.equal(late.view.profileId, a.caller.profileId);
    assert.equal(late.learned, 0);
    assert.equal(dump(h.sql), afterLink);
    assert.equal(observations(h, a.caller.profileId), 1);
    const exported = value<ProfileExport>(await h.op({ op: 'export', grantId: a.caller.grantId }));
    assert.equal(exported.apps.find(app => app.id === b.caller.grantId)?.profileChangedAt, new Date(linkedAt).toISOString());
    assert.equal(exported.apps.find(app => app.id === a.caller.grantId)?.profileChangedAt, null);
    h.now += 1;
    const next = value<Observed>(await observe(h, b.caller.grantId, 'turn-new-after-link-0003', 'Toronto Maple Leafs score?'));
    assert.ok(next.learned > 0);
    const focusSaved = value<{ remembered: boolean }>(await h.op({ op: 'remember-context', grantId: b.caller.grantId, turnKey: next.turnKey, focus: focus(h, 'nhl.nhl.2026020533') }));
    assert.equal(focusSaved.remembered, true);
  } finally {
    hash.release();
    await queued;
  }
});

test('a link cycle cannot revive a previously active turn or let its same-id retry update context', async (t) => {
  const h = await harness(t);
  const a = await makeKey(h), b = await makeKey(h, '192.0.2.26');
  const old = value<Observed>(await observe(h, b.caller.grantId, 'turn-old-before-link-cycle-0001'));
  const share = value<{ code: string }>(await h.op({ op: 'link-make', grantId: b.caller.grantId }));
  const cKey = value<{ key: string }>(await h.op({ op: 'claim', code: share.code, address: '192.0.2.27' }));
  const c = value<Caller>(await h.op({ op: 'verify', token: cKey.key, resource: RESOURCE, where: 'api' }));
  const toA = value<{ code: string }>(await h.op({ op: 'link-make', grantId: a.caller.grantId }));
  const toB = value<{ code: string }>(await h.op({ op: 'link-make', grantId: c.grantId }));
  h.now += 1000;
  value(await h.op({ op: 'link-use', grantId: b.caller.grantId, code: toA.code, replace: true, address: '192.0.2.26' }));
  h.now += 1000;
  value(await h.op({ op: 'link-use', grantId: b.caller.grantId, code: toB.code, replace: true, address: '192.0.2.26' }));
  assert.equal(stored(h, b.caller.profileId).activeTurn, old.turnKey);
  const before = dump(h.sql);
  const retried = value<Observed>(await observe(h, b.caller.grantId, 'turn-old-before-link-cycle-0001'));
  assert.equal(retried.duplicate, true);
  assert.equal(retried.learned, 0);
  const late = value<{ remembered: boolean }>(await h.op({ op: 'remember-context', grantId: b.caller.grantId, turnKey: old.turnKey, focus: focus(h) }));
  assert.equal(late.remembered, false);
  assert.equal(dump(h.sql), before);
  h.now += 1;
  const current = value<Observed>(await observe(h, b.caller.grantId, 'turn-new-after-link-cycle-0002'));
  assert.equal(value<{ remembered: boolean }>(await h.op({ op: 'remember-context', grantId: b.caller.grantId, turnKey: current.turnKey, focus: focus(h) })).remembered, true);
});

test('a transition metadata write failure rolls back both the profile move and link-code consumption', async (t) => {
  const h = await harness(t);
  const a = await makeKey(h), b = await makeKey(h, '192.0.2.28');
  const { code } = value<{ code: string }>(await h.op({ op: 'link-make', grantId: a.caller.grantId }));
  const before = dump(h.sql);
  h.store = { ...h.sql, run(text, ...args) {
    if (text.startsWith('INSERT INTO meta (k, v) VALUES (?, ?)') && args[0] === `grant-transition:${b.caller.grantId}`) throw new Error('injected transition failure');
    return h.sql.run(text, ...args);
  } };
  await assert.rejects(h.op({ op: 'link-use', grantId: b.caller.grantId, code, replace: true, address: '192.0.2.28' }), /injected transition failure/);
  assert.equal(dump(h.sql), before);
});

test('revoke, disconnect, deletion, refresh replay and sweep clean per-grant transition metadata', async (t) => {
  for (const removal of ['revoke', 'disconnect', 'delete', 'refresh-replay', 'sweep'] as const) {
    await t.test(removal, async (sub) => {
      const h = await harness(sub);
      const a = await makeKey(h);
      const b = removal === 'refresh-replay' ? await connect(h) : await makeKey(h, '192.0.2.29');
      const { code } = value<{ code: string }>(await h.op({ op: 'link-make', grantId: a.caller.grantId }));
      h.now += 1000;
      value(await h.op({ op: 'link-use', grantId: b.caller.grantId, code, replace: true, address: '192.0.2.29' }));
      assert.ok(h.sql.one('SELECT v FROM meta WHERE k = ?', `grant-transition:${b.caller.grantId}`));
      if (removal === 'revoke' && 'key' in b) value(await h.op({ op: 'revoke', token: b.key }));
      if (removal === 'disconnect') value(await h.op({ op: 'disconnect', grantId: a.caller.grantId, target: b.caller.grantId }));
      if (removal === 'delete') value(await h.op({ op: 'delete', grantId: b.caller.grantId }));
      if (removal === 'refresh-replay' && 'tokens' in b) {
        const tokens = b.tokens as TokenSet;
        const next = value<TokenSet>(await h.op({ op: 'refresh', token: tokens.refresh_token, clientId: CLIENT, resource: RESOURCE }));
        value(await h.op({ op: 'refresh', token: next.refresh_token, clientId: CLIENT, resource: RESOURCE }));
        refusal(await h.op({ op: 'refresh', token: tokens.refresh_token, clientId: CLIENT, resource: RESOURCE }), 'invalid_grant');
      }
      if (removal === 'sweep') {
        h.sql.run('INSERT INTO meta (k, v) VALUES (?, ?)', 'grant-transition:grt_orphan', '{}');
        h.now += STORE_LIMITS.keyLifeDays * DAY;
        sweep(h.sql, h.now);
      }
      assert.equal(h.sql.all("SELECT k FROM meta WHERE k LIKE 'grant-transition:%'").length, 0);
    });
  }
});

test('revoked and disconnected grants cannot observe or remember, and orphan memory is removed immediately', async (t) => {
  for (const remove of ['revoke', 'disconnect'] as const) {
    await t.test(remove, async (sub) => {
      const h = await harness(sub);
      const { caller, key } = await makeKey(h);
      const turn = value<Observed>(await observe(h, caller.grantId, 'turn-before-revocation-0001'));
      if (remove === 'revoke') value(await h.op({ op: 'revoke', token: key }));
      else value(await h.op({ op: 'disconnect', grantId: caller.grantId, target: caller.grantId }));
      assert.equal(count(h.sql, 'profile_memory'), 0);
      assert.equal(observations(h, caller.profileId), 0);
      const before = dump(h.sql);
      refusal(await observe(h, caller.grantId, 'turn-after-revocation-0002'), 'invalid_token');
      refusal(await h.op({ op: 'remember-context', grantId: caller.grantId, turnKey: turn.turnKey, focus: focus(h) }), 'invalid_token');
      refusal(await h.op({ op: 'memory-control', grantId: caller.grantId, change: { enabled: false } }), 'invalid_token');
      assert.equal(dump(h.sql), before);
    });
  }
});

test('OAuth deletion clears all memory but carries an explicit pause to its retained empty profile', async (t) => {
  const h = await harness(t);
  const { caller, tokens } = await connect(h);
  const turn = value<Observed>(await observe(h, caller.grantId, 'turn-before-delete-0001'));
  value(await h.op({ op: 'remember-context', grantId: caller.grantId, turnKey: turn.turnKey, focus: focus(h) }));
  value(await h.op({ op: 'memory-control', grantId: caller.grantId, change: { enabled: false } }));
  assert.equal(value<{ kept: boolean }>(await h.op({ op: 'delete', grantId: caller.grantId })).kept, true);
  const fresh = value<Caller>(await h.op({ op: 'verify', token: tokens.access_token, resource: RESOURCE, where: 'mcp' }));
  assert.notEqual(fresh.profileId, caller.profileId);
  assert.equal(fresh.memory?.learning.enabled, false);
  assert.deepEqual(fresh.memory?.learning.interests, []);
  assert.equal(fresh.memory?.context, null);
  assert.equal(h.sql.one('SELECT state FROM profile_memory WHERE profile_id = ?', caller.profileId), null);
  assert.equal(observations(h, caller.profileId), 0);
});

test('OAuth deletion cannot be undone by an observation already hashing for its retained grant', async (t) => {
  const h = await harness(t);
  const { caller } = await connect(h);
  value(await observe(h, caller.grantId, 'turn-before-oauth-delete-0001'));
  h.now += 1000;
  const turnId = 'turn-queued-before-oauth-delete-0002';
  const hash = holdTurnHash(t, caller.grantId, turnId);
  const queued = observe(h, caller.grantId, turnId, 'I love the Toronto Maple Leafs');
  try {
    await hash.entered;
    h.now += 1000;
    value(await h.op({ op: 'delete', grantId: caller.grantId }));
    const fresh = value<ProfileView>(await h.op({ op: 'get', grantId: caller.grantId }));
    assert.notEqual(fresh.profileId, caller.profileId);
    const afterDelete = dump(h.sql);
    hash.release();
    const late = value<Observed>(await queued);
    assert.equal(late.learned, 0);
    assert.equal(dump(h.sql), afterDelete);
    assert.equal(stored(h, fresh.profileId).controlAt, h.now);
    assert.equal(observations(h, fresh.profileId), 0);
    h.now += 1;
    const newTurn = value<Observed>(await observe(h, caller.grantId, 'turn-after-oauth-delete-0003', 'Toronto Maple Leafs score?'));
    assert.ok(newTurn.learned > 0);
    assert.equal(newTurn.view.profileId, fresh.profileId);
  } finally {
    hash.release();
    await queued;
  }
});

test('key deletion, refresh replay and expiry sweep clean their memory and per-profile counters', async (t) => {
  await t.test('key deletion', async (sub) => {
    const h = await harness(sub);
    const { caller } = await makeKey(h);
    value(await observe(h, caller.grantId, 'turn-key-delete-0001'));
    assert.equal(value<{ kept: boolean }>(await h.op({ op: 'delete', grantId: caller.grantId })).kept, false);
    assert.equal(count(h.sql, 'profile_memory'), 0);
    assert.equal(observations(h, caller.profileId), 0);
  });
  await t.test('refresh replay', async (sub) => {
    const h = await harness(sub);
    const { caller, tokens } = await connect(h);
    value(await observe(h, caller.grantId, 'turn-before-replay-0001'));
    const second = value<TokenSet>(await h.op({ op: 'refresh', token: tokens.refresh_token, clientId: CLIENT, resource: RESOURCE }));
    value(await h.op({ op: 'refresh', token: second.refresh_token, clientId: CLIENT, resource: RESOURCE }));
    refusal(await h.op({ op: 'refresh', token: tokens.refresh_token, clientId: CLIENT, resource: RESOURCE }), 'invalid_grant');
    assert.equal(count(h.sql, 'profile_memory'), 0);
    assert.equal(observations(h, caller.profileId), 0);
  });
  await t.test('expiry and orphan sweep', async (sub) => {
    const h = await harness(sub);
    const { caller } = await makeKey(h);
    value(await observe(h, caller.grantId, 'turn-before-expiry-0001'));
    h.sql.run('INSERT INTO profile_memory (profile_id, state) VALUES (?, ?)', 'prf_orphan', 'unreadable orphan state');
    h.now += STORE_LIMITS.keyLifeDays * DAY;
    assert.ok(sweep(h.sql, h.now) > 0);
    assert.equal(count(h.sql, 'profile_memory'), 0);
    assert.equal(h.sql.all("SELECT name FROM counters WHERE name LIKE 'observe:%'").length, 0);
  });
});

test('malformed observation/control/context ops are refused before any SQL read', async (t) => {
  const h = await harness(t);
  const { caller } = await makeKey(h);
  let calls = 0;
  const forbidden = () => { calls++; throw new Error('SQL must not run'); };
  h.store = { run: forbidden, one: forbidden, all: forbidden, batch: forbidden };
  const invalid = [
    { op: 'observe', grantId: caller.grantId, turn: { turnId: 1, text: 'Bruins score' } },
    { op: 'observe', grantId: caller.grantId, turn: { turnId: 'valid-turn-0001', text: 'a'.repeat(MEMORY_LIMITS.inputChars + 1) } },
    { op: 'memory-control', grantId: caller.grantId, change: { enabled: 'yes' } },
    { op: 'remember-context', grantId: caller.grantId, turnKey: 'not-a-hash', focus: focus(h) },
    { op: 'remember-context', grantId: caller.grantId, turnKey: 'a'.repeat(64), focus: { kind: 'game', game: 'https://example.invalid/private' } },
  ];
  for (const op of invalid) refusal(await h.op(op as ProfileOp), 'bad-argument');
  assert.equal(calls, 0);
});

test('malformed stored memory fails closed and an explicit reset recovers it without enabling learning', async (t) => {
  const h = await harness(t);
  const { caller } = await makeKey(h);
  h.sql.run('INSERT INTO profile_memory (profile_id, state) VALUES (?, ?)', caller.profileId, '{broken');
  const before = dump(h.sql);
  refusal(await h.op({ op: 'get', grantId: caller.grantId }), 'busy');
  refusal(await observe(h, caller.grantId, 'turn-corrupt-state-0001'), 'busy');
  assert.equal(dump(h.sql), before);
  const reset = value<ProfileView>(await h.op({ op: 'memory-control', grantId: caller.grantId, change: { reset: true } }));
  assert.equal(reset.memory?.learning.enabled, false);
  assert.deepEqual(reset.memory?.learning.interests, []);
});
