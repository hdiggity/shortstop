// News needs source prose: a title and a publication timestamp alone cannot establish what happened.
import { cleanOutside } from './answer.ts';
import { callUrl, paramValue } from '../reader/rules.ts';
import type { RegistrySource } from './types.ts';

export type NewsKind = 'report' | 'historical' | 'analysis' | 'rumor';
export interface NewsItem { headline: string; url: string; published_at: string | null; summary: string; kind: NewsKind }
export interface ArticleCall { source: string; endpoint: string; params?: string[]; max_chars: number }

const SIMPLE_URL = /^https:\/\/[^\s<>"'`]+$/;
const normalized = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** These labels describe the source's framing; they never turn a publication date into an event date. */
export function newsKind(headline: string, summary = '', now = Date.now()): NewsKind {
  const text = `${headline} ${summary}`;
  const datedLead = /^(?:(?:back )?in|during)\s+(?:the )?((?:19|20)\d{2})\b/i.exec(summary);
  if ((datedLead && Number(datedLead[1]) < new Date(now).getUTCFullYear()) ||
      /\b(?:19\d{2}|20[01]\d) (?:home opener|season|world series|game|uniforms?|jerseys?)\b/i.test(headline) ||
      /\b(?:reliving|retrospective|revisits?|flashback|years ago|all.time|in (?:the )?(?:19\d0s|['’]\d0s)|history of)\b/i.test(text) ||
      /(?:19\d0s|['’]\d0s)\b|\b(?:uniforms? history|career moments|debut seasons|retired numbers)\b/i.test(headline)) return 'historical';
  if (/\b(?:rumou?rs?|reportedly|could|might|would|expected|pending|subject to|not (?:yet )?official|potential deal|trade targets?|linked to|in talks)\b/i.test(text)) return 'rumor';
  if (/\b(?:FAQ|explainer|trivia|rankings?|youngest ranked|top \d|best .{0,40}(?:players|prospects)|meaningful)\b|^(?:why|how|who will)\b/i.test(headline)) return 'analysis';
  return 'report';
}

/** RSS/Atom conversion keeps one item a line, with an optional source-supplied Summary field. */
export function feedNews(body: string): NewsItem[] {
  const seen = new Set<string>();
  const items: NewsItem[] = [];
  for (const line of body.split('\n').slice(0, 200)) {
    const fields = line.split(' · ');
    const at = fields.findIndex((f) => SIMPLE_URL.test(f));
    if (at < 1) continue;
    const url = fields[at];
    if (seen.has(url)) continue;
    seen.add(url);
    const date = at > 1 ? Date.parse(fields[at - 1]) : NaN;
    const headline = cleanOutside(fields.slice(0, Number.isFinite(date) ? at - 1 : at).join(' · '), 300);
    const description = fields.slice(at + 1).join(' · ');
    const summary = description.startsWith('Summary: ') ? cleanOutside(description.slice(9), 700) : '';
    if (!headline) continue;
    items.push({ headline, url, published_at: Number.isFinite(date) ? new Date(date).toISOString() : null,
      summary, kind: newsKind(headline, summary) });
  }
  return items;
}

/** Only a declared same-source HTML article template can turn a discovered link into a read. */
export function articleCall(source: RegistrySource, address: string): ArticleCall | null {
  let url: URL;
  try { url = new URL(address); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || url.href !== address || address.length > 500) return null;
  for (const endpoint of source.endpoints) {
    if (endpoint.format !== 'html' || !/article|story|post/i.test(endpoint.name) || !endpoint.params) continue;
    const origin = /^https:\/\/([^/]+)\//.exec(endpoint.url)?.[1];
    if (!origin || origin.includes('{') || origin !== url.host) continue;
    const names: string[] = [];
    let pattern = ''; let end = 0;
    for (const match of endpoint.url.matchAll(/\{([^{}]+)\}/g)) {
      pattern += escaped(endpoint.url.slice(end, match.index)) + '([^/{}?#]+)';
      names.push(match[1]); end = match.index! + match[0].length;
    }
    pattern += escaped(endpoint.url.slice(end));
    if (!names.length || names.length > 4) continue;
    const matched = new RegExp(`^${pattern}$`).exec(address);
    if (!matched) continue;
    const params: Record<string, string> = {};
    let valid = true;
    for (let i = 0; i < names.length; i++) {
      const name = names[i], value = matched[i + 1], parameter = endpoint.params[name];
      if (!parameter || !['slug', 'enum', 'int', 'year', 'date'].includes(parameter.type) || paramValue(parameter, value) === null ||
          (params[name] !== undefined && params[name] !== value)) { valid = false; break; }
      params[name] = value;
    }
    if (!valid) continue;
    const built = callUrl(source, endpoint.name, params);
    if ('error' in built || built.url !== address) continue;
    return { source: source.id, endpoint: endpoint.name, params: Object.entries(params).map(([k, v]) => `${k}=${v}`), max_chars: 12000 };
  }
  return null;
}

/** A source description or article lead, kept as an excerpt; never a guessed paraphrase of the headline. */
export function newsDetail(body: string, headline: string): string | null {
  const title = normalized(headline);
  const topic = new Set(title.split(' ').filter((w) => w.length >= 4 && !['this', 'that', 'with', 'from', 'their', 'what', 'news', 'boston'].includes(w)));
  const candidates: Array<{ excerpt: string; score: number }> = [];
  for (const raw of body.split('\n').slice(0, 250)) {
    const line = cleanOutside(raw, 1200);
    const words = line.split(/\s+/);
    if (line.length < 55 || words.length < 9 || !/[.!?…]["'’”)]?$/.test(line) || normalized(line) === title ||
        line.includes(' | ') || /^https?:|^(?:sign in|subscribe|skip to|buy tickets|all rights|copyright|cookie|privacy policy)\b/i.test(line) ||
        /\bofficial (?:web)?site\b|\bsign up for (?:our|the) newsletter\b|\b(?:get|view|find) the latest\b.*\b(?:tickets|scores|schedule|roster)\b|\bexplore .{0,30}packages\b|\bwatch your favou?rite team\b/i.test(line)) continue;
    // Strip a repeated title only when a feed puts it immediately before the substantive description.
    const prose = normalized(line).startsWith(title) && line.startsWith(headline) ? line.slice(headline.length).replace(/^[\s:—–-]+/, '') : line;
    if (prose.length < 55 || prose.split(/\s+/).length < 9) continue;
    const sentences = prose.match(/[^.!?]+(?:[.!?]+(?:["'’”])?|$)/g) ?? [prose];
    let excerpt = prose;
    if (excerpt.length > 600) {
      const caveats = sentences.filter((s) => /\b(?:pending|subject to|reportedly|could|might|would|expected|not (?:yet )?(?:official|confirmed)|if)\b/i.test(s));
      const tail = caveats.slice(-2).join('').trim();
      // A source's condition matters more than another descriptive sentence. Avoid cutting the qualification.
      if (tail.length > 400) continue;
      const budget = 590 - tail.length;
      let lead = sentences.filter((s) => !caveats.includes(s)).join('').trim();
      const boundary = lead.lastIndexOf(' ', budget);
      lead = lead.slice(0, boundary > 0 ? boundary : budget).trimEnd() + '…';
      excerpt = [lead, tail].filter(Boolean).join(' ');
    }
    const tokens = normalized(prose).split(' ');
    const overlap = new Set(tokens.filter((word) => topic.has(word))).size;
    const actions = prose.match(/\b(?:announced?|signed?|acquired?|traded?|released?|hired?|fired?|introduced?|unveiled?|switched?|returned?|wore|wearing|won|beat|hit|smashed?|homered?|died|injured?)\b/gi)?.length ?? 0;
    candidates.push({ excerpt, score: Math.min(4, actions) * 3 + overlap * 2 });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.excerpt ?? null;
}

export function newsPriority(item: NewsItem, now: number): number {
  const published = item.published_at === null ? NaN : Date.parse(item.published_at);
  const old = !Number.isFinite(published) || published > now + 300_000 || now - published > 7 * 86_400_000;
  return (old ? 10 : 0) + ({ report: 0, rumor: 1, analysis: 2, historical: 3 }[item.kind]);
}
