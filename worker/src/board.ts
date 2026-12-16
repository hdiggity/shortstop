// The board: every game each adapter lists for a day. One object holds it for everyone, so a
// day's slate is read at most once in fifteen seconds however many people ask, and two reads of one
// source are at least two seconds apart whatever their days. It also remembers every game key it has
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

const GAP_MS = 15_000; // one day's slate is read at most once in this long
const MAX_GAP_MS = 60_000; // the longest gap: a slow source's own pace, or the doubling after failed reads
const SPACING_MS = 2_000; // any two reads of one source, whatever their days, are at least this far apart
const MAX_LINE = 2; // reads that may wait for an adapter's turn before a caller is told to come back
const STALE_MS = 2 * MAX_GAP_MS; // a list shown this old is named stale: its source has not answered since

/** Seconds until a caller turned away now finds a source's line clear: its turn, then one spacing per read waiting. */
const clearsIn = (from: Source, now: number): number =>
  Math.max(1, Math.ceil((Math.max(0, from.nextAt - now) + from.waiting * SPACING_MS) / 1000));

// Live first, then upcoming, then finished.
const ORDER: Record<Phase, number> = { live: 0, break: 0, pre: 1, final: 2, postponed: 3, unknown: 3 };

interface Held {
  games: GameRef[];
  /** When the list was read, in ms. */
  at: number;
}

interface Source {
  adapter: Adapter;
  fetcher: Fetcher;
  /** By slate date: the last good list. A failed read leaves it in place. */
  lists: Map<string, Held>;
  /** Time in ms before which this adapter is not read at all: the spacing after a read, the wait after a failed one. */
  nextAt: number;
  /** How long one day's list is kept before it is read again: GAP_MS, the source's own pace, or the doubling after failed reads. */
  gap: number;
  /** The longest reuse time the source put on a response in the read under way, in seconds. */
  pace: number;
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

    const lists = await Promise.all(this.sources.map((from) => this.list(from, date)));
    const shown = lists.filter((held) => held !== null);
    if (shown.length === 0) {
      if (this.sources.some((from) => from.ok === false)) return sourceDown();
      return busy(Math.max(...this.sources.map((from) => clearsIn(from, Date.now()))));
    }
    const games = shown.flatMap((held) => held.games).sort(byOrder);
    // The board is as old as its oldest list. Each game also says when its own source was read.
    const observed = new Date(Math.min(...shown.map((held) => held.at))).toISOString();
    // A source with no list to show is named, so a short board is never taken for a quiet day. So is one
    // whose list is only the last good one from minutes ago, so its phases and scores are not taken for now.
    const missing = this.sources.filter((_, i) => lists[i] === null).map((from) => from.adapter.id);
    const read = Date.now();
    const stale = this.sources.filter((_, i) => read - (lists[i]?.at ?? read) >= STALE_MS).map((from) => from.adapter.id);
    return json({ observed, date, games, missing, stale }, CACHE.board);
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
    if (held && now - held.at < from.gap) return held;
    const taken = from.waiting > 0 || now < from.nextAt;
    // The turn is taken: show the last good list, or wait in a short line when there is none. A day nobody has
    // asked for yet waits only the spacing after the read before it (after a failed read, its wait, at most a
    // minute): it is not refused, or kept waiting long, because another day was read a moment ago.
    if (taken && (held || from.waiting >= MAX_LINE || from.nextAt - now > MAX_GAP_MS)) return held ?? null;
    await this.read(from, date);
    return from.lists.get(date) ?? null;
  }

  /** Reads of one adapter run one at a time and never closer together than its gap. It never throws. */
  private read(from: Source, date: string): Promise<void> {
    from.waiting++;
    from.line = from.line.then(async () => {
      try {
        const held = from.lists.get(date);
        if (held && Date.now() - held.at < from.gap) return; // someone ahead in the line read it
        const pause = from.nextAt - Date.now();
        if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));

        from.pace = 0;
        try {
          const games = await from.adapter.board(date, from.fetcher);
          from.lists.set(date, { games, at: Date.now() });
          from.ok = true;
          from.gap = Math.min(MAX_GAP_MS, Math.max(GAP_MS, from.pace * 1000));
          from.nextAt = Date.now() + SPACING_MS;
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
      return got;
    },
    lists: new Map(),
    nextAt: 0,
    gap: GAP_MS,
    pace: 0,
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
