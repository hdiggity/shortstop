// docs/mcp.md and docs/live.md checked against the code: the tools in the order the server lists them, each tool's
// arguments in the order its schema gives them, the protocol versions, the server's instructions, and every /api/
// path the HTTP page names answered by the Worker's router. No network: every binding is a fake that only records.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SUPPORTED } from '../src/mcp/protocol.ts';
import { GAME_VIEW_URI, MCP_URL } from '../src/mcp/types.ts';
import type { McpServer } from '../src/mcp/types.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = join(ROOT, 'worker', 'src');
const MCP_DOC = readFileSync(join(ROOT, 'docs', 'mcp.md'), 'utf8');
const LIVE_DOC = readFileSync(join(ROOT, 'docs', 'live.md'), 'utf8');
// A game key the router takes (the NHL fixture's), and a source and endpoint the registry lists.
const KEY = 'nhl.nhl.2026020532';
const PLACES: Record<string, string> = { '{key}': KEY, '{id}': 'nhl-api-web', '{endpoint}': 'standings' };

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
  const count = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve'][names.length];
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

test('what the page says of every tool\'s annotations holds', { skip: SERVER_WAIT || false }, async () => {
  for (const tool of (await server()).tools) {
    const a = tool.def.annotations ?? {};
    assert.equal(a.readOnlyHint, true, `${tool.def.name} readOnlyHint`);
    assert.equal(a.destructiveHint, false, `${tool.def.name} destructiveHint`);
    assert.equal(a.idempotentHint, true, `${tool.def.name} idempotentHint`);
    assert.equal(a.openWorldHint, tool.def.name !== 'find_sports_sources', `${tool.def.name} openWorldHint`);
  }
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

test('every /api/ path in docs/live.md is answered by the router', { skip: INDEX_WAIT || false }, async () => {
  const paths = documentedPaths();
  assert.ok(paths.length >= 10, `only ${paths.length} /api/ paths found in docs/live.md`);
  for (const { written, asked } of paths) {
    assert.ok(!/[{}]|\.\.\./.test(asked), `"${written}" in docs/live.md has a placeholder this test cannot fill`);
  }

  // Bindings that record what was asked of them and answer that they are not there.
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
  };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const network = mock.method(globalThis, 'fetch', async () => {
    throw new Error('no network in this test');
  });
  const quiet = [mock.method(console, 'log', () => {}), mock.method(console, 'error', () => {}), mock.method(console, 'warn', () => {})];
  try {
    const worker = ((await import(pathToFileURL(INDEX_TS).href)) as {
      default: { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> };
    }).default;
    const ask = async (path: string) => {
      touched = [];
      const res = await worker.fetch(new Request(`https://shortstop.sh${path}`), env, ctx);
      // A stream is never read: its status and headers are the answer.
      const body = res.headers.get('content-type')?.startsWith('text/event-stream') ? '' : await res.text();
      return { status: res.status, body, touched: [...touched] };
    };

    const unrouted = await ask('/api/no-such-route');
    assert.equal(unrouted.status, 404);
    assert.deepEqual(unrouted.touched, [], 'an unrouted path reached a binding');

    for (const { written, asked } of paths) {
      const got = await ask(asked);
      const routed: boolean = got.touched.length > 0 || got.status !== unrouted.status || got.body !== unrouted.body;
      assert.ok(routed, `"${written}" (asked as ${asked}) answered as an unrouted path: ${got.status} ${got.body.slice(0, 120)}`);
    }
    assert.equal(network.mock.callCount(), 0, 'a route reached the network');
  } finally {
    network.mock.restore();
    for (const m of quiet) m.mock.restore();
  }
});
