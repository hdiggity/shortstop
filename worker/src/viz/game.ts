// worker/src/viz/game.ts
// The narrow game form (E4): the scoreboard and its field (a rink with the newest shots and goals, or a diamond with
// the runners, the count and the at-bat) in at most 34 columns and 24 lines of printable ASCII, for a code block on a
// phone. Every feed string goes through Part A's clean(), then is folded to ASCII and fitted to its slot; a line that
// would still break those bounds throws, so a layout bug fails a test instead of reaching an answer.

import { NARROW } from '../mcp/contracts.ts';
import type { BaseballSituation, GameState, HockeySituation, Side } from '../model.ts';
import { clean, fit, padEnd, padStart, status, take, width, wrap } from '../text.ts';

/** Lines: about 460 px at 14 px with a 1.35 line height, less than a phone screen. */
export const NARROW_LINES = 24;

const SIDES: Side[] = ['away', 'home']; // the visiting team first, as the score and a line score list them
const PRINTABLE = /^[\x20-\x7e]*$/;
const some = (items: Array<string | false | null | undefined>) => items.filter(Boolean) as string[];

// ---- Slots ----

// Letters that keep their meaning in ASCII but do not decompose, and punctuation a feed uses.
const FOLD = new Map<string, string>([
  ['ß', 'ss'], ['æ', 'ae'], ['Æ', 'AE'], ['œ', 'oe'], ['Œ', 'OE'], ['ø', 'o'], ['Ø', 'O'], ['ł', 'l'], ['Ł', 'L'],
  ['đ', 'd'], ['Đ', 'D'], ['ð', 'd'], ['Ð', 'D'], ['þ', 'th'], ['Þ', 'Th'], ['ı', 'i'], ['ħ', 'h'], ['Ħ', 'H'],
  ['ŋ', 'n'], ['Ŋ', 'N'], ['ſ', 's'], ['‘', "'"], ['’', "'"], ['‚', "'"], ['‛', "'"], ['′', "'"], ['´', "'"],
  ['“', '"'], ['”', '"'], ['„', '"'], ['‟', '"'], ['″', '"'], ['«', '"'], ['»', '"'], ['‐', '-'], ['‑', '-'],
  ['‒', '-'], ['–', '-'], ['—', '-'], ['―', '-'], ['−', '-'], ['⁄', '/'], ['…', '...'], ['•', '*'], ['·', '.'],
  ['×', 'x'], ['°', ' deg'], ['№', 'No.'],
]);

/** `text` in printable ASCII: accents dropped, known letters spelled out, anything else one "?" per run. */
function ascii(text: string): string {
  let out = '';
  for (const ch of text.normalize('NFKD')) {
    if (PRINTABLE.test(ch)) out += ch;
    else if (/\p{M}/u.test(ch)) continue;
    else out += FOLD.get(ch) ?? (/\s/u.test(ch) ? ' ' : '?');
  }
  return out.replace(/\?{2,}/g, '?').replace(/ {2,}/g, ' ').trim();
}

/** A caller string for one slot: Part A's clean rules, then ASCII, then at most `max` columns ("..." when cut). */
export function slot(value: unknown, max: number): string {
  const text = clean(value, 2048);
  // Only the head can show: folding more than a few times the slot is work for nothing (a hostile 2,048 characters
  // in every slot cost about 1.8 ms a render on the build box before this bound).
  const bound = max * 3 + 24;
  return fit(text.length > bound ? `${ascii(text.slice(0, bound))}...` : ascii(text), max);
}

// ---- Numbers and times (as text.ts prints them) ----

const num = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) && Math.abs(value) < 1000 ? String(value) : '-');
const plural = (value: unknown, word: string) => `${num(value)} ${word}${value === 1 ? '' : 's'}`;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;

/** Milliseconds for an ISO time that names its zone, in 1970 to 9999, or null. */
function time(iso: unknown): number | null {
  if (typeof iso !== 'string' || !ISO.test(iso)) return null;
  const at = Date.parse(iso);
  return at >= 0 && at < Date.UTC(10000, 0) ? at : null;
}

/** "2026-12-15 19:42" in UTC. */
const stamp = (at: number) => new Date(at).toISOString().slice(0, 16).replace('T', ' ');

/** "2026-12-15 19:00 EST" in an IANA zone, or null when the zone is not one. */
function local(at: number, zone: string): string | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
    }).formatToParts(at);
    const part = (type: string) => parts.find((one) => one.type === type)?.value ?? '';
    const text = ascii(`${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')} ${part('timeZoneName')}`);
    return /^\d{4}-\d\d-\d\d \d\d:\d\d \S+$/.test(text) ? text : null;
  } catch {
    return null; // not a zone Intl knows: the start prints in UTC
  }
}

// ---- The scoreboard ----

const started = (state: GameState) => state.phase !== 'pre' && state.phase !== 'postponed';
const underWay = (state: GameState) => started(state) && state.phase !== 'final';

/** A team's short code, at most five columns and never cut with "...", or AWAY or HOME when the feed has none. */
function code(state: GameState, side: Side): string {
  const text = take(slot(state[side]?.code, 24), 5).trim();
  return /[A-Za-z0-9]/.test(text) ? text : side.toUpperCase();
}

function breakLeft(seconds: unknown): string {
  if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 0 || seconds >= 3600) return '';
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(Math.floor(seconds / 60))}:${two(seconds % 60)} left in the break`;
}

/** The start with its date before a game (in `zone` when it is one and the line fits), else the period and the clock. */
function detail(state: GameState, zone: string | undefined): string {
  if (!started(state)) {
    const start = time(state.start);
    if (start === null) return state.phase === 'pre' ? 'Start time not given' : '';
    const word = state.phase === 'pre' ? 'Starts' : 'Was to start';
    const there = zone ? local(start, zone) : null;
    return there && width(`${word} ${there}`) <= NARROW ? `${word} ${there}` : `${word} ${stamp(start)} UTC`;
  }
  const period = slot(state.period, 12);
  if (state.phase === 'final') return /^final$/i.test(period) ? '' : period;
  if (state.phase === 'break') return some([period, breakLeft(state.breakSeconds)]).join(', ');
  const clock = slot(state.clock, 8);
  if (!clock) return period;
  const stopped = state.phase === 'live' && state.clockRunning === false ? ' (stopped)' : '';
  return some([period, `clock ${clock}${stopped}`]).join(', ');
}

/** The phase and the detail on one line when they fit, else on two; old data says so first. */
function head(state: GameState, zone: string | undefined): string[] {
  const parts = some([status(state), detail(state, zone)]);
  const one = parts.join('  ');
  return [...(state.stale ? ['OLD DATA: source not answering'] : []), ...(width(one) <= NARROW ? [one] : parts.map((p) => fit(p, NARROW)))];
}

/** Code, score, name: the score sits next to the code, so a block cut at the right edge loses only the name. */
function teams(state: GameState): string[] {
  const codes = SIDES.map((side) => code(state, side));
  const scores = SIDES.map((side) => num(state[side]?.score));
  const noScore = !started(state) && scores.every((score) => score === '-');
  const codeWidth = Math.max(...codes.map(width));
  const scoreWidth = Math.max(...scores.map(width));
  return SIDES.map((side, i) => {
    const left = `${padEnd(codes[i], codeWidth)}  ${noScore ? '' : `${padStart(scores[i], scoreWidth)}  `}`;
    return `${left}${slot(state[side]?.name, NARROW - width(left))}`.trimEnd();
  });
}

// ---- The field ----

const RINK_W = 31; // columns of ice: 200 ft, about 6.5 ft each
const RINK_H = 5; // rows of ice: 85 ft, about 17 ft each (a row is about twice as tall as a column is wide)
const RINK_MARKS = 8; // newest shots on goal and goals shown

/** The rink from above, the home team attacking right, the newest shots (a, h) and goals (A, H) where taken. */
function rink(state: GameState, sit: HockeySituation): string[] {
  const [away, home] = SIDES.map((side) => code(state, side));
  const centre = (RINK_W - 1) / 2;
  const ice: string[][] = Array.from({ length: RINK_H }, () => Array.from({ length: RINK_W }, (_, col) => (col === centre ? '|' : ' ')));
  ice[(RINK_H - 1) / 2][2] = '[';
  ice[(RINK_H - 1) / 2][RINK_W - 3] = ']';
  const cell = (value: number, cells: number) => Math.round(Math.min(1, Math.max(0, value)) * (cells - 1));
  const marks: Array<{ row: number; col: number; mark: string }> = [];
  for (const event of state.events ?? []) {
    if ((event.type !== 'shot' && event.type !== 'goal') || (event.team !== 'home' && event.team !== 'away')) continue;
    if (!event.at || !Number.isFinite(event.at.x) || !Number.isFinite(event.at.y)) continue;
    const mark = event.team === 'home' ? 'h' : 'a';
    marks.push({ row: cell(event.at.y, RINK_H), col: cell(event.at.x, RINK_W), mark: event.type === 'goal' ? mark.toUpperCase() : mark });
  }
  const shown = marks.slice(-RINK_MARKS);
  let hidden = 0;
  for (const { row, col, mark } of shown) {
    // The newer mark takes a shared cell, but a shot never covers a goal; a mark on a net is hidden.
    const there = ice[row][col];
    if (/[ahAH[\]]/.test(there)) hidden++;
    if (there === '[' || there === ']') continue;
    if (!/[AH]/.test(there) || /[AH]/.test(mark)) ice[row][col] = mark;
  }
  // The top edge says which way each team attacks: the away team to the left, the home team to the right.
  const left = `<- ${away} `;
  const right = ` ${home} ->`;
  const shots = (sit.shots ?? {}) as Partial<Record<Side, unknown>>;
  return [
    `+${left}${'-'.repeat(Math.max(0, centre - width(left)))}+${'-'.repeat(Math.max(0, centre - width(right)))}${right}+`,
    ...ice.map((row) => `|${row.join('')}|`),
    `+${'-'.repeat(centre)}+${'-'.repeat(centre)}+`,
    fit(`a/A ${away} shot/goal, ${num(shots.away)} on goal`, NARROW),
    fit(`h/H ${home} shot/goal, ${num(shots.home)} on goal`, NARROW),
    shown.length ? `Newest ${shown.length} marked${hidden ? `, ${hidden} hidden` : ''}` : 'No shot placed on the ice yet',
  ];
}

/** Skaters named by team, visitors first ("FLA 4, PHI 5"): the source's "5v4" counts the home team first. */
function strength(state: GameState, sit: HockeySituation): string[] {
  const [away, home] = SIDES.map((side) => code(state, side));
  const team = (side: unknown) => (side === 'home' ? home : side === 'away' ? away : '');
  const [, h, a] = /^(\d{1,2})v(\d{1,2})$/.exec(clean(sit.strength, 7)) ?? [];
  const on = h === undefined || a === undefined ? '' : Number(h) === Number(a) ? `Strength: ${Number(h)}v${Number(a)}` : `Skaters: ${away} ${Number(a)}, ${home} ${Number(h)}`;
  const extra = some([team(sit.powerPlay) && `Power play: ${team(sit.powerPlay)}`, team(sit.emptyNet) && `Empty net: ${team(sit.emptyNet)}`]);
  // A power play and an empty net at once share a line when they fit, so the block keeps its last play.
  const joined = extra.join('. ');
  return some([on, ...(extra.length > 1 && width(joined) <= NARROW ? [joined] : extra)]).map((line) => fit(line, NARROW));
}

/** The diamond from behind home plate, [x] for a runner, the count beside it. */
function diamond(sit: BaseballSituation): string[] {
  const bases = (sit.bases ?? {}) as Partial<BaseballSituation['bases']>;
  const base = (on: unknown) => (on === true ? '[x]' : '[ ]');
  const field = [
    `        ${base(bases.second)} 2B`,
    '       /   \\',
    `3B ${base(bases.third)}       ${base(bases.first)} 1B`,
    '       \\   /',
    '       plate',
  ];
  const beside = [plural(sit.balls, 'ball'), plural(sit.strikes, 'strike'), plural(sit.outs, 'out')];
  return field.map((line, i) => `${padEnd(line, 22)}${beside[i] ?? ''}`.trimEnd());
}

function atBat(sit: BaseballSituation): string[] {
  const batter = slot(sit.batter, NARROW);
  const pitcher = slot(sit.pitcher, NARROW);
  return some([batter && fit(`Batting: ${batter}`, NARROW), pitcher && fit(`Pitching: ${pitcher}`, NARROW)]);
}

/** Runs by inning with the total; the oldest innings go first when they do not fit. */
function innings(state: GameState, sit: BaseballSituation): string[] {
  const line = (sit.line ?? {}) as Partial<BaseballSituation['line']>;
  const runs = (side: Side) => (Array.isArray(line[side]) ? (line[side] as unknown[]) : []);
  const count = Math.min(99, Math.max(runs('home').length, runs('away').length));
  if (!count) return [];
  const codes = SIDES.map((side) => code(state, side));
  const label = Math.max(...codes.map(width)); // each inning cell is 3 wide, so a code still has 2 spaces after it
  const most = Math.floor((NARROW - label - 4) / 3); // nine innings fit beside a 3-letter code
  const first = Math.max(0, count - most);
  const row = (name: string, cell: (i: number) => string, total: string) =>
    `${padEnd(name, label)}${Array.from({ length: count - first }, (_, i) => padStart(cell(first + i), 3)).join('')}${padStart(total, 4)}`;
  return [row('', (i) => String(i + 1), 'R'), ...SIDES.map((side, s) => row(codes[s], (i) => num(runs(side)[i]), num(state[side]?.score)))];
}

/** The newest play in the source's words, on at most `most` lines; a cut ends in "...". */
function lastPlay(state: GameState, most: number): string[] {
  const last = state.events?.[state.events.length - 1];
  const said = last ? slot(last.text, 300) : '';
  if (!said) return [];
  const lines = wrap(`Last: ${said}`, NARROW);
  if (lines.length <= most) return lines;
  return [...lines.slice(0, most - 1), fit(`${lines[most - 1]} ...`, NARROW)];
}

// ---- The footer ----

/** When the source was checked, or the time of its newest play or feed stamp, named for what it is (as text.ts). */
function when(state: GameState): string {
  const read = time(state.observed);
  if (read === null) return 'Check time not given';
  let label = 'Checked';
  let at = read;
  const lag = state.lag;
  if (lag?.basis === 'source-stamp' && typeof lag.seconds === 'number' && lag.seconds >= 0 && lag.seconds < 1e9) {
    label = 'Feed written';
    at = read - lag.seconds * 1000;
  } else if (lag?.basis === 'event-wall') {
    const events = state.events ?? [];
    for (let i = events.length - 1; i >= 0; i--) {
      const wall = time(events[i].wall);
      if (wall !== null) {
        if (wall <= read) [label, at] = ['Last play', wall];
        break;
      }
    }
  }
  // While a game is under way and the source answers, the day is today: the time alone, as the line form does.
  return `${label} ${underWay(state) && !state.stale ? stamp(at).slice(11) : stamp(at)} UTC`;
}

/** The source and its time on one line when they fit, else on two. */
function footer(state: GameState): string[] {
  const source = slot(state.source?.name, 24) || 'not named';
  const at = when(state);
  const one = `${source}, ${at.replace(/^\w/, (c) => c.toLowerCase())}`;
  return width(one) <= NARROW ? [one] : [fit(`Source: ${source}`, NARROW), at];
}

// ---- The block ----

/** Lines with a blank line between sections. */
const stack = (sections: string[][]) => sections.filter((lines) => lines.length).flatMap((lines, i) => (i ? ['', ...lines] : lines));

/**
 * The game in at most 34 columns and 24 lines, every character printable ASCII. `timezone` (IANA) prints the start of
 * a game not yet started in that zone; the source's times stay in UTC, as every other render prints them.
 */
export function renderNarrow(state: GameState, timezone?: string): string[] {
  const sit = state.situation;
  const top = [...head(state, timezone), ...teams(state)];
  let field: string[] = [];
  let lineScore: string[] = [];
  let now: string[] = [];
  if (started(state) && sit?.kind === 'ice-hockey') {
    field = rink(state, sit);
    if (underWay(state)) now = strength(state, sit);
  }
  if (started(state) && sit?.kind === 'baseball') {
    if (underWay(state)) field = diamond(sit);
    lineScore = innings(state, sit);
    if (underWay(state)) now = atBat(sit);
  }
  const bottom = footer(state);
  // Fitted to 24 lines: the last play shrinks to one line, then it goes, then the at-bat or strength, then the
  // line score. The scoreboard, the field and the source always stay.
  const tries = [
    [top, field, lineScore, now, lastPlay(state, 2), bottom],
    [top, field, lineScore, now, lastPlay(state, 1), bottom],
    [top, field, lineScore, now, bottom],
    [top, field, lineScore, bottom],
    [top, field, bottom],
  ];
  const lines = (tries.map(stack).find((one) => one.length <= NARROW_LINES) ?? stack(tries[tries.length - 1])).map((line) => line.trimEnd());
  for (const line of lines) {
    if (width(line) > NARROW || !PRINTABLE.test(line)) throw new Error(`renderNarrow: a line breaks the 34-column ASCII grid: ${JSON.stringify(line)}`);
  }
  if (lines.length > NARROW_LINES) throw new Error(`renderNarrow: ${lines.length} lines, more than ${NARROW_LINES}`);
  return lines;
}
