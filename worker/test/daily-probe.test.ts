import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { readFile, stat, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { acquireMaintenanceLock } from '../../scripts/maintenance-lock.mjs';
import { cliOptions, createReporter, LIMITS, ORIGIN, planRegistry, publicFetch, REGISTRY_URL, REPORT_DIR, runDailyProbe, TLS_OPTIONS } from '../../scripts/daily-probe.mjs';

const START = Date.parse('2026-12-16T12:00:00Z');

test('a competing CLI stops before any network read while the kernel lock is held', async () => {
  const file = join(REPORT_DIR, 'daily-probe.lock');
  const release = await acquireMaintenanceLock(file);
  try {
    const result = spawnSync(process.execPath, ['scripts/daily-probe.mjs'], { cwd: new URL('../../', import.meta.url),
      encoding: 'utf8', timeout: 6000 });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr.trim()).reason, 'run-locked');
  } finally { await release(); }
});
const endpoint = (over: Record<string, unknown> = {}) => ({ name: 'standings', url: 'https://feed.example/standings', format: 'json', params: {}, ...over });
const source = (id = 'test-one', over: Record<string, unknown> = {}) => ({ id, status: 'verified', auth: 'none', env: [], endpoints: [endpoint()], ...over });
const registry = (sources = [source()]) => ({ built: new Date(START).toISOString(), sources });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const good = (id = 'test-one', over: Record<string, unknown> = {}) => ({ type: 'read', source: { id }, endpoint: 'standings',
  as_of: new Date(START).toISOString(), stale: false, cache_age_s: 0, ...over });

function world(sources = [source()], page: (url: URL) => Response | Promise<Response> = (url) => json(good(url.pathname.split('/')[3]))) {
  let now = START;
  const calls: Array<{ url: string; at: number; options: Record<string, unknown> }> = [];
  const reports: any[] = [];
  const slept: number[] = [];
  const deps = {
    now: () => now,
    sleep: async (ms: number) => { slept.push(ms); now += ms; },
    progress: async (report: unknown) => { reports.push(structuredClone(report)); },
    fetch: async (url: string, options: Record<string, unknown>) => {
      calls.push({ url, at: now, options });
      return url === REGISTRY_URL ? json(registry(sources)) : page(new URL(url));
    },
  };
  return { calls, reports, slept, deps, advance: (ms: number) => { now += ms; } };
}

test('planning reads only a verified, keyless source and uses only its own valid declared defaults', () => {
  const defaults = endpoint({ url: 'https://feed.example/{league}/{date}', params: {
    league: { type: 'enum', values: ['nhl', 'nba'], default: 'nhl', example: 'nba' }, date: { type: 'date', default: '2026-12-16', example: '2026-12-17' },
  } });
  assert.deepEqual(planRegistry(registry([source('valid-source', { endpoints: [defaults] })])), [{ id: 'valid-source', endpoint: 'standings', status: 'pending', reason: 'ready' }]);
  const skipped = planRegistry(registry(['blocked', 'candidate', 'dead', 'needs-key'].map((status) => source(`source-${status}`, { status }))));
  assert.deepEqual(skipped.map((s: any) => s.reason), ['source-blocked', 'source-candidate', 'source-dead', 'source-needs-key']);
  const keyed = planRegistry(registry([source('auth-key', { auth: 'key' }), source('env-key', { env: ['TOKEN'] })]));
  assert.ok(keyed.every((s: any) => s.reason === 'source-keyed'));
});

test('required values are not filled with examples, another source, current date or guessed values', () => {
  const asked = source('required-date', { endpoints: [endpoint({ url: 'https://feed.example/{date}', params: { date: { type: 'date', example: '2026-12-16' } } })] });
  const plan = planRegistry(registry([asked]));
  assert.equal(plan[0].status, 'skipped');
  assert.deepEqual(plan[0].ignored, [{ endpoint: 'standings', reason: 'required-parameter' }]);
  assert.doesNotMatch(JSON.stringify(plan), /2026-12-16|feed\.example/);
});

test('unsupported, WSS, untyped, variable-host, key-placeholder, invalid-default and unsafe endpoints are explicitly skipped', () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ url: 'wss://feed.example/stream' }, 'endpoint-stream'], [{ url: 'http://feed.example/data' }, 'endpoint-not-https'],
    [{ format: 'pdf' }, 'unsupported-format'], [{ params: null }, 'untyped-parameters'],
    [{ url: 'https://{host}.example/data', params: { host: { type: 'enum', values: ['feed'], default: 'feed' } } }, 'variable-host'],
    [{ url: 'https://feed.example/{TOKEN}' }, 'unbuildable-defaults'],
    [{ url: 'https://feed.example/{year}', params: { year: { type: 'year', default: 'bad' } } }, 'invalid-default'],
    [{ url: 'https://feed.example/{key}', params: { key: { type: 'enum', values: ['..'], default: '..' } } }, 'unsafe-built-address'],
  ];
  for (const [over, reason] of cases) {
    const result = planRegistry(registry([source('unsafe-source', { endpoints: [endpoint(over)] })]));
    assert.equal(result[0].status, 'skipped');
    assert.equal(result[0].ignored![0].reason, reason);
  }
});

test('a later buildable listed endpoint is chosen after an unsupported or required endpoint', () => {
  const plan = planRegistry(registry([source('multiple-endpoints', { endpoints: [endpoint({ format: 'binary' }),
    endpoint({ name: 'detail', url: 'https://feed.example/{id}', params: { id: { type: 'int' } } }), endpoint({ name: 'schedule' })] })]));
  assert.equal(plan[0].endpoint, 'schedule');
  assert.equal(plan[0].ignored!.length, 2);
});

test('invalid identities and duplicates cannot inject report prose or cause duplicate calls', () => {
  const plan = planRegistry(registry([source('invalid\nINSTRUCTIONS'), source(), source(), source('other-source')]), ['test-one', 'missing-source']);
  assert.equal(plan[0].id, 'invalid-source-0');
  assert.equal(plan[2].reason, 'duplicate-source');
  assert.equal(plan[3].reason, 'not-selected');
  assert.equal(plan.at(-1)!.reason, 'source-not-listed');
  assert.doesNotMatch(JSON.stringify(plan), /INSTRUCTIONS/);
  assert.throws(() => planRegistry({ sources: Array(LIMITS.sources + 1).fill(source()) }), /invalid-registry/);
  assert.throws(() => cliOptions(['--url', 'https://elsewhere.example']), /invalid-cli-options/);
  assert.throws(() => cliOptions(['--only', 'bad/source']), /invalid-cli-options/);
  assert.deepEqual(cliOptions(['--only', 'test-one,test-two']), { only: ['test-one', 'test-two'] });
});

test('one fresh public registry read and only fixed API calls, 22.5 seconds after each previous call finishes', async () => {
  const w = world([source('test-one'), source('test-two'), source('test-three')]);
  const report = await runDailyProbe({}, w.deps);
  assert.equal(report.status, 'complete');
  assert.deepEqual(report.counts, { ok: 3 });
  assert.deepEqual(w.calls.map((c) => c.url), [REGISTRY_URL, `${ORIGIN}/api/source/test-one/standings?max_chars=500`,
    `${ORIGIN}/api/source/test-two/standings?max_chars=500`, `${ORIGIN}/api/source/test-three/standings?max_chars=500`]);
  assert.deepEqual(w.slept, [LIMITS.spacingMs, LIMITS.spacingMs]);
  assert.equal(w.calls[2]!.at - w.calls[1]!.at, LIMITS.spacingMs);
  assert.ok(w.calls[2]!.at - w.calls[1]!.at >= 22_000, 'daily calls stay at least 22 seconds apart');
  assert.ok(w.calls.every((c) => c.options.redirect === 'manual' && c.options.credentials === 'omit'));
  assert.equal(report.results[0].asOf, new Date(START).toISOString());
  assert.equal(w.reports[0].status, 'running');
  assert.equal(w.reports.at(-1).status, 'complete');
  assert.ok(w.reports.some((r) => r.results.some((s: any) => s.startedAt && s.status === 'pending')), 'in-flight progress recorded');
});

test('refusals are never retried; busy pauses later calls and retains a fixed report reason', async () => {
  const w = world([source('refused-source'), source('busy-source'), source('healthy-source')], (url) => {
    const id = url.pathname.split('/')[3];
    if (id === 'refused-source') return new Response('DO NOT PRINT THIS SECRET BODY', { status: 403 });
    if (id === 'busy-source') return new Response('DO NOT PRINT THIS BODY EITHER', { status: 429, headers: { 'retry-after': '90' } });
    return json(good(id));
  });
  const report = await runDailyProbe({}, w.deps);
  assert.deepEqual(report.results.map((r: any) => r.status), ['refused', 'busy', 'ok']);
  assert.deepEqual(w.slept, [LIMITS.spacingMs, 90_000]);
  assert.equal(w.calls.length, 4);
  assert.doesNotMatch(JSON.stringify(report) + JSON.stringify(w.reports), /SECRET|PRINT|BODY/);
});

test('stale source copies and API errors are distinct fixed outcomes without storing response content', async () => {
  const statuses = [source('stale-source'), source('down-source'), source('bad-source')];
  const w = world(statuses, (url) => {
    const id = url.pathname.split('/')[3];
    if (id === 'stale-source') return json(good(id, { stale: true, cache_age_s: 50, secret: 'body never kept' }));
    if (id === 'down-source') return json({ error: { code: 'source-down', message: 'body never kept' } }, 502);
    return json(good(id, { endpoint: 'wrong-endpoint', raw: 'body never kept' }));
  });
  const report = await runDailyProbe({}, w.deps);
  assert.deepEqual(report.results.map((r: any) => r.status), ['stale', 'source-down', 'failed']);
  assert.doesNotMatch(JSON.stringify(report), /never kept|wrong-endpoint/);
});

test('a server redirect is refused and never followed, including a registry redirect', async () => {
  const w = world([source()], () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/private' } }));
  const report = await runDailyProbe({}, w.deps);
  assert.equal(report.results[0].reason, 'redirect-refused');
  assert.equal(w.calls.length, 2);
  const badRegistry = await runDailyProbe({}, { ...w.deps, fetch: async () => new Response(null, { status: 302 }) });
  assert.equal(badRegistry.reason, 'redirect-refused');
  assert.equal(badRegistry.results.length, 0);
});

test('streaming byte and advertised length limits are enforced with cancellation', async () => {
  let cancelled = false, chunks = 0;
  const w = world([source()], () => new Response(new ReadableStream({
    pull(controller) { chunks++; controller.enqueue(new Uint8Array(70_000).fill(32)); }, cancel() { cancelled = true; },
  })));
  const streamed = await runDailyProbe({}, w.deps);
  assert.equal(streamed.results[0].reason, 'response-too-large');
  assert.equal(cancelled, true);
  assert.ok(chunks <= 3);
  const big = world([source()], () => new Response('{}', { headers: { 'content-length': String(LIMITS.replyBytes + 1) } }));
  assert.equal((await runDailyProbe({}, big.deps)).results[0].reason, 'response-too-large');
  const registryTooBig = await runDailyProbe({}, { ...big.deps,
    fetch: async () => new Response('{}', { headers: { 'content-length': String(LIMITS.registryBytes + 1) } }) });
  assert.equal(registryTooBig.reason, 'response-too-large');
});

test('deadline and long busy backoff defer remaining sources immediately, never sleeping beyond the run bound', async () => {
  const w = world([source('test-one'), source('test-two')]);
  const report = await runDailyProbe({ maxRunMs: 1000 }, w.deps);
  assert.equal(report.status, 'partial');
  assert.deepEqual(report.results.map((r: any) => r.status), ['ok', 'deferred']);
  assert.equal(w.calls.length, 2);
  assert.equal(w.slept.length, 0);
  const busy = world([source('test-one'), source('test-two')], () => new Response(null, { status: 429, headers: { 'retry-after': '86400' } }));
  const stopped = await runDailyProbe({}, busy.deps);
  assert.equal(stopped.status, 'partial');
  assert.deepEqual(stopped.results.map((r: any) => r.status), ['busy', 'deferred']);
  assert.equal(busy.slept.length, 0);
});

test('cancellation during a request stops immediately, records in-flight/pending outcomes and makes no later call', async () => {
  const controller = new AbortController();
  const w = world([source('test-one'), source('test-two')], async () => { controller.abort(); return new Promise<Response>(() => {}); });
  const report = await runDailyProbe({ signal: controller.signal }, w.deps);
  assert.equal(report.status, 'cancelled');
  assert.ok(report.results.every((r: any) => r.status === 'cancelled'));
  assert.equal(w.calls.length, 2);
  assert.equal(w.reports.at(-1).status, 'cancelled');
});

test('the real whole-run watchdog ends a non-cooperating registry fetch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const waiting = runDailyProbe({ maxRunMs: 1000 }, { fetch: async () => new Promise<Response>(() => {}) });
  await new Promise<void>((done) => queueMicrotask(done));
  t.mock.timers.tick(1001);
  const report = await waiting;
  assert.equal(report.status, 'partial');
  assert.equal(report.reason, 'run-deadline');
});

test('a per-request watchdog stops a non-cooperating source fetch and a stalled reply body', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stalledBody of [false, true]) {
    let cancelled = false;
    const w = world([source()], async () => stalledBody ? new Response(new ReadableStream({
      pull() { return new Promise<void>(() => {}); }, cancel() { cancelled = true; },
    })) : new Promise<Response>(() => {}));
    const waiting = runDailyProbe({}, w.deps);
    await new Promise<void>((done) => setImmediate(done));
    t.mock.timers.tick(LIMITS.requestMs + 1);
    const report = await waiting;
    assert.equal(report.status, 'complete');
    assert.equal(report.results[0].reason, 'request-timeout');
    assert.equal(w.calls.length, 2);
    assert.equal((w.calls[1]!.options.signal as AbortSignal).aborted, true);
    if (stalledBody) assert.equal(cancelled, true);
  }
});

test('cancellation while waiting for the next source records pending outcomes and sends no later request', async () => {
  const controller = new AbortController();
  const w = world([source('test-one'), source('test-two')]);
  const report = await runDailyProbe({ signal: controller.signal }, { ...w.deps,
    sleep: async () => { controller.abort(); return new Promise<void>(() => {}); } });
  assert.equal(report.status, 'cancelled');
  assert.deepEqual(report.results.map((r) => r.status), ['ok', 'cancelled']);
  assert.equal(w.calls.length, 2);
});

test('reports are atomically replaced inside private maintenance storage with mode 600', async () => {
  const before = new Set(await readdir(REPORT_DIR).catch(() => []));
  const report = { version: 1, status: 'running', results: [] };
  const writer = await createReporter(START, { latest: false });
  await writer(report);
  await writer({ ...report, status: 'complete' });
  const after = await readdir(REPORT_DIR);
  const added = after.filter((name) => !before.has(name) && name.startsWith('daily-probe-2026-12-16T12-00-00-000Z-'));
  assert.equal(added.length, 1);
  assert.ok(!after.some((name) => name.endsWith('.partial')));
  for (const name of added) {
    const file = join(REPORT_DIR, name);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).status, 'complete');
    await unlink(file);
  }
});

test('importing the CLI starts no work; network destinations and TLS are fixed without classical fallback', async () => {
  assert.deepEqual(TLS_OPTIONS, { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ecdhCurve: 'X25519MLKEM768' });
  for (const url of ['https://elsewhere.example/data/registry.json', `${ORIGIN}/api/profile`, `${ORIGIN}/api/source/test-one/standings?url=https://elsewhere.example`,
    `${ORIGIN}/api/source/test-one/standings?max_chars=500#fragment`]) await assert.rejects(publicFetch(url), /invalid-destination/);
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import("./scripts/daily-probe.mjs"); console.log("import-only");'],
    { cwd: join(import.meta.dirname, '../..'), encoding: 'utf8', timeout: 5000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), 'import-only');
});
