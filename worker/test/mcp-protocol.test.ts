// The MCP wire rules under node: each row of the transport table, both protocol eras end to end, a 2025-03-26 batch,
// the per-client admission before every tool call, and what reaches the log. The server is a fake with two tools and
// one resource, so nothing here knows a sport or touches a source.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { ANSWER_SCHEMA } from '../src/mcp/answer.ts';
import { MODERN, SUPPORTED, handleMcp } from '../src/mcp/protocol.ts';
import type { McpEnv, McpServer, ToolContext, ToolDef, ToolResult } from '../src/mcp/types.ts';
import { assertSchema } from './schema-check.ts';

type Json = Record<string, any>;
interface Reply { status: number; headers: Headers; text: string; body: any }

const NOW = Date.parse('2026-12-15T02:00:00.000Z');
const URL_MCP = 'https://shortstop.sh/mcp';
const VIEW_URI = 'ui://shortstop/game-v1.html';
const SERVER_INFO = 'io.modelcontextprotocol/serverInfo';
const PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const META = { [PROTOCOL_VERSION]: '2026-07-28', [CLIENT_CAPABILITIES]: {}, 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' } };
const MARKED = 'Bruins-7731-marked'; // a value a client sends, which must never reach the log

let runs: Array<{ tool: string; args: Record<string, unknown> }>;
let admitted: string[];
let allow: boolean | 'throw';
let lines: string[];

function def(name: string, title: string): ToolDef {
  return {
    name,
    title,
    description: `${title}, for the protocol tests.`,
    inputSchema: { type: 'object', properties: { team: { type: 'string' } }, additionalProperties: false },
    outputSchema: { type: 'object' },
    annotations: { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  };
}

function answer(text: string, meta?: Record<string, unknown>): ToolResult {
  const result: ToolResult = {
    content: [{ type: 'text', text }],
    structuredContent: {
      type: 'feed', answer: text, as_of: new Date(NOW).toISOString(), fresh_until: new Date(NOW + 60_000).toISOString(), stale: false,
      sources: [{ id: 'fake', name: 'Fake feed', url: 'https://example.com/', read_at: new Date(NOW).toISOString() }],
    },
  };
  if (meta) result._meta = meta;
  return result;
}

const SERVER: McpServer = {
  info: { name: 'shortstop', title: 'Shortstop', version: '0.1.0', description: 'Live sports data for AI agents', websiteUrl: 'https://shortstop.sh' },
  instructions: 'Instructions for the protocol tests.',
  tools: [
    {
      def: def('get_score', 'Score'),
      async run(args) {
        runs.push({ tool: 'get_score', args });
        if (args.team === 'explode') throw new Error(`exploded while reading ${MARKED}`);
        if (args.team === 'nobody') {
          const text = 'No team called nobody. Next: list_games {}';
          return {
            content: [{ type: 'text', text }],
            structuredContent: {
              type: 'error', answer: text, as_of: new Date(NOW).toISOString(), stale: false, sources: [],
              error: { code: 'no-match', message: 'No team called nobody.' },
            },
            isError: true,
          };
        }
        return answer(`Score for ${String(args.team ?? 'everyone')}.`);
      },
    },
    {
      def: { ...def('show_score', 'Show the score'), _meta: { ui: { resourceUri: VIEW_URI } } },
      async run(args) {
        runs.push({ tool: 'show_score', args });
        return answer('Drawn.', { 'shortstop/view': { key: 'nhl.nhl.1', observed: new Date(NOW).toISOString(), freshUntil: new Date(NOW + 60_000).toISOString() } });
      },
    },
  ],
  resources: [{ uri: VIEW_URI, name: 'game', title: 'Live game', description: 'The live view.', mimeType: 'text/html;profile=mcp-app' }],
  read: (uri) => (uri === VIEW_URI ? { uri, mimeType: 'text/html;profile=mcp-app', text: '<!doctype html><title>view</title>' } : null),
};

function context(): ToolContext {
  return {
    env: {} as McpEnv,
    now: () => NOW,
    registry: async () => {
      throw new Error('the protocol never reads the registry');
    },
    async admit(tool) {
      admitted.push(tool);
      if (allow === 'throw') throw new Error('limiter down');
      return allow;
    },
  };
}

beforeEach(() => {
  runs = [];
  admitted = [];
  allow = true;
  lines = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    mock.method(console, level, (...parts: unknown[]) => {
      lines.push(parts.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' '));
    });
  }
});
afterEach(() => mock.restoreAll());

/** Sends one request, and checks what every reply carries whatever it says. */
async function send(url: string, init: RequestInit, server: McpServer = SERVER): Promise<Reply> {
  const res = await handleMcp(new Request(url, init), server, context());
  const text = await res.text();
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.equal(res.headers.get('access-control-allow-credentials'), null);
  assert.equal(res.headers.get('mcp-session-id'), null);
  if (text !== '') assert.equal(res.headers.get('content-type'), 'application/json');
  return { status: res.status, headers: res.headers, text, body: text === '' ? null : JSON.parse(text) };
}

function post(body: unknown, headers: Record<string, string> = {}, url = URL_MCP): Promise<Reply> {
  return send(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
}

/** A modern request with every header 2026-07-28 asks for. `headers` adds to them, or with null takes one away; `meta` null sends none. */
function modern(method: string, params: Json = {}, headers: Record<string, string | null> = {}, meta: Json | null = META): Promise<Reply> {
  const all: Record<string, string | null> = { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method };
  if (method === 'tools/call') all['mcp-name'] = String(params.name);
  if (method === 'resources/read') all['mcp-name'] = String(params.uri);
  Object.assign(all, headers);
  const sent = Object.fromEntries(Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== null));
  return post({ jsonrpc: '2.0', id: 1, method, params: meta === null ? params : { ...params, _meta: meta } }, sent);
}

/** A legacy request: the version in a header once initialized, nothing in _meta. A null version sends none. */
function legacy(method: string, params?: Json, version: string | null = '2025-11-25'): Promise<Reply> {
  return post({ jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) }, version === null ? {} : { 'mcp-protocol-version': version });
}

function rpcError(reply: Reply, status: number, code: number, id: unknown = 1): Json {
  assert.equal(reply.status, status, reply.text);
  assert.equal(reply.body.jsonrpc, '2.0');
  assert.equal(reply.body.id, id);
  assert.equal(reply.body.error?.code, code, reply.text);
  assert.equal(reply.body.result, undefined);
  return reply.body.error;
}

function result(reply: Reply): Json {
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.body.jsonrpc, '2.0');
  assert.equal(reply.body.id, 1);
  assert.equal(reply.body.error, undefined, reply.text);
  return reply.body.result;
}

/** A modern result: complete, with the server named in _meta. */
function modernResult(reply: Reply): Json {
  const r = result(reply);
  assert.equal(r.resultType, 'complete');
  assert.deepEqual(r._meta[SERVER_INFO], SERVER.info);
  return r;
}

const PING = { jsonrpc: '2.0', id: 1, method: 'ping' };

// ---- The transport table, row by row ----

test('OPTIONS is 204 with the CORS headers and no body, before any other check', async () => {
  for (const url of [URL_MCP, 'https://evil.example/mcp']) {
    const reply = await send(url, { method: 'OPTIONS', headers: { origin: 'https://example.com', 'access-control-request-method': 'POST' } });
    assert.equal(reply.status, 204);
    assert.equal(reply.text, '');
    assert.equal(reply.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
    assert.equal(reply.headers.get('access-control-allow-headers'), '*, Authorization');
    assert.equal(reply.headers.get('access-control-max-age'), '86400');
  }
});

test('a host other than shortstop.sh, www.shortstop.sh or this machine is 403 -32600 with id null', async () => {
  for (const url of ['https://evil.example/mcp', 'https://shortstop.sh.evil.example/mcp', 'https://api.shortstop.sh/mcp', 'http://10.0.0.5:8787/mcp']) {
    assert.equal(rpcError(await post(PING, {}, url), 403, -32600, null).message, 'Forbidden host');
  }
  rpcError(await post(PING, { host: 'evil.example' }), 403, -32600, null); // the Host header decides
  const hosts = [URL_MCP, 'https://www.shortstop.sh/mcp', 'https://shortstop.sh/mcp/', 'http://localhost:8787/mcp', 'http://127.0.0.1:8787/mcp', 'http://[::1]:8787/mcp'];
  for (const url of hosts) assert.deepEqual(result(await post(PING, {}, url)), {});
  assert.deepEqual(result(await post(PING, { host: 'localhost:8787' }, 'http://localhost:8787/mcp')), {}); // the port is ignored
});

test('the public host takes any Origin; on this machine only a page on this machine passes, else 403 -32600', async () => {
  // Extension, webview and app clients send origins that are not web pages; the public server holds no cookie or login.
  const unusual = ['null', 'file://', 'chrome-extension://abcdefghijklmnop', 'vscode-webview://abc', 'tauri://localhost', 'app://obsidian.md', 'not a url'];
  for (const origin of [...unusual, 'https://claude.ai', 'http://example.com', 'https://865d54f8fcc17c6a0cbfb4f4b18b56c3.claudemcpcontent.com']) {
    assert.deepEqual(result(await post(PING, { origin })), {}, origin);
    assert.deepEqual(result(await post(PING, { origin }, 'https://www.shortstop.sh/mcp')), {}, origin);
  }
  const local = 'http://localhost:8787/mcp';
  for (const origin of [...unusual, 'https://evil.example', 'http://localhost.evil.example', 'https://shortstop.sh']) {
    assert.equal(rpcError(await post(PING, { origin }, local), 403, -32600, null).message, 'Forbidden origin', origin);
  }
  for (const origin of ['http://localhost:6274', 'http://127.0.0.1:3000', 'http://[::1]:3000']) {
    assert.deepEqual(result(await post(PING, { origin }, local)), {});
  }
});

test('GET, DELETE and every other method is 405 -32600 with Allow: POST, OPTIONS', async () => {
  for (const method of ['GET', 'DELETE', 'PUT', 'PATCH', 'HEAD']) {
    const reply = await send(URL_MCP, { method, headers: { 'mcp-session-id': 'abc', 'last-event-id': '7' } });
    assert.equal(reply.headers.get('allow'), 'POST, OPTIONS');
    assert.equal(rpcError(reply, 405, -32600, null).message, 'Method not allowed');
  }
});

test('a body over 64 KiB is 413 -32600; one of exactly 64 KiB is read', async () => {
  const head = JSON.stringify(PING);
  const padded = (size: number) => head + ' '.repeat(size - head.length);
  assert.deepEqual(result(await post(padded(65_536))), {});
  rpcError(await post(padded(65_537)), 413, -32600, null);
  // With no Content-Length the stream is read only up to the limit.
  const big = new TextEncoder().encode(padded(80_000));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(big.subarray(0, 40_000));
      controller.enqueue(big.subarray(40_000));
      controller.close();
    },
  });
  rpcError(await send(URL_MCP, { method: 'POST', body: stream, duplex: 'half' } as RequestInit), 413, -32600, null);
  // A declared Content-Length over the limit is refused before a byte is read.
  rpcError(await send(URL_MCP, { method: 'POST', headers: { 'content-length': '70000' }, body: head }), 413, -32600, null);
});

test('a body that is not JSON is 400 -32700', async () => {
  for (const body of ['{nope', '', 'ping']) assert.equal(rpcError(await post(body), 400, -32700, null).message, 'Parse error');
  rpcError(await send(URL_MCP, { method: 'POST', body: new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]) }), 400, -32700, null); // not UTF-8
});

test('JSON that is not a JSON-RPC message is 400 -32600', async () => {
  rpcError(await post('"hello"'), 400, -32600, null);
  rpcError(await post('42'), 400, -32600, null);
  rpcError(await post({ jsonrpc: '1.0', id: 3, method: 'ping' }), 400, -32600, 3);
  rpcError(await post({ jsonrpc: '2.0', id: null, method: 'ping' }), 400, -32600, null); // MCP ids are never null
  rpcError(await post({ jsonrpc: '2.0', id: { a: 1 }, method: 'ping' }), 400, -32600, null);
  rpcError(await post({ jsonrpc: '2.0', id: 4 }), 400, -32600, 4);
});

test('a 2025-03-26 batch is answered with an array of the answers to its requests', async () => {
  const batch = [
    PING,
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_score', arguments: { team: 'BOS' } } },
  ];
  const versions: Array<Record<string, string>> = [{}, { 'mcp-protocol-version': '2025-03-26' }];
  for (const headers of versions) {
    admitted = [];
    const reply = await post(batch, headers);
    assert.equal(reply.status, 200);
    assert.ok(Array.isArray(reply.body), reply.text);
    assert.deepEqual(reply.body.map((r: Json) => r.id), [1, 2, 3]);
    assert.deepEqual(reply.body[0].result, {});
    assert.deepEqual(reply.body[1].result.tools.map((t: Json) => t.name), ['get_score', 'show_score']);
    assert.equal(reply.body[1].result.resultType, undefined);
    assert.equal(reply.body[2].result.content[0].text, 'Score for BOS.');
    assert.deepEqual(admitted, ['get_score']);
  }
  const quiet = await post([{ jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }]);
  assert.equal(quiet.status, 202);
  assert.equal(quiet.text, '');
});

test('a batch under any other version, an empty one, or one over ten messages is 400 -32600', async () => {
  for (const version of ['2026-07-28', '2025-11-25', '2025-06-18', '2024-11-05', '2099-01-01']) {
    rpcError(await post([PING], { 'mcp-protocol-version': version }), 400, -32600, null);
  }
  rpcError(await post([]), 400, -32600, null);
  rpcError(await post(Array.from({ length: 11 }, (_, i) => ({ ...PING, id: i }))), 400, -32600, null);
  assert.equal((await post(Array.from({ length: 10 }, (_, i) => ({ ...PING, id: i })))).body.length, 10);
});

test('a batch is answered the legacy way, item by item, bad items included', async () => {
  const reply = await post([
    { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: META } },
    'not a message',
    { jsonrpc: '2.0', id: 2, method: 'no/such' },
  ]);
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.map((r: Json) => [r.id, r.error.code]), [[1, -32601], [null, -32600], [2, -32601]]);
});

test('a notification, or a response a client posts, is 202 with no body in either era', async () => {
  const cases: Array<[unknown, Record<string, string>]> = [
    [{ jsonrpc: '2.0', method: 'notifications/initialized' }, {}],
    [{ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-protocol-version': '2025-11-25' }],
    [{ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1, _meta: META } }, { 'mcp-protocol-version': '2026-07-28' }],
    [{ jsonrpc: '2.0', id: 9, result: {} }, {}],
    [{ jsonrpc: '2.0', id: 9, error: { code: -1, message: 'no' } }, {}],
  ];
  for (const [body, headers] of cases) {
    const reply = await post(body, headers);
    assert.equal(reply.status, 202);
    assert.equal(reply.text, '');
  }
});

test('the era: a modern version in the header or in _meta is modern; a legacy version, or none, is legacy', async () => {
  assert.equal(modernResult(await modern('tools/list')).ttlMs, 3_600_000);
  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', null]) {
    const r = result(await legacy('tools/list', undefined, version));
    assert.ok(Array.isArray(r.tools));
    assert.equal(r.resultType, undefined);
    assert.equal(r.ttlMs, undefined);
    assert.equal(r._meta, undefined);
  }
  const init = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } };
  assert.equal(result(await legacy('initialize', init, null)).protocolVersion, '2025-06-18');
  // A modern version in _meta alone is modern, and the missing header is then the fault.
  assert.match(rpcError(await modern('tools/list', {}, { 'mcp-protocol-version': null }), 400, -32020).message, /MCP-Protocol-Version is missing/);
  // A modern header over a legacy version in _meta is modern too, and the two disagree.
  rpcError(await modern('tools/list', {}, {}, { ...META, [PROTOCOL_VERSION]: '2025-11-25' }), 400, -32020);
});

test('modern: a method the revision does not have is 404 -32601', async () => {
  for (const method of ['ping', 'prompts/list', 'subscriptions/listen', 'logging/setLevel', 'no/such']) {
    rpcError(await modern(method), 404, -32601);
  }
});

test('modern: _meta without the protocol version or the client capabilities is 400 -32602', async () => {
  rpcError(await modern('tools/list', {}, {}, null), 400, -32602);
  rpcError(await modern('tools/list', {}, {}, { [PROTOCOL_VERSION]: '2026-07-28' }), 400, -32602);
  rpcError(await modern('tools/list', {}, {}, { [CLIENT_CAPABILITIES]: {} }), 400, -32602);
  rpcError(await modern('server/discover', {}, {}, { ...META, [CLIENT_CAPABILITIES]: [] }), 400, -32602);
});

test('modern: a missing, malformed or unequal MCP-Protocol-Version, Mcp-Method or Mcp-Name is 400 -32020', async () => {
  rpcError(await modern('tools/list', {}, { 'mcp-method': null }), 400, -32020);
  rpcError(await modern('server/discover', {}, { 'mcp-method': null }), 400, -32020);
  rpcError(await modern('tools/list', {}, { 'mcp-method': 'TOOLS/LIST' }), 400, -32020);
  rpcError(await modern('tools/list', {}, { 'mcp-method': 'tools/call' }), 400, -32020);
  rpcError(await modern('tools/list', {}, { 'mcp-protocol-version': '2026-07-28, 2026-07-28' }), 400, -32020);
  const call = { name: 'get_score', arguments: { team: 'BOS' } };
  rpcError(await modern('tools/call', call, { 'mcp-name': null }), 400, -32020);
  rpcError(await modern('tools/call', call, { 'mcp-name': 'show_score' }), 400, -32020);
  rpcError(await modern('tools/call', call, { 'mcp-name': '=?base64?not base64?=' }), 400, -32020);
  rpcError(await modern('resources/read', { uri: VIEW_URI }, { 'mcp-name': null }), 400, -32020);
  rpcError(await modern('resources/read', { uri: VIEW_URI }, { 'mcp-name': 'ui://shortstop/other.html' }), 400, -32020);
  assert.deepEqual(runs, []);
  assert.deepEqual(admitted, []);
  // Header names match in any case.
  modernResult(await modern('tools/list', {}, { 'mcp-method': null, 'MCP-METHOD': 'tools/list' }));
});

test('modern: Mcp-Name in the =?base64?...?= form is decoded before it is compared', async () => {
  const b64 = (text: string) => `=?base64?${Buffer.from(text, 'utf8').toString('base64')}?=`;
  const call = modernResult(await modern('tools/call', { name: 'get_score', arguments: { team: 'BOS' } }, { 'mcp-name': b64('get_score') }));
  assert.equal(call.content[0].text, 'Score for BOS.');
  modernResult(await modern('resources/read', { uri: VIEW_URI }, { 'mcp-name': b64(VIEW_URI) }));
  // A name that is not ASCII travels only this way: it matches, and is then an unknown tool.
  const odd = 'résumé_du_match';
  assert.equal(rpcError(await modern('tools/call', { name: odd }, { 'mcp-name': b64(odd) }), 200, -32602).message, `Unknown tool: ${odd}`);
});

test('modern: a version this server does not take is 400 -32022 with the versions it does', async () => {
  for (const version of ['2099-01-01', 'v999.0.0']) {
    const error = rpcError(await modern('server/discover', {}, { 'mcp-protocol-version': version }, { ...META, [PROTOCOL_VERSION]: version }), 400, -32022);
    assert.equal(error.message, 'Unsupported protocol version');
    assert.deepEqual(error.data, { supported: [...SUPPORTED], requested: version });
  }
  // The version is judged before the two method headers, whose rules depend on it.
  const later = { ...META, [PROTOCOL_VERSION]: '2099-01-01' };
  rpcError(await modern('tools/list', {}, { 'mcp-protocol-version': '2099-01-01', 'mcp-method': null }, later), 400, -32022);
});

test('SUPPORTED and MODERN name the five versions, newest first', () => {
  assert.deepEqual([...SUPPORTED], ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
  assert.deepEqual([...MODERN], ['2026-07-28']);
  assert.ok(Object.isFrozen(SUPPORTED) && Object.isFrozen(MODERN));
});

test('legacy: an unknown method, and server/discover, are 200 -32601', async () => {
  for (const method of ['prompts/list', 'completion/complete', 'logging/setLevel', 'resources/subscribe', 'server/discover']) {
    rpcError(await legacy(method), 200, -32601);
  }
  rpcError(await legacy('server/discover', {}, null), 200, -32601); // no version at all is a 2025-03-26 client
});

test('an unknown tool is 200 -32602 "Unknown tool: X" in both eras, and nothing is admitted or run', async () => {
  assert.equal(rpcError(await legacy('tools/call', { name: 'nope', arguments: {} }), 200, -32602).message, 'Unknown tool: nope');
  assert.equal(rpcError(await modern('tools/call', { name: 'nope', arguments: {} }), 200, -32602).message, 'Unknown tool: nope');
  assert.deepEqual(runs, []);
  assert.deepEqual(admitted, []);
});

test('resources/read of an unknown URI is -32602 modern and -32002 legacy, at HTTP 200', async () => {
  const uri = 'ui://shortstop/nope.html';
  assert.deepEqual(rpcError(await modern('resources/read', { uri }), 200, -32602).data, { uri });
  const error = rpcError(await legacy('resources/read', { uri }), 200, -32002);
  assert.equal(error.message, 'Resource not found');
  assert.deepEqual(error.data, { uri });
});

test('params a method cannot take are -32602, and no tool runs', async () => {
  rpcError(await post({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: [1, 2] }, { 'mcp-protocol-version': '2025-11-25' }), 200, -32602);
  rpcError(await legacy('tools/call', { arguments: {} }), 200, -32602);
  rpcError(await legacy('tools/call', { name: 'get_score', arguments: ['BOS'] }), 200, -32602);
  rpcError(await modern('tools/call', { name: 'get_score', arguments: 'BOS' }), 200, -32602);
  rpcError(await legacy('resources/read', {}), 200, -32602);
  assert.deepEqual(runs, []);
});

test('a tool error is a result with isError, passed on as the tool made it', async () => {
  const r = result(await legacy('tools/call', { name: 'get_score', arguments: { team: 'nobody' } }));
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent.error.code, 'no-match');
  const m = modernResult(await modern('tools/call', { name: 'get_score', arguments: { team: 'nobody' } }));
  assert.equal(m.isError, true);
  assert.equal(m.content[0].text, m.structuredContent.answer);
});

// ---- Both eras end to end ----

test('legacy end to end: initialize, initialized, list, call, resources, ping', async () => {
  const init = result(await legacy('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } }, null));
  assert.deepEqual(init, {
    protocolVersion: '2025-11-25',
    capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
    serverInfo: SERVER.info,
    instructions: SERVER.instructions,
  });
  assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-protocol-version': '2025-11-25' })).status, 202);
  assert.deepEqual(result(await legacy('tools/list')), { tools: SERVER.tools.map((t) => t.def) }); // one page, no nextCursor
  // A tool's result goes out as the tool made it: no resultType, nothing added to _meta.
  assert.deepEqual(result(await legacy('tools/call', { name: 'get_score', arguments: { team: 'BOS' } })), answer('Score for BOS.'));
  assert.deepEqual(result(await legacy('tools/call', { name: 'show_score' }))._meta, { 'shortstop/view': { key: 'nhl.nhl.1', observed: new Date(NOW).toISOString(), freshUntil: new Date(NOW + 60_000).toISOString() } });
  assert.deepEqual(result(await legacy('resources/list')), { resources: SERVER.resources });
  assert.deepEqual(result(await legacy('resources/templates/list')), { resourceTemplates: [] });
  assert.deepEqual(result(await legacy('resources/read', { uri: VIEW_URI })), { contents: [SERVER.read(VIEW_URI)] });
  assert.deepEqual(result(await legacy('ping')), {});
  assert.deepEqual(runs.map((r) => [r.tool, r.args]), [['get_score', { team: 'BOS' }], ['show_score', {}]]);
  assert.deepEqual(admitted, ['get_score', 'show_score']);
});

test('legacy initialize echoes a legacy version it takes, and otherwise offers 2025-11-25', async () => {
  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
    assert.equal(result(await legacy('initialize', { protocolVersion: version, capabilities: {} }, null)).protocolVersion, version);
  }
  for (const version of ['2026-07-28', '1999-01-01', 42, undefined]) {
    assert.equal(result(await legacy('initialize', { protocolVersion: version, capabilities: {} }, null)).protocolVersion, '2025-11-25');
  }
});

test('modern end to end: every result is complete and names the server in _meta; lists and reads carry their cache fields', async () => {
  const discover = modernResult(await modern('server/discover'));
  assert.deepEqual(discover.supportedVersions, [...SUPPORTED]);
  assert.deepEqual(discover.capabilities, { tools: {}, resources: {} });
  assert.equal(discover.instructions, SERVER.instructions);
  assert.equal('serverInfo' in discover, false);
  assert.equal(discover.ttlMs, 3_600_000);
  assert.equal(discover.cacheScope, 'public');

  const lists: Array<[string, string, unknown]> = [
    ['tools/list', 'tools', SERVER.tools.map((t) => t.def)],
    ['resources/list', 'resources', SERVER.resources],
    ['resources/templates/list', 'resourceTemplates', []],
  ];
  for (const [method, key, value] of lists) {
    const r = modernResult(await modern(method));
    assert.deepEqual(r[key], JSON.parse(JSON.stringify(value)));
    assert.equal(r.ttlMs, 3_600_000);
    assert.equal(r.cacheScope, 'public');
    assert.equal('nextCursor' in r, false);
  }
  const read = modernResult(await modern('resources/read', { uri: VIEW_URI }));
  assert.deepEqual(read.contents, [SERVER.read(VIEW_URI)]);
  assert.equal(read.ttlMs, 86_400_000);
  assert.equal(read.cacheScope, 'public');

  const call = modernResult(await modern('tools/call', { name: 'get_score', arguments: { team: 'BOS' } }));
  assert.equal(call.content[0].text, 'Score for BOS.');
  assert.equal(call.structuredContent.answer, 'Score for BOS.');
  assert.equal('ttlMs' in call || 'cacheScope' in call, false);
  // A tool's own _meta (a view's state) stays beside the server's name.
  const shown = modernResult(await modern('tools/call', { name: 'show_score', arguments: {} }));
  assert.deepEqual(shown._meta['shortstop/view'], { key: 'nhl.nhl.1', observed: new Date(NOW).toISOString(), freshUntil: new Date(NOW + 60_000).toISOString() });
  assert.deepEqual(admitted, ['get_score', 'show_score']);
});

test('tools/list is one page in the same order on every call', async () => {
  const seen: string[][] = [];
  for (let i = 0; i < 3; i++) seen.push(modernResult(await modern('tools/list')).tools.map((t: Json) => t.name));
  for (let i = 0; i < 3; i++) seen.push(result(await legacy('tools/list')).tools.map((t: Json) => t.name));
  for (const names of seen) assert.deepEqual(names, ['get_score', 'show_score']);
});

test('Mcp-Session-Id and Last-Event-ID are ignored, and no session is issued', async () => {
  const reply = await post(PING, { 'mcp-protocol-version': '2025-11-25', 'mcp-session-id': 'abc', 'last-event-id': '12' });
  assert.deepEqual(result(reply), {});
  assert.equal(reply.headers.get('mcp-session-id'), null);
});

// ---- Admission, failures, and the log ----

test('a client the limit turns away gets a busy result with retry_after_s 60 at HTTP 200, and the tool never runs', async () => {
  for (const refusal of [false, 'throw'] as const) {
    allow = refusal;
    const replies = [
      await legacy('tools/call', { name: 'get_score', arguments: { team: 'BOS' } }),
      await modern('tools/call', { name: 'get_score', arguments: { team: 'BOS' } }),
    ];
    for (const reply of replies) {
      const r = result(reply);
      assert.equal(r.isError, true);
      assert.equal(r.content[0].text, r.structuredContent.answer);
      assert.equal(r.structuredContent.type, 'error');
      assert.equal(r.structuredContent.error.code, 'busy');
      assert.equal(r.structuredContent.error.retry_after_s, 60);
      // The exact next call, as data: the same tool and arguments, after the wait.
      assert.deepEqual(r.structuredContent.next, { after_s: 60, tool: 'get_score', arguments: { team: 'BOS' }, why: r.structuredContent.next.why });
      assertSchema(r.structuredContent, ANSWER_SCHEMA, 'busy answer');
    }
  }
  assert.deepEqual(runs, []);
  assert.deepEqual(admitted, ['get_score', 'get_score', 'get_score', 'get_score']);
});

test('a tool that throws is a source-down result with none of the error\'s words', async () => {
  for (const reply of [
    await legacy('tools/call', { name: 'get_score', arguments: { team: 'explode' } }),
    await modern('tools/call', { name: 'get_score', arguments: { team: 'explode' } }),
  ]) {
    const r = result(reply);
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent.error.code, 'source-down');
    assertSchema(r.structuredContent, ANSWER_SCHEMA, 'source-down answer');
    assert.ok(!reply.text.includes('exploded') && !reply.text.includes(MARKED), reply.text);
  }
});

test('a fault in the server itself is 500 -32603 with nothing of what it was', async () => {
  const broken: McpServer = {
    ...SERVER,
    read: () => {
      throw new Error(`disk ${MARKED}`);
    },
  };
  const reply = await send(URL_MCP, { method: 'POST', headers: { 'mcp-protocol-version': '2025-11-25' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: VIEW_URI } }) }, broken);
  rpcError(reply, 500, -32603, null);
  assert.ok(!reply.text.includes(MARKED));
});

test('one log line per message: method, tool, error code, era and milliseconds, never what the client sent', async () => {
  const requests: Array<() => Promise<Reply>> = [
    () => modern('tools/call', { name: 'get_score', arguments: { team: MARKED } }, { 'cf-connecting-ip': '203.0.113.77' }),
    () => legacy('tools/call', { name: 'get_score', arguments: { team: MARKED } }),
    () => legacy('tools/call', { name: `what is the ${MARKED} score`, arguments: {} }),
    () => legacy(`ask/${MARKED}`),
    () => modern(`ask/${MARKED}`),
    () => legacy('tools/call', { name: 'get_score', arguments: { team: 'explode' } }),
    () => modern('resources/read', { uri: `ui://${MARKED}` }),
    () => post(`{"${MARKED}":`),
    () => post(PING, { origin: `https://${MARKED}.example` }, 'http://localhost:8787/mcp'),
    () => modern('server/discover', {}, { 'mcp-protocol-version': MARKED }, { ...META, [PROTOCOL_VERSION]: MARKED }),
  ];
  for (const request of requests) {
    const before = lines.length;
    await request();
    assert.equal(lines.length, before + 1);
  }
  for (const line of lines) {
    assert.ok(!line.includes(MARKED) && !line.includes('203.0.113.77'), line);
    assert.deepEqual(Object.keys(JSON.parse(line)), ['mcp', 'tool', 'code', 'era', 'ms']);
  }
  const fields = lines.map((line) => JSON.parse(line));
  assert.deepEqual(fields[0], { mcp: 'tools/call', tool: 'get_score', code: null, era: 'modern', ms: 0 });
  assert.deepEqual(fields[2], { mcp: 'tools/call', tool: null, code: -32602, era: 'legacy', ms: 0 });
  assert.deepEqual(fields[3], { mcp: 'other', tool: null, code: -32601, era: 'legacy', ms: 0 });
  assert.equal(fields[5].code, 'threw');
  assert.deepEqual(fields[7], { mcp: 'http', tool: null, code: 'parse-error', era: null, ms: 0 });
  assert.equal(fields[9].code, -32022);
});

// ---- Fixes after the 2026-12-16 review ----

test('a version header this server does not take, on a request with no _meta version, is 400 -32022 whatever the method', async () => {
  for (const [method, version] of [['ping', '2099-01-01'], ['tools/list', '2099-01-01'], ['tools/list', 'garbage'], ['initialize', '2099-01-01']]) {
    const params = method === 'initialize' ? { protocolVersion: '2025-11-25', capabilities: {} } : undefined;
    const error = rpcError(await legacy(method, params, version), 400, -32022);
    assert.equal(error.message, 'Unsupported protocol version');
    assert.deepEqual(error.data, { supported: [...SUPPORTED], requested: version });
  }
  assert.deepEqual(runs, []);
});

test('initialize is the legacy handshake whatever version header or _meta comes with it', async () => {
  const init = { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'test', version: '1' } };
  const viaHeader = result(await legacy('initialize', init, '2026-07-28'));
  assert.equal(viaHeader.protocolVersion, '2025-11-25');
  assert.equal(viaHeader.resultType, undefined);
  assert.deepEqual(viaHeader.serverInfo, SERVER.info);
  const viaModern = result(await modern('initialize', init));
  assert.equal(viaModern.protocolVersion, '2025-11-25');
  assert.equal(result(await legacy('initialize', { ...init, protocolVersion: '2025-06-18' }, '2026-07-28')).protocolVersion, '2025-06-18');
});

test('modern: the =?base64?...?= markers are lowercase only; any other case is a literal name that does not match', async () => {
  const call = { name: 'get_score', arguments: { team: 'BOS' } };
  const encoded = Buffer.from('get_score', 'utf8').toString('base64');
  rpcError(await modern('tools/call', call, { 'mcp-name': `=?BASE64?${encoded}?=` }), 400, -32020);
  rpcError(await modern('tools/call', call, { 'mcp-name': `=?Base64?${encoded}?=` }), 400, -32020);
  assert.deepEqual(runs, []);
  modernResult(await modern('tools/call', call, { 'mcp-name': `=?base64?${encoded}?=` }));
});

test('final batch serialization replaces an early expired result under its original id after a deferred later call', async () => {
  for (const elapsed of [500, 1000]) {
    let clock = NOW;
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    const waiting = new Promise<void>((done) => { entered = done; });
    const early = answer('early-current-facts', { 'shortstop/view': { observed: new Date(NOW).toISOString(), freshUntil: new Date(NOW + 1000).toISOString() } });
    early.structuredContent.fresh_until = new Date(NOW + 1000).toISOString();
    const staticResult: ToolResult = { content: [{ type: 'text', text: 'Profile preferences.' }], structuredContent: {
      type: 'profile', answer: 'Profile preferences.', as_of: '2001-01-01T00:00:00Z', stale: false, sources: [] } };
    const server: McpServer = { ...SERVER, tools: [
      { def: def('first', 'First'), run: async () => early },
      { def: def('later', 'Later'), run: async () => { entered(); await held; return staticResult; } },
    ] };
    const ctx = { ...context(), now: () => clock };
    const batch = ['first', 'later'].map((name, i) => ({ jsonrpc: '2.0', id: i + 71, method: 'tools/call', params: { name } }));
    const pending = handleMcp(new Request(URL_MCP, { method: 'POST', body: JSON.stringify(batch) }), server, ctx);
    await waiting;
    clock += elapsed;
    release();
    const res = await pending;
    const text = await res.text(), body = JSON.parse(text);
    assert.equal(res.status, 200);
    assert.deepEqual(body.map((item: Json) => item.id), [71, 72]);
    assert.equal(body[0].error, undefined, 'freshness failure remains a tool result, not a protocol error');
    assert.deepEqual(body[1].result, staticResult, 'static profile data remains unchanged');
    if (elapsed === 500) assert.deepEqual(body[0].result, early);
    else {
      assert.equal(body[0].result.isError, true);
      assert.equal(body[0].result.structuredContent.error.code, 'source-down');
      assert.equal(body[0].result._meta, undefined);
      assert.ok(!text.includes('early-current-facts'));
      assert.deepEqual(body[0].result.structuredContent.sources, []);
    }
  }
});

test('one-shot zero-TTL data is allowed directly and as the last batch message, but never queued before another message', async () => {
  const text = 'single-use-source-body';
  const single: ToolResult = { content: [{ type: 'text', text }], structuredContent: {
    type: 'read', answer: text, as_of: new Date(NOW).toISOString(), fresh_until: new Date(NOW).toISOString(), reusable: false,
    stale: false, cache_age_s: 0, sources: [{ id: 'fake', name: 'Fake', url: 'https://example.com/', read_at: new Date(NOW).toISOString() }] } };
  const server: McpServer = { ...SERVER, tools: [{ def: def('one', 'One'), run: async () => single }] };
  const call = { jsonrpc: '2.0', id: 81, method: 'tools/call', params: { name: 'one' } };
  const run = async (body: unknown) => (await (await handleMcp(new Request(URL_MCP, { method: 'POST', body: JSON.stringify(body) }), server, context())).json()) as Json;
  assert.deepEqual((await run(call)).result, single);
  assert.deepEqual((await run([PING, call]))[1].result, single);
  const held = await run([call, PING]);
  assert.equal(held[0].id, 81);
  assert.equal(held[0].result.isError, true);
  assert.ok(!JSON.stringify(held).includes(text));
  assert.deepEqual(held[1].result, {});
});

test('modern final result rejection retains only transport server metadata and never the expired embedded view', async () => {
  const staleView = answer('stale-view-facts', { 'shortstop/view': { observed: new Date(NOW - 1000).toISOString(), freshUntil: new Date(NOW).toISOString() } });
  const server: McpServer = { ...SERVER, tools: [{ def: def('shown', 'Shown'), run: async () => staleView }] };
  const body = { jsonrpc: '2.0', id: 91, method: 'tools/call', params: { name: 'shown', _meta: META } };
  const res = await handleMcp(new Request(URL_MCP, { method: 'POST', headers: {
    'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'shown' }, body: JSON.stringify(body) }), server, context());
  const got = await res.json() as Json;
  assert.equal(got.id, 91);
  assert.equal(got.error, undefined);
  assert.equal(got.result.resultType, 'complete');
  assert.equal(got.result.isError, true);
  assert.deepEqual(got.result._meta, { [SERVER_INFO]: SERVER.info });
  assert.ok(!JSON.stringify(got).includes('stale-view-facts'));
});
