// worker/src/display.ts
// Which form one answer takes (E4): what the call asked, then what the person chose in a profile, then what the request
// says about where the answer lands, then the route's default. One decider for every tool and for plain HTTP; pure.

import { NARROW, TERMINAL_CLIENTS, WIDE } from './mcp/contracts.ts';
import type { Form, FormName, FormRequest, Prefs, Surface } from './mcp/contracts.ts';

// ---- Accept ----

const RANGE = /^(\*\/\*|[a-z0-9!#$&^_.+-]+\/(\*|[a-z0-9!#$&^_.+-]+))$/;
const QVALUE = /^q=(0(\.\d{0,3})?|1(\.0{0,3})?)$/;
const MOST_RANGES = 32; // a longer header is read that far: the work one request costs stays bounded

/**
 * The media ranges an Accept header names, each with its q-value, highest first (header order kept among equals).
 * q=0 refuses; a q-value that is not one (q=2, q=x) is ignored, so the range counts at 1. No header, or nothing
 * readable in it: an empty list, which takes anything.
 */
export function acceptQ(header: string | null): Array<{ type: string; q: number }> {
  if (typeof header !== 'string') return [];
  const ranges: Array<{ type: string; q: number }> = [];
  for (const part of header.slice(0, 2048).toLowerCase().split(',').slice(0, MOST_RANGES)) {
    const [range, ...params] = part.split(';').map((piece) => piece.trim());
    if (!range || !RANGE.test(range)) continue;
    const weight = params.find((param) => /^q\s*=/.test(param))?.replace(/\s+/g, '');
    ranges.push({ type: range, q: weight !== undefined && QVALUE.test(weight) ? Number(weight.slice(2)) : 1 });
  }
  return ranges.sort((a, b) => b.q - a.q); // a stable sort: equal weights keep the header's order
}

/**
 * The weight the header gives `type`: the most specific range that matches decides (the type itself, then its
 * major/*, then star/star), as RFC 9110 12.5.1 says. `exact` is 2, 1 or 0 for those three, -1 when none matches.
 */
function weigh(ranges: Array<{ type: string; q: number }>, type: string): { q: number; exact: number } {
  if (ranges.length === 0) return { q: 1, exact: 0 };
  const major = type.slice(0, type.indexOf('/'));
  let best = { q: 0, exact: -1 };
  for (const range of ranges) {
    const exact = range.type === type ? 2 : range.type === `${major}/*` ? 1 : range.type === '*/*' ? 0 : -1;
    if (exact > best.exact || (exact === best.exact && range.q > best.q)) best = { q: range.q, exact };
  }
  return best.exact < 0 ? { q: 0, exact: -1 } : best;
}

// ---- The form ----

const DRAWINGS: readonly FormName[] = ['narrow', 'text'];
// HTTP answers, in the server's order of preference when weights tie: JSON is the API's own.
const OFFERS: ReadonlyArray<readonly [FormName, string]> = [['json', 'application/json'], ['md', 'text/markdown'], ['text', 'text/plain']];

const isWidth = (value: unknown): value is 'narrow' | 'wide' => value === 'narrow' || value === 'wide';
const isCharset = (value: unknown): value is 'unicode' | 'ascii' => value === 'unicode' || value === 'ascii';

/**
 * The form of one answer. Each step beats the next:
 *   1. the call: an explicit `format` fixes the form and its width (narrow is 34 columns of ASCII, text 72 of Unicode);
 *      `width` and `charset` shape a drawing;
 *   2. the profile, where the call said nothing: `width`, `charset`, `charts: off` (no picture), `card: off` (the
 *      drawing stays in the text even when a card draws it);
 *   3. the request: over MCP, a card that will draw (the client shows MCP App views, or ChatGPT, which draws the card
 *      a tool links on every call) means no drawing in the text, and a terminal client's name means wide; over HTTP,
 *      Markdown or plain text when Accept ranks it above JSON;
 *   4. the route: MCP narrow and ASCII, HTTP JSON.
 * `width` never asks for a drawing, it only sizes one, so a model that passes it by habit cannot put a second picture
 * beside a card or one the person turned off. `color` is false in this build.
 */
export function chooseForm(req: FormRequest, prefs: Prefs | null, surface: Surface): Form {
  const forms: readonly FormName[] = Array.isArray(req.forms) && req.forms.length ? req.forms : ['text'];
  const charts = prefs?.charts === 'off' || prefs?.charts === 'always' ? prefs.charts : 'auto';
  const charset = isCharset(req.charset) ? req.charset : isCharset(prefs?.charset) ? prefs.charset : 'unicode';
  const vary: string[] = [];
  const make = (form: FormName, card: boolean, reason: string): Form => ({
    form,
    columns: form === 'narrow' ? NARROW : form === 'text' ? WIDE : 0,
    charset: form === 'narrow' ? 'ascii' : charset,
    color: false,
    card,
    charts,
    vary,
    reason,
  });

  // A drawing the width rules size, inside the forms this answer can take.
  const drawing = (fallback: 'narrow' | 'wide', fallbackWhy: string): Form => {
    const terminal = surface.route === 'mcp' && typeof surface.client === 'string' && TERMINAL_CLIENTS.includes(surface.client);
    const [want, why] = isWidth(req.width)
      ? [req.width, 'the call asked for this width']
      : isWidth(prefs?.width)
        ? [prefs.width, 'the profile sets this width']
        : terminal
          ? ['wide' as const, 'a terminal client (by its name, a hint only)']
          : [fallback, fallbackWhy];
    const name: FormName = want === 'narrow' ? 'narrow' : 'text';
    if (forms.includes(name)) return make(name, false, why);
    const other: FormName = name === 'narrow' ? 'text' : 'narrow';
    if (forms.includes(other)) return make(other, false, `${why}; this answer draws only ${other}`);
    return make(forms[0], false, `${why}; this answer has no drawing`);
  };

  // 1. The call.
  if (req.format !== undefined && forms.includes(req.format)) return make(req.format, false, 'the call asked for this format');

  // 3, over MCP: a card shows the answer, unless the profile turned cards off (step 2 beats it).
  const cardDraws = surface.route === 'mcp' && req.card === true && (surface.ui === true || surface.chatgpt === true);
  if (cardDraws && prefs?.card !== 'off') {
    return make('line', true, surface.ui === true ? 'a card draws this answer: the client shows MCP App views' : 'a card draws this answer: ChatGPT draws the card this tool links');
  }

  // 2. The profile turns pictures off: the words alone wherever a drawing would go.
  const noPicture = charts === 'off';
  const words = (why: string) => make(surface.route === 'mcp' || forms.includes('line') ? 'line' : forms[0], false, why);

  // 3 and 4, over HTTP: Accept by weight, then specificity, then the server's order; a type reached only through
  // star/star was not named, so JSON stays.
  if (surface.route === 'api') {
    vary.push('Accept');
    const ranges = acceptQ(surface.accept);
    const ranked = OFFERS.map(([name, type], order) => ({ name, type, order, ...weigh(ranges, type) }))
      .filter((offer) => offer.q > 0 && (forms.includes(offer.name) || (offer.name === 'text' && forms.some((f) => DRAWINGS.includes(f)))))
      .sort((a, b) => b.q - a.q || b.exact - a.exact || a.order - b.order);
    const top = ranked[0];
    if (top && top.name === 'md' && top.exact > 0) return make('md', false, `Accept ranks ${top.type} first`);
    if (top && top.name === 'text' && top.exact > 0) {
      return noPicture ? words(`Accept ranks ${top.type} first; the profile turns pictures off`) : drawing('wide', `Accept ranks ${top.type} first; wide by default`);
    }
    return make(forms.includes('json') ? 'json' : forms[0], false, 'the API default');
  }
  if (noPicture) return words('the profile turns pictures off');

  // 3 and 4, over MCP: the drawing, wide for a terminal, else narrow (it fits a phone).
  return drawing('narrow', cardDraws ? 'the profile turns cards off; narrow by default' : 'narrow by default: it fits a phone');
}
