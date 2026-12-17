import { test } from 'node:test';
import assert from 'node:assert/strict';

const ops = await import(new URL('../../site/js/ops.js', import.meta.url).href);
const analytics = await import(new URL('../../site/js/analytics.js', import.meta.url).href);
const SESSION = 'a9e17241-6b50-4b30-8c97-80d5070e9d13';

test('ops distinguishes missing measurements from actual zero across units', () => {
  for (const value of [null, undefined, NaN, Infinity, -1, '0']) assert.equal(ops.formatMetric(value), '—');
  assert.equal(ops.formatMetric(0), '0');
  assert.equal(ops.formatMetric(0, 'percent'), '0%');
  assert.equal(ops.formatMetric(12.45, 'ms'), '12.5 ms');
});

test('ops filters are bounded and default to labelled internal traffic', () => {
  assert.deepEqual(ops.reportParameters('?period=24h&scope=private&token=secret'), { period: '7d', scope: 'internal' });
  assert.deepEqual(ops.reportParameters('?period=30d&scope=production'), { period: '30d', scope: 'production' });
});

test('ops only links to an explicitly configured secure Mixpanel host', () => {
  for (const url of ['javascript:alert(1)', 'https://mixpanel.com.evil.example/', 'https://example:placeholder@mixpanel.com/', 'http://mixpanel.com/', '//mixpanel.com/']) assert.equal(ops.safeMixpanelUrl(url), null);
  assert.equal(ops.safeMixpanelUrl('https://eu.mixpanel.com/project/1/view/2/app/boards'), 'https://eu.mixpanel.com/project/1/view/2/app/boards');
});

test('daily observations preserve gaps and reject invalid dates, duplicates and missing totals', () => {
  assert.deepEqual(ops.normalizeDaily([
    { date: '2026-12-03', requests: 2 }, { date: '2026-12-01', requests: 0 },
    { date: '2026-12-03', requests: 99 }, { date: '2026-02-30', requests: 4 },
    { date: '2026-12-04', requests: null }, { date: '2026-12-05', requests: -2 },
  ]), [{ date: '2026-12-01', requests: 0 }, { date: '2026-12-03', requests: 2 }]);
});

test('source compute age is never inferred from a retrieval timestamp', () => {
  assert.equal(ops.sourceAge(null, '2026-12-16T12:00:00Z'), 'Unavailable');
  assert.equal(ops.sourceAge('2026-12-16T12:01:00Z', '2026-12-16T12:00:00Z'), 'Unavailable');
  assert.equal(ops.sourceAge('2026-12-16T11:58:00Z', '2026-12-16T12:00:00Z'), '2 minutes');
});

test('an expired report is a dated snapshot and missing expiry never gains an invented deadline', () => {
  const now = Date.parse('2026-12-16T12:00:00Z');
  assert.equal(ops.reportExpired({ validUntil: '2026-12-16T11:59:59Z' }, now), true);
  assert.equal(ops.reportExpired({ validUntil: '2026-12-16T12:00:01Z' }, now), false);
  assert.equal(ops.reportExpired({ validUntil: null }, now), false);
  assert.equal(ops.reportExpired({ validUntil: 'bad' }, now), false);
});

test('ops report requests carry bounded first-party parameters and never follow a login redirect', async () => {
  let called: { url: string; options: RequestInit } | undefined;
  const report = { schemaVersion: 1, status: 'not_configured', sections: {} };
  const result = await ops.requestReport({ period: 'bad', scope: 'bad' }, async (url: string, options: RequestInit) => {
    called = { url, options };
    return Response.json(report);
  });
  assert.equal(called?.url, '/api/ops?period=7d&scope=internal');
  assert.equal(called?.options.credentials, 'same-origin');
  assert.equal(called?.options.redirect, 'error');
  assert.deepEqual(result, report);
});

test('ops authentication, HTML and incompatible reports fail visibly instead of becoming zeros', async () => {
  await assert.rejects(ops.requestReport({}, async () => new Response('', { status: 403 })), /access/);
  await assert.rejects(ops.requestReport({}, async () => new Response('<html>sign in</html>', { headers: { 'content-type': 'text/html' } })), /unavailable/);
  await assert.rejects(ops.requestReport({}, async () => Response.json({ schemaVersion: 2, status: 'ready', sections: {} })), /unavailable/);
});

test('ops identifies only the exact 503 transport gate and preserves other failure classes', async () => {
  const missing = { error: 'analytics_transport_not_configured' };
  await assert.rejects(ops.requestReport({}, async () => Response.json(missing, { status: 503 })), { message: 'transport' });
  await assert.rejects(ops.requestReport({}, async () => Response.json(missing, { status: 403 })), { message: 'access' });
  await assert.rejects(ops.requestReport({}, async () => Response.json(missing, { status: 500 })), { message: 'unavailable' });
  await assert.rejects(ops.requestReport({}, async () => Response.json({ error: 'other_service_failure' }, { status: 503 })), { message: 'unavailable' });
  await assert.rejects(ops.requestReport({}, async () => new Response('<html>Unavailable</html>', { status: 503, headers: { 'content-type': 'text/html' } })), { message: 'unavailable' });
  await assert.rejects(ops.requestReport({}, async () => Response.json(missing)), { message: 'unavailable' });
});

test('browser telemetry excludes ops, unknown, replay, test and preview routes before config lookup', async () => {
  for (const location of [
    { pathname: '/ops', search: '' }, { pathname: '/api/ask', search: '' },
    { pathname: '/', search: '?replay=hockey' }, { pathname: '/', search: '?test=1' },
    { pathname: '/', search: '?fixture=ready' }, { pathname: '/', search: '?preview=1' },
    { pathname: '/unknown', search: '' },
  ]) {
    let calls = 0;
    const client = analytics.createAnalytics({ location, navigator: {}, crypto: { randomUUID: () => SESSION }, fetch: async () => { calls++; return Response.json({ enabled: true }); } });
    assert.equal(await client.initialize(), false);
    assert.equal(await client.track('page_view'), false);
    assert.equal(calls, 0);
  }
});

test('browser privacy signals and browser automation disable config and collection', async () => {
  for (const navigator of [{ globalPrivacyControl: true }, { doNotTrack: '1' }, { doNotTrack: 'yes' }, { webdriver: true }]) {
    let calls = 0;
    const client = analytics.createAnalytics({ location: { pathname: '/' }, navigator, crypto: { randomUUID: () => SESSION }, fetch: async () => { calls++; return Response.json({ enabled: true }); } });
    assert.equal(await client.initialize(), false);
    assert.equal(calls, 0);
  }
});

test('browser collection requires an explicit enabled boolean and creates no id before opt-in', async () => {
  for (const enabled of [false, undefined, 'true', 1]) {
    const calls: string[] = [];
    let identities = 0;
    const client = analytics.createAnalytics({ location: { pathname: '/' }, navigator: {}, crypto: { randomUUID: () => { identities++; return SESSION; } }, fetch: async (url: string) => { calls.push(url); return Response.json({ enabled }); } });
    assert.equal(await client.initialize(), false);
    assert.equal(await client.track('copy_mcp'), false);
    assert.deepEqual(calls, ['/api/analytics/config']);
    assert.equal(identities, 0);
  }
});

test('browser event payload is rebuilt from a closed vocabulary without content or persistent identity', async () => {
  const calls: { url: string; options: RequestInit }[] = [];
  const client = analytics.createAnalytics({
    location: { pathname: '/', search: '?email=private@example.test', href: 'https://private.example/?question=private' },
    navigator: {}, crypto: { randomUUID: () => SESSION },
    fetch: async (url: string, options: RequestInit) => { calls.push({ url, options }); return url.endsWith('/config') ? Response.json({ enabled: true }) : new Response(null, { status: 204 }); },
  });
  assert.equal(await client.track('copy_mcp'), false);
  assert.equal(await client.initialize(), true);
  assert.equal(await client.track('copy_mcp'), true);
  assert.equal(await client.track('private question'), false);
  const events = calls.filter(call => call.url.endsWith('/events'));
  assert.equal(events.length, 2);
  assert.deepEqual(JSON.parse(String(events[0].options.body)), { sessionId: SESSION, action: 'page_view', page: 'home' });
  assert.deepEqual(JSON.parse(String(events[1].options.body)), { sessionId: SESSION, action: 'copy_mcp', page: 'home' });
  assert.ok(events.every(call => call.options.credentials === 'same-origin' && call.options.redirect === 'error'));
  assert.ok(!JSON.stringify(events).includes('private'));
});

test('browser event rate is bounded and repeated clicks do not inflate a funnel', async () => {
  const actions: string[] = [];
  let time = 1000;
  const client = analytics.createAnalytics({ location: { pathname: '/' }, navigator: {}, crypto: { randomUUID: () => SESSION }, now: () => time,
    fetch: async (url: string, options: RequestInit) => {
      if (url.endsWith('/config')) return Response.json({ enabled: true });
      actions.push(JSON.parse(String(options.body)).action);
      return new Response(null, { status: 204 });
    } });
  await client.initialize();
  assert.equal(await client.track('copy_mcp'), true);
  assert.equal(await client.track('copy_mcp'), false);
  for (let i = 0; i < 50; i++) { time += 1000; await client.track('copy_mcp'); }
  assert.equal(actions.length, 40);
});

test('browser collection fails closed on config errors and honors a later privacy signal', async () => {
  let calls = 0;
  const navigator = { globalPrivacyControl: false };
  const bad = analytics.createAnalytics({ location: { pathname: '/' }, navigator, crypto: { randomUUID: () => SESSION }, fetch: async () => { throw new Error('offline'); } });
  assert.equal(await bad.initialize(), false);
  assert.equal(await bad.track('page_view'), false);
  const client = analytics.createAnalytics({ location: { pathname: '/' }, navigator, crypto: { randomUUID: () => SESSION }, fetch: async (url: string) => { calls++; return url.endsWith('/config') ? Response.json({ enabled: true }) : new Response(null, { status: 204 }); } });
  await client.initialize();
  navigator.globalPrivacyControl = true;
  assert.equal(await client.track('copy_mcp'), false);
  assert.equal(calls, 2);
});

test('browser consent is the only stored value and off suppresses config and future events', async () => {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) };
  assert.equal(analytics.setAnalyticsPreference(false, storage), true);
  assert.deepEqual([...values], [['shortstop-analytics', 'off']]);
  let calls = 0;
  const client = analytics.createAnalytics({ location: { pathname: '/' }, navigator: {}, storage, crypto: { randomUUID: () => SESSION }, fetch: async (url: string) => { calls++; return url.endsWith('/config') ? Response.json({ enabled: true }) : new Response(null, { status: 204 }); } });
  assert.equal(await client.initialize(), false);
  assert.equal(calls, 0);
  analytics.setAnalyticsPreference(true, storage);
  assert.equal(await client.initialize(), true);
  assert.equal(calls, 2);
  analytics.setAnalyticsPreference(false, storage);
  assert.equal(await client.track('copy_mcp'), false);
  assert.equal(calls, 2);
  assert.deepEqual([...values], [['shortstop-analytics', 'off']]);
});

test('browser consent storage failure closes collection and reports an unsaved preference', () => {
  const storage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } };
  assert.equal(analytics.readAnalyticsPreference(storage), false);
  assert.equal(analytics.setAnalyticsPreference(true, storage), false);
  assert.equal(analytics.setAnalyticsPreference(false, storage), false);
});

test('immediate in-memory opt-out blocks events even when durable storage cannot be written', async () => {
  let calls = 0;
  const client = analytics.createAnalytics({ location: { pathname: '/' }, navigator: {}, crypto: { randomUUID: () => SESSION }, fetch: async (url: string) => { calls++; return url.endsWith('/config') ? Response.json({ enabled: true }) : new Response(null, { status: 204 }); } });
  await client.initialize();
  client.setConsent(false);
  assert.equal(await client.track('copy_mcp'), false);
  assert.equal(calls, 2);
});

test('opt-out during configuration cannot leak an event and later opt-in can retry', async () => {
  let release: ((value: Response) => void) | undefined;
  let first = true;
  let events = 0;
  const client = analytics.createAnalytics({ location: { pathname: '/' }, navigator: {}, crypto: { randomUUID: () => SESSION }, fetch: async (url: string) => {
    if (url.endsWith('/events')) { events++; return new Response(null, { status: 204 }); }
    if (first) { first = false; return new Promise<Response>(resolve => { release = resolve; }); }
    return Response.json({ enabled: true });
  } });
  const pending = client.initialize();
  client.setConsent(false);
  release!(Response.json({ enabled: true }));
  assert.equal(await pending, false);
  assert.equal(events, 0);
  client.setConsent(true);
  assert.equal(await client.initialize(), true);
  assert.equal(events, 1);
});
