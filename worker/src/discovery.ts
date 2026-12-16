// What a program reads to find Shortstop's interfaces without being told: the MCP Server Card (SEP-2127) at
// /mcp/server-card, the AI catalog at /.well-known/ai-catalog.json that points to it, and the RFC 9727 API catalog
// at /.well-known/api-catalog for the HTTP API. Fixed bodies, made here; index.ts routes them.

import { MCP_URL } from './mcp/types.ts';

export const SITE = 'https://shortstop.sh';
/** The public repository, as every package names it. */
export const REPOSITORY = 'https://github.com/hdiggity/shortstop';
/** package.json's version; discovery.test.ts fails when they part. */
export const VERSION = '0.1.0';
/** The MCP revisions /mcp answers, newest first: the list protocol.ts serves (discovery.test.ts compares them). */
export const PROTOCOL_VERSIONS: readonly string[] = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export const SERVER_CARD_PATH = '/mcp/server-card';
export const AI_CATALOG_PATH = '/.well-known/ai-catalog.json';
export const API_CATALOG_PATH = '/.well-known/api-catalog';
export const SERVER_CARD_TYPE = 'application/mcp-server-card+json';
export const AI_CATALOG_TYPE = 'application/ai-catalog+json';
export const API_CATALOG_TYPE = 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"';

/** A card lists no tools and no capabilities: clients ask server/discover or tools/list for those. */
const CARD = {
  $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
  name: 'sh.shortstop/shortstop',
  version: VERSION,
  description: 'Live sports data for AI agents: scores, game state and plays, dated and sourced.',
  title: 'Shortstop',
  websiteUrl: SITE,
  remotes: [{ type: 'streamable-http', url: MCP_URL, supportedProtocolVersions: PROTOCOL_VERSIONS }],
};

const AI_CATALOG = {
  specVersion: '1.0',
  entries: [{ identifier: 'urn:air:shortstop.sh:mcp:shortstop', type: SERVER_CARD_TYPE, url: `${SITE}${SERVER_CARD_PATH}` }],
};

const API_CATALOG = {
  linkset: [
    {
      anchor: `${SITE}/api/`,
      'service-desc': [{ href: `${SITE}/openapi.json`, type: 'application/json' }],
      // docs/ is not served from site/: the document lives in the repository.
      'service-doc': [{ href: `${REPOSITORY}/blob/main/docs/live.md`, type: 'text/html' }],
      status: [{ href: `${SITE}/api/health`, type: 'application/json' }],
    },
  ],
};

const API_CATALOG_LINK = `<${API_CATALOG_PATH}>; rel="api-catalog"`;

/** GET /mcp/server-card. Pass the request to answer a matching If-None-Match with 304. */
export function serverCard(request?: Request): Response {
  return document(CARD, SERVER_CARD_TYPE, request);
}

/** GET /.well-known/ai-catalog.json: one entry, the server card. */
export function aiCatalog(request?: Request): Response {
  return document(AI_CATALOG, AI_CATALOG_TYPE, request);
}

/** /.well-known/api-catalog: the linkset on GET; on HEAD only the Link header that names it (RFC 9727). */
export function apiCatalog(head: boolean, request?: Request): Response {
  if (head) return new Response(null, { headers: { link: API_CATALOG_LINK, ...COMMON } });
  return document(API_CATALOG, API_CATALOG_TYPE, request, { link: API_CATALOG_LINK });
}

const COMMON = {
  'cache-control': 'public, max-age=3600',
  'access-control-allow-origin': '*',
  'x-content-type-options': 'nosniff',
};

function document(body: unknown, type: string, request?: Request, extra: Record<string, string> = {}): Response {
  const text = JSON.stringify(body, null, 2);
  const etag = `"${fnv1a(text)}"`;
  const headers = { 'content-type': type, etag, ...COMMON, ...extra };
  const asked = request?.headers.get('if-none-match');
  if (asked && asked.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag || tag.trim() === '*')) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(text, { headers });
}

/** A 32-bit FNV-1a hash in hex: enough to tell one fixed body from the next version of it. */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
