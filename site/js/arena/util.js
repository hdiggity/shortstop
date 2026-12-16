// Small helpers shared by the views. Text from a feed only ever goes through textContent.

export const $ = (id) => document.getElementById(id);

export function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
}

const SVG = 'http://www.w3.org/2000/svg';
export function svg(tag, attrs, parent) {
  const n = document.createElementNS(SVG, tag);
  for (const k in attrs) n.setAttribute(k, attrs[k]);
  if (parent) parent.append(n);
  return n;
}

/** Set text only when it changed, so nothing is re-announced or re-laid-out for no reason. */
export function say(id, text) {
  const n = typeof id === 'string' ? $(id) : id;
  const t = text == null ? '' : String(text);
  if (n.textContent !== t) n.textContent = t;
}

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Source text with control characters removed, for the plain-text renders. */
export const clean = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The slate day a game belongs to: the UTC date of its start minus ten hours (docs/live.md). */
export function gameDay(startIso, withYear) {
  const d = new Date(Date.parse(startIso) - 10 * 3600e3);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${withYear ? ' ' + d.getUTCFullYear() : ''}`;
}

/** A plain calendar date such as "2026-12-15" as "Tue 15 Dec". */
export function plainDay(ymd) {
  const d = new Date(ymd + 'T12:00:00Z');
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

const two = (n) => String(n).padStart(2, '0');
/** "02:16:05 UTC": the exact second, in the one zone every reader shares. */
export function utcTime(iso) {
  const d = new Date(iso);
  return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} UTC`;
}
export function utcStamp(iso) {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`;
}

const localClock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
/** A start time on the reader's own clock, with its zone named. */
export const localTime = (iso) => localClock.format(new Date(iso));

/** One short word for each kind of play: the ribbon's big word. */
const KIND = {
  goal: 'Goal', shot: 'Shot', miss: 'Missed', block: 'Blocked', hit: 'Hit', faceoff: 'Faceoff', penalty: 'Penalty',
  giveaway: 'Giveaway', takeaway: 'Takeaway', stoppage: 'Whistle', 'period-start': 'Period', 'period-end': 'Horn',
  'game-end': 'Final', other: 'Note',
  pitch: 'Pitch', 'in-play': 'In play', strikeout: 'Strikeout', walk: 'On base', 'home-run': 'Home run', out: 'Out',
  run: 'Run', steal: 'Steal', substitution: 'Change', 'half-start': 'Inning', 'half-end': 'Side out',
};
export function kindOf(ev, sport) {
  if (!ev) return '';
  if (ev.scoring && sport === 'baseball' && ev.type !== 'home-run') return 'Run scores';
  return KIND[ev.type] || 'Play';
}

/** "5v4" from the home side's view, as skaters each way. */
export function strengthOf(state) {
  const sit = state.situation;
  const m = sit && /^(\d)v(\d)$/.exec(sit.strength || '');
  if (!m) return null;
  const home = +m[1], away = +m[2];
  if (home + away <= 2) return { head: 'Shootout', tail: '' };
  const hi = Math.max(home, away), lo = Math.min(home, away);
  if (sit.powerPlay) return { head: `Power play ${state[sit.powerPlay].code}`, tail: `${hi} on ${lo}` };
  return { head: '', tail: `${hi} on ${lo}` };
}

/** How fresh the newest fact is, said only as far as the source supports (docs/live.md). */
export function freshness(state, nowMs) {
  const age = Math.max(0, Math.round((nowMs - Date.parse(state.observed)) / 1000));
  if (state.lag && state.lag.seconds != null) {
    const s = Math.round(state.lag.seconds);
    if (state.lag.basis === 'event-wall') return `${s} s delay at read, behind the ${state.sport === 'baseball' ? 'pitch' : 'play'}`;
    if (state.lag.basis === 'source-stamp') return `Feed was ${s} s old at read`;
  }
  return `Read ${age} s ago`;
}

export const minutesUntil = (iso, nowMs) => Math.ceil((Date.parse(iso) - nowMs) / 60000);
