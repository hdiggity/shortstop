// Real Worker routing with local tool/transport fixtures; no live profiles, source reads or vendor ingestion.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import Worker from '../src/index.ts';
import type { WorkerEnv } from '../src/index.ts';
import { ok } from '../src/mcp/answer.ts';
import { resetCounts } from '../src/mcp/limit.ts';
import { SERVER } from '../src/mcp/server.ts';
import type { ToolResult } from '../src/mcp/types.ts';

const NOW = Date.parse('2026-12-16T10:00:00.000Z');
const READY: WorkerEnv = { ASSETS: { fetch: async () => { throw new Error('unused assets'); } },
  BOARD: { getByName: () => { throw new Error('unused board'); } }, ROOM: { getByName: () => { throw new Error('unused room'); } },
  ANALYTICS_ENABLED: 'true', MIXPANEL_TRANSPORT_READY: 'true', MIXPANEL_REGION: 'us', MIXPANEL_PROJECT_ID: '1',
  MIXPANEL_INGEST_USERNAME: 'local-fixture', MIXPANEL_INGEST_SECRET: 'local-fixture' };
const original = SERVER.tools[0].run;
let sent: Array<{ url: string; events: Array<{ event: string; properties: Record<string, unknown> }> }>;

function current(): ToolResult {
  return ok({ type: 'feed', as_of: new Date(NOW).toISOString(), fresh_until: new Date(NOW + 1000).toISOString(), stale: false,
    sources: [{ id: 'private-source', name: 'Private source', url: 'https://example.test/private-source', read_at: new Date(NOW).toISOString() }] }, 'private answer');
}

function execution() {
  const pending: Promise<unknown>[] = [];
  return { pending, waitUntil: (task: Promise<unknown>) => { pending.push(task); } };
}

beforeEach(() => {
  sent = [];
  resetCounts();
  mock.timers.enable({ apis: ['Date'], now: NOW });
  mock.method(console, 'log', () => {});
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    assert.ok(url.startsWith('https://api.mixpanel.com/import?'), 'only the stubbed analytics transport is used');
    sent.push({ url, events: JSON.parse(String(init?.body)) });
    return Response.json({ code: 200, status: 'OK', num_records_imported: 1 });
  });
  SERVER.tools[0].run = async () => current();
});
afterEach(() => { SERVER.tools[0].run = original; mock.timers.reset(); mock.restoreAll(); });

test('HTTP mirror emits one final sanitized lookup with the wire status', async () => {
  const ctx = execution();
  const response = await Worker.fetch(new Request('https://shortstop.sh/api/ask?q=private-question'), READY as WorkerEnv, ctx);
  assert.equal(response.status, 200);
  assert.equal((await response.json() as Record<string, unknown>).answer, 'private answer');
  await Promise.all(ctx.pending);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].events.length, 1);
  const properties = sent[0].events[0].properties;
  assert.equal(properties.tool, 'ask_sports');
  assert.equal(properties.surface, 'api');
  assert.equal(properties.api_route, 'ask');
  assert.equal(properties.status, 200);
  assert.equal(properties.freshness, 'fresh');
  assert.equal(properties.traffic, 'internal');
  assert.equal(properties.identity_kind, 'request');
  assert.ok(!JSON.stringify(sent).includes('private'));
});

test('HTTP mirror observes expired data as unavailable without exposing the rejected answer', async () => {
  SERVER.tools[0].run = async () => { const result = current(); mock.timers.setTime(NOW + 1000); return result; };
  const ctx = execution();
  const response = await Worker.fetch(new Request('https://shortstop.sh/api/ask?q=private-question'), READY as WorkerEnv, ctx);
  assert.equal(response.status, 502);
  const body = await response.json() as Record<string, unknown>;
  assert.deepEqual(body.sources, []);
  assert.ok(!JSON.stringify(body).includes('private'));
  await Promise.all(ctx.pending);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].events[0].properties.status, 502);
  assert.equal(sent[0].events[0].properties.outcome, 'error');
  assert.equal(sent[0].events[0].properties.error_code, 'source-down');
  assert.equal(sent[0].events[0].properties.freshness, 'unavailable');
});

test('direct Worker tests and HEAD requests cannot start analytics transport', async () => {
  const direct = await Worker.fetch(new Request('https://shortstop.sh/api/ask?q=private-question'), READY as WorkerEnv);
  assert.equal(direct.status, 200);
  const ctx = execution();
  const head = await Worker.fetch(new Request('https://shortstop.sh/api/ask?q=private-question', { method: 'HEAD' }), READY as WorkerEnv, ctx);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal(ctx.pending.length, 0);
  assert.equal(sent.length, 0);
});

test('HTTP admission refusals record the actual 429 outcome without running the tool', async () => {
  let runs = 0;
  SERVER.tools[0].run = async () => { runs++; return current(); };
  const ctx = execution();
  const env = { ...READY, CALLS: { limit: async () => ({ success: false }) } } as WorkerEnv;
  const response = await Worker.fetch(new Request('https://shortstop.sh/api/ask?q=private-question', { headers: { 'cf-connecting-ip': '198.51.100.23' } }), env, ctx);
  assert.equal(response.status, 429);
  assert.equal(runs, 0);
  await Promise.all(ctx.pending);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].events[0].properties.status, 429);
  assert.equal(sent[0].events[0].properties.outcome, 'busy');
  assert.ok(!JSON.stringify(sent).includes('198.51.100.23'));
});

test('the Worker completes a lookup while analytics transport is still pending', async () => {
  let release: (() => void) | undefined;
  mock.method(globalThis, 'fetch', async () => new Promise<Response>((resolve) => { release = () => resolve(Response.json({ code: 200, status: 'OK', num_records_imported: 1 })); }));
  const ctx = execution();
  try {
    const response = await Worker.fetch(new Request('https://shortstop.sh/api/ask?q=score'), READY as WorkerEnv, ctx);
    assert.equal(response.status, 200);
    assert.equal(ctx.pending.length, 1);
    assert.equal(typeof release, 'function');
  } finally { release?.(); }
  await Promise.all(ctx.pending);
});

test('MCP lookup delivery uses the same final boundary and one event for the outer tool', async () => {
  const ctx = execution();
  const request = new Request('https://shortstop.sh/mcp', { method: 'POST', headers: { 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_sports', arguments: { question: 'private-question' } } }) });
  const response = await Worker.fetch(request, READY as WorkerEnv, ctx);
  assert.equal(response.status, 200);
  await Promise.all(ctx.pending);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].events[0].properties.surface, 'mcp');
  assert.equal(sent[0].events[0].properties.status, 200);
  assert.equal(sent[0].events[0].properties.tool, 'ask_sports');
  assert.ok(!JSON.stringify(sent).includes('private'));
});

test('SSE passes through untouched and creates no lookup or held analytics task', async () => {
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({ pull: () => { pulls++; } }, { highWaterMark: 0 });
  const env = { ...READY,
    BOARD: { getByName: () => ({ fetch: async () => new Response(null, { status: 204 }) }) },
    ROOM: { getByName: () => ({ fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream',
      'x-shortstop-observed': new Date(NOW).toISOString(), 'x-shortstop-fresh-until': new Date(NOW + 1000).toISOString() } }) }) },
  } as WorkerEnv;
  const ctx = execution();
  const response = await Worker.fetch(new Request('https://shortstop.sh/api/game/nhl.nhl.2026020532/stream'), env, ctx);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(response.bodyUsed, false);
  assert.equal(pulls, 0);
  assert.equal(ctx.pending.length, 0);
  assert.equal(sent.length, 0);
  await response.body?.cancel();
});
