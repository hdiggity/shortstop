// Completion boundaries use local tools and clocks; no analytics or source service is contacted.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { analyticsApiRoute, analyticsHost, analyticsTraffic, createUsageObserver, lookupProperties, profileActions } from '../src/analytics/instrument.ts';
import type { InstrumentationEnv, UsageOptions } from '../src/analytics/instrument.ts';
import type { AnalyticsEvent } from '../src/analytics/schema.ts';
import { fail, ok } from '../src/mcp/answer.ts';
import { NO_SURFACE } from '../src/mcp/contracts.ts';
import { handleMcp } from '../src/mcp/protocol.ts';
import type { McpEnv, McpServer, Tool, ToolContext, ToolResult, ToolUsageCompletion } from '../src/mcp/types.ts';

const NOW = Date.parse('2026-12-16T10:00:00.000Z');
const READY: InstrumentationEnv = { ANALYTICS_ENABLED: 'true', MIXPANEL_TRANSPORT_READY: 'true', MIXPANEL_REGION: 'us', MIXPANEL_PROJECT_ID: '1',
  MIXPANEL_INGEST_USERNAME: 'local-fixture', MIXPANEL_INGEST_SECRET: 'local-fixture' };
let clock = NOW;
let observed: ToolUsageCompletion[];

function current(at = clock, text = 'private answer'): ToolResult {
  return ok({ type: 'feed', as_of: new Date(at).toISOString(), fresh_until: new Date(at + 1000).toISOString(), stale: false,
    sources: [{ id: 'test', name: 'Private source', url: 'https://example.test/private', read_at: new Date(at).toISOString() }] }, text);
}

function tool(name: string, run: Tool['run']): Tool {
  return { def: { name, title: name, description: 'Local fixture.', inputSchema: {}, outputSchema: {},
    annotations: { title: name, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } }, run };
}

function server(tools: Tool[]): McpServer {
  return { info: { name: 'shortstop', title: 'Shortstop', version: '1', description: 'Local fixture.', websiteUrl: 'https://shortstop.sh' },
    instructions: '', tools, resources: [], read: () => null };
}

function context(over: Partial<ToolContext> = {}): ToolContext {
  return { env: {} as McpEnv, now: () => clock, registry: async () => { throw new Error('unused'); },
    admit: async () => true, onUsage: (completion) => { observed.push(completion); }, ...over };
}

function call(name: string, id = 1): Record<string, unknown> {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } };
}

async function post(body: unknown, tools: Tool[], ctx = context()): Promise<any> {
  const request = new Request('https://shortstop.sh/mcp', { method: 'POST', headers: { 'content-type': 'application/json', 'mcp-protocol-version': '2025-03-26' }, body: JSON.stringify(body) });
  const response = await handleMcp(request, server(tools), ctx);
  assert.equal(response.status, 200);
  return response.json();
}

beforeEach(() => {
  clock = NOW;
  observed = [];
  mock.method(console, 'log', () => {});
});
afterEach(() => mock.restoreAll());

test('MCP completion describes the final guarded wire result, including facts expiring during a call', async () => {
  const body = await post(call('get_game'), [tool('get_game', async () => { const result = current(); clock += 1000; return result; })]);
  assert.equal(observed.length, 1);
  assert.deepEqual(observed[0].result, body.result);
  assert.equal(observed[0].result.structuredContent.error?.code, 'source-down');
  assert.equal(observed[0].started, NOW);
  assert.equal(observed[0].finished, NOW + 1000);
  assert.equal(observed[0].status, 200);
  assert.ok(!JSON.stringify(observed[0].result).includes('private answer'));
});

test('a legacy batch observes each result only after later calls can expire earlier facts', async () => {
  let runs = 0;
  const body = await post([call('get_game'), call('get_game', 2)], [tool('get_game', async () => {
    if (++runs === 2) clock += 1000;
    return current();
  })]);
  assert.equal(observed.length, 2);
  assert.deepEqual(observed.map((item) => item.result), body.map((item: any) => item.result));
  assert.equal(observed[0].result.isError, true);
  assert.equal(observed[1].result.isError, undefined);
  assert.equal(observed[0].finished, NOW + 1000);
});

test('nested tools inside ask_sports produce one outer completion', async () => {
  const child = tool('get_game', async () => current());
  const outer = tool('ask_sports', async (args, ctx) => child.run(args, ctx));
  const body = await post(call('ask_sports'), [outer, child]);
  assert.equal(body.result.isError, undefined);
  assert.equal(observed.length, 1);
  assert.equal(observed[0].tool, 'ask_sports');
});

test('admission and thrown tools are observed as their final bounded errors', async () => {
  const tools = [tool('get_game', async () => { throw new Error('private question'); })];
  const refused = await post(call('get_game'), tools, context({ admit: async () => false }));
  assert.equal(refused.result.structuredContent.error.code, 'busy');
  const failed = await post(call('get_game'), tools);
  assert.equal(failed.result.structuredContent.error.code, 'source-down');
  assert.deepEqual(observed.map((item) => item.result.structuredContent.error?.code), ['busy', 'source-down']);
});

test('a completion observer failure cannot change the served tool result', async () => {
  const body = await post(call('get_game'), [tool('get_game', async () => current())], context({ onUsage: () => { throw new Error('observer failed'); } }));
  assert.equal(body.result.isError, undefined);
  assert.equal(body.result.structuredContent.answer, 'private answer');
});

test('unknown tools and metadata requests do not create product lookups', async () => {
  const body = await post(call('private unknown name'), []);
  assert.equal(body.error.code, -32602);
  await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, []);
  assert.deepEqual(observed, []);
});

test('the usage projection exports bounded result metadata without private source or profile text', () => {
  const result = current(NOW - 250, 'private question and answer');
  Object.assign(result.structuredContent, { route: 'game', answered: true, partial: true, missing: ['private game id'],
    reusable: true, cache_age_s: 0.25, lag: { basis: 'source-stamp', seconds: 2.5 }, private_profile: { favorite: 'private favorite' } });
  result._meta = { 'shortstop/memory': { status: 'observed', duplicate: false, learned: 2, continued: true, context_updated: true,
    generated_turn_id: 'private turn', context: 'private context' }, 'shortstop/view': { key: 'private game key' } };
  const properties = lookupProperties({ tool: 'ask_sports', started: NOW - 10, finished: NOW, status: 200, result },
    { ...NO_SURFACE, client: 'codex-mcp-client' }, true);
  assert.deepEqual(properties, { surface: 'mcp', tool: 'ask_sports', host: 'codex', outcome: 'success', duration_ms: 10, connected: true,
    status: 200, answer_type: 'feed', ask_route: 'game', answered: true, partial: true, missing_count: 1, source_count: 1,
    freshness: 'fresh', reusable: true, cache_age_s: 0.25, read_age_s: 0.25, remaining_freshness_s: 0.75,
    lag_basis: 'source', lag_s: 2.5, memory_status: 'observed', memory_duplicate: false, memory_learned: 2, continued: true, context_updated: true });
  assert.ok(!JSON.stringify(properties).includes('private'));
  assert.ok(!JSON.stringify(properties).includes('example.test'));
});

test('source lag remains unknown when only cache age is supplied', () => {
  const result = current();
  result.structuredContent.lag = { basis: 'cache', seconds: 12 };
  const properties = lookupProperties({ tool: 'get_game', started: NOW, finished: NOW, status: 200, result }, { ...NO_SURFACE }, false);
  assert.equal(properties.lag_basis, 'unknown');
  assert.equal(properties.lag_s, undefined);
  result.structuredContent.lag = { basis: 'none', seconds: null };
  assert.equal(lookupProperties({ tool: 'get_game', started: NOW, finished: NOW, status: 200, result }, { ...NO_SURFACE }, false).lag_s, undefined);
});

test('failed profile controls and static registry requests cannot dilute current sports freshness', () => {
  const result = fail('busy', 'Local fixture', 'Local fixture', '', NOW);
  for (const tool of ['get_profile', 'set_profile', 'link_profile', 'delete_profile', 'observe_user_turn', 'find_sports_sources']) {
    const projected = lookupProperties({ tool, started: NOW, finished: NOW, status: 200, result }, { ...NO_SURFACE }, true);
    assert.equal(projected.freshness, 'not_applicable', tool); assert.equal(projected.outcome, 'busy');
  }
  for (const tool of ['ask_sports', 'get_game', 'get_plays', 'list_games', 'read_sports_source', 'get_odds']) {
    assert.equal(lookupProperties({ tool, started: NOW, finished: NOW, status: 200, result }, { ...NO_SURFACE }, true).freshness, 'unavailable', tool);
  }
});

test('arbitrary route and host strings become bounded categories', () => {
  assert.equal(analyticsHost({ client: 'owner-sentinel@example.test secret', chatgpt: false }), 'other');
  assert.equal(analyticsHost({ client: null, chatgpt: false }), 'unknown');
  assert.equal(analyticsHost({ client: 'private custom client', chatgpt: true }), 'chatgpt');
  assert.equal(analyticsApiRoute('/api/source/private-source/private-endpoint'), 'source_read');
  assert.equal(analyticsApiRoute('/api/game/private-key/stream'), undefined);
  const result = current();
  result.structuredContent.route = 'private question';
  const properties = lookupProperties({ tool: 'private tool', started: NOW, finished: NOW, status: 200, result }, { ...NO_SURFACE }, false);
  assert.equal(properties.tool, 'unknown');
  assert.equal(properties.ask_route, undefined);
  assert.ok(!JSON.stringify(properties).includes('private'));
});

test('collection needs configuration, a Worker lifetime, an actual lookup and allowed privacy signals', () => {
  const execution = { waitUntil: (_task: Promise<unknown>) => { throw new Error('must not schedule'); } };
  const base: UsageOptions = { env: READY, request: new Request('https://shortstop.sh/mcp', { method: 'POST' }), surface: { ...NO_SURFACE }, execution };
  assert.equal(createUsageObserver({ ...base, env: {} }), undefined);
  assert.equal(createUsageObserver({ ...base, execution: undefined }), undefined);
  assert.equal(createUsageObserver({ ...base, caller: { grantId: 'private-grant' } }), undefined);
  for (const name of ['dnt', 'sec-gpc']) {
    assert.equal(createUsageObserver({ ...base, request: new Request('https://shortstop.sh/mcp', { method: 'POST', headers: { [name]: '1' } }) }), undefined);
  }
  for (const pathname of ['/api/health', '/api/board', '/api/game/private-key', '/api/game/private-key/events', '/api/game/private-key/stream', '/api/ops/analytics', '/replay']) {
    assert.equal(createUsageObserver({ ...base, surface: { ...NO_SURFACE, route: 'api' }, request: new Request(`https://shortstop.sh${pathname}`) }), undefined, pathname);
  }
  assert.equal(createUsageObserver({ ...base, surface: { ...NO_SURFACE, route: 'api' }, request: new Request('https://shortstop.sh/api/ask?q=private-question', { method: 'HEAD' }) }), undefined);
});

test('anonymous lookup delivery is scheduled after waitUntil with a fresh request identity', async () => {
  const pending: Promise<unknown>[] = [], sent: AnalyticsEvent[] = [];
  const observer = createUsageObserver({ env: READY, request: new Request('https://shortstop.sh/api/ask?q=private-question'),
    surface: { ...NO_SURFACE, route: 'api' }, execution: { waitUntil: (task) => { pending.push(task); } } },
  { send: async (_env, events) => { sent.push(...events); return { status: 'sent', accepted: events.length, dropped: 0, attempts: 1, reason: null }; } });
  assert.ok(observer);
  assert.equal(observer({ tool: 'ask_sports', started: NOW, finished: NOW, status: 200, result: current() }), undefined);
  assert.equal(sent.length, 0, 'the observer never performs transport synchronously');
  assert.equal(pending.length, 1);
  await Promise.all(pending);
  assert.equal(sent.length, 1);
  assert.match(sent[0].distinctId, /^r_[0-9a-f-]{36}$/);
  assert.equal(sent[0].identityKind, 'request');
  assert.equal(sent[0].traffic, 'internal');
  assert.equal(sent[0].event, 'shortstop_request');
  assert.equal(sent[0].properties.connected, false);
  assert.equal(sent[0].properties.api_route, 'ask');
  assert.ok(!JSON.stringify(sent).includes('private'));
});

test('an unavailable waitUntil prevents any delivery side effect', async () => {
  let sends = 0;
  const observer = createUsageObserver({ env: READY, request: new Request('https://shortstop.sh/mcp', { method: 'POST' }), surface: { ...NO_SURFACE },
    execution: { waitUntil: () => { throw new Error('lifetime unavailable'); } } },
  { send: async () => { sends++; throw new Error('must not send'); } });
  observer!({ tool: 'get_game', started: NOW, finished: NOW, status: 200, result: current() });
  await Promise.resolve();
  assert.equal(sends, 0);
});

test('a synchronous MCP batch shares one lifetime task and one anonymous vendor request', async () => {
  const pending: Promise<unknown>[] = [], batches: AnalyticsEvent[][] = [];
  const observer = createUsageObserver({ env: READY, request: new Request('https://shortstop.sh/mcp', { method: 'POST' }), surface: { ...NO_SURFACE },
    execution: { waitUntil: (task) => { pending.push(task); } } },
  { send: async (_env, events) => { batches.push([...events]); return { status: 'sent', accepted: events.length, dropped: 0, attempts: 1, reason: null }; } });
  for (let i = 0; i < 10; i++) observer!({ tool: 'get_game', started: NOW, finished: NOW, status: 200, result: current() });
  assert.equal(pending.length, 1);
  await Promise.all(pending);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 10);
  assert.equal(new Set(batches[0].map((event) => event.insertId)).size, 10);
});

test('connected usage dispatches only through the store guard and never falls back to direct transport', async () => {
  const pending: Promise<unknown>[] = [], guarded: Array<{ event: AnalyticsEvent; info: { grantId: string; started: number } }> = [];
  let direct = 0;
  const observer = createUsageObserver({ env: READY, request: new Request('https://shortstop.sh/mcp', { method: 'POST' }), surface: { ...NO_SURFACE },
    caller: { grantId: 'private-grant' }, execution: { waitUntil: (task) => { pending.push(task); } }, connected: async (event, info) => {
      guarded.push({ event, info }); throw new Error('consent changed');
    } }, { send: async () => { direct++; throw new Error('must not bypass store'); } });
  observer!({ tool: 'get_game', started: NOW, finished: NOW, status: 200, result: current() });
  await Promise.all(pending);
  assert.equal(direct, 0);
  assert.equal(guarded.length, 1);
  assert.deepEqual(guarded[0].info, { grantId: 'private-grant', started: NOW });
  assert.equal(guarded[0].event.identityKind, 'request', 'stable identity is supplied only within the guarded store path');
  assert.equal(guarded[0].event.event, 'shortstop_request');
  assert.equal(guarded[0].event.properties.connected, true);
  assert.ok(!JSON.stringify(guarded[0].event).includes('private'));
});

test('request traffic headers can exclude production but cannot promote an internal deployment', () => {
  const request = (value: string) => new Request('https://shortstop.sh/mcp', { headers: { 'x-shortstop-traffic': value } });
  assert.equal(analyticsTraffic({}, request('production')), 'internal');
  assert.equal(analyticsTraffic({ ANALYTICS_TRAFFIC: 'production' }, request('internal')), 'internal');
  assert.equal(analyticsTraffic({ ANALYTICS_TRAFFIC: 'production' }, request('test')), 'test');
  assert.equal(analyticsTraffic({ ANALYTICS_TRAFFIC: 'production' }, request('production')), 'production');
});

test('profile actions require actual learning and leave connection/link lifecycle events to the store', () => {
  const completion = { tool: 'link_profile', started: NOW, finished: NOW, status: 200,
    result: ok({ type: 'profile', as_of: new Date(NOW).toISOString(), stale: false, sources: [], profile: { code: 'private-code', expires_in: 600 } }, 'private code') };
  const lookup = lookupProperties(completion, { ...NO_SURFACE }, true);
  assert.deepEqual(profileActions(completion, lookup), [], 'making a code does not mean an app linked');
  completion.result.structuredContent.profile = {};
  assert.deepEqual(profileActions(completion, lookup), [], 'link transitions are counted intrinsically by the store');
  completion.tool = 'observe_user_turn';
  completion.result.structuredContent.observation = { enabled: true, duplicate: true, learned: 2 };
  assert.deepEqual(profileActions(completion, lookup), [], 'a retried observation is not new learning');
  completion.result.structuredContent.observation = { enabled: false, duplicate: false, learned: 2 };
  assert.deepEqual(profileActions(completion, lookup), [], 'paused learning is not learning');
  completion.result.structuredContent.observation = { enabled: true, duplicate: false, learned: 2 };
  assert.equal(profileActions(completion, lookup)[0].action, 'learn');
});

test('learning and recall events use the same guarded connected dispatcher as their final lookup', async () => {
  const pending: Promise<unknown>[] = [], events: AnalyticsEvent[] = [];
  const result = current();
  result._meta = { 'shortstop/memory': { status: 'observed', duplicate: false, learned: 1, continued: true, context_updated: true } };
  const observer = createUsageObserver({ env: READY, request: new Request('https://shortstop.sh/mcp', { method: 'POST' }), surface: { ...NO_SURFACE },
    caller: { grantId: 'private-grant' }, execution: { waitUntil: (task) => { pending.push(task); } },
    connected: async (event) => { events.push(event); } });
  observer!({ tool: 'ask_sports', started: NOW, finished: NOW, status: 200, result });
  assert.equal(pending.length, 1);
  await Promise.all(pending);
  assert.equal(events[0].event, 'shortstop_request');
  assert.deepEqual(events.slice(1).map((event) => event.properties), [
    { action: 'learn', surface: 'mcp', host: 'unknown', outcome: 'success' },
    { action: 'recall', surface: 'mcp', host: 'unknown', outcome: 'success' },
  ]);
  assert.ok(!JSON.stringify(events).includes('private'));
});
