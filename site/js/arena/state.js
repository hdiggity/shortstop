// The stream's event identities are ids; seq is a position that the source may correct.
export const GAME_KEY = /^[a-z0-9-]{1,20}\.[A-Za-z0-9-]{1,20}\.[A-Za-z0-9_-]{1,40}$/;
const PHASES = new Set(['pre', 'live', 'break', 'final', 'postponed']);
const MAX_FRESH_MS = 60_000;

const timeOf = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
  && Number.isSafeInteger(Date.parse(value))
  && new Date(value).toISOString() === (value.length === 20 ? value.slice(0, -1) + '.000Z' : value) ? Date.parse(value) : NaN;

/** A source deadline is authoritative; retries, cached phases and transport cannot lengthen it. */
export function isFresh(value, now = Date.now()) {
  const read = timeOf(value?.observed), until = timeOf(value?.freshUntil);
  const stale = value?.stale;
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && (stale === undefined || stale === false || (Array.isArray(stale) && !stale.length))
    && Number.isSafeInteger(now) && Number.isFinite(read) && Number.isFinite(until)
    && read <= now && until > now && until > read && until - read <= MAX_FRESH_MS;
}

export function isState(value) {
  return !!value && GAME_KEY.test(value.key || '') && ['ice-hockey', 'baseball'].includes(value.sport)
    && PHASES.has(value.phase) && value.home && value.away && value.source
    && Number.isFinite(Date.parse(value.observed)) && Array.isArray(value.events);
}

/** Correct, withdraw and reorder atomically. Only a genuinely new id is a newly arriving play. */
export function patched(state, patch) {
  if (!state || !patch || !PHASES.has(patch.phase) || !Array.isArray(patch.events) || !patch.score
    || typeof patch.stale !== 'boolean' || (patch.withdrawn && !Array.isArray(patch.withdrawn))
    || !Number.isFinite(Date.parse(patch.observed))) return null;
  const old = new Map(state.events.map((event) => [event.id, event]));
  const latest = Math.max(0, ...state.events.map((event) => event.seq));
  const events = new Map(old);
  for (const id of patch.withdrawn || []) events.delete(id);
  const fresh = [];
  for (const event of patch.events) {
    if (typeof event.id !== 'string' || !Number.isFinite(event.seq)) continue;
    if (!old.has(event.id) && event.seq > latest) fresh.push(event);
    events.set(event.id, event);
  }
  const ordered = [...events.values()].sort((a, b) => a.seq - b.seq).slice(-500);
  return {
    state: {
      ...state, observed: patch.observed, freshUntil: patch.freshUntil, phase: patch.phase, clock: patch.clock, clockSeconds: patch.clockSeconds,
      clockRunning: patch.clockRunning, breakSeconds: patch.breakSeconds, period: patch.period,
      home: { ...state.home, score: patch.score.home }, away: { ...state.away, score: patch.score.away },
      situation: patch.situation, events: ordered, eventCount: patch.eventCount, lag: patch.lag, stale: patch.stale,
    },
    fresh,
  };
}

/** Only the server's monotonic successful-read time may advance freshness; transport alone may not. */
export function heartbeat(state, ping, now = Date.now()) {
  const read = Date.parse(ping?.observed);
  if (!state || !isFresh(ping, now)
    || read <= Date.parse(state.observed)) return state;
  return { ...state, observed: ping.observed, freshUntil: ping.freshUntil };
}

export function gameMode(state, { recorded = false, connected = true, now = Date.now() } = {}) {
  if (recorded) return 'replay';
  if (!connected || !isFresh(state, now)) return 'stale';
  if (state.phase === 'final') return 'final';
  if (state.phase === 'pre' || state.phase === 'postponed') return 'pre';
  return 'live';
}
