// The stream's event identities are ids; seq is a position that the source may correct.
export const GAME_KEY = /^[a-z0-9-]{1,20}\.[A-Za-z0-9-]{1,20}\.[A-Za-z0-9_-]{1,40}$/;
const PHASES = new Set(['pre', 'live', 'break', 'final', 'postponed']);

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
      ...state, observed: patch.observed, phase: patch.phase, clock: patch.clock, clockSeconds: patch.clockSeconds,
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
  if (!state || !Number.isFinite(read) || !Number.isFinite(now) || read > now + 5_000
    || read <= Date.parse(state.observed)) return state;
  return { ...state, observed: ping.observed };
}

export function gameMode(state, { recorded = false, connected = true, now = Date.now() } = {}) {
  if (recorded) return 'replay';
  if (state.phase === 'final') return 'final';
  if (state.phase === 'pre' || state.phase === 'postponed') return 'pre';
  const read = Date.parse(state.observed);
  if (state.stale || !connected || !Number.isFinite(read) || !Number.isFinite(now)
    || read > now + 5_000 || now - read > 90_000) return 'stale';
  return 'live';
}
