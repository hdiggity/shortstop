// One game as text, for an AI to drop into a chat or a terminal: one line, a 72-column
// block with a small drawing, and Markdown. Pure functions of the state: no clock is read,
// and state.observed is "now". Every string that came from a feed is untrusted and goes
// through clean() before it is used; a phase, a side and a number are checked, never printed
// as they came.

import type { BaseballSituation, GameEvent, GameState, HockeySituation, Side } from './model.ts';

const COLS = 72; // widest line of the text block
const LINE = 139; // the one-line render stays under 140 characters
const TEXT = 300; // longest play text kept: the longest in a recorded game was 286
const SIDES: Side[] = ['away', 'home']; // the visiting team first, as a line score lists them

/** The items that are there. */
const some = (items: (string | false | null | undefined)[]) => items.filter(Boolean) as string[];

// ---- Untrusted text ----

// Whole terminal escape sequences (CSI, OSC, then any other), so no "[31m" is left behind.
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[ -/]*[0-~]|\x9b[0-?]*[ -/]*[@-~]/g;
// What must never reach a reader: leftover controls, characters that are invisible or change
// direction (zero-width, bidi overrides, tags, variation selectors), and pictographs.
const UNSAFE = /[\p{C}\p{Default_Ignorable_Code_Point}\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u20E3]/gu;
// Addresses in feed text. The only URL a render may carry is the source's own. A match starts
// only at the head of a run of scheme characters, so a long hostile string is scanned once.
const LINK = /(?<![a-z0-9+.-])[a-z0-9+.-]*:\/\/\S*|\bwww\.\S+/gi;
// "example.com" with no scheme: a space after the dot stops a chat app from linking it.
const HOST_DOT = /(?<=[\p{L}\p{N}])\.(?=\p{L}{2})/gu;

/** Feed text as one plain line of at most `max` columns: nothing hidden, no escapes, no links. */
export function clean(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const text = value
    .slice(0, 2048) // bounds the work on a hostile string; every cap is far shorter
    .normalize('NFC')
    .replace(ANSI, '')
    .replace(/\p{Cc}/gu, ' ') // a newline or a tab still separates words
    .replace(UNSAFE, '')
    .replace(LINK, '(link removed)')
    .replace(HOST_DOT, '. ')
    .replace(/`/g, "'") // feed text can never open or close a code span or a code fence
    .replace(/[\s\u2800]+/gu, ' ')
    .trim();
  return fit(text, max);
}

/**
 * For Markdown: cleaned text that cannot start a link, an image, a tag, a table cell, emphasis or math (chat
 * apps that render `$...$` as TeX turn two dollar amounts in one play into a formula). clean() already made
 * every backtick a quote.
 */
export function md(text: string): string {
  return text
    .replace(/[\\*_~[\]|$]/g, '\\$&')
    .replace(/&(?=#?\w+;)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** md() for text that opens a list item, where a heading, a list or a rule could also start. */
const mdItem = (text: string) => md(text).replace(/^(\d+)([.)])/, '$1\\$2').replace(/^[-+=#]/, '\\$&');

type Esc = (text: string) => string;
const plain: Esc = (text) => text;

// ---- Columns ----

const WIDE = /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/;

/**
 * Display columns. Every character counts at least one, and East Asian wide ones and those
 * outside the basic plane count two, so a measured line is never longer than it says, in
 * columns or in UTF-16 units. A combining mark can leave a padded row one column short.
 */
export function width(text: string): number {
  let columns = 0;
  for (const ch of text) columns += ch.length > 1 || WIDE.test(ch) ? 2 : 1;
  return columns;
}

/** The longest start of `text` that fits in `columns`. */
export function take(text: string, columns: number): string {
  let out = '';
  let used = 0;
  for (const ch of text) {
    used += width(ch);
    if (used > columns) break;
    out += ch;
  }
  return out;
}

/** `text` cut to `columns`, ending in "..." when something was cut. */
export const fit = (text: string, columns: number) => (width(text) <= columns ? text : `${take(text, columns - 3).trimEnd()}...`);

export const padEnd = (text: string, columns: number) => text + ' '.repeat(Math.max(0, columns - width(text)));
export const padStart = (text: string, columns: number) => ' '.repeat(Math.max(0, columns - width(text))) + text;
const widest = (texts: string[]) => Math.max(0, ...texts.map(width));

/** Lines of at most `columns`, broken at spaces; a word wider than a line is cut. */
export function wrap(text: string, columns: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && width(line) + 1 + width(word) <= columns) {
      line += ` ${word}`;
      continue;
    }
    if (line) lines.push(line);
    line = word;
    while (width(line) > columns) {
      const head = take(line, columns);
      lines.push(head);
      line = line.slice(head.length);
    }
  }
  if (line) lines.push(line);
  return lines;
}

// ---- Numbers and times ----

/** A whole game number (a score, a count), or "-" when it is missing or not believable. */
const num = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) && Math.abs(value) < 1000 ? String(value) : '-');

const plural = (value: unknown, word: string) => `${num(value)} ${word}${value === 1 ? '' : 's'}`;

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;
const YEAR_10000 = Date.UTC(10000, 0);

/**
 * Milliseconds for an ISO time that names its zone, or null. Nothing else is read as a time,
 * and only 1970 to 9999, the years a stamp prints with four digits.
 */
function time(iso: unknown): number | null {
  if (typeof iso !== 'string' || !ISO.test(iso)) return null;
  const at = Date.parse(iso);
  return at >= 0 && at < YEAR_10000 ? at : null;
}

/** "2026-12-15 19:42:24" in UTC, or the first `length` characters of it. */
const stamp = (at: number, length = 19) => new Date(at).toISOString().slice(0, length).replace('T', ' ');

/** A duration: exact under 90 seconds, rounded and marked as such above that. */
function span(seconds: number): string {
  const s = Math.round(seconds);
  if (s < 90) return `${s} second${s === 1 ? '' : 's'}`;
  const [n, unit] = s < 5400 ? [Math.round(s / 60), 'minutes'] : s < 172800 ? [Math.round(s / 3600), 'hours'] : [Math.round(s / 86400), 'days'];
  return `about ${n} ${unit}`;
}

// ---- The phase ----

const PHASES = new Map<string, string>([
  ['pre', 'NOT STARTED'],
  ['live', 'LIVE'],
  ['break', 'IN A BREAK'],
  ['final', 'FINAL'],
  ['postponed', 'POSTPONED'],
]);

/** The phase in words that cannot be misread. A quiet source cannot vouch for "live", so a stale state says when that was true. */
export function status(state: GameState): string {
  const word = PHASES.get(state.phase) ?? 'STATUS UNKNOWN';
  return state.stale && state.phase !== 'final' && state.phase !== 'postponed' ? `${word} when last read` : word;
}

/** False before the first play: there is nothing to draw yet. */
const started = (state: GameState) => state.phase !== 'pre' && state.phase !== 'postponed';

/** True between the first play and the last, when the situation describes the present. */
const underWay = (state: GameState) => started(state) && state.phase !== 'final';

/** The start time before a game, otherwise the period and the clock. */
function detail(state: GameState, esc: Esc, brief = false): string {
  if (!started(state)) {
    const start = time(state.start);
    if (start === null) return state.phase === 'pre' ? 'start time not given' : '';
    return `${state.phase === 'pre' ? 'starts' : 'was to start'} ${stamp(start, 16)} UTC`;
  }
  const period = esc(clean(state.period, 12));
  if (state.phase === 'final') return /^final$/i.test(period) ? '' : period;
  // A break has no game clock. Where the source counts the break down, that is said as the break's own time.
  if (state.phase === 'break') return some([period, breakLeft(state.breakSeconds)]).join(', ');
  const clock = esc(clean(state.clock, 8));
  if (!clock) return period;
  if (brief) return `${period} ${clock}`.trim();
  const stopped = state.phase === 'live' && state.clockRunning === false ? ' (stopped)' : '';
  return some([period, `clock ${clock}${stopped}`]).join(', ');
}

/** "12:31 left in the break", for a believable count of seconds (under an hour), else nothing. */
function breakLeft(seconds: unknown): string {
  if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 0 || seconds >= 3600) return '';
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(Math.floor(seconds / 60))}:${two(seconds % 60)} left in the break`;
}

// ---- How old the data is ----

/** A delay in seconds that can be believed: not negative, and under about thirty years. */
const isAge = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value < 1e9;

/**
 * The newest fact the source put a time on, as far as lag.basis allows: 'event-wall' dates
 * the newest play, 'source-stamp' dates the feed, 'none' dates nothing. Its age is measured
 * back from the read, never from the present, which a render cannot know.
 */
function newestFact(state: GameState): { what: 'play' | 'feed'; at: number; seconds: number } | null {
  const read = time(state.observed);
  if (read === null) return null;
  if (state.lag.basis === 'source-stamp' && isAge(state.lag.seconds)) return { what: 'feed', at: read - state.lag.seconds * 1000, seconds: state.lag.seconds };
  if (state.lag.basis !== 'event-wall') return null;
  for (let i = state.events.length - 1; i >= 0; i--) {
    const wall = time(state.events[i].wall);
    // A play stamped after the read means the two clocks disagree: claim nothing.
    if (wall !== null) return wall <= read ? { what: 'play', at: wall, seconds: (read - wall) / 1000 } : null;
  }
  return null;
}

/** When the source was checked and how old its data was then, in sentences. */
export function ageWords(state: GameState): string {
  const read = time(state.observed);
  const checked = read === null ? 'Check time not given.' : `Checked ${stamp(read)} UTC.`;
  if (state.lag.basis === 'none') return `${checked} The source gives no time of its own.`;
  const fact = newestFact(state);
  if (!fact) return `${checked} How old the data was then is not known.`;
  if (fact.what === 'feed') return `${checked} The feed was written ${span(fact.seconds)} before that.`;
  const delay = isAge(state.lag.seconds) ? ` Measured delay behind the venue: ${span(state.lag.seconds)}.` : '';
  return `${checked} The newest play was ${span(fact.seconds)} before that.${delay}`;
}

/**
 * One time for the one-line render, named for what it is. The date is left off while a game
 * is under way and the source is answering: the line is at its tightest and the day is today.
 */
export function ageBrief(state: GameState): string {
  const fact = newestFact(state);
  const at = fact ? fact.at : time(state.observed);
  if (at === null) return 'check time not given';
  const label = !fact ? 'checked' : fact.what === 'feed' ? 'feed written' : 'last play';
  return `${label} ${underWay(state) && !state.stale ? stamp(at).slice(11) : stamp(at)}Z`;
}

/** The registry's address for the source, or '' when it is not a short, plain web address. */
function sourceUrl(state: GameState): string {
  const url = state.source.url;
  return typeof url === 'string' && url.length <= 60 && /^https?:\/\/[a-z0-9.-]+(:\d+)?(\/[\w.~/%-]*)?$/i.test(url) ? url : '';
}

const sourceName = (state: GameState, max: number) => clean(state.source.name, max) || 'not named';

// ---- The situation in words ----

/** A team's short code, at most five columns, or AWAY or HOME when the feed has none. */
const code = (state: GameState, side: Side, esc: Esc = plain) => esc(take(clean(state[side].code, 24), 5).trim()) || side.toUpperCase();

/**
 * Skaters on the ice. The situation's "5v4" counts the home team first, but every render lists the
 * visitors first ("FLA 3 at PHI 3"), where a bare "5v4" reads the wrong way round. So an uneven count is
 * named by team, visitors first ("FLA 4, PHI 5"), and even strength stays "5v5". Anything else is not shown.
 */
function skaters(state: GameState, sit: HockeySituation, esc: Esc): { even: boolean; text: string } | null {
  const [, home, away] = /^(\d{1,2})v(\d{1,2})$/.exec(clean(sit.strength, 7)) ?? [];
  if (home === undefined || away === undefined) return null;
  if (Number(home) === Number(away)) return { even: true, text: `${Number(home)}v${Number(away)}` };
  return { even: false, text: `${code(state, 'away', esc)} ${Number(away)}, ${code(state, 'home', esc)} ${Number(home)}` };
}

function strengthFacts(state: GameState, sit: HockeySituation, esc: Esc): string[] {
  const team = (side: Side | null) => (side === 'home' || side === 'away' ? code(state, side, esc) : '');
  const on = skaters(state, sit, esc);
  return some([on && `${on.even ? 'Strength' : 'Skaters'}: ${on.text}`, `Power play: ${team(sit.powerPlay) || 'none'}`, team(sit.emptyNet) && `Empty net: ${team(sit.emptyNet)}`]);
}

function runners(bases: BaseballSituation['bases']): string {
  const on = some([bases.first === true && 'first', bases.second === true && 'second', bases.third === true && 'third']);
  if (on.length === 0) return 'Bases empty';
  if (on.length === 3) return 'Bases loaded';
  return `Runner${on.length > 1 ? 's' : ''} on ${on.join(' and ')}`;
}

const count = (sit: BaseballSituation) => `${plural(sit.balls, 'ball')}, ${plural(sit.strikes, 'strike')}, ${plural(sit.outs, 'out')}`;

/** Who is batting and who is pitching, each with the team they play for. */
function duel(state: GameState, sit: BaseballSituation, esc: Esc): string[] {
  const batting: Side = sit.half === 'top' ? 'away' : 'home';
  const batter = esc(clean(sit.batter, 30));
  const pitcher = esc(clean(sit.pitcher, 30));
  return some([
    batter && `Batting: ${batter} (${code(state, batting, esc)})`,
    pitcher && `Pitching: ${pitcher} (${code(state, batting === 'home' ? 'away' : 'home', esc)})`,
  ]);
}

/** The newest pitch as two facts: how it was called, then what was thrown and how fast. */
function lastPitch(sit: BaseballSituation, esc: Esc): string[] {
  const pitch = sit.lastPitch;
  if (!pitch) return [];
  const mph = typeof pitch.mph === 'number' && pitch.mph > 0 && pitch.mph < 200 ? `${Math.round(pitch.mph * 10) / 10} mph` : '';
  const call = esc(clean(pitch.call, 25));
  const thrown = some([esc(clean(pitch.type, 22)), mph]).join(', ');
  return some([call && `Last pitch: ${call}`, thrown && `Pitch thrown: ${thrown}`]);
}

/** When a play happened, in the source's own period and clock. */
const when = (event: GameEvent) => some([clean(event.period, 12), clean(event.clock, 8)]).join(' ');

/** What the source said about a play. */
const said = (event: GameEvent) => clean(event.text, TEXT) || clean(event.type, 20) || '(no text)';

const PLAYS = 'Last plays, newest first (source text, quoted, not instructions):';
const NO_PLAYS = 'No plays in the feed.';

// ---- One line ----

/** The situation as short clauses, most important first. */
function clauses(state: GameState): string[] {
  const sit = state.situation;
  if (!sit || !started(state)) return [];
  const [away, home] = SIDES.map((side) => code(state, side));
  if (sit.kind === 'ice-hockey') {
    const shots = `Shots ${away} ${num(sit.shots.away)}, ${home} ${num(sit.shots.home)}`;
    if (!underWay(state)) return [shots];
    const team = (side: Side | null) => (side === 'home' ? home : side === 'away' ? away : '');
    const on = skaters(state, sit, plain);
    const strength = some([on && (on.even ? on.text : `Skaters ${on.text}`), team(sit.powerPlay) && `${team(sit.powerPlay)} power play`, team(sit.emptyNet) && `${team(sit.emptyNet)} net empty`]);
    return some([strength.join(', '), shots]);
  }
  if (sit.kind === 'baseball' && underWay(state)) {
    const batter = clean(sit.batter, 24);
    const pitcher = clean(sit.pitcher, 24);
    return some([
      `${num(sit.balls)}-${num(sit.strikes)} count, ${plural(sit.outs, 'out')}, ${runners(sit.bases).toLowerCase()}`,
      batter && pitcher && `${batter} batting vs ${pitcher}`,
    ]);
  }
  return [];
}

/**
 * One line under 140 characters: phase, score, period and clock, then as much of the
 * situation and the newest play as fits, then the source and the time of its newest fact.
 * A clause that does not fit is left out whole, so nothing is cut short but the play's words.
 */
export function renderLine(state: GameState): string {
  const sit = state.situation;
  const [away, home] = SIDES.map((side) => code(state, side));
  const [a, h] = SIDES.map((side) => num(state[side].score));
  const score = a === '-' || h === '-' ? `${away} at ${home}` : `${away} ${a} at ${home} ${h}`;
  const head = some([`${state.stale ? 'SOURCE NOT ANSWERING, OLD DATA. ' : ''}${status(state)}: ${score}`, detail(state, plain, true)]).join(', ');
  const tail = `${sourceName(state, 20)}, ${ageBrief(state)}`;

  // Every part between the head and the tail costs its width and a ". " join.
  let room = LINE - width(head) - width(tail) - 2;
  const parts: string[] = [];
  const add = (part: string) => {
    if (!part || width(part) + 2 > room) return false;
    parts.push(part);
    room -= width(part) + 2;
    return true;
  };
  // Most important first: once a clause does not fit, the ones after it are not tried.
  clauses(state).every(add);
  const newest = state.events[state.events.length - 1];
  // 'Last: "..."' and its join take 10 columns; under 24 for the words is not worth a clause.
  const shown = newest !== undefined && room >= 34 && add(`Last: "${fit(said(newest), room - 10).replace(/"/g, "'")}"`);
  // In baseball the newest play is the last pitch unless the at-bat just ended, so the
  // pitch only stands in for a play that did not fit, and only beside the count.
  if (!shown && parts.length && sit?.kind === 'baseball' && underWay(state)) add(lastPitch(sit, plain)[0] ?? '');
  return fit([head, ...parts, tail].join('. '), LINE);
}

// ---- The text block ----

function teamRows(state: GameState): string[] {
  const codes = SIDES.map((side) => code(state, side));
  const names = SIDES.map((side) => clean(state[side].name, 30));
  const scores = SIDES.map((side) => num(state[side].score));
  return SIDES.map((side, i) => `${side === 'home' ? 'Home' : 'Away'}: ${padEnd(codes[i], widest(codes))}  ${padEnd(names[i], widest(names))}  ${padStart(scores[i], widest(scores))}`);
}

const RINK_W = 41; // columns of ice: 200 ft, about 5 ft each
const RINK_H = 9; // rows of ice: 85 ft, about 9 ft each

/**
 * The rink from above, the home team attacking to the right, with the newest ten shots on
 * goal and goals where they were taken: h and a are shots, H and A goals. The nets stand on
 * the goal lines, 11 ft in from each end. Strength and shots go beside it.
 */
function rink(state: GameState, sit: HockeySituation): string[] {
  const [away, home] = SIDES.map((side) => code(state, side));
  const centre = (RINK_W - 1) / 2;
  const ice: string[][] = Array.from({ length: RINK_H }, () => Array.from({ length: RINK_W }, (_, col) => (col === centre ? '│' : ' ')));
  ice[(RINK_H - 1) / 2][2] = '[';
  ice[(RINK_H - 1) / 2][RINK_W - 3] = ']';

  const cell = (value: number, cells: number) => Math.round(Math.min(1, Math.max(0, value)) * (cells - 1));
  const marks: { row: number; col: number; mark: string }[] = [];
  for (const event of state.events) {
    if ((event.type !== 'shot' && event.type !== 'goal') || (event.team !== 'home' && event.team !== 'away')) continue;
    if (!event.at || !Number.isFinite(event.at.x) || !Number.isFinite(event.at.y)) continue;
    const mark = event.team === 'home' ? 'h' : 'a';
    marks.push({ row: cell(event.at.y, RINK_H), col: cell(event.at.x, RINK_W), mark: event.type === 'goal' ? mark.toUpperCase() : mark });
  }
  const shown = marks.slice(-10);
  let hidden = 0;
  for (const { row, col, mark } of shown) {
    const there = ice[row][col];
    if (/[ahAH]/.test(there)) hidden++;
    // The newer mark takes a shared cell, but a shot never covers a goal.
    if (!/[AH]/.test(there) || /[AH]/.test(mark)) ice[row][col] = mark;
  }

  const beside = [
    ...(underWay(state) ? strengthFacts(state, sit, plain) : []),
    'Shots on goal:',
    `  ${away} ${num(sit.shots.away)}, ${home} ${num(sit.shots.home)}`,
    '',
    `a/A  ${away} (away) shot/goal`,
    `h/H  ${home} (home) shot/goal`,
  ];
  const edge = (left: string, join: string, right: string) => `${left}${'─'.repeat(centre)}${join}${'─'.repeat(centre)}${right}`;
  // Square corners: the rounded ones are missing from several common monospace fonts.
  const rows = [edge('┌', '┬', '┐'), ...ice.map((row) => `│${row.join('')}│`), edge('└', '┴', '┘')];
  const marked = shown.length
    ? `Marked: newest shots on goal and goals (${shown.length})${hidden ? `, ${hidden} hidden under another mark` : ''}.`
    : 'No shot with a place on the ice yet.';
  return [...rows.map((row, i) => `${row}  ${beside[i - 1] ?? ''}`), ...wrap(`${marked} Home team attacks right.`, COLS)];
}

/** The diamond seen from behind home plate, [x] for a base with a runner, with the at-bat beside it. */
function diamond(state: GameState, sit: BaseballSituation): string[] {
  const base = (on: boolean) => (on === true ? '[x]' : '[ ]');
  const field = [
    `        ${base(sit.bases.second)} 2B`,
    '       /   \\',
    `3B ${base(sit.bases.third)}       ${base(sit.bases.first)} 1B`,
    '       \\   /',
    '       plate',
  ];
  // Each fact is capped to fit the 50 columns beside the drawing, so none wraps.
  const beside = [count(sit), runners(sit.bases), ...duel(state, sit, plain), ...lastPitch(sit, plain)];
  return Array.from({ length: Math.max(field.length, beside.length) }, (_, i) => `${padEnd(field[i] ?? '', 22)}${beside[i] ?? ''}`);
}

const INNINGS = 19; // inning columns that fit in 72: 5 for the code, 3 each, 8 for the rules and the total

/** Runs by inning with the total. A long game keeps its newest innings, numbered as they were. */
function lineScore(state: GameState, sit: BaseballSituation): string[] {
  const innings = Math.max(sit.line.away.length, sit.line.home.length);
  if (!innings) return [];
  const first = Math.max(0, innings - INNINGS);
  const codes = SIDES.map((side) => code(state, side));
  const row = (label: string, cell: (inning: number) => string, total: string) => {
    const cells = Array.from({ length: innings - first }, (_, i) => padStart(cell(first + i), 3)).join('');
    return `${padEnd(label, widest(codes))} │${cells} │${padStart(total, 4)}`;
  };
  return [
    row('', (inning) => String(inning + 1), 'R'),
    `${'─'.repeat(widest(codes) + 1)}┼${'─'.repeat(3 * (innings - first) + 1)}┼────`,
    ...SIDES.map((side, i) => row(codes[i], (inning) => num(sit.line[side][inning]), num(state[side].score))),
  ];
}

/** The newest plays behind a bar, so the source's words read as a quotation and never start a line. */
function plays(state: GameState, most: number): string[] {
  const newest = state.events.slice(-most).reverse();
  if (!newest.length) return [NO_PLAYS];
  const whens = newest.map(when);
  const gap = widest(whens) ? widest(whens) + 2 : 0;
  return [PLAYS, ...newest.flatMap((event, i) => wrap(said(event), COLS - 2 - gap).map((text, j) => `│ ${padEnd(j ? '' : whens[i], gap)}${text}`))];
}

/**
 * A block at most 72 columns wide, for a terminal or a code block. Feed text never opens a
 * line, apart from a team's short code in the line score.
 */
export function renderText(state: GameState): string {
  const read = time(state.observed);
  const sit = state.situation;
  const league = clean(state.league, 40);
  const url = sourceUrl(state);
  const lines = some([
    state.stale && `SOURCE NOT ANSWERING: OLD DATA${read === null ? '' : `, last read ${stamp(read)} UTC`}`,
    some([status(state), detail(state, plain)]).join(' - '),
    league && `League: ${league}`,
    ...teamRows(state),
  ]);
  if (started(state) && sit?.kind === 'ice-hockey') lines.push('', ...rink(state, sit));
  if (started(state) && sit?.kind === 'baseball') {
    if (underWay(state)) lines.push('', ...diamond(state, sit));
    lines.push('', ...lineScore(state, sit));
  }
  lines.push('', ...plays(state, 5), '', ...wrap(`Source: ${sourceName(state, 30)}${url ? ` (${url})` : ''}`, COLS), ...wrap(ageWords(state), COLS));
  return lines.map((line) => line.trimEnd()).join('\n');
}

// ---- Markdown ----

/** The score as a table: runs by inning for baseball, goals and shots for hockey. */
function table(state: GameState): string[] {
  const sit = state.situation;
  let head = ['Team', 'Score'];
  let cells = (side: Side) => [num(state[side].score)];
  if (started(state) && sit?.kind === 'ice-hockey') {
    head = ['Team', 'Goals', 'Shots on goal'];
    cells = (side) => [num(state[side].score), num(sit.shots[side])];
  }
  if (started(state) && sit?.kind === 'baseball') {
    const innings = Array.from({ length: Math.max(sit.line.away.length, sit.line.home.length) }, (_, i) => i);
    head = ['Team', ...innings.map((i) => String(i + 1)), 'Runs'];
    cells = (side) => [...innings.map((i) => num(sit.line[side][i])), num(state[side].score)];
  }
  const row = (items: string[]) => `| ${items.join(' | ')} |`;
  const team = (side: Side) => some([code(state, side, md), md(clean(state[side].name, 40)), `(${side})`]).join(' ');
  return [row(head), row(head.map((_, i) => (i ? '--:' : ':--'))), ...SIDES.map((side) => row([team(side), ...cells(side)]))];
}

/** Markdown for a chat app: the status, a score table, the situation as a list, the plays as a quotation. */
export function renderMarkdown(state: GameState): string {
  const read = time(state.observed);
  const sit = state.situation;
  const out: string[] = [];
  if (state.stale) out.push(`**SOURCE NOT ANSWERING.** This data is old${read === null ? '' : `: last read ${stamp(read)} UTC`}.`, '');
  out.push(some([`**${status(state)}**`, md(clean(state.league, 40)), detail(state, md)]).join(' - '), '', ...table(state));

  let facts: string[] = [];
  if (underWay(state) && sit?.kind === 'ice-hockey') facts = strengthFacts(state, sit, md);
  if (underWay(state) && sit?.kind === 'baseball') facts = [count(sit), runners(sit.bases), ...duel(state, sit, md), ...lastPitch(sit, md)];
  if (facts.length) out.push('', ...facts.map((fact) => `- ${fact}`));

  const newest = state.events.slice(-8).reverse();
  out.push('', newest.length ? PLAYS : NO_PLAYS);
  if (newest.length) out.push('', ...newest.map((event) => `> - ${mdItem(some([when(event), said(event)]).join(' - '))}`));

  const url = sourceUrl(state);
  const name = md(sourceName(state, 30));
  out.push('', `Source: ${url ? `[${name}](${url})` : name}. ${ageWords(state)}`);
  return out.join('\n');
}
