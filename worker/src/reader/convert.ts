// What a source answered, as text an agent can read: JSON as compact JSON (and the value, for pick and the
// outline), web pages as their words with table rows kept as rows, RSS and Atom as one line an item, other XML as
// one line an element, CSV as its header and rows. Pure functions with no knowledge of the network; the Reader
// Durable Object calls them, so the Worker's own 10 ms of CPU a request is never spent here.
//
// Every scan here is linear in the body. A page is written by its source, and a regular expression that
// backtracks over many unclosed '<' or quotes would hold the object for minutes on a hostile 512 KiB page.

/** The formats the reader reads. A registry endpoint's geojson is read as json. */
export type BodyFormat = 'json' | 'html' | 'xml' | 'rss' | 'atom' | 'csv' | 'text';
export const FORMATS: readonly BodyFormat[] = ['json', 'html', 'xml', 'rss', 'atom', 'csv', 'text'];

/** HTML, XML and feeds are converted from this many characters at most (512 Ki). The answer then says so. */
export const CONVERT_MAX = 524_288;

/** Most XML elements open inside each other before the rest are taken as siblings. Keeps every walk shallow. */
const MAX_DEPTH = 100;

export function convert(body: string, format: BodyFormat): { text: string; json?: unknown; partial: boolean } {
  const source = body.charCodeAt(0) === 0xfeff ? body.slice(1) : body; // a byte order mark is not content
  if (format === 'json') {
    try {
      const json: unknown = JSON.parse(source);
      return { text: JSON.stringify(json), json, partial: false };
    } catch {
      return { text: source, partial: false }; // not JSON (or nested past what can be written back): no value
    }
  }
  if (format === 'csv') return { text: csvText(source), partial: false };
  if (format === 'text') return { text: source.replace(/\r\n?/g, '\n'), partial: false };
  const partial = source.length > CONVERT_MAX;
  const head = partial ? source.slice(0, CONVERT_MAX) : source;
  return { text: format === 'html' ? htmlText(head) : xmlText(head, format), partial };
}

// ---- tags ----

interface Tag {
  close: boolean;
  name: string;
  attrs: string;
  selfClosing: boolean;
  /** Index just past the '>', or -1 when the tag is never closed. */
  end: number;
}

const isSpace = (c: number): boolean => c === 32 || (c >= 9 && c <= 13);
const isNameStart = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isNameChar = (c: number): boolean => isNameStart(c) || (c >= 48 && c <= 57) || c === 45 || c === 46 || c === 58;

/** The tag that starts at input[lt] === '<', or null when that '<' starts no tag (it is text). */
function readTag(input: string, lt: number): Tag | null {
  const n = input.length;
  let i = lt + 1;
  const close = input.charCodeAt(i) === 47; // '/'
  if (close) i++;
  if (!isNameStart(input.charCodeAt(i))) return null;
  const nameStart = i;
  while (i < n && isNameChar(input.charCodeAt(i))) i++;
  const name = input.slice(nameStart, i);
  const attrStart = i;
  // To the '>' that ends it. A quote matters only as an attribute's value, right after its '='.
  while (i < n) {
    const c = input.charCodeAt(i);
    if (c === 62) break; // '>'
    i++;
    if (c !== 61) continue; // '='
    while (i < n && isSpace(input.charCodeAt(i))) i++;
    const q = input[i];
    if (q === '"' || q === "'") {
      const shut = input.indexOf(q, i + 1);
      if (shut < 0) return { close, name, attrs: input.slice(attrStart), selfClosing: false, end: -1 };
      i = shut + 1;
    }
  }
  if (i >= n) return { close, name, attrs: input.slice(attrStart), selfClosing: false, end: -1 };
  const attrs = input.slice(attrStart, i);
  return { close, name, attrs, selfClosing: attrs.trimEnd().endsWith('/'), end: i + 1 };
}

/** A tag's attributes, names as written, values with entities decoded (or as written). The first of a repeated name wins. */
function parseAttrs(s: string, decode = true): Record<string, string> {
  const out: Record<string, string> = {};
  const n = s.length;
  let i = 0;
  while (i < n) {
    while (i < n && (isSpace(s.charCodeAt(i)) || s[i] === '/')) i++;
    if (i >= n) break;
    const nameStart = i;
    while (i < n && !isSpace(s.charCodeAt(i)) && s[i] !== '=' && s[i] !== '/') i++;
    const name = s.slice(nameStart, i);
    while (i < n && isSpace(s.charCodeAt(i))) i++;
    let value = '';
    if (s[i] === '=') {
      i++;
      while (i < n && isSpace(s.charCodeAt(i))) i++;
      const q = s[i];
      if (q === '"' || q === "'") {
        const shut = s.indexOf(q, i + 1);
        value = s.slice(i + 1, shut < 0 ? n : shut);
        i = shut < 0 ? n : shut + 1;
      } else {
        const start = i;
        while (i < n && !isSpace(s.charCodeAt(i))) i++;
        value = s.slice(start, i);
      }
    }
    if (name && !Object.hasOwn(out, name)) define(out, name, decode ? decodeEntities(value) : value);
  }
  return out;
}

/** Sets a key as the object's own property, even __proto__. */
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Text with every tag taken out (a space for each), as a page's title or a feed's CDATA holds it. */
function stripTags(text: string): string {
  let out = '';
  let i = 0;
  for (;;) {
    const lt = text.indexOf('<', i);
    if (lt < 0) return out + text.slice(i);
    out += text.slice(i, lt);
    const gt = text.indexOf('>', lt + 1);
    if (gt < 0) return out + text.slice(lt);
    out += ' ';
    i = gt + 1;
  }
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

// ---- HTML ----

const CELL = '\ue000'; // where a table cell began; private use, and taken out of the page's own text first
// Elements whose content is not text to read. A title is read once, as the page's title, and put first.
const SKIP = new Set(['script', 'style', 'noscript', 'svg', 'template', 'title', 'iframe', 'object', 'canvas', 'math']);
const SKIP_END = new Map([...SKIP].map((tag) => [tag, new RegExp(`</${tag}\\s*>`, 'gi')]));
const BLOCK = new Set(['address', 'article', 'aside', 'blockquote', 'body', 'br', 'caption', 'center', 'dd', 'details', 'dialog',
  'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr',
  'html', 'legend', 'li', 'main', 'nav', 'ol', 'option', 'p', 'pre', 'section', 'summary', 'table', 'tbody', 'tfoot', 'thead',
  'tr', 'ul']);
// Formatting inside a word. Every other tag becomes a space, so cells and spans never run together.
const INLINE = new Set(['b', 'i', 'em', 'strong', 'u', 'mark', 'wbr']);

/** The longest description line kept, in characters. */
const ABOUT_MAX = 300;

/** Text from inside a tag, cleaned as the title is: tags out, entities decoded, whitespace collapsed. */
const tagText = (raw: string): string => collapse(decodeEntities(stripTags(raw)));

/**
 * A page as its words: script, style and the like dropped; block tags to line breaks; a table row to one line,
 * cells joined with ' | '; an image's alt text kept; entities decoded; whitespace collapsed, as a browser does,
 * except inside pre. The title first, then the page's og:description, else its description meta, which some
 * sources fill with the answer itself (at most 300 characters).
 */
function htmlText(src: string, decode = true): string {
  const input = src.replaceAll(CELL, '');
  const n = input.length;
  const out: string[] = [];
  let title = '';
  const about = { og: '', description: '' };
  const meta = (attrs: Record<string, string>): void => {
    const named = new Map<string, string>(); // attribute names are case-insensitive; the first of each wins
    for (const [key, value] of Object.entries(attrs)) if (!named.has(key.toLowerCase())) named.set(key.toLowerCase(), value);
    const content = named.get('content');
    if (content === undefined) return;
    const kinds = [named.get('property'), named.get('name')].map((v) => decodeEntities(v ?? '').trim().toLowerCase());
    if (kinds.includes('og:description') && !about.og) about.og = tagText(content);
    if (kinds.includes('description') && !about.description) about.description = tagText(content);
  };
  let pre = 0;
  const text = (raw: string): void => {
    const decoded = (decode ? decodeEntities(raw) : raw).replaceAll(CELL, '');
    out.push(pre > 0 ? decoded.replace(/[^\S\n]+/g, ' ') : decoded.replace(/\s+/g, ' '));
  };
  let i = 0;
  while (i < n) {
    const lt = input.indexOf('<', i);
    if (lt < 0) {
      text(input.slice(i));
      break;
    }
    if (lt > i) text(input.slice(i, lt));
    if (input.startsWith('<!--', lt)) {
      const end = input.indexOf('-->', lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    const next = input[lt + 1];
    if (next === '!' || next === '?') {
      const end = input.indexOf('>', lt + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    const tag = readTag(input, lt);
    if (!tag) {
      text('<');
      i = lt + 1;
      continue;
    }
    if (tag.end < 0) break; // a tag never closed: what follows it is inside it
    i = tag.end;
    const name = tag.name.toLowerCase();
    const shut = SKIP_END.get(name);
    if (!tag.close && shut && !tag.selfClosing) {
      shut.lastIndex = i;
      const end = shut.exec(input);
      if (decode && name === 'title' && !title) title = collapse(decodeEntities(stripTags(input.slice(i, end ? end.index : n))));
      if (!end) break;
      i = end.index + end[0].length;
      out.push(' ');
      continue;
    }
    if (name === 'pre') pre = Math.max(0, pre + (tag.close ? -1 : 1));
    if (name === 'td' || name === 'th') out.push(tag.close ? ' ' : CELL);
    else if (BLOCK.has(name)) out.push('\n');
    else if (name === 'img') out.push(` ${parseAttrs(tag.attrs, decode).alt ?? ''} `);
    else if (name === 'meta') {
      if (decode && !tag.close) meta(parseAttrs(tag.attrs, false));
      out.push(' ');
    } else if (!INLINE.has(name)) out.push(' ');
  }
  const lines: string[] = [];
  for (const raw of out.join('').split('\n')) {
    const line = raw.includes(CELL) ? cells(raw) : collapse(raw);
    if (line) lines.push(line);
  }
  if (title && lines[0] !== title) lines.unshift(title);
  const said = about.og || about.description;
  const line = [...said].length > ABOUT_MAX ? `${[...said].slice(0, ABOUT_MAX - 1).join('').trimEnd()}…` : said;
  const at = title ? 1 : 0;
  if (line && line !== title && lines[at] !== line) lines.splice(at, 0, line);
  return lines.join('\n');
}

/** One table row: the text before its first cell, then each cell, joined with ' | '. */
function cells(line: string): string {
  const [before = '', ...rest] = line.split(CELL);
  const lead = collapse(before);
  return (lead ? [lead, ...rest.map(collapse)] : rest.map(collapse)).join(' | ').trim();
}

// ---- entities ----

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', iexcl: '¡', cent: '¢', pound: '£', curren: '¤', yen: '¥',
  brvbar: '¦', sect: '§', uml: '¨', copy: '©', ordf: 'ª', laquo: '«', not: '¬', shy: '­', reg: '®', macr: '¯', deg: '°',
  plusmn: '±', sup2: '²', sup3: '³', acute: '´', micro: 'µ', para: '¶', middot: '·', cedil: '¸', sup1: '¹', ordm: 'º',
  raquo: '»', frac14: '¼', frac12: '½', frac34: '¾', iquest: '¿', Agrave: 'À', Aacute: 'Á', Acirc: 'Â', Atilde: 'Ã', Auml: 'Ä',
  Aring: 'Å', AElig: 'Æ', Ccedil: 'Ç', Egrave: 'È', Eacute: 'É', Ecirc: 'Ê', Euml: 'Ë', Igrave: 'Ì', Iacute: 'Í', Icirc: 'Î',
  Iuml: 'Ï', ETH: 'Ð', Ntilde: 'Ñ', Ograve: 'Ò', Oacute: 'Ó', Ocirc: 'Ô', Otilde: 'Õ', Ouml: 'Ö', times: '×', Oslash: 'Ø',
  Ugrave: 'Ù', Uacute: 'Ú', Ucirc: 'Û', Uuml: 'Ü', Yacute: 'Ý', THORN: 'Þ', szlig: 'ß', agrave: 'à', aacute: 'á', acirc: 'â',
  atilde: 'ã', auml: 'ä', aring: 'å', aelig: 'æ', ccedil: 'ç', egrave: 'è', eacute: 'é', ecirc: 'ê', euml: 'ë', igrave: 'ì',
  iacute: 'í', icirc: 'î', iuml: 'ï', eth: 'ð', ntilde: 'ñ', ograve: 'ò', oacute: 'ó', ocirc: 'ô', otilde: 'õ', ouml: 'ö',
  divide: '÷', oslash: 'ø', ugrave: 'ù', uacute: 'ú', ucirc: 'û', uuml: 'ü', yacute: 'ý', thorn: 'þ', yuml: 'ÿ',
  OElig: 'Œ', oelig: 'œ', Scaron: 'Š', scaron: 'š', Yuml: 'Ÿ', Zcaron: 'Ž', zcaron: 'ž', Ccaron: 'Č', ccaron: 'č',
  Ncaron: 'Ň', ncaron: 'ň', Rcaron: 'Ř', rcaron: 'ř', Ecaron: 'Ě', ecaron: 'ě', Dcaron: 'Ď', dcaron: 'ď', Tcaron: 'Ť',
  tcaron: 'ť', Lstrok: 'Ł', lstrok: 'ł', Cacute: 'Ć', cacute: 'ć', Nacute: 'Ń', nacute: 'ń', Sacute: 'Ś', sacute: 'ś',
  Zacute: 'Ź', zacute: 'ź', Zdot: 'Ż', zdot: 'ż', Aogon: 'Ą', aogon: 'ą', Eogon: 'Ę', eogon: 'ę', Uring: 'Ů', uring: 'ů',
  Odblac: 'Ő', odblac: 'ő', Udblac: 'Ű', udblac: 'ű', Gbreve: 'Ğ', gbreve: 'ğ', Idot: 'İ', imath: 'ı', Scedil: 'Ş', scedil: 'ş',
  fnof: 'ƒ', circ: 'ˆ', tilde: '˜', ensp: ' ', emsp: ' ', thinsp: ' ', zwnj: '‌', zwj: '‍',
  lrm: '‎', rlm: '‏', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”',
  bdquo: '„', dagger: '†', Dagger: '‡', bull: '•', hellip: '…', permil: '‰', prime: '′', Prime: '″', lsaquo: '‹',
  rsaquo: '›', oline: '‾', frasl: '⁄', euro: '€', trade: '™', larr: '←', uarr: '↑', rarr: '→', darr: '↓', harr: '↔',
  minus: '−', lowast: '∗', infin: '∞', le: '≤', ge: '≥', ne: '≠', asymp: '≈', sim: '∼', check: '✓', star: '☆', starf: '★',
  half: '½', vert: '|', verbar: '|', lpar: '(', rpar: ')', lsqb: '[', rsqb: ']', lbrack: '[', rbrack: ']', lcub: '{',
  rcub: '}', colon: ':', comma: ',', period: '.', excl: '!', quest: '?', num: '#', percnt: '%', dollar: '$', sol: '/',
  bsol: '\\', ast: '*', plus: '+', equals: '=', semi: ';', commat: '@', grave: '`', Hat: '^', lowbar: '_', NewLine: '\n',
  Tab: '\t',
};
// What HTML makes of the numeric references 128 to 159, which pages mean as Windows-1252.
const C1 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';

/** Named (the common ones), decimal and hex references. One not known is left as written. */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(?:#(\d{1,8})|#[xX]([0-9a-fA-F]{1,7})|([A-Za-z][A-Za-z0-9]{1,31}));/g, (whole, dec?: string, hex?: string, name?: string) => {
    if (name !== undefined) return Object.hasOwn(NAMED, name) ? (NAMED[name] ?? whole) : whole;
    const code = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex ?? '', 16);
    if (code >= 0x80 && code <= 0x9f) return C1[code - 0x80] ?? '�';
    if (!(code > 0) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '�';
    return String.fromCodePoint(code);
  });
}

// ---- XML, RSS and Atom ----

interface XmlNode {
  name: string;
  key: string; // the name in lower case, for matching
  attrs: Record<string, string>;
  kids: XmlNode[];
  text: string[];
  parts: Array<string | XmlNode>; // text and child elements in source order, for feed summaries
}

/** A forgiving XML reader: a close tag closes up to its open tag, or nothing when none is open. */
function parseXml(input: string): XmlNode {
  const root: XmlNode = { name: '', key: '', attrs: {}, kids: [], text: [], parts: [] };
  const stack: XmlNode[] = [root];
  const n = input.length;
  let i = 0;
  const text = (node: XmlNode, value: string): void => { node.text.push(value); node.parts.push(value); };
  while (i < n) {
    const top = stack[stack.length - 1] ?? root;
    const lt = input.indexOf('<', i);
    if (lt < 0) {
      text(top, decodeEntities(input.slice(i)));
      break;
    }
    if (lt > i) text(top, decodeEntities(input.slice(i, lt)));
    if (input.startsWith('<![CDATA[', lt)) {
      const end = input.indexOf(']]>', lt + 9);
      text(top, input.slice(lt + 9, end < 0 ? n : end));
      i = end < 0 ? n : end + 3;
      continue;
    }
    const opener = input.startsWith('<!--', lt) ? '-->' : input[lt + 1] === '?' ? '?>' : input[lt + 1] === '!' ? '>' : null;
    if (opener) {
      const end = input.indexOf(opener, lt + 2);
      if (end < 0) break;
      i = end + opener.length;
      continue;
    }
    const tag = readTag(input, lt);
    if (!tag) {
      text(top, '<');
      i = lt + 1;
      continue;
    }
    if (tag.end < 0) break;
    i = tag.end;
    const key = tag.name.toLowerCase();
    if (tag.close) {
      for (let at = stack.length - 1; at > 0; at--) {
        if (stack[at]?.key === key) {
          stack.length = at;
          break;
        }
      }
      continue;
    }
    const node: XmlNode = { name: tag.name, key, attrs: parseAttrs(tag.selfClosing ? tag.attrs.replace(/\/\s*$/, '') : tag.attrs), kids: [], text: [], parts: [] };
    top.kids.push(node);
    top.parts.push(node);
    if (!tag.selfClosing && stack.length < MAX_DEPTH) stack.push(node);
  }
  return root;
}

/** Every element with this name (lower case), in document order, not looking inside a match. */
function findAll(node: XmlNode, key: string, out: XmlNode[] = []): XmlNode[] {
  for (const kid of node.kids) {
    if (kid.key === key) out.push(kid);
    else findAll(kid, key, out);
  }
  return out;
}

/** The first child with one of these names, in the order the names are given. */
function child(node: XmlNode, ...keys: string[]): XmlNode | undefined {
  for (const key of keys) {
    const hit = node.kids.find((k) => k.key === key);
    if (hit) return hit;
  }
  return undefined;
}

/** All the text inside an element, as one line, any HTML in it (a CDATA title often has some) taken out. */
function inner(node: XmlNode | undefined): string {
  if (!node) return '';
  const pieces: string[] = [];
  const walk = (at: XmlNode): void => {
    pieces.push(...at.text);
    at.kids.forEach(walk);
  };
  walk(node);
  return collapse(decodeEntities(stripTags(pieces.join(' '))));
}

/** A feed's date as ISO 8601 UTC when it reads as one, else as written. */
function isoDate(text: string): string {
  const at = Date.parse(text);
  return text && Number.isFinite(at) ? new Date(at).toISOString().replace(/\.000Z$/, 'Z') : text;
}

/** The feed's own title: the first title outside every item and entry, nearest the top. */
function feedTitle(root: XmlNode): string {
  const queue: XmlNode[] = [root];
  for (let at = 0; at < queue.length; at++) {
    for (const kid of queue[at]?.kids ?? []) {
      if (kid.key === 'title') return inner(kid);
      if (kid.key !== 'item' && kid.key !== 'entry') queue.push(kid);
    }
  }
  return '';
}

const FEED_SUMMARY_MAX = 700;

/** A feed's own synopsis, not a summary invented from its headline. */
function itemSummary(item: XmlNode, title: string): string {
  const sameWords = (value: string): string => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  for (const key of ['description', 'summary', 'content:encoded', 'content']) {
    const node = child(item, key);
    if (!node) continue;
    const markup: string[] = [];
    const walk = (at: XmlNode): void => {
      for (const part of at.parts) {
        if (typeof part === 'string') markup.push(part);
        else {
          const tag = part.key.slice(part.key.lastIndexOf(':') + 1);
          if (SKIP.has(tag)) { markup.push(' '); continue; }
          markup.push(`<${tag}>`);
          walk(part);
          markup.push(`</${tag}>`);
        }
      }
    };
    walk(node);
    // XML-escaped HTML and CDATA HTML both occur in feeds. Drop non-reading elements before taking their words.
    // A final non-decoding pass drops markup exposed by entity decoding without exposing another layer.
    const summary = collapse(htmlText(htmlText(decodeEntities(markup.join(''))), false))
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '');
    if (!summary || sameWords(summary) === sameWords(title)) continue;
    const chars = [...summary];
    return chars.length > FEED_SUMMARY_MAX ? `${chars.slice(0, FEED_SUMMARY_MAX - 1).join('').trimEnd()}…` : summary;
  }
  return '';
}

/** title · date · link · Summary: source synopsis, leaving out what an item lacks. */
function itemLine(item: XmlNode): string {
  const title = inner(child(item, 'title'));
  const date = isoDate(inner(child(item, 'pubdate', 'dc:date', 'updated', 'published', 'date')));
  const links = item.kids.filter((k) => k.key === 'link');
  const href = (links.find((l) => (l.attrs.rel ?? 'alternate') === 'alternate' && l.attrs.href) ?? links.find((l) => l.attrs.href))?.attrs.href;
  const guid = inner(child(item, 'guid', 'id'));
  const link = inner(links[0]) || href || (/^https?:\/\//.test(guid) ? guid : '');
  const summary = itemSummary(item, title);
  return [title, date, link, ...(summary ? [`Summary: ${summary}`] : [])].filter(Boolean).join(' · ');
}

function xmlText(src: string, format: BodyFormat): string {
  const root = parseXml(src);
  for (const key of format === 'atom' ? ['entry', 'item'] : ['item', 'entry']) {
    const items = findAll(root, key);
    if (items.length > 0) return [feedTitle(root), ...items.map(itemLine)].filter(Boolean).join('\n');
  }
  const out: string[] = [];
  flatten(root, 0, out);
  return out.join('\n');
}

/** Any other XML: one line an element, indented by depth, with its attributes and its own text. */
function flatten(node: XmlNode, depth: number, out: string[]): void {
  for (const kid of node.kids) {
    const own = collapse(kid.text.join(' '));
    const attrs = Object.entries(kid.attrs)
      .filter(([name]) => !name.startsWith('xmlns'))
      .map(([name, value]) => `${name}="${collapse(value)}"`)
      .join(' ');
    out.push(`${' '.repeat(Math.min(depth, 12))}${kid.name}${attrs ? ` ${attrs}` : ''}${own ? `: ${own}` : ''}`);
    flatten(kid, depth + 1, out);
  }
}

// ---- CSV ----

/** The header and the rows, one line each, cells joined with ' | '. A quoted cell may hold the separator and lines. */
function csvText(src: string): string {
  const sep = separator(src);
  const n = src.length;
  const rows: string[] = [];
  let row: string[] = [];
  const endRow = (): void => {
    if (row.some((cell) => cell !== '')) rows.push(row.join(' | ').trimEnd());
    row = [];
  };
  let i = 0;
  while (i < n) {
    let cell = '';
    if (src[i] === '"') {
      let j = i + 1;
      for (;;) {
        const q = src.indexOf('"', j);
        if (q < 0) {
          cell += src.slice(j);
          j = n;
          break;
        }
        cell += src.slice(j, q);
        if (src[q + 1] === '"') {
          cell += '"';
          j = q + 2;
        } else {
          j = q + 1;
          break;
        }
      }
      i = j;
    }
    // Up to the separator or the line's end: a cell's text, or what follows its closing quote.
    let k = i;
    while (k < n && src[k] !== sep && src[k] !== '\n' && src[k] !== '\r') k++;
    row.push(collapse(cell + src.slice(i, k)));
    i = k;
    if (i >= n) break;
    if (src[i] === sep) {
      i++;
      if (i === n) row.push('');
    } else {
      i += src[i] === '\r' && src[i + 1] === '\n' ? 2 : 1;
      endRow();
    }
  }
  endRow();
  return rows.join('\n');
}

/** The separator the first line uses most, outside quotes: comma, semicolon, tab or bar. */
function separator(src: string): string {
  const counts = new Map<string, number>([[',', 0], [';', 0], ['\t', 0], ['|', 0]]);
  let quoted = false;
  for (let i = 0; i < src.length && i < 4096; i++) {
    const c = src[i] ?? '';
    if (c === '"') quoted = !quoted;
    else if (!quoted && (c === '\n' || c === '\r')) break;
    else if (!quoted && counts.has(c)) counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  let best = ',';
  for (const [c, count] of counts) if (count > (counts.get(best) ?? 0)) best = c;
  return best;
}

// ---- JSON: pick and outline ----

const MISSING = Symbol('missing');
type Step = { key: string } | { index: number } | { each: true };

/**
 * Keeps only the named parts of a JSON value, in its own shape: 'standings[].teamAbbrev.default,standings[].points'
 * gives { standings: [{ teamAbbrev: { default: 'BOS' }, points: 40 }, ...] }, each row's parts together. Paths are
 * comma separated; a step is a key, [] for every item of a list, or [n] for one item. A list met along a path is
 * walked whether or not the path says [], so 'standings.points' works too. Nothing matched gives {} (or [] for a
 * list at the top), never an error.
 */
export function pickJson(value: unknown, paths: string): unknown {
  let picked: unknown = MISSING;
  for (const path of String(paths ?? '').split(',').slice(0, 24)) {
    const steps = parsePath(path.trim());
    if (steps.length > 0) picked = merge(picked, project(value, steps, 0));
  }
  return picked === MISSING ? (Array.isArray(value) ? [] : {}) : prune(picked);
}

function parsePath(path: string): Step[] {
  const steps: Step[] = [];
  for (const m of path.matchAll(/\[\s*(\d{0,9}|\*)\s*\]|([^.[\]]+)/g)) {
    if (m[2] !== undefined) {
      const key = m[2].trim();
      if (key) steps.push({ key });
    } else if (m[1] === '' || m[1] === '*') steps.push({ each: true });
    else steps.push({ index: Number(m[1]) });
  }
  return steps.slice(0, 32);
}

function project(value: unknown, steps: Step[], i: number): unknown {
  if (i === steps.length) return value;
  const step = steps[i];
  if (!step) return MISSING;
  if (Array.isArray(value)) {
    const next = 'key' in step ? i : i + 1; // a key met on a list applies to each item
    const out = value.map((item, n) => ('index' in step && n !== step.index ? MISSING : project(item, steps, next)));
    return out.every((x) => x === MISSING) ? MISSING : out;
  }
  if ('each' in step) return project(value, steps, i + 1); // [] on what is not a list: nothing to walk
  if (!('key' in step) || !isPlain(value) || !Object.hasOwn(value, step.key)) return MISSING;
  const found = project(value[step.key], steps, i + 1);
  if (found === MISSING) return MISSING;
  const out: Record<string, unknown> = {};
  define(out, step.key, found);
  return out;
}

function merge(a: unknown, b: unknown): unknown {
  if (a === MISSING) return b;
  if (b === MISSING) return a;
  if (Array.isArray(a) && Array.isArray(b)) return a.map((x, n) => merge(x, n < b.length ? b[n] : MISSING));
  if (isPlain(a) && isPlain(b)) {
    const out: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      define(out, key, Object.hasOwn(a, key) && Object.hasOwn(b, key) ? merge(a[key], b[key]) : Object.hasOwn(a, key) ? a[key] : b[key]);
    }
    return out;
  }
  return b;
}

/** A copy without the places a path found nothing (the list items it passed over). */
function prune(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter((x) => x !== MISSING).map(prune);
  if (!isPlain(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) define(out, key, prune(value[key]));
  return out;
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The fields of a JSON value, for an agent to choose a pick from. First the top fields: 'standings[] (32)' for a list
 * and its length, 'teamName{} (3 keys)' for an object, a bare name for a single value; the 40 keys shape(value, 1)
 * keeps, then '... (n more keys)'. A list at the top gives '[] (n)' and its first object's fields as '[].name'. Then
 * the records: the biggest lists of objects (length times the first object's keys; at most RECORDS, found down to
 * RECORD_DEPTH levels), each as its pick path, its length and its first object's fields, a nested object's in braces:
 * 'tables[].entries[] (20): position, team{name, shortName}, overall{played, won, points}'. A record is how an agent
 * sees what is inside a list it was not shown: the first part of a cut answer can be one record's metadata.
 */
export function outline(value: unknown): string[] {
  let top: string[] = [];
  if (Array.isArray(value)) {
    const first: unknown = value.find(isPlain);
    top = [`[] (${value.length})`, ...(isPlain(first) ? fieldsOf(first, '[].') : [])];
  } else if (isPlain(value)) top = fieldsOf(value, '');
  return [...top, ...records(value)];
}

/** Most record lines an outline gives, how deep it looks (each key and each list is a level), how many values it
 * visits at most, and how long one line may be. */
const RECORDS = 3;
const RECORD_DEPTH = 6;
const RECORD_VISITS = 2_000;
const RECORD_LINE = 240;
/** A key that can stand in a pick path as written: anything else is the source's text and is left out. */
const PATH_KEY = /^[\p{L}\p{N}_$@-]{1,32}$/u;

interface Found {
  path: string;
  length: number;
  first: Record<string, unknown>;
  size: number; // length times the first object's keys: roughly how much of the answer the list holds
  order: number;
}

/** The biggest lists of objects, as record lines, biggest first. Only the first object of each list is walked. */
function records(value: unknown): string[] {
  const found: Found[] = [];
  let visits = 0;
  const walk = (node: unknown, path: string, depth: number): void => {
    if (depth > RECORD_DEPTH || ++visits > RECORD_VISITS) return;
    if (Array.isArray(node)) {
      const first: unknown = node.find(isPlain);
      if (!isPlain(first)) return;
      const here = `${path}[]`;
      if (path !== '' && Object.keys(first).some((k) => PATH_KEY.test(k))) {
        found.push({ path: here, length: node.length, first, size: node.length * Object.keys(first).length, order: found.length });
      }
      walk(first, here, depth + 1);
      return;
    }
    if (!isPlain(node)) return;
    for (const key of Object.keys(node).slice(0, 40)) {
      if (PATH_KEY.test(key)) walk(node[key], path === '' ? key : `${path}.${key}`, depth + 1);
    }
  };
  walk(value, '', 0);
  return found
    .sort((a, b) => b.size - a.size || a.order - b.order)
    .slice(0, RECORDS)
    .map(({ path, length, first }) => recordLine(`${path} (${length}): `, first));
}

/** 'path[] (n): ' and an object's fields, a nested object's own in braces, cut at a field to RECORD_LINE. */
function recordLine(head: string, first: Record<string, unknown>): string {
  const keys = Object.keys(first).filter((k) => PATH_KEY.test(k));
  const items: string[] = [];
  for (const key of keys.slice(0, 12)) {
    const v = first[key];
    if (Array.isArray(v)) items.push(`${key}[] (${v.length})`);
    else if (isPlain(v)) {
      const inner = Object.keys(v);
      const shown = inner.filter((k) => PATH_KEY.test(k)).slice(0, 5);
      const more = inner.length > shown.length ? (shown.length ? ', …' : '…') : '';
      items.push(`${key}{${shown.join(', ')}${more}}`);
    } else items.push(key);
  }
  let line = head + items[0];
  for (const item of items.slice(1)) {
    if (`${line}, ${item}`.length > RECORD_LINE - 3) return `${line}, …`;
    line = `${line}, ${item}`;
  }
  return keys.length > items.length ? `${line}, …` : line;
}

function fieldsOf(value: Record<string, unknown>, prefix: string): string[] {
  const keys = Object.keys(value);
  const lines = keys.slice(0, 40).map((key) => {
    const v = value[key];
    if (Array.isArray(v)) return `${prefix}${key}[] (${v.length})`;
    if (isPlain(v)) return `${prefix}${key}{} (${Object.keys(v).length} keys)`;
    return `${prefix}${key}`;
  });
  if (keys.length > 40) lines.push(`... (${keys.length - 40} more keys)`);
  return lines;
}

// ---- cutting ----

/**
 * maxChars characters from offset on, never splitting a character written as two UTF-16 units. nextOffset is where
 * the next part starts, or null at the end. A part of one unit that would split a pair takes the whole pair, so
 * paging always moves on.
 */
export function slice(
  text: string,
  offset: number,
  maxChars: number,
): { text: string; total: number; offset: number; returned: number; truncated: boolean; nextOffset: number | null } {
  const total = text.length;
  let start = Math.min(Math.max(0, Math.floor(Number.isFinite(offset) ? offset : 0)), total);
  if (start > 0 && start < total && isLow(text.charCodeAt(start)) && isHigh(text.charCodeAt(start - 1))) start -= 1;
  let end = Math.min(total, start + Math.max(1, Math.floor(Number.isFinite(maxChars) ? maxChars : 1)));
  if (end < total && isHigh(text.charCodeAt(end - 1)) && isLow(text.charCodeAt(end))) end += end - start > 1 ? -1 : 1;
  const part = text.slice(start, end);
  const truncated = end < total;
  return { text: part, total, offset: start, returned: part.length, truncated, nextOffset: truncated ? end : null };
}

const isHigh = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;
