// The whole Worker under node with the MCP server wired in: fake Board and Room objects answering from the game
// fixtures, a fake Reader that records every read it is asked for, a fake assets binding holding the fixture
// registry and the site's 404 page, and a fake CALLS rate limiter. Through worker.fetch: the thirteen tools and their
// definitions, one golden call per tool, the GET mirrors and their status codes, the per-client limit on /mcp and
// /api/, the discovery documents, wrangler.jsonc, every path site/openapi.json names, the routes that were already
// here, real SQLite-backed Profiles and PKCE sign-in, what reaches the log, and scripts/mcp-smoke.mjs end to end.
// Nothing touches the network.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';
import type { Slate } from '../src/engine.ts';
import worker, * as entry from '../src/index.ts';
import type { WorkerEnv } from '../src/index.ts';
import { DATA_LINE } from '../src/mcp/answer.ts';
import { CONNECTED, OPEN } from '../src/mcp/contracts.ts';
import { ICON_DATA_URI } from '../src/mcp/icon.ts';
import { resetCounts } from '../src/mcp/limit.ts';
import { resetCallers } from '../src/profile/gate.ts';
import { resetClientDocs } from '../src/profile/oauth.ts';
import { INSTRUCTIONS, SERVER, SERVER_INFO, TOOLS } from '../src/mcp/server.ts';
import { GAME_VIEW_URI, VIEW_META_KEY } from '../src/mcp/types.ts';
import type { Tool, ToolResult } from '../src/mcp/types.ts';
import type { GameState } from '../src/model.ts';
import { resetRegistryCache } from '../src/registry.ts';
import { DIRECTORY_TYPE } from '../src/sign.ts';
import { renderLine, renderMarkdown, renderText } from '../src/text.ts';
import { assertSchema, dialectErrors } from './schema-check.ts';
import { sqliteStorage } from './fixtures/sqlite.ts';
import type { TestStorage } from './fixtures/sqlite.ts';

type Json = Record<string, any>;

const NOW = Date.parse('2026-12-15T00:50:00Z'); // the fixture slate is 2026-12-14's
const ROOT = join(import.meta.dirname, '..', '..');
const fixture = (name: string): string => readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8');
/** The fake source successfully checks these recorded facts now; play and start dates stay recorded. */
function validated<T>(value: T, at = NOW): T {
  const raw = value as Json;
  return { ...raw, observed: new Date(at).toISOString(), freshUntil: new Date(at + 60_000).toISOString(),
    ...(Array.isArray(raw.games) ? { games: raw.games.map((game) => validated(game, at)) } : {}) } as T;
}
const SLATE = validated(JSON.parse(fixture('mcp-slate.json')) as Slate);
const NHL_LIVE = validated(JSON.parse(fixture('mcp-state-nhl-live.json')) as GameState);
const MLB_LIVE = validated(JSON.parse(fixture('mcp-state-mlb-live.json')) as GameState);
const REGISTRY = fixture('registry.json');
const INDEX = fixture('sources-index.json');
const KEY = NHL_LIVE.key; // nhl.nhl.2026020532, Florida at Philadelphia, live
const STANDINGS = 'https://api-web.nhle.com/v1/standings/now';
const NOT_FOUND_PAGE = '<!doctype html><title>Not found</title>';
const ORDER = ['ask_sports', 'list_games', 'get_game', 'get_plays', 'show_game', 'find_sports_sources', 'read_sports_source',
  'get_odds', 'get_profile', 'set_profile', 'link_profile', 'delete_profile', 'observe_user_turn'];
const WRITES = new Set(['set_profile', 'link_profile', 'delete_profile']);
const RENDER: Record<string, (state: GameState) => string> = { line: renderLine, text: renderText, md: renderMarkdown };
const NOT_FOUND = { error: 'not_found', message: 'No such route or game. Game keys come from /api/board.' };
const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
};
const CLIENT = '203.0.113.7';
const ANTHROPIC = '160.79.104.10';

interface Options {
  /** What CALLS answers; 'none' leaves the binding out. */
  allow?: boolean | 'none';
  /** The Reader's answer to a read, or a throw. */
  reply?: (asked: Json) => Json | 'throw';
  proof?: string;
  jwk?: string;
  profiles?: boolean;
  cachedBoard?: boolean;
  /** A mixed-version or already-expired object response, for fail-closed checks. */
  sourceTime?: number | 'missing';
}

/** A good read of whatever was asked: a small JSON body, as the Reader returns it. */
function goodRead(asked: Json): Json {
  const text = '{"standings":[{"teamAbbrev":{"default":"BOS"},"points":40}]}';
  return {
    ok: true, text, total: text.length, offset: 0, returned: text.length, truncated: false, nextOffset: null,
    fields: ['standings[] (1)'], partial: false, readAt: new Date(Date.now() - 20_000).toISOString(), ageS: 20,
    expiresAt: new Date(Date.now() + 40_000).toISOString(), reusable: true, stale: false, finalUrl: asked.url,
    contentType: 'application/json',
  };
}

/** One deployment, with every request each binding is asked recorded. */
function world(opts: Options = {}) {
  const checked = <T>(value: T): T => {
    const result = validated(value, typeof opts.sourceTime === 'number' ? opts.sourceTime : Date.now());
    if (opts.sourceTime === 'missing') delete (result as Json).freshUntil;
    return result;
  };
  const asked = { board: [] as string[], room: [] as string[], reads: [] as Json[], assets: [] as string[], limits: [] as string[], profiles: [] as Json[] };
  const rooms = new Map<string, GameState>([[NHL_LIVE.key, NHL_LIVE], [MLB_LIVE.key, MLB_LIVE]]);
  const listed = new Set([...SLATE.games.map((ref) => ref.key), ...rooms.keys()]);
  const env = {
    ASSETS: {
      async fetch(request: Request): Promise<Response> {
        const path = new URL(request.url).pathname;
        asked.assets.push(path);
        if (path === '/data/registry.json') return new Response(REGISTRY, { headers: { 'content-type': 'application/json' } });
        if (path === '/data/sources.json') return new Response(INDEX, { headers: { 'content-type': 'application/json' } });
        if (path === '/') return new Response('<!doctype html><title>Shortstop</title>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
        return new Response(NOT_FOUND_PAGE, { status: 404, headers: { 'content-type': 'text/html; charset=utf-8' } });
      },
    },
    BOARD: {
      getByName: () => ({
        async fetch(address: string): Promise<Response> {
          asked.board.push(address);
          const url = new URL(address);
          if (url.pathname === '/slate') return Response.json(checked({ ...SLATE, date: url.searchParams.get('date') ?? SLATE.date }),
            opts.cachedBoard ? { headers: { 'cache-control': 'public, max-age=5' } } : undefined);
          if (url.pathname === '/listed') return listed.has(url.searchParams.get('key') ?? '') ? new Response(null, { status: 204 }) : Response.json(NOT_FOUND, { status: 404 });
          if (url.pathname === '/health') return Response.json({ ok: true, time: new Date(NOW).toISOString(), adapters: [] });
          return Response.json(NOT_FOUND, { status: 404 });
        },
      }),
    },
    ROOM: {
      getByName: (key: string) => ({
        async fetch(address: string): Promise<Response> {
          asked.room.push(address);
          const recorded = rooms.get(key);
          if (!recorded) return Response.json(NOT_FOUND, { status: 404 });
          const held = checked(recorded);
          const url = new URL(address);
          if (url.pathname === '/events') return Response.json({ key, events: held.events, observed: held.observed, freshUntil: held.freshUntil, stale: held.stale });
          const format = url.searchParams.get('format');
          return format ? new Response(RENDER[format](held), { headers: { 'x-shortstop-observed': held.observed,
            'x-shortstop-fresh-until': held.freshUntil ?? '' } }) : Response.json(held);
        },
      }),
    },
    READER: {
      getByName: (name: string) => ({
        async fetch(input: string, init?: RequestInit): Promise<Response> {
          assert.equal(name, 'reader');
          assert.equal(input, 'https://reader/read');
          assert.equal(init?.method, 'POST');
          const read = JSON.parse(String(init?.body)) as Json;
          asked.reads.push(read);
          const out = (opts.reply ?? goodRead)(read);
          if (out === 'throw') throw new Error('reader-fault-words-never-shown');
          return Response.json(out);
        },
      }),
    },
    ...(opts.allow === 'none' ? {} : {
      CALLS: {
        async limit({ key }: { key: string }): Promise<{ success: boolean }> {
          asked.limits.push(key);
          return { success: opts.allow !== false };
        },
      },
    }),
    MCP_REGISTRY_AUTH: opts.proof ?? '',
    ...(opts.jwk === undefined ? {} : { BOT_SIGNING_JWK: opts.jwk }),
  } as unknown as WorkerEnv;
  if (opts.profiles) {
    const storage = sqliteStorage();
    stores.push(storage);
    let alarm: number | null = null;
    env.TOKEN_MAC_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString('base64');
    const store = new entry.Profiles({
      storage: { ...storage, getAlarm: async () => alarm, setAlarm: async (at: number) => { alarm = at; } },
      blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
    }, env, { now: () => Date.now() });
    env.PROFILES = { getByName: (name: string) => {
      assert.equal(name, 'profiles');
      return { fetch: async (url: string, init?: RequestInit) => {
        asked.profiles.push(JSON.parse(String(init?.body)));
        return store.fetch(new Request(url, init));
      } };
    } };
  }
  const send = (path: string, init?: RequestInit): Promise<Response> => worker.fetch(new Request(`https://shortstop.sh${path}`, init), env);
  return { env, asked, send };
}
type World = ReturnType<typeof world>;

/** One JSON-RPC request to /mcp, legacy unless `modern`, from `ip` when given. */
async function rpc(w: World, method: string, params: Json = {}, opts: { modern?: boolean; ip?: string; token?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (opts.ip) headers['cf-connecting-ip'] = opts.ip;
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const body: Json = { jsonrpc: '2.0', id: 1, method, params };
  if (opts.modern) {
    headers['mcp-protocol-version'] = '2026-07-28';
    headers['mcp-method'] = method;
    if (method === 'tools/call') headers['mcp-name'] = String(params.name);
    if (method === 'resources/read') headers['mcp-name'] = String(params.uri);
    body.params = { ...params, _meta: META };
  } else if (method !== 'initialize') {
    headers['mcp-protocol-version'] = '2025-11-25';
  }
  const res = await w.send('/mcp', { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, headers: res.headers, body: (await res.json()) as Json };
}

const toolNamed = (name: string): Tool => {
  const tool = TOOLS.find((t) => t.def.name === name);
  assert.ok(tool, name);
  return tool;
};

/** A tools/call through the Worker, checked as every answer must be: the answer twice, its schema, its size. */
async function call(w: World, name: string, args: Json, opts: { modern?: boolean; ip?: string; token?: string } = {}) {
  const reply = await rpc(w, 'tools/call', { name, arguments: args }, opts);
  assert.equal(reply.status, 200);
  assert.equal(reply.body.error, undefined, JSON.stringify(reply.body.error));
  const result = reply.body.result as ToolResult & Json;
  const text = result.content[0].text;
  const sc = result.structuredContent as Json;
  assert.equal(sc.answer, text);
  assertSchema(sc, toolNamed(name).def.outputSchema, `${name} ${JSON.stringify(args)}`);
  assert.ok(JSON.stringify([result.content, result.structuredContent]).length <= 30_000, 'the model-visible parts pass 30,000 characters');
  assert.ok(JSON.stringify(result).length <= 75_000, 'a whole result passes 75,000 characters');
  return { result, text, sc };
}

async function getJson(w: World, path: string, init?: RequestInit) {
  const res = await w.send(path, init);
  return { status: res.status, headers: res.headers, body: (await res.json()) as Json };
}

/** Every object anywhere in `value` that has a `ui` object holding `key`, by path. */
function uiHolding(value: unknown, key: string, at = '$'): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => uiHolding(v, key, `${at}[${i}]`));
  if (!value || typeof value !== 'object') return [];
  const found: string[] = [];
  for (const [name, v] of Object.entries(value)) {
    if (name === 'ui' && v && typeof v === 'object' && Object.hasOwn(v, key)) found.push(`${at}.ui.${key}`);
    found.push(...uiHolding(v, key, `${at}.${name}`));
  }
  return found;
}

/** JSONC as wrangler reads it: line and block comments, and trailing commas, outside strings. */
function parseJsonc(text: string): Json {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) throw new Error('wrangler.jsonc: a block comment never ends');
      i = end + 1;
    } else {
      out += c;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1')) as Json;
}

let lines: string[] = [];
let stores: TestStorage[] = [];

beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: NOW });
  resetRegistryCache();
  resetCounts();
  resetCallers();
  resetClientDocs();
  lines = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    mock.method(console, level, (...args: unknown[]) => void lines.push(args.map(String).join(' ')));
  }
});

afterEach(() => {
  for (const store of stores) store.db.close();
  stores = [];
  mock.timers.reset();
  mock.restoreAll();
});

// ---- The server as clients see it ----

test('tools/list: thirteen tools in order, with schemes, write hints and the small input dialect', async () => {
  const w = world();
  const lists = [];
  for (let i = 0; i < 3; i++) lists.push((await rpc(w, 'tools/list')).body.result.tools as Json[]);
  assert.deepEqual(lists[1], lists[0], 'the same list every time');
  assert.deepEqual(lists[2], lists[0]);
  const tools = lists[0];
  assert.deepEqual(tools.map((t) => t.name), ORDER);
  assert.deepEqual(SERVER.tools.map((t) => t.def.name), ORDER);
  for (const t of tools) {
    assert.match(t.name, /^[a-z][a-z_]{2,63}$/);
    assert.equal(typeof t.title, 'string');
    assert.ok(t.title.length > 0, t.name);
    assert.deepEqual(t.annotations, {
      title: t.title, readOnlyHint: t.name === 'get_profile', destructiveHint: WRITES.has(t.name),
      idempotentHint: !ORDER.slice(0, 8).includes(t.name) && t.name !== 'link_profile',
      openWorldHint: ORDER.slice(0, 8).includes(t.name),
    }, t.name);
    const scheme = ORDER.slice(8).includes(t.name) ? CONNECTED : OPEN;
    assert.deepEqual(t.securitySchemes, scheme, t.name);
    assert.deepEqual(t._meta?.securitySchemes, scheme, `${t.name} metadata`);
    assert.ok(t.outputSchema && t.outputSchema.type === 'object', `${t.name} has an outputSchema`);
    assert.deepEqual([...t.outputSchema.required].sort(), ['answer', 'as_of', 'sources', 'stale', 'type'], t.name);
    assert.ok(t.description.length < 1_200, `${t.name}: ${t.description.length} characters`);
    assert.deepEqual(dialectErrors(t.inputSchema), [], t.name);
    assert.equal(t._meta?.ui?.visibility, undefined, `${t.name} hides itself from a model`);
  }
  assert.deepEqual(uiHolding(tools, 'domain'), []);
  assert.deepEqual(tools.find((t) => t.name === 'show_game')?._meta?.ui, { resourceUri: GAME_VIEW_URI });
});

test('initialize and server/discover: who the server is, its icon and instructions, and no ui.domain anywhere', async () => {
  const w = world();
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Json;
  const init = (await rpc(w, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } })).body.result;
  assert.equal(init.protocolVersion, '2025-11-25');
  assert.deepEqual(init.serverInfo, SERVER_INFO);
  assert.deepEqual(init.serverInfo, {
    name: 'shortstop', title: 'Shortstop', version: pkg.version, description: 'Live sports data for AI agents',
    websiteUrl: 'https://shortstop.sh', icons: [{ src: ICON_DATA_URI, mimeType: 'image/png', sizes: ['96x96'] }],
  });
  assert.match(ICON_DATA_URI, /^data:image\/png;base64,/);
  assert.equal(init.instructions, INSTRUCTIONS);
  assert.ok(INSTRUCTIONS.length < 1_000, `${INSTRUCTIONS.length} characters`);
  for (const name of ORDER) assert.ok(INSTRUCTIONS.includes(name), `the instructions name ${name}`);

  const discover = await rpc(w, 'server/discover', {}, { modern: true });
  assert.equal(discover.status, 200);
  assert.equal(discover.body.result.resultType, 'complete');
  assert.equal(discover.body.result.instructions, INSTRUCTIONS);
  assert.deepEqual(discover.body.result._meta['io.modelcontextprotocol/serverInfo'], SERVER_INFO);
  assert.equal(discover.body.result.serverInfo, undefined);

  const resources = (await rpc(w, 'resources/list')).body.result;
  const view = (await rpc(w, 'resources/read', { uri: GAME_VIEW_URI }, { modern: true })).body.result;
  assert.deepEqual(resources.resources.map((r: Json) => r.uri), [GAME_VIEW_URI]);
  assert.equal(view.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(view.contents[0].text, /^<!doctype html/i);
  assert.deepEqual(uiHolding([init, discover.body, resources, view], 'domain'), [], 'ui.domain is never set: Claude errors on it');
});

test('/mcp and /mcp/ are the endpoint: OPTIONS 204, GET 405, a POST answered, from either host', async () => {
  const w = world();
  for (const path of ['/mcp', '/mcp/']) {
    assert.equal((await w.send(path, { method: 'OPTIONS' })).status, 204);
    const get = await w.send(path);
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('allow'), 'POST, OPTIONS');
    assert.equal(get.headers.get('access-control-allow-credentials'), null);
  }
  const www = await worker.fetch(new Request('https://www.shortstop.sh/mcp/', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' }),
  }), w.env);
  assert.deepEqual(await www.json(), { jsonrpc: '2.0', id: 7, result: {} });
});

// ---- One golden call per tool ----

test('golden: ask_sports "flyers score" answers from the live game, with its source, address and time', async () => {
  const w = world();
  const { result, text, sc } = await call(w, 'ask_sports', { question: 'flyers score' });
  assert.equal(result.isError, undefined, text);
  assert.equal(sc.type, 'feed');
  assert.equal(sc.answered, true);
  assert.equal(sc.route, 'game');
  assert.deepEqual(sc.games, [KEY]);
  assert.ok(text.includes(NHL_LIVE.source.url), text);
  assert.match(text, /\b\d\d:\d\d:\d\dZ\b/);
  assert.ok(w.asked.room.some((a) => a.startsWith('https://room/state')));
});

test('golden: list_games {} is the slate, live games first, with keys', async () => {
  const w = world();
  const { text, sc } = await call(w, 'list_games', {});
  assert.equal(sc.type, 'slate');
  assert.equal(sc.date, '2026-12-14');
  assert.equal(sc.total, 7);
  assert.ok(text.startsWith('Slate 2026-12-14, 7 games (4 live, 2 upcoming, 1 final).'), text);
  assert.equal(sc.games[0].phase, 'live');
  assert.ok(text.includes(KEY));
});

test('golden: get_game by key is the one-line render with the source address', async () => {
  const w = world();
  const { result, text, sc } = await call(w, 'get_game', { game: KEY });
  assert.equal(result.isError, undefined, text);
  assert.equal(sc.type, 'feed');
  assert.equal(sc.key, KEY);
  assert.ok(text.startsWith(renderLine(NHL_LIVE)), text);
  assert.ok(text.endsWith(` Address: ${NHL_LIVE.source.url}.`), text);
  assert.deepEqual(sc.sources.map((s: Json) => s.url), [NHL_LIVE.source.url]);
});

test('golden: get_plays the newest three, then only newer ones', async () => {
  const w = world();
  const { sc } = await call(w, 'get_plays', { game: KEY, last: 3 });
  assert.equal(sc.type, 'plays');
  assert.equal(sc.plays.length, 3);
  const newest = NHL_LIVE.events.at(-1);
  assert.equal(sc.plays.at(-1).seq, newest?.seq);
  const after = await call(w, 'get_plays', { game: KEY, after_seq: newest?.seq ?? 0 });
  assert.equal(after.sc.plays.length, 0);
});

test('golden: show_game is the text picture in a code block, with the view state in _meta and the stream address', async () => {
  const w = world();
  const { result, text, sc } = await call(w, 'show_game', { game: KEY });
  assert.equal(sc.type, 'drawing');
  assert.ok(text.includes('```text\n'), text);
  const drawing = text.split('```text\n')[1].split('```')[0].trimEnd().split('\n');
  assert.ok(drawing.every((line) => [...line].length <= 34), text);
  assert.equal(sc.stream, `https://shortstop.sh/api/game/${KEY}/stream`);
  assert.equal(typeof sc.createdAt, 'number');
  assert.equal((result._meta?.[VIEW_META_KEY] as Json).key, KEY);
  assert.equal(sc[VIEW_META_KEY], undefined, 'the bulky state stays out of what the model reads');
});

test('golden: find_sports_sources cricket live names the readable source with an example read', async () => {
  const w = world();
  const { sc } = await call(w, 'find_sports_sources', { sport: 'cricket', data: 'live' });
  assert.equal(sc.type, 'sources');
  assert.deepEqual(sc.results.map((r: Json) => r.id), ['cricket-live-site']);
  assert.equal(sc.next?.tool, 'read_sports_source');
  assert.deepEqual(w.asked.assets, ['/data/registry.json'], 'the index of every manifest is not read for this');
});

test('golden: read_sports_source reads one listed endpoint through the Reader, quoting the body between nonce lines', async () => {
  const w = world();
  const pick = 'standings[].teamAbbrev.default,standings[].points';
  const { result, text, sc } = await call(w, 'read_sports_source', { source: 'nhl-api-web', endpoint: 'standings', pick });
  assert.equal(result.isError, undefined, text);
  assert.equal(w.asked.reads.length, 1);
  const read = w.asked.reads[0];
  assert.equal(read.url, STANDINGS);
  assert.equal(read.sourceId, 'nhl-api-web');
  assert.equal(read.pick, pick);
  assert.equal(read.format, 'json');
  assert.ok(read.hosts.includes('api-web.nhle.com'));
  assert.equal(sc.type, 'read');
  assert.equal(sc.sources[0].url, STANDINGS);
  assert.ok(text.includes(DATA_LINE), text);
  const begins = /Source text begins \[([0-9a-f]{8,32})\]/.exec(text);
  assert.ok(begins, text);
  assert.ok(text.includes(`Source text ends [${begins[1]}]`), text);
  assert.ok(text.includes('"points":40'), text);
});

test('mixed-version and exact-expiry object replies never expose recorded facts over MCP or HTTP', async () => {
  for (const sourceTime of ['missing', NOW - 60_000] as const) {
    const w = world({ sourceTime });
    for (const [name, args] of [['list_games', {}], ['get_game', { game: KEY }]] as const) {
      const { result, sc, text } = await call(w, name, args);
      assert.equal(result.isError, true, `${name}: ${sourceTime}`);
      assert.equal(sc.error.code, 'source-down');
      assert.equal(sc.game, undefined);
      assert.equal(result._meta?.[VIEW_META_KEY], undefined);
      assert.doesNotMatch(text, /FLA 1 at PHI 3/);
    }
    for (const path of ['/api/board', `/api/game/${KEY}`, `/api/game/${KEY}?format=line`, `/api/game/${KEY}/events`, `/api/game/${KEY}/stream`]) {
      const res = await w.send(path);
      assert.equal(res.status, 502, `${path}: ${sourceTime}`);
      assert.doesNotMatch(await res.text(), /FLA 1 at PHI 3|"events"|"home"/);
    }
  }
});

test('Reader replies missing proof, exactly expired, future or marked stale stay fact-free in both transports', async () => {
  const invalid: Array<(reply: Json) => void> = [
    (reply) => { delete reply.expiresAt; delete reply.reusable; },
    (reply) => { reply.expiresAt = new Date(NOW).toISOString(); },
    (reply) => { reply.readAt = new Date(NOW + 1).toISOString(); },
    (reply) => { reply.stale = true; },
  ];
  for (const change of invalid) {
    const w = world({ reply: (asked) => { const reply = goodRead(asked); change(reply); return reply; } });
    const { result, sc, text } = await call(w, 'read_sports_source', { source: 'nhl-api-web', endpoint: 'standings' });
    assert.equal(result.isError, true);
    assert.equal(sc.error.code, 'source-down');
    assert.doesNotMatch(text, /"points":40/);
    const res = await w.send('/api/source/nhl-api-web/standings');
    assert.equal(res.status, 502);
    assert.doesNotMatch(await res.text(), /"points":40/);
  }
});

// ---- The same tools over GET ----

test('GET mirrors: /api/sources and /api/sources/{id} answer exactly what the tool answers on /mcp', async () => {
  const w = world();
  const viaMcp = (await call(w, 'find_sports_sources', { sport: 'cricket', data: 'live' })).sc;
  const viaGet = await getJson(w, '/api/sources?sport=cricket&data=live');
  assert.equal(viaGet.status, 200);
  assert.equal(viaGet.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(viaGet.headers.get('cache-control'), 'no-store');
  assert.equal(viaGet.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(viaGet.body, viaMcp);

  const one = await getJson(w, '/api/sources/nhl-api-web');
  assert.equal(one.status, 200);
  assert.deepEqual(one.body, (await call(w, 'find_sports_sources', { source: 'nhl-api-web' })).sc);

  const head = await w.send('/api/sources?sport=cricket', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  const unusable = await getJson(w, '/api/sources?sport=cricket&unusable=true&limit=5');
  assert.equal(unusable.status, 200);
  assert.ok(w.asked.assets.includes('/data/sources.json'), 'unusable=true reads the index');
});

test('GET mirrors: /api/ask is ask_sports, and /api/source/{id}/{endpoint} is read_sports_source with name=value parameters', async () => {
  const w = world();
  const viaMcp = (await call(w, 'ask_sports', { question: 'flyers score' })).sc;
  const asked = await getJson(w, '/api/ask?q=flyers%20score&tz=America%2FNew_York');
  assert.equal(asked.status, 200);
  for (const field of ['type', 'route', 'games', 'answered']) assert.deepEqual(asked.body[field], viaMcp[field], field);

  const read = await getJson(w, `/api/source/nhl-api-web/standings?pick=${encodeURIComponent('standings[].points')}&max_chars=600`);
  assert.equal(read.status, 200);
  assert.equal(read.body.type, 'read');
  assert.equal(read.body.sources[0].url, STANDINGS);
  assert.equal(w.asked.reads.at(-1)?.pick, 'standings[].points');
  assert.equal(w.asked.reads.at(-1)?.maxChars, 600);

  assert.equal((await getJson(w, '/api/source/nhl-api-web/scoreboard?date=2026-12-14')).status, 200);
  assert.equal(w.asked.reads.at(-1)?.url, 'https://api-web.nhle.com/v1/score/2026-12-14');
  // A parameter may also come as params=<name>=<value>: how an endpoint parameter named pick, offset or max_chars is sent.
  assert.equal((await getJson(w, '/api/source/nhl-api-web/club-stats?team=BOS&params=season%3D2025')).status, 200);
  assert.equal(w.asked.reads.at(-1)?.url, 'https://api-web.nhle.com/v1/club-stats/BOS/2025');
});

test('GET mirrors: each error code has its status, and busy says when to come back', async () => {
  const w = world();
  const expect = async (path: string, status: number, code: string) => {
    const r = await getJson(w, path);
    assert.equal(r.status, status, `${path}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.type, 'error', path);
    assert.equal(r.body.error.code, code, path);
    assert.equal(typeof r.body.answer, 'string');
    return r;
  };
  await expect('/api/sources', 400, 'bad-argument');
  await expect('/api/sources?sport=cricket&limit=lots', 400, 'bad-argument');
  await expect('/api/sources?sport=cricket&unusable=perhaps', 400, 'bad-argument');
  await expect('/api/ask', 400, 'bad-argument');
  await expect('/api/source/nhl-api-web/standings?offset=abc', 400, 'bad-argument');
  await expect('/api/sources/zz-no-such-source', 404, 'no-match');
  await expect(`/api/sources?query=${encodeURIComponent('https://example.com/feed')}`, 403, 'refused');
  assert.equal(w.asked.reads.length, 0, 'no refused or malformed read reached the Reader');

  const busy = world({ reply: () => ({ ok: false, code: 'busy', reason: 'the host is paced', retryAfterS: 30 }) });
  const paced = await getJson(busy, '/api/source/nhl-api-web/standings');
  assert.equal(paced.status, 503);
  assert.equal(paced.body.error.code, 'busy');
  assert.equal(paced.headers.get('retry-after'), String(paced.body.error.retry_after_s));

  const down = world({ reply: () => ({ ok: false, code: 'source-down', reason: 'no answer in 8 seconds' }) });
  assert.equal((await getJson(down, '/api/source/nhl-api-web/standings')).status, 502);

  const broken = world({ reply: () => 'throw' });
  const res = await broken.send('/api/source/nhl-api-web/standings');
  assert.ok(res.status === 502 || res.status === 503, `a Reader that cannot be reached: ${res.status}`);
  assert.ok(!(await res.text()).includes('reader-fault-words-never-shown'), 'the fault\'s own words never reach the answer');

  assert.equal((await w.send('/api/ask?q=flyers', { method: 'POST' })).status, 405);
});

// ---- The per-client limit ----

test('limit: CALLS refusing gives a busy tool result at HTTP 200 on /mcp, and 429 with Retry-After: 60 on /api/', async () => {
  const w = world({ allow: false });
  const { result, sc } = await call(w, 'get_game', { game: KEY }, { ip: CLIENT });
  assert.equal(result.isError, true);
  assert.equal(sc.error.code, 'busy');
  assert.equal(sc.error.retry_after_s, 60);
  assert.equal(w.asked.room.length + w.asked.board.length, 0, 'the tool never ran');

  for (const path of ['/api/ask?q=flyers%20score', '/api/sources?sport=cricket', '/api/sources/nhl-api-web', '/api/source/nhl-api-web/standings']) {
    const r = await getJson(w, path, { headers: { 'cf-connecting-ip': CLIENT } });
    assert.equal(r.status, 429, path);
    assert.equal(r.headers.get('retry-after'), '60', path);
    assert.equal(r.body.error.code, 'busy', path);
  }
  assert.equal(w.asked.reads.length, 0);
  assert.deepEqual(new Set(w.asked.limits), new Set([CLIENT]));
  for (const path of ['/api/board', '/api/health', `/api/game/${KEY}`, `/api/game/${KEY}/events`, `/api/game/${KEY}/stream`]) {
    assert.equal((await w.send(path, { headers: { 'cf-connecting-ip': CLIENT } })).status, 429, path);
  }
  assert.equal(w.asked.room.length + w.asked.board.length + w.asked.profiles.length, 0, 'no limited live route reached an object');
});

test('public board cache saves object requests but never bypasses admission or date validation', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  const saved = new Map<string, Response>();
  let matches = 0;
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    match: async (key: Request) => { matches++; return saved.get(key.url)?.clone(); },
    put: async (key: Request, reply: Response) => { saved.set(key.url, new Response(await reply.arrayBuffer(), { headers: reply.headers })); },
  } } });
  try {
    const w = world({ cachedBoard: true });
    const headers = { 'cf-connecting-ip': CLIENT };
    assert.equal((await w.send('/api/board', { headers })).status, 200);
    const held = await w.send('/api/board', { headers });
    assert.equal(held.status, 200);
    assert.equal(held.headers.has('x-shortstop-cache-until'), false);
    assert.equal(w.asked.board.length, 1);
    assert.equal(w.asked.limits.length, 2, 'a cache hit still spends admission');
    const beforeInvalid = matches;
    assert.equal((await w.send('/api/board?date=impossible', { headers })).status, 400);
    assert.equal(matches, beforeInvalid, 'invalid dates never consult the cache');
    mock.method(w.env.CALLS!, 'limit', async () => ({ success: false }));
    assert.equal((await w.send('/api/board', { headers })).status, 429);
    assert.equal(matches, beforeInvalid, 'a denied caller cannot consult the cache');
    assert.equal(w.asked.board.length, 1);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'caches', previous);
    else Reflect.deleteProperty(globalThis, 'caches');
  }
});

test('limit: an Anthropic address never reaches CALLS; two IPv6 addresses in one /64 are one client', async () => {
  const w = world({ allow: false });
  const { result } = await call(w, 'list_games', {}, { ip: ANTHROPIC });
  assert.equal(result.isError, undefined);
  assert.equal((await w.send('/api/sources?sport=cricket', { headers: { 'cf-connecting-ip': ANTHROPIC } })).status, 200);
  assert.deepEqual(w.asked.limits, []);

  await call(w, 'list_games', {}, { ip: '2001:db8:aa:1::5' });
  await w.send('/api/sources?sport=cricket', { headers: { 'cf-connecting-ip': '2001:db8:aa:1:ffff:ffff:ffff:1' } });
  assert.deepEqual(w.asked.limits, ['2001:db8:aa:1::/64', '2001:db8:aa:1::/64']);
});

test('limit: without CALLS the isolate counts, and the 61st call in a minute from one address is refused', async () => {
  const w = world({ allow: 'none' });
  for (let i = 0; i < 60; i++) {
    const r = await w.send('/api/sources?sport=cricket', { headers: { 'cf-connecting-ip': CLIENT } });
    assert.equal(r.status, 200, `call ${i + 1}`);
  }
  const over = await call(w, 'list_games', {}, { ip: CLIENT });
  assert.equal(over.sc.error?.code, 'busy', 'the 61st, on /mcp');
  assert.equal((await w.send('/api/sources?sport=cricket', { headers: { 'cf-connecting-ip': '198.51.100.9' } })).status, 200, 'another address');
  mock.timers.tick(60_000);
  assert.equal((await call(w, 'list_games', {}, { ip: CLIENT })).result.isError, undefined, 'a minute later');
});

// ---- Discovery documents ----

test('discovery: the server card, the AI catalog and the API catalog (GET body, HEAD Link only)', async () => {
  const w = world();
  const card = await w.send('/mcp/server-card');
  assert.equal(card.status, 200);
  assert.equal(card.headers.get('content-type'), 'application/mcp-server-card+json');
  assert.equal(((await card.json()) as Json).remotes[0].url, 'https://shortstop.sh/mcp');
  const ai = await w.send('/.well-known/ai-catalog.json');
  assert.equal(ai.status, 200);
  assert.equal(((await ai.json()) as Json).entries[0].url, 'https://shortstop.sh/mcp/server-card');
  const api = await w.send('/.well-known/api-catalog');
  assert.equal(api.status, 200);
  assert.ok(JSON.stringify(await api.json()).includes('https://shortstop.sh/openapi.json'));
  const head = await w.send('/.well-known/api-catalog', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('link'), '</.well-known/api-catalog>; rel="api-catalog"');
  assert.equal(await head.text(), '');
  const cardHead = await w.send('/mcp/server-card', { method: 'HEAD' });
  assert.equal(cardHead.status, 200);
  assert.equal(await cardHead.text(), '');
  assert.equal((await w.send('/mcp/server-card', { method: 'POST' })).status, 405);
  const other = await w.send('/mcp/tools');
  assert.equal(other.status, 404);
  assert.equal(((await other.json()) as Json).error, 'not_found');
  assert.deepEqual(w.asked.assets, [], 'none of these is a static file');
});

test('discovery: an unknown /.well-known/ path is handed to the static files, and gets the site\'s 404 page', async () => {
  const w = world();
  const res = await w.send('/.well-known/security.txt');
  assert.equal(res.status, 404);
  assert.equal(await res.text(), NOT_FOUND_PAGE);
  assert.deepEqual(w.asked.assets, ['/.well-known/security.txt']);
});

test('discovery: the MCP Registry proof is served as text once set, and is 404 while empty or not a proof line', async () => {
  assert.equal((await world().send('/.well-known/mcp-registry-auth')).status, 404);
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as unknown as { publicKey: CryptoKey };
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const proof = `v=MCPv1; k=ed25519; p=${btoa(String.fromCharCode(...raw))}`;
  const res = await world({ proof: `${proof}\n` }).send('/.well-known/mcp-registry-auth');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(await res.text(), proof);
  const bad = await world({ proof: 'line one\nline two' }).send('/.well-known/mcp-registry-auth');
  assert.equal(bad.status, 404);
  assert.ok(!(await bad.text()).includes('line one'));
});

test('discovery: the key directory is 404 with no signing key or a broken one, and the public keys once one is set', async () => {
  const path = '/.well-known/http-message-signatures-directory';
  assert.equal((await world().send(path)).status, 404);
  assert.equal((await world({ jwk: 'not a key' }).send(path)).status, 404);
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as unknown as { privateKey: CryptoKey };
  const { kty, crv, x, d } = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as Json;
  const res = await world({ jwk: btoa(JSON.stringify({ kty, crv, x, d })) }).send(path);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), DIRECTORY_TYPE);
  const body = (await res.json()) as Json;
  assert.equal(body.keys[0].x, x);
  assert.equal(body.keys[0].kty, 'OKP');
  assert.ok(!JSON.stringify(body).includes(d), 'the private half is never published');
  assert.ok(res.headers.get('signature'));
});

// ---- Configuration, the routes that were here, and the log ----

test('wrangler.jsonc: the run_worker_first patterns, the Reader object and its migration, CALLS, and invocation logs off', () => {
  const config = parseJsonc(readFileSync(join(ROOT, 'wrangler.jsonc'), 'utf8'));
  // The plan's five less "/mcp/": "/mcp/*" covers it, and wrangler refuses to start with a rule another makes redundant.
  const rules = config.assets.run_worker_first as string[];
  assert.deepEqual(rules, ['/api/*', '/mcp', '/mcp/*', '/.well-known/*', '/oauth/*']);
  for (const rule of rules) {
    const wider = rules.find((other) => other !== rule && other.endsWith('*') && rule.startsWith(other.slice(0, -1)));
    assert.equal(wider, undefined, `${rule} is made redundant by ${wider}`);
  }
  assert.equal(config.observability.logs.enabled, true);
  assert.equal(config.observability.logs.invocation_logs, false);
  assert.deepEqual(config.durable_objects.bindings, [
    { name: 'BOARD', class_name: 'Board' }, { name: 'ROOM', class_name: 'Room' }, { name: 'READER', class_name: 'Reader' },
    { name: 'PROFILES', class_name: 'Profiles' }, { name: 'ODDS', class_name: 'OddsBook' },
  ]);
  assert.deepEqual(config.migrations, [{ tag: 'v1', new_sqlite_classes: ['Board', 'Room'] }, { tag: 'v2', new_sqlite_classes: ['Reader'] },
    { tag: 'v3', new_sqlite_classes: ['Profiles', 'OddsBook'] }]);
  assert.ok(config.compatibility_flags.includes('global_fetch_strictly_public'));
  const [calls, wide, ...others] = config.ratelimits as Json[];
  assert.equal(others.length, 0);
  assert.equal(calls.name, 'CALLS');
  assert.match(calls.namespace_id, /^[1-9][0-9]*$/);
  assert.deepEqual(calls.simple, { limit: 60, period: 60 });
  assert.deepEqual(wide, { name: 'CALLS_WIDE', namespace_id: '6061', simple: { limit: 240, period: 60 } });
  assert.deepEqual(config.vars, { MCP_REGISTRY_AUTH: '' }, 'BOT_SIGNING_JWK is a secret, never a var');
  // Every class a binding or a migration names is a class the Worker exports.
  const named = [...config.durable_objects.bindings.map((b: Json) => b.class_name), ...config.migrations.flatMap((m: Json) => m.new_sqlite_classes)];
  for (const name of named) assert.equal(typeof (entry as Json)[name], 'function', name);
});

test('every path site/openapi.json names is routed, and answers with the values it documents', async () => {
  const spec = JSON.parse(readFileSync(join(ROOT, 'site', 'openapi.json'), 'utf8')) as Json;
  const samples: Record<string, string> = { key: KEY, id: 'nhl-api-web', endpoint: 'standings', q: 'flyers score' };
  const paths = Object.keys(spec.paths as Json);
  assert.ok(paths.length >= 9, paths.join(' '));
  for (const template of paths) {
    if (!spec.paths[template].get) continue; // POST/PATCH/DELETE are exercised by the profile lifecycle below.
    const w = world();
    const params = ((spec.paths[template].get?.parameters ?? []) as Json[]).map((p) => (p.$ref ? spec.components.parameters[String(p.$ref).split('/').pop() ?? ''] : p));
    const query = new URLSearchParams();
    // /api/sources documents its rule in words: "Give at least one of sport, data, competition or query."
    if (/at least one of sport/.test(String(spec.paths[template].get?.description))) query.set('sport', 'cricket');
    for (const p of params) {
      if (p.in === 'query' && p.required) {
        assert.ok(samples[p.name], `no sample for the required query parameter ${p.name} of ${template}`);
        query.set(p.name, samples[p.name]);
      }
    }
    const path = template.replace(/\{(\w+)\}/g, (_, name: string) => {
      assert.ok(samples[name], `no sample for {${name}} in ${template}`);
      return encodeURIComponent(samples[name]);
    });
    const res = await w.send(`${path}${query.size > 0 ? `?${query}` : ''}`);
    const security = spec.paths[template].get.security as Json[] | undefined;
    const expected = security?.length && security.every((s) => Object.keys(s).length > 0) ? 401 : 200;
    assert.equal(res.status, expected, `${template}: ${res.status}`);
    await res.body?.cancel();
  }
});

test('the routes that were here answer as before: the board, health, games, missing routes, methods, static files', async () => {
  const w = world();
  const board = await getJson(w, '/api/board');
  assert.equal(board.status, 200);
  assert.deepEqual(board.body, SLATE);
  assert.equal((await getJson(w, '/api/board?date=2026-12-13')).body.date, '2026-12-13');
  assert.deepEqual((await getJson(w, '/api/board?date=someday')).body.error, 'bad_date');
  assert.equal((await w.send('/api/health')).status, 200);
  assert.equal((await w.send(`/api/game/${KEY}?format=line`)).status, 200);
  assert.equal(await (await w.send(`/api/game/${KEY}?format=line`)).text(), renderLine(NHL_LIVE));
  assert.deepEqual((await getJson(w, '/api/game/nhl.nhl.not-a-game')).body, NOT_FOUND);
  assert.deepEqual((await getJson(w, '/api/nothing-here')).body, NOT_FOUND);
  assert.equal((await w.send('/api/board', { method: 'POST' })).status, 405);
  const page = await w.send('/');
  assert.equal(page.status, 200);
  assert.deepEqual(w.asked.assets, ['/']);
});

test('the log: one line a request, never a question\'s words, an argument or an address', async () => {
  const w = world();
  const words = 'flyers score zebra-7731';
  await w.send(`/api/ask?q=${encodeURIComponent(words)}`, { headers: { 'cf-connecting-ip': CLIENT } });
  await call(w, 'ask_sports', { question: words }, { ip: CLIENT });
  await w.send('/api/source/nhl-api-web/standings?pick=zebra-7731', { headers: { 'cf-connecting-ip': CLIENT } });
  await w.send('/.well-known/zebra-7731');
  assert.ok(lines.length >= 3, lines.join('\n'));
  for (const line of lines) {
    assert.ok(!line.includes('zebra-7731'), line);
    assert.ok(!line.includes(CLIENT), line);
  }
  const api = lines.map((line) => { try { return JSON.parse(line) as Json; } catch { return {}; } }).filter((l) => l.route === '/api/ask');
  assert.deepEqual(Object.keys(api[0] ?? {}).sort(), ['http', 'ms', 'route', 'status']);
});

test('live-route admission: a stream spends five calls and carries the same client tag as Reader calls', async () => {
  const w = world();
  const headers = { 'cf-connecting-ip': CLIENT };
  const stream = await w.send(`/api/game/${KEY}/stream`, { headers });
  assert.equal(stream.status, 200);
  await stream.body?.cancel();
  assert.equal(w.asked.limits.length, 5);
  const tag = new URL(w.asked.room.at(-1)!).searchParams.get('client');
  assert.match(tag ?? '', /^[a-f0-9]{16}$/);
  await call(w, 'read_sports_source', { source: 'nhl-api-web', endpoint: 'standings' }, { ip: CLIENT });
  assert.equal(w.asked.reads.at(-1)?.client, tag, 'the source read and the stream use the same hashed identity');

  resetCounts();
  const bounded = world({ allow: 'none' });
  for (let i = 0; i < 56; i++) assert.equal((await bounded.send('/api/health', { headers })).status, 200);
  const before = bounded.asked.board.length;
  const refused = await bounded.send(`/api/game/${KEY}/stream`, { headers });
  assert.equal(refused.status, 429, 'four calls left cannot open a five-call stream');
  assert.equal(bounded.asked.board.length, before, 'admission precedes even the listed-game check');
  assert.equal(bounded.asked.room.length, 0);
});

test('profile routes precede GET-only routing, enforce no cross-site access, and invalidate keys on deletion', async () => {
  const w = world({ profiles: true });
  const create = await w.send('/api/profile', { method: 'POST', headers: { 'content-type': 'application/json' } });
  assert.equal(create.status, 201, 'POST reaches the profile handler');
  assert.equal(create.headers.get('cache-control'), 'no-store');
  assert.equal(create.headers.get('access-control-allow-origin'), null);
  const made = await create.json() as Json;
  const key = String(made.key);
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'cf-connecting-ip': CLIENT };
  const read = await getJson(w, '/api/profile', { headers });
  assert.equal(read.status, 200);
  assert.equal(read.headers.get('access-control-allow-origin'), null);
  assert.equal(w.asked.limits.length, 1, 'verification and the API reuse one admission');
  const changed = await w.send('/api/profile', { method: 'PATCH', headers, body: JSON.stringify({ add: ['Flyers'], timezone: 'America/New_York' }) });
  assert.equal(changed.status, 200);
  const answer = await getJson(w, '/api/ask?q=score', { headers });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.games, [KEY], answer.body.answer);
  assert.match(answer.body.answer, /Philadelphia|Flyers/);
  const preflight = await w.send('/api/profile', { method: 'OPTIONS', headers: { origin: 'https://other.example', 'access-control-request-headers': 'authorization' } });
  assert.equal(preflight.status, 405);
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);
  const bad = await w.send('/api/profile', { headers: { authorization: 'Bearer invalid' } });
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get('access-control-allow-origin'), null);
  assert.equal(bad.headers.get('cache-control'), 'no-store');
  const exported = await w.send('/api/profile/export', { headers });
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-disposition') ?? '', /attachment/);
  const removed = await w.send('/api/profile', { method: 'DELETE', headers });
  assert.equal(removed.status, 204);
  assert.equal((await w.send('/api/profile', { headers })).status, 401);
});

test('MCP sign-in: discovery, PKCE, saved favourites, narrow ask drawing, and delete without losing sports access', async () => {
  const w = world({ profiles: true });
  const client = 'https://claude.ai/oauth/claude-code-client-metadata';
  mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    assert.equal(String(input), client, 'only the known client document is fetched');
    return new Response(fixture('oauth/claude-code-client-metadata.json'), { headers: { 'content-type': 'application/json' } });
  });
  const empty = await rpc(w, 'tools/call', { name: 'get_profile', arguments: {} });
  assert.equal(empty.status, 401);
  assert.match(empty.headers.get('www-authenticate') ?? '', /oauth-protected-resource\/mcp/);
  for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource/mcp']) {
    const metadata = await w.send(path);
    assert.equal(metadata.status, 200, path);
    assert.match(metadata.headers.get('content-type') ?? '', /json/);
  }
  const verifier = 'v'.repeat(43);
  const redirect = 'http://127.0.0.1:49232/callback';
  const query = new URLSearchParams({ response_type: 'code', client_id: client, redirect_uri: redirect,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    state: 'runtime-check', resource: 'https://shortstop.sh/mcp', scope: 'profile' });
  const authorize = await w.send(`/oauth/authorize?${query}`);
  assert.equal(authorize.status, 302);
  const callback = new URL(authorize.headers.get('location')!);
  assert.equal(callback.searchParams.get('iss'), 'https://shortstop.sh');
  assert.equal(callback.searchParams.get('state'), 'runtime-check');
  const exchanged = await w.send('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: callback.searchParams.get('code')!, code_verifier: verifier,
      redirect_uri: redirect, client_id: client, resource: 'https://shortstop.sh/mcp' }) });
  assert.equal(exchanged.status, 200, 'POST reaches the token handler');
  const token = (await exchanged.json() as Json).access_token as string;
  await call(w, 'list_games', {}, { token }); // primes the gate cache with the empty preferences
  const saved = await call(w, 'set_profile', { add: ['Bruins', 'Flyers'], timezone: 'America/New_York' }, { token });
  assert.equal(saved.result.isError, undefined, saved.text);
  const next = await call(w, 'list_games', {}, { token });
  assert.equal(next.sc.games[0].key, KEY, 'the saved Flyers preference takes effect immediately');
  const profile = await call(w, 'get_profile', {}, { token });
  assert.ok(profile.sc.profile.following.teams.some((team: Json) => team.id === 'team:nhl.nhl.BOS'));
  const drawing = await call(w, 'ask_sports', { question: 'show me the Flyers game' }, { token });
  const picture = drawing.text.split('```text\n')[1]?.split('```')[0];
  assert.ok(picture, drawing.text);
  assert.ok(picture.trimEnd().split('\n').every((line) => [...line].length <= 34), drawing.text);
  const deleted = await call(w, 'delete_profile', { confirm: true }, { token });
  assert.equal(deleted.result.isError, undefined, deleted.text);
  const sports = await call(w, 'ask_sports', { question: 'Flyers score' }, { token });
  assert.equal(sports.result.isError, undefined, sports.text);
  assert.equal(sports.sc.answered, true);
  const after = await call(w, 'get_profile', {}, { token });
  assert.deepEqual(after.sc.profile.following.teams, [], 'the same OAuth grant now names a fresh empty profile');
});

test('health combines the board with a cached profile sweep age and write count', async () => {
  const w = world({ profiles: true });
  const a = await getJson(w, '/api/health');
  assert.equal(a.status, 200);
  assert.equal(a.body.ok, true);
  assert.deepEqual(a.body.profiles, { sweep_age_s: null, rows_today: 0 });
  await getJson(w, '/api/health');
  assert.equal(w.asked.profiles.filter((op) => op.op === 'health').length, 1);
  mock.timers.tick(60_000);
  await getJson(w, '/api/health');
  assert.equal(w.asked.profiles.filter((op) => op.op === 'health').length, 2);
  assert.ok(w.asked.profiles.every((op) => Object.keys(op).length === 1 && op.op === 'health'));
});

test('scripts/mcp-smoke.mjs passes every check against the Worker', async () => {
  const w = world();
  const script = new URL('../../scripts/mcp-smoke.mjs', import.meta.url).href;
  const { smoke } = (await import(script)) as { smoke: (base: string, opts: Json) => Promise<{ passed: number; failed: number }> };
  const printed: string[] = [];
  const fetchFn = (input: string, init?: RequestInit) => worker.fetch(new Request(input, init), w.env);
  const { passed, failed } = await smoke('https://shortstop.sh', { fetch: fetchFn, print: (line: string) => printed.push(line) });
  assert.equal(failed, 0, printed.join('\n'));
  assert.ok(passed >= 19, printed.join('\n'));
  assert.deepEqual(printed.filter((line) => line.startsWith('FAIL')), []);
  assert.equal(printed.at(-1), `${passed} passed, 0 failed`);
});
