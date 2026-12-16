// What every text picture shares: the two glyph sets, a grid of cells that refuses to draw past its edges, slot() for
// every outside string on its way into a picture, words() for the one line that says a picture in words, and check(),
// the last look at a picture's lines before they leave. Pure functions: no clock, no randomness, no I/O.
// Ported from the viz brief's prototype (viz-kit.mjs), with its review's two faults fixed: every slot is cleaned, and
// the grid throws where the prototype dropped whatever passed its edge.

import { WIDE } from '../mcp/contracts.ts';
import { clean, fit, md, take, width, wrap } from '../text.ts';

export type Charset = 'unicode' | 'ascii';

/** A picture that cannot be drawn as asked. draw() turns it into no picture, and the answer goes on without one.
 *  Its message holds numbers and fixed words only, never outside text, so it can be logged. */
export class VizError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VizError';
  }
}

// ---- Glyphs ----

/**
 * The characters a picture draws itself. Each Unicode one is a box or block element, or the middle dot, one column
 * wide in SF Mono, Menlo and ui-monospace (measured for the viz brief), with no emoji property. Braille is not here on
 * purpose: it measured 1.1 columns in those fonts and is in none of the phone fonts tested. The ASCII set is printable
 * ASCII only. `spark` and `eighths` are ramps, read one character a step.
 */
export const GLYPHS: { ascii: Record<string, string>; unicode: Record<string, string> } = Object.freeze({
  unicode: Object.freeze({
    // square corners, not rounded: five common monospace fonts have no rounded ones
    h: '─', v: '│', tl: '┌', tr: '┐', bl: '└', br: '┘',
    cross: '┼', teeDown: '┬', teeUp: '┴', teeRight: '├', teeLeft: '┤',
    dot: '·',
    spark: '▁▂▃▄▅▆▇█',     // eight heights, low to high
    eighths: '▏▎▍▌▋▊▉',     // the end of a bar, 1/8 to 7/8 of a cell
    full: '█',
  }),
  ascii: Object.freeze({
    h: '-', v: '|', tl: '.', tr: '.', bl: "'", br: "'",
    cross: '+', teeDown: '+', teeUp: '+', teeRight: '+', teeLeft: '+',
    dot: '.',
    spark: '__..--^^',      // ASCII has four heights; each serves two of the eight steps
    eighths: '',            // no partial cells: an ASCII bar rounds to whole columns
    full: '#',
  }),
});

/** Every character a renderer may draw itself, by charset: what the tests hold pictures to. */
export const ALLOWED: { ascii: ReadonlySet<string>; unicode: ReadonlySet<string> } = Object.freeze({
  ascii: new Set(Object.values(GLYPHS.ascii).join('')),
  unicode: new Set(Object.values(GLYPHS.unicode).join('')),
});

// ---- Sizes ----

/** The narrowest and widest a picture is drawn. chooseForm gives 34 (narrow) or 72 (wide). */
export const MIN_COLUMNS = 20;
export const MAX_COLUMNS = 200;
/** Narrow pictures are at most 24 lines (PLAN E4). Wide ones at most 48: a 32-team table with its title, header and
 *  notes fits. */
export const NARROW_LINES = 24;
export const WIDE_LINES = 48;
export const linesFor = (columns: number): number => (columns < WIDE ? NARROW_LINES : WIDE_LINES);

/** Throws unless `columns` is a width a picture can be drawn at. */
export function checkColumns(columns: number): void {
  if (!Number.isInteger(columns) || columns < MIN_COLUMNS || columns > MAX_COLUMNS) {
    throw new VizError(`a picture is drawn at ${MIN_COLUMNS} to ${MAX_COLUMNS} columns`);
  }
}

// ---- The grid ----

/** What never goes into a cell: controls, format and invisible characters, unassigned and private code points,
 *  line breaks and pictographs. slot() removes all of them, so meeting one here means a string skipped slot(). */
const NO_CELL = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u{20E3}]/u;

/**
 * Rows of one-column cells. A character two columns wide fills its cell and leaves the next one empty (''), so a
 * row's width is always its cell count. put() throws, never cuts or wraps, when text would land past an edge: a
 * layout bug fails a test instead of shipping a cut picture.
 */
export class Grid {
  readonly columns: number;
  readonly rows: number;
  #cells: string[][];

  constructor(columns: number, rows: number) {
    if (!Number.isInteger(columns) || columns < 1 || columns > MAX_COLUMNS) throw new VizError(`a grid is 1 to ${MAX_COLUMNS} columns wide`);
    if (!Number.isInteger(rows) || rows < 0 || rows > 1000) throw new VizError('a grid is 0 to 1000 rows tall');
    this.columns = columns;
    this.rows = rows;
    this.#cells = Array.from({ length: rows }, () => new Array<string>(columns).fill(' '));
  }

  /** Writes `text` from column `x` of row `y` (both from 0). Throws when any of it would land past an edge, and when it
   *  holds a character that has no place in a picture. */
  put(x: number, y: number, text: string): void {
    if (!Number.isInteger(x) || !Number.isInteger(y)) throw new VizError('Grid.put takes whole-number positions');
    if (y < 0 || y >= this.rows) throw new VizError(`Grid.put: row ${y} is past the edge of a ${this.rows}-row grid`);
    if (x < 0) throw new VizError(`Grid.put: column ${x} is past the left edge`);
    if (typeof text !== 'string') throw new VizError('Grid.put takes text');
    if (NO_CELL.test(text)) throw new VizError('Grid.put: the text holds a control, invisible or pictograph character');
    const columns = width(text);
    if (x + columns > this.columns) {
      throw new VizError(`Grid.put: ${columns} columns from column ${x} pass the right edge at ${this.columns}`);
    }
    const row = this.#cells[y];
    let at = x;
    for (const ch of text) {
      const w = width(ch);
      for (let i = 0; i < w; i++) this.#free(row, at + i);
      row[at] = ch;
      if (w === 2) row[at + 1] = '';
      at += w;
    }
  }

  /** A cell about to be written: when it holds half of a two-column character, the other half becomes a space. */
  #free(row: string[], at: number): void {
    if (row[at] === '') row[at - 1] = ' ';
    else if (width(row[at]) === 2) row[at + 1] = ' ';
  }

  /** The rows as lines, each trimmed on the right. */
  lines(): string[] {
    return this.#cells.map((row) => row.join('').trimEnd());
  }
}

// ---- Outside text ----

const SLOT_INPUT = 256;    // code units read from an outside string for a slot: more than any slot shows
const WORDS_INPUT = 2048;  // and for a words line, as clean() reads
const LONG = 4096;         // clean()'s cut, set past what it reads, so only the slot's own width cuts
const BRAILLE = /[\u{2800}-\u{28FF}]/gu;
const MARK_RUN = /(\p{M}{2})\p{M}+/gu;
const MARK = /\p{M}/u;
// Letters a picture never shows: right-to-left scripts (they reorder the columns around them on screen, with no
// control character needed) and the conjoining Hangul vowels and finals (zero width once joined).
const ODD = /[\u{0590}-\u{08FF}\u{1160}-\u{11FF}\u{FB1D}-\u{FDFF}\u{FE70}-\u{FEFF}]/u;

/**
 * An outside value as one clean line: a string, or a finite number written out; anything else is empty. NFKC comes
 * first, so a full-width link or backtick meets clean() as the plain one does; then Part A's clean() (text.ts); braille
 * goes; a run of combining marks stops at two.
 */
function scrub(value: unknown, cap: number): string {
  const raw = typeof value === 'string' ? value : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
  return clean(raw.slice(0, cap).normalize('NFKC').replace(BRAILLE, ' ').replace(MARK_RUN, '$1'), LONG);
}

/** For a Unicode picture: every character one column and left to right. Wide (East Asian or astral) and
 *  right-to-left characters become '?'; combining marks go, since NFKC already joined the ones that compose. */
function oneColumn(text: string): string {
  let out = '';
  for (const ch of text) {
    if (MARK.test(ch)) continue;
    out += width(ch) === 2 || ODD.test(ch) ? '?' : ch;
  }
  return out;
}

/** Letters NFKD leaves whole, and punctuation, written in ASCII. Anything else outside ASCII becomes '?'. */
const ASCII_OF: Readonly<Record<string, string>> = Object.freeze({
  'ß': 'ss', 'æ': 'ae', 'Æ': 'AE', 'œ': 'oe', 'Œ': 'OE', 'ø': 'o', 'Ø': 'O', 'đ': 'd', 'Đ': 'D', 'ð': 'd', 'Ð': 'D',
  'þ': 'th', 'Þ': 'Th', 'ł': 'l', 'Ł': 'L', 'ı': 'i', 'ħ': 'h', 'Ħ': 'H', 'ŋ': 'n', 'Ŋ': 'N',
  '‘': "'", '’': "'", '‚': "'", '‛': "'", '′': "'", '‹': "'", '›': "'",
  '“': '"', '”': '"', '„': '"', '″': '"', '«': '"', '»': '"',
  '‐': '-', '‑': '-', '‒': '-', '–': '-', '—': '-', '―': '-', '−': '-',
  '·': '.', '•': '*', '×': 'x', '¡': '!', '¿': '?', '€': 'EUR', '£': 'GBP',
});

/** For an ASCII picture: accents dropped (é is e), a few letters and marks spelled out, the rest '?'. */
function asciiOnly(text: string): string {
  let out = '';
  for (const ch of text.normalize('NFKD')) {
    if (MARK.test(ch)) continue;
    const code = ch.codePointAt(0) ?? 0;
    out += code >= 0x20 && code <= 0x7e ? ch : ASCII_OF[ch] ?? '?';
  }
  return out;
}

/** `text` in at most `columns`: as it is, or cut with "..." (cut bare under 3 columns, where "..." has no room). */
export function fitTo(text: string, columns: number): string {
  if (!(columns > 0)) return '';
  if (width(text) <= columns) return text;
  return columns < 3 ? take(text, columns) : fit(text, columns);
}

/**
 * Every outside string (a title, a label, a unit, a cell, a team name or code) on its way into a picture: Part A's
 * clean rules, then shaped for the charset, then measured and fitted to its slot of `columns`. A finite number is
 * written out; anything that is not a string or a number is empty. ASCII keeps printable ASCII only (accents dropped,
 * anything else '?'); Unicode keeps one-column, left-to-right characters. clean() runs again after the shaping, so a
 * link or host name the shaping put back together is caught too. The result is never wider than `columns`.
 */
export function slot(value: unknown, columns: number, charset: Charset = 'unicode'): string {
  if (!Number.isInteger(columns) || columns <= 0) return '';
  const text = scrub(value, SLOT_INPUT);
  return fitTo(clean(charset === 'ascii' ? asciiOnly(text) : oneColumn(text), LONG), columns);
}

/** Outside text for prose (a words line): cleaned as slot() cleans, letters of every script kept, at most `columns`. */
export function plain(value: unknown, columns: number): string {
  return fitTo(scrub(value, SLOT_INPUT), columns);
}

/** A title as at most two lines of `columns`, wrapped at spaces; past two lines the rest is cut with "...". */
export function heading(title: unknown, columns: number, charset: Charset): string[] {
  const lines = wrap(slot(title, 4 * columns, charset), columns);
  return lines.length <= 2 ? lines : [lines[0], fitTo(lines.slice(1).join(' '), columns)];
}

// ---- The words line ----

/** The longest words line: under 140 characters. */
export const WORDS_MAX = 139;

/** Part A's md() (text.ts), and a list, heading or rule mark at the start of the line escaped as Part A's list items. */
const escaped = (text: string): string => md(text).replace(/^(\d+)([.)])/, '$1\\$2').replace(/^[-+=#]/, '\\$&');

/**
 * The one line that says a picture in words, ready to sit after the code fence as Markdown: cleaned like any outside
 * text, escaped as Part A escapes text, on one line of at most 139 characters (cut with "..." before escaping, so an
 * escape is never cut in half).
 */
export function words(text: string): string {
  const said = scrub(text, WORDS_INPUT);
  const cut = (room: number) => escaped(fitTo(said, room));
  if (width(cut(WORDS_MAX)) <= WORDS_MAX) return cut(WORDS_MAX);
  // Escaping widens a cut line (a * becomes \*, a < becomes &lt;), so find the widest cut that still fits once escaped.
  let fits = 0;  // fitTo(said, 0) is ''
  let over = WORDS_MAX;
  while (over - fits > 1) {
    const mid = (fits + over) >> 1;
    if (width(cut(mid)) <= WORDS_MAX) fits = mid;
    else over = mid;
  }
  return cut(fits);
}

// ---- The last look ----

/** What a Unicode picture's line never holds: controls and invisibles, marks, line breaks, pictographs, braille,
 *  right-to-left letters and backticks. Two-column characters are caught by the width test in check(). */
const NOT_UNICODE = /[\p{C}\p{M}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u{20E3}\u{2800}-\u{28FF}\u{0590}-\u{08FF}\u{1160}-\u{11FF}\u{FB1D}-\u{FDFF}\u{FE70}-\u{FEFF}`]/u;
const NOT_ASCII = /[^\x20-\x5f\x61-\x7e]/;  // printable ASCII but the backtick
const LINKISH = /:\/\/|\bwww\./i;
const HOSTISH = /(?<=[\p{L}\p{N}])\.(?=\p{L}{2})/u;

/**
 * The last look at a picture before it leaves, whoever drew it: at most `linesFor(columns)` lines, each at most
 * `columns` wide; ASCII is printable ASCII; Unicode is one column a character with nothing hidden, wide, braille,
 * pictographic or right to left; no backtick, link or host name anywhere. Throws a VizError on the first fault.
 */
export function check(lines: readonly string[], columns: number, charset: Charset): void {
  const most = linesFor(columns);
  if (lines.length > most) throw new VizError(`a picture of ${lines.length} lines is over ${most}`);
  for (const line of lines) {
    if (typeof line !== 'string') throw new VizError('a picture line is not text');
    const w = width(line);
    if (w > columns) throw new VizError(`a line of ${w} columns is over ${columns}`);
    if (charset === 'ascii' ? NOT_ASCII.test(line) : NOT_UNICODE.test(line) || w !== [...line].length) {
      throw new VizError(`a line holds a character a ${charset} picture never shows`);
    }
    if (LINKISH.test(line) || HOSTISH.test(line)) throw new VizError('a line holds a link or a host name');
  }
}
