// docs/mcp.md and docs/live.md checked against the code: the tools in the order the server lists them, each tool's
// arguments in the order its schema gives them, each tool's annotations and sign-in, the protocol versions, the
// server's instructions, every /api/ path the HTTP page names, and every sign-in and profile route the documents name
// answered by the Worker's router. No network: every binding is a fake that only records.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SUPPORTED } from '../src/mcp/protocol.ts';
import { GAME_VIEW_URI, MCP_URL } from '../src/mcp/types.ts';
import type { McpServer } from '../src/mcp/types.ts';
import { CONNECTED, OPEN, PROFILE_TOOLS } from '../src/mcp/contracts.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = join(ROOT, 'worker', 'src');
const MCP_DOC = readFileSync(join(ROOT, 'docs', 'mcp.md'), 'utf8');
const LIVE_DOC = readFileSync(join(ROOT, 'docs', 'live.md'), 'utf8');
// A game key the router takes (the NHL fixture's), and a source and endpoint the registry lists.
const KEY = 'nhl.nhl.2026020532';
const PLACES: Record<string, string> = { '{key}': KEY, '{id}': 'nhl-api-web', '{endpoint}': 'standings' };
// The documents that name sign-in and profile routes, besides site/openapi.json.
const PROFILE_DOCS = ['docs/mcp.md', 'docs/profiles.md', 'docs/install.md', 'site/privacy.md', 'SECURITY.md'];
const METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'];

/** Why a module cannot be imported yet: it, or a module it imports by a relative path, is not built. '' when it can. */
function unbuilt(file: string): string {
  if (!existsSync(file)) return `${file.slice(ROOT.length + 1)} is not built yet`;
  const text = readFileSync(file, 'utf8');
  for (const [, spec] of text.matchAll(/^import\b[^;]*?from '(\.{1,2}\/[^']+)';/gms)) {
    const target = join(dirname(file), spec);
    if (!existsSync(target)) return `${target.slice(ROOT.length + 1)}, which ${file.slice(ROOT.length + 1)} imports, is not built yet`;
  }
  return '';
}

const SERVER_TS = join(SRC, 'mcp', 'server.ts');
const INDEX_TS = join(SRC, 'index.ts');
const SERVER_WAIT = unbuilt(SERVER_TS);
const INDEX_WAIT = unbuilt(INDEX_TS);
const server = async (): Promise<McpServer> => ((await import(pathToFileURL(SERVER_TS).href)) as { SERVER: McpServer }).SERVER;

/** The text of one `## heading` section of a Markdown page, up to the next heading of the same level or higher. */
function section(doc: string, heading: string): string {
  const level = /^#+/.exec(heading)?.[0].length ?? 2;
  const lines = doc.split('\n');
  const start = lines.findIndex((line) => line === heading);
  assert.ok(start >= 0, `the page has no "${heading}" heading`);
  const end = lines.findIndex((line, i) => i > start && new RegExp(`^#{1,${level}} `).test(line));
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
}

/** The tool names the page documents, in the order of its `### \`name\`` headings under "## The tools". */
function documentedTools(): string[] {
  return [...section(MCP_DOC, '## The tools').matchAll(/^### `([a-z_]+)`$/gm)].map((m) => m[1]);
}

/** One tool's argument table: each row's name and whether its type cell says "required". */
function documentedArgs(tool: string): Array<{ name: string; required: boolean }> {
  const text = section(MCP_DOC, `### \`${tool}\``);
  return [...text.matchAll(/^\| `([a-z_]+)` \| ([^|]+) \|/gm)].map((m) => ({ name: m[1], required: /\brequired\b/.test(m[2]) }));
}

const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();

test('the page names the address and the view the code uses', () => {
  assert.ok(MCP_DOC.includes(`\`${MCP_URL}\``), `docs/mcp.md does not name ${MCP_URL}`);
  assert.ok(MCP_DOC.includes(`\`${GAME_VIEW_URI}\``), `docs/mcp.md does not name ${GAME_VIEW_URI}`);
});

test('the protocol versions the page lists are the ones the server takes, in its order', () => {
  const line = MCP_DOC.split('\n').find((l) => l.startsWith('Protocol versions taken:'));
  assert.ok(line, 'docs/mcp.md has no "Protocol versions taken:" line');
  assert.deepEqual([...line.matchAll(/`(\d{4}-\d\d-\d\d)`/g)].map((m) => m[1]), [...SUPPORTED]);
});

test('the tools in docs/mcp.md, in order, are the server\'s tools', { skip: SERVER_WAIT || false }, async () => {
  const names = (await server()).tools.map((t) => t.def.name);
  assert.deepEqual(documentedTools(), names, 'the "### `name`" headings under "## The tools"');
  // The contents at the top of the page and the list under "Connecting" name them in the same order, and count them.
  const count = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen'][names.length];
  for (const start of ['- [The tools](#the-tools):', `- **${count} tools**, in this order:`]) {
    const at = MCP_DOC.indexOf(start);
    assert.ok(at >= 0, `docs/mcp.md has no list beginning "${start}"`);
    const rest = MCP_DOC.slice(at + start.length);
    const end = rest.search(/\.(\s|$)|\n\n|\n- /);
    const listed = [...rest.slice(0, end < 0 ? undefined : end).matchAll(/`([a-z_]+)`/g)].map((m) => m[1]);
    assert.deepEqual(listed, names, `the list beginning "${start}"`);
  }
});

test('each tool\'s argument table is its input schema, in order, with "required" where the schema requires it', { skip: SERVER_WAIT || false }, async () => {
  for (const tool of (await server()).tools) {
    const schema = tool.def.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
    const want = Object.keys(schema.properties ?? {}).map((name) => ({ name, required: (schema.required ?? []).includes(name) }));
    assert.deepEqual(documentedArgs(tool.def.name), want, `the argument table of ${tool.def.name}`);
  }
});

/** The table under "### Annotations": one row a tool, its four hints as yes or no, and its sign-in. */
function documentedAnnotations(): Array<{ name: string; hints: Record<string, boolean>; signIn: string }> {
  const rows = /^\| `([a-z_]+)` \| (yes|no) \| (yes|no) \| (yes|no) \| (yes|no) \| (optional|required) \|$/gm;
  return [...section(MCP_DOC, '### Annotations').matchAll(rows)].map((m) => ({
    name: m[1],
    hints: { readOnlyHint: m[2] === 'yes', destructiveHint: m[3] === 'yes', idempotentHint: m[4] === 'yes', openWorldHint: m[5] === 'yes' },
    signIn: m[6],
  }));
}

test('the annotations table is every tool\'s annotations and sign-in, and connected sports tools declare memory side effects', { skip: SERVER_WAIT || false }, async () => {
  const tools = (await server()).tools;
  const table = documentedAnnotations();
  assert.deepEqual(table.map((r) => r.name), tools.map((t) => t.def.name), 'the rows of the table under "### Annotations"');
  for (const { def } of tools) {
    const row = table.find((r) => r.name === def.name)!;
    const a = def.annotations;
    const hints = { readOnlyHint: a.readOnlyHint, destructiveHint: a.destructiveHint, idempotentHint: a.idempotentHint, openWorldHint: a.openWorldHint };
    assert.deepEqual(hints, row.hints, `${def.name}: its row in the table`);
    const profile = PROFILE_TOOLS.includes(def.name);
    if (!profile) {
      // Outer sports tools can observe a user turn and save recent focus, in addition to source reads.
      assert.deepEqual(hints, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, `${def.name}: a sports tool may update bounded memory`);
    } else if (def.name === 'get_profile') {
      assert.deepEqual(hints, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, 'get_profile only reads Shortstop\'s own store');
    } else if (def.name === 'observe_user_turn') {
      assert.deepEqual(hints, { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, 'stable turn ids make observation idempotent');
    } else {
      assert.deepEqual(hints, { readOnlyHint: false, destructiveHint: true, idempotentHint: def.name !== 'link_profile', openWorldHint: false }, `${def.name}: a write to the caller's own profile`);
    }
    assert.equal(row.signIn, profile ? 'required' : 'optional', `${def.name}: the sign-in column`);
    assert.deepEqual(def.securitySchemes, profile ? CONNECTED : OPEN, `${def.name}: securitySchemes`);
    assert.deepEqual((def._meta ?? {}).securitySchemes, def.securitySchemes, `${def.name}: _meta.securitySchemes mirrors securitySchemes`);
  }
  assert.deepEqual(tools.map((t) => t.def.name).filter((n) => PROFILE_TOOLS.includes(n)), [...PROFILE_TOOLS], 'the five profile tools, in order');
});

test('OpenAPI documents the observer fields and limits and the separate learning controls', { skip: SERVER_WAIT || false }, async () => {
  const api = JSON.parse(readFileSync(join(ROOT, 'site', 'openapi.json'), 'utf8'));
  const schemas = api.components.schemas;
  const tools = (await server()).tools;
  const observer = tools.find((tool) => tool.def.name === 'observe_user_turn')!.def.inputSchema as {
    properties: Record<string, { type?: string; minLength?: number; maxLength?: number; maxItems?: number }>;
    required: string[];
  };
  const documented = schemas.UserTurn;
  assert.deepEqual(Object.keys(documented.properties), Object.keys(observer.properties));
  assert.deepEqual(documented.required, observer.required);
  for (const name of Object.keys(observer.properties)) {
    for (const limit of ['type', 'minLength', 'maxLength', 'maxItems'] as const) {
      assert.equal(documented.properties[name][limit], observer.properties[name][limit], `UserTurn.${name}.${limit}`);
    }
  }
  assert.deepEqual(documented.properties.inferences.items.required, ['id', 'evidence']);
  assert.equal(documented.additionalProperties, false);
  const set = tools.find((tool) => tool.def.name === 'set_profile')!.def.inputSchema as {
    properties: { learning: { properties: Record<string, unknown> } };
  };
  assert.deepEqual(Object.keys(schemas.LearningControl.properties), Object.keys(set.properties.learning.properties));
  assert.equal(schemas.LearningControl.minProperties, 1);
  assert.equal(schemas.ProfileChange.oneOf[0].maxProperties, 1, 'learning controls cannot mix with preferences');
  assert.deepEqual(schemas.ProfileChange.oneOf[0].required, ['learning']);
  assert.deepEqual(api.paths['/api/profile/observe'].post.security, [{ key: [] }]);
  assert.equal(api.paths['/api/profile/observe'].post.requestBody.content['application/json'].schema.$ref, '#/components/schemas/UserTurn');
  assert.ok(schemas.Profile.required.includes('learning'));
  assert.ok(schemas.Profile.required.includes('context'));
});

test('the instructions quoted in docs/mcp.md are the server\'s, word for word', { skip: SERVER_WAIT || false }, async () => {
  const quoted = section(MCP_DOC, '### Instructions').split('\n').filter((l) => l.startsWith('> ')).map((l) => l.slice(2)).join(' ');
  assert.equal(squash(quoted), squash((await server()).instructions ?? ''));
});

/** Every /api/ path written in docs/live.md, with its placeholders filled in so the router can be asked it. */
function documentedPaths(): Array<{ written: string; asked: string }> {
  const today = new Date().toISOString().slice(0, 10);
  const out: Array<{ written: string; asked: string }> = [];
  for (const [, span] of LIVE_DOC.matchAll(/`([^`\n]*\/api\/[^`\n]*)`/g)) {
    const written = span.slice(span.indexOf('/api/'));
    if (written.includes('*')) continue; // a pattern for a family of paths, not one path
    let asked = written.replace('YYYY-MM-DD', today);
    for (const [place, value] of Object.entries(PLACES)) asked = asked.replaceAll(place, value);
    out.push({ written, asked });
  }
  return out;
}

/**
 * Every sign-in and profile route the documents name: `METHOD /path` in backticks (a bare path is a GET), and every
 * /api/profile path and method in site/openapi.json. Queries are left off and `{id}` is filled in.
 */
function profileRoutes(): Array<{ where: string; method: string; path: string }> {
  const out = new Map<string, { where: string; method: string; path: string }>();
  const add = (where: string, method: string, written: string) => {
    const path = written.split('?')[0].replaceAll('{id}', 'app-1');
    if (/[*{}]|\.\.\./.test(path)) return; // a family of paths, or a placeholder this test cannot fill
    if (!out.has(`${method} ${path}`)) out.set(`${method} ${path}`, { where, method, path });
  };
  const route = new RegExp(`^(?:(${METHODS.join('|')}) )?(?:https://shortstop\\.sh)?(/oauth/[^\\s\`]*|/api/profile(?:[/?][^\\s\`]*)?)$`);
  for (const file of PROFILE_DOCS) {
    for (const [, span] of readFileSync(join(ROOT, file), 'utf8').matchAll(/`([^`\n]+)`/g)) {
      const m = route.exec(span.trim());
      if (m) add(file, m[1] ?? 'GET', m[2]);
    }
  }
  const api = JSON.parse(readFileSync(join(ROOT, 'site', 'openapi.json'), 'utf8')) as { paths: Record<string, Record<string, unknown>> };
  for (const [path, item] of Object.entries(api.paths)) {
    if (!path.startsWith('/api/profile')) continue;
    for (const method of Object.keys(item)) if (METHODS.includes(method.toUpperCase())) add('site/openapi.json', method.toUpperCase(), path);
  }
  return [...out.values()];
}

/** The Worker with bindings that record what was asked of them and answer that they are not there, and no network. */
async function fakeWorker() {
  let touched: string[] = [];
  const gone = (): Response => Response.json({ error: 'unavailable', message: 'fake' }, { status: 503 });
  const object = (binding: string) => ({
    getByName: (name: string) => ({
      async fetch(input: string | Request) {
        touched.push(`${binding}:${name} ${typeof input === 'string' ? input : input.url}`);
        return gone();
      },
    }),
  });
  const env = {
    // The registry is the one static file the tools read; answering 404 means no isolate ever holds it.
    ASSETS: {
      async fetch(input: string | Request) {
        touched.push(`ASSETS ${typeof input === 'string' ? input : input.url}`);
        return new Response('not found', { status: 404 });
      },
    },
    BOARD: object('BOARD'),
    ROOM: object('ROOM'),
    READER: object('READER'),
    PROFILES: object('PROFILES'),
    ODDS: object('ODDS'),
    TOKEN_MAC_KEY: Buffer.alloc(32, 7).toString('base64'), // a fixed test key, made here
  };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const network = mock.method(globalThis, 'fetch', async () => {
    throw new Error('no network in this test');
  });
  const quiet = [mock.method(console, 'log', () => {}), mock.method(console, 'error', () => {}), mock.method(console, 'warn', () => {})];
  const restore = () => {
    network.mock.restore();
    for (const m of quiet) m.mock.restore();
  };
  try {
    const worker = ((await import(pathToFileURL(INDEX_TS).href)) as {
      default: { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> };
    }).default;
    const ask = async (path: string, method = 'GET') => {
      touched = [];
      const res = await worker.fetch(new Request(`https://shortstop.sh${path}`, { method }), env, ctx);
      // A stream is never read: its status and headers are the answer.
      const body = res.headers.get('content-type')?.startsWith('text/event-stream') ? '' : await res.text();
      return { status: res.status, body, touched: [...touched] };
    };
    return { ask, networkCalls: () => network.mock.callCount(), restore };
  } catch (e) {
    restore();
    throw e;
  }
}

test('every /api/ path in docs/live.md is answered by the router', { skip: INDEX_WAIT || false }, async () => {
  const paths = documentedPaths();
  assert.ok(paths.length >= 10, `only ${paths.length} /api/ paths found in docs/live.md`);
  for (const { written, asked } of paths) {
    assert.ok(!/[{}]|\.\.\./.test(asked), `"${written}" in docs/live.md has a placeholder this test cannot fill`);
  }
  const { ask, networkCalls, restore } = await fakeWorker();
  try {
    const unrouted = await ask('/api/no-such-route');
    assert.equal(unrouted.status, 404);
    assert.deepEqual(unrouted.touched, [], 'an unrouted path reached a binding');

    for (const { written, asked } of paths) {
      const got = await ask(asked);
      const routed: boolean = got.touched.length > 0 || got.status !== unrouted.status || got.body !== unrouted.body;
      assert.ok(routed, `"${written}" (asked as ${asked}) answered as an unrouted path: ${got.status} ${got.body.slice(0, 120)}`);
    }
    assert.equal(networkCalls(), 0, 'a route reached the network');
  } finally {
    restore();
  }
});

test('every sign-in and profile route the documents name is answered by the Worker, with its own method', { skip: INDEX_WAIT || false }, async () => {
  const routes = profileRoutes();
  const named = new Set(routes.map((r) => `${r.method} ${r.path}`));
  // The routes docs/profiles.md and site/openapi.json describe must all be among them.
  for (const want of ['GET /oauth/authorize', 'POST /oauth/approve', 'POST /oauth/token', 'POST /oauth/register', 'POST /oauth/revoke',
    'POST /api/profile', 'GET /api/profile', 'PATCH /api/profile', 'DELETE /api/profile', 'GET /api/profile/export',
    'POST /api/profile/link', 'POST /api/profile/claim', 'POST /api/profile/observe', 'DELETE /api/profile/apps/app-1']) {
    assert.ok(named.has(want), `no document names ${want}`);
  }
  const { ask, networkCalls, restore } = await fakeWorker();
  try {
    for (const { where, method, path } of routes) {
      const got = await ask(path, method);
      // Unrouted, a path outside /api/ goes to the static files and one inside it is 404 (405 for a method other than
      // GET). Routed, it answers itself: a refusal for the missing key, body or client counts, a fault does not.
      const why = got.touched.some((t) => t.startsWith('ASSETS ')) ? 'went to the static files'
        : got.status === 404 ? 'answered 404'
        : got.status === 405 && method !== 'GET' ? 'answered 405'
        : got.status >= 500 && got.status !== 503 ? `answered ${got.status}`
        : '';
      assert.equal(why, '', `${method} ${path} (named in ${where}) ${why}: ${got.body.slice(0, 120)}`);
    }
    assert.equal(networkCalls(), 0, 'a route reached the network');
  } finally {
    restore();
  }
});
