// Final serialization boundaries, over deterministic clocks and local fake tools only.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import Worker from '../src/index.ts';
import type { WorkerEnv } from '../src/index.ts';
import { guardToolResult, ok } from '../src/mcp/answer.ts';
import { SERVER } from '../src/mcp/server.ts';
import type { ToolResult } from '../src/mcp/types.ts';

const NOW = Date.parse('2026-12-16T10:00:00.123Z');
const observed = new Date(NOW).toISOString();
const until = new Date(NOW + 1000).toISOString();
const source = { id: 'fake', name: 'Fake source', url: 'https://example.com/', read_at: observed };
const current = () => ok({ type: 'feed', as_of: observed, fresh_until: until, stale: false, sources: [source] }, 'current-fact-sentinel');
const original = SERVER.tools[0].run;

beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: NOW });
  mock.method(console, 'log', () => {});
});
afterEach(() => { SERVER.tools[0].run = original; mock.timers.reset(); mock.restoreAll(); });

test('final guard rejects stale, legacy, future and separately expired constituent facts without changing as_of', () => {
  for (const over of [
    { stale: true }, { fresh_until: undefined }, { fresh_until: observed },
    { as_of: new Date(NOW + 1).toISOString() }, { as_of: 'not-a-time' },
    { game: { observed, freshUntil: observed } },
    { games: [{ observed, freshUntil: observed }] },
    { sources: [{ ...source, read_at: new Date(NOW + 1).toISOString() }] },
    { sources: [{ ...source, read_at: undefined }] },
  ]) {
    const input = current(); Object.assign(input.structuredContent, over);
    const output = guardToolResult(input, NOW, { started: NOW });
    assert.equal(output.isError, true, JSON.stringify(over));
    assert.ok(!JSON.stringify(output).includes('current-fact-sentinel'));
    assert.equal(output._meta, undefined);
    assert.deepEqual(output.structuredContent.sources, []);
    assert.equal(input.structuredContent.as_of, over.as_of ?? observed, 'never renew the supplied snapshot');
  }
  const input = current();
  assert.equal(guardToolResult(input, NOW + 999, { started: NOW }), input);
  assert.equal(guardToolResult(input, NOW + 1000, { started: NOW }).isError, true);
});

test('final odds guard checks every source deadline and immutable game-selection constituent', () => {
  const input = ok({ type: 'odds', as_of: observed, fresh_until: until, reusable: true, stale: false, sources: [source],
    freshness: [{ readAt: observed, expiresAt: until, reusable: true, stale: false, ageS: 0 }],
    board: { quotes: [{ readAt: observed, source: 'fake' }] } }, 'price-fact-sentinel');
  assert.equal(guardToolResult(input, NOW + 999, { started: NOW }), input);
  assert.equal(guardToolResult(input, NOW + 1000, { started: NOW }).isError, true);
  const mixed = structuredClone(input);
  (mixed.structuredContent.freshness as unknown[]).push({ readAt: observed, expiresAt: observed, reusable: true, stale: false, ageS: 0 });
  const refused = guardToolResult(mixed, NOW, { started: NOW });
  assert.equal(refused.isError, true);
  assert.ok(!JSON.stringify(refused).includes('price-fact-sentinel'));
});

test('static registry, profile, rule hand-offs and existing errors are preserved byte for byte', () => {
  for (const type of ['sources', 'profile', 'handoff'] as const) {
    const input = ok({ type, as_of: '2001-01-01T00:00:00Z', stale: false, sources: [] }, 'static metadata');
    assert.equal(guardToolResult(input, NOW, { started: NOW }), input);
  }
});

test('a legacy tool body without structured validation becomes a tool error, not an envelope exception', () => {
  const result = guardToolResult({ content: [{ type: 'text', text: 'legacy-facts' }] } as unknown as ToolResult, NOW, { started: NOW, tool: 'get_game' });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error?.code, 'source-down');
  assert.ok(!JSON.stringify(result).includes('legacy-facts'));
  const handoff = ok({ type: 'handoff', as_of: observed, stale: false, sources: [source] }, 'legacy-handoff-facts');
  assert.equal(guardToolResult(handoff, NOW, { started: NOW, tool: 'ask_sports' }).isError, true);
  const error = { ...current(), isError: true as const, _meta: { 'shortstop/view': { observed, freshUntil: observed } } };
  assert.ok(!JSON.stringify(guardToolResult(error, NOW, { started: NOW })).includes('current-fact-sentinel'));
});

test('HTTP mirror rejects a current answer expiring during deferred post-read decoration', async () => {
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  const waiting = new Promise<void>((done) => { entered = done; });
  SERVER.tools[0].run = async () => { const result = current(); entered(); await held; return result; };
  const pending = Worker.fetch(new Request('https://shortstop.sh/api/ask?q=score'), {} as WorkerEnv);
  await waiting;
  mock.timers.setTime(NOW + 1000);
  release();
  const res = await pending;
  assert.equal(res.status, 502);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const text = await res.text();
  const body = JSON.parse(text);
  assert.equal(body.error.code, 'source-down');
  assert.deepEqual(body.sources, []);
  assert.ok(!text.includes('current-fact-sentinel'));
});

test('HTTP mirror allows immediate one-shot source validation and keeps its exact timestamp', async () => {
  const single: ToolResult = ok({ type: 'read', as_of: observed, fresh_until: observed, reusable: false, stale: false, cache_age_s: 0, sources: [source] }, 'one-shot-fact');
  SERVER.tools[0].run = async () => single;
  const res = await Worker.fetch(new Request('https://shortstop.sh/api/ask?q=score'), {} as WorkerEnv);
  assert.equal(res.status, 200);
  const body = await res.json() as Record<string, unknown>;
  assert.equal(body.answer, 'one-shot-fact');
  assert.equal(body.as_of, observed);
  assert.equal(body.fresh_until, observed);
});
