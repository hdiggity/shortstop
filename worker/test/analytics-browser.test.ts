import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleAnalyticsConfig, handleAnalyticsEvent } from '../src/analytics/browser.ts';
import type { BrowserAnalyticsEnv } from '../src/analytics/browser.ts';

const ENV: BrowserAnalyticsEnv = { ANALYTICS_ENABLED: 'true', MIXPANEL_REGION: 'us', MIXPANEL_PROJECT_ID: '123',
  MIXPANEL_INGEST_USERNAME: 'ingest', MIXPANEL_INGEST_SECRET: 'ingest-secret', MIXPANEL_TRANSPORT_READY: 'true' };
const body = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ sessionId: crypto.randomUUID(), action: 'page_view', page: 'home', ...extra });
const request = (value: unknown = body(), headers: Record<string, string> = {}, url = 'https://shortstop.sh/api/analytics/events'): Request =>
  new Request(url, { method: 'POST', headers: { origin: new URL(url).origin, 'content-type': 'application/json', ...headers }, body: JSON.stringify(value) });
const collect = (): { jobs: Promise<unknown>[]; waitUntil(work: Promise<unknown>): void } => ({ jobs: [], waitUntil(work) { this.jobs.push(work); } });

test('browser config is explicit opt-in setup, no-store and never sends credentials', async () => {
  const off = handleAnalyticsConfig(new Request('https://shortstop.sh/api/analytics/config'), {});
  assert.deepEqual(await off.json(), { enabled: false });
  const missing = handleAnalyticsConfig(new Request('https://shortstop.sh/api/analytics/config'), { ANALYTICS_ENABLED: 'true' });
  assert.deepEqual(await missing.json(), { enabled: false });
  const ready = handleAnalyticsConfig(new Request('https://shortstop.sh/api/analytics/config'), ENV);
  assert.deepEqual(await ready.json(), { enabled: true });
  assert.equal(ready.headers.get('cache-control'), 'no-store');
  assert.equal(ready.headers.get('x-content-type-options'), 'nosniff');
  const head = handleAnalyticsConfig(new Request('https://shortstop.sh/api/analytics/config', { method: 'HEAD' }), ENV);
  assert.equal(await head.text(), '');
});

test('DNT and GPC disable browser config and discard events before parsing or dispatch', async () => {
  for (const headers of [{ dnt: '1' }, { 'sec-gpc': '1' }] as Record<string, string>[]) {
    const config = handleAnalyticsConfig(new Request('https://shortstop.sh/api/analytics/config', { headers }), ENV);
    assert.deepEqual(await config.json(), { enabled: false });
    const execution = collect();
    const reply = await handleAnalyticsEvent(request({ private: 'discard me' }, headers), ENV, execution);
    assert.equal(reply.status, 204);
    assert.equal(execution.jobs.length, 0);
  }
});

test('telemetry cannot be sent cross-origin or to an unrelated hostname', async () => {
  for (const r of [request(body(), { origin: 'https://attacker.example' }), request(body(), { 'sec-fetch-site': 'cross-site' }),
    request(body(), { 'sec-fetch-site': 'same-site' }), request(body(), {}, 'https://attacker.example/api/analytics/events')]) {
    const execution = collect(), reply = await handleAnalyticsEvent(r, ENV, execution);
    assert.equal(reply.status, 403);
    assert.equal(execution.jobs.length, 0);
  }
  const missingOrigin = request();
  missingOrigin.headers.delete('origin');
  assert.equal((await handleAnalyticsEvent(missingOrigin, ENV, collect())).status, 403);
});

test('JSON and both advertised and actual byte limits are required', async () => {
  assert.equal((await handleAnalyticsEvent(request(body(), { 'content-type': 'text/plain' }), ENV, collect())).status, 415);
  assert.equal((await handleAnalyticsEvent(request(body(), { 'content-length': '513' }), ENV, collect())).status, 413);
  assert.equal((await handleAnalyticsEvent(request(body({ private: 'x'.repeat(600) })), ENV, collect())).status, 413);
  const malformed = new Request('https://shortstop.sh/api/analytics/events', { method: 'POST', headers: { origin: 'https://shortstop.sh', 'content-type': 'application/json' }, body: '{' });
  assert.equal((await handleAnalyticsEvent(malformed, ENV, collect())).status, 400);
});

test('browser payload accepts only generated page IDs and enumerated action/page, never identity or private properties', async () => {
  for (const value of [[], null, body({ sessionId: 'owner@example.com' }), body({ sessionId: 'raw-profile-id' }),
    body({ action: 'private question' }), body({ page: '/private?token=x' }), body({ page: 'other' }), body({ page: 'replay' }),
    body({ email: 'private@example.com' }), body({ traffic: 'production' }), body({ time: Date.now() }), body({ profile_id: 'raw' })]) {
    const execution = collect(), reply = await handleAnalyticsEvent(request(value), ENV, execution);
    assert.equal(reply.status, 400);
    assert.equal(execution.jobs.length, 0);
  }
});

test('server generates insert/time/traffic and schedules only through waitUntil', async t => {
  const sent: Array<{ input: string; body: Record<string, unknown>[] }> = [];
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    sent.push({ input: String(input), body: JSON.parse(String(init?.body)) });
    return Response.json({ code: 200, status: 'OK', num_records_imported: 1 });
  });
  const page = body({ action: 'copy_mcp' }), execution = collect(), before = Date.now();
  const reply = await handleAnalyticsEvent(request(page), ENV, execution);
  assert.equal(reply.status, 204);
  assert.equal(execution.jobs.length, 1);
  await Promise.all(execution.jobs);
  assert.equal(sent.length, 1);
  assert.equal(new URL(sent[0].input).hostname, 'api.mixpanel.com');
  const properties = sent[0].body[0].properties as Record<string, unknown>;
  assert.equal(properties.identity_kind, 'web_session');
  assert.equal(properties.distinct_id, `w_${page.sessionId}`);
  assert.equal(properties.traffic, 'internal');
  assert.match(properties.$insert_id as string, /^[0-9a-f-]{36}$/);
  assert.ok((properties.time as number) >= Math.floor(before / 1000));
  assert.equal(properties.page, 'home');
  assert.equal(properties.action, 'copy_mcp');
  assert.equal(properties.ip, 0);
  assert.equal(properties.$ip, undefined);
  const withoutLifetime = await handleAnalyticsEvent(request(), ENV);
  assert.equal(withoutLifetime.status, 204);
  assert.equal(sent.length, 1);
});

test('client traffic hints can only reduce server-selected production classification', async t => {
  const traffic: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    traffic.push(JSON.parse(String(init?.body))[0].properties.traffic);
    return Response.json({ code: 200, status: 'OK', num_records_imported: 1 });
  });
  for (const [configured, hint] of [['internal', 'production'], ['production', 'internal'], ['production', 'test'], ['production', 'production']]) {
    const execution = collect();
    assert.equal((await handleAnalyticsEvent(request(body(), { 'x-shortstop-traffic': hint }), { ...ENV, ANALYTICS_TRAFFIC: configured }, execution)).status, 204);
    await Promise.all(execution.jobs);
  }
  assert.deepEqual(traffic, ['internal', 'internal', 'test', 'production']);
});

test('disabled events and unsupported methods produce no vendor work', async () => {
  const execution = collect();
  assert.equal((await handleAnalyticsEvent(request(), {}, execution)).status, 204);
  assert.equal(execution.jobs.length, 0);
  assert.equal((await handleAnalyticsEvent(new Request('https://shortstop.sh/api/analytics/events'), ENV, execution)).status, 405);
  assert.equal(handleAnalyticsConfig(new Request('https://shortstop.sh/api/analytics/config', { method: 'POST' }), ENV).status, 405);
});

test('a page instance cannot flood the vendor with more than 30 events per minute', async () => {
  const id = crypto.randomUUID();
  for (let i = 0; i < 30; i++) assert.equal((await handleAnalyticsEvent(request(body({ sessionId: id })), ENV)).status, 204);
  assert.equal((await handleAnalyticsEvent(request(body({ sessionId: id })), ENV)).status, 429);
});

test('errored body streams become bounded invalid events', async () => {
  const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error('private read error')); } });
  const r = new Request('https://shortstop.sh/api/analytics/events', { method: 'POST', duplex: 'half',
    headers: { origin: 'https://shortstop.sh', 'content-type': 'application/json' }, body: stream });
  const execution = collect(), reply = await handleAnalyticsEvent(r, ENV, execution);
  assert.equal(reply.status, 400);
  assert.equal(execution.jobs.length, 0);
  assert.equal((await reply.text()).includes('private read error'), false);
});

test('a stalled browser body expires and cancels without scheduling telemetry', async () => {
  let canceled = false;
  const stream = new ReadableStream<Uint8Array>({ cancel() { canceled = true; } });
  const r = new Request('https://shortstop.sh/api/analytics/events', { method: 'POST', duplex: 'half',
    headers: { origin: 'https://shortstop.sh', 'content-type': 'application/json' }, body: stream });
  const execution = collect(), start = Date.now(), reply = await handleAnalyticsEvent(r, ENV, execution);
  assert.equal(reply.status, 400);
  assert.equal(execution.jobs.length, 0);
  assert.equal(canceled, true);
  assert.ok(Date.now() - start < 3500);
});
