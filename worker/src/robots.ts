// robots.txt and stated usage preferences, applied to every read the Worker makes. A source is checked
// against the same rules before it is listed (scripts/sources.mjs); this checks again before each read,
// from a copy of the file kept for up to a day (RFC 9309, section 2.4).
//
// - A path disallowed for ShortstopBot, or for * when no group names it, is not read.
// - A Content-Signal or Content-Usage line or header that says no to AI input refuses, and so does one that
//   says no to search or to bots while saying nothing about AI input. A no to training alone does not:
//   nothing read here is trained on.
// - A file that cannot be had (a server error, no answer, a redirect off the host list) means nothing is read
//   until it can be, unless an earlier copy is held (RFC 9309, 2.3.1.4). A 4xx means there is no file, and
//   nothing is disallowed (2.3.1.3). A 429 is a 4xx to the RFC, so it disallows nothing either, but it is
//   asked for again after a minute rather than a day, and an earlier copy stands in when held. A 429 on the
//   data itself is still a refusal (fetcher.ts).

/** The product token robots.txt groups are matched against, lower case. */
export const AGENT = 'shortstopbot';

const DAY_MS = 86_400_000;
/** How soon a file that could not be read is asked for again. */
const RETRY_MS = 60_000;
/** RFC 9309 asks a reader to take at least 500 KiB of the file. Past this the rest is left unread. */
const MAX_BYTES = 512 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export type Prefs = Record<string, boolean>;

interface Rule {
  allow: boolean;
  pattern: string;
}
interface Signal {
  pattern: string;
  prefs: Prefs;
}
interface Group {
  agents: string[];
  rules: Rule[];
  pace: Record<string, string>;
  signals: Signal[];
}

/** The UTC minutes of the day a site lets readers visit, from Visit-time. */
export interface Visit {
  from: number;
  to: number;
  text: string;
}

export interface Verdict {
  allowed: boolean;
  /**
   * Why a read is refused, in Shortstop's own words for a log or an answer: never a rule, a name or a time the
   * file wrote, which the source controls. Empty when it is allowed.
   */
  reason: string;
  /**
   * Whether a refusal is aimed at this reader: a group that names it, a usage preference that refuses AI input,
   * search or bots, or the three-makers rule. False for a refusal written for every crawler (the * group), the only
   * one a documented API's own documentation answers (AGENTS.md, 2026-12-16).
   */
  aimed?: boolean;
  /** Seconds the file asks between requests (Crawl-delay, Request-rate), or null. */
  delay: number | null;
  visit: Visit | null;
}

const OPEN: Verdict = { allowed: true, reason: '', delay: null, visit: null };

// The agents that fetch a page for a person's question in an AI assistant, by maker (scripts/sources.mjs
// FETCHER_MAKERS). A file that refuses them by name on a path across three or more makers refuses this kind of
// reader, and so ShortstopBot, though it is not named: reading under an unlisted name would get around a refusal
// aimed at it. One or two makers named is about those makers.
const FETCHER_MAKERS: Readonly<Record<string, string>> = {
  'chatgpt-user': 'OpenAI', 'claude-user': 'Anthropic', 'claude-web': 'Anthropic', 'perplexity-user': 'Perplexity',
  'mistralai-user': 'Mistral', duckassistbot: 'DuckDuckGo', 'meta-externalfetcher': 'Meta', 'amzn-user': 'Amazon',
  'gemini-deep-research': 'Google', 'googleagent-mariner': 'Google', 'google-notebooklm': 'Google',
};
/** How many makers' fetchers refused by name make a refusal of this reader. */
export const MAKERS_REFUSING = 3;

// The usage words a refusal may repeat. Any other name a source writes is its own text, so it is not repeated.
const USAGE_WORDS: ReadonlySet<string> = new Set(['AI input', 'search', 'bots', 'bot', 'ai', 'ai-search', 'ai-crawl', 'automated', 'tdm', 'crawl', 'index']);
/** What a usage refusal says no to, in words Shortstop may repeat: a known word, else "an AI use". */
export function usageWords(no: string): string {
  return USAGE_WORDS.has(no) ? no : 'an AI use';
}

/** A Visit-time window as the times it parsed to, HH:MM-HH:MM: never the rest of the line the file wrote. */
export function visitWords(visit: Visit): string {
  const hhmm = (minutes: number) => `${String(Math.floor(minutes / 60) % 24).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  return `${hhmm(visit.from)}-${hhmm(visit.to)}`;
}

export function parseRobots(text: string): Group[] {
  const groups: Group[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const colon = line.indexOf(':');
    if (!line || colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      if (!lastWasAgent || !current) {
        current = { agents: [], rules: [], pace: {}, signals: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if ((key === 'allow' || key === 'disallow') && current) {
      current.rules.push({ allow: key === 'allow', pattern: value });
    } else if ((key === 'crawl-delay' || key === 'request-rate' || key === 'visit-time') && current) {
      // Not in RFC 9309, but a site that writes them means them.
      current.pace[key] = value;
    } else if (key === 'content-signal' || key === 'content-usage') {
      // Written above every group, a preference is taken to speak to every reader.
      if (!current) {
        current = { agents: ['*'], rules: [], pace: {}, signals: [] };
        groups.push(current);
      }
      const scoped = /^([/*]\S*)\s+(.*)$/.exec(value);
      current.signals.push({ pattern: scoped?.[1] ?? '', prefs: parsePrefs(scoped?.[2] ?? value) });
    }
  }
  return groups;
}

/** "search=yes, ai-train=no" or "train-ai=n" as { search: true, 'ai-train': false }. Unknown values are left out. */
export function parsePrefs(text: string | null | undefined): Prefs {
  const prefs: Prefs = {};
  for (const part of String(text ?? '').split(',')) {
    const m = /^\s*([a-z0-9_.*-]+)\s*=\s*([^;\s]+)/i.exec(part);
    if (!m?.[1] || !m[2]) continue;
    const name = m[1].toLowerCase();
    const said = m[2].toLowerCase();
    if (['y', 'yes', 'true', '?1'].includes(said)) prefs[name] ??= true;
    else if (['n', 'no', 'false', '?0'].includes(said)) prefs[name] = false;
  }
  return prefs;
}

/**
 * What a stated preference refuses this reader, or null. It reads one response to answer one question, as
 * input to an AI's answer, and trains on nothing. A yes to AI input has answered; a no to it refuses; with
 * nothing said about AI input, a no to anything but training (search, bots) refuses.
 */
export function prefsRefuse(prefs: Prefs): string | null {
  const input = prefs['ai-input'] ?? prefs['ai-use'] ?? prefs['ai-output'];
  if (input !== undefined) return input ? null : 'AI input';
  return Object.keys(prefs).find((name) => prefs[name] === false && !name.includes('train')) ?? null;
}

/** A Content-Usage or Content-Signal response header that refuses this reader: the reason, or null. */
export function headerRefuses(headers: Headers): string | null {
  for (const name of ['content-usage', 'content-signal']) {
    const value = headers.get(name);
    const no = value === null ? null : prefsRefuse(parsePrefs(value));
    if (no) return `${name} says no to ${usageWords(no)}`;
  }
  return null;
}

/**
 * Whether a robots.txt path pattern matches a path: from the start, * any run of characters, a final $ for the end,
 * any other character itself. Linear in the path: each piece between the stars is found once, leftmost first,
 * which is never worse than any other placing. A regular expression would backtrack, and a source writes the
 * pattern while a caller writes part of the path (seconds per read for five stars and a long path).
 */
export function patternMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const pieces = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  const first = pieces[0] ?? '';
  if (pieces.length === 1) return anchored ? path === first : path.startsWith(first);
  if (!path.startsWith(first)) return false;
  let at = first.length;
  const lastIndex = pieces.length - 1;
  for (let i = 1; i < lastIndex; i++) {
    const piece = pieces[i] ?? '';
    const found = path.indexOf(piece, at);
    if (found < 0) return false;
    at = found + piece.length;
  }
  const last = pieces[lastIndex] ?? '';
  if (!anchored) return path.indexOf(last, at) >= 0;
  return path.length - last.length >= at && path.endsWith(last);
}

/** The longest Allow or Disallow line of the chosen groups that matches a path; an Allow wins a tie. */
function bestRule(chosen: Group[], path: string): Rule | null {
  let best: Rule | null = null;
  for (const rule of chosen.flatMap((g) => g.rules)) {
    if (!rule.pattern || !patternMatches(rule.pattern, path)) continue;
    if (!best || rule.pattern.length > best.pattern.length || (rule.pattern.length === best.pattern.length && rule.allow)) best = rule;
  }
  return best;
}

/**
 * The makers whose agents that fetch for a person's AI question the file refuses by name on a path: a group naming
 * the agent disallows it (a * refusal names nobody). The script's fetcherMakersRefusing.
 */
export function fetcherMakersRefusing(text: string, path: string): string[] {
  const groups = parseRobots(text);
  const makers = new Set<string>();
  for (const [agent, maker] of Object.entries(FETCHER_MAKERS)) {
    const own = groups.filter((g) => g.agents.includes(agent));
    if (own.length === 0) continue;
    const best = bestRule(own, path);
    if (best && !best.allow) makers.add(maker);
  }
  return [...makers];
}

/** The groups that speak to this reader: the ones that name it, or else the ones for *. */
function groupsFor(groups: Group[], agent: string): { chosen: Group[]; name: string } {
  const own = groups.filter((g) => g.agents.includes(agent));
  return own.length > 0 ? { chosen: own, name: agent } : { chosen: groups.filter((g) => g.agents.includes('*')), name: '*' };
}

/** Whether the file has a group of its own for this agent: a refusal there is aimed at it, not at every crawler. */
export function namesAgent(text: string, agent: string = AGENT): boolean {
  return parseRobots(text).some((g) => g.agents.includes(agent.toLowerCase()));
}

function paceOf(chosen: Group[]): { delay: number | null; visit: Visit | null } {
  const pace: Record<string, string> = Object.assign({}, ...chosen.map((g) => g.pace));
  let delay: number | null = null;
  const crawl = Number.parseFloat(pace['crawl-delay'] ?? '');
  if (Number.isFinite(crawl) && crawl > 0) delay = crawl;
  // Request-rate: <requests>/<seconds>, with an optional unit: 1/5, 1/10s, 6/1m.
  const rate = /^(\d+)\s*\/\s*(\d+)\s*([smh]?)/i.exec(pace['request-rate'] ?? '');
  if (rate?.[1] && rate[2] && Number(rate[1]) > 0) {
    const unit = ({ m: 60, h: 3600 } as Record<string, number>)[(rate[3] ?? '').toLowerCase()] ?? 1;
    const per = (Number(rate[2]) * unit) / Number(rate[1]);
    if (per > (delay ?? 0)) delay = per;
  }
  const window = /^(\d{2})(\d{2})\s*-\s*(\d{2})(\d{2})/.exec(pace['visit-time'] ?? '');
  const visit = window
    ? {
        from: Number(window[1]) * 60 + Number(window[2]),
        to: Number(window[3]) * 60 + Number(window[4]),
        text: pace['visit-time'] ?? '',
      }
    : null;
  return { delay, visit };
}

/** The Allow/Disallow result alone, with its matched rule for the source registry's operator-facing report. */
export function robotsAllows(text: string, path: string, agent: string = AGENT): { allowed: boolean; rule: string; group: string; delay: number | null; visit: Visit | null } {
  const { chosen, name } = groupsFor(parseRobots(text), agent.toLowerCase());
  const best = bestRule(chosen, path);
  return { allowed: !best || best.allow, rule: best ? `${best.allow ? 'Allow' : 'Disallow'}: ${best.pattern}` : 'no rule matches',
    group: name === '*' ? '*' : agent, ...paceOf(chosen) };
}

/** The file's pace for one agent, shared by the Worker and the source registry tools. */
export function robotsPace(text: string, agent: string = AGENT): { delay: number | null; visit: Visit | null } {
  return paceOf(groupsFor(parseRobots(text), agent.toLowerCase()).chosen);
}

/** Longest matching usage lines of the selected groups; a no wins a tie. */
export function robotsSignals(text: string, path: string, agent: string = AGENT): { prefs: Prefs; text: string; refuses: string | null } {
  const { chosen } = groupsFor(parseRobots(text), agent.toLowerCase());
  const lines = chosen.flatMap((g) => g.signals).filter((s) => s.pattern === '' || patternMatches(s.pattern, path));
  const prefs: Prefs = {};
  const longest = lines.length ? Math.max(...lines.map((s) => s.pattern.length)) : -1;
  for (const line of lines.filter((s) => s.pattern.length === longest)) {
    for (const [key, value] of Object.entries(line.prefs)) prefs[key] = prefs[key] === false ? false : value;
  }
  return { prefs, text: Object.entries(prefs).map(([k, v]) => `${k}=${v ? 'yes' : 'no'}`).join(', '), refuses: prefsRefuse(prefs) };
}

/**
 * Whether the file lets this reader read a path (path and query), and at what pace. A refusal says whether it is
 * aimed at this reader (Verdict.aimed): a disallow in a group that names it, a usage preference, or, for
 * ShortstopBot, the three-makers rule. A disallow in the * group is aimed at every crawler, unless one of the
 * others holds for the path too.
 */
export function judge(text: string, path: string, agent: string = AGENT): Verdict {
  const me = agent.toLowerCase();
  const { chosen, name } = groupsFor(parseRobots(text), me);
  const { delay, visit } = paceOf(chosen);

  // Usage preferences for the path: the longest matching line, a no winning a tie.
  let no: string | null = null;
  const lines = chosen.flatMap((g) => g.signals).filter((s) => s.pattern === '' || patternMatches(s.pattern, path));
  if (lines.length > 0) {
    const longest = Math.max(...lines.map((s) => s.pattern.length));
    const prefs: Prefs = {};
    for (const line of lines.filter((s) => s.pattern.length === longest)) {
      for (const [k, v] of Object.entries(line.prefs)) prefs[k] = prefs[k] === false ? false : v;
    }
    no = prefsRefuse(prefs);
  }
  const makers = me === AGENT ? fetcherMakersRefusing(text, path) : [];
  const makersRefuse = makers.length >= MAKERS_REFUSING;
  const byMakers = `robots.txt refuses by name the agents that fetch for a person's AI question from ${makers.length} makers, so this reader too`;

  // The longest matching rule decides; an Allow wins a tie.
  const best = bestRule(chosen, path);
  if (best && !best.allow) {
    const aimed = name !== '*' || no !== null || makersRefuse;
    // An aimed refusal is named for what aims it; the rule's own pattern is the source's text and is not repeated.
    const reason = name !== '*' || (!no && !makersRefuse)
      ? `robots.txt disallows it (group ${name === '*' ? '*' : 'ShortstopBot'})`
      : no ? `robots.txt says no to ${usageWords(no)}` : byMakers;
    return { allowed: false, reason, aimed, delay, visit };
  }
  if (no) return { allowed: false, reason: `robots.txt says no to ${usageWords(no)}`, aimed: true, delay, visit };
  if (makersRefuse) return { allowed: false, reason: byMakers, aimed: true, delay, visit };
  return { allowed: true, reason: '', delay, visit };
}

/** Whether a UTC time falls in a Visit-time window. A window may run past midnight. */
export function inVisit(visit: Visit, at: number): boolean {
  const day = new Date(at);
  const minute = day.getUTCHours() * 60 + day.getUTCMinutes();
  return visit.from <= visit.to ? minute >= visit.from && minute <= visit.to : minute >= visit.from || minute <= visit.to;
}

/** Whether a body is a robots file at all, and not, say, a page a site serves for every address. */
function hasDirectives(text: string): boolean {
  return /^\s*(user-agent|allow|disallow|sitemap|content-signal|content-usage)\s*:/im.test(text);
}

/** A robots.txt answer: its status and body. */
export interface RobotsFile {
  status: number;
  text: string;
}
/** Reads a robots.txt address. Null when there was no answer. */
export type ReadRobots = (url: string) => Promise<RobotsFile | null>;

/**
 * The real reader: the same honest user agent, redirects held to the host list, a time limit, and the body
 * read up to the size limit. A redirect off the list, or too many, comes back as that 3xx status.
 */
export function makeRobotsReader(allow: (url: URL) => boolean, userAgent: string, timeoutMs: number): ReadRobots {
  return async (address) => {
    let url = new URL(address);
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      for (let hop = 0; ; hop++) {
        const res = await fetch(url, { redirect: 'manual', signal, headers: { 'user-agent': userAgent, accept: 'text/plain' } });
        if (REDIRECTS.has(res.status)) {
          await res.body?.cancel().catch(() => {});
          const location = res.headers.get('location');
          let next: URL | null = null;
          try {
            next = location ? new URL(location, url) : null;
          } catch {
            next = null;
          }
          if (!next || !allow(next) || hop === MAX_REDIRECTS) return { status: res.status, text: '' };
          url = next;
          continue;
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return { status: res.status, text: '' };
        }
        return { status: res.status, text: await readText(res) };
      }
    } catch {
      return null;
    }
  };
}

async function readText(res: Response): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = MAX_BYTES - bytes;
    bytes += value.byteLength;
    text += decoder.decode(value.byteLength > room ? value.subarray(0, room) : value, { stream: true });
    if (bytes >= MAX_BYTES) {
      await reader.cancel().catch(() => {});
      break;
    }
  }
  return text + decoder.decode();
}

/** A robots.txt outcome for an origin, and until when it holds. */
export interface RobotsOutcome {
  /** The file's text; '' when there is none; null when it could not be had and no earlier copy is held. */
  text: string | null;
  until: number;
  why: string;
}
type Entry = RobotsOutcome;

/**
 * Asks the one copy every object of the Worker shares (the Reader's, kept in its storage) for an origin's outcome.
 * Null when it cannot answer: the book then reads the file itself.
 */
export type SharedRobots = (origin: string) => Promise<RobotsOutcome | null>;

/** The Reader binding as the engine asks it: the one Durable Object of the Worker that keeps robots.txt outcomes. */
export interface RobotsKeeper { getByName(name: string): { fetch(input: string, init?: RequestInit): Promise<Response> } }

/**
 * The shared store of a Worker that has a Reader: POST https://reader/robots { origin, hosts } (reader/reader.ts).
 * An answer that is not an outcome is null, and the book reads the file itself. No Reader: undefined, so a book
 * keeps its own copies as before.
 */
export function readerRobots(reader: RobotsKeeper | undefined, hosts: string[]): SharedRobots | undefined {
  if (!reader) return undefined;
  return async (origin) => {
    const res = await reader.getByName('reader').fetch('https://reader/robots', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ origin, hosts }),
    });
    if (!res.ok) return null;
    const got = (await res.json()) as Partial<RobotsOutcome> | null;
    if (!got || typeof got !== 'object' || (typeof got.text !== 'string' && got.text !== null) || typeof got.until !== 'number') return null;
    return { text: got.text, until: got.until, why: typeof got.why === 'string' ? got.why : '' };
  };
}

/**
 * One reader's copies of the robots.txt files it has needed, by origin. A copy is kept for a day; one that
 * could not be read is asked for again after a minute, and an earlier copy, when held, stands in for it.
 * Reads that need the same file at once share one request. With a shared store, the outcome comes from it and is
 * kept until the store's own time, so every Room and the Board read one origin's file about once a day between them.
 */
export class RobotsBook {
  private readonly held = new Map<string, Entry>();
  private readonly pending = new Map<string, Promise<Entry>>();
  private readonly read: ReadRobots;
  private readonly now: () => number;
  private readonly shared: SharedRobots | undefined;

  constructor(read: ReadRobots, now: () => number = Date.now, shared?: SharedRobots) {
    this.read = read;
    this.now = now;
    this.shared = shared;
  }

  async check(target: URL): Promise<Verdict> {
    // RFC 9309: the file itself may always be read.
    if (target.pathname === '/robots.txt') return OPEN;
    const entry = await this.entry(target.origin);
    if (entry.text === null) return { allowed: false, reason: entry.why, delay: null, visit: null };
    const verdict = judge(entry.text, target.pathname + target.search);
    if (verdict.allowed && verdict.visit && !inVisit(verdict.visit, this.now())) {
      return { ...verdict, allowed: false, reason: `robots.txt allows visits only ${visitWords(verdict.visit)} UTC` };
    }
    return verdict;
  }

  private entry(origin: string): Promise<Entry> {
    const have = this.held.get(origin);
    if (have && this.now() < have.until) return Promise.resolve(have);
    let waiting = this.pending.get(origin);
    if (!waiting) {
      waiting = this.refresh(origin, have).finally(() => this.pending.delete(origin));
      this.pending.set(origin, waiting);
    }
    return waiting;
  }

  private async refresh(origin: string, have: Entry | undefined): Promise<Entry> {
    if (this.shared) {
      let from: RobotsOutcome | null = null;
      try {
        from = await this.shared(origin);
      } catch {
        from = null;
      }
      const at = this.now();
      if (from && (typeof from.text === 'string' || from.text === null) && Number.isFinite(from.until) && from.until > at) {
        // Never kept past a day from now (RFC 9309, 2.4), and a failure no longer than its minute.
        const entry: Entry = { text: from.text, until: Math.min(from.until, at + DAY_MS), why: typeof from.why === 'string' ? from.why : '' };
        this.held.set(origin, entry);
        return entry;
      }
    }
    let got: RobotsFile | null;
    try {
      got = await this.read(`${origin}/robots.txt`);
    } catch {
      got = null;
    }
    const at = this.now();
    let entry: Entry;
    if (got && got.status >= 200 && got.status < 300) {
      entry = { text: hasDirectives(got.text) ? got.text : '', until: at + DAY_MS, why: '' };
    } else if (got && got.status === 429) {
      // Some load balancers answer 429 for every path but the data (seen on a live odds API): no file, for now.
      entry = { text: have && have.text !== null ? have.text : '', until: at + RETRY_MS, why: '' };
    } else if (got && got.status >= 400 && got.status < 500) {
      entry = { text: '', until: at + DAY_MS, why: '' };
    } else {
      const why = got ? `robots.txt could not be read (it answered ${got.status})` : 'robots.txt could not be read (no answer)';
      entry = { text: have && have.text !== null ? have.text : null, until: at + RETRY_MS, why };
    }
    this.held.set(origin, entry);
    return entry;
  }
}
