// Explicit dated recordings. State reconstruction uses only the captured source events.

const FILES = {
  'nhl.nhl.2026020532': '/recordings/nhl-2026020532.game.json',
  'mlb.17.869914': '/recordings/mlb-869914.game.json',
};

/** The recorded game for each sport. */
export const GAMES = { hockey: 'nhl.nhl.2026020532', baseball: 'mlb.17.869914' };

// The moment a still frame shows when the address names none: a score that tied the game.
const MOMENT = { 'nhl.nhl.2026020532': 243, 'mlb.17.869914': 307 };

const KEEP = 80; // the stream sends the newest 80 events on connect
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const loaded = new Map();
function load(key) {
  if (!FILES[key]) return Promise.reject(new Error('no recording for ' + key));
  if (!loaded.has(key)) {
    loaded.set(key, fetch(FILES[key]).then((r) => {
      if (!r.ok) throw new Error('recording not found');
      return r.json();
    }));
  }
  return loaded.get(key);
}

function clockSeconds(clock) {
  const m = /^(\d+):(\d\d)$/.exec(clock || '');
  return m ? m[1] * 60 + +m[2] : null;
}

function hockeySituation(last) {
  const x = (last && last.extra) || {};
  const m = /^(\d)v(\d)$/.exec(x.strength || '');
  let powerPlay = null;
  if (m) {
    const home = +m[1], away = +m[2];
    if (home !== away && Math.min(home, away) >= 3 && Math.max(home, away) <= 5) powerPlay = home > away ? 'home' : 'away';
  }
  return {
    kind: 'ice-hockey',
    strength: x.strength ?? null,
    powerPlay,
    shots: { home: x.homeShots ?? 0, away: x.awayShots ?? 0 },
    emptyNet: null,
  };
}

// Plays between pitches that can move a runner without the feed restating the bases.
const MOVES = /steal|wild pitch|passed ball|balk|pickoff|picked off|advance|error|indifference/i;

function baseballSituation(evs) {
  const sit = {
    kind: 'baseball', half: 'top', inning: 1, balls: 0, strikes: 0, outs: 0,
    bases: { first: false, second: false, third: false },
    batter: null, pitcher: null, lastPitch: null, zone: null,
    line: { home: [], away: [] },
    hits: { home: 0, away: 0 },
    basesKnown: true, // not in the model: false after a steal or wild pitch, until the next play restates the bases
  };
  const runs = { home: [], away: [] };
  let prev = { home: 0, away: 0 };
  for (const e of evs) {
    const m = /^(Top|Bot) (\d+)$/.exec(e.period || '');
    if (m) { sit.half = m[1] === 'Top' ? 'top' : 'bottom'; sit.inning = +m[2]; }
    const x = e.extra || {};
    if (e.type === 'half-start') {
      sit.balls = 0; sit.strikes = 0; sit.outs = 0;
      sit.bases = { first: false, second: false, third: false };
      sit.basesKnown = true; sit.batter = null;
    } else if (e.type === 'pitch' || e.type === 'in-play') {
      sit.balls = x.balls ?? sit.balls;
      sit.strikes = x.strikes ?? sit.strikes;
      sit.outs = x.outs ?? sit.outs;
      sit.batter = x.batter ?? null;
      sit.pitcher = e.player ?? null;
      sit.lastPitch = { px: null, pz: null, type: x.pitchType ?? null, mph: x.mph ?? null, call: String(x.call ?? '') };
      sit.zone = x.zoneTop != null && x.zoneBottom != null ? { top: x.zoneTop, bottom: x.zoneBottom } : null;
    } else if (typeof x.first === 'boolean') {
      sit.bases = { first: x.first, second: !!x.second, third: !!x.third };
      sit.basesKnown = true;
      sit.outs = x.outs ?? sit.outs;
      sit.balls = 0; sit.strikes = 0; sit.batter = null;
    } else if ((e.type === 'steal' || e.type === 'other') && MOVES.test(e.text || '')) {
      sit.basesKnown = false;
    }
    if ((e.type === 'hit' || e.type === 'home-run') && e.team) sit.hits[e.team] += 1;
    if (e.score) {
      const side = sit.half === 'top' ? 'away' : 'home';
      const gained = e.score[side] - prev[side];
      if (gained > 0) runs[side][sit.inning - 1] = (runs[side][sit.inning - 1] || 0) + gained;
      prev = e.score;
    }
  }
  const innings = Math.max(9, sit.inning);
  for (let i = 0; i < innings; i++) {
    const done = i < sit.inning - 1, now = i === sit.inning - 1;
    sit.line.away[i] = done || now ? runs.away[i] || 0 : null;
    sit.line.home[i] = done || (now && sit.half === 'bottom') ? runs.home[i] || 0 : null;
  }
  return sit;
}

/** The GameState a watcher would have had after the first n events of a recording. */
function stateAt(rec, n) {
  const all = rec.events;
  if (n >= all.length) return { ...rec.state, events: all.slice(-KEEP), eventCount: all.length };
  const evs = all.slice(0, n);
  const last = evs[n - 1] || null;
  const s = rec.state;
  const score = (last && last.score) || { home: 0, away: 0 };
  return {
    key: s.key, sport: s.sport, league: s.league, start: s.start,
    phase: n >= rec.events.length && s.phase === 'final' ? 'final' : last && /-end$/.test(last.type) ? 'break' : 'live',
    clock: last ? last.clock : null,
    clockSeconds: last ? clockSeconds(last.clock) : null,
    clockRunning: false,
    period: last ? last.period : null,
    home: { ...s.home, score: score.home },
    away: { ...s.away, score: score.away },
    source: s.source,
    observed: s.observed, // when the recording was read: the only read time that is true
    venue: s.venue,
    situation: s.sport === 'baseball' ? baseballSituation(evs) : hockeySituation(last),
    events: evs.slice(-KEEP),
    eventCount: n,
    lag: { basis: s.lag.basis, seconds: null },
    stale: false,
  };
}

function patchOf(s, events) {
  return {
    observed: s.observed, phase: s.phase, clock: s.clock, clockSeconds: s.clockSeconds, clockRunning: s.clockRunning,
    period: s.period, score: { home: s.home.score, away: s.away.score }, situation: s.situation,
    events, eventCount: s.eventCount, lag: s.lag, stale: s.stale,
  };
}

/**
 * options: at (event number to open on), still (hold that one moment, no timers),
 * pace ('fast' or 'played').
 */
export function openRecording(key, handlers, options = {}) {
  let rec = null, n = 0, timer = 0, closed = false;
  let paused = !!options.still;
  let pace = options.pace === 'played' ? 'played' : 'fast';

  function emitState() { handlers.state(stateAt(rec, n)); }

  // Wait between two plays. Baseball has the wall time of each; hockey has only the game clock.
  function gap() {
    const a = rec.events[n - 1], b = rec.events[n];
    let real = 4;
    if (a.wall && b.wall) real = (Date.parse(b.wall) - Date.parse(a.wall)) / 1000;
    else {
      const ca = clockSeconds(a.clock), cb = clockSeconds(b.clock);
      if (a.period === b.period && ca != null && cb != null) real = ca - cb;
    }
    if (!(real >= 0)) real = 1;
    let ms = pace === 'played' ? clamp(real * 1000, 800, 45000) : clamp(real * (a.wall ? 125 : 80), 750, 2600);
    if (a.scoring) ms = Math.max(ms, 5200); // let a score be seen before the next play lands
    return ms;
  }

  function step() {
    timer = 0;
    if (closed || paused || !rec || n >= rec.events.length) return;
    n += 1;
    handlers.patch(patchOf(stateAt(rec, n), [rec.events[n - 1]]));
    if (n < rec.events.length) timer = setTimeout(step, gap());
    else paused = true;
  }

  const handle = {
    /** Set when the game is a recording being replayed; null for a live stream. */
    recorded: null,
    get paused() { return paused; },
    get pace() { return pace; },
    get position() { return n; },
    get total() { return rec ? rec.events.length : 0; },
    pause() { paused = true; clearTimeout(timer); timer = 0; },
    resume() {
      if (!rec || closed) return;
      if (n >= rec.events.length) { handle.restart(); return; }
      paused = false;
      if (!timer) timer = setTimeout(step, 500);
    },
    setPace(p) { pace = p === 'played' ? 'played' : 'fast'; },
    restart() {
      if (!rec || closed) return;
      clearTimeout(timer);
      n = 1; paused = false;
      emitState();
      timer = setTimeout(step, 900);
    },
    /** Every event up to the state just sent: what /api/game/<key>/events returns. */
    async history() { return rec ? rec.events.slice(0, n) : []; },
    close() { closed = true; clearTimeout(timer); timer = 0; },
  };

  load(key).then((data) => {
    if (closed) return;
    rec = data;
    const total = rec.events.length;
    handle.recorded = { total };
    let at = Number(options.at);
    if (!Number.isInteger(at) || at < 1) {
      const firstScore = rec.events.find((e) => e.scoring);
      if (options.still) at = MOMENT[key] || (firstScore ? firstScore.seq : total);
      else at = Math.max(1, (firstScore ? firstScore.seq : 7) - 6);
    }
    n = clamp(at, 1, total);
    emitState();
    if (!paused) timer = setTimeout(step, 1500);
  }).catch((err) => { if (handlers.error) handlers.error(err); });

  return handle;
}
