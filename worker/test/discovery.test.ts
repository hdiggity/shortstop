// The discovery documents and the agent-facing site files, checked against the code they describe, so neither
// can drift from the other unnoticed. No network.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import {
  AI_CATALOG_TYPE,
  API_CATALOG_TYPE,
  PROTOCOL_VERSIONS,
  REPOSITORY,
  SERVER_CARD_TYPE,
  VERSION,
  aiCatalog,
  apiCatalog,
  serverCard,
} from '../src/discovery.ts';
import { FORMATS } from '../src/engine.ts';
import { USER_AGENT } from '../src/fetcher.ts';
import { DIRECTORY_PATH, SIGNATURE_AGENT } from '../src/sign.ts';

const root = new URL('../../', import.meta.url);
const file = (path: string): string => readFileSync(new URL(path, root), 'utf8');
type Json = Record<string, any>;

test('the server card names the MCP endpoint, the package version and the protocol versions, and lists no tools', async () => {
  const res = serverCard();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), SERVER_CARD_TYPE);
  assert.equal(SERVER_CARD_TYPE, 'application/mcp-server-card+json');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.equal(res.headers.get('cache-control'), 'public, max-age=3600');
  const card = (await res.json()) as Json;
  assert.equal(card.$schema, 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json');
  assert.equal(card.name, 'sh.shortstop/shortstop');
  assert.equal(card.title, 'Shortstop');
  assert.equal(card.websiteUrl, 'https://shortstop.sh');
  assert.equal(card.version, (JSON.parse(file('package.json')) as Json).version);
  assert.equal(VERSION, card.version);
  assert.deepEqual(card.remotes, [
    { type: 'streamable-http', url: 'https://shortstop.sh/mcp', supportedProtocolVersions: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] },
  ]);
  for (const field of ['$schema', 'name', 'version', 'description']) assert.ok(card[field], field);
  assert.equal('tools' in card, false);
  assert.equal('capabilities' in card, false);
});

test('the card offers the same protocol versions /mcp answers, once protocol.ts is there', async (t: TestContext) => {
  let supported: readonly string[] | undefined;
  try {
    ({ SUPPORTED: supported } = (await import('../src/mcp/' + 'protocol.ts')) as { SUPPORTED?: readonly string[] });
  } catch {
    supported = undefined;
  }
  if (!supported) {
    t.skip('worker/src/mcp/protocol.ts does not load yet');
    return;
  }
  assert.deepEqual([...PROTOCOL_VERSIONS], [...supported]);
});

test('the AI catalog has one entry: the server card, under the MCP address', async () => {
  const res = aiCatalog();
  assert.equal(res.headers.get('content-type'), AI_CATALOG_TYPE);
  assert.equal(AI_CATALOG_TYPE, 'application/ai-catalog+json');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const catalog = (await res.json()) as Json;
  assert.equal(catalog.specVersion, '1.0');
  assert.deepEqual(catalog.entries, [
    { identifier: 'urn:air:shortstop.sh:mcp:shortstop', type: 'application/mcp-server-card+json', url: 'https://shortstop.sh/mcp/server-card' },
  ]);
  assert.ok(catalog.entries[0].url.startsWith('https://shortstop.sh/mcp'));
});

test('the API catalog: a linkset on GET, only the Link header on HEAD (RFC 9727)', async () => {
  const res = apiCatalog(false);
  assert.equal(res.headers.get('content-type'), API_CATALOG_TYPE);
  assert.ok(API_CATALOG_TYPE.startsWith('application/linkset+json'));
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const { linkset } = (await res.json()) as Json;
  assert.equal(linkset.length, 1);
  const [api] = linkset;
  assert.equal(api.anchor, 'https://shortstop.sh/api/');
  assert.deepEqual(api['service-desc'], [{ href: 'https://shortstop.sh/openapi.json', type: 'application/json' }]);
  assert.deepEqual(api.status, [{ href: 'https://shortstop.sh/api/health', type: 'application/json' }]);
  assert.deepEqual(api['service-doc'], [{ href: `${REPOSITORY}/blob/main/docs/live.md`, type: 'text/html' }]);
  assert.ok(existsSync(new URL('docs/live.md', root)), 'the documentation it names is in the repository');
  assert.ok(existsSync(new URL('site/openapi.json', root)), 'the description it names is a static file');

  const head = apiCatalog(true);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('link'), '</.well-known/api-catalog>; rel="api-catalog"');
  assert.equal(head.body, null);
});

test('each document answers a matching If-None-Match with 304, and a new one in full', async () => {
  const etag = serverCard().headers.get('etag') ?? '';
  assert.match(etag, /^"[0-9a-f]{8}"$/);
  const ask = (tag: string): Request => new Request('https://shortstop.sh/mcp/server-card', { headers: { 'if-none-match': tag } });
  assert.equal(serverCard(ask(etag)).status, 304);
  assert.equal(serverCard(ask(`W/${etag}`)).status, 304);
  assert.equal(serverCard(ask('"00000000"')).status, 200);
  assert.notEqual(aiCatalog().headers.get('etag'), etag);
  const catalogTag = apiCatalog(false).headers.get('etag') ?? '';
  assert.equal(apiCatalog(false, new Request('https://shortstop.sh/.well-known/api-catalog', { headers: { 'if-none-match': catalogTag } })).status, 304);
});

/** Every value of a key anywhere in a JSON document. */
function every(doc: unknown, key: string): unknown[] {
  const found: unknown[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === 'object') {
      for (const [name, value] of Object.entries(node)) {
        if (name === key) found.push(value);
        walk(value);
      }
    }
  };
  walk(doc);
  return found;
}

test('site/openapi.json parses, holds the five existing /api/ paths, and uses the patterns the Worker enforces', () => {
  const doc = JSON.parse(file('site/openapi.json')) as Json;
  assert.match(doc.openapi, /^3\.1\.\d+$/);
  assert.equal(doc.info.version, VERSION);
  assert.deepEqual(doc.servers, [{ url: 'https://shortstop.sh' }]);
  const paths = Object.keys(doc.paths);
  for (const path of ['/api/health', '/api/board', '/api/game/{key}', '/api/game/{key}/events', '/api/game/{key}/stream']) {
    assert.ok(paths.includes(path), path);
  }
  for (const path of paths) assert.ok(path.startsWith('/api/'), path);

  // Every reference resolves inside the document.
  for (const ref of every(doc, '$ref') as string[]) {
    let node: unknown = doc;
    for (const part of ref.replace(/^#\//, '').split('/')) node = (node as Json | undefined)?.[part];
    assert.ok(node !== undefined, ref);
  }

  // The game key pattern is the one http.ts holds, its capture groups taken out.
  const key = /const KEY = \/(.+)\/;/.exec(file('worker/src/http.ts'))?.[1]?.replace(/[()]/g, '');
  assert.equal(doc.components.parameters.Key.schema.pattern, key);
  const date = /if \(!\/(.+?)\/\.test\(date\)\) return false;/.exec(file('worker/src/http.ts'))?.[1];
  assert.equal(doc.paths['/api/board'].get.parameters[0].schema.pattern, date);
  const format = doc.paths['/api/game/{key}'].get.parameters.find((p: Json) => p.name === 'format');
  assert.deepEqual(new Set(format.schema.enum), FORMATS);

  // The data words find_sports_sources takes are the registry's own (DATA in scripts/sources.mjs).
  const data = /const DATA = \[([^\]]+)\]/.exec(file('scripts/sources.mjs'))?.[1]?.match(/'[^']+'/g)?.map((w) => w.slice(1, -1));
  const sources = doc.paths['/api/sources'].get.parameters.find((p: Json) => p.name === 'data');
  assert.deepEqual(sources.schema.enum, data);
});

test("the agent-facing files point only at what the site serves, and /bot says what sign.ts sends", () => {
  const robots = file('site/robots.txt');
  assert.match(robots, /^Sitemap: https:\/\/shortstop\.sh\/sitemap\.xml$/m);
  const sitemap = file('site/sitemap.xml');
  const pages: Record<string, string> = { 'https://shortstop.sh/': 'site/index.html', 'https://shortstop.sh/bot': 'site/bot.html',
    'https://shortstop.sh/privacy': 'site/privacy.html' };
  const listed = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1] ?? '');
  assert.deepEqual(listed, Object.keys(pages));
  for (const page of listed) assert.ok(existsSync(new URL(pages[page] ?? 'missing', root)), page);

  const llms = file('site/llms.txt');
  assert.match(llms, /^# Shortstop\n\n> /);
  // Served by the Worker (routes), generated before each deploy (/data/), or a static file in site/.
  const routed = /^\/(mcp(\/server-card)?|api\/.*|\.well-known\/.*|data\/(sources|registry)\.json|bot)$/;
  for (const name of ['site/llms.txt', 'site/index.md', 'site/bot.md', 'site/bot.html']) {
    for (const [, path = ''] of file(name).matchAll(/https:\/\/shortstop\.sh(\/[^\s)"<>`]*)/g)) {
      const bare = path.replace(/[.,;:]+$/, '');
      const ok = bare === '/' || routed.test(bare) || existsSync(new URL(`site${bare}`, root)) || existsSync(new URL(`site${bare}.html`, root));
      assert.ok(ok, `${name}: ${bare}`);
    }
  }

  const headers = file('site/_headers');
  assert.match(headers, /^\/\n {2}Link: <\/index\.md>; rel="alternate"; type="text\/markdown", <\/llms\.txt>; rel="describedby", <\/\.well-known\/api-catalog>; rel="api-catalog"$/m);

  for (const name of ['site/bot.md', 'site/bot.html']) {
    const page = file(name);
    assert.ok(page.includes(USER_AGENT), name);
    assert.ok(page.includes(`Signature-Agent: "${SIGNATURE_AGENT}"`), name);
    assert.ok(page.includes(`shortstop.sh${DIRECTORY_PATH}`), name);
    assert.ok(page.includes('tag="web-bot-auth"'), name);
  }
});
