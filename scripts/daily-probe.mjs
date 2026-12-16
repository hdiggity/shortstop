#!/usr/bin/env node
// Report-only daily maintenance. Source reads go exclusively through the public API and its Reader policies.
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { acquireMaintenanceLock, MaintenanceLockError } from './maintenance-lock.mjs';
import { builtUrlOk, callUrl, paramValue } from '../worker/src/reader/rules.ts';
import { hostTakesValue } from '../worker/src/registry.ts';

export const ORIGIN = 'https://shortstop.sh';
export const REGISTRY_URL = `${ORIGIN}/data/registry.json`;
export const LIMITS = Object.freeze({ spacingMs: 22_500, requestMs: 15_000, runMs: 14_400_000,
  registryBytes: 2_097_152, replyBytes: 131_072, sources: 2048, endpoints: 64 });
export const TLS_OPTIONS = Object.freeze({ minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ecdhCurve: 'X25519MLKEM768' });
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const REPORT_DIR = join(ROOT, 'wip', 'maintenance');
const SOURCE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const ENDPOINT = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PARAM = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const FORMATS = new Set(['json', 'geojson', 'html', 'xml', 'rss', 'atom', 'csv', 'text']);
const object = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const iso = (time) => new Date(time).toISOString();
class ProbeError extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

/** Registry strings can select only a listed API route. They never become a network destination or log prose. */
export function planRegistry(registry, only = []) {
  if (!object(registry) || !Array.isArray(registry.sources) || registry.sources.length > LIMITS.sources) throw new ProbeError('invalid-registry');
  if (!Array.isArray(only) || only.some((id) => !SOURCE.test(id))) throw new ProbeError('invalid-selection');
  const wanted = new Set(only);
  const seen = new Set();
  const planned = registry.sources.map((source, i) => {
    const id = object(source) && typeof source.id === 'string' && SOURCE.test(source.id) ? source.id : `invalid-source-${i}`;
    const skip = (reason, ignored = []) => ({ id, status: 'skipped', reason, ...(ignored.length ? { ignored } : {}) });
    if (!object(source) || !SOURCE.test(source.id ?? '')) return skip('invalid-source');
    if (seen.has(id)) return skip('duplicate-source');
    seen.add(id);
    if (wanted.size && !wanted.has(id)) return skip('not-selected');
    if (source.status !== 'verified') return skip(['blocked', 'candidate', 'dead', 'needs-key'].includes(source.status) ? `source-${source.status}` : 'source-not-verified');
    if (source.auth !== 'none' || !Array.isArray(source.env) || source.env.length !== 0) return skip('source-keyed');
    if (!Array.isArray(source.endpoints) || source.endpoints.length > LIMITS.endpoints) return skip('invalid-endpoints');
    const ignored = [];
    for (const [index, endpoint] of source.endpoints.entries()) {
      const name = object(endpoint) && typeof endpoint.name === 'string' && ENDPOINT.test(endpoint.name) ? endpoint.name : `invalid-endpoint-${index}`;
      const reason = endpointProblem(source, endpoint);
      if (!reason) return { id, endpoint: name, status: 'pending', reason: 'ready', ...(ignored.length ? { ignored } : {}) };
      ignored.push({ endpoint: name, reason });
    }
    return skip('no-buildable-endpoint', ignored);
  });
  for (const id of wanted) if (!seen.has(id)) planned.push({ id, status: 'skipped', reason: 'source-not-listed' });
  return planned;
}

function endpointProblem(source, endpoint) {
  if (!object(endpoint) || typeof endpoint.name !== 'string' || !ENDPOINT.test(endpoint.name) ||
      typeof endpoint.url !== 'string' || endpoint.url.length > 2048) return 'invalid-endpoint';
  if (endpoint.url.startsWith('wss:')) return 'endpoint-stream';
  if (!endpoint.url.startsWith('https://')) return 'endpoint-not-https';
  if (!FORMATS.has(endpoint.format)) return 'unsupported-format';
  if (!object(endpoint.params) || Object.keys(endpoint.params).length > 12) return 'untyped-parameters';
  if (hostTakesValue(endpoint.url)) return 'variable-host';
  for (const [name, param] of Object.entries(endpoint.params)) {
    if (!PARAM.test(name) || !object(param) || (param.values !== undefined && (!Array.isArray(param.values) || param.values.length > 256))) return 'invalid-parameter';
    if (!Object.hasOwn(param, 'default')) return 'required-parameter';
    if ((typeof param.default !== 'string' && typeof param.default !== 'number') || paramValue(param, param.default) === null) return 'invalid-default';
  }
  try {
    const built = callUrl(source, endpoint.name, {});
    if ('error' in built) return 'unbuildable-defaults';
    if (!builtUrlOk(built.url, endpoint.url)) return 'unsafe-built-address';
  } catch { return 'unbuildable-defaults'; }
  return null;
}

/** Node's native HTTPS client offers only a hybrid TLS group, follows no redirect, and sends no credentials. */
export function publicFetch(input, { signal } = {}) {
  const url = new URL(input);
  const allowed = url.origin === ORIGIN && !url.username && !url.password && !url.hash &&
    (url.href === REGISTRY_URL || (/^\/api\/source\/[a-z0-9][a-z0-9-]{1,63}\/[a-z0-9][a-z0-9_-]{0,63}$/.test(url.pathname) && url.search === '?max_chars=500'));
  if (!allowed) return Promise.reject(new ProbeError('invalid-destination'));
  return new Promise((resolveReply, reject) => {
    const request = httpsRequest(url, { ...TLS_OPTIONS, signal, method: 'GET', agent: false, maxHeaderSize: 16_384,
      headers: { accept: 'application/json', 'user-agent': 'ShortstopBot/0.1 (+https://shortstop.sh/bot)' } }, (response) => {
      try {
        const headers = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (Array.isArray(value)) for (const item of value) headers.append(name, item);
          else if (value !== undefined) headers.set(name, value);
        }
        const status = response.statusCode ?? 502;
        const empty = [204, 205, 304].includes(status);
        if (empty) response.resume();
        resolveReply(new Response(empty ? null : Readable.toWeb(response), { status, headers }));
      } catch {
        response.destroy();
        reject(new ProbeError('invalid-response'));
      }
    });
    request.once('error', reject);
    request.end();
  });
}

function aborted(signal) {
  if (signal.aborted) throw signal.reason ?? new ProbeError('cancelled');
}

function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new ProbeError('cancelled'));
  return new Promise((done, fail) => {
    const abort = () => fail(signal.reason ?? new ProbeError('cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(done, fail).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function sleep(ms, signal) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new ProbeError('cancelled'));
  return new Promise((done, fail) => {
    const abort = () => { clearTimeout(timer); fail(signal.reason ?? new ProbeError('cancelled')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); done(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function boundedJson(response, limit, signal) {
  if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); throw new ProbeError('response-too-large'); }
  if (!response.body) throw new ProbeError('invalid-response');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0, text = '';
  try {
    for (;;) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new ProbeError('response-too-large');
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    if (signal.aborted || error instanceof ProbeError) throw error;
    throw new ProbeError('invalid-response');
  } finally { await reader.cancel().catch(() => {}); }
}

async function jsonRequest(url, bytes, deps, runSignal) {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new ProbeError('request-timeout')), LIMITS.requestMs);
  timer.unref?.();
  const signal = AbortSignal.any([runSignal, timeout.signal]);
  try {
    const response = await abortable(deps.fetch(url, { signal, redirect: 'manual', credentials: 'omit' }), signal);
    if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); throw new ProbeError('redirect-refused'); }
    if (url !== REGISTRY_URL && [401, 403, 429, 451].includes(response.status)) {
      await response.body?.cancel();
      return { response, value: null }; // status and Retry-After suffice; never depend on a refusal page's text
    }
    const value = await boundedJson(response, bytes, signal);
    return { response, value };
  } finally { clearTimeout(timer); }
}

const reasonOf = (error) => error instanceof ProbeError ? error.reason :
  error instanceof MaintenanceLockError ? error.code : 'network-error';

function classify(response, body, item) {
  const code = object(body?.error) ? body.error.code : null;
  const known = new Set(['refused', 'busy', 'source-down', 'not-covered', 'bad-argument']);
  if (known.has(code)) return { status: code, reason: `api-${code}` };
  if (response.status === 429) return { status: 'busy', reason: 'api-busy' };
  if (response.status === 401 || response.status === 403 || response.status === 451) return { status: 'refused', reason: 'api-refused' };
  if (!response.ok) return { status: 'failed', reason: 'http-error' };
  if (!object(body) || body.type !== 'read' || body.source?.id !== item.id || body.endpoint !== item.endpoint ||
      typeof body.as_of !== 'string' || !Number.isFinite(Date.parse(body.as_of)) ||
      !Number.isFinite(body.cache_age_s) || body.cache_age_s < 0 || typeof body.stale !== 'boolean') return { status: 'failed', reason: 'invalid-response' };
  return { status: body.stale ? 'stale' : 'ok', reason: body.stale ? 'source-copy-stale' : 'read-accepted',
    asOf: iso(Date.parse(body.as_of)), ageS: body.cache_age_s };
}

function backoff(response, body, now) {
  const seconds = body?.error?.retry_after_s;
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(86400, Math.ceil(seconds)) * 1000;
  const raw = response.headers.get('retry-after');
  if (/^\d{1,5}$/.test(raw ?? '')) return Math.min(86400, Number(raw)) * 1000;
  const date = Date.parse(raw ?? '');
  return Number.isFinite(date) ? Math.max(0, Math.min(86400000, date - now)) : 0;
}

/** Every dependency that waits or reads the network is injectable; imports never start a probe. */
export async function runDailyProbe({ only = [], signal, maxRunMs = LIMITS.runMs } = {}, injected = {}) {
  if (!Number.isSafeInteger(maxRunMs) || maxRunMs < 1 || maxRunMs > LIMITS.runMs) throw new ProbeError('invalid-duration');
  const deps = { fetch: publicFetch, now: Date.now, sleep, progress: async () => {}, ...injected };
  const start = deps.now();
  const deadline = start + maxRunMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new ProbeError('run-deadline')), maxRunMs);
  timer.unref?.();
  const runSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const report = { version: 1, status: 'running', reason: 'in-progress', startedAt: iso(start), updatedAt: iso(start),
    finishedAt: null, registryAt: null, registryBuilt: null, results: [], counts: {} };
  const update = async () => {
    report.updatedAt = iso(deps.now());
    report.counts = Object.fromEntries([...new Set(report.results.map((r) => r.status))].map((status) => [status, report.results.filter((r) => r.status === status).length]));
    await deps.progress(structuredClone(report));
  };
  const stop = (why) => {
    const deadlineReached = why === 'run-deadline';
    report.status = deadlineReached ? 'partial' : 'cancelled';
    report.reason = deadlineReached ? 'run-deadline' : 'cancelled';
    for (const item of report.results) if (item.status === 'pending') Object.assign(item, { status: deadlineReached ? 'deferred' : 'cancelled', reason: report.reason });
  };
  try {
    await update();
    aborted(runSignal);
    const { response, value } = await jsonRequest(REGISTRY_URL, LIMITS.registryBytes, deps, runSignal);
    if (!response.ok) throw new ProbeError('registry-http-error');
    report.registryAt = iso(deps.now());
    report.registryBuilt = typeof value?.built === 'string' && Number.isFinite(Date.parse(value.built)) ? iso(Date.parse(value.built)) : null;
    report.results = planRegistry(value, only);
    await update();
    let nextAt = deps.now();
    for (const item of report.results) {
      if (item.status !== 'pending') continue;
      if (deps.now() >= deadline || nextAt >= deadline) { stop('run-deadline'); break; }
      aborted(runSignal);
      if (nextAt > deps.now()) await abortable(deps.sleep(nextAt - deps.now(), runSignal), runSignal);
      aborted(runSignal);
      if (deps.now() >= deadline) { stop('run-deadline'); break; }
      item.startedAt = iso(deps.now());
      await update();
      try {
        const url = `${ORIGIN}/api/source/${item.id}/${item.endpoint}?max_chars=500`;
        const { response: reply, value: body } = await jsonRequest(url, LIMITS.replyBytes, deps, runSignal);
        Object.assign(item, classify(reply, body, item), { httpStatus: reply.status });
        nextAt = deps.now() + Math.max(LIMITS.spacingMs, item.status === 'busy' ? backoff(reply, body, deps.now()) : 0);
      } catch (error) {
        if (runSignal.aborted) throw error;
        Object.assign(item, { status: 'failed', reason: reasonOf(error) });
        nextAt = deps.now() + LIMITS.spacingMs;
      }
      item.finishedAt = iso(deps.now());
      await update();
    }
    if (report.status === 'running') { report.status = 'complete'; report.reason = 'finished'; }
  } catch (error) {
    if (runSignal.aborted) stop(controller.signal.aborted ? 'run-deadline' : 'cancelled');
    else { report.status = 'failed'; report.reason = reasonOf(error); }
  } finally {
    clearTimeout(timer);
    report.finishedAt = iso(deps.now());
    await update();
  }
  return report;
}

/** Two atomic, mode-600 snapshots: this run and the latest progress, always below the project's private wip. */
export async function createReporter(now = Date.now(), { latest = true } = {}) {
  await mkdir(REPORT_DIR, { recursive: true, mode: 0o700 });
  const filename = `daily-probe-${iso(now).replace(/[:.]/g, '-')}-${randomUUID()}.json`;
  return async (report) => {
    const text = `${JSON.stringify(report, null, 2)}\n`;
    for (const name of latest ? [filename, 'daily-probe-latest.json'] : [filename]) {
      const target = join(REPORT_DIR, name);
      const temporary = `${target}.${randomUUID()}.partial`;
      try { await writeFile(temporary, text, { flag: 'wx', mode: 0o600 }); await rename(temporary, target); }
      finally { await unlink(temporary).catch(() => {}); }
    }
  };
}

export function cliOptions(args) {
  if (args.length === 0) return {};
  if (args.length === 2 && args[0] === '--only') {
    const only = args[1].split(',');
    if (only.length <= 20 && only.every((id) => SOURCE.test(id))) return { only };
  }
  throw new ProbeError('invalid-cli-options');
}

export async function main(args = process.argv.slice(2)) {
  let release;
  const controller = new AbortController();
  const cancel = () => controller.abort(new ProbeError('cancelled'));
  try {
    const options = cliOptions(args);
    process.once('SIGTERM', cancel);
    process.once('SIGINT', cancel);
    release = await acquireMaintenanceLock(join(REPORT_DIR, 'daily-probe.lock'), controller.signal);
    const progress = await createReporter();
    const report = await runDailyProbe({ ...options, signal: controller.signal }, { progress });
    console.log(JSON.stringify({ status: report.status, reason: report.reason, startedAt: report.startedAt,
      finishedAt: report.finishedAt, counts: report.counts }));
    return report.status === 'complete' ? 0 : 1;
  } catch (error) {
    console.error(JSON.stringify({ status: 'failed', reason: reasonOf(error), at: iso(Date.now()) }));
    return 1;
  } finally {
    process.removeListener('SIGTERM', cancel);
    process.removeListener('SIGINT', cancel);
    await release?.();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
