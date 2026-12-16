// One read of one listed endpoint for get_odds, built exactly as read_sports_source builds one (mcp/read.ts): the
// source must be in the registry loaded at run time, verified, keyless and with no env; the endpoint listed; each
// parameter checked against its declared type (callUrl); the address kept on its template's host (builtUrlOk). It is
// asked of the Reader Durable Object as JSON, picked to what the extractor needs, at most 12,000 characters: the
// Reader's own ceiling. Nothing here fetches anything itself; every read goes through env.READER.
//
// A reply the Reader cut (truncated) is a failure, never a partial parse: JSON cut short does not parse, and a
// list cut short would silently miss the game asked about.

import type { PersonalContext } from '../mcp/contracts.ts';
import type { Registry, RegistrySource } from '../mcp/types.ts';
import { builtUrlOk, callUrl, hostsOf } from '../reader/rules.ts';
import type { ReadReply, ReadRequest } from '../reader/reader.ts';
import { freshReadReply } from '../mcp/read.ts';

export const READER_URL = 'https://reader/read';
export const MAX_CHARS = 12_000;
export const MAX_PICK = 240;

/** What one read gave: the JSON, the address read and when. */
export interface OddsRead { json: unknown; url: string; readAt: string; ageS: number; stale: false; expiresAt: string; reusable: boolean }

/** Why a read gave nothing, in Shortstop's words; `code` is the Reader's, or 'missing' for a check made here. */
export class OddsReadError extends Error {
  readonly code: 'missing' | 'busy' | 'refused' | 'source-down' | 'not-covered' | 'not-found';
  readonly retryAfterS: number | undefined;
  readonly url: string;
  constructor(code: OddsReadError['code'], why: string, url = '', retryAfterS?: number) {
    super(why);
    this.name = 'OddsReadError';
    this.code = code;
    this.url = url;
    this.retryAfterS = retryAfterS;
  }
}

const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/** A source get_odds may read: verified, keyless, no env. Anything else is skipped with a missing line. */
export function readable(src: RegistrySource | undefined): boolean {
  return !!src && src.status === 'verified' && src.auth === 'none' && Array.isArray(src.env) && src.env.length === 0;
}

/** The request a read sends, or why it cannot be made. Exported so tests hold it to the Reader's own readRequest. */
export function buildRequest(reg: Registry, source: string, endpoint: string, params: Record<string, string>, pick: string): ReadRequest | OddsReadError {
  const src = reg.byId.get(source);
  if (!src) return new OddsReadError('missing', 'not in the registry loaded now');
  const status: string = src.status;
  if (!readable(src)) return new OddsReadError('missing', status !== 'verified' ? `${status} in the registry, not verified` : 'needs a key');
  const ep = src.endpoints.find((e) => e.name === endpoint);
  if (!ep || (ep.format !== 'json' && ep.format !== 'geojson')) return new OddsReadError('missing', `lists no JSON endpoint ${endpoint}`);
  const built = callUrl(src, endpoint, params);
  if ('error' in built) return new OddsReadError('missing', built.error);
  if (!builtUrlOk(built.url, ep.url)) return new OddsReadError('missing', 'the address would leave its own host or path');
  if (pick.length > MAX_PICK) return new OddsReadError('missing', 'the pick is over 240 characters');
  return {
    sourceId: src.id,
    url: built.url,
    hosts: hostsOf(src).slice(0, 64),
    basis: typeof src.basis === 'string' ? src.basis : null,
    hasDocs: typeof src.docs === 'string' && src.docs.trim() !== '',
    format: 'json',
    cadenceS: count(ep.cadence_s),
    crawlDelayS: count(src.crawl_delay_s),
    ...(pick ? { pick } : {}),
    offset: 0,
    maxChars: MAX_CHARS,
    // Teams, dates and tickers Shortstop built are in the address: a refusal of one says nothing of the source's fixed calls.
    callerValues: Object.keys(params).length > 0,
  };
}

/**
 * Reads one endpoint and parses its JSON. Throws OddsReadError when the source may not be read, the Reader says no,
 * or the reply is cut or is not JSON.
 */
export async function readEndpoint(ctx: PersonalContext, source: string, endpoint: string, params: Record<string, string>, pick: string): Promise<OddsRead> {
  const reg = await ctx.registry();
  const request = buildRequest(reg, source, endpoint, params, pick);
  if (request instanceof OddsReadError) throw request;
  const started = ctx.now();
  let reply: ReadReply | null;
  try {
    const res = await ctx.env.READER.getByName('reader').fetch(READER_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ctx.client ? { ...request, client: ctx.client } : request),
    });
    reply = replyOf(await res.json());
  } catch {
    reply = null; // the binding is missing or the object did not answer: the cause stays out of the answer
  }
  if (!reply) throw new OddsReadError('source-down', 'the reader did not answer', request.url);
  if (!reply.ok) {
    const notFound = reply.code === 'source-down' && /\banswered 404\b/.test(reply.reason);
    throw new OddsReadError(notFound ? 'not-found' : reply.code, notFound ? 'no such game there' : reply.reason, request.url, reply.retryAfterS);
  }
  if (!freshReadReply(reply, started, ctx.now())) throw new OddsReadError('source-down', 'no currently validated source copy', request.url);
  if (reply.truncated || reply.partial) {
    throw new OddsReadError('missing', `its answer is ${reply.total.toLocaleString('en-US')} characters, over the ${MAX_CHARS.toLocaleString('en-US')} read`, request.url);
  }
  let json: unknown;
  try {
    json = JSON.parse(reply.text);
  } catch {
    throw new OddsReadError('missing', 'its answer is not JSON', request.url);
  }
  return { json, url: request.url, readAt: reply.readAt, ageS: reply.ageS, stale: false, expiresAt: reply.expiresAt!, reusable: reply.reusable! };
}

const CODES: ReadonlySet<string> = new Set(['refused', 'source-down', 'busy', 'not-covered']);

/** The Reader's reply checked: null when it is not a ReadReply. */
function replyOf(body: unknown): ReadReply | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const r = body as Record<string, unknown>;
  if (r.ok === false) {
    if (typeof r.code !== 'string' || !CODES.has(r.code) || typeof r.reason !== 'string') return null;
    const retry = typeof r.retryAfterS === 'number' && Number.isFinite(r.retryAfterS) && r.retryAfterS >= 0 ? r.retryAfterS : undefined;
    return { ok: false, code: r.code as 'refused', reason: r.reason, ...(retry !== undefined ? { retryAfterS: retry } : {}) };
  }
  if (r.ok !== true || typeof r.text !== 'string' || typeof r.truncated !== 'boolean' || typeof r.readAt !== 'string') return null;
  const whole = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  return {
    ok: true, text: r.text, total: whole(r.total), offset: whole(r.offset), returned: whole(r.returned), truncated: r.truncated,
    nextOffset: typeof r.nextOffset === 'number' ? r.nextOffset : null, fields: [], partial: r.partial === true, readAt: r.readAt,
    ageS: typeof r.ageS === 'number' ? r.ageS : NaN, finalUrl: typeof r.finalUrl === 'string' ? r.finalUrl : '', contentType: typeof r.contentType === 'string' ? r.contentType : '',
    ...(typeof r.stale === 'boolean' ? { stale: r.stale } : {}),
    ...(typeof r.expiresAt === 'string' ? { expiresAt: r.expiresAt } : {}),
    ...(typeof r.reusable === 'boolean' ? { reusable: r.reusable } : {}),
  };
}
