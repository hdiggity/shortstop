// A text preview of the same held state. Current-game API links may return newer facts.

import { clean, gameDay, utcStamp, utcTime, strengthOf, freshness } from './util.js';

const SHOT = new Set(['shot', 'goal']);

/** How this moment should be trusted: live, a replay, stopped, or not started. */
function standing(ctx) {
  const { state: s, mode, now } = ctx;
  const src = `source: ${clean(s.source.name)}`;
  if (mode === 'paused') return `paused snapshot, not current. ${src}, read ${utcStamp(s.observed)}`;
  if (s.phase === 'postponed') return `postponed. ${src}, read ${utcStamp(s.observed)}`;
  if (mode === 'pre') return `not started. scheduled for ${utcStamp(s.start)}. ${src}`;
  if (mode === 'stale') return `NOT LIVE. last read ${utcStamp(s.observed)}. ${src}`;
  if (mode === 'replay') return `replay of the game played ${gameDay(s.start, true)}. ${src}, read ${utcStamp(s.observed)}`;
  if (mode === 'final') return `final. ${src}, read ${utcStamp(s.observed)}`;
  return `live. ${freshness(s, now).toLowerCase()}. ${src}`;
}

function scoreLine(s) {
  if (s.phase === 'pre' || s.phase === 'postponed') return `${s.away.code} at ${s.home.code}`;
  const n = (v) => (v == null ? '-' : v);
  return `${s.away.code} ${n(s.away.score)}, ${s.home.code} ${n(s.home.score)}`;
}

function when(s) {
  if (s.phase === 'postponed') return 'postponed';
  if (s.phase === 'pre') return 'not started';
  return [s.period, s.sport === 'baseball' ? null : s.clock].filter(Boolean).join(' ');
}

function situationLine(s) {
  const sit = s.situation;
  if (!sit) return '';
  if (sit.kind === 'ice-hockey') {
    const st = strengthOf(s);
    const strength = st ? [st.head, st.tail].filter(Boolean).join(', ') : '';
    return [strength, `shots ${s.away.code} ${sit.shots.away}, ${s.home.code} ${sit.shots.home}`].filter(Boolean).join(' | ');
  }
  if (sit.kind === 'baseball') {
    const on = ['first', 'second', 'third'].filter((b) => sit.bases[b]);
    const runners = sit.basesKnown === false ? 'runners not restated since the last play' : on.length ? `runner on ${on.join(' and ')}` : 'bases empty';
    return `count ${sit.balls}-${sit.strikes}, ${sit.outs} out | ${runners}`;
  }
  return '';
}

function stamp(ev, sport) {
  if (sport === 'baseball') return ev.wall ? utcTime(ev.wall).replace(' UTC', 'Z') : '';
  return [ev.period, ev.clock].filter(Boolean).join(' ');
}

function oneLine(ctx) {
  const s = ctx.state, last = ctx.newest;
  return [scoreLine(s), when(s), situationLine(s), last ? `last: ${clean(last.text)}` : '', standing(ctx)].filter(Boolean).join(' | ');
}

function rinkArt(ctx) {
  const COLS = 36, ROWS = 7, NET = 3;
  const grid = Array.from({ length: ROWS }, () => Array(COLS).fill(' '));
  for (let r = 0; r < ROWS; r++) { grid[r][13] = '|'; grid[r][22] = '|'; grid[r][18] = r % 2 ? ' ' : ':'; }
  grid[NET][1] = '['; grid[NET][COLS - 2] = ']';
  const put = (e, ch) => {
    const c = Math.min(COLS - 1, Math.max(0, Math.floor(e.at.x * COLS)));
    const r = Math.min(ROWS - 1, Math.max(0, Math.floor(e.at.y * ROWS)));
    grid[r][c] = ch;
  };
  for (const e of ctx.events) {
    if (!e.at || !SHOT.has(e.type)) continue;
    put(e, e.type === 'goal' ? (e.team === 'home' ? 'O' : 'X') : e.team === 'home' ? 'o' : 'x');
  }
  if (ctx.newest && ctx.newest.at) put(ctx.newest, '*');
  const s = ctx.state;
  return [
    ' .' + '-'.repeat(COLS) + '.',
    ...grid.map((row) => ' |' + row.join('') + '|'),
    " '" + '-'.repeat(COLS) + "'",
    ` x ${s.away.code} shot  X ${s.away.code} goal  * newest`,
    ` o ${s.home.code} shot  O ${s.home.code} goal`,
  ];
}

function diamondArt(sit) {
  const b = (on, n) => (sit.basesKnown === false ? '[?]' : on ? `[${n}]` : '[ ]');
  return [
    `        ${b(sit.bases.second, 2)}`,
    `    ${b(sit.bases.third, 3)}     ${b(sit.bases.first, 1)}`,
    '        [H]',
  ];
}

function lineScore(s) {
  const sit = s.situation;
  const n = sit.line.away.length;
  const cell = (v) => String(v == null ? '.' : v).padStart(2);
  const head = '    ' + Array.from({ length: n }, (_, i) => cell(i + 1)).join('') + '   R' + (sit.hits ? '  H' : '');
  const row = (side) => s[side].code.padEnd(4) + sit.line[side].map(cell).join('') + String(s[side].score ?? '-').padStart(4) + (sit.hits ? String(sit.hits[side]).padStart(3) : '');
  return [head, row('away'), row('home')];
}

function terminal(ctx) {
  const s = ctx.state, last = ctx.newest;
  // how far to trust it comes second, before any detail
  const out = [`${scoreLine(s)}    ${when(s)}`, standing(ctx)];
  const sl = situationLine(s);
  if (sl) out.push(sl);
  if (s.sport === 'ice-hockey' && ctx.mode !== 'pre') out.push(...rinkArt(ctx));
  if (s.sport === 'baseball' && s.situation) {
    out.push(...diamondArt(s.situation), ...lineScore(s));
    const p = [...ctx.events].reverse().find((e) => e.type === 'pitch' || e.type === 'in-play');
    if (p) out.push(`last pitch: ${clean(p.text)}${p.wall ? ', thrown ' + utcTime(p.wall) : ''}`);
  }
  if (last) out.push(`last: ${[stamp(last, s.sport), clean(last.text)].filter(Boolean).join(' ')}`);
  return out.join('\n');
}

function markdown(ctx) {
  const s = ctx.state;
  const out = [`## ${clean(s.away.name)} ${s.away.score ?? '-'}, ${clean(s.home.name)} ${s.home.score ?? '-'}`, ''];
  out.push(`_${standing(ctx)} (${s.source.url})_`, '');
  out.push([when(s), situationLine(s)].filter(Boolean).join('. ').replaceAll(' | ', '. ') + '.', '');
  if (s.sport === 'baseball' && s.situation) {
    const sit = s.situation;
    const n = sit.line.away.length;
    out.push('| | ' + Array.from({ length: n }, (_, i) => i + 1).join(' | ') + ' | R |');
    out.push('|---|' + '---|'.repeat(n + 1));
    for (const side of ['away', 'home']) out.push(`| ${s[side].code} | ${sit.line[side].map((v) => (v == null ? ' ' : v)).join(' | ')} | **${s[side].score ?? '-'}** |`);
    out.push('');
  }
  const recent = ctx.events.slice(-6).reverse();
  if (recent.length) {
    out.push('**Latest plays**');
    for (const e of recent) out.push(`- ${[stamp(e, s.sport), clean(e.text)].filter(Boolean).join(' ')}${e.scoring ? ' **(score)**' : ''}`);
  }
  return out.join('\n').trimEnd();
}

export function wireText(format, ctx) {
  if (ctx.mode === 'stale' || ctx.mode === 'down') return 'Current game data is unavailable. Source freshness could not be verified; expired facts are withheld.';
  if (format === 'line') return oneLine(ctx);
  if (format === 'md') return markdown(ctx);
  return terminal(ctx);
}
