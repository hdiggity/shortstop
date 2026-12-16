// OddsBook: one SQLite-backed Durable Object (env.ODDS.getByName('odds')) that keeps the prices get_odds read, so an
// answer can say how a price moved since Shortstop first saw it. It answers only POST https://odds/op with an OddsOp
// and runs its sweep from its alarm once a day.
//
// - A quote is kept only when its price differs from the newest row kept for the same game, source, market,
//   selection and line, and then at most once per 15-minute slot (INSERT OR IGNORE on the slot in the key). The
//   caller sends only the market asked about.
// - Rows written are counted per UTC day in `meta`, inserts, deletes, alarms and the count's own row alike, since the
//   Free plan counts each (E7). Past 20,000 in a day nothing more is recorded: the reply says so, and the answer
//   is otherwise unchanged.
// - The alarm keeps E3's rules: armed in the constructor only when none is set (an object holds one alarm, and
//   setting it on every start would push the sweep back forever); alarm() sets the next one first, then deletes
//   rows older than 7 days, then writes the sweep's time and count to `meta`. A sweep that throws leaves the next
//   alarm set.
//
// No console line holds a price, a game or a source: only the op and the outcome.

import { ODDS_OP, quoteKey } from '../mcp/contracts.ts';
import type { MarketKind, OddsOp, OddsQuote, OddsReply } from '../mcp/contracts.ts';
import { storageSql } from '../sql.ts';
import type { Sql, SqlStorage } from '../sql.ts';

export const SLOT_MS = 900_000;
export const KEEP_MS = 7 * 86_400_000;
export const SWEEP_EVERY_MS = 86_400_000;
export const ROWS_PER_DAY = 20_000;
const MOST_QUOTES = 40;
const MARKETS: readonly MarketKind[] = ['moneyline', 'spread', 'total'];
const QUOTE_WRITES = 2; // the quote and its quotes_at index
const COUNTER_RESERVE = 6; // at most three counter writes, each with at most one primary-key index entry

const SCHEMA = `
CREATE TABLE IF NOT EXISTS quotes (
  game TEXT NOT NULL, source TEXT NOT NULL, market TEXT NOT NULL, selection TEXT NOT NULL, line TEXT NOT NULL,
  slot INTEGER NOT NULL, at INTEGER NOT NULL, decimal REAL NOT NULL,
  PRIMARY KEY (game, source, market, selection, line, slot)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS quotes_at ON quotes (at);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

/** The parts of a Durable Object's state this needs. */
interface OddsState {
  storage: SqlStorage & { getAlarm(): Promise<number | null>; setAlarm(at: number): Promise<void> };
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
}

export interface OddsBookDeps { now?: () => number }

type Series = Record<string, Array<{ at: number; decimal: number }>>;
/** The reply to a record op: OddsReply, plus whether this op's prices were kept (false past the day's ceiling). */
export type RecordReply = Extract<OddsReply, { ok: true }> & { recorded: boolean };

const day = (at: number) => new Date(at).toISOString().slice(0, 10);
const lineText = (line: number | null) => (line === null ? '' : String(line));
const same = (a: number, b: number) => Math.abs(a - b) < 1e-9;
const observedAt = (q: OddsQuote, fallback: number): number => {
  const at = Date.parse(q.readAt);
  return Number.isFinite(at) && at > 0 ? Math.min(at, fallback) : fallback;
};

/** Rolls back the whole record op, including its counter, when actual billed rows do not fit. */
class RecordingFull extends Error {}

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

/** An OddsOp as sent, or what is wrong with it. Every quote is checked; a game or source the caller wrote is short and plain. */
export function oddsOp(body: unknown): OddsOp | string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'not an object';
  const b = body as Record<string, unknown>;
  if (b.op !== 'record') return 'op';
  if (typeof b.game !== 'string' || !/^[\p{L}\p{N} .:_'&-]{1,120}$/u.test(b.game)) return 'game';
  if (typeof b.at !== 'number' || !Number.isFinite(b.at) || b.at <= 0) return 'at';
  if (!Array.isArray(b.quotes) || b.quotes.length > MOST_QUOTES) return 'quotes';
  const quotes: OddsQuote[] = [];
  for (const q of b.quotes as unknown[]) {
    if (!q || typeof q !== 'object') return 'quote';
    const r = q as Record<string, unknown>;
    if (typeof r.source !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(r.source)) return 'quote source';
    if (typeof r.market !== 'string' || !MARKETS.includes(r.market as MarketKind)) return 'quote market';
    if (typeof r.selection !== 'string' || !/^[\p{L}\p{N} .'&-]{1,60}$/u.test(r.selection)) return 'quote selection';
    if (!(r.line === null || (typeof r.line === 'number' && Number.isFinite(r.line)))) return 'quote line';
    if (typeof r.decimal !== 'number' || !Number.isFinite(r.decimal) || r.decimal <= 1 || r.decimal >= 1_000_000) return 'quote decimal';
    quotes.push({
      source: r.source, label: typeof r.label === 'string' ? r.label.slice(0, 60) : '', kind: r.kind === 'market' ? 'market' : 'book',
      market: r.market as MarketKind, selection: r.selection, line: r.line as number | null, decimal: r.decimal,
      readAt: typeof r.readAt === 'string' ? r.readAt.slice(0, 40) : '', url: '',
    });
  }
  return { op: 'record', game: b.game, quotes, at: b.at };
}

// A plain class with fetch and alarm methods, as the platform asks of a Durable Object, so node tests can run it.
export class OddsBook {
  private readonly sql: Sql;
  private readonly storage: OddsState['storage'];
  private readonly now: () => number;
  private countCost = 1;

  constructor(state: unknown, env: unknown, deps: OddsBookDeps = {}) {
    void env;
    const s = state as OddsState;
    this.storage = s.storage;
    this.sql = storageSql(s.storage);
    this.now = deps.now ?? Date.now;
    this.sql.run(SCHEMA);
    void s.blockConcurrencyWhile(async () => {
      if ((await this.storage.getAlarm()) === null) {
        await this.storage.setAlarm(this.now() + SWEEP_EVERY_MS);
        this.sql.batch(() => this.count(1));
      }
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.url !== ODDS_OP) return reply({ ok: false, why: 'the odds book answers POST https://odds/op only' }, 404);
    if (request.method !== 'POST') return reply({ ok: false, why: 'the odds book answers POST https://odds/op only' }, 405);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return reply({ ok: false, why: 'the op was not sent as JSON' }, 400);
    }
    const op = oddsOp(body);
    if (typeof op === 'string') return reply({ ok: false, why: `the op was sent wrongly: ${op}` }, 400);
    try {
      return reply(this.record(op));
    } catch (err) {
      console.error(`odds: ${err instanceof Error ? err.name : 'error'} on record`);
      return reply({ ok: false, why: 'the odds book failed on this op' }, 500);
    }
  }

  /** Keeps each quote whose price changed, under the day's ceiling, and returns every series kept for the game. */
  record(op: OddsOp): RecordReply {
    let recorded = true;
    let attempted = 0;
    try {
      this.sql.batch(() => {
        const today = this.rowsToday();
        const fresh = op.quotes.filter((q) => {
          const newest = this.sql.one<{ decimal: number }>(
            'SELECT decimal FROM quotes WHERE game = ? AND source = ? AND market = ? AND selection = ? AND line = ? ORDER BY at DESC LIMIT 1',
            op.game, q.source, q.market, q.selection, lineText(q.line),
          );
          return !newest || !same(newest.decimal, q.decimal);
        });
        if (!fresh.length) return;
        // A rollback need not refund billing. Reserve the schema's worst indexed cost before attempting any write.
        if (today + fresh.length * QUOTE_WRITES + COUNTER_RESERVE > ROWS_PER_DAY) {
          recorded = false;
          return;
        }
        let written = 0;
        for (const q of fresh) {
          written += this.sql.run(
            'INSERT OR IGNORE INTO quotes (game, source, market, selection, line, slot, at, decimal) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            op.game, q.source, q.market, q.selection, lineText(q.line), Math.floor(observedAt(q, op.at) / SLOT_MS), observedAt(q, op.at), q.decimal,
          );
        }
        if (written) {
          const total = this.count(written);
          attempted = total - today;
          if (total > ROWS_PER_DAY) throw new RecordingFull();
        }
      });
    } catch (err) {
      if (!(err instanceof RecordingFull)) throw err;
      recorded = false;
      // An unexpected schema/platform cost still counts after data rollback, so repeated refusals attempt no write.
      this.sql.batch(() => this.count(attempted));
    }
    return { ok: true, series: this.series(op.game), recorded };
  }

  /** Every series kept for a game, by quoteKey, oldest first. */
  series(game: string): Series {
    const rows = this.sql.all<{ source: string; market: string; selection: string; line: string; at: number; decimal: number }>(
      'SELECT source, market, selection, line, at, decimal FROM quotes WHERE game = ? ORDER BY at, source, selection',
      game,
    );
    const out: Series = {};
    for (const r of rows) {
      const key = quoteKey({ source: r.source, market: r.market as MarketKind, selection: r.selection, line: r.line === '' ? null : Number(r.line) });
      (out[key] ??= []).push({ at: Number(r.at), decimal: Number(r.decimal) });
    }
    return out;
  }

  /** The daily sweep: the next alarm first, then rows past 7 days, then the sweep's record. */
  async alarm(): Promise<void> {
    const now = this.now();
    await this.storage.setAlarm(now + SWEEP_EVERY_MS);
    this.sql.batch(() => this.count(1));
    let deleted = 0;
    this.sql.batch(() => {
      deleted = this.sql.run('DELETE FROM quotes WHERE at < ?', now - KEEP_MS);
      const marked = this.sql.run("INSERT INTO meta (k, v) VALUES ('last_sweep', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", JSON.stringify({ at: now, deleted }));
      this.count(deleted + marked);
    });
  }

  /** Rows written so far today (UTC), by this object's own count. */
  rowsToday(): number {
    const row = this.sql.one<{ v: string }>("SELECT v FROM meta WHERE k = 'rows'");
    if (!row) return 0;
    try {
      const v = JSON.parse(row.v) as { day?: string; n?: number };
      return v.day === day(this.now()) && typeof v.n === 'number' ? v.n : 0;
    } catch {
      return 0;
    }
  }

  /** Counts actual writes, including this counter's index entries and any correction. Called inside a batch. */
  private count(rows: number): number {
    const before = this.rowsToday();
    let own = 0;
    // An INSERT can cost more than the following UPDATE. Once it is an UPDATE its indexed row cost is stable.
    for (let attempt = 0; attempt < 3; attempt++) {
      const predicted = this.countCost;
      const n = before + rows + own + predicted;
      const written = this.sql.run("INSERT INTO meta (k, v) VALUES ('rows', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", JSON.stringify({ day: day(this.now()), n }));
      own += written;
      this.countCost = written;
      if (written === predicted) return n;
    }
    throw new Error('the odds write counter did not settle');
  }
}
