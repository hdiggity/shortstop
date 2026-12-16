// The HTTP surface in one place: what a request may ask for, and the headers every API answer
// carries. Static files get theirs from site/_headers. No answer ever sets a cookie.

import type { Adapter } from './model.ts';

const COMMON = { 'x-content-type-options': 'nosniff', 'access-control-allow-origin': '*' };

/** How long an answer may be reused, by what it is. */
export const CACHE = {
  board: 'public, max-age=5',
  live: 'public, max-age=2',
  final: 'public, max-age=2',
  none: 'no-store',
} as const;

export const SSE_HEADERS = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': CACHE.none, ...COMMON };

export function json(body: unknown, cache: string, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': cache, ...COMMON, ...extra },
  });
}

export function text(body: string, cache: string, extra: Record<string, string> = {}): Response {
  return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': cache, ...COMMON, ...extra } });
}

/**
 * One server-sent event. JSON keeps feed text on a single line, so it cannot break the framing. `retry`
 * (ms) tells a browser's EventSource how long to wait before it connects again once the stream closes.
 */
export function sse(event: string, data: unknown, retry?: number): string {
  return `${retry === undefined ? '' : `retry: ${Math.trunc(retry)}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

// Errors say what happened in fixed words. Nothing from a source, no address and no stack trace is ever put in one.
function problem(status: number, error: string, message: string, extra?: Record<string, string>): Response {
  return json({ error, message }, CACHE.none, status, extra);
}

export const notFound = (): Response => problem(404, 'not_found', 'No such route or game. Game keys come from /api/board.');
export const badDate = (): Response => problem(400, 'bad_date', 'date must be YYYY-MM-DD, within 7 days of the current slate.');
export const badFormat = (): Response => problem(400, 'bad_format', 'format must be line, text or md.');
export const methodNotAllowed = (): Response => problem(405, 'method_not_allowed', 'GET and HEAD only.', { allow: 'GET, HEAD' });
export const sourceDown = (): Response => problem(502, 'source_down', 'The source did not answer. Try again shortly.');
export const unavailable = (): Response => problem(503, 'unavailable', 'Shortstop cannot answer right now. Try again shortly.');
export const busy = (seconds: number): Response =>
  problem(503, 'busy', `Busy. Try again in ${seconds} seconds.`, { 'retry-after': String(seconds) });

const DAY_MS = 86_400_000;
const SLATE_SHIFT_MS = 10 * 3_600_000;
const SLATE_REACH_DAYS = 7;

/** The slate date is the UTC date ten hours ago, so a night of games stays on one slate. */
export function slateDate(now: number): string {
  return new Date(now - SLATE_SHIFT_MS).toISOString().slice(0, 10);
}

/** A real YYYY-MM-DD no more than seven days either side of the current slate. */
export function slateDateOk(date: string, now: number): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const day = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== date) return false;
  return Math.abs(day - Date.parse(`${slateDate(now)}T00:00:00Z`)) <= SLATE_REACH_DAYS * DAY_MS;
}

const KEY = /^([a-z0-9-]{1,20})\.([a-z0-9-]{1,20})\.([A-Za-z0-9_-]{1,40})$/;

export interface GameAddress {
  adapter: Adapter;
  league: string;
  id: string;
}

/**
 * Takes "<adapter>.<league>.<id>" apart. Null unless the adapter and the league exist and the
 * adapter accepts the id, so nothing else ever reaches a room or a URL.
 */
export function findGame(key: string, adapters: Record<string, Adapter>): GameAddress | null {
  const [, name = '', league = '', id = ''] = KEY.exec(key) ?? [];
  const adapter = Object.hasOwn(adapters, name) ? adapters[name] : undefined;
  if (!adapter || !Object.hasOwn(adapter.leagues, league) || !adapter.validId(id)) return null;
  return { adapter, league, id };
}
