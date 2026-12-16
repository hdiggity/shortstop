#!/usr/bin/env node
// Finite, resumable maintenance around the existing key helpers. State holds public fingerprints only.
import https from 'node:https';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { thumbprint } from '../worker/src/sign.ts';
import { acquireMaintenanceLock as acquireFileLock, assertPrivateFile, MaintenanceLockError } from './maintenance-lock.mjs';
export { acquireFileLock, assertPrivateFile };

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const STATE_FILE = join(ROOT, 'wip', 'maintenance', 'botkey-state.json');
export const DIRECTORY_URL = 'https://shortstop.sh/.well-known/http-message-signatures-directory';
const ENV_FILE = join(ROOT, '.env');
const TIMEOUT = '/opt/homebrew/bin/gtimeout';
const DAY = 86_400_000;
export const LIMITS = Object.freeze({ rotateMs: 89 * DAY, overlapMs: DAY, runMs: 300_000, childMs: 90_000,
  requestMs: 15_000, publicBytes: 16_384, directoryBytes: 16_384, stateBytes: 8192 });
export const TLS_OPTIONS = Object.freeze({ minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ecdhCurve: 'X25519MLKEM768' });
const KID = /^[A-Za-z0-9_-]{43}$/;
const CODES = new Set(['local-public-invalid', 'directory-invalid', 'state-invalid', 'clock-invalid', 'cancelled',
  'directory-destination-invalid', 'directory-unavailable', 'directory-timeout', 'state-save-failed', 'options-invalid',
  'already-initialized', 'initial-history-required', 'remote-key-drift', 'initialization-required', 'local-key-drift',
  'private-file-invalid', 'run-locked', 'lock-failed', 'helper-failed', 'helper-command-invalid']);
const object = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const iso = (ms) => new Date(ms).toISOString();
class MaintenanceError extends Error { constructor(code) { super(code); this.code = code; } }
const fail = (code) => { throw new MaintenanceError(code); };
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const timestamp = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value)) && iso(Date.parse(value)) === value;
const ids = (keys) => keys.map((key) => key.kid);
const stableIds = (state) => [state.current.kid, ...(state.previous ? [state.previous.kid] : [])];

export async function parseLocalPublic(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > LIMITS.publicBytes) fail('local-public-invalid');
  const lines = text.trim().split('\n');
  if (lines.length < 1 || lines.length > 2) fail('local-public-invalid');
  const keys = [];
  for (const [i, line] of lines.entries()) {
    const got = /^(signs|listed) +x=([A-Za-z0-9_-]{43}) kid=([A-Za-z0-9_-]{43})$/.exec(line);
    if (!got || got[1] !== (i === 0 ? 'signs' : 'listed') || got[3] !== await thumbprint(got[2])) fail('local-public-invalid');
    keys.push({ x: got[2], kid: got[3] });
  }
  if (new Set(ids(keys)).size !== keys.length) fail('local-public-invalid');
  return keys;
}

export async function parseDirectory(value) {
  if (!exact(value, ['keys']) || !Array.isArray(value.keys) || value.keys.length < 1 || value.keys.length > 2) fail('directory-invalid');
  const keys = [];
  for (const key of value.keys) {
    if (!exact(key, ['kty', 'crv', 'kid', 'x', 'use']) || key.kty !== 'OKP' || key.crv !== 'Ed25519' || key.use !== 'sig' ||
        typeof key.x !== 'string' || !KID.test(key.x) || typeof key.kid !== 'string' || !KID.test(key.kid) ||
        key.kid !== await thumbprint(key.x)) fail('directory-invalid');
    keys.push({ kid: key.kid, x: key.x });
  }
  if (new Set(ids(keys)).size !== keys.length) fail('directory-invalid');
  return keys;
}

export function validateState(state, now) {
  if (!exact(state, ['version', 'current', 'previous', 'published', 'pending']) || state.version !== 1) fail('state-invalid');
  const key = (value) => exact(value, ['kid', 'createdAt']) && typeof value.kid === 'string' && KID.test(value.kid) && timestamp(value.createdAt);
  if (!key(state.current) || (state.previous !== null && !key(state.previous)) ||
      !exact(state.published, ['kids', 'confirmedAt']) || !timestamp(state.published.confirmedAt) ||
      !same(state.published.kids, stableIds(state)) || (state.previous &&
      (state.previous.kid === state.current.kid || Date.parse(state.previous.createdAt) > Date.parse(state.current.createdAt)))) fail('state-invalid');
  if (Date.parse(state.current.createdAt) > Date.parse(state.published.confirmedAt) || Date.parse(state.published.confirmedAt) > now) fail('clock-invalid');
  const pending = state.pending;
  if (pending !== null) {
    if (!exact(pending, ['op', 'phase', 'before', 'after', 'startedAt']) || !['rotate', 'retire'].includes(pending.op) ||
        !['local', 'publish'].includes(pending.phase) || !timestamp(pending.startedAt) || !same(pending.before, stableIds(state)) ||
        Date.parse(pending.startedAt) < Date.parse(state.published.confirmedAt) || Date.parse(pending.startedAt) > now) fail('state-invalid');
    if ((pending.op === 'rotate' && (state.previous !== null || Date.parse(pending.startedAt) < Date.parse(state.current.createdAt) + LIMITS.rotateMs)) || (pending.op === 'retire' &&
        (!state.previous || Date.parse(pending.startedAt) < Date.parse(state.published.confirmedAt) + LIMITS.overlapMs))) fail('state-invalid');
    if (pending.phase === 'local' ? pending.after !== null : !afterShape(pending, pending.after)) fail('state-invalid');
  }
  return state;
}

function afterShape(pending, after) {
  return Array.isArray(after) && after.every((kid) => typeof kid === 'string' && KID.test(kid)) &&
    (pending.op === 'rotate' ? after.length === 2 && after[1] === pending.before[0] && after[0] !== after[1] :
      same(after, pending.before.slice(0, 1)));
}

function aborted(signal) { if (signal.aborted) fail('cancelled'); }
function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(new MaintenanceError('cancelled'));
  return new Promise((done, reject) => {
    const abort = () => reject(new MaintenanceError('cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(done, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Native HTTPS has one destination, no credentials, no redirects and only hybrid TLS 1.3. */
export function publicDirectoryFetch(input = DIRECTORY_URL, { signal } = {}) {
  if (String(input) !== DIRECTORY_URL) return Promise.reject(new MaintenanceError('directory-destination-invalid'));
  return new Promise((done, reject) => {
    const request = https.request(new URL(DIRECTORY_URL), { ...TLS_OPTIONS, signal, method: 'GET', agent: false, maxHeaderSize: 16_384,
      headers: { accept: 'application/http-message-signatures-directory+json', 'cache-control': 'no-cache', pragma: 'no-cache',
        'user-agent': 'ShortstopBot/0.1 (+https://shortstop.sh/bot)' } }, (response) => {
      const status = response.statusCode ?? 502;
      if (status !== 200) { response.destroy(); done(new Response(null, { status: status >= 200 && status <= 599 ? status : 502 })); return; }
      try { done(new Response(Readable.toWeb(response), { status, headers: {
        'content-type': String(response.headers['content-type'] ?? ''), 'content-length': String(response.headers['content-length'] ?? ''),
      } })); }
      catch { response.destroy(); reject(new MaintenanceError('directory-invalid')); }
    });
    request.once('error', () => reject(new MaintenanceError('directory-unavailable')));
    request.end();
  });
}

async function remoteKeys(deps, runSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LIMITS.requestMs);
  const signal = AbortSignal.any([runSignal, controller.signal]);
  let reader, body;
  try {
    const response = await abortable(deps.fetch(DIRECTORY_URL, { signal }), signal);
    body = response.body;
    if (response.status !== 200) fail('directory-unavailable');
    if (!response.body || Number(response.headers.get('content-length')) > LIMITS.directoryBytes) fail('directory-invalid');
    reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0, text = '';
    for (;;) {
      const { value, done } = await abortable(reader.read(), signal);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > LIMITS.directoryBytes) fail('directory-invalid');
      try { text += decoder.decode(value, { stream: true }); } catch { fail('directory-invalid'); }
    }
    let value;
    try { value = JSON.parse(text + decoder.decode()); } catch { fail('directory-invalid'); }
    return ids(await parseDirectory(value));
  } catch (error) {
    if (runSignal.aborted) fail('cancelled');
    if (controller.signal.aborted) fail('directory-timeout');
    if (error instanceof MaintenanceError) throw error;
    fail('directory-unavailable');
  } finally {
    clearTimeout(timer);
    // Cancellation itself may be supplied by a stalled remote stream. Never await it past the deadline.
    if (reader) reader.cancel().catch(() => {});
    else if (body) body.cancel().catch(() => {});
  }
}

/** All effects are injected in tests. Imports neither read a key nor start a process or request. */
export async function runMaintenance(options = {}, injected = {}) {
  const maxRunMs = options.maxRunMs ?? LIMITS.runMs;
  if (!Number.isSafeInteger(maxRunMs) || maxRunMs < 1 || maxRunMs > LIMITS.runMs) return { status: 'failed', reason: 'options-invalid' };
  const store = createStateStore();
  let helperFd;
  const deps = { now: Date.now, load: store.load, save: store.save, run: (command, signal) => runHelper(command, signal, helperFd), fetch: publicDirectoryFetch,
    acquire: (signal) => acquireFileLock(`${STATE_FILE}.lock`, signal), ...injected };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), maxRunMs);
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  let release;
  const active = new Set();
  const run = async (command) => {
    const work = Promise.resolve().then(() => deps.run(command, signal));
    active.add(work);
    work.finally(() => active.delete(work)).catch(() => {});
    return abortable(work, signal);
  };
  const save = async (state) => {
    aborted(signal);
    try { await deps.save(structuredClone(state)); } catch { fail('state-save-failed'); }
  };
  const local = async () => {
    aborted(signal);
    return ids(await parseLocalPublic(await run('public')));
  };
  const effect = async (command) => { aborted(signal); await run(command); aborted(signal); };
  try {
    if (!['check', 'init'].includes(options.mode ?? 'check') ||
        ((options.mode ?? 'check') === 'init' ? !timestamp(options.createdAt) : options.createdAt !== undefined)) fail('options-invalid');
    if (options.mode === 'init' && Date.parse(options.createdAt) > deps.now()) fail('clock-invalid');
    if (!Number.isSafeInteger(deps.now())) fail('clock-invalid');
    aborted(signal);
    release = await deps.acquire(signal);
    helperFd = release.fd;
    let state = await deps.load();
    if (options.mode === 'init') {
      if (state !== null) fail('already-initialized');
      const keys = await local();
      if (keys.length !== 1) fail('initial-history-required');
      if (!same(await remoteKeys(deps, signal), keys)) fail('remote-key-drift');
      state = { version: 1, current: { kid: keys[0], createdAt: options.createdAt }, previous: null,
        published: { kids: keys, confirmedAt: iso(deps.now()) }, pending: null };
      await save(state);
      return { status: 'ok', reason: 'initialized' };
    }
    if (state === null) fail('initialization-required');
    validateState(state, deps.now());
    if (!state.pending) {
      if (!same(await local(), stableIds(state))) fail('local-key-drift');
      if (!same(await remoteKeys(deps, signal), state.published.kids)) fail('remote-key-drift');
      const op = state.previous ? (deps.now() >= Date.parse(state.published.confirmedAt) + LIMITS.overlapMs ? 'retire' : null) :
        (deps.now() >= Date.parse(state.current.createdAt) + LIMITS.rotateMs ? 'rotate' : null);
      if (!op) return { status: 'ok', reason: state.previous ? 'overlap-active' : 'not-due' };
      state.pending = { op, phase: 'local', before: stableIds(state), after: null, startedAt: iso(deps.now()) };
      await save(state); // durable before a helper can change .env
    }
    const pending = state.pending;
    let keys = await local();
    const remote = await remoteKeys(deps, signal);
    if (pending.phase === 'local') {
      if (!same(remote, pending.before) && !(afterShape(pending, keys) && same(remote, keys))) fail('remote-key-drift');
      if (same(keys, pending.before)) {
        keys = await local(); // a slow directory read is not permission to overwrite a key changed meanwhile
        if (same(keys, pending.before)) { await effect(pending.op); keys = await local(); }
      }
      if (!afterShape(pending, keys)) fail('local-key-drift');
      pending.after = keys;
      pending.phase = 'publish';
      await save(state);
    }
    if (!same(keys, pending.after)) fail('local-key-drift');
    if (!same(remote, pending.before) && !same(remote, pending.after)) fail('remote-key-drift');
    let published = remote;
    if (!same(published, pending.after)) {
      if (!same(await local(), pending.after)) fail('local-key-drift');
      await effect('push');
      published = await remoteKeys(deps, signal);
      if (!same(published, pending.after)) {
        if (!same(published, pending.before)) fail('remote-key-drift');
        return { status: 'pending', reason: 'publication-pending' };
      }
    }
    if (!same(await local(), pending.after)) fail('local-key-drift');
    if (pending.op === 'rotate') {
      state.previous = state.current;
      state.current = { kid: pending.after[0], createdAt: pending.startedAt }; // earliest known creation, never first-seen age
    } else state.previous = null;
    state.published = { kids: pending.after, confirmedAt: iso(deps.now()) };
    state.pending = null;
    await save(state); // only this verified read starts the old key's 24-hour overlap
    return { status: 'ok', reason: pending.op === 'rotate' ? 'rotation-published' : 'retirement-published' };
  } catch (error) {
    const safe = error instanceof MaintenanceError || error instanceof MaintenanceLockError;
    return { status: safe && error.code === 'run-locked' ? 'locked' : 'failed',
      reason: controller.signal.aborted ? 'run-deadline' : signal.aborted ? 'cancelled' : safe && CODES.has(error.code) ? error.code : 'maintenance-failed' };
  } finally {
    clearTimeout(timer);
    if (active.size) {
      let cleanupTimer;
      try { await Promise.race([Promise.allSettled([...active]), new Promise((done) => { cleanupTimer = setTimeout(done, 1500); })]); }
      finally { clearTimeout(cleanupTimer); }
    }
    try { await release?.(); } catch {}
  }
}

export function createStateStore(file = STATE_FILE) {
  return {
    async load() {
      let handle;
      try {
        await assertPrivateFile(file);
        handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
        if ((await handle.stat()).size > LIMITS.stateBytes) fail('state-invalid');
        const state = JSON.parse(await handle.readFile('utf8'));
        if (state === null) fail('state-invalid');
        return state;
      } catch (error) { if (error.code === 'ENOENT') return null; fail('state-invalid'); }
      finally { await handle?.close(); }
    },
    async save(state) {
      const dir = dirname(file);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
      const temporary = `${file}.${randomUUID()}.partial`;
      let handle;
      try {
        handle = await open(temporary, 'wx', 0o600);
        await handle.writeFile(`${JSON.stringify(state)}\n`);
        await handle.sync();
        await handle.close(); handle = undefined;
        await rename(temporary, file);
        const folder = await open(dir, 'r');
        try { await folder.sync(); } finally { await folder.close(); }
      } finally { await handle?.close(); await unlink(temporary).catch(() => {}); }
    },
  };
}

/** External gtimeout survives this process dying; signals also terminate only this child's owned process group. */
export function spawnBounded(command, args, { signal, timeoutMs = LIMITS.childMs, fd } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > LIMITS.childMs) return Promise.reject(new MaintenanceError('helper-failed'));
  return new Promise((done, reject) => {
    if (signal?.aborted) { reject(new MaintenanceError('cancelled')); return; }
    const child = spawn(TIMEOUT, ['--signal=TERM', '--kill-after=1s', `${timeoutMs / 1000}s`, command, ...args], {
      cwd: ROOT, detached: true, stdio: ['ignore', 'pipe', 'pipe', ...(fd === undefined ? [] : [fd])],
    });
    let text = '', bytes = 0, stopped = false, killer;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGTERM'); } catch {}
        killer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 1000);
      }
    };
    const abort = () => stop();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) stop();
    child.stdout.on('data', (chunk) => { bytes += chunk.length; if (bytes > LIMITS.publicBytes) stop(); else text += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { bytes += chunk.length; if (bytes > LIMITS.publicBytes) stop(); });
    child.once('exit', () => {
      // Close descendants' inherited pipes as soon as the supervisor exits, before waiting for stdio close.
      if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
    });
    child.once('error', () => { signal?.removeEventListener('abort', abort); clearTimeout(killer); reject(new MaintenanceError('helper-failed')); });
    child.once('close', (code) => {
      // A helper may have left a quiet descendant behind. Only this freshly owned process group is stopped.
      if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
      signal?.removeEventListener('abort', abort); clearTimeout(killer);
      if (code === 75) reject(new MaintenanceError('run-locked'));
      else if (code !== 0 || stopped) reject(new MaintenanceError(signal?.aborted ? 'cancelled' : 'helper-failed'));
      else done(text);
    });
  });
}

export async function runHelper(command, signal, fd) {
  if (!['public', 'rotate', 'retire', 'push'].includes(command)) fail('helper-command-invalid');
  await assertPrivateFile(ENV_FILE);
  // The timeout supervisor retains the lock even if this wrapper dies while a helper is finishing.
  const text = command === 'push' ? await spawnBounded('/bin/sh', [join(ROOT, 'scripts', 'secret.sh'), 'push', 'BOT_SIGNING_JWK'], { signal, fd }) :
    await spawnBounded(process.execPath, [join(ROOT, 'scripts', 'botkey.mjs'), command, ENV_FILE], { signal, fd });
  await assertPrivateFile(ENV_FILE);
  return command === 'public' ? text : '';
}

export function cliOptions(args) {
  if (args.length === 0 || same(args, ['check'])) return { mode: 'check' };
  if (args.length === 3 && args[0] === 'init' && args[1] === '--created-at' && timestamp(args[2])) return { mode: 'init', createdAt: args[2] };
  fail('options-invalid');
}

export async function main(args = process.argv.slice(2)) {
  process.umask(0o077);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  try {
    const result = await runMaintenance({ ...cliOptions(args), signal: controller.signal });
    console.log(JSON.stringify(result)); // fixed status/reason only, never a child message or a key
    return result.status === 'ok' || result.status === 'locked' ? 0 : 1;
  } catch { console.error('{"status":"failed","reason":"options-invalid"}'); return 1; }
  finally { process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
