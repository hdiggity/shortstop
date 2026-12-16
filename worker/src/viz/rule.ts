// When an answer carries a picture, and the picture. decide() is the rule: a picture only where it helps someone see
// the data, never by habit. draw() draws one at the width and in the glyphs the Form gives (chooseForm in display.ts
// decides those; nothing here does), or gives null, so a picture that cannot be drawn costs the picture, never the
// answer. Ported from viz-rule.mjs; its width and glyph defaults moved to chooseForm (PLAN E1 8).

import type { DrawWhy, Drawn, Form, Picture } from '../mcp/contracts.ts';
import { render, size, wordsOf } from './charts.ts';
import { MAX_COLUMNS, MIN_COLUMNS, VizError, check, words } from './kit.ts';

/** The fewest points, things or players a kind needs before it is drawn, and under `charts: always`. */
const AT_LEAST: Readonly<Record<string, { auto: number; always: number }>> = Object.freeze({
  series: Object.freeze({ auto: 5, always: 2 }),
  compare: Object.freeze({ auto: 3, always: 2 }),
  table: Object.freeze({ auto: 3, always: 2 }),
  draw: Object.freeze({ auto: 4, always: 2 }),
});

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const whole = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0);

/**
 * Whether this answer carries a picture. Never under a card (the card shows it), in the `line` or `json` form, or with
 * `charts: off`. Then always when the person asked for one; always for a live game and for positions on a playing
 * surface; for a series from 5 points, things compared and table rows from 3, a draw from 4 players, each from 2 under
 * `charts: always`. Never for one fact, a short list or a finished game unless asked.
 */
export function decide(why: DrawWhy, form: Form): boolean {
  if (!isObject(why) || !isObject(form)) return false;
  if (form.card) return false;
  if (form.form === 'line' || form.form === 'json') return false;
  if (form.charts === 'off') return false;
  if (why.asked === true) return true;
  if (why.kind === 'live-game' || why.kind === 'positions') return true;
  const least = Object.hasOwn(AT_LEAST, why.kind) ? AT_LEAST[why.kind] : null;
  if (!least) return false;  // fact, list, final, or a kind this rule does not know
  return whole(why.count) >= (form.charts === 'always' ? least.always : least.auto);
}

/** One line in the Worker's log when a picture is dropped: the kind and the reason, never a value from the picture. */
function dropped(picture: Picture, error: unknown): void {
  const kind = isObject(picture) && typeof picture.kind === 'string' && /^[a-z]{1,12}$/.test(picture.kind) ? picture.kind : 'picture';
  const reason = error instanceof VizError ? error.message : error instanceof Error ? error.name : 'an unknown error';
  console.warn(`viz: ${kind} not drawn: ${reason}`);
}

/**
 * The picture as `form` asks for it, or null. Null when decide() says no; when the picture holds nothing (its count, for
 * decide(), is never more than what it holds); when the form has no width to draw at (`md`, `line` and `json` have 0);
 * and when the picture cannot be drawn at that width (too many kept columns, say), which is logged. The lines pass
 * check() before they leave; `words` is the line that says the picture in words, cleaned and escaped for Markdown.
 */
export function draw(picture: Picture, form: Form, why: DrawWhy): Drawn | null {
  if (!isObject(picture) || !isObject(form) || !isObject(why)) return null;
  const holds = size(picture);
  if (holds === 0) return null;
  if (!decide({ ...why, count: Math.min(whole(why.count), holds) }, form)) return null;
  const { columns } = form;
  if (!Number.isInteger(columns) || columns < MIN_COLUMNS || columns > MAX_COLUMNS) return null;
  const charset = form.charset === 'unicode' ? 'unicode' : 'ascii';  // ASCII wherever the form is unclear
  try {
    const lines = render(picture, columns, charset);
    check(lines, columns, charset);
    return { lines, words: words(wordsOf(picture)), columns, charset };
  } catch (error) {
    dropped(picture, error);
    return null;
  }
}
