import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { analyticsIdentityKey, createProfileAnalyticsId, createRequestAnalyticsId, createWebAnalyticsId } from '../src/analytics/identity.ts';
import { analyticsCollectionStatus, analyticsPrivacyStatus, analyticsProfileStatus, analyticsReportingStatus, checkAnalyticsPrivacyJob,
  queryMixpanel, sendAnalyticsEvents, submitAnalyticsPrivacyJob } from '../src/analytics/mixpanel.ts';
import type { AnalyticsEnv } from '../src/analytics/mixpanel.ts';
import { getOpsReport, resetAnalyticsReportCache } from '../src/analytics/reports.ts';
import { sanitizeAnalyticsEvent } from '../src/analytics/schema.ts';
import type { AnalyticsEvent } from '../src/analytics/schema.ts';

const NOW = Date.parse('2026-12-16T18:00:00Z');
const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString('base64');
const INSERT = '12345678-1234-4123-8123-123456789abc';
const REQUEST_ID = `r_${INSERT}`;
const PROFILE_ID = `p_${'a'.repeat(64)}`;
const ENV: AnalyticsEnv = {
  ANALYTICS_ENABLED: 'true', MIXPANEL_REGION: 'us', MIXPANEL_PROJECT_ID: '123', MIXPANEL_PROJECT_TIMEZONE: 'UTC', MIXPANEL_TRANSPORT_READY: 'true',
  MIXPANEL_INGEST_USERNAME: 'ingest', MIXPANEL_INGEST_SECRET: 'ingest-secret', MIXPANEL_QUERY_USERNAME: 'read', MIXPANEL_QUERY_SECRET: 'read-secret',
};
const PRIVATE_ENV: AnalyticsEnv = { ...ENV, ANALYTICS_PROFILE_ENABLED: 'true', ANALYTICS_PRIVACY_READY: 'true', ANALYTICS_ID_KEY: KEY,
  MIXPANEL_PROJECT_TOKEN: 'project-token', MIXPANEL_GDPR_TOKEN: 'gdpr-secret' };
const event = (patch: Record<string, unknown> = {}): AnalyticsEvent => ({ event: 'shortstop_request', time: NOW, insertId: INSERT,
  distinctId: REQUEST_ID, identityKind: 'request', traffic: 'internal', properties: {
    surface: 'mcp', tool: 'get_game', host: 'chatgpt', outcome: 'success', duration_ms: 12,
  }, ...patch } as AnalyticsEvent);
const ok = (n = 1): Response => Response.json({ code: 200, status: 'OK', num_records_imported: n });
const noNetwork: typeof fetch = async () => { throw Error('Unexpected network call'); };

test('collection requires explicit enablement, explicit residency and a separate ingestion credential', () => {
  assert.deepEqual(analyticsCollectionStatus({}), { status: 'disabled', missing: [] });
  assert.equal(analyticsCollectionStatus({ ...ENV, MIXPANEL_REGION: undefined }).status, 'not_configured');
  assert.equal(analyticsCollectionStatus({ ...ENV, MIXPANEL_REGION: 'https://evil.example' }).status, 'not_configured');
  assert.equal(analyticsCollectionStatus({ ...ENV, MIXPANEL_INGEST_USERNAME: 'a:b' }).status, 'not_configured');
  assert.equal(analyticsCollectionStatus({ ...ENV, MIXPANEL_INGEST_SECRET: 'secret\r\nInjected: yes' }).status, 'not_configured');
  assert.equal(analyticsCollectionStatus(ENV).status, 'ready');
  assert.equal(analyticsReportingStatus({ ...ENV, MIXPANEL_PROJECT_TIMEZONE: undefined }).status, 'not_configured');
  assert.equal(analyticsReportingStatus({ ...ENV, MIXPANEL_QUERY_SECRET: undefined }).status, 'not_configured');
  assert.equal(analyticsPrivacyStatus(ENV).status, 'not_configured');
  assert.equal(analyticsProfileStatus(ENV).status, 'disabled');
});

test('random request and page-session identifiers use separate namespaces', () => {
  const request = createRequestAnalyticsId(), web = createWebAnalyticsId();
  assert.match(request, /^r_[0-9a-f-]{36}$/);
  assert.match(web, /^w_[0-9a-f-]{36}$/);
  assert.notEqual(request, createRequestAnalyticsId());
});

test('profile HMAC uses a dedicated key and activation generation, never the raw ID', async () => {
  const raw = 'private-profile-id', generation = INSERT;
  const actual = await createProfileAnalyticsId(PRIVATE_ENV, raw, generation);
  const expected = `p_${createHmac('sha256', Buffer.from(KEY, 'base64')).update(`shortstop:analytics:profile:v1\0${raw.length}:${raw}\0${generation}`).digest('hex')}`;
  assert.equal(actual, expected);
  assert.equal(actual, await createProfileAnalyticsId(PRIVATE_ENV, raw, generation));
  assert.notEqual(actual, await createProfileAnalyticsId(PRIVATE_ENV, raw, '12345678-1234-4123-8123-123456789abd'));
  assert.notEqual(actual, await createProfileAnalyticsId(PRIVATE_ENV, 'another-profile', generation));
  assert.equal(await createProfileAnalyticsId({ ...PRIVATE_ENV, ANALYTICS_PRIVACY_READY: 'false' }, raw), null);
  assert.equal(await createProfileAnalyticsId({ ...PRIVATE_ENV, MIXPANEL_GDPR_TOKEN: undefined }, raw), null);
  assert.equal(await createProfileAnalyticsId(PRIVATE_ENV, raw, 'email@example.com'), null);
  assert.equal(analyticsIdentityKey('private-profile-id'), null);
});

test('outgoing event projection strips all arbitrary content and private/reserved fields', () => {
  const e = event();
  const safe = sanitizeAnalyticsEvent({ ...e, rawQuestion: 'secret question', properties: { ...e.properties,
    question: 'secret question', answer: 'source prose', email: 'test@example.com', url: 'https://private.example/path',
    profile: { teams: ['private'] }, token: 'secret-token', distinct_id: 'raw-profile', $ip: '192.0.2.1', ip: '192.0.2.2',
    $browser: 'arbitrary user agent', $current_url: 'https://private.example/?token=x', context_updated: true,
  } }, NOW);
  assert.ok(safe);
  assert.deepEqual(Object.keys(safe.properties).sort(), ['$insert_id', 'ip', 'context_updated', 'distinct_id', 'duration_ms', 'host',
    'identity_kind', 'outcome', 'schema_version', 'surface', 'time', 'tool', 'traffic'].sort());
  assert.equal(safe.properties.ip, 0);
  assert.equal(safe.properties.$ip, undefined);
  assert.equal(safe.properties.time, NOW / 1000);
  assert.equal(JSON.stringify(safe).includes('secret'), false);
});

test('event sanitizer refuses raw identities, unsafe event names and inconsistent identity namespaces', () => {
  for (const patch of [{ distinctId: 'raw-profile-id' }, { event: 'raw question' }, { insertId: 'secret' }, { identityKind: 'person' },
    { distinctId: `w_${INSERT}` }, { traffic: 'owner-email@example.com' }, { time: NOW + 5001 }, { time: -1 }]) {
    assert.equal(sanitizeAnalyticsEvent(event(patch), NOW), null);
  }
  assert.equal(sanitizeAnalyticsEvent(event({ properties: { ...event().properties, tool: 'https://private.example' } }), NOW), null);
});

test('optional event fields are bounded and unknown values omitted', () => {
  const safe = sanitizeAnalyticsEvent(event({ properties: { ...event().properties, partial: 'yes', source_count: NaN,
    missing_count: -1, cache_age_s: Infinity, read_age_s: 31_536_001, lag_basis: 'cache', lag_s: 4,
    answer_type: 'slate', status: 502, connected: true, api_route: 'ask', error_code: 'email@example.com',
  } }), NOW)!;
  assert.equal(safe.properties.status, 502);
  assert.equal(safe.properties.answer_type, 'slate');
  assert.equal(safe.properties.connected, true);
  assert.equal(safe.properties.api_route, 'ask');
  for (const key of ['partial', 'source_count', 'missing_count', 'cache_age_s', 'read_age_s', 'lag_basis', 'error_code']) assert.equal(key in safe.properties, false);
});

test('web and profile events have separate strict property allowlists', () => {
  const web = sanitizeAnalyticsEvent(event({ event: 'shortstop_web', identityKind: 'web_session', distinctId: `w_${INSERT}`,
    properties: { action: 'copy_mcp', page: 'home', profile_id: 'raw-profile', text: 'private' } }), NOW);
  assert.equal(web?.properties.action, 'copy_mcp');
  assert.equal(web?.properties.profile_id, undefined);
  assert.equal(sanitizeAnalyticsEvent(event({ event: 'shortstop_web', properties: { action: 'copy_mcp', page: 'home' } }), NOW), null);
  const profile = sanitizeAnalyticsEvent(event({ event: 'shortstop_profile', properties: { action: 'pause', surface: 'api', host: 'codex', outcome: 'success', user_input: 'private' } }), NOW);
  assert.equal(profile?.properties.action, 'pause');
  assert.equal(profile?.properties.user_input, undefined);
});

test('disabled and not-configured delivery performs no fetch', async () => {
  assert.equal((await sendAnalyticsEvents({}, [event()], { fetch: noNetwork, now: () => NOW })).status, 'disabled');
  assert.equal((await sendAnalyticsEvents({ ANALYTICS_ENABLED: 'true' }, [event()], { fetch: noNetwork, now: () => NOW })).status, 'not_configured');
});

test('all analytics egress remains unconfigured until deployed hybrid transport is explicitly verified', async () => {
  const unverified = { ...PRIVATE_ENV, MIXPANEL_TRANSPORT_READY: undefined };
  for (const capability of [analyticsCollectionStatus(unverified), analyticsReportingStatus(unverified), analyticsPrivacyStatus(unverified), analyticsProfileStatus(unverified)]) {
    assert.equal(capability.status, 'not_configured');
    assert.equal(capability.missing.includes('hybrid_transport_verification'), true);
  }
  assert.equal((await sendAnalyticsEvents(unverified, [event()], { fetch: noNetwork, now: () => NOW })).status, 'not_configured');
  assert.equal((await queryMixpanel(unverified, 'segmentation', {}, { fetch: noNetwork })).ok, false);
  assert.equal((await submitAnalyticsPrivacyJob(unverified, 'deletion', [PROFILE_ID], { fetch: noNetwork })).ok, false);
  assert.equal((await checkAnalyticsPrivacyJob(unverified, 'deletion', '1234', { fetch: noNetwork })).ok, false);
  assert.equal(await createProfileAnalyticsId(unverified, 'local-profile'), null);
  const report = await getOpsReport(unverified, {}, { fetch: noNetwork, now: () => NOW });
  assert.equal(report.status, 'not_configured');
  assert.equal(report.sections.overview.data, null);
  assert.equal(report.validUntil, null);
});

test('ingestion uses regional fixed strict import, separate Basic auth, dedup and no ambient credentials', async () => {
  for (const [region, host] of [['us', 'api.mixpanel.com'], ['eu', 'api-eu.mixpanel.com'], ['in', 'api-in.mixpanel.com']]) {
    const spy: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.hostname, host);
      assert.equal(url.pathname, '/import');
      assert.equal(url.searchParams.get('strict'), '1');
      assert.equal(url.searchParams.get('ip'), '0');
      assert.equal(url.searchParams.get('project_id'), '123');
      assert.equal(init?.redirect, 'manual');
      assert.equal(init?.credentials, 'omit');
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('authorization'), `Basic ${Buffer.from('ingest:ingest-secret').toString('base64')}`);
      assert.equal(headers.has('cookie'), false);
      const body = JSON.parse(String(init?.body));
      assert.equal(body[0].properties.$insert_id, INSERT);
      assert.equal(body[0].properties.distinct_id, REQUEST_ID);
      assert.equal(body[0].properties.time, NOW / 1000);
      return ok();
    };
    assert.deepEqual(await sendAnalyticsEvents({ ...ENV, MIXPANEL_REGION: region }, [event()], { fetch: spy, now: () => NOW }),
      { status: 'sent', accepted: 1, dropped: 0, attempts: 1, reason: null });
  }
});

test('stable profile delivery is refused unless erasure workflow is ready', async () => {
  const e = event({ identityKind: 'connected_profile', distinctId: PROFILE_ID });
  assert.equal((await sendAnalyticsEvents(ENV, [e], { fetch: noNetwork, now: () => NOW })).reason, 'profile_privacy');
  assert.equal((await sendAnalyticsEvents(PRIVATE_ENV, [e], { fetch: async () => ok(), now: () => NOW })).status, 'sent');
});

test('narrow project-token ingestion omits project_id and never sends admin credentials', async () => {
  const env = { ...ENV, MIXPANEL_PROJECT_TOKEN: 'scoped-project-token', MIXPANEL_INGEST_USERNAME: undefined, MIXPANEL_INGEST_SECRET: undefined };
  assert.equal(analyticsCollectionStatus(env).status, 'ready');
  const result = await sendAnalyticsEvents(env, [event()], { now: () => NOW, fetch: async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.searchParams.has('project_id'), false);
    assert.equal(url.searchParams.get('strict'), '1');
    assert.equal(new Headers(init?.headers).get('authorization'), `Basic ${Buffer.from('scoped-project-token:').toString('base64')}`);
    assert.equal(JSON.parse(String(init?.body))[0].properties.ip, 0);
    return ok();
  } });
  assert.equal(result.status, 'sent');
});

test('only transient HTTP failures retry; payload identity/time/dedup stays byte-identical', async () => {
  for (const status of [429, 502, 503]) {
    const bodies: string[] = [];
    const result = await sendAnalyticsEvents(ENV, [event()], { now: () => NOW, fetch: async (_input, init) => {
      bodies.push(String(init?.body));
      return bodies.length === 1 ? Response.json({ error: 'private vendor text' }, { status }) : ok();
    } });
    assert.equal(result.status, 'sent');
    assert.equal(result.attempts, 2);
    assert.equal(bodies[0], bodies[1]);
  }
  for (const status of [400, 401, 403, 500]) {
    let calls = 0;
    const result = await sendAnalyticsEvents(ENV, [event()], { now: () => NOW, fetch: async () => { calls++; return Response.json({ error: 'vendor secret' }, { status }); } });
    assert.equal(calls, 1);
    assert.equal(result.status, 'failed');
    assert.equal(JSON.stringify(result).includes('secret'), false);
  }
});

test('ingestion requires full strict acknowledgement; success status alone is insufficient', async () => {
  for (const body of [{ status: 1 }, { code: 200, status: 'OK', num_records_imported: 0 }, { code: 200, status: 'OK', num_records_imported: 2 }, { code: 200, status: 'OK' }]) {
    const result = await sendAnalyticsEvents(ENV, [event()], { now: () => NOW, fetch: async () => Response.json(body) });
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'invalid_response');
  }
});

test('strict import partial validation failures preserve only the acknowledged count and never retry invalid records', async () => {
  let calls = 0;
  const result = await sendAnalyticsEvents(ENV, [event(), event({ insertId: '12345678-1234-4123-8123-123456789abd' })], { now: () => NOW,
    fetch: async () => { calls++; return Response.json({ code: 400, status: 'Bad Request', num_records_imported: 1,
      failed_records: [{ field: 'private email', message: 'secret vendor detail' }] }, { status: 400 }); },
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.accepted, 1);
  assert.equal(result.dropped, 1);
  assert.equal(calls, 1);
  assert.equal(JSON.stringify(result).includes('secret'), false);
});

test('vendor redirects are exposed for rejection and never followed with credentials or telemetry', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    let calls = 0;
    const fetcher: typeof fetch = async (_input, init) => {
      calls++;
      assert.equal(init?.redirect, 'manual');
      return new Response(null, { status, headers: { location: 'https://untrusted.example/collect' } });
    };
    const result = await sendAnalyticsEvents(ENV, [event()], { now: () => NOW, fetch: fetcher });
    assert.equal(calls, 1);
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'http');
  }
});

test('batches and responses are bounded, malformed/network input fails open', async () => {
  assert.equal((await sendAnalyticsEvents(ENV, Array.from({ length: 26 }, () => event()), { fetch: noNetwork, now: () => NOW })).reason, 'batch_limit');
  assert.equal((await sendAnalyticsEvents(ENV, [event({ distinctId: 'private' })], { fetch: noNetwork, now: () => NOW })).reason, 'invalid_event');
  assert.equal((await sendAnalyticsEvents(ENV, [event()], { fetch: async () => new Response('x'.repeat(8193)), now: () => NOW })).reason, 'response_too_large');
  assert.equal((await sendAnalyticsEvents(ENV, [event()], { fetch: async () => new Response('not JSON'), now: () => NOW })).reason, 'invalid_response');
  assert.equal((await sendAnalyticsEvents(ENV, [event()], { fetch: async () => { throw Error('secret failure text'); }, now: () => NOW })).reason, 'network');
});

test('a fetcher that ignores abort cannot block the caller indefinitely', async () => {
  const start = Date.now();
  const result = await sendAnalyticsEvents(ENV, [event()], { fetch: () => new Promise(() => {}), now: () => NOW });
  assert.equal(result.reason, 'timeout');
  assert.ok(Date.now() - start < 1500);
});

test('inflight delivery is bounded independently of caller concurrency', async () => {
  let release!: () => void;
  const block = new Promise<void>(resolve => { release = resolve; });
  const deps = { fetch: (async () => { await block; return ok(); }) as typeof fetch, now: () => NOW };
  const pending = Array.from({ length: 4 }, () => sendAnalyticsEvents(ENV, [event()], deps));
  assert.equal((await sendAnalyticsEvents(ENV, [event()], deps)).status, 'busy');
  release();
  const results = await Promise.all(pending);
  assert.equal(results.every(result => result.status === 'sent'), true);
});

test('query client closes endpoint/region/auth and overrides caller project parameters', async () => {
  const reply = await queryMixpanel({ ...ENV, MIXPANEL_REGION: 'eu', MIXPANEL_WORKSPACE_ID: '456' }, 'segmentation', { project_id: 'evil', event: 'shortstop_request' }, {
    fetch: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://eu.mixpanel.com');
      assert.equal(url.pathname, '/api/query/segmentation');
      assert.equal(url.searchParams.get('project_id'), '123');
      assert.equal(url.searchParams.get('workspace_id'), '456');
      assert.equal(new Headers(init?.headers).get('authorization'), `Basic ${Buffer.from('read:read-secret').toString('base64')}`);
      return Response.json({ data: { series: [], values: {} } });
    },
  });
  assert.equal(reply.ok, true);
  assert.equal((await queryMixpanel(ENV, '../private' as never, {}, { fetch: noNetwork })).ok, false);
});

test('query transport caps concurrency across different reports and bounds its waiting queue', async () => {
  let active = 0, peak = 0, calls = 0;
  const fetcher: typeof fetch = async () => {
    active++; calls++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 8));
    active--;
    return Response.json({ data: { series: [], values: {} } });
  };
  const replies = await Promise.all(Array.from({ length: 18 }, (_, i) => queryMixpanel(ENV, 'segmentation', { event: 'shortstop_request', marker: String(i) }, { fetch: fetcher })));
  assert.equal(peak, 4);
  assert.equal(calls, 12);
  assert.equal(replies.filter(reply => !reply.ok && reply.reason === 'rate_limited').length, 6);
});

test('GDPR jobs use separate Bearer auth, fixed residency hosts and only profile HMACs', async () => {
  let calls = 0;
  const spy: typeof fetch = async (input, init) => {
    calls++;
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://in.mixpanel.com');
    assert.equal(url.pathname, '/api/app/data-deletions/v3.0/');
    assert.equal(url.searchParams.get('token'), 'project-token');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer gdpr-secret');
    assert.equal(init?.redirect, 'manual');
    assert.deepEqual(JSON.parse(String(init?.body)), { compliance_type: 'GDPR', distinct_ids: [PROFILE_ID] });
    return Response.json({ status: 'ok', results: [{ tracking_id: '1234567890', status: 'PENDING', requesting_user: 'private@example.com', destination_url: 'https://private.example' }] });
  };
  const reply = await submitAnalyticsPrivacyJob({ ...PRIVATE_ENV, MIXPANEL_REGION: 'in' }, 'deletion', [PROFILE_ID], { fetch: spy });
  assert.deepEqual(reply, { ok: true, jobs: [{ trackingId: '1234567890', state: 'PENDING' }] });
  assert.equal(calls, 1);
  assert.equal((await submitAnalyticsPrivacyJob(PRIVATE_ENV, 'deletion', ['raw-profile'], { fetch: noNetwork })).ok, false);
  assert.equal((await submitAnalyticsPrivacyJob(PRIVATE_ENV, 'deletion', [PROFILE_ID, PROFILE_ID], { fetch: noNetwork })).ok, false);
  assert.equal((await submitAnalyticsPrivacyJob(ENV, 'deletion', [PROFILE_ID], { fetch: noNetwork })).ok, false);
});

test('privacy job polling reports completion only from an explicit vendor state and exposes no export URL', async () => {
  const reply = await checkAnalyticsPrivacyJob(PRIVATE_ENV, 'retrieval', '1234', { fetch: async (input, init) => {
    assert.equal(new URL(String(input)).pathname, '/api/app/data-retrievals/v3.0/1234/');
    assert.equal(init?.method, 'GET');
    return Response.json({ status: 'ok', results: { status: 'SUCCESS', result: 'private data', destination_url: 'https://private.example' } });
  } });
  assert.deepEqual(reply, { ok: true, jobs: [{ trackingId: '1234', state: 'SUCCESS' }] });
  assert.equal((await checkAnalyticsPrivacyJob(PRIVATE_ENV, 'deletion', '../private', { fetch: noNetwork })).ok, false);
  assert.equal((await checkAnalyticsPrivacyJob(PRIVATE_ENV, 'deletion', '1234', { fetch: async () => Response.json({ status: 'ok', results: { status: 'invented' } }) })).ok, false);
});

test('privacy acknowledgements for a different project, subject or tracking ID never confirm this job', async () => {
  for (const results of [{ status: 'SUCCESS', tracking_id: 'different-job' }, { status: 'SUCCESS', project_id: 999 }]) {
    assert.equal((await checkAnalyticsPrivacyJob(PRIVATE_ENV, 'deletion', '1234', { fetch: async () => Response.json({ status: 'ok', results }) })).ok, false);
  }
  for (const patch of [{ project_id: 999 }, { distinct_ids: [`p_${'b'.repeat(64)}`] }]) {
    assert.equal((await submitAnalyticsPrivacyJob(PRIVATE_ENV, 'deletion', [PROFILE_ID], { fetch: async () => Response.json({ status: 'ok', results: [
      { status: 'PENDING', tracking_id: '1234', ...patch },
    ] }) })).ok, false);
  }
});

function reportFetch(options: { failDimension?: string; poisonDimension?: string; empty?: boolean; profiles?: boolean } = {}): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input)), dimension = url.searchParams.get('on')?.match(/properties\["([^"]+)"\]/)?.[1];
    assert.equal(url.origin, 'https://mixpanel.com');
    assert.equal(init?.method, 'GET');
    assert.equal(url.searchParams.get('where')?.includes('test'), false);
    if (options.failDimension === dimension && dimension) return Response.json({ secret: 'vendor error' }, { status: 503 });
    if (url.pathname.endsWith('/retention')) {
      assert.ok(url.searchParams.get('born_where')?.includes('connected_profile'));
      return Response.json({
        '2026-11-01': { first: 5, counts: Array.from({ length: 31 }, (_, i) => i === 1 ? 3 : i === 7 ? 2 : i === 30 ? 1 : 0) },
        '2026-12-15': { first: 5, counts: Array.from({ length: 31 }, () => 5) },
      });
    }
    if (url.pathname.endsWith('/average')) return Response.json({ status: 'ok', results: { '2026-12-15': 100, '2026-12-16': 200 } });
    if (url.searchParams.get('type') === 'unique') {
      assert.ok(url.searchParams.get('where')?.includes('connected_profile'));
      assert.equal(url.searchParams.has('unit'), false);
      assert.equal(url.searchParams.get('interval'), '30');
      return Response.json({ data: { series: ['2026-11-17'], values: { shortstop_request: { '2026-11-17': 3 } } } });
    }
    const buckets: Record<string, Record<string, Record<string, number>>> = {
      outcome: { success: { '2026-12-15': 8, '2026-12-16': 1 }, error: { '2026-12-16': 1 } },
      tool: { get_game: { '2026-12-15': 8, '2026-12-16': 2 } },
      surface: { mcp: { '2026-12-15': 8, '2026-12-16': 2 } },
      host: { chatgpt: { '2026-12-15': 8, '2026-12-16': 2 } },
      freshness: { fresh: { '2026-12-15': 8 }, unavailable: { '2026-12-16': 2 } },
      partial: { true: { '2026-12-16': 2 }, false: { '2026-12-15': 8 } },
      continued: { true: { '2026-12-16': 2 }, false: { '2026-12-15': 3 } },
      context_updated: { true: { '2026-12-15': 4 }, false: { '2026-12-16': 1 } },
      identity_kind: { request: { '2026-12-15': 8, '2026-12-16': 2 } },
      action: { create: { '2026-12-15': 2 }, connect: { '2026-12-16': 1 }, learn: { '2026-12-16': 3 } },
    };
    const values = options.empty ? {} : options.poisonDimension === dimension ? { 'private@example.com': { '2026-12-16': 10 } } : buckets[dimension ?? ''] ?? {};
    return Response.json({ data: { series: options.empty ? [] : ['2026-12-15', '2026-12-16'], values } });
  };
}

test('reports expose disabled/unconfigured distinctly and never fetch or fabricate zero metrics', async () => {
  resetAnalyticsReportCache();
  const off = await getOpsReport({}, {}, { fetch: noNetwork, now: () => NOW });
  assert.equal(off.status, 'disabled');
  assert.equal(off.scope, 'internal');
  assert.equal(off.sections.overview.data, null);
  assert.equal(off.validUntil, null);
  assert.equal(off.mixpanelUrl, null);
  const missing = await getOpsReport({ ANALYTICS_ENABLED: 'true' }, {}, { fetch: noNetwork, now: () => NOW });
  assert.equal(missing.status, 'not_configured');
  assert.equal(missing.sections.daily.data, null);
});

test('report metrics derive real counts and denominators; anonymous requests never become profiles', async () => {
  resetAnalyticsReportCache();
  const report = await getOpsReport(ENV, { period: '7d', scope: 'internal' }, { fetch: reportFetch(), now: () => NOW });
  assert.equal(report.status, 'partial');
  const metrics = Object.fromEntries(report.sections.overview.data!.map(item => [item.key, item]));
  assert.equal(metrics.requests.value, 10);
  assert.equal(metrics.success_percent.value, 90);
  assert.equal(metrics.success_percent.denominator, 10);
  assert.equal(metrics.mean_latency_ms.value, 120);
  assert.equal(metrics.connected_profiles.value, null);
  assert.equal(metrics.request_scoped_requests.value, 10);
  assert.equal(metrics.profile_linked_requests.value, 0);
  assert.equal(metrics.profile_create.value, 2);
  assert.equal(metrics.profile_connect.value, 1);
  assert.equal(metrics.profile_learn.value, 3);
  assert.equal(report.sections.retention.status, 'not_configured');
  assert.equal(report.sections.daily.data!.length, 7);
  assert.equal(report.sections.daily.data!.at(-1)?.requests, 2);
  assert.equal(report.sourceUpdatedAt, null);
  assert.equal(report.validUntil, new Date(NOW + 300000).toISOString());
  assert.equal(report.sections.quality.data!.find(item => item.key === 'partial_percent')!.value, 20);
  assert.equal(report.sections.context.data!.find(item => item.key === 'continued_percent')!.value, 40);
  assert.equal(report.sections.delivery.status, 'not_configured');
});

test('successful empty analytics has actual zero counts and undefined percentage denominators', async () => {
  resetAnalyticsReportCache();
  const report = await getOpsReport(ENV, {}, { fetch: reportFetch({ empty: true }), now: () => NOW });
  const metrics = Object.fromEntries(report.sections.overview.data!.map(item => [item.key, item.value]));
  assert.equal(metrics.requests, 0);
  assert.equal(metrics.success_percent, null);
  assert.equal(metrics.mean_latency_ms, null);
  assert.equal(report.sections.quality.data!.find(item => item.key === 'fresh_percent')!.value, null);
});

test('a failed report section stays unavailable, without dropping private vendor strings into UI', async () => {
  resetAnalyticsReportCache();
  const report = await getOpsReport(ENV, {}, { fetch: reportFetch({ failDimension: 'tool' }), now: () => NOW });
  assert.equal(report.sections.overview.status, 'ready');
  assert.equal(report.sections.breakdowns.status, 'unavailable');
  assert.equal(report.sections.breakdowns.data, null);
  assert.equal(JSON.stringify(report).includes('vendor error'), false);
});

test('unknown vendor dimension labels reject that section instead of exposing private data', async () => {
  resetAnalyticsReportCache();
  const report = await getOpsReport(ENV, {}, { fetch: reportFetch({ poisonDimension: 'host' }), now: () => NOW });
  assert.equal(report.sections.breakdowns.status, 'unavailable');
  assert.equal(report.sections.breakdowns.reason, 'invalid_response');
  assert.equal(JSON.stringify(report).includes('private@example.com'), false);
});

test('profile retention excludes anonymous traffic, counts whole-range uniques and leaves immature intervals null', async () => {
  resetAnalyticsReportCache();
  const report = await getOpsReport(PRIVATE_ENV, { period: '30d' }, { fetch: reportFetch({ profiles: true }), now: () => NOW });
  assert.equal(report.sections.overview.data!.find(item => item.key === 'connected_profiles')!.value, 3);
  assert.equal(report.sections.retention.status, 'ready');
  const [mature, immature] = report.sections.retention.data!.cohorts;
  assert.deepEqual([mature.day1, mature.day7, mature.day30], [60, 40, 20]);
  assert.deepEqual([immature.day1, immature.day7, immature.day30], [null, null, null]);
  assert.equal(report.sections.retention.data!.identity, 'connected_profile');
});

test('all traffic excludes test events and controlled selectors never become arbitrary expressions', async () => {
  resetAnalyticsReportCache();
  let seen = 0;
  const wrapped: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const filter = url.searchParams.get('where')!;
    assert.equal(filter, '(properties["traffic"] == "production" or properties["traffic"] == "internal")');
    seen++;
    return reportFetch({ empty: true })(input, init);
  };
  const report = await getOpsReport(ENV, { scope: 'all' }, { fetch: wrapped, now: () => NOW });
  assert.equal(report.scope, 'all');
  assert.equal(seen, 11);
});

test('cached analytics retains its original query/deadline and never resurrects after failed refresh', async t => {
  resetAnalyticsReportCache();
  let calls = 0, unavailable = false;
  const fake = reportFetch();
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    calls++;
    return unavailable ? new Response(null, { status: 503 }) : fake(input, init);
  });
  const first = await getOpsReport(ENV, {}, { now: () => NOW });
  assert.equal(calls, 11);
  const cached = await getOpsReport(ENV, {}, { now: () => NOW + 299999 });
  assert.equal(calls, 11);
  assert.equal(cached.queriedAt, first.queriedAt);
  assert.equal(cached.validUntil, first.validUntil);
  cached.sections.overview.data![0].value = 999;
  assert.notEqual((await getOpsReport(ENV, {}, { now: () => NOW + 1 })).sections.overview.data![0].value, 999);
  unavailable = true;
  const failed = await getOpsReport(ENV, {}, { now: () => NOW + 300001 });
  assert.equal(calls, 22);
  assert.equal(failed.status, 'unavailable');
  assert.equal(failed.sections.overview.data, null);
  assert.equal(failed.validUntil, null);
});

test('concurrent identical reports coalesce without exceeding four vendor queries at once', async t => {
  resetAnalyticsReportCache();
  let active = 0, peak = 0, calls = 0;
  const fake = reportFetch();
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    active++; calls++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 4));
    try { return await fake(input, init); } finally { active--; }
  });
  const reports = await Promise.all(Array.from({ length: 5 }, () => getOpsReport(ENV, {}, { now: () => NOW })));
  assert.equal(calls, 11);
  assert.equal(peak, 4);
  assert.equal(reports.every(report => report.sections.overview.status === 'ready'), true);
});

test('report query budget fails clearly without issuing extra vendor work', async () => {
  resetAnalyticsReportCache();
  let calls = 0;
  const fake = reportFetch();
  const fetcher: typeof fetch = async (input, init) => { calls++; return fake(input, init); };
  for (let i = 0; i < 4; i++) await getOpsReport(ENV, {}, { fetch: fetcher, now: () => NOW });
  assert.equal(calls, 44);
  const blocked = await getOpsReport(ENV, {}, { fetch: fetcher, now: () => NOW });
  assert.equal(calls, 44);
  assert.equal(blocked.status, 'unavailable');
  assert.equal(blocked.sections.overview.reason, 'query_budget');
  assert.equal(blocked.validUntil, null);
});

test('saved funnel labels come from approved actual report labels rather than guessed step position', async () => {
  resetAnalyticsReportCache();
  const fake = reportFetch({ empty: true });
  const fetcher: typeof fetch = async (input, init) => new URL(String(input)).pathname.endsWith('/funnels') ? Response.json({ data: { '2026-12-10': { steps: [
    { count: 10, event: 'shortstop_web', step_label: 'private@example.com' },
    { count: 4, event: '$custom_event:123', step_label: 'copy_mcp' },
  ] } } }) : fake(input, init);
  const report = await getOpsReport({ ...ENV, MIXPANEL_WEBSITE_FUNNEL_ID: '123' }, {}, { fetch: fetcher, now: () => NOW });
  assert.equal(report.sections.websiteFunnel.status, 'ready');
  assert.deepEqual(report.sections.websiteFunnel.data!.steps.map(step => step.label), ['Step 1', 'Copied MCP address']);
  assert.equal(report.sections.websiteFunnel.data!.conversionPercent, 40);
  assert.equal(JSON.stringify(report).includes('private@example.com'), false);
});

test('saved funnel events outside the declared analytics event family are unavailable', async () => {
  resetAnalyticsReportCache();
  const fake = reportFetch({ empty: true });
  const fetcher: typeof fetch = async (input, init) => new URL(String(input)).pathname.endsWith('/funnels') ? Response.json({ data: { '2026-12-10': { steps: [
    { count: 10, event: 'Other project signup' }, { count: 4, event: 'Other project purchase' },
  ] } } }) : fake(input, init);
  const report = await getOpsReport({ ...ENV, MIXPANEL_WEBSITE_FUNNEL_ID: '123' }, {}, { fetch: fetcher, now: () => NOW });
  assert.equal(report.sections.websiteFunnel.status, 'unavailable');
  assert.equal(report.sections.websiteFunnel.reason, 'invalid_response');
});
