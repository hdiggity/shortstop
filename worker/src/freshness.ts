// Current sports facts carry an immutable deadline from the successful source read.
// Retry waits, cache insertion, final status and transport activity cannot renew it.
export const MAX_FRESH_MS = 60_000;
export const OBSERVED_HEADER = 'x-shortstop-observed';
export const FRESH_HEADER = 'x-shortstop-fresh-until';

/** Canonical UTC seconds or milliseconds only; Date.parse must not normalize a bad calendar day. */
export function isoTime(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return null;
  const at = Date.parse(value);
  const canonical = value.length === 20 ? value.slice(0, -1) + '.000Z' : value;
  return Number.isSafeInteger(at) && new Date(at).toISOString() === canonical ? at : null;
}

/** A successful read cannot be in the future, even by one millisecond. */
export function readTime(value: unknown, now: number): number | null {
  const at = isoTime(value);
  return at !== null && Number.isSafeInteger(now) && at <= now ? at : null;
}

export interface FreshRead { observed: string; freshUntil: string }

/** Fail closed for legacy/malformed deadlines and marked-stale or expired data. */
export function isFresh(value: unknown, now: number): value is FreshRead {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const got = value as Record<string, unknown>;
  if (got.stale !== undefined && got.stale !== false && !(Array.isArray(got.stale) && got.stale.length === 0)) return false;
  const at = readTime(got.observed, now);
  const until = isoTime(got.freshUntil);
  return at !== null && until !== null && until > now && until > at && until <= at + MAX_FRESH_MS;
}

/** Bound the deadline to this successful read, not to the time somebody asks for its copy. */
export function deadline(observed: unknown, ttlMs: number, now: number, hint?: unknown): string | null {
  const at = readTime(observed, now);
  if (at === null || !Number.isFinite(ttlMs) || ttlMs <= 0) return null;
  let until = at + Math.min(MAX_FRESH_MS, Math.floor(ttlMs));
  if (hint !== undefined) {
    const supplied = isoTime(hint);
    if (supplied === null) return null;
    until = Math.min(until, supplied);
  }
  return until > now ? new Date(until).toISOString() : null;
}

/** Response metadata lets text and stream routes enforce the same contract as JSON. */
export function freshHeaders(value: FreshRead, cache: string, now: number): Record<string, string> {
  const seconds = Math.max(0, Math.floor(((isoTime(value.freshUntil) ?? now) - now) / 1000));
  const publicCopy = /(?:^|,)\s*public\s*(?:,|$)/i.test(cache) && !/(?:private|no-store|no-cache)/i.test(cache);
  const asked = publicCopy ? Number(/(?:^|,)\s*max-age=(\d+)/i.exec(cache)?.[1]) : Number.NaN;
  return {
    [OBSERVED_HEADER]: value.observed,
    [FRESH_HEADER]: value.freshUntil,
    'access-control-expose-headers': `${OBSERVED_HEADER}, ${FRESH_HEADER}`,
    'cache-control': seconds > 0 && Number.isFinite(asked) ? `public, max-age=${Math.min(asked, seconds)}, must-revalidate` : 'no-store',
  };
}

/** Mixed-version bodies must not smuggle expired games behind a fresh aggregate timestamp. */
export function freshBody(value: unknown, now: number): value is FreshRead {
  if (!isFresh(value, now)) return false;
  const got = value as unknown as Record<string, unknown>;
  return got.games === undefined || (Array.isArray(got.games) && got.games.every((game) => isFresh(game, now)));
}

/** Fixed current-data failure, with no old facts or upstream text. */
export function currentUnavailable(): Response {
  return Response.json({ error: 'source_down', message: 'Fresh source data is unavailable. Try again shortly.' },
    { status: 502, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'access-control-allow-origin': '*' } });
}

/** Applies even when the optional edge cache is absent or bypassed. Text/SSE require the source metadata headers. */
export async function guardFreshResponse(response: Response, now: () => number = Date.now): Promise<Response> {
  if (!response.ok) return response;
  let facts: unknown;
  const json = (response.headers.get('content-type') ?? '').toLowerCase().includes('application/json');
  if (json) {
    try { facts = await response.clone().json(); } catch { facts = null; }
  } else facts = { observed: response.headers.get(OBSERVED_HEADER), freshUntil: response.headers.get(FRESH_HEADER) };
  const at = now();
  if (!freshBody(facts, at)) {
    void response.body?.cancel().catch(() => {});
    return currentUnavailable();
  }
  const observed = response.headers.get(OBSERVED_HEADER);
  const until = response.headers.get(FRESH_HEADER);
  if ((observed !== null && observed !== facts.observed) || (until !== null && until !== facts.freshUntil)) {
    void response.body?.cancel().catch(() => {});
    return currentUnavailable();
  }
  const headers = new Headers(response.headers);
  const policy = response.headers.get('cache-control') ?? 'no-store';
  const extra = freshHeaders(facts, policy, at);
  const ageText = response.headers.get('age');
  const validAge = ageText === null || /^\d{1,9}$/.test(ageText);
  const age = validAge ? Number(ageText ?? '0') : 0;
  if (!validAge) headers.set('age', '0');
  const asked = Number(/(?:^|,)\s*max-age=(\d+)/i.exec(policy)?.[1]);
  if (Number.isSafeInteger(age) && age >= 0 && Number.isFinite(asked) && /(?:^|,)\s*public\s*(?:,|$)/i.test(policy) && !/(?:private|no-store|no-cache)/i.test(policy)) {
    const remaining = Math.max(0, Math.floor((isoTime(facts.freshUntil)! - at) / 1000));
    extra['cache-control'] = remaining > 0 ? `public, max-age=${Math.min(asked, remaining + age)}, must-revalidate` : 'no-store';
  }
  for (const [key, value] of Object.entries(extra)) headers.set(key, value);
  return new Response(response.body, { status: response.status, headers });
}
