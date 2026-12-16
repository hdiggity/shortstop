// The Reader: one Durable Object through which every read of a registry source goes, so the rules that keep the
// reader polite are kept in one place. The Worker has already checked the call against the registry and built
// the address (rules.ts callUrl and builtUrlOk); this object reads it, or says why not:
//
// 1. A refusal is not asked again while it is held: a bot block (a challenge or a block page) or a usage refusal
//    holds the host and the source a day; any other refusal (401, 403, 451, a sign-in page) holds only the address
//    that answered it, a day, or ten minutes when a caller's value is in it, since anyone can write a value a
//    firewall refuses.
// 2. A copy younger than its time to live is served, with its original age. Public source copies may also live in
//    the data center's Cache API through an idle object's eviction; caller-valued addresses stay in memory only.
// 3. robots.txt for the address's origin, kept as worker/src/robots.ts's RobotsBook keeps it: a day for a file
//    (or for a 4xx, which means there is none), a minute after a 429 (no file for now), and after a 5xx, no answer
//    or a redirect off the source's hosts nothing is read for a minute unless an earlier copy is held. A disallowed
//    path is refused unless the source is a documented API that names its documentation; a usage signal that
//    refuses AI input, search or bots refuses whatever the basis, and so does the three-makers rule; outside a
//    Visit-time window the read waits. Every object of the Worker shares these outcomes through POST /robots.
// 4. One read in flight a host, at least a second apart, longer when robots.txt or the registry asks. A wait of
//    up to five seconds is waited out; a longer one is answered busy. An expired copy is never returned.
// 5. At most 20 reads a minute and 10,000 a day (from 00:00 UTC) of every host together, robots.txt included, and
//    of those at most 6 a minute and 1,500 a day for one caller, 10 and 3,000 for one IPv6 /48, when the Worker names
//    the caller (`client`, clientTag in mcp/limit.ts), so one caller asking for many uncached reads cannot spend the
//    budget for everyone. A copy served again costs nothing.
// 6. GET with the one honest user agent, an Accept for the format, and a signature on every hop once
//    BOT_SIGNING_JWK is set (worker/src/sign.ts); no header from the caller; 8 seconds; at most 3 redirects, each
//    to a host of the source and each checked against its own origin's robots.txt; the body stopped at 2 MiB.
// 7. 401, 403, 451, a challenge or a sign-in page, or a header that refuses AI use: refused, held as step 1 says,
//    never retried around; a 401, 403 or 451 whose first 32 KiB is a bot defence's block page is a bot block. 429:
//    the host paused until its Retry-After (at least a minute). 5xx or a timeout: source-down. A reason is in
//    Shortstop's words: nothing a source wrote (a rule, a name, a time, a host) is repeated.
// 8. The body converted here (convert.ts), not in the Worker, then cleaned (mcp/answer.ts cleanBody), picked and
//    cut. Durable Object storage keeps refusals, host pauses, robots outcomes and the global day's read count/window;
//    successful copies use Cache API. Caller shares stay in memory only.

import type { SyncKvStorage } from '@cloudflare/workers-types';
import { USER_AGENT, allowHosts } from '../fetcher.ts';
import { cleanBody } from '../mcp/answer.ts';
import { headerRefuses, inVisit, judge, makeRobotsReader, visitWords } from '../robots.ts';
import type { ReadRobots, RobotsOutcome, Visit } from '../robots.ts';
import { requestSigner } from '../sign.ts';
import { PUSH_HOSTS, handlePushRefusal } from '../push-refusals.ts';
import { MAX_HOLD_UNTIL, blockPage, retryAfterUntil, signInPage, signInUrl } from '../source-refusal.ts';
import { SOURCE_HOSTS, handleSourceRefusal, sourceAddressKey } from '../source-refusals.ts';
import { CONVERT_MAX, FORMATS, convert, outline, pickJson, slice } from './convert.ts';
import type { BodyFormat } from './convert.ts';
import { SourceCopies, copyKey, freshCopy, sourceLife } from './cache.ts';
import type { OpenCopyCache } from './cache.ts';

export const LIMITS = {
  perMinute: 20,
  perDay: 10_000,
  maxBody: 2_097_152,
  /** How much of a 401, 403 or 451 body is read to tell a bot defence's block page from the site's own refusal. */
  blockPageBytes: 32_768,
  convertMax: CONVERT_MAX,
  timeoutMs: 8_000,
  maxHops: 3,
  minGapS: 1,
  waitMaxS: 5,
  refusalHoldS: 86_400,
  valueRefusalHoldS: 600,
  robotsTtlS: 86_400,
  robotsRetryS: 60,
  ttlMinS: 30,
  ttlMaxS: 3_600,
  cacheEntries: 200,
  cacheBytes: 25_165_824,
  /** One caller's share of the budget, and one IPv6 /48's, and the most callers the shares hold. */
  callerPerMinute: 6,
  callerPerDay: 1_500,
  widePerMinute: 10,
  widePerDay: 3_000,
  shareEntries: 4_096,
} as const;

// clientTag in mcp/limit.ts: the caller, then its IPv6 /48 if any.
const CLIENT = /^[0-9a-f]{16}(?:-[0-9a-f]{16})?$/;

export interface ReadRequest {
  sourceId: string;
  url: string;
  hosts: string[];
  basis: string | null;
  hasDocs: boolean;
  format: BodyFormat;
  cadenceS: number | null;
  crawlDelayS: number | null;
  pick?: string;
  offset: number;
  maxChars: number;
  /** Whether the address holds a value the caller chose (a parameter given, not a default). */
  callerValues?: boolean;
  /** The caller's tag (clientTag in mcp/limit.ts), counted for its share of the budget; absent, only the budget counts. */
  client?: string;
}

export type ReadReply =
  | {
      ok: true;
      text: string;
      total: number;
      offset: number;
      returned: number;
      truncated: boolean;
      nextOffset: number | null;
      fields: string[];
      partial: boolean;
      readAt: string;
      ageS: number;
      /** The source's original freshness deadline; current replies always include it. */
      expiresAt?: string;
      /** False only for a just-validated response that can answer this request but cannot be held. */
      reusable?: boolean;
      stale?: boolean; // accepted for defensive parsing of older replies; current successes are always fresh
      finalUrl: string;
      contentType: string;
    }
  | { ok: false; code: 'refused' | 'source-down' | 'busy' | 'not-covered'; reason: string; retryAfterS?: number };

type Failure = Extract<ReadReply, { ok: false }>;

export interface ReaderDeps {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  sign?: (url: URL) => Promise<Record<string, string>>;
  /** The platform cache, or a bounded in-memory fake in tests. Missing/unavailable caching is harmless. */
  openCache?: OpenCopyCache;
  /** Test-only replacement of the compiled push-host list; no request can change it. */
  pushHosts?: readonly string[];
  /** Test-only replacement of the compiled live-adapter host list. */
  sourceHosts?: readonly string[];
}

const DAY_MS = 86_400_000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const ACCEPT: Record<BodyFormat, string> = {
  json: 'application/json, application/geo+json;q=0.9, */*;q=0.1',
  html: 'text/html, application/xhtml+xml;q=0.9, */*;q=0.1',
  xml: 'application/xml, text/xml;q=0.9, */*;q=0.1',
  rss: 'application/rss+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.1',
  atom: 'application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.1',
  csv: 'text/csv, text/plain;q=0.9, */*;q=0.1',
  text: 'text/plain, */*;q=0.1',
};
const BINARY = /^(image|audio|video|font)\/|^application\/(pdf|zip|gzip|x-gzip|octet-stream|x-tar|x-7z-compressed|wasm|msword|vnd\.ms-|vnd\.openxmlformats|x-protobuf|protobuf)/;

/** A robots.txt outcome, as RobotsBook keeps it: the file's text, '' for none, null when it could not be had. */
type RobotsEntry = RobotsOutcome;

interface Refusal {
  until: number;
  reason: string;
}

/**
 * A read, converted, cleaned (mcp/answer.ts cleanBody) and kept in memory. Everything a call costs that does not
 * depend on the call is done once, when it is read: a copy served again is only picked and cut.
 */
export interface Copy {
  /** The converted body, already cleaned. */
  text: string;
  /** The parsed JSON when the body is JSON, for picks. */
  value?: unknown;
  json: boolean;
  fields: string[];
  partial: boolean;
  readAt: number;
  expires: number;
  finalUrl: string;
  contentType: string;
  /** Every checked redirect hop, so a cached copy cannot go around a later refusal or visit window. */
  via?: string[];
  /** Legacy cache metadata only. It never authorizes reuse past expires. */
  staleAllowed?: boolean;
}

/**
 * The read copies, least recently used first, held to LIMITS.cacheEntries and LIMITS.cacheBytes. A copy weighs its
 * text, and a JSON copy three times that, for the parsed form kept beside it.
 */
export class CopyCache {
  private readonly copies = new Map<string, Copy>();
  private size = 0;

  get(key: string): Copy | undefined {
    const copy = this.copies.get(key);
    if (copy) {
      this.copies.delete(key);
      this.copies.set(key, copy);
    }
    return copy;
  }

  set(key: string, copy: Copy): void {
    this.drop(key);
    if (weight(copy) > LIMITS.cacheBytes) return;
    this.copies.set(key, copy);
    this.size += weight(copy);
    for (const oldest of this.copies.keys()) {
      if (this.copies.size <= LIMITS.cacheEntries && this.size <= LIMITS.cacheBytes) break;
      this.drop(oldest);
    }
  }

  /** How many copies are held, and their weight: characters of text, a JSON copy's counted three times. */
  held(): { entries: number; chars: number } {
    return { entries: this.copies.size, chars: this.size };
  }

  drop(key: string): void {
    const copy = this.copies.get(key);
    if (!copy) return;
    this.copies.delete(key);
    this.size -= weight(copy);
  }
}

/** What a copy counts against the cache: its text, and for JSON about twice that again for the parsed value. */
const weight = (copy: Copy): number => copy.text.length * (copy.json ? 3 : 1);

interface DailyReads {
  day: number;
  reads: number;
  recent: number[];
}

/** Reads upstream: a sliding minute and UTC day; only the global budget receives storage, never caller shares. */
export class Budget {
  private readonly perMinute: number;
  private readonly perDay: number;
  private readonly whose: string;
  private recent: number[] = [];
  private day = -1;
  private today = 0;
  private restored: boolean;
  private readonly store: Pick<SyncKvStorage, 'get' | 'put'> | undefined;

  constructor(perMinute: number = LIMITS.perMinute, perDay: number = LIMITS.perDay, whose = "the reader's",
    store?: Pick<SyncKvStorage, 'get' | 'put'>) {
    this.perMinute = perMinute;
    this.perDay = perDay;
    this.whose = whose;
    this.store = store;
    this.restored = this.restore();
  }

  /** Whether a read may go now, without counting it. */
  check(now: number): { ok: true } | Failure {
    if (!this.restored) this.restored = this.restore();
    if (!this.restored) return this.unavailable();
    const day = Math.floor(now / DAY_MS);
    if (this.store && (!Number.isSafeInteger(now) || now < 0 || day < this.day || this.recent.some((at) => at > now))) {
      return this.unavailable(); // a backward clock never renews a persisted day or sliding minute
    }
    if (day !== this.day) {
      this.day = day;
      this.today = 0;
    }
    this.recent = this.recent.filter((at) => at > now - 60_000);
    if (this.today >= this.perDay) {
      return { ok: false, code: 'busy', reason: `${this.whose} ${this.perDay} reads for today are spent`, retryAfterS: seconds((day + 1) * DAY_MS - now) };
    }
    if (this.recent.length >= this.perMinute) {
      return { ok: false, code: 'busy', reason: `${this.whose} ${this.perMinute} reads a minute are spent`, retryAfterS: seconds((this.recent[0] ?? now) + 60_000 - now) };
    }
    return { ok: true };
  }

  /** Counts a read when one may go now. */
  take(now: number): { ok: true } | Failure {
    const may = this.check(now);
    if (may.ok) {
      try {
        // Synchronous SQLite KV and the runtime's output gate commit this admission before any outbound fetch.
        this.store?.put('budget:day', { day: this.day, reads: this.today + 1, recent: [...this.recent, now] } satisfies DailyReads);
      } catch {
        this.restored = false; // a failed put may have committed: re-read before any later admission
        return this.unavailable(); // no upstream read or caller-share charge when the durable admission failed
      }
      this.recent.push(now);
      this.today += 1;
    }
    return may;
  }

  private restore(): boolean {
    if (!this.store) return true;
    try {
      const saved = this.store.get<Partial<DailyReads>>('budget:day');
      if (saved === undefined) return true;
      if (!saved || typeof saved !== 'object' || Array.isArray(saved) || Object.keys(saved).length !== 3 ||
          typeof saved.day !== 'number' || !Number.isSafeInteger(saved.day) || saved.day < 0 ||
          typeof saved.reads !== 'number' || !Number.isSafeInteger(saved.reads) || saved.reads < 0 ||
          !Array.isArray(saved.recent) || saved.recent.length > this.perMinute || saved.recent.some((at, i, all) =>
            typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0 || (i > 0 && at < all[i - 1]!) ||
            Math.floor(at / DAY_MS) > saved.day!)) return false;
      this.day = saved.day;
      this.today = saved.reads;
      this.recent = [...saved.recent];
      return true;
    } catch {
      return false;
    }
  }

  private unavailable(): Failure {
    return { ok: false, code: 'busy', reason: `${this.whose} daily read count is unavailable`, retryAfterS: 60 };
  }
}

/**
 * Each named caller's share of the budget: its own, and its IPv6 /48's when the tag carries one. At most
 * shareEntries of each are held, the least recently used going first (a caller let go starts its share again).
 */
export class Shares {
  private readonly own = new Map<string, Budget>();
  private readonly wide = new Map<string, Budget>();
  private readonly maxEntries: number;

  constructor(maxEntries: number = LIMITS.shareEntries) {
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.own.size + this.wide.size;
  }

  /** Whether the caller's shares have room for a read now, without counting it. No caller: always. */
  check(client: string | undefined, now: number): { ok: true } | Failure {
    for (const budget of this.budgets(client)) {
      const may = budget.check(now);
      if (!may.ok) return may;
    }
    return { ok: true };
  }

  /** Counts a read against the caller's shares when they have room. */
  take(client: string | undefined, now: number): { ok: true } | Failure {
    const may = this.check(client, now);
    if (may.ok) for (const budget of this.budgets(client)) budget.take(now);
    return may;
  }

  private budgets(client: string | undefined): Budget[] {
    if (client === undefined) return [];
    const [own = '', wide] = client.split('-');
    const out = [this.held(this.own, own, () => new Budget(LIMITS.callerPerMinute, LIMITS.callerPerDay, "this caller's"))];
    if (wide !== undefined) out.push(this.held(this.wide, wide, () => new Budget(LIMITS.widePerMinute, LIMITS.widePerDay, "this caller's IPv6 /48's")));
    return out;
  }

  private held(map: Map<string, Budget>, key: string, make: () => Budget): Budget {
    let budget = map.get(key);
    if (budget) {
      map.delete(key); // to the end: the most recently used
    } else {
      budget = make();
      while (map.size >= this.maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    }
    map.set(key, budget);
    return budget;
  }
}

interface HostPace {
  /** Earliest time the next read may start. */
  nextAt: number;
  /** Settles when the latest read given a turn has finished. */
  tail: Promise<void>;
  pausedUntil: number;
  pauseWhy: string;
}

/** Fetched, then converted: the copy, or why there is none. */
type Load = { copy: Copy; fresh?: boolean } | Failure;

// A plain class with a fetch method, like Room and Board, so node tests can run it.
export class Reader {
  private readonly store: SyncKvStorage;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly sign: ((url: URL) => Promise<Record<string, string>>) | undefined;
  private readonly pushHosts: readonly string[];
  private readonly sourceHosts: readonly string[];
  private readonly cache = new CopyCache();
  private readonly sharedCopies: SourceCopies;
  private readonly budget: Budget;
  private readonly shares = new Shares();
  private readonly robots = new Map<string, RobotsEntry>();
  private readonly robotsPending = new Map<string, Promise<RobotsEntry | Failure>>();
  private readonly refusals = new Map<string, Refusal>();
  private readonly hosts = new Map<string, HostPace>();
  private readonly loading = new Map<string, Promise<Load>>();

  constructor(
    ctx: { storage: { kv: SyncKvStorage } },
    env?: { BOT_SIGNING_JWK?: string },
    deps: ReaderDeps = {},
  ) {
    this.store = ctx.storage.kv;
    this.budget = new Budget(LIMITS.perMinute, LIMITS.perDay, "the reader's", this.store);
    this.fetchFn = deps.fetch ?? ((input, init) => fetch(input, init));
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
    this.sign = deps.sign ?? requestSigner(env?.BOT_SIGNING_JWK);
    this.sharedCopies = new SourceCopies(deps.openCache);
    this.pushHosts = deps.pushHosts ?? PUSH_HOSTS;
    this.sourceHosts = deps.sourceHosts ?? SOURCE_HOSTS;
  }

  async fetch(request: Request): Promise<Response> {
    const route = new URL(request.url).pathname;
    if (route === '/source-refusal') return handleSourceRefusal(request, this.sourceHosts, {
      now: this.now,
      held: (key) => this.refusal(key),
      hold: (key, value) => { this.refusals.set(key, value); this.store.put(`refused:${key}`, value); },
      paused: (host) => {
        const pace = this.pace(host);
        return pace.pausedUntil > this.now() ? { until: pace.pausedUntil, reason: pace.pauseWhy } : null;
      },
      pause: (host, until) => this.pauseHost(host, until),
    });
    if (route === '/push-refusal') return handlePushRefusal(request, this.pushHosts, {
      now: this.now,
      held: (host) => {
        const refusal = this.refusal(`host:${host}`);
        const pace = this.pace(host);
        return pace.pausedUntil > this.now() && pace.pausedUntil > (refusal?.until ?? 0)
          ? { until: pace.pausedUntil, reason: pace.pauseWhy } : refusal;
      },
      hold: (host, value) => {
        this.refusals.set(`host:${host}`, value);
        this.store.put(`refused:host:${host}`, value);
      },
    });
    if (route !== '/read' && route !== '/robots') return answer({ ok: false, code: 'refused', reason: 'the reader answers POST /read and POST /robots only' }, 404);
    if (request.method !== 'POST') return answer({ ok: false, code: 'refused', reason: 'the reader answers POST /read and POST /robots only' }, 405);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return answer({ ok: false, code: 'refused', reason: 'the read was not asked for as JSON' }, 400);
    }
    if (route === '/robots') return this.sharedRobots(body);
    const asked = readRequest(body);
    if (typeof asked === 'string') return answer({ ok: false, code: 'refused', reason: `the read was asked for wrongly: ${asked}` }, 400);
    try {
      return answer(await this.read(asked));
    } catch (err) {
      // The cause stays out of the answer and the log: it may hold a source's words.
      console.error(`reader: ${err instanceof Error ? err.name : 'error'} on a read`);
      return answer({ ok: false, code: 'source-down', reason: 'the reader failed on this read' });
    }
  }

  private async read(asked: ReadRequest): Promise<ReadReply> {
    let target: URL;
    try {
      target = new URL(asked.url);
    } catch {
      return refused('that is not an address');
    }
    if (target.protocol === 'wss:') return { ok: false, code: 'not-covered', reason: 'a stream is not read here' };
    if (!allowHosts(asked.hosts)(target)) return refused(`${target.hostname || 'that address'} is not one of this source's hosts`);

    // 1. Refusal memory.
    const held = this.refusal(`source:${asked.sourceId}`) ?? await this.heldAt(target);
    if (held) return refused(held.reason);
    const paused = this.paused(target.hostname);
    if (paused) return paused;

    // 2. A copy young enough.
    const key = copyKey(asked, target);
    const copy = this.cache.get(key);
    if (copy && freshCopy(copy, this.now())) {
      const policy = await this.copyPolicy(copy, asked);
      if (policy) return policy;
      if (freshCopy(copy, this.now())) return this.reply(copy, asked);
    }
    if (copy) this.cache.drop(key);

    // 3 to 8, shared by every caller asking for the same address at once.
    let pending = this.loading.get(key);
    if (!pending) {
      pending = this.restoreOrLoad(target, asked, key).finally(() => this.loading.delete(key));
      this.loading.set(key, pending);
    }
    const got = await pending;
    if ('copy' in got) return this.reply(got.copy, asked, got.fresh === true);
    return got;
  }

  private async restoreOrLoad(target: URL, asked: ReadRequest, key: string): Promise<Load> {
    const copy = await this.sharedCopies.get(key, asked, this.now());
    if (copy && freshCopy(copy, this.now())) {
      const policy = await this.copyPolicy(copy, asked);
      if (policy) return policy;
      if (freshCopy(copy, this.now())) {
        this.cache.set(key, copy);
        return { copy };
      }
    }
    return this.load(target, asked, key);
  }

  /** The same refusal and robots checks apply to held copies, including the final redirect destination. */
  private async copyPolicy(copy: Copy, asked: ReadRequest): Promise<Failure | undefined> {
    const source = this.refusal(`source:${asked.sourceId}`);
    if (source) return refused(source.reason);
    for (const address of copy.via ?? [...new Set([asked.url, copy.finalUrl])]) {
      const url = new URL(address);
      if (!allowHosts(asked.hosts)(url)) return refused('a held copy is off this source\'s hosts');
      const held = await this.heldAt(url);
      if (held) return refused(held.reason);
      const paused = this.paused(url.hostname);
      if (paused) return paused;
      const rules = await this.robotsCheck(url, asked);
      if ('code' in rules) return rules;
    }
    return undefined;
  }

  /** Steps 3 to 8 for one address: robots.txt, pace, budget, the read and its redirects, the conversion. */
  private async load(first: URL, asked: ReadRequest, key: string): Promise<Load> {
    let url = first;
    const via: string[] = [];
    let signal: AbortSignal | null = null;
    for (let hop = 0; ; hop++) {
      // A redirect never leads back to a host, or an address, that refused a read while it is held.
      const held = hop > 0 ? await this.heldAt(url) : null;
      if (held) return refused(held.reason);
      const paused = this.paused(url.hostname);
      if (paused) return paused;
      const rules = await this.robotsCheck(url, asked);
      if ('code' in rules) return rules;
      via.push(url.href);
      const gapS = Math.max(LIMITS.minGapS, rules.delay ?? 0, asked.crawlDelayS ?? 0);

      const room = this.room(asked.client);
      if (!room.ok) return room;
      const turn = await this.turn(url.hostname, gapS);
      if (typeof turn !== 'function') return turn;
      try {
        const spent = this.spend(asked.client);
        if (!spent.ok) return spent;
        signal ??= AbortSignal.timeout(LIMITS.timeoutMs); // one limit for every hop and the body
        const host = url.hostname;
        const startedAt = this.now();
        const signed = this.sign ? await this.sign(url) : {};
        let res: Response;
        let receivedAt: number;
        try {
          res = await this.fetchFn(url, {
            method: 'GET',
            redirect: 'manual',
            signal,
            headers: { ...signed, accept: ACCEPT[asked.format], 'user-agent': USER_AGENT },
          });
          receivedAt = this.now();
        } catch (err) {
          const late = signal.aborted || (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'));
          return { ok: false, code: 'source-down', reason: `${host} ${late ? 'did not answer in time' : 'did not answer'}` };
        }

        const usage = headerRefuses(res.headers);
        if (usage) {
          await discard(res);
          return this.refuse(url, asked, `${host}: ${usage}`, 'host');
        }
        if (res.headers.has('cf-mitigated')) {
          await discard(res);
          return this.refuse(url, asked, `${host} answered with a challenge`, 'host');
        }
        if (res.status === 401 || res.status === 403 || res.status === 451) {
          // A bot defence's block page is a bot block, which holds the host as a challenge does. Any other refusal
          // holds only the address that answered it.
          if (blockPage(await readHead(res, LIMITS.blockPageBytes))) {
            return this.refuse(url, asked, `${host} answered with a page that blocks bots`, 'host');
          }
          return this.refuse(url, asked, `${host} refused the read (it answered ${res.status})`, 'address');
        }
        if (res.status === 429) {
          void res.body?.cancel().catch(() => {});
          this.pauseHost(host, retryAfterUntil(res.headers.get('retry-after'), this.now()));
          const pace = this.pace(host);
          return { ok: false, code: 'busy', reason: pace.pauseWhy, retryAfterS: seconds(pace.pausedUntil - this.now()) };
        }
        if (REDIRECTS.has(res.status)) {
          await discard(res);
          const location = res.headers.get('location');
          let next: URL | null = null;
          try {
            next = location ? new URL(location, url) : null;
          } catch {
            next = null;
          }
          if (!next) return { ok: false, code: 'source-down', reason: `${host} redirected to no address` };
          if (signInUrl(next)) return this.refuse(url, asked, `${host} sent the read to a sign-in page`, 'address');
          if (!allowHosts(asked.hosts)(next)) return refused(`${host} redirected off this source's hosts`);
          if (hop >= LIMITS.maxHops) return refused(`${host} redirected more than ${LIMITS.maxHops} times`);
          url = next;
          continue;
        }
        if (res.status < 200 || res.status > 299) {
          await discard(res);
          return { ok: false, code: 'source-down', reason: `${host} answered ${res.status}` };
        }

        const contentType = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
        if (BINARY.test(contentType)) {
          await discard(res);
          return { ok: false, code: 'source-down', reason: `${host} answered with ${contentType}, which is not text` };
        }
        const body = await readBody(res, LIMITS.maxBody);
        if (body === 'too-big') return { ok: false, code: 'source-down', reason: `${host}'s answer is over 2 MiB` };
        if (body === 'binary') return { ok: false, code: 'source-down', reason: `${host} answered with something that is not text` };
        if (signInPage(body, asked.format)) return this.refuse(url, asked, `${host} answered with a sign-in page`, 'address');

        const converted = convert(body, asked.format);
        if (asked.format === 'json' && converted.json === undefined) {
          return { ok: false, code: 'source-down', reason: `${host} answered with something that is not JSON` };
        }
        const now = this.now();
        const { ttlS, staleAllowed, usable } = sourceLife(res.headers,
          Math.max(LIMITS.ttlMinS, asked.cadenceS ?? 0, rules.delay ?? 0, asked.crawlDelayS ?? 0), LIMITS.ttlMaxS, now, receivedAt);
        if (!usable || receivedAt < startedAt || now - startedAt > LIMITS.timeoutMs) return noFreshResponse();
        const copy: Copy = {
          text: cleanBody(converted.text),
          value: converted.json,
          json: converted.json !== undefined,
          fields: converted.json === undefined ? [] : outline(converted.json),
          partial: converted.partial,
          readAt: ttlS > 0 ? receivedAt : now,
          expires: ttlS > 0 ? Math.floor(now + ttlS * 1000) : now,
          finalUrl: url.href,
          contentType,
          via,
          staleAllowed,
        };
        if (ttlS > 0) {
          this.cache.set(key, copy);
          await this.sharedCopies.put(key, asked, copy, this.now());
        } else {
          this.cache.drop(key);
        }
        return { copy, fresh: true };
      } finally {
        turn();
      }
    }
  }

  /** The answer from a copy: picked and cut for this caller. Only a pick's own text is cleaned here. */
  private reply(copy: Copy, asked: ReadRequest, fresh = false): ReadReply {
    const text = asked.pick && copy.json ? cleanBody(JSON.stringify(pickJson(copy.value, asked.pick)) ?? '') : copy.text;
    const part = slice(text, asked.offset, asked.maxChars);
    const now = this.now();
    if (!freshCopy(copy, now, fresh)) return noFreshResponse();
    return {
      ok: true,
      text: part.text,
      total: part.total,
      offset: part.offset,
      returned: part.returned,
      truncated: part.truncated,
      nextOffset: part.nextOffset,
      fields: copy.fields,
      partial: copy.partial,
      readAt: new Date(copy.readAt).toISOString(),
      ageS: Math.floor((now - copy.readAt) / 1000),
      expiresAt: new Date(copy.expires).toISOString(),
      reusable: copy.expires > copy.readAt,
      stale: false,
      finalUrl: copy.finalUrl,
      contentType: copy.contentType,
    };
  }

  /** Whether the budget, and the caller's shares, have room for a read now, without counting it. */
  private room(client: string | undefined): { ok: true } | Failure {
    const now = this.now();
    const room = this.budget.check(now);
    return room.ok ? this.shares.check(client, now) : room;
  }

  /** Counts one read against the budget and the caller's shares, when all have room. */
  private spend(client: string | undefined): { ok: true } | Failure {
    const now = this.now();
    const mine = this.shares.check(client, now);
    if (!mine.ok) return mine;
    const spent = this.budget.take(now);
    if (spent.ok) this.shares.take(client, now);
    return spent;
  }

  // ---- step 3: robots.txt ----

  /** What robots.txt lets this read do: its delay, or why the read does not go. */
  private async robotsCheck(url: URL, asked: ReadRequest): Promise<{ delay: number | null } | Failure> {
    const host = url.hostname;
    const entry = await this.robotsFile(url.origin, asked.hosts, asked.client);
    if ('code' in entry) return entry;
    if (entry.text === null) {
      return { ok: false, code: 'source-down', reason: `${host}: ${entry.why}, so nothing is read there yet`, retryAfterS: seconds(entry.until - this.now()) };
    }
    const path = url.pathname + url.search;
    const verdict = judge(entry.text, path);
    // A documented API's own documentation invites programs; a robots.txt refusal written for every crawler (the *
    // group) does not speak to it. One aimed at this reader does, documented API or not: a group that names it, a
    // usage preference that refuses AI input, search or bots, or the three-makers rule.
    if (!verdict.allowed && !(asked.basis === 'documented-api' && asked.hasDocs && verdict.aimed === false)) return refused(`${host}: ${verdict.reason}`);
    if (verdict.visit && !inVisit(verdict.visit, this.now())) {
      return { ok: false, code: 'busy', reason: `${host}: robots.txt allows visits only ${visitWords(verdict.visit)} UTC`, retryAfterS: untilVisit(verdict.visit, this.now()) };
    }
    return { delay: verdict.delay };
  }

  private async robotsFile(origin: string, hosts: string[], client?: string): Promise<RobotsEntry | Failure> {
    const host = new URL(origin).hostname;
    const refusal = await this.heldAt(new URL(`${origin}/robots.txt`));
    const paused = this.pace(host);
    if (refusal || paused.pausedUntil > this.now()) return { text: null,
      until: Math.max(refusal?.until ?? 0, paused.pausedUntil), why: refusal?.reason ?? paused.pauseWhy };
    let have = this.robots.get(origin);
    if (!have) {
      have = this.store.get<RobotsEntry>(`robots:${origin}`);
      if (have) this.robots.set(origin, have);
    }
    if (have && this.now() < have.until) return have;
    let waiting = this.robotsPending.get(origin);
    if (!waiting) {
      const spent = this.spend(client);
      if (!spent.ok) return spent;
      const read = makeRobotsReader(allowHosts(hosts), USER_AGENT, LIMITS.timeoutMs);
      waiting = this.robotsRefresh(origin, have, read).finally(() => this.robotsPending.delete(origin));
      this.robotsPending.set(origin, waiting);
    }
    return waiting;
  }

  /** RobotsBook's rules for one answer (worker/src/robots.ts), the outcome written to storage. */
  private async robotsRefresh(origin: string, have: RobotsEntry | undefined, read: ReadRobots): Promise<RobotsEntry> {
    let got: Awaited<ReturnType<ReadRobots>>;
    try {
      got = await read(`${origin}/robots.txt`);
    } catch {
      got = null;
    }
    const at = this.now();
    const earlier = have && have.text !== null ? have.text : null;
    let entry: RobotsEntry;
    if (got && got.status >= 200 && got.status < 300) {
      entry = { text: hasDirectives(got.text) ? got.text : '', until: at + LIMITS.robotsTtlS * 1000, why: '' };
    } else if (got && got.status === 429) {
      entry = { text: earlier ?? '', until: at + LIMITS.robotsRetryS * 1000, why: '' };
    } else if (got && got.status >= 400 && got.status < 500) {
      entry = { text: '', until: at + LIMITS.robotsTtlS * 1000, why: '' };
    } else {
      const why = got ? `robots.txt could not be read (it answered ${got.status})` : 'robots.txt could not be read (no answer)';
      entry = { text: earlier, until: at + LIMITS.robotsRetryS * 1000, why };
    }
    this.robots.set(origin, entry);
    this.store.put(`robots:${origin}`, entry);
    return entry;
  }

  /**
   * POST /robots { origin, hosts }: the robots.txt outcome for an https origin of the hosts given, as this object
   * keeps it (in memory and storage, the rules of step 3), so every Room and the Board share one read of a file a day
   * instead of one each time an object wakes. 503 when the budget is spent: the asker then reads the file itself.
   */
  private async sharedRobots(body: unknown): Promise<Response> {
    const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    const hosts = Array.isArray(b.hosts) && b.hosts.length <= 64 && b.hosts.every((h) => typeof h === 'string') ? (b.hosts as string[]) : null;
    let origin: URL | null = null;
    try {
      origin = typeof b.origin === 'string' ? new URL(b.origin) : null;
    } catch {
      origin = null;
    }
    if (!hosts || !origin || origin.origin !== b.origin || !allowHosts(hosts)(origin)) {
      return answer({ ok: false, code: 'refused', reason: 'robots outcomes are asked for by an https origin of the hosts given' }, 400);
    }
    try {
      const entry = await this.robotsFile(origin.origin, hosts);
      if ('code' in entry) return answer(entry, 503);
      return new Response(JSON.stringify(entry), { headers: { 'content-type': 'application/json' } });
    } catch (err) {
      console.error(`reader: ${err instanceof Error ? err.name : 'error'} on a robots outcome`);
      return answer({ ok: false, code: 'source-down', reason: 'the reader failed on this robots outcome' }, 503);
    }
  }

  // ---- steps 1 and 7: refusals ----

  /** A refusal still held, or null. One whose hold has passed is deleted, from memory and storage, when looked up. */
  private refusal(key: string): Refusal | null {
    let held = this.refusals.get(key);
    if (!held) {
      held = this.store.get<Refusal>(`refused:${key}`);
      if (held) this.refusals.set(key, held);
    }
    if (!held) return null;
    if (this.now() < held.until) return held;
    this.refusals.delete(key);
    this.store.delete(`refused:${key}`);
    return null;
  }

  private async heldAt(url: URL): Promise<Refusal | null> {
    return this.refusal(`host:${url.hostname}`) ?? this.refusal(`url:${url.href}`)
      ?? (this.sourceHosts.includes(url.hostname) ? this.refusal(await sourceAddressKey(url)) : null);
  }

  /**
   * A refusal by the source itself, never retried around while held. A bot block or a usage refusal ('host') holds
   * the host and the source a day. Any other ('address') holds the address that answered: a day for a fixed call,
   * ten minutes when the address carries a caller's value, so one caller cannot shut a source for everyone.
   */
  private refuse(url: URL, asked: ReadRequest, reason: string, scope: 'host' | 'address'): Failure {
    const brief = scope === 'address' && asked.callerValues === true;
    const holdS = brief ? LIMITS.valueRefusalHoldS : LIMITS.refusalHoldS;
    const held: Refusal = { until: this.now() + holdS * 1000, reason: `${reason}; not asked again for ${brief ? `${Math.round(holdS / 60)} minutes` : 'a day'}` };
    const keys = scope === 'host' ? [`host:${url.hostname}`, `source:${asked.sourceId}`] : [`url:${url.href}`];
    for (const key of keys) {
      this.refusals.set(key, held);
      this.store.put(`refused:${key}`, held);
    }
    return refused(held.reason);
  }

  // ---- step 4: pace ----

  private pace(host: string): HostPace {
    let pace = this.hosts.get(host);
    if (!pace) {
      const held = this.store.get<number>(`paused:host:${host}`);
      if (held !== undefined && (!Number.isSafeInteger(held) || held < 0 || held > MAX_HOLD_UNTIL)) throw new Error('invalid stored host pause');
      const until = held !== undefined && held > this.now() ? held : 0;
      if (held !== undefined && !until) this.store.delete(`paused:host:${host}`);
      pace = { nextAt: 0, tail: Promise.resolve(), pausedUntil: until, pauseWhy: until ? `${host} asked the reader to slow down` : '' };
      this.hosts.set(host, pace);
    }
    if (pace.pausedUntil && pace.pausedUntil <= this.now()) {
      this.store.delete(`paused:host:${host}`);
      pace.pausedUntil = 0;
      pace.pauseWhy = '';
    }
    return pace;
  }

  private paused(host: string): Failure | null {
    const pace = this.pace(host);
    return pace.pausedUntil > this.now()
      ? { ok: false, code: 'busy', reason: pace.pauseWhy, retryAfterS: seconds(pace.pausedUntil - this.now()) } : null;
  }

  private pauseHost(host: string, until: number): void {
    if (!Number.isSafeInteger(until) || until < 0 || until > MAX_HOLD_UNTIL) throw new Error('invalid host pause');
    const pace = this.pace(host);
    pace.pausedUntil = Math.max(pace.pausedUntil, until);
    pace.pauseWhy = `${host} asked the reader to slow down`;
    this.store.put(`paused:host:${host}`, pace.pausedUntil);
  }

  /**
   * A turn to read a host: after the read before it has finished, and at least gapS after that read began. A
   * wait over LIMITS.waitMaxS is not waited: the answer is busy, with how long. The turn is a function that
   * ends it.
   */
  private async turn(host: string, gapS: number): Promise<(() => void) | Failure> {
    const pace = this.pace(host);
    const now = this.now();
    if (pace.pausedUntil > now) return { ok: false, code: 'busy', reason: pace.pauseWhy, retryAfterS: seconds(pace.pausedUntil - now) };
    const start = Math.max(now, pace.nextAt);
    if (start - now > LIMITS.waitMaxS * 1000) {
      return { ok: false, code: 'busy', reason: `${host} asks for ${gapS} s between reads`, retryAfterS: seconds(start - now) };
    }
    pace.nextAt = start + gapS * 1000;
    const before = pace.tail;
    let end = (): void => {};
    pace.tail = new Promise<void>((done) => {
      end = done;
    });
    await before;
    if (pace.pausedUntil > this.now()) {
      end();
      return { ok: false, code: 'busy', reason: pace.pauseWhy, retryAfterS: seconds(pace.pausedUntil - this.now()) };
    }
    const left = start - this.now();
    if (left > 0) await this.sleep(left);
    return end;
  }
}

// ---- helpers ----

function answer(reply: ReadReply, status = 200): Response {
  return new Response(JSON.stringify(reply), { status, headers: { 'content-type': 'application/json' } });
}

function refused(reason: string): Failure {
  return { ok: false, code: 'refused', reason };
}

function noFreshResponse(): Failure {
  return { ok: false, code: 'source-down', reason: 'the source did not supply a current response' };
}

const seconds = (ms: number): number => Math.max(1, Math.ceil(ms / 1000));

/** The request body as a ReadRequest, or what is wrong with it. */
export function readRequest(body: unknown): ReadRequest | string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'not an object';
  const b = body as Record<string, unknown>;
  const count = (v: unknown): v is number | null => v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
  if (typeof b.sourceId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(b.sourceId)) return 'sourceId';
  if (typeof b.url !== 'string' || b.url.length > 2048) return 'url';
  if (!Array.isArray(b.hosts) || b.hosts.length > 64 || !b.hosts.every((h) => typeof h === 'string')) return 'hosts';
  if (b.basis !== null && typeof b.basis !== 'string') return 'basis';
  if (typeof b.hasDocs !== 'boolean') return 'hasDocs';
  if (typeof b.format !== 'string' || !(FORMATS as readonly string[]).includes(b.format)) return 'format';
  if (!count(b.cadenceS) || !count(b.crawlDelayS)) return 'cadenceS or crawlDelayS';
  if (b.pick !== undefined && (typeof b.pick !== 'string' || b.pick.length > 240)) return 'pick';
  if (!Number.isInteger(b.offset) || (b.offset as number) < 0) return 'offset';
  if (!Number.isInteger(b.maxChars) || (b.maxChars as number) < 1 || (b.maxChars as number) > 12_000) return 'maxChars';
  if (b.client !== undefined && (typeof b.client !== 'string' || !CLIENT.test(b.client))) return 'client';
  return {
    sourceId: b.sourceId,
    url: b.url,
    hosts: b.hosts as string[],
    basis: b.basis as string | null,
    hasDocs: b.hasDocs,
    format: b.format as BodyFormat,
    cadenceS: b.cadenceS,
    crawlDelayS: b.crawlDelayS,
    ...(typeof b.pick === 'string' && b.pick.trim() ? { pick: b.pick } : {}),
    offset: b.offset as number,
    maxChars: b.maxChars as number,
    ...(b.callerValues === true ? { callerValues: true } : {}),
    ...(typeof b.client === 'string' ? { client: b.client } : {}),
  };
}

/** Lets go of a body nobody will read, so the connection is free again. */
async function discard(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => {});
}

/** The start of a body as text, at most limit bytes of it; the rest is not read. A body that breaks off counts as far as it came. */
async function readHead(res: Response, limit: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let text = '';
  let bytes = 0;
  try {
    while (bytes < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, limit - bytes);
      bytes += part.byteLength;
      text += decoder.decode(part, { stream: true });
    }
  } catch {
    // Read as far as it came.
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text + decoder.decode();
}

/** The body as text, read as a stream and stopped past the limit. A NUL in its first KiB says it is not text. */
async function readBody(res: Response, limit: number): Promise<string | 'too-big' | 'binary'> {
  if (Number(res.headers.get('content-length')) > limit) {
    await discard(res);
    return 'too-big';
  }
  if (!res.body) return '';
  const charset = /charset\s*=\s*"?([\w.:-]+)/i.exec(res.headers.get('content-type') ?? '')?.[1];
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset ?? 'utf-8');
  } catch {
    decoder = new TextDecoder('utf-8');
  }
  const reader = res.body.getReader();
  let text = '';
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (bytes < 1024 && value.subarray(0, 1024 - bytes).includes(0)) {
      await reader.cancel().catch(() => {});
      return 'binary';
    }
    bytes += value.byteLength;
    if (bytes > limit) {
      await reader.cancel().catch(() => {});
      return 'too-big';
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/** Whether a body is a robots file at all, and not a page a site serves for every address (robots.ts's rule). */
function hasDirectives(text: string): boolean {
  return /^\s*(user-agent|allow|disallow|sitemap|content-signal|content-usage)\s*:/im.test(text);
}

/** Seconds from now until a Visit-time window next opens. */
function untilVisit(visit: Visit, now: number): number {
  const at = new Date(now);
  const minute = at.getUTCHours() * 60 + at.getUTCMinutes();
  const minutes = (visit.from - minute + 1440) % 1440 || 1440;
  return Math.max(1, minutes * 60 - at.getUTCSeconds());
}
