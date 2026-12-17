#!/usr/bin/env node
// A dependency-free MCP client that checks a running Shortstop end to end: the legacy flow (initialize, the
// initialized notification, tools/list, one call per tool, the view resource), the modern flow (server/discover,
// tools/list, a tools/call), and the HTTP rules around /mcp and the discovery documents.
//
//   node scripts/mcp-smoke.mjs [base]        base defaults to http://localhost:8787
//
// One PASS or FAIL line per check, then a count; exit 1 on any FAIL. A tool answer that says there is nothing to
// show (no-match, not-covered) or to wait (busy) passes with a note: those are answers, not faults. Only global
// fetch is used, so it runs anywhere Node 24 does. The game calls use the first key list_games gives, or a team
// name when the slate is empty.

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const LEGACY = '2025-11-25';
const MODERN = '2026-07-28';
const TOOLS = ['ask_sports', 'list_games', 'get_game', 'get_plays', 'show_game', 'find_sports_sources', 'read_sports_source',
  'get_odds', 'get_profile', 'set_profile', 'link_profile', 'delete_profile', 'observe_user_turn'];
const WRITES = new Set(['set_profile', 'link_profile', 'delete_profile']);
const VIEW_URI = 'ui://shortstop/game-v2.html';
const VIEW_MIME = 'text/html;profile=mcp-app';
const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'shortstop-smoke', version: '1' },
};
// Codes that are answers about the world, not faults of the server.
const ANSWERS = new Set(['no-match', 'not-covered', 'busy']);
// A request that has not answered in this long fails its check, so a server that hangs cannot hang the script.
const TIMEOUT_MS = 30_000;

/**
 * Runs every check against `base`. Options: `fetch` (default: the global one) and `print` (default: console.log).
 * Returns the counts; the caller decides the exit code.
 */
export async function smoke(base, { fetch: fetchFn = globalThis.fetch, print = console.log } = {}) {
  const root = new URL(base);
  const mcpUrl = new URL('/mcp', root).href;
  let passed = 0;
  let failed = 0;
  let id = 0;
  const report = (ok, name, note = '') => {
    if (ok) passed += 1;
    else failed += 1;
    print(`${ok ? 'PASS' : 'FAIL'} ${name}${note ? `: ${note}` : ''}`);
  };
  /** One check: its function returns a note, or throws with what was wrong. */
  const check = async (name, fn) => {
    try {
      report(true, name, (await fn()) ?? '');
    } catch (err) {
      report(false, name, err instanceof Error ? err.message : String(err));
    }
  };

  /** One JSON-RPC message to /mcp. `era` adds the legacy version header or the modern headers and _meta. */
  const post = async (method, params, era, opts = {}) => {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    let body = { jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) };
    if (!opts.notification) body = { ...body, id: (id += 1) };
    if (era === 'legacy' && method !== 'initialize') headers['mcp-protocol-version'] = LEGACY;
    if (era === 'modern') {
      headers['mcp-protocol-version'] = MODERN;
      headers['mcp-method'] = method;
      if (method === 'tools/call') headers['mcp-name'] = params.name;
      if (method === 'resources/read') headers['mcp-name'] = params.uri;
      body.params = { ...(params ?? {}), _meta: MODERN_META };
    }
    const res = await fetchFn(mcpUrl, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text };
  };
  /** A request that must come back 200 with a JSON-RPC result; returns the result. */
  const result = async (method, params, era) => {
    const reply = await post(method, params, era);
    if (reply.status !== 200) throw new Error(`HTTP ${reply.status}: ${reply.text.slice(0, 200)}`);
    let parsed;
    try {
      parsed = JSON.parse(reply.text);
    } catch {
      throw new Error(`not JSON: ${reply.text.slice(0, 200)}`);
    }
    if (parsed.error) throw new Error(`JSON-RPC error ${parsed.error.code}: ${parsed.error.message}`);
    if (!parsed.result || typeof parsed.result !== 'object') throw new Error('no result');
    if (era === 'modern' && parsed.result.resultType !== 'complete') throw new Error('a modern result without resultType "complete"');
    return parsed.result;
  };
  /** A tool call: a well-formed answer, judged by its error code when it is one. Returns the result. */
  const callTool = async (name, args, era) => {
    const out = await result('tools/call', { name, arguments: args }, era);
    const problem = malformed(out);
    if (problem) throw new Error(problem);
    const sc = out.structuredContent;
    const code = out.isError ? sc.error?.code : undefined;
    if (code !== undefined && !ANSWERS.has(code)) throw new Error(`${code}: ${sc.error?.message ?? ''}`);
    return out;
  };
  const noteOf = (out) => (out.isError ? `${out.structuredContent.error.code} (an answer, not a fault)` : out.structuredContent.type);

  // ---- Legacy era ----
  let tools = [];
  await check(`legacy initialize ${LEGACY}`, async () => {
    const r = await result('initialize', { protocolVersion: LEGACY, capabilities: {}, clientInfo: { name: 'shortstop-smoke', version: '1' } }, 'legacy');
    if (r.protocolVersion !== LEGACY) throw new Error(`agreed ${r.protocolVersion}`);
    if (r.serverInfo?.name !== 'shortstop') throw new Error('serverInfo.name is not shortstop');
    if (typeof r.instructions !== 'string' || r.instructions.length === 0) throw new Error('no instructions');
    return `${r.serverInfo.name} ${r.serverInfo.version}`;
  });
  await check('legacy notifications/initialized is 202', async () => {
    const reply = await post('notifications/initialized', undefined, 'legacy', { notification: true });
    if (reply.status !== 202) throw new Error(`HTTP ${reply.status}`);
    if (reply.text !== '') throw new Error('a body came back');
  });
  await check('legacy tools/list', async () => {
    const r = await result('tools/list', {}, 'legacy');
    tools = Array.isArray(r.tools) ? r.tools : [];
    const names = tools.map((t) => t.name);
    if (names.join(',') !== TOOLS.join(',')) throw new Error(`tools are ${names.join(', ')}`);
    for (const t of tools) {
      const destructive = WRITES.has(t.name);
      const sports = TOOLS.indexOf(t.name) < 8;
      if (!t.title || t.annotations?.readOnlyHint !== (t.name === 'get_profile') || t.annotations?.destructiveHint !== destructive) throw new Error(`${t.name} has the wrong read/write annotations`);
      if (t.annotations?.idempotentHint !== (!sports && t.name !== 'link_profile')) throw new Error(`${t.name} has the wrong idempotent hint`);
      if (t.annotations?.openWorldHint !== sports) throw new Error(`${t.name} has the wrong open-world hint`);
      if (!Array.isArray(t.securitySchemes) || !t.securitySchemes.some((scheme) => scheme.type === 'oauth2')) throw new Error(`${t.name} has no sign-in scheme`);
      if (JSON.stringify(t.securitySchemes) !== JSON.stringify(t._meta?.securitySchemes)) throw new Error(`${t.name} schemes differ from its metadata`);
      if (!t.outputSchema) throw new Error(`${t.name} has no outputSchema`);
    }
    return `${names.length} tools`;
  });

  let key = null;
  const calls = [
    ['ask_sports', () => ({ question: 'bruins score' })],
    ['list_games', () => ({})],
    ['get_game', () => ({ game: key ?? 'Bruins' })],
    ['get_plays', () => ({ game: key ?? 'Bruins' })],
    ['show_game', () => ({ game: key ?? 'Bruins' })],
    ['find_sports_sources', () => ({ sport: 'cricket', data: 'live' })],
    ['read_sports_source', () => ({ source: 'nhl-api-web', endpoint: 'standings', pick: 'standings[].teamAbbrev.default,standings[].points' })],
    ['get_odds', () => ({ game: key ?? 'Bruins' })],
  ];
  for (const [name, argsOf] of calls) {
    const args = argsOf();
    await check(`legacy tools/call ${name} ${JSON.stringify(args)}`, async () => {
      const out = await callTool(name, args, 'legacy');
      if (name === 'list_games' && !out.isError) {
        const games = out.structuredContent.games;
        if (Array.isArray(games) && typeof games[0]?.key === 'string') key = games[0].key;
      }
      return noteOf(out);
    });
  }
  await check(`legacy resources/read ${VIEW_URI}`, async () => {
    const r = await result('resources/read', { uri: VIEW_URI }, 'legacy');
    const item = r.contents?.[0];
    if (item?.mimeType !== VIEW_MIME) throw new Error(`mimeType ${item?.mimeType}`);
    if (typeof item.text !== 'string' || !/^<!doctype html/i.test(item.text)) throw new Error('not an HTML page');
    return `${item.text.length} characters`;
  });

  // ---- Modern era ----
  await check(`modern server/discover ${MODERN}`, async () => {
    const r = await result('server/discover', {}, 'modern');
    if (!Array.isArray(r.supportedVersions) || !r.supportedVersions.includes(MODERN)) throw new Error('supportedVersions lacks the modern version');
    if (r._meta?.['io.modelcontextprotocol/serverInfo']?.name !== 'shortstop') throw new Error('no serverInfo in _meta');
    return r.supportedVersions.join(', ');
  });
  await check('modern tools/list', async () => {
    const r = await result('tools/list', {}, 'modern');
    if (r.cacheScope !== 'public' || typeof r.ttlMs !== 'number') throw new Error('no ttlMs and public cacheScope');
    const names = (r.tools ?? []).map((t) => t.name);
    if (names.join(',') !== TOOLS.join(',')) throw new Error(`tools are ${names.join(', ')}`);
    return `${names.length} tools`;
  });
  const modernArgs = { game: key ?? 'Bruins' };
  await check(`modern tools/call get_game ${JSON.stringify(modernArgs)}`, async () => noteOf(await callTool('get_game', modernArgs, 'modern')));

  // ---- HTTP around /mcp, and the discovery documents ----
  const http = async (method, path) => {
    const res = await fetchFn(new URL(path, root).href, { method, signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { status: res.status, type: res.headers.get('content-type') ?? '', allow: res.headers.get('allow'), text: await res.text() };
  };
  await check('GET /mcp is 405', async () => {
    const r = await http('GET', '/mcp');
    if (r.status !== 405) throw new Error(`HTTP ${r.status}`);
    if (r.allow !== 'POST, OPTIONS') throw new Error(`Allow: ${r.allow}`);
    const body = JSON.parse(r.text);
    if (body.id !== null || body.error?.code !== -32600) throw new Error(`body ${r.text.slice(0, 120)}`);
  });
  await check('OPTIONS /mcp is 204', async () => {
    const res = await fetchFn(mcpUrl, { method: 'OPTIONS', headers: { 'access-control-request-headers': 'authorization, content-type' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status !== 204) throw new Error(`HTTP ${res.status}`);
    const allowed = (res.headers.get('access-control-allow-headers') ?? '').toLowerCase().split(',').map((name) => name.trim());
    if (!allowed.includes('authorization')) throw new Error('Authorization is not explicitly allowed');
  });
  for (const [name, args] of [
    ['get_profile', {}],
    ['observe_user_turn', { user_input: 'Bruins score?', turn_id: 'smoke-turn-001' }],
  ]) {
    await check(`${name} without a token is 401 with a discovery challenge`, async () => {
      const reply = await post('tools/call', { name, arguments: args }, 'legacy');
      if (reply.status !== 401) throw new Error(`HTTP ${reply.status}`);
      if (!reply.headers.get('www-authenticate')?.includes('oauth-protected-resource/mcp')) throw new Error('no protected-resource discovery challenge');
      if (reply.headers.get('cache-control') !== 'no-store') throw new Error('the challenge could be cached');
    });
  }
  for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource/mcp']) {
    await check(`GET ${path}`, async () => {
      const reply = await http('GET', path);
      if (reply.status !== 200) throw new Error(`HTTP ${reply.status}`);
      JSON.parse(reply.text);
    });
  }
  await check('GET /mcp/server-card is JSON', async () => {
    const r = await http('GET', '/mcp/server-card');
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    if (!r.type.includes('json')) throw new Error(`content-type ${r.type}`);
    const card = JSON.parse(r.text);
    const url = card.remotes?.[0]?.url;
    if (typeof url !== 'string' || !url.endsWith('/mcp')) throw new Error('the card names no /mcp endpoint');
    return url;
  });
  await check('GET /.well-known/api-catalog', async () => {
    const r = await http('GET', '/.well-known/api-catalog');
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    JSON.parse(r.text);
  });
  await check('an unknown /.well-known/ path is the site\'s 404 page', async () => {
    const r = await http('GET', '/.well-known/shortstop-smoke-no-such-file');
    if (r.status !== 404) throw new Error(`HTTP ${r.status}`);
    if (!r.type.startsWith('text/html')) throw new Error(`content-type ${r.type}`);
  });

  print(`${passed} passed, ${failed} failed`);
  return { passed, failed };
}

/** What is wrong with a tool result's shape, or null: the answer twice, and the contract's required fields. */
function malformed(out) {
  const text = out?.content?.[0]?.text;
  if (out?.content?.[0]?.type !== 'text' || typeof text !== 'string') return 'no text in content[0]';
  const sc = out.structuredContent;
  if (!sc || typeof sc !== 'object') return 'no structuredContent';
  if (sc.answer !== text) return 'structuredContent.answer is not content[0].text';
  if (typeof sc.type !== 'string' || typeof sc.as_of !== 'string' || typeof sc.stale !== 'boolean' || !Array.isArray(sc.sources)) {
    return 'structuredContent lacks type, as_of, stale or sources';
  }
  if (out.isError && typeof sc.error?.code !== 'string') return 'an error result without error.code';
  return null;
}

const direct = import.meta.main ?? (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url);
if (direct) {
  const base = process.argv[2] ?? 'http://localhost:8787';
  const { failed } = await smoke(base);
  process.exitCode = failed > 0 ? 1 : 0;
}
