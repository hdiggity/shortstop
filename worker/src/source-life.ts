// One HTTP freshness parser for registry Reader copies and live-adapter reads.
// Keep lifetime separate from request pace; a no-cache response grants no reusable engine window.

/** Source age consumes its own bound or the registry cadence. Cache restrictions never authorize stale reuse. */
export function sourceLife(headers: Headers, fallbackS: number, maxS: number, now = Date.now(), receivedAt = now, maxSourceS?: number):
  { ttlS: number; staleAllowed: false; usable: boolean } {
  const unusable = { ttlS: 0, staleAllowed: false, usable: false } as const;
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(receivedAt) || receivedAt < 0 || receivedAt > now ||
      !Number.isFinite(new Date(now).getTime()) || !Number.isFinite(fallbackS) || fallbackS < 0 ||
      !Number.isFinite(maxS) || maxS <= 0) return unusable;
  const directives = (headers.get('cache-control') ?? '').split(',').map((s) => s.trim().toLowerCase());
  const noReuse = directives.some((s) => /^(?:no-store|no-cache|private)(?:\s*=|$)/.test(s)) ||
    headers.has('set-cookie') || (headers.get('vary') ?? '').split(',').some((s) => s.trim() === '*');
  let invalid = false;
  const seconds = (name: string): number | undefined => {
    const entries = directives.filter((s) => s.split('=')[0]?.trim() === name);
    if (entries.length === 0) return undefined;
    const match = entries.length === 1 ? /^[^=]+\s*=\s*(?:"(\d{1,9})"|(\d{1,9}))$/.exec(entries[0] ?? '') : null;
    if (!match) { invalid = true; return 0; }
    return Number(match[1] ?? match[2]);
  };
  const sharedAge = seconds('s-maxage');
  const maxAge = seconds('max-age');
  const lifetime = sharedAge ?? maxAge;
  const rawAge = headers.get('age');
  const age = rawAge === null ? 0 : /^\d{1,10}$/.test(rawAge.trim()) ? Number(rawAge) : NaN;
  const rawDate = headers.get('date');
  const date = rawDate === null ? receivedAt : Date.parse(rawDate);
  if (invalid || !Number.isFinite(age) || !Number.isFinite(date) || date > receivedAt) return unusable;
  const apparentAge = Math.max(0, (receivedAt - date) / 1000);
  const elapsed = (now - receivedAt) / 1000;
  let bound = lifetime ?? fallbackS;
  if (lifetime === undefined && headers.has('expires')) {
    const expires = Date.parse(headers.get('expires') ?? '');
    if (!Number.isFinite(expires)) return unusable;
    bound = (expires - date) / 1000;
  }
  if (maxSourceS !== undefined) {
    if (!Number.isFinite(maxSourceS) || maxSourceS <= 0) return unusable;
    bound = Math.min(bound, maxSourceS);
  }
  // A zero-age response can validate this request once. HTTP Date has whole-second precision.
  const immediate = lifetime === 0 && age === 0 && apparentAge < 1;
  const remaining = Math.floor(Math.min(maxS - elapsed, bound - Math.max(age, apparentAge) - elapsed) * 1000) / 1000;
  if (!immediate && remaining <= 0) return unusable;
  return { ttlS: noReuse || immediate ? 0 : remaining, staleAllowed: false, usable: true };
}
