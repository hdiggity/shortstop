// The packages for every host (plugins/, the two marketplaces, the Gemini extension, the MCP Registry entry and
// docs/install.md): scripts/check-packages.mjs passes on this checkout, each of its rules catches the break it is
// there for, and once the server's tool table exists, the packages name exactly its tools.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface Result { name: string; ok: boolean; detail: string }
interface CheckModule {
  MCP_URL: string;
  TOOL_NAMES: string[];
  checkPackages(root: string): Result[];
  checkServer(base: string, fetchImpl?: typeof fetch): Promise<Result[]>;
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'check-packages.mjs');
const SERVER_TS = join(ROOT, 'worker', 'src', 'mcp', 'server.ts');
// A plain .mjs with no declaration file: imported by URL, typed here.
const check = (await import(pathToFileURL(SCRIPT).href)) as CheckModule;

const PLUGIN = 'plugins/shortstop';
const COPY = ['plugins', '.claude-plugin', '.agents', 'packages', 'gemini-extension.json', 'GEMINI.md', 'docs/install.md', 'package.json', 'LICENSE'];

const failures = (results: Result[]) => results.filter((r) => !r.ok);

// Runs fn on a fresh copy of the package files, then removes the copy.
function withCopy<T>(fn: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'shortstop-packages-'));
  try {
    for (const p of COPY) cpSync(join(ROOT, p), join(root, p), { recursive: true });
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const editJson = (root: string, file: string, change: (v: any) => void) => {
  const v = JSON.parse(readFileSync(join(root, file), 'utf8'));
  change(v);
  writeFileSync(join(root, file), JSON.stringify(v, null, 2));
};
const editText = (root: string, file: string, change: (s: string) => string) =>
  writeFileSync(join(root, file), change(readFileSync(join(root, file), 'utf8')));

test('every package in this checkout passes', () => {
  const results = check.checkPackages(ROOT);
  assert.deepEqual(failures(results), []);
  assert.ok(results.length > 100, `only ${results.length} checks ran`);
});

test('the command exits 0 here and 1 on a broken copy', () => {
  const good = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.match(good.stdout, /check-packages: \d+ checks, 0 failed/);
  withCopy((root) => {
    editJson(root, `${PLUGIN}/.mcp.json`, (v) => { v.mcpServers.shortstop.url = 'https://shortstop.sh/mcp/'; });
    const bad = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
    assert.equal(bad.status, 1, bad.stdout);
    assert.match(bad.stdout, /^FAIL  server entry names the address: plugins\/shortstop\/\.mcp\.json/m);
  });
});

// Each break, and the check that must name it.
const BREAKS: Array<[string, (root: string) => void, RegExp]> = [
  ['a www address', (r) => editJson(r, `${PLUGIN}/.mcp.json`, (v) => { v.mcpServers.shortstop.url = 'https://www.shortstop.sh/mcp'; }), /server entry names the address/],
  ['a header on a server entry', (r) => editJson(r, `${PLUGIN}/mcp.json`, (v) => { v.mcpServers.shortstop.headers = { Authorization: 'Bearer x' }; }), /holds no header, env or token: plugins\/shortstop\/mcp\.json/],
  ['an env value on a server entry', (r) => editJson(r, 'gemini-extension.json', (v) => { v.mcpServers.shortstop.env = { KEY: '$KEY' }; }), /holds no header, env or token: gemini-extension\.json/],
  ['a token in the registry remote', (r) => editJson(r, 'packages/mcp-registry/server.json', (v) => { v.remotes[0].token = 'x'; }), /holds no header, env or token: packages\/mcp-registry\/server\.json/],
  ['a key the Agent Plugins MCP schema refuses', (r) => editJson(r, `${PLUGIN}/mcp.json`, (v) => { v.mcpServers.shortstop.extensions = { 'com.openai': { auth: { type: 'none' } } }; }), /mcp\.json: only Agent Plugins keys/],
  ['a key the Agent Plugins manifest schema refuses', (r) => editJson(r, `${PLUGIN}/plugin.json`, (v) => { v.displayName = 'Shortstop'; }), /plugins\/shortstop\/plugin\.json: only Agent Plugins keys/],
  ['a version that disagrees',(r) => editJson(r, `${PLUGIN}/.cursor-plugin/plugin.json`, (v) => { v.version = '0.2.0'; }), /\.cursor-plugin\/plugin\.json: version agrees/],
  ['a description that disagrees', (r) => editJson(r, `${PLUGIN}/.codex-plugin/plugin.json`, (v) => { v.description = 'Sports.'; }), /\.codex-plugin\/plugin\.json: description agrees/],
  ['a manifest without a core field', (r) => editJson(r, `${PLUGIN}/.claude-plugin/plugin.json`, (v) => { delete v.license; }), /\.claude-plugin\/plugin\.json: has license/],
  ['package.json moved on alone', (r) => editJson(r, 'package.json', (v) => { v.version = '0.3.0'; }), /version equals package\.json/],
  ['a file that does not parse', (r) => writeFileSync(join(r, `${PLUGIN}/mcp_config.json`), '{ "mcpServers": '), /parses: plugins\/shortstop\/mcp_config\.json/],
  ['Gemini on SSE', (r) => editJson(r, 'gemini-extension.json', (v) => { v.mcpServers.shortstop = { url: 'https://shortstop.sh/mcp' }; }), /httpUrl \(streamable HTTP\), not url \(SSE\)/],
  ['a registry description over 100 characters', (r) => editJson(r, 'packages/mcp-registry/server.json', (v) => { v.description = 'x'.repeat(101); }), /server\.json: description at most 100 characters/],
  ['a registry name outside sh.shortstop/', (r) => editJson(r, 'packages/mcp-registry/server.json', (v) => { v.name = 'io.github.someone/shortstop'; }), /server\.json: name in the sh\.shortstop\/ namespace/],
  ['a marketplace pointing nowhere', (r) => editJson(r, '.claude-plugin/marketplace.json', (v) => { v.plugins[0].source = './plugins/other'; }), /\.claude-plugin\/marketplace\.json: shortstop resolves/],
  ['an extra frontmatter key', (r) => editText(r, `${PLUGIN}/skills/live-game/SKILL.md`, (s) => s.replace('license: Apache-2.0', 'license: Apache-2.0\nallowed-tools: Bash')), /live-game\/SKILL\.md: only name, description, license/],
  ['a skill name that is not its folder', (r) => editText(r, `${PLUGIN}/skills/live-game/SKILL.md`, (s) => s.replace('name: live-game', 'name: live-games')), /live-game\/SKILL\.md: name equals its folder/],
  ['a reserved word in a skill', (r) => editText(r, `${PLUGIN}/skills/sports-lookup/SKILL.md`, (s) => s.replace('description: Answer', 'description: Claude answers')), /sports-lookup\/SKILL\.md: no claude or anthropic/],
  ['a description over 1,024 characters', (r) => editText(r, `${PLUGIN}/skills/sports-lookup/SKILL.md`, (s) => s.replace('description: Answer', `description: ${'a'.repeat(1025)}`)), /description 1 to 1,024 characters/],
  ['an unknown tool name', (r) => editText(r, `${PLUGIN}/skills/live-game/SKILL.md`, (s) => s.replace('call `get_plays`', 'call `game_events`')), /live-game\/SKILL\.md: names only the seven tools/],
  ['a placeholder tool name', (r) => editText(r, `${PLUGIN}/skills/sports-lookup/SKILL.md`, (s) => s.replace('call `list_games`', 'call `board`')), /sports-lookup\/SKILL\.md: names only the seven tools/],
  ['a context file missing a tool', (r) => editText(r, 'GEMINI.md', (s) => s.replaceAll('read_sports_source', 'the reader')), /GEMINI\.md: names the seven tools/],
  ['a README under 40 words', (r) => writeFileSync(join(r, `${PLUGIN}/README.md`), '# Shortstop\n\nask_sports list_games get_game get_plays show_game find_sports_sources read_sports_source\n'), /README\.md: at least 40 words outside code/],
  ['no LICENSE in the plugin', (r) => unlinkSync(join(r, `${PLUGIN}/LICENSE`)), /LICENSE: a copy of the repository's/],
  ['a LICENSE that is a link', (r) => { unlinkSync(join(r, `${PLUGIN}/LICENSE`)); symlinkSync('../../LICENSE', join(r, `${PLUGIN}/LICENSE`)); }, /LICENSE: a copy of the repository's/],
  ['a symlink in the plugin', (r) => symlinkSync('README.md', join(r, `${PLUGIN}/link.md`)), /plugins\/: no symlink/],
  ['a .DS_Store in the plugin', (r) => writeFileSync(join(r, `${PLUGIN}/.DS_Store`), 'x'), /plugins\/: no \.DS_Store/],
  ['a binary that is not an image', (r) => writeFileSync(join(r, `${PLUGIN}/assets/blob.bin`), Buffer.from([0, 1, 2, 3])), /blob\.bin: text under 256 KiB/],
  ['an icon of the wrong size', (r) => {
    const b = readFileSync(join(r, `${PLUGIN}/assets/icon.png`));
    b.writeUInt32BE(256, 16);
    writeFileSync(join(r, `${PLUGIN}/assets/icon.png`), b);
  }, /icon\.png: 512x512 PNG/],
  ['a logo that is not square', (r) => editText(r, `${PLUGIN}/assets/logo.svg`, (s) => s.replace('viewBox="0 0 512 512"', 'viewBox="0 0 512 256"')), /logo\.svg: square/],
  ['an install link for another address', (r) => editText(r, 'docs/install.md', (s) => s.replace('vscode:mcp/install?%7B%22name%22%3A%22shortstop%22%2C%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fshortstop.sh%2Fmcp%22%7D',
    `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: 'shortstop', type: 'http', url: 'https://shortstop.sh/mcp/' }))}`)), /docs\/install\.md: vscode link decodes to the server/],
  ['an install link removed', (r) => editText(r, 'docs/install.md', (s) => s.replace(/cursor:\/\/\S+/, 'see the editor')), /docs\/install\.md: has the cursor link/],
  ['a base64 config for another address', (r) => editText(r, 'docs/install.md', (s) => s.replace(/lmstudio:\/\/add_mcp\?name=shortstop&config=\S+/,
    `lmstudio://add_mcp?name=shortstop&config=${encodeURIComponent(Buffer.from(JSON.stringify({ url: 'http://shortstop.sh/mcp' })).toString('base64'))}`)), /lmstudio link decodes to the server/],
  ['a snippet with a trailing slash', (r) => editText(r, 'docs/install.md', (s) => s.replace('url = "https://shortstop.sh/mcp"', 'url = "https://shortstop.sh/mcp/"')), /docs\/install\.md: endpoint written exactly/],
  ['a snippet with a token', (r) => editText(r, 'docs/install.md', (s) => s.replace('{ "type": "url", "url": "https://shortstop.sh/mcp", "name": "shortstop" }',
    '{ "type": "url", "url": "https://shortstop.sh/mcp", "name": "shortstop", "authorization_token": "t" }')), /holds no header, env or token: docs\/install\.md snippet/],
  ['an OWNER placeholder', (r) => editText(r, 'docs/install.md', (s) => s.replace('hdiggity/shortstop && claude', 'OWNER/shortstop && claude')), /docs\/install\.md: no OWNER placeholder/],
];

for (const [what, breakIt, expect] of BREAKS) {
  test(`catches ${what}`, () => {
    withCopy((root) => {
      assert.deepEqual(failures(check.checkPackages(root)), [], 'the copy starts clean');
      breakIt(root);
      const failed = failures(check.checkPackages(root));
      assert.ok(failed.some((f) => expect.test(f.name)), `expected a failure matching ${expect}, got: ${failed.map((f) => f.name).join(' | ') || 'none'}`);
    });
  });
}

// A fake server for --server: answers initialize and tools/list over the legacy flow.
function fakeServer(names: string[], seen: Array<{ method: string; version: string | null }> = []): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const headers = new Headers(init?.headers);
    seen.push({ method: body.method, version: headers.get('mcp-protocol-version') });
    const result = body.method === 'initialize'
      ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'shortstop', version: '0.1.0' } }
      : { tools: names.map((name) => ({ name })) };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

test('--server passes when the server lists the seven tools in order', async () => {
  const seen: Array<{ method: string; version: string | null }> = [];
  const results = await check.checkServer('http://localhost:8824', fakeServer(check.TOOL_NAMES, seen));
  assert.deepEqual(failures(results), []);
  assert.deepEqual(seen, [{ method: 'initialize', version: null }, { method: 'tools/list', version: '2025-11-25' }]);
});

test('--server fails on a missing, extra or reordered tool, and on no answer', async () => {
  const swapped = [...check.TOOL_NAMES];
  [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
  for (const names of [check.TOOL_NAMES.slice(0, 6), [...check.TOOL_NAMES, 'get_odds'], swapped]) {
    const failed = failures(await check.checkServer('http://localhost:8824', fakeServer(names)));
    assert.equal(failed.length, 1);
    assert.match(failed[0].name, /tools\/list names the seven tools in order/);
  }
  const down = (async () => { throw new Error('connection refused'); }) as typeof fetch;
  const failed = failures(await check.checkServer('http://localhost:8824', down));
  assert.match(failed[0].name, /server: answers/);
});

test('the packages name exactly the server\'s tools, in its order', { skip: !existsSync(SERVER_TS) && 'worker/src/mcp/server.ts is not built yet' }, async () => {
  const { SERVER } = await import(pathToFileURL(SERVER_TS).href);
  assert.deepEqual(SERVER.tools.map((t: { def: { name: string } }) => t.def.name), check.TOOL_NAMES);
  assert.equal(check.MCP_URL, 'https://shortstop.sh/mcp');
});
