// Three text pictures: a sparkline, bars from zero, and a table that fits its width. Each takes a Picture
// (contracts.ts), a width in columns and a charset, and returns its lines: a title, the drawing and any notes, every line
// at most `columns` wide, and at most 24 lines when narrower than 72 columns. Every outside string goes through slot()
// on its way in, and every number is written here, so nothing a feed sent reaches a line as it came. Drawing goes
// through the kit's Grid, which throws rather than cut. Ported from viz-charts.mjs (sparklines, bars, table).

import type { Picture } from '../mcp/contracts.ts';
import { width, wrap } from '../text.ts';
import type { Charset } from './kit.ts';
import { GLYPHS, Grid, VizError, checkColumns, fitTo, heading, linesFor, plain, slot } from './kit.ts';

type Sparkline = Extract<Picture, { kind: 'sparkline' }>;
type Bars = Extract<Picture, { kind: 'bars' }>;
type Table = Extract<Picture, { kind: 'table' }>;

const GAP = 2;          // spaces between table columns
const MOST_BARS = 15;   // more things than this are a table's job
const FLEX_MIN = 8;     // a text column cut to spare a column keeps at least this many
const CUT_MIN = 4;      // and, when only the kept columns are left, at least this many

// ---- Numbers ----

const finite = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Decimal places for a set of values: as many as the most precise one needs, at most 2, so they line up. */
function decimalsOf(values: readonly number[]): number {
  let most = 0;
  for (const v of values) {
    if (Number.isInteger(v) || Math.abs(v) >= 1e9) continue;
    const text = Math.abs(v).toFixed(2);
    most = Math.max(most, text.endsWith('00') ? 0 : text.endsWith('0') ? 1 : 2);
    if (most === 2) break;
  }
  return most;
}

/** A value as text: fixed decimals, exponent form from a billion up, never "-0". */
function num(value: number, decimals: number): string {
  if (Math.abs(value) >= 1e9) return value.toExponential(2);
  const text = value.toFixed(decimals);
  return /^-0(\.0+)?$/.test(text) ? text.slice(1) : text;
}

/** A unit of up to 4 columns follows each value ("62%", "12 pts"); a longer one is said once, in a note. */
function unitOf(cleaned: string): { inline: string; note: string } {
  if (!cleaned) return { inline: '', note: '' };
  if (width(cleaned) <= 4) return { inline: /^[\p{L}\p{N}]/u.test(cleaned) ? ` ${cleaned}` : cleaned, note: '' };
  return { inline: '', note: cleaned };
}

/** Maps `value` in [lo, hi] to a step from 0 to steps - 1; the middle step when every value is the same. */
function level(value: number, lo: number, hi: number, steps: number): number {
  if (!(hi > lo)) return Math.floor((steps - 1) / 2);
  return Math.max(0, Math.min(steps - 1, Math.round(((value - lo) / (hi - lo)) * (steps - 1))));
}

/** At most `n` points: `values` as they are when they fit, else split into `n` runs, each keeping its last number (a
 *  price's latest). A run with no number is a gap (null). One pass, so a long series costs no more than reading it. */
function lastOf(values: readonly unknown[], n: number): Array<number | null> {
  if (values.length <= n) return values.map(finite);
  const out = new Array<number | null>(n).fill(null);
  for (let i = 0; i < values.length; i++) {
    const v = finite(values[i]);
    if (v !== null) out[Math.min(n - 1, Math.floor((i * n) / values.length))] = v;
  }
  return out;
}

/** Notes as lines of `columns`, each sentence wrapped on lines of its own. */
const noteLines = (sentences: string[], columns: number): string[] => sentences.filter(Boolean).flatMap((s) => wrap(s, columns));

/** Lines into a grid of exactly their count, each from column 0: the grid throws on any line past the right edge. */
function grid(columns: number, rows: Array<Array<{ x: number; text: string }>>): string[] {
  const g = new Grid(columns, rows.length);
  rows.forEach((parts, y) => parts.forEach(({ x, text }) => text && g.put(x, y, text)));
  return g.lines();
}
const at0 = (text: string) => [{ x: 0, text }];

// ---- Sparkline ----

/**
 * One series as one row of heights, the newest value after it, the two ends' labels under it, then the scale: low to
 * high, never from zero unless the low is zero. Unicode draws eight heights in block elements; ASCII four, with `_ . - ^`.
 * More points than columns are split into runs that keep their last value, so the row always ends on the newest.
 */
export function sparkline(p: Sparkline, columns: number, charset: Charset): string[] {
  checkColumns(columns);
  if (!isObject(p)) throw new VizError('no picture');
  const g = GLYPHS[charset];
  const values = list(p.values);
  let lo = Infinity;
  let hi = -Infinity;
  let last: number | null = null;
  const known: number[] = [];
  for (const raw of values) {
    const v = finite(raw);
    if (v === null) continue;
    known.push(v);
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
    last = v;
  }
  if (last === null) throw new VizError('a sparkline needs a value');
  const decimals = decimalsOf(known);
  const unit = unitOf(slot(p.unit, 60, charset));
  const say = (v: number) => `${num(v, decimals)}${unit.inline}`;
  const tail = say(last);
  const room = columns - 1 - width(tail);
  if (room < 4) throw new VizError('a sparkline has no room for its points');

  const points = lastOf(values, room);
  const step = points.length * 2 <= room ? 2 : 1;
  const ramp = [...g.spark];
  const spark = points.map((v) => (v === null ? ' ' : ramp[level(v, lo, hi, ramp.length)]).repeat(step)).join('');

  const half = Math.floor((columns - 1) / 2);
  const from = slot(p.from, half, charset);
  const to = slot(p.to, half, charset);
  const axis = Math.min(columns, Math.max(width(spark), width(from) + 1 + width(to)));

  const notes = noteLines([
    lo === hi ? `Every point ${say(lo)}.` : `Scale ${say(lo)} to ${say(hi)}${lo === 0 ? ', from zero' : ', not from zero'}.`,
    charset === 'ascii' && lo !== hi ? `Marks ${[...new Set(ramp)].join(' ')} run low to high.` : '',
    unit.note ? `Values in ${unit.note}.` : '',
  ], columns);

  return grid(columns, [
    ...heading(p.title, columns, charset).map(at0),
    [{ x: 0, text: spark.trimEnd() }, { x: width(spark) + 1, text: tail }],
    ...(from || to ? [[{ x: 0, text: from }, { x: axis - width(to), text: to }]] : []),
    ...notes.map(at0),
  ]);
}

// ---- Bars ----

/** A bar of `value` against `max` in `room` columns: Unicode to an eighth of a column, ASCII to a whole one. A value
 *  above zero always shows at least the thinnest mark; zero, below zero or missing draws none. */
function barOf(value: number | null, max: number, room: number, charset: Charset): string {
  if (value === null || !(value > 0) || !(max > 0)) return '';
  const g = GLYPHS[charset];
  const eighths = Math.round((Math.min(value, max) / max) * room * 8);
  if (charset === 'ascii') return g.full.repeat(Math.max(1, Math.round(eighths / 8)));
  const part = [...g.eighths];
  const bar = g.full.repeat(Math.floor(eighths / 8)) + (eighths % 8 ? part[(eighths % 8) - 1] : '');
  return bar || part[0];
}

/**
 * Things measured the same way, one row each in the order given: the label, a bar from zero on one scale shared by
 * every row, then the value. At most 15 rows (and fewer when narrow lines run out), with a note saying how many of how
 * many are shown. A missing value says "no data" instead of drawing zero.
 */
export function bars(p: Bars, columns: number, charset: Charset): string[] {
  checkColumns(columns);
  if (!isObject(p)) throw new VizError('no picture');
  const all = list(p.items);
  if (!all.length) throw new VizError('bars need an item');
  const title = heading(p.title, columns, charset);
  const unit = unitOf(slot(p.unit, 60, charset));
  const valueOf = (item: unknown) => finite(isObject(item) ? item.value : null);

  const notesFor = (shown: number) => noteLines([
    shown < all.length ? `First ${shown} of ${all.length} shown.` : '',
    unit.note ? `Values in ${unit.note}.` : '',
    all.slice(0, shown).some((item) => { const v = valueOf(item); return v !== null && v <= 0; }) ? 'Bars start at zero; a value at or below zero has none.' : '',
  ], columns);
  let shown = Math.min(MOST_BARS, all.length);
  while (shown > 1 && title.length + shown + notesFor(shown).length > linesFor(columns)) shown--;
  const notes = notesFor(shown);

  const labelCap = Math.floor(columns / 3);
  const rows = all.slice(0, shown).map((item) => ({ label: slot(isObject(item) ? item.label : '', labelCap, charset), value: valueOf(item) }));
  const decimals = decimalsOf(rows.flatMap((r) => (r.value === null ? [] : [r.value])));
  const text = (v: number | null) => (v === null ? 'no data' : `${num(v, decimals)}${unit.inline}`);
  const labelWidth = Math.max(0, ...rows.map((r) => width(r.label)));
  const start = labelWidth ? labelWidth + 1 : 0;
  const room = columns - start - 1 - Math.max(...rows.map((r) => width(text(r.value))));
  if (room < 4) throw new VizError('bars have no room to draw');
  const max = Math.max(0, ...rows.map((r) => r.value ?? 0));

  return grid(columns, [
    ...title.map(at0),
    ...rows.map((r) => {
      const bar = barOf(r.value, max, room, charset);
      return [{ x: 0, text: r.label }, { x: start, text: bar }, { x: start + (bar ? width(bar) + 1 : 0), text: text(r.value) }];
    }),
    ...notes.map(at0),
  ]);
}

// ---- Table ----

interface Layout { shown: number[]; widths: number[]; dropped: number[] }

/** The widest of the shown columns that `ok` accepts, text (left-aligned) columns only unless `any`; ties go right. */
function widest(shown: number[], widths: number[], ok: (c: number) => boolean, right: (c: number) => boolean, any: boolean): number | null {
  let best: number | null = null;
  for (const c of shown) if ((any || !right(c)) && ok(c) && (best === null || widths[c] >= widths[best])) best = c;
  return best;
}

/**
 * Which columns show and how wide, from the header and cells already slotted. Too wide: cut a text column when that
 * alone fits and leaves it at least 8 columns and 60% of its width (a name cut a little beats a lost column); else drop
 * the last column, never one of the first `keep`; with only those left, cut text columns, then number columns, never
 * below 4. Still too wide: throw, and draw() gives no picture.
 */
function layout(head: string[], cells: string[][], keep: number, right: (c: number) => boolean, columns: number): Layout {
  const widths = head.map((h, c) => cells.reduce((most, row) => Math.max(most, width(row[c])), Math.max(1, width(h))));
  const shown = head.map((_, c) => c);
  const dropped: number[] = [];
  const total = () => shown.reduce((sum, c) => sum + widths[c], 0) + GAP * (shown.length - 1);
  while (total() > columns) {
    const excess = total() - columns;
    const flex = widest(shown, widths, (c) => widths[c] - excess >= Math.max(FLEX_MIN, Math.ceil(widths[c] * 0.6)), right, false);
    if (flex !== null) {
      widths[flex] -= excess;
      break;
    }
    if (shown.length > keep) {
      dropped.unshift(shown.pop() ?? 0);
      continue;
    }
    const give = widest(shown, widths, (c) => widths[c] > CUT_MIN, right, false) ?? widest(shown, widths, (c) => widths[c] > CUT_MIN, right, true);
    if (give === null) throw new VizError(`a table of ${shown.length} kept columns does not fit ${columns}`);
    widths[give] -= Math.min(excess, widths[give] - CUT_MIN);
  }
  return { shown, widths, dropped };
}

/** The note naming the columns left off: the first three by name, each at most 16 columns, then how many more. Under 100
 *  characters, so it never crowds out the rows. */
function droppedNote(head: string[], dropped: number[], columns: number): string {
  if (!dropped.length) return '';
  const names = dropped.slice(0, 3).map((c) => fitTo(head[c], 16) || `column ${c + 1}`);
  const more = dropped.length - names.length;
  return `Not shown at ${columns} columns: ${names.join(', ')}${more ? ` and ${more} more` : ''}.`;
}

/**
 * Rows and columns that fit `columns`: a header, a rule under it, then the rows in the order given, columns two spaces
 * apart, each column aligned as `align` says (left unless 'right'). Columns past what fits drop from the right, never
 * one of the first `keep`, and a note names them; rows past what fits (24 lines in all when narrow) are left off, and a
 * note says how many of how many show. Numbers are never cut while a text column can give. Each cell is read once, and
 * only the rows that can show are read at all.
 */
export function table(p: Table, columns: number, charset: Charset): string[] {
  checkColumns(columns);
  if (!isObject(p)) throw new VizError('no picture');
  const g = GLYPHS[charset];
  const header = list(p.header);
  if (!header.length) throw new VizError('a table needs a header');
  const rows = list(p.rows).filter(Array.isArray);
  const n = Math.min(header.length, Math.floor((columns + GAP) / (1 + GAP)));  // more can never fit
  const keep = Math.min(n, Math.max(1, Number.isInteger(p.keep) ? p.keep : 1));
  const align = list(p.align);
  const right = (c: number) => align[c] === 'right';
  const title = heading(p.title, columns, charset);
  const most = linesFor(columns);

  let shown = Math.min(rows.length, Math.max(0, most - title.length - 2));
  const head = header.slice(0, n).map((h) => slot(h, columns, charset));
  const cells = rows.slice(0, shown).map((row) => head.map((_, c) => slot(row[c], columns, charset)));
  for (;;) {
    const fitIn = layout(head, cells.slice(0, shown), keep, right, columns);
    const notes = noteLines([
      droppedNote(head, fitIn.dropped, columns),
      shown < rows.length ? `First ${shown} of ${rows.length} rows.` : '',
    ], columns);
    const over = title.length + 2 + shown + notes.length - most;
    if (over > 0 && shown > 0) {
      shown = Math.max(0, shown - over);
      continue;
    }
    const { widths } = fitIn;
    const starts: number[] = [];
    let x = 0;
    for (const c of fitIn.shown) {
      starts.push(x);
      x += widths[c] + GAP;
    }
    const line = (texts: string[]) => fitIn.shown.map((c, i) => {
      const text = fitTo(texts[c], widths[c]);
      return { x: right(c) ? starts[i] + widths[c] - width(text) : starts[i], text };
    });
    return grid(columns, [
      ...title.map(at0),
      line(head),
      fitIn.shown.map((c, i) => ({ x: starts[i], text: g.h.repeat(widths[c]) })),
      ...cells.slice(0, shown).map(line),
      ...notes.map(at0),
    ]);
  }
}

// ---- Any picture ----

/** The picture's lines, or a VizError: what draw() calls once decide() has said yes. */
export function render(picture: Picture, columns: number, charset: Charset): string[] {
  switch (isObject(picture) ? picture.kind : null) {
    case 'sparkline': return sparkline(picture as Sparkline, columns, charset);
    case 'bars': return bars(picture as Bars, columns, charset);
    case 'table': return table(picture as Table, columns, charset);
    default: throw new VizError('no such picture');
  }
}

/** How much a picture holds, as decide() counts: a series' numbers, the things compared that have a value, a table's
 *  rows. 0 means there is nothing to draw. */
export function size(picture: Picture): number {
  if (!isObject(picture)) return 0;
  switch (picture.kind) {
    case 'sparkline': return list(picture.values).filter((v) => finite(v) !== null).length;
    case 'bars': return list(picture.items).filter((item) => isObject(item) && finite(item.value) !== null).length;
    case 'table': return list(picture.header).length ? list(picture.rows).filter(Array.isArray).length : 0;
    default: return 0;
  }
}

/** Joins `count` parts into a words line, stopping once it is past what a words line can hold (words() cuts it to 139).
 *  Reads only the parts it uses, so a picture of 100,000 things costs what its first few do. */
function upTo(count: number, part: (i: number) => string, first: string, sep: string): string {
  let text = first;
  for (let i = 0; i < count && text.length <= 240; i++) text += (i ? sep : '') + part(i);
  return text;
}

/**
 * What a picture says, in words, before words() cleans, escapes and cuts it: the title, then the numbers a reader of
 * the picture would take from it. Read from the picture itself, so it is the same at every width and in either charset.
 */
export function wordsOf(picture: Picture): string {
  if (!isObject(picture)) return '';
  const title = (fallback: string) => plain(picture.title, 80) || fallback;
  if (picture.kind === 'sparkline') {
    const known = list(picture.values).map(finite).filter((v): v is number => v !== null);
    if (!known.length) return title('A series');
    const d = decimalsOf(known);
    const unit = unitOf(plain(picture.unit, 40));
    const say = (v: number) => `${num(v, d)}${unit.inline}`;
    const from = plain(picture.from, 30);
    const to = plain(picture.to, 30);
    const span = from && to ? ` from ${from} to ${to}` : '';
    const lo = known.reduce((a, b) => Math.min(a, b));
    const hi = known.reduce((a, b) => Math.max(a, b));
    return `${title('A series')}: ${known.length} points${span}; first ${say(known[0])}, low ${say(lo)}, high ${say(hi)}, last ${say(known[known.length - 1])}${unit.note ? ` (${unit.note})` : ''}.`;
  }
  if (picture.kind === 'bars') {
    const items = list(picture.items);
    const values = items.map((item) => finite(isObject(item) ? item.value : null)).filter((v): v is number => v !== null);
    const d = decimalsOf(values);
    const unit = unitOf(plain(picture.unit, 40));
    const part = (i: number) => {
      const item = items[i];
      const v = finite(isObject(item) ? item.value : null);
      return `${plain(isObject(item) ? item.label : '', 30) || '-'} ${v === null ? 'no data' : `${num(v, d)}${unit.inline}`}`;
    };
    return `${upTo(items.length, part, `${title('Bars')}: `, ', ')}${unit.note ? ` (${unit.note})` : ''}.`;
  }
  if (picture.kind === 'table') {
    const header = list(picture.header).map((h) => plain(h, 20));
    const rows = list(picture.rows).filter(Array.isArray);
    const part = (i: number) => {
      const row = rows[i];
      const cells = header.map((h, c) => ({ h, v: plain(row[c], 30) }));
      const rest = cells.slice(1).filter((x) => x.v).map((x) => (x.h ? `${x.h} ${x.v}` : x.v)).join(', ');
      return `${cells[0]?.v || '-'}${rest ? `: ${rest}` : ''}`;
    };
    return `${upTo(rows.length, part, `${title('A table')}, ${rows.length} ${rows.length === 1 ? 'row' : 'rows'}: `, '; ')}.`;
  }
  return '';
}
