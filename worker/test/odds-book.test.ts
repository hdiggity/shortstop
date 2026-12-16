// OddsBook (worker/src/odds/book.ts) over WP13's storage stand-in (node:sqlite behind the platform's sql.exec and
// transactionSync rules) with a fake alarm and a fake clock: what it keeps, what it returns, its daily ceiling of
// rows written, and E3's alarm rules.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ODDS_OP, quoteKey } from '../src/mcp/contracts.ts';
import type { OddsQuote } from '../src/mcp/contracts.ts';
import { KEEP_MS, OddsBook, ROWS_PER_DAY, SLOT_MS, SWEEP_EVERY_MS, oddsOp } from '../src/odds/book.ts';
import type { RecordReply } from '../src/odds/book.ts';
import { sqliteStorage } from './fixtures/sqlite.ts';
import type { TestStorage } from './fixtures/sqlite.ts';

const T0 = Date.parse('2026-12-15T23:00:00Z');
const GAME = 'nhl:FLA-BOS:2026-12-15';

function quote(selection: string, decimal: number, source = 'kambi-offering-api'): OddsQuote {
  return { source, label: 'Unibet (Kambi)', kind: 'book', market: 'moneyline', selection, line: null, decimal, readAt: '', url: 'https://example.test/x' };
}

interface World {
  book: OddsBook;
  storage: TestStorage;
  clock: { now: number };
  alarms: number[];
  state: { alarm: number | null };
}

function world(opts: { alarm?: number | null; storage?: TestStorage; failSet?: boolean } = {}): World {
  const storage = opts.storage ?? sqliteStorage();
  const clock = { now: T0 };
  const alarms: number[] = [];
  const state = { alarm: opts.alarm === undefined ? null : opts.alarm };
  const fake = {
    storage: Object.assign(storage, {
      getAlarm: async () => state.alarm,
      setAlarm: async (t: number) => {
        alarms.push(t);
        state.alarm = t;
      },
    }),
    blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => fn(),
  };
  const book = new OddsBook(fake, {}, { now: () => clock.now });
  return { book, storage, clock, alarms, state };
}

async function record(w: World, quotes: OddsQuote[], game = GAME): Promise<RecordReply> {
  const res = await w.book.fetch(new Request(ODDS_OP, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'record', game, quotes, at: w.clock.now }) }));
  assert.equal(res.status, 200);
  return (await res.json()) as RecordReply;
}

const rows = (w: World) => (w.storage.db.prepare('SELECT COUNT(*) AS n FROM quotes').get() as { n: number }).n;
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** The platform counts quotes_at and the rowid meta table's primary-key index as writes too. */
function indexedStorage(quoteWrites = 2) {
  const storage = sqliteStorage();
  const exec = storage.sql.exec.bind(storage.sql);
  let total = 0;
  storage.sql.exec = (text, ...args) => {
    const meta = /^INSERT INTO meta .*VALUES \('([^']+)'/i.exec(text)?.[1];
    const cost = /^(?:INSERT OR IGNORE INTO quotes|DELETE FROM quotes)\b/i.test(text) ? quoteWrites
      : meta !== undefined && !storage.db.prepare('SELECT 1 FROM meta WHERE k = ?').get(meta) ? 2 : 1;
    const cursor = exec(text, ...args);
    let written: number | undefined;
    return {
      toArray: () => cursor.toArray(),
      get rowsWritten() {
        if (written === undefined) {
          written = cursor.rowsWritten * cost;
          total += written;
        }
        return written;
      },
    };
  };
  return { storage, get written() { return total; } };
}

test('a changed price is kept, the same price twice writes no row, and series come back oldest first', async () => {
  const w = world();
  await settle();
  const first = await record(w, [quote('FLA', 1.54), quote('BOS', 8)]);
  assert.equal(first.ok, true);
  assert.equal(first.recorded, true);
  assert.equal(rows(w), 2);
  assert.deepEqual(first.series[quoteKey(quote('FLA', 1.54))], [{ at: T0, decimal: 1.54 }]);

  w.clock.now += SLOT_MS * 2;
  const again = await record(w, [quote('FLA', 1.54), quote('BOS', 8)]);
  assert.equal(rows(w), 2, 'the same prices wrote no row');
  assert.equal(again.recorded, true);

  w.clock.now += SLOT_MS * 2;
  const moved = await record(w, [quote('FLA', 1.4), quote('BOS', 8)]);
  assert.equal(rows(w), 3);
  assert.deepEqual(moved.series[quoteKey(quote('FLA', 0))], [{ at: T0, decimal: 1.54 }, { at: T0 + SLOT_MS * 4, decimal: 1.4 }]);
  assert.deepEqual(moved.series[quoteKey(quote('BOS', 0))], [{ at: T0, decimal: 8 }]);
});

test('within one 15-minute slot the first price is the one kept', async () => {
  const w = world();
  await settle();
  w.clock.now = Math.floor(T0 / SLOT_MS) * SLOT_MS + 60_000;
  await record(w, [quote('FLA', 1.54)]);
  w.clock.now += 5 * 60_000;
  const later = await record(w, [quote('FLA', 1.6)]);
  assert.equal(rows(w), 1);
  assert.deepEqual(later.series[quoteKey(quote('FLA', 0))].map((p) => p.decimal), [1.54]);
  w.clock.now += SLOT_MS;
  const next = await record(w, [quote('FLA', 1.6)]);
  assert.deepEqual(next.series[quoteKey(quote('FLA', 0))].map((p) => p.decimal), [1.54, 1.6]);
});

test('past 20,000 rows written in a UTC day nothing is recorded, and the reply says so', async () => {
  const w = world();
  await settle();
  const day = new Date(T0).toISOString().slice(0, 10);
  w.storage.db.prepare("INSERT INTO meta (k, v) VALUES ('rows', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(JSON.stringify({ day, n: ROWS_PER_DAY - 8 }));
  const over = await record(w, [quote('FLA', 1.54), quote('BOS', 8)]);
  assert.equal(over.recorded, false);
  assert.equal(rows(w), 0);
  assert.deepEqual(over.series, {});
  const one = await record(w, [quote('FLA', 1.54)]);
  assert.equal(one.recorded, true, 'one indexed quote and the counter reserve fit under the ceiling');
  assert.equal(rows(w), 1);
  // The next UTC day starts a new count.
  w.clock.now += 86_400_000;
  const tomorrow = await record(w, [quote('BOS', 8)]);
  assert.equal(tomorrow.recorded, true);
  assert.equal(rows(w), 2);
});

test('every row written is counted: inserts, the alarm, the sweep and the count itself', async () => {
  const w = world();
  await settle();
  const counted = () => JSON.parse((w.storage.db.prepare("SELECT v FROM meta WHERE k = 'rows'").get() as { v: string }).v).n as number;
  assert.equal(counted(), 2, 'the first alarm and its count');
  await record(w, [quote('FLA', 1.54), quote('BOS', 8)]);
  assert.equal(counted(), 5);
  assert.equal(w.book.rowsToday(), 5);
});

test('the indexed reserve refuses near the ceiling before any write and returns the prior series', async () => {
  const indexed = indexedStorage();
  const w = world({ storage: indexed.storage });
  await settle();
  await record(w, [quote('FLA', 1.54)]);
  const before = w.book.series(GAME);
  w.clock.now += SLOT_MS;
  const day = new Date(w.clock.now).toISOString().slice(0, 10);
  w.storage.db.prepare("UPDATE meta SET v = ? WHERE k = 'rows'").run(JSON.stringify({ day, n: ROWS_PER_DAY - 2 }));
  const beforeWrites = indexed.written;
  const refused = await record(w, [quote('FLA', 1.4)]);
  assert.equal(refused.recorded, false, 'a quote plus its index and counter do not fit in two rows');
  assert.equal(rows(w), 1, 'the quote was not attempted');
  assert.deepEqual(refused.series, before, 'no uncommitted price is returned');
  assert.equal(w.book.rowsToday(), ROWS_PER_DAY - 2, 'the counter was not attempted either');
  assert.equal(indexed.written, beforeWrites, 'neither the quote nor its counter was attempted');
  w.storage.db.prepare("UPDATE meta SET v = ? WHERE k = 'rows'").run(JSON.stringify({ day, n: ROWS_PER_DAY - 8 }));
  const fits = await record(w, [quote('FLA', 1.4)]);
  assert.equal(fits.recorded, true);
  assert.equal(w.book.rowsToday(), ROWS_PER_DAY - 5, 'actual costs are counted after reserving the worst case');
  const written = indexed.written;
  w.clock.now += SLOT_MS;
  assert.equal((await record(w, [quote('FLA', 1.3)])).recorded, false);
  assert.equal(indexed.written, written, 'the remaining reserve is not spent on repeated attempts');
});

test('an unexpected indexed cost rolls back prices but counts attempted work so repeated calls cannot spend again', async () => {
  const indexed = indexedStorage(14); // more writes than this schema can normally make: exercise the backstop
  const w = world({ storage: indexed.storage });
  await settle();
  await record(w, [quote('FLA', 1.54)]);
  const before = w.book.series(GAME);
  w.clock.now += SLOT_MS;
  const day = new Date(w.clock.now).toISOString().slice(0, 10);
  const held = ROWS_PER_DAY - 8;
  w.storage.db.prepare("UPDATE meta SET v = ? WHERE k = 'rows'").run(JSON.stringify({ day, n: held }));
  const start = indexed.written;
  const result = await record(w, [quote('FLA', 1.4)]);
  assert.equal(result.recorded, false);
  assert.deepEqual(result.series, before);
  assert.equal(rows(w), 1, 'only the prior quote remains');
  assert.equal(w.book.rowsToday(), held + indexed.written - start, 'attempted writes and post-rollback bookkeeping are counted');
  assert.ok(w.book.rowsToday() > ROWS_PER_DAY);
  const stopped = indexed.written;
  assert.equal((await record(w, [quote('FLA', 1.4)])).recorded, false);
  assert.equal(indexed.written, stopped, 'retrying an overflow writes nothing');
});

test('index entries and the counter own INSERT, UPDATE and correction costs are counted through the sweep', async () => {
  const indexed = indexedStorage();
  const w = world({ storage: indexed.storage });
  await settle();
  assert.equal(w.book.rowsToday(), indexed.written + w.alarms.length, 'the first counter insert includes its index');
  await record(w, [quote('FLA', 1.54), quote('BOS', 8)]);
  assert.equal(w.book.rowsToday(), indexed.written + w.alarms.length);
  const sameDay = Date.parse('2026-12-16T00:00:01Z');
  w.storage.db.prepare('UPDATE quotes SET at = ?').run(sameDay - KEEP_MS - 1);
  w.clock.now = sameDay;
  const before = indexed.written;
  await w.book.alarm();
  assert.equal(rows(w), 0);
  assert.equal(w.book.rowsToday(), indexed.written - before + 1, 'the new day includes quote indexes, sweep meta index, alarm and every counter write');
});

test('mixed-source prices keep their original read timestamps rather than the time the tool records them', async () => {
  const w = world();
  await settle();
  w.clock.now = T0 + SLOT_MS * 3;
  const a = { ...quote('FLA', 1.54), readAt: new Date(T0).toISOString() };
  const b = { ...quote('BOS', 8), readAt: new Date(T0 + SLOT_MS).toISOString() };
  const result = await record(w, [a, b]);
  assert.deepEqual(result.series[quoteKey(a)], [{ at: T0, decimal: 1.54 }]);
  assert.deepEqual(result.series[quoteKey(b)], [{ at: T0 + SLOT_MS, decimal: 8 }]);
});

test("E3's alarm rules: armed in the constructor only when none is set; alarm() sets the next one first", async () => {
  const fresh = world();
  await settle();
  assert.deepEqual(fresh.alarms, [T0 + SWEEP_EVERY_MS]);

  const storage = sqliteStorage();
  const held = world({ alarm: T0 + 3_600_000, storage });
  await settle();
  assert.deepEqual(held.alarms, [], 'an alarm already set is left as it is');

  const w = world();
  await settle();
  await record(w, [quote('FLA', 1.54)]);
  w.clock.now = T0 + KEEP_MS + 1;
  await record(w, [quote('BOS', 8)]);
  assert.equal(rows(w), 2);
  w.clock.now = T0 + KEEP_MS + 2 * SLOT_MS;
  await w.book.alarm();
  assert.equal(w.alarms.at(-1), w.clock.now + SWEEP_EVERY_MS);
  assert.equal(rows(w), 1, 'the row older than 7 days is gone, the newer one stays');
  const sweep = JSON.parse((w.storage.db.prepare("SELECT v FROM meta WHERE k = 'last_sweep'").get() as { v: string }).v);
  assert.deepEqual(sweep, { at: w.clock.now, deleted: 1 });
});

test('a sweep that throws still leaves the next alarm set', async () => {
  const w = world();
  await settle();
  w.storage.db.exec('DROP TABLE quotes');
  w.clock.now = T0 + 2 * SWEEP_EVERY_MS;
  await assert.rejects(() => w.book.alarm());
  assert.equal(w.state.alarm, w.clock.now + SWEEP_EVERY_MS);
});

test('it answers POST https://odds/op only, and refuses an op sent wrongly without a word of what it held', async () => {
  const w = world();
  await settle();
  const quiet = console.error;
  const said: string[] = [];
  console.error = (...args: unknown[]) => void said.push(args.join(' '));
  try {
    assert.equal((await w.book.fetch(new Request('https://odds/other', { method: 'POST', body: '{}' }))).status, 404);
    assert.equal((await w.book.fetch(new Request(ODDS_OP))).status, 405);
    assert.equal((await w.book.fetch(new Request(ODDS_OP, { method: 'POST', body: 'not json' }))).status, 400);
    const bad = await w.book.fetch(new Request(ODDS_OP, { method: 'POST', body: JSON.stringify({ op: 'record', game: GAME, at: T0, quotes: [{ ...quote('FLA', 1.54), decimal: 0.5 }] }) }));
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { why: string }).why, /quote decimal/);
    w.storage.db.exec('DROP TABLE quotes');
    const broken = await w.book.fetch(new Request(ODDS_OP, { method: 'POST', body: JSON.stringify({ op: 'record', game: GAME, at: T0, quotes: [quote('FLA', 1.54)] }) }));
    assert.equal(broken.status, 500);
  } finally {
    console.error = quiet;
  }
  assert.equal(said.length, 1);
  assert.ok(!/FLA|BOS|kambi|nhl/i.test(said[0]), 'the log line holds no game, source or price');
});

test('oddsOp keeps only what the book stores and refuses odd games, sources and selections', () => {
  const op = oddsOp({ op: 'record', game: GAME, at: T0, quotes: [quote('FLA', 1.54)] });
  assert.ok(typeof op !== 'string');
  assert.equal(op.quotes[0].url, '');
  assert.equal(oddsOp({ op: 'record', game: 'a/b', at: T0, quotes: [] }), 'game');
  assert.equal(oddsOp({ op: 'record', game: GAME, at: T0, quotes: [{ ...quote('FLA', 1.5), source: 'Bad Source' }] }), 'quote source');
  assert.equal(oddsOp({ op: 'record', game: GAME, at: T0, quotes: [{ ...quote('<b>', 1.5) }] }), 'quote selection');
  assert.equal(oddsOp({ op: 'drop', game: GAME, at: T0, quotes: [] }), 'op');
  assert.equal(oddsOp([]), 'not an object');
});
