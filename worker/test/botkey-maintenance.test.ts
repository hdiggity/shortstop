import assert from 'node:assert/strict';
import { test } from 'node:test';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { thumbprint } from '../src/sign.ts';
import { acquireFileLock, assertPrivateFile, cliOptions, createStateStore, DIRECTORY_URL, LIMITS, parseDirectory,
  parseLocalPublic, publicDirectoryFetch, runMaintenance, spawnBounded, TLS_OPTIONS, validateState } from '../../scripts/botkey-maintenance.mjs';
import type { Dependencies, MaintenanceState, PublicKey } from '../../scripts/botkey-maintenance.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURES = join(ROOT, 'wip/maintenance');
const BASE = Date.parse('2027-03-15T00:33:00.000Z');
const DAY = 86_400_000;
const iso = (value: number) => new Date(value).toISOString();
const clone = <T>(value: T): T => structuredClone(value);
const synthetic = async (value: number) => {
  const x = Buffer.alloc(32, value).toString('base64url');
  return { x, kid: await thumbprint(x) };
};
const [A, B, C] = await Promise.all([synthetic(1), synthetic(2), synthetic(3)]);
const ids = (keys: PublicKey[]) => keys.map((key) => key.kid);
const publicText = (keys: PublicKey[]) => keys.map((key, i) => `${i ? 'listed' : 'signs'}    x=${key.x} kid=${key.kid}`).join('\n') + '\n';
const directory = (keys: PublicKey[]) => ({ keys: keys.map((key) => ({ kty: 'OKP', crv: 'Ed25519', ...key, use: 'sig' })) });
const json = (value: unknown) => new Response(JSON.stringify(value));
const single = (createdAt = BASE - LIMITS.rotateMs): MaintenanceState => ({ version: 1,
  current: { kid: A.kid, createdAt: iso(createdAt) }, previous: null,
  published: { kids: [A.kid], confirmedAt: iso(createdAt) }, pending: null });
const overlap = (publishedAt = BASE): MaintenanceState => ({ version: 1,
  current: { kid: B.kid, createdAt: iso(BASE - DAY) }, previous: { kid: A.kid, createdAt: iso(BASE - LIMITS.rotateMs) },
  published: { kids: [B.kid, A.kid], confirmedAt: iso(publishedAt) }, pending: null });

function world(state: MaintenanceState | null = single()) {
  const w = { now: BASE, state: clone(state), local: state?.previous ? [B, A] : [A], remote: state?.previous ? [B, A] : [A],
    calls: [] as string[], saves: [] as MaintenanceState[], published: true, releases: 0, acquires: 0, requests: 0 };
  const deps: Dependencies = {
    now: () => w.now,
    load: async () => clone(w.state),
    save: async (value) => { w.saves.push(clone(value)); w.state = clone(value); },
    acquire: async () => { w.acquires++; return async () => { w.releases++; }; },
    run: async (command) => {
      w.calls.push(command);
      if (command === 'public') return publicText(w.local);
      if (command === 'rotate') w.local = [B, A];
      if (command === 'retire') w.local = w.local.slice(0, 1);
      if (command === 'push' && w.published) w.remote = clone(w.local);
      return '';
    },
    fetch: async (url) => { assert.equal(url, DIRECTORY_URL); w.requests++; return json(directory(w.remote)); },
  };
  return { ...w, deps,
    get data() { return w; },
    effects: () => w.calls.filter((command) => command !== 'public'),
  };
}

test('maintenance deadlines encode 89 days of key age and a full 24-hour verified overlap', () => {
  assert.equal(LIMITS.rotateMs, 89 * DAY);
  assert.equal(LIMITS.overlapMs, 24 * 60 * 60 * 1000);
  assert.equal(LIMITS.runMs, 300_000);
  assert.equal(LIMITS.childMs, 90_000);
});

async function fixture() {
  await mkdir(FIXTURES, { recursive: true, mode: 0o700 });
  const folder = await mkdtemp(join(FIXTURES, 'botkey-test-'));
  await chmod(folder, 0o700);
  return { folder, cleanup: () => rm(folder, { recursive: true, force: true }) };
}

test('init requires a supplied known creation time, exact local/public match, and never records first-seen age', async () => {
  const w = world(null);
  const createdAt = iso(BASE - 88 * DAY);
  assert.deepEqual(await runMaintenance({ mode: 'init', createdAt }, w.deps), { status: 'ok', reason: 'initialized' });
  assert.equal(w.data.state!.current.createdAt, createdAt);
  assert.equal(w.data.state!.published.confirmedAt, iso(BASE));
  assert.deepEqual(w.effects(), []);
  assert.equal(w.data.releases, 1);
  assert.deepEqual(Object.keys(w.data.state!.current).sort(), ['createdAt', 'kid']);
  assert.doesNotMatch(JSON.stringify(w.data.state), /"x"|"d"|private|BOT_SIGNING_JWK/);
});

test('initialization rejects missing/future/ambiguous age, an existing state, or an untracked overlap', async () => {
  const cases = [undefined, '2026-12-16T00:33Z', iso(BASE + 1)];
  for (const createdAt of cases) {
    const w = world(null);
    const result = await runMaintenance({ mode: 'init', createdAt }, w.deps);
    assert.equal(result.status, 'failed');
    assert.equal(w.data.saves.length, 0);
    assert.deepEqual(w.effects(), []);
  }
  const existing = world();
  assert.equal((await runMaintenance({ mode: 'init', createdAt: iso(BASE) }, existing.deps)).reason, 'already-initialized');
  const pair = world(null); pair.data.local = pair.data.remote = [B, A];
  assert.equal((await runMaintenance({ mode: 'init', createdAt: iso(BASE) }, pair.deps)).reason, 'initial-history-required');
  const mismatch = world(null); mismatch.data.remote = [C];
  assert.equal((await runMaintenance({ mode: 'init', createdAt: iso(BASE) }, mismatch.deps)).reason, 'remote-key-drift');
});

test('uninitialized check fails before reading a key or contacting production', async () => {
  const w = world(null);
  assert.equal((await runMaintenance({}, w.deps)).reason, 'initialization-required');
  assert.deepEqual(w.data.calls, []);
  assert.equal(w.data.requests, 0);
});

test('rotation happens at 89 days and persists intent before generating any replacement', async () => {
  const w = world(single(BASE - LIMITS.rotateMs + 1));
  assert.equal((await runMaintenance({}, w.deps)).reason, 'not-due');
  assert.deepEqual(w.effects(), []);
  w.data.now++;
  const original = w.deps.run;
  w.deps.run = async (command, signal) => {
    if (command === 'rotate') {
      assert.equal(w.data.state!.pending!.phase, 'local');
      assert.equal(w.data.state!.pending!.op, 'rotate');
      assert.deepEqual(w.data.state!.pending!.before, [A.kid]);
    }
    if (command === 'push') {
      assert.equal(w.data.state!.pending!.phase, 'publish');
      assert.deepEqual(w.data.state!.pending!.after, [B.kid, A.kid]);
    }
    return original(command, signal);
  };
  assert.equal((await runMaintenance({}, w.deps)).reason, 'rotation-published');
  assert.deepEqual(w.effects(), ['rotate', 'push']);
  assert.deepEqual(w.data.state!.published.kids, [B.kid, A.kid]);
  assert.equal(w.data.state!.current.createdAt, iso(w.data.now));
  assert.equal(w.data.state!.previous!.kid, A.kid);
  assert.equal(w.data.state!.pending, null);
});

test('a failed durable intent save forbids rotation and masks raw errors', async () => {
  const w = world();
  w.deps.save = async () => { throw new Error('SECRET PRIVATE KEY material'); };
  assert.deepEqual(await runMaintenance({}, w.deps), { status: 'failed', reason: 'state-save-failed' });
  assert.deepEqual(w.effects(), []);
});

test('unconfirmed publication preserves its pending set and re-pushes without creating another key', async () => {
  const w = world(); w.data.published = false;
  assert.deepEqual(await runMaintenance({}, w.deps), { status: 'pending', reason: 'publication-pending' });
  assert.equal(w.data.state!.previous, null);
  assert.equal(w.data.state!.pending!.phase, 'publish');
  const start = w.data.state!.pending!.startedAt;
  w.data.now += 2 * DAY;
  assert.equal((await runMaintenance({}, w.deps)).reason, 'publication-pending');
  assert.deepEqual(w.effects(), ['rotate', 'push', 'push']);
  w.data.published = true;
  assert.equal((await runMaintenance({}, w.deps)).reason, 'rotation-published');
  assert.equal(w.data.state!.current.createdAt, start);
  assert.equal(w.data.state!.published.confirmedAt, iso(w.data.now));
  assert.equal((await runMaintenance({}, w.deps)).reason, 'overlap-active');
  assert.deepEqual(w.effects(), ['rotate', 'push', 'push', 'push']);
});

test('restart after local rotation infers the already completed action before its phase was saved', async () => {
  const w = world();
  const original = w.deps.run;
  let crash = true;
  w.deps.run = async (command, signal) => {
    const output = await original(command, signal);
    if (command === 'rotate' && crash) { crash = false; throw new Error('child leaked SECRET'); }
    return output;
  };
  assert.deepEqual(await runMaintenance({}, w.deps), { status: 'failed', reason: 'maintenance-failed' });
  assert.equal(w.data.state!.pending!.phase, 'local');
  assert.deepEqual(ids(w.data.local), [B.kid, A.kid]);
  assert.equal((await runMaintenance({}, w.deps)).reason, 'rotation-published');
  assert.deepEqual(w.effects(), ['rotate', 'push']);
});

test('restart before a local action runs performs that action exactly once', async () => {
  const state = single();
  state.pending = { op: 'rotate', phase: 'local', before: [A.kid], after: null, startedAt: iso(BASE) };
  const w = world(state);
  assert.equal((await runMaintenance({}, w.deps)).reason, 'rotation-published');
  assert.deepEqual(w.effects(), ['rotate', 'push']);
});

test('restart after a published push recognizes the exact directory and never re-pushes or re-rotates', async () => {
  const w = world();
  const original = w.deps.run;
  let crash = true;
  w.deps.run = async (command, signal) => {
    const output = await original(command, signal);
    if (command === 'push' && crash) { crash = false; throw new Error('SECRET vendor error'); }
    return output;
  };
  assert.equal((await runMaintenance({}, w.deps)).status, 'failed');
  const publishedLater = w.data.now += 2 * DAY;
  assert.equal((await runMaintenance({}, w.deps)).reason, 'rotation-published');
  assert.deepEqual(w.effects(), ['rotate', 'push']);
  assert.equal(w.data.state!.published.confirmedAt, iso(publishedLater));
  assert.equal((await runMaintenance({}, w.deps)).reason, 'overlap-active');
});

test('failure saving a verified rotation leaves a recoverable publish phase and still waits a full overlap', async () => {
  const w = world();
  const save = w.deps.save;
  let once = true;
  w.deps.save = async (state) => {
    if (state.previous && !state.pending && once) { once = false; throw new Error('disk error SECRET'); }
    return save(state);
  };
  assert.equal((await runMaintenance({}, w.deps)).reason, 'state-save-failed');
  assert.equal(w.data.state!.pending!.phase, 'publish');
  w.data.now += DAY;
  assert.equal((await runMaintenance({}, w.deps)).reason, 'rotation-published');
  assert.equal(w.data.state!.published.confirmedAt, iso(w.data.now));
  assert.deepEqual(w.effects(), ['rotate', 'push']);
});

test('retirement waits 24 hours after confirmed publication, persists intent, and retains the newest age', async () => {
  const w = world(overlap());
  w.data.now = BASE + DAY - 1;
  assert.equal((await runMaintenance({}, w.deps)).reason, 'overlap-active');
  assert.deepEqual(w.effects(), []);
  w.data.now++;
  const original = w.deps.run;
  w.deps.run = async (command, signal) => {
    if (command === 'retire') {
      assert.equal(w.data.state!.pending!.phase, 'local');
      assert.equal(w.data.state!.pending!.op, 'retire');
    }
    return original(command, signal);
  };
  assert.equal((await runMaintenance({}, w.deps)).reason, 'retirement-published');
  assert.deepEqual(w.effects(), ['retire', 'push']);
  assert.equal(w.data.state!.previous, null);
  assert.equal(w.data.state!.current.createdAt, iso(BASE - DAY));
  assert.deepEqual(w.data.state!.published.kids, [B.kid]);
});

test('restart after local retirement reuses its remaining key and republishes without another mutation', async () => {
  const w = world(overlap()); w.data.now += DAY;
  const original = w.deps.run;
  let once = true;
  w.deps.run = async (command, signal) => {
    const output = await original(command, signal);
    if (command === 'retire' && once) { once = false; throw new Error('synthetic crash'); }
    return output;
  };
  assert.equal((await runMaintenance({}, w.deps)).status, 'failed');
  assert.deepEqual(ids(w.data.local), [B.kid]);
  assert.equal((await runMaintenance({}, w.deps)).reason, 'retirement-published');
  assert.deepEqual(w.effects(), ['retire', 'push']);
});

test('unpublished retirement remains pending and retries the same single-key set', async () => {
  const w = world(overlap()); w.data.now += DAY; w.data.published = false;
  assert.equal((await runMaintenance({}, w.deps)).reason, 'publication-pending');
  assert.equal(w.data.state!.previous!.kid, A.kid);
  assert.deepEqual(w.data.state!.pending!.after, [B.kid]);
  w.data.published = true;
  assert.equal((await runMaintenance({}, w.deps)).reason, 'retirement-published');
  assert.deepEqual(w.effects(), ['retire', 'push', 'push']);
});

test('unexpected local or published keys and unexpected directory order stop before any write', async () => {
  for (const kind of ['local', 'remote', 'order'] as const) {
    const w = world(kind === 'order' ? overlap() : single());
    if (kind === 'local') w.data.local = [C];
    if (kind === 'remote') w.data.remote = [C];
    if (kind === 'order') w.data.remote = [A, B];
    const result = await runMaintenance({}, w.deps);
    assert.equal(result.reason, kind === 'local' ? 'local-key-drift' : 'remote-key-drift');
    assert.deepEqual(w.effects(), []);
    assert.equal(w.data.saves.length, 0);
  }
});

test('a key changed during a directory read is never overwritten by rotation', async () => {
  const w = world(); const fetch = w.deps.fetch;
  w.deps.fetch = async (url, options) => {
    const response = await fetch(url, options);
    if (w.data.requests === 2) w.data.local = [C];
    return response;
  };
  assert.equal((await runMaintenance({}, w.deps)).reason, 'local-key-drift');
  assert.deepEqual(w.effects(), []);
});

test('pending publication refuses new local or remote keys instead of overwriting a vendor change', async () => {
  for (const which of ['local', 'remote'] as const) {
    const w = world(); w.data.published = false;
    assert.equal((await runMaintenance({}, w.deps)).reason, 'publication-pending');
    w.data[which] = [C];
    const before = [...w.effects()];
    assert.equal((await runMaintenance({}, w.deps)).reason, `${which}-key-drift`);
    assert.deepEqual(w.effects(), before);
  }
});

test('state rejects extra fields, invented key history, future clocks and early pending actions', () => {
  const corruptions: Array<(s: MaintenanceState) => unknown> = [
    (s) => ({ ...s, credential: 'SECRET' }), (s) => ({ ...s, current: { ...s.current, x: A.x } }),
    (s) => ({ ...s, published: { ...s.published, kids: [C.kid] } }),
    (s) => ({ ...s, published: { ...s.published, confirmedAt: iso(BASE + 1) } }),
    (s) => ({ ...s, current: { ...s.current, createdAt: '2026-12-16' } }),
    (s) => ({ ...s, pending: { op: 'rotate', phase: 'local', before: [A.kid], after: null, startedAt: iso(BASE - 1) } }),
    (s) => ({ ...s, pending: { op: 'retire', phase: 'local', before: [A.kid], after: null, startedAt: iso(BASE) } }),
    (s) => ({ ...s, pending: { op: 'rotate', phase: 'publish', before: [A.kid], after: [C.kid], startedAt: iso(BASE) } }),
  ];
  for (const corrupt of corruptions) assert.throws(() => validateState(corrupt(single()), BASE));
  const early = overlap();
  early.pending = { op: 'retire', phase: 'local', before: [B.kid, A.kid], after: null, startedAt: iso(BASE) };
  assert.throws(() => validateState(early, BASE), /state-invalid/);
});

test('private errors from the runner, fetcher, state or lock never reach reports', async () => {
  for (const failure of ['run', 'fetch', 'load', 'acquire'] as const) {
    const w = world();
    Object.assign(w.deps, { [failure]: async () => { throw new Error('SECRET d=private-key vendor-response'); } });
    const result = await runMaintenance({}, w.deps);
    assert.equal(result.status, 'failed');
    assert.doesNotMatch(JSON.stringify(result), /SECRET|private-key|vendor-response/);
    assert.deepEqual(Object.keys(result).sort(), ['reason', 'status']);
    assert.equal(w.data.releases, failure === 'acquire' ? 0 : 1);
  }
});

test('local public output and directory require matching fingerprints and only the existing public format', async () => {
  assert.deepEqual(await parseLocalPublic(publicText([B, A])), [B, A]);
  assert.deepEqual(await parseDirectory(directory([B, A])), [B, A]);
  for (const text of ['', publicText([A, A]), publicText([A, B, C]), publicText([A]).replace(A.kid, B.kid),
    publicText([A]).replace('signs', 'listed'), 'SECRET\n' + publicText([A]), 'x'.repeat(LIMITS.publicBytes + 1)]) {
    await assert.rejects(parseLocalPublic(text), /local-public-invalid/);
  }
  for (const value of [null, { keys: [] }, directory([A, A]), directory([A, B, C]),
    { ...directory([A]), credential: 'SECRET' }, { keys: [{ ...directory([A]).keys[0], d: 'SECRET' }] },
    { keys: [{ ...directory([A]).keys[0], kid: B.kid }] }, { keys: [{ ...directory([A]).keys[0], use: 'enc' }] }]) {
    await assert.rejects(parseDirectory(value), /directory-invalid/);
  }
});

test('directory bodies are bounded by declared and actual size and invalid UTF-8 is rejected', async () => {
  const cases = [
    () => new Response('{}', { headers: { 'content-length': String(LIMITS.directoryBytes + 1) } }),
    () => new Response('x'.repeat(LIMITS.directoryBytes + 1)),
    () => new Response(new Uint8Array([0xff, 0xfe])),
    () => json({ keys: [{ ...directory([A]).keys[0], d: 'SECRET' }] }),
  ];
  for (const response of cases) {
    const w = world(); w.deps.fetch = async () => response();
    assert.equal((await runMaintenance({}, w.deps)).reason, 'directory-invalid');
    assert.deepEqual(w.effects(), []);
  }
});

test('redirects, bad statuses and network failures never reach a helper or another destination', async () => {
  for (const status of [301, 302, 403, 429, 500]) {
    const w = world(); const calls: string[] = [];
    w.deps.fetch = async (url) => { calls.push(url); return new Response(null, { status, headers: { location: 'https://elsewhere.invalid/SECRET' } }); };
    assert.equal((await runMaintenance({}, w.deps)).reason, 'directory-unavailable');
    assert.deepEqual(calls, [DIRECTORY_URL]); assert.deepEqual(w.effects(), []);
  }
});

test('a stalled request or body obeys the finite run deadline, even if stream cancellation stalls', async () => {
  for (const kind of ['request', 'body', 'runner'] as const) {
    const w = world();
    if (kind === 'request') w.deps.fetch = async () => new Promise(() => {});
    if (kind === 'body') w.deps.fetch = async () => new Response(new ReadableStream({ pull: () => new Promise(() => {}), cancel: () => new Promise(() => {}) }));
    if (kind === 'runner') w.deps.run = async () => new Promise(() => {});
    const started = Date.now();
    assert.equal((await runMaintenance({ maxRunMs: 15 }, w.deps)).reason, 'run-deadline');
    assert.ok(Date.now() - started < 2000);
    assert.equal(w.data.releases, 1);
    assert.equal(w.data.saves.length, 0);
  }
});

test('explicit cancellation and invalid run bounds have no effects', async () => {
  const controller = new AbortController(); controller.abort();
  const w = world();
  assert.equal((await runMaintenance({ signal: controller.signal }, w.deps)).reason, 'cancelled');
  assert.equal(w.data.acquires, 0);
  for (const maxRunMs of [0, -1, 0.5, LIMITS.runMs + 1, Infinity]) {
    assert.equal((await runMaintenance({ maxRunMs }, w.deps)).reason, 'options-invalid');
  }
});

test('native HTTPS transport is pinned to the own directory and hybrid TLS 1.3, with no redirect or credential path', async () => {
  const original = https.request;
  let seen: any;
  https.request = ((url: URL, options: unknown, done: (response: Readable) => void) => {
    seen = { url: String(url), options };
    const request = new EventEmitter() as EventEmitter & { end(): void };
    request.end = () => {
      const response = Readable.from([Buffer.from(JSON.stringify(directory([A])))]) as Readable & { statusCode: number; headers: Record<string, string> };
      response.statusCode = 200; response.headers = { 'content-type': 'application/http-message-signatures-directory+json' };
      done(response);
    };
    return request;
  }) as typeof https.request;
  try {
    assert.deepEqual(TLS_OPTIONS, { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ecdhCurve: 'X25519MLKEM768' });
    const response = await publicDirectoryFetch();
    assert.deepEqual(await response.json(), directory([A]));
    assert.equal(seen.url, DIRECTORY_URL);
    assert.deepEqual(Object.fromEntries(Object.keys(TLS_OPTIONS).map((key) => [key, seen.options[key]])), TLS_OPTIONS);
    assert.equal(seen.options.agent, false);
    assert.equal(seen.options.headers['user-agent'], 'ShortstopBot/0.1 (+https://shortstop.sh/bot)');
    assert.equal(seen.options.headers.authorization, undefined);
    for (const url of ['http://shortstop.sh/', 'https://shortstop.sh/elsewhere', `${DIRECTORY_URL}?key=SECRET`, 'https://elsewhere.invalid/']) {
      seen = null;
      await assert.rejects(publicDirectoryFetch(url), /directory-destination-invalid/);
      assert.equal(seen, null);
    }
  } finally { https.request = original; }
});

test('a refused native response is destroyed immediately instead of draining an unbounded body', async () => {
  const original = https.request;
  let destroyed = false, resumed = false;
  https.request = ((_url: URL, _options: unknown, done: (response: unknown) => void) => {
    const request = new EventEmitter() as EventEmitter & { end(): void };
    request.end = () => done({ statusCode: 302, destroy: () => { destroyed = true; }, resume: () => { resumed = true; } });
    return request;
  }) as typeof https.request;
  try {
    assert.equal((await publicDirectoryFetch()).status, 302);
    assert.equal(destroyed, true);
    assert.equal(resumed, false);
  } finally { https.request = original; }
});

test('private state is atomic, size-bounded, public-only and mode 600; symlinks and permissive files are rejected', async () => {
  const f = await fixture();
  try {
    const file = join(f.folder, 'synthetic-state.json'); const store = createStateStore(file);
    assert.equal(await store.load(), null);
    await store.save(single());
    assert.deepEqual(await store.load(), single());
    assert.equal((await lstat(file)).mode & 0o777, 0o600);
    assert.equal((await lstat(f.folder)).mode & 0o777, 0o700);
    assert.deepEqual(await readdir(f.folder), ['synthetic-state.json']);
    assert.doesNotMatch(await readFile(file, 'utf8'), /"d"|"x"|PRIVATE|SECRET/);
    const env = join(f.folder, '.env');
    await writeFile(env, 'BOT_SIGNING_JWK=synthetic-private-fixture-only\n', { mode: 0o600 });
    await assertPrivateFile(env);
    await chmod(env, 0o644);
    await assert.rejects(assertPrivateFile(env), /private-file-invalid/);
    await chmod(env, 0o600);
    const link = join(f.folder, 'link'); await symlink(env, link);
    await assert.rejects(assertPrivateFile(link), /private-file-invalid/);
    await chmod(file, 0o644);
    await assert.rejects(store.load(), /state-invalid/);
    await chmod(file, 0o600);
    await writeFile(file, 'x'.repeat(LIMITS.stateBytes + 1));
    await assert.rejects(store.load(), /state-invalid/);
    await writeFile(file, 'null');
    await assert.rejects(store.load(), /state-invalid/);
  } finally { await f.cleanup(); }
});

test('a kernel fd lock serializes runs and stale lock-file contents never cause PID killing or deletion', async () => {
  const f = await fixture(); let release: (() => Promise<void>) | undefined;
  try {
    const file = join(f.folder, 'synthetic.lock');
    await writeFile(file, 'synthetic stale pid=1\n', { mode: 0o600 });
    release = await acquireFileLock(file);
    await assert.rejects(acquireFileLock(file), /run-locked/);
    await release(); release = undefined;
    const next = await acquireFileLock(file); await next();
    assert.equal(await readFile(file, 'utf8'), 'synthetic stale pid=1\n');
    assert.equal((await lstat(file)).mode & 0o777, 0o600);
  } finally { await release?.(); await f.cleanup(); }
});

test('a bounded helper retains the shared lock if its wrapper releases its fd early', async () => {
  const f = await fixture(); let release: (() => Promise<void>) | undefined;
  try {
    const file = join(f.folder, 'synthetic.lock');
    const held = await acquireFileLock(file); release = held;
    const ready = join(f.folder, 'ready');
    const helper = spawnBounded(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], "ready"); setTimeout(() => {}, 500);', ready],
      { timeoutMs: 2000, fd: held.fd });
    for (let i = 0; i < 100; i++) {
      if (await lstat(ready).then(() => true, () => false)) break;
      await new Promise((done) => setTimeout(done, 10));
    }
    assert.equal(await readFile(ready, 'utf8'), 'ready');
    await held(); release = undefined;
    await assert.rejects(acquireFileLock(file), /run-locked/);
    await helper;
    const next = await acquireFileLock(file); await next();
  } finally { await release?.(); await f.cleanup(); }
});

test('helper execution is finite, limits output, masks stderr and stops its owned child process group', async () => {
  assert.equal(await spawnBounded(process.execPath, ['-e', 'process.stdout.write("public-only")'], { timeoutMs: 2000 }), 'public-only');
  await assert.rejects(spawnBounded(process.execPath, ['-e', 'process.stderr.write("SECRET"); process.exit(1)'], { timeoutMs: 2000 }), /^Error: helper-failed$/);
  await assert.rejects(spawnBounded(process.execPath, ['-e', 'process.stdout.write("x".repeat(20000))'], { timeoutMs: 2000 }), /helper-failed/);
  const f = await fixture();
  try {
    const pidFile = join(f.folder, 'owned-child.pid');
    const code = 'const c=require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>process.exit(0),4000); setInterval(()=>{},1000)"],{stdio:"ignore"}); require("node:fs").writeFileSync(process.argv[1],String(c.pid)); setTimeout(()=>process.exit(0),4000); setInterval(()=>{},1000);';
    const started = Date.now();
    await assert.rejects(spawnBounded(process.execPath, ['-e', code, pidFile], { timeoutMs: 150 }), /helper-failed/);
    assert.ok(Date.now() - started < 3000);
    const ownPid = Number(await readFile(pidFile, 'utf8'));
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) {
      try { process.kill(ownPid, 0); } catch { alive = false; }
      if (alive) await new Promise((done) => setTimeout(done, 10));
    }
    assert.equal(alive, false, 'only the spawned helper descendant is checked');
  } finally { await f.cleanup(); }
});

test('a successful supervisor also cleans up a descendant holding inherited output pipes open', async () => {
  const f = await fixture();
  try {
    const pidFile = join(f.folder, 'owned-child.pid');
    const code = 'const c=require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>process.exit(0),4000); setInterval(()=>{},1000)"],{stdio:["ignore",1,2]}); require("node:fs").writeFileSync(process.argv[1],String(c.pid)); c.unref();';
    const started = Date.now();
    await spawnBounded(process.execPath, ['-e', code, pidFile], { timeoutMs: 2000 });
    assert.ok(Date.now() - started < 1500);
    const ownPid = Number(await readFile(pidFile, 'utf8'));
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) {
      try { process.kill(ownPid, 0); } catch { alive = false; }
      if (alive) await new Promise((done) => setTimeout(done, 10));
    }
    assert.equal(alive, false);
  } finally { await f.cleanup(); }
});

test('only a fixed check or explicit known-age init is accepted by the CLI', () => {
  assert.deepEqual(cliOptions([]), { mode: 'check' });
  assert.deepEqual(cliOptions(['check']), { mode: 'check' });
  assert.deepEqual(cliOptions(['init', '--created-at', iso(BASE)]), { mode: 'init', createdAt: iso(BASE) });
  for (const args of [['rotate'], ['retire'], ['init'], ['--url', 'https://elsewhere.invalid'], ['check', '--env', '/unrelated'],
    ['init', '--created-at', '2026-12-16T00:33Z']]) assert.throws(() => cliOptions(args), /options-invalid/);
});
