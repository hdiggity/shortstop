// The board: every game each adapter lists for a day. One object holds it for everyone, so a
// day's slate defaults to fifteen seconds, shortened when its source copy expires earlier. Source
// minimums remain mandatory; retry delays never renew data. It also remembers every game key it has
// listed, which is what lets the router refuse invented ones.

import type { SyncKvStorage } from '@cloudflare/workers-types';
import { adapters } from './adapters/index.ts';
import { makeFetcher } from './fetcher.ts';
import { readerRobots } from './robots.ts';
import { readerSourceRefusals } from './source-refusals.ts';
import type { RobotsKeeper } from './robots.ts';
import { CACHE, badDate, busy, findGame, json, notFound, slateDate, slateDateOk, sourceDown } from './http.ts';
import type { Adapter, Fetcher, GameRef, Phase } from './model.ts';
import { requestSigner } from './sign.ts';
import type { Sign } from './sign.ts';
import { deadline, freshHeaders, isFresh, isoTime, readTime } from './freshness.ts';
import { SourceDown } from './model.ts';

const GAP_MS = 15_000; // default successful-list cadence and initial retry backoff
const MAX_GAP_MS = 60_000; // freshness ceiling and maximum default retry backoff
const SPACING_MS = 2_000; // default spacing across dates; source minimums and shorter expiries are separate
const MAX_LINE = 2; // reads that may wait for an adapter's turn before a caller is told to come back
const MAX_WAIT_MS = 5_000; // known waits longer than this return immediately instead of holding a public request

/** Seconds until a caller turned away now finds a source's line clear: its turn, then source spacing per waiting read. */
const clearsIn = (from: Source, now: number): number =>
  Math.max(1, Math.ceil((Math.max(0, from.nextAt - now) + from.waiting * Math.max(SPACING_MS, from.minGapMs)) / 1000));

// Live first, then upcoming, then finished.
const ORDER: Record<Phase, number> = { live: 0, break: 0, pre: 1, final: 2, postponed: 3, unknown: 3 };

interface Held {
  games: GameRef[];
  /** When the list was read, in ms. */
  at: number;
  freshUntil: string;
  nextAt: number;
}

interface Source {
  adapter: Adapter;
  fetcher: Fetcher;
  /** By slate date: the last good list. A failed read leaves it in place. */
  lists: Map<string, Held>;
  /** Time in ms before which this adapter is not read at all: the spacing after a read, the wait after a failed one. */
  nextAt: number;
  /** Default retry backoff; it never changes a successful list's immutable expiry. */
  gap: number;
  /** The longest reuse time the source put on a response in the read under way, in seconds. */
  pace: number;
  readAt: number | null;
  copyUntil: number | null;
  readyAt: number;
  minGapMs: number;
  /** Reads run one at a time, in the order they were asked for. */
  line: Promise<void>;
  waiting: number;
  ok: boolean | null;
  checked: string | null;
}

// A plain class with a fetch method is all the platform asks of a Durable Object that is only
// reached by fetch, and it lets this file run under node in tests.
export class Board {
  private readonly store: SyncKvStorage;
  private readonly sources: Source[];
  /** Keys known to be listed. Storage has them all; this saves looking twice. */
  private readonly keys = new Set<string>();

  // The platform hands a Durable Object the Worker's env as its second argument. Without one nothing is signed.
  constructor(ctx: { storage: { kv: SyncKvStorage } }, env?: { BOT_SIGNING_JWK?: string; READER?: RobotsKeeper }) {
    this.store = ctx.storage.kv;
    const sign = requestSigner(env?.BOT_SIGNING_JWK);
    this.sources = Object.values(adapters).map((adapter) => source(adapter, sign, env?.READER));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/slate') return this.slate(url.searchParams.get('date'));
    if (url.pathname === '/health') return this.health();
    if (url.pathname !== '/listed') return notFound();
    return (await this.listed(url.searchParams.get('key') ?? '')) ? new Response(null, { status: 204 }) : notFound();
  }

  private async slate(asked: string | null): Promise<Response> {
    const now = Date.now();
    const date = asked ?? slateDate(now);
    if (!slateDateOk(date, now)) return badDate();
    for (const { lists } of this.sources) {
      for (const day of lists.keys()) if (!slateDateOk(day, now)) lists.delete(day);
    }

    const got = await Promise.all(this.sources.map((from) => this.list(from, date)));
    // Another source's read may have taken long enough for a previously fresh list to expire.
    const read = Date.now();
    const lists = got.map((held) => held && this.fresh(held, read) ? held : null);
    const shown = lists.filter((held) => held !== null);
    if (shown.length === 0) {
      if (this.sources.some((from) => from.ok === false)) return sourceDown();
      return busy(Math.max(...this.sources.map((from) => clearsIn(from, Date.now()))));
    }
    const games = shown.flatMap((held) => held.games).sort(byOrder);
    // The board is as old as its oldest list. Each game also says when its own source was read.
    const observed = new Date(Math.min(...shown.map((held) => held.at))).toISOString();
    // Missing includes expired sources, so a partial board is never mistaken for a quiet day.
    const missing = this.sources.filter((_, i) => lists[i] === null).map((from) => from.adapter.id);
    const freshUntil = new Date(Math.min(...shown.map((held) => isoTime(held.freshUntil)!))).toISOString();
    const body = { observed, freshUntil, date, games, missing, stale: [] };
    return json(body, CACHE.board, 200, freshHeaders(body, CACHE.board, read));
  }

  /** Whether each source answered its last read. One look at today's slate first, at the usual pace. */
  private async health(): Promise<Response> {
    const today = slateDate(Date.now());
    await Promise.all(this.sources.map((from) => this.list(from, today)));
    const report = this.sources.map(({ adapter, ok, checked }) => ({ id: adapter.id, ok: ok === true, checked }));
    return json({ ok: report.every((one) => one.ok), time: new Date().toISOString(), adapters: report }, CACHE.none);
  }

  /** Whether the board has ever listed this key. An unknown one gets one look at today's slate, at the usual pace. */
  private async listed(key: string): Promise<boolean> {
    if (this.has(key)) return true;
    const game = findGame(key, adapters);
    const from = game && this.sources.find((one) => one.adapter === game.adapter);
    if (!from) return false;
    await this.list(from, slateDate(Date.now()));
    return this.has(key);
  }

  /** One adapter's list for a date: read again when its turn is free, else the last good one. */
  private async list(from: Source, date: string): Promise<Held | null> {
    const held = from.lists.get(date);
    const now = Date.now();
    if (held && now < held.nextAt) return this.fresh(held, now) ? held : null;
    const taken = from.waiting > 0 || now < from.nextAt;
    // The turn is taken: show the last good list, or wait in a short line when there is none. A day nobody has
    // asked for yet may wait through short spacing. Failure backoff and a long provider/queue wait return
    // promptly without an early source retry; an expired list cannot fill that gap.
    const waitingMs = Math.max(0, from.nextAt - now) + from.waiting * Math.max(SPACING_MS, from.minGapMs);
    if (taken && (held || from.ok === false || from.waiting >= MAX_LINE || waitingMs > MAX_WAIT_MS)) return held && this.fresh(held, now) ? held : null;
    await this.read(from, date);
    const next = from.lists.get(date);
    return next && this.fresh(next, Date.now()) ? next : null;
  }

  private fresh(held: Held, now: number): boolean {
    return isFresh({ observed: new Date(held.at).toISOString(), freshUntil: held.freshUntil }, now) &&
      held.games.every((game) => isFresh(game, now));
  }

  /** Adapter reads run one at a time, respecting source minimums and failure backoff. It never throws. */
  private read(from: Source, date: string): Promise<void> {
    from.waiting++;
    from.line = from.line.then(async () => {
      try {
        const held = from.lists.get(date);
        if (held && Date.now() < held.nextAt) return; // someone ahead in the line read it
        const pause = from.nextAt - Date.now();
        if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));

        from.pace = 0;
        from.readAt = null;
        from.copyUntil = null;
        from.readyAt = 0;
        from.minGapMs = 0;
        try {
          const games = await from.adapter.board(date, from.fetcher);
          const now = Date.now();
          const reads = games.map((game) => readTime(game.observed, now));
          if (reads.some((at) => at === null) || games.some((game) => (game as GameRef & { stale?: unknown }).stale === true)) throw new SourceDown('invalid source read time');
          const at = Math.min(from.readAt ?? now, ...reads as number[]);
          const lifetime = Math.min(MAX_GAP_MS, Math.max(GAP_MS, from.pace * 1000));
          const freshUntil = deadline(new Date(at).toISOString(), lifetime, now,
            from.copyUntil === null ? undefined : new Date(from.copyUntil).toISOString());
          if (freshUntil === null) throw new SourceDown('expired source list');
          const current = games.map((game) => ({ ...game, freshUntil }));
          if (!current.every((game) => isFresh(game, now))) throw new SourceDown('expired source list');
          from.lists.set(date, { games: current, at, freshUntil, nextAt: Math.max(from.readyAt, Math.min(at + GAP_MS, isoTime(freshUntil)!)) });
          from.ok = true;
          from.gap = GAP_MS;
          from.nextAt = now + Math.max(from.minGapMs, Math.min(SPACING_MS, isoTime(freshUntil)! - now));
          this.remember(games);
        } catch (err) {
          // Why it failed goes to the log. Callers only see the last good list, or that the source is down.
          console.warn('slate read failed:', err instanceof Error ? err.message : 'unknown error');
          from.ok = false;
          from.gap = Math.min(MAX_GAP_MS, from.gap * 2);
          from.nextAt = Date.now() + from.gap;
        }
        from.checked = new Date().toISOString();
      } finally {
        from.waiting--;
      }
    });
    return from.line;
  }

  private has(key: string): boolean {
    if (this.keys.has(key)) return true;
    if (this.store.get(`k:${key}`) === undefined) return false;
    this.keys.add(key);
    return true;
  }

  private remember(games: GameRef[]): void {
    for (const { key } of games) {
      if (this.keys.has(key)) continue;
      this.keys.add(key);
      try {
        if (this.store.get(`k:${key}`) === undefined) this.store.put(`k:${key}`, 1);
      } catch {
        // Storage refused. The key is still known here, and is written the next time it is listed after a restart.
        console.warn('listed key not stored');
      }
    }
  }
}

function source(adapter: Adapter, sign: Sign | undefined, keeper: RobotsKeeper | undefined): Source {
  const inner = makeFetcher(adapter.hosts, { sign, sharedRobots: readerRobots(keeper, adapter.hosts),
    sourceRefusals: readerSourceRefusals(keeper, adapter.hosts) });
  const from: Source = {
    adapter,
    // The adapter gets the plain fetcher. The board only notes how long the source says an answer is good for.
    fetcher: async (url) => {
      const got = await inner(url);
      from.pace = Math.max(from.pace, got.maxAge ?? 0);
      const at = readTime(got.received, Date.now());
      if (at === null) throw new SourceDown('invalid source read time');
      from.readAt = Math.min(from.readAt ?? at, at);
      if (typeof got.maxAge === 'number' && Number.isFinite(got.maxAge) && got.maxAge > 0) from.readyAt = Math.max(from.readyAt, Math.ceil(at + got.maxAge * 1000));
      if (typeof got.minGap === 'number' && Number.isFinite(got.minGap) && got.minGap > 0) from.minGapMs = Math.max(from.minGapMs, got.minGap * 1000);
      if (got.freshUntil !== undefined) {
        const until = isoTime(got.freshUntil);
        if (until === null) throw new SourceDown('invalid source expiry');
        from.copyUntil = Math.min(from.copyUntil ?? until, until);
      }
      return got;
    },
    lists: new Map(),
    nextAt: 0,
    gap: GAP_MS,
    pace: 0,
    readAt: null,
    copyUntil: null,
    readyAt: 0,
    minGapMs: 0,
    line: Promise.resolve(),
    waiting: 0,
    ok: null,
    checked: null,
  };
  return from;
}

function byOrder(a: GameRef, b: GameRef): number {
  return ORDER[a.phase] - ORDER[b.phase] || a.start.localeCompare(b.start) || a.key.localeCompare(b.key);
}
