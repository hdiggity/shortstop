// Public source copies survive an idle Reader's eviction in the data center's Cache API. This is a best-effort
// second cache, never Durable Object storage. It holds the whole source copy, not a caller's answer or preferences.
import { allowHosts } from '../fetcher.ts';
import { cleanBody } from '../mcp/answer.ts';
import { outline } from './convert.ts';
import type { Copy, ReadRequest } from './reader.ts';

/** Bump when conversion, cleaning, the parsed shape or the policy included in a key changes. */
const VERSION = 1;
const MAX_TEXT = 4_194_304;
const MAX_VALUE = 2_097_152;
const MAX_ENVELOPE = 16_781_312;
const MAX_LIFE_MS = 3_600_000;

export interface CopyCacheApi {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export type OpenCopyCache = () => Promise<CopyCacheApi | undefined>;

/** Missing in ordinary Node tests; a platform denial or unavailable Cache API leaves the Reader working. */
export const openCopyCache: OpenCopyCache = async () => {
  const platform = globalThis as unknown as { caches?: { open(name: string): Promise<CopyCacheApi> } };
  return platform.caches?.open(`shortstop-reader-v${VERSION}`);
};

/** Picks, cuts and caller tags do not change a public source copy. Format and every source access rule do. */
export function copyKey(asked: ReadRequest, url: URL): string {
  return JSON.stringify([VERSION, asked.sourceId, url.href, asked.format, [...new Set(asked.hosts.map((h) => h.toLowerCase()))].sort(),
    asked.basis, asked.hasDocs, asked.cadenceS, asked.crawlDelayS, asked.callerValues === true]);
}

export class SourceCopies {
  private readonly open: OpenCopyCache;
  private opened: Promise<CopyCacheApi | undefined> | undefined;

  constructor(open: OpenCopyCache = openCopyCache) {
    this.open = open;
  }

  async get(key: string, asked: ReadRequest, now: number): Promise<Copy | undefined> {
    if (asked.callerValues) return undefined;
    try {
      const cache = await this.cache();
      if (!cache) return undefined;
      const response = await cache.match(await address(key));
      if (!response) return undefined;
      if (response.status !== 200 || response.headers.get('content-type') !== 'application/json') {
        await response.body?.cancel();
        return undefined;
      }
      const body = await boundedBody(response);
      return body === undefined ? undefined : decode(body, asked, now);
    } catch {
      return undefined;
    }
  }

  async put(key: string, asked: ReadRequest, copy: Copy, now: number): Promise<void> {
    if (asked.callerValues || copy.expires <= now || copy.expires - copy.readAt > MAX_LIFE_MS) return;
    try {
      const value = copy.json ? JSON.stringify(copy.value) : null;
      if (copy.text.length > MAX_TEXT || (value !== null && value.length > MAX_VALUE)) return;
      const body = JSON.stringify({ version: VERSION, format: asked.format, text: copy.text, value, partial: copy.partial,
        readAt: copy.readAt, expires: copy.expires, finalUrl: copy.finalUrl, contentType: copy.contentType,
        via: copy.via, staleAllowed: copy.staleAllowed === true });
      if (new TextEncoder().encode(body).byteLength > MAX_ENVELOPE) return;
      const cache = await this.cache();
      if (!cache) return;
      // Round down. A later read never renews either the source lifetime or the original readAt.
      const lifeS = Math.floor((copy.expires - now) / 1000);
      if (lifeS < 1) return;
      await cache.put(await address(key), new Response(body, { headers: {
        'content-type': 'application/json', 'cache-control': `public, max-age=${lifeS}`,
      } }));
    } catch {
      // The memory cache and all source policy checks still work when the platform cache does not.
    }
  }

  private cache(): Promise<CopyCacheApi | undefined> {
    this.opened ??= Promise.resolve().then(this.open).catch(() => undefined);
    return this.opened;
  }
}

async function address(key: string): Promise<Request> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
  const token = Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
  return new Request(`https://shortstop.sh/__reader-copy/v${VERSION}/${token}`);
}

async function boundedBody(response: Response): Promise<string | undefined> {
  if (Number(response.headers.get('content-length')) > MAX_ENVELOPE) {
    await response.body?.cancel();
    return undefined;
  }
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let body = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      size += value.byteLength;
      if (size > MAX_ENVELOPE) return undefined;
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Cached bytes have no more authority than source bytes. Reject old shapes, bad metadata and oversized data. */
function decode(body: string, asked: ReadRequest, now: number): Copy | undefined {
  const data: unknown = JSON.parse(body);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const c = data as Record<string, unknown>;
  if (c.version !== VERSION || c.format !== asked.format || typeof c.text !== 'string' || c.text.length > MAX_TEXT ||
      typeof c.partial !== 'boolean' || typeof c.staleAllowed !== 'boolean' ||
      typeof c.readAt !== 'number' || !Number.isFinite(c.readAt) || c.readAt < 0 || c.readAt > now ||
      typeof c.expires !== 'number' || !Number.isFinite(c.expires) || c.expires <= now ||
      c.expires <= c.readAt || c.expires - c.readAt > MAX_LIFE_MS ||
      typeof c.finalUrl !== 'string' || c.finalUrl.length > 2048 ||
      typeof c.contentType !== 'string' || c.contentType.length > 256 || /[\u0000-\u0020\u007f]/.test(c.contentType) ||
      !Array.isArray(c.via) || c.via.length < 1 || c.via.length > 4) return undefined;
  const allow = allowHosts(asked.hosts);
  if (!c.via.every((u) => typeof u === 'string' && u.length <= 2048 && allow(new URL(u)))) return undefined;
  if (c.via[0] !== new URL(asked.url).href || c.via.at(-1) !== c.finalUrl) return undefined;
  const json = asked.format === 'json';
  if (json ? typeof c.value !== 'string' || c.value.length > MAX_VALUE : c.value !== null) return undefined;
  const value: unknown = json ? JSON.parse(c.value as string) : undefined;
  return { text: cleanBody(c.text), value, json, fields: json ? outline(value) : [], partial: c.partial,
    readAt: c.readAt, expires: c.expires, finalUrl: c.finalUrl, contentType: c.contentType,
    via: c.via as string[], staleAllowed: c.staleAllowed };
}

/** A freshness bound from the source beats the registry's default cadence; forbidden shared caching means zero. */
export function sourceLife(headers: Headers, fallbackS: number, maxS: number, now = Date.now()): { ttlS: number; staleAllowed: boolean } {
  const directives = (headers.get('cache-control') ?? '').split(',').map((s) => s.trim().toLowerCase());
  if (directives.some((s) => /^(?:no-store|no-cache|private)(?:\s*=|$)/.test(s)) ||
      headers.has('set-cookie') || (headers.get('vary') ?? '').split(',').some((s) => s.trim() === '*')) {
    return { ttlS: 0, staleAllowed: false };
  }
  const seconds = (name: string): number | undefined => {
    const entries = directives.filter((s) => s.split('=')[0]?.trim() === name);
    if (entries.length === 0) return undefined;
    if (entries.length > 1) return 0; // ambiguous freshness cannot grant more reuse
    const match = /^[^=]+\s*=\s*(?:"(\d{1,9})"|(\d{1,9}))$/.exec(entries[0] ?? '');
    return match ? Number(match[1] ?? match[2]) : 0;
  };
  const maxAge = seconds('s-maxage') ?? seconds('max-age');
  const rawAge = headers.get('age');
  const age = rawAge === null ? 0 : /^\d{1,10}$/.test(rawAge.trim()) ? Number(rawAge) : Infinity;
  const date = Date.parse(headers.get('date') ?? '');
  const apparentAge = Number.isFinite(date) ? Math.max(0, (now - date) / 1000) : 0;
  return maxAge === undefined
    ? { ttlS: Math.min(maxS, fallbackS), staleAllowed: !directives.some((s) => /^(?:must-revalidate|proxy-revalidate)(?:\s*=|$)/.test(s)) }
    : { ttlS: Math.max(0, Math.min(maxS, maxAge - Math.max(age, apparentAge))), staleAllowed: false };
}
