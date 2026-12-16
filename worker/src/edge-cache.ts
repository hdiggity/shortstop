// Public game snapshots only. Admission and game/date validation happen before this helper is called.
// Cache API storage is local to a Cloudflare data center and may be evicted; a miss always uses the object.
import { FRESH_HEADER, OBSERVED_HEADER, MAX_FRESH_MS, currentUnavailable, guardFreshResponse, isFresh, isoTime } from './freshness.ts';

export interface PublicCache {
  match(key: Request): Promise<Response | undefined>;
  put(key: Request, value: Response): Promise<void>;
}

const UNTIL = 'x-shortstop-cache-until';
const STORED = 'x-shortstop-cache-stored';
const MAX_SECONDS = MAX_FRESH_MS / 1000;

function defaultCache(): PublicCache | undefined {
  try { return (globalThis as unknown as { caches?: { default?: PublicCache } }).caches?.default; }
  catch { return undefined; }
}

function cacheKey(request: Request): Request | null {
  if ((request.method !== 'GET' && request.method !== 'HEAD') || request.headers.has('authorization') || request.headers.has('cookie')) return null;
  const url = new URL(request.url);
  const board = url.pathname === '/api/board';
  const game = /^\/api\/game\/[a-z0-9-]{1,20}\.[a-z0-9-]{1,20}\.[A-Za-z0-9_-]{1,40}(?:\/events)?$/.test(url.pathname);
  if (!board && !game) return null;
  const option = board ? 'date' : url.pathname.endsWith('/events') ? null : 'format';
  if ([...url.searchParams.keys()].some((key) => key !== option) || (option && url.searchParams.getAll(option).length > 1)) return null;
  // No supplied header, private query or fragment becomes part of the stored request.
  if (option && url.searchParams.has(option)) url.searchParams.set(option, url.searchParams.get(option)!);
  url.hash = '';
  url.pathname = `/__shortstop_cache/v2${url.pathname}`;
  return new Request(url.toString());
}

function lifetime(response: Response): number | null {
  if (response.status !== 200 || response.headers.has('set-cookie') || response.headers.has('vary')) return null;
  const policy = response.headers.get('cache-control') ?? '';
  if (!/(?:^|,)\s*public\s*(?:,|$)/i.test(policy) || /(?:private|no-store|no-cache)/i.test(policy)) return null;
  const seconds = Number(/(?:^|,)\s*max-age=(\d+)\s*(?:,|$)/i.exec(policy)?.[1]);
  return Number.isSafeInteger(seconds) && seconds > 0 ? Math.min(seconds, MAX_SECONDS) : null;
}

/** Reuse a bounded public response for its remaining lifetime; cache failure never changes the answer. */
export async function cachePublic(request: Request, load: () => Promise<Response>, now: () => number = Date.now, cache = defaultCache()): Promise<Response> {
  const key = cacheKey(request);
  if (!key || !cache) return guardFreshResponse(await load(), now);
  try {
    const held = await cache.match(key);
    if (held) {
      const until = Number(held.headers.get(UNTIL));
      const stored = Number(held.headers.get(STORED));
      const at = now();
      if (lifetime(held) !== null && Number.isSafeInteger(stored) && Number.isSafeInteger(until) && stored <= at && until > at && until - stored <= MAX_FRESH_MS &&
        (isoTime(held.headers.get(FRESH_HEADER)) ?? 0) >= until) {
        const headers = new Headers(held.headers);
        headers.delete(UNTIL);
        headers.delete(STORED);
        headers.set('cache-control', `public, max-age=${Math.floor((until - stored) / 1000)}, must-revalidate`);
        headers.set('age', String(Math.ceil((at - stored) / 1000)));
        const checked = await guardFreshResponse(new Response(held.body, { status: held.status, headers }), now);
        if (checked.ok) return checked;
        void checked.body?.cancel().catch(() => {});
      }
      // A cloned stream's cancellation can wait for its other branch; do not stall the live fallback.
      void held.body?.cancel().catch(() => {});
    }
  } catch { /* Cache API is optional, including on local runtimes. */ }
  const response = await guardFreshResponse(await load(), now);
  const seconds = lifetime(response);
  if (seconds !== null) {
    try {
      const at = now();
      const age = Number(response.headers.get('age') ?? '0');
      if (!Number.isSafeInteger(age) || age < 0) return response;
      const until = Math.min(isoTime(response.headers.get(FRESH_HEADER)) ?? at, at + Math.max(0, seconds - age) * 1000);
      const keptSeconds = Math.floor((until - at) / 1000);
      if (keptSeconds <= 0) return response;
      const copy = response.clone();
      const headers = new Headers(copy.headers);
      headers.set('cache-control', `public, max-age=${keptSeconds}, must-revalidate`);
      headers.set('age', '0');
      headers.set(STORED, String(at));
      headers.set(UNTIL, String(Math.min(until, at + keptSeconds * 1000)));
      await cache.put(key, new Response(copy.body, { status: copy.status, headers }));
    } catch { /* A full or unavailable cache is a miss, not a failed sports answer. */ }
  }
  if (response.ok && !isFresh({ observed: response.headers.get(OBSERVED_HEADER), freshUntil: response.headers.get(FRESH_HEADER) }, now())) {
    void response.body?.cancel().catch(() => {});
    return currentUnavailable();
  }
  return response;
}
