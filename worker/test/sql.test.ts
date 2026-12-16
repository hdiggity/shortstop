// The SQL adapter Part E's Durable Objects share (worker/src/sql.ts) against its node:sqlite stand-in
// (worker/test/fixtures/sqlite.ts): storageSql runs over a stand-in of the platform's ctx.storage, the stand-in
// straight over the engine, and the same statements must give the same rows and counts on both. So a store tested
// on the stand-in behaves the same over the platform's storage.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storageSql } from '../src/sql.ts';
import type { Sql, SqlStorage, SqlValue } from '../src/sql.ts';
import { sqliteSql, sqliteStorage } from './fixtures/sqlite.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS counters (name TEXT NOT NULL, hour TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (name, hour)) WITHOUT ROWID;
-- a comment between statements, and a semicolon inside a string: 'a;b'
CREATE TABLE IF NOT EXISTS hour_keys (hour TEXT PRIMARY KEY, key BLOB, note TEXT DEFAULT 'a;b') WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS counters_hour ON counters(hour);
`;

const KEY = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
const keyBuffer = (): ArrayBuffer => KEY.slice().buffer;

/** The same script on one adapter: every call's result, in order. */
function script(sql: Sql): unknown[] {
  const out: unknown[] = [];
  out.push(sql.run(SCHEMA));
  out.push(sql.run('INSERT INTO hour_keys (hour, key) VALUES (?, ?)', '2026-12-16T01', keyBuffer()));
  out.push(sql.run('INSERT INTO hour_keys (hour, key) VALUES (?, ?)', '2026-12-16T02', null));
  out.push(sql.run('INSERT OR IGNORE INTO hour_keys (hour, key) VALUES (?, ?)', '2026-12-16T01', keyBuffer())); // 0 rows
  for (const name of ['authorize', 'authorize', 'register']) {
    out.push(sql.run('INSERT INTO counters (name, hour, n) VALUES (?, ?, 1) ON CONFLICT (name, hour) DO UPDATE SET n = n + 1', name, '2026-12-16T01'));
  }
  // A cap as a conditional update: the row count decides, and a refusal writes nothing.
  out.push(sql.run('UPDATE counters SET n = n + 1 WHERE name = ? AND hour = ? AND n < ?', 'authorize', '2026-12-16T01', 3));
  out.push(sql.run('UPDATE counters SET n = n + 1 WHERE name = ? AND hour = ? AND n < ?', 'authorize', '2026-12-16T01', 3));
  out.push(sql.one('SELECT name, hour, n FROM counters WHERE name = ?', 'authorize'));
  out.push(sql.one('SELECT name FROM counters WHERE name = ?', 'nobody'));
  out.push(sql.all('SELECT name, n FROM counters ORDER BY name'));
  out.push(sql.all('SELECT hour, key, note FROM hour_keys ORDER BY hour'));
  out.push(sql.one('SELECT key FROM hour_keys WHERE hour = ?', '2026-12-16T01'));
  out.push(sql.all('UPDATE counters SET n = n * 10 WHERE n > ? RETURNING name, n', 1));
  out.push(sql.one('SELECT count(*) AS rows, sum(n) AS total, avg(n) AS mean FROM counters'));
  out.push(sql.run('DELETE FROM counters WHERE hour < ?', '2026-12-16T02'));
  out.push(sql.all('SELECT * FROM counters'));
  return out;
}

const both = (): Array<[string, Sql]> => [['storageSql', storageSql(sqliteStorage())], ['stand-in', sqliteSql()]];

test('storageSql and the node:sqlite stand-in give the same rows and counts for the same statements', () => {
  const platform = script(storageSql(sqliteStorage()));
  const standIn = script(sqliteSql());
  assert.deepEqual(platform, standIn);
  // The counts are what a store's caps read: one row each, none for an ignored insert or a refused cap.
  assert.deepEqual(standIn.slice(1, 9), [1, 1, 0, 1, 1, 1, 1, 0]);
  assert.deepEqual(standIn[9], { name: 'authorize', hour: '2026-12-16T01', n: 3 });
  assert.equal(standIn[10], null);
  assert.deepEqual(standIn[11], [{ name: 'authorize', n: 3 }, { name: 'register', n: 1 }]);
  assert.deepEqual(standIn[14], [{ name: 'authorize', n: 30 }]);
  assert.deepEqual(standIn[15], { rows: 2, total: 31, mean: 15.5 });
  assert.equal(standIn[16], 2);
  assert.deepEqual(standIn[17], []);
  // Rows are plain objects, as the platform's are.
  for (const value of [platform[9], standIn[9]]) assert.equal(Object.getPrototypeOf(value), Object.prototype);
});

test('a BLOB bound as an ArrayBuffer comes back as a Uint8Array from both, byte for byte', () => {
  for (const [name, sql] of both()) {
    sql.run(SCHEMA);
    sql.run('INSERT INTO hour_keys (hour, key) VALUES (?, ?)', 'h', keyBuffer());
    const row = sql.one<{ key: unknown }>('SELECT key FROM hour_keys WHERE hour = ?', 'h');
    assert.ok(row?.key instanceof Uint8Array, name);
    assert.deepEqual([...(row.key as Uint8Array)], [...KEY], name);
    const listed = sql.all<{ key: unknown }>('SELECT key FROM hour_keys');
    assert.ok(listed[0].key instanceof Uint8Array, name);
  }
  // The platform's own cursor hands a BLOB back as an ArrayBuffer; storageSql is what turns it into a Uint8Array.
  const storage = sqliteStorage();
  storage.sql.exec(SCHEMA);
  storage.sql.exec('INSERT INTO hour_keys (hour, key) VALUES (?, ?)', 'h', keyBuffer());
  const raw = storage.sql.exec('SELECT key FROM hour_keys').toArray() as Array<{ key: unknown }>;
  assert.ok(raw[0].key instanceof ArrayBuffer && !(raw[0].key instanceof Uint8Array));
  assert.equal((raw[0].key as ArrayBuffer).byteLength, KEY.length);
});

test('batch: every write lands, or none does when the function throws', () => {
  for (const [name, sql] of both()) {
    sql.run(SCHEMA);
    sql.batch(() => {
      sql.run("INSERT INTO counters VALUES ('a', 'h', 1)");
      sql.run("INSERT INTO counters VALUES ('b', 'h', 1)");
    });
    assert.equal(sql.one<{ n: number }>('SELECT count(*) AS n FROM counters')?.n, 2, name);
    const boom = new Error('refused after a write');
    assert.throws(() => sql.batch(() => {
      sql.run("INSERT INTO counters VALUES ('c', 'h', 1)");
      sql.run("UPDATE counters SET n = 99 WHERE name = 'a'");
      throw boom;
    }), (err) => err === boom, name);
    assert.deepEqual(sql.all('SELECT name, n FROM counters ORDER BY name'), [{ name: 'a', n: 1 }, { name: 'b', n: 1 }], name);
    // A statement that fails inside a batch rolls back the writes before it.
    assert.throws(() => sql.batch(() => {
      sql.run("INSERT INTO counters VALUES ('d', 'h', 1)");
      sql.run("INSERT INTO counters VALUES ('a', 'h', 1)"); // the primary key is taken
    }), /UNIQUE|constraint/i, name);
    assert.equal(sql.one<{ n: number }>("SELECT count(*) AS n FROM counters WHERE name = 'd'")?.n, 0, name);
  }
});

test('batch inside a batch: the inner one rolls back alone when it throws and the outer one goes on', () => {
  for (const [name, sql] of both()) {
    sql.run(SCHEMA);
    sql.batch(() => {
      sql.run("INSERT INTO counters VALUES ('outer', 'h', 1)");
      assert.throws(() => sql.batch(() => {
        sql.run("INSERT INTO counters VALUES ('inner', 'h', 1)");
        throw new Error('inner');
      }), /inner/);
      sql.batch(() => sql.run("INSERT INTO counters VALUES ('second', 'h', 1)"));
    });
    assert.deepEqual(sql.all('SELECT name FROM counters ORDER BY name'), [{ name: 'outer' }, { name: 'second' }], name);
  }
});

test('the stand-ins keep the platform\'s rules: no transaction statements, no promise in a batch', () => {
  for (const [name, sql] of both()) {
    sql.run(SCHEMA);
    for (const statement of ['BEGIN', 'BEGIN TRANSACTION', 'COMMIT', 'END', 'ROLLBACK', 'SAVEPOINT x', 'RELEASE x', '-- note\nbegin']) {
      assert.throws(() => sql.run(statement), /refuses transaction statements/, `${name}: ${statement}`);
    }
    assert.throws(() => sql.run('SELECT 1; COMMIT'), /refuses transaction statements/, name);
    // An await inside a batch would end the transaction on the platform: here it is refused and rolled back.
    assert.throws(() => sql.batch((async () => {
      sql.run("INSERT INTO counters VALUES ('late', 'h', 1)");
    }) as unknown as () => void), /must be synchronous/, name);
    assert.equal(sql.one<{ n: number }>("SELECT count(*) AS n FROM counters WHERE name = 'late'")?.n, 0, name);
  }
});

test('several statements in one string all run, the arguments bound to the last, as the platform does', () => {
  for (const [name, sql] of both()) {
    assert.equal(sql.run(SCHEMA), 0, name);
    assert.deepEqual(sql.all("SELECT name FROM sqlite_master WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%' ORDER BY name"),
      [{ name: 'counters' }, { name: 'counters_hour' }, { name: 'hour_keys' }], name);
    const written = sql.run("INSERT INTO counters VALUES ('a', 'h', 1); INSERT INTO counters VALUES (?, ?, ?)", 'b', 'h', 2);
    assert.equal(written, 2, name);
    assert.deepEqual(sql.all('SELECT name, n FROM counters ORDER BY name'), [{ name: 'a', n: 1 }, { name: 'b', n: 2 }], name);
    assert.deepEqual(sql.one("UPDATE counters SET n = 5 WHERE name = 'a'; SELECT n FROM counters WHERE name = ?", 'a'), { n: 5 }, name);
    assert.throws(() => sql.run(''), name);
  }
});

test('storageSql reads the cursor to its end before it takes rowsWritten, and hands the arguments through', () => {
  const calls: Array<{ sql: string; args: SqlValue[] }> = [];
  // A cursor like the platform's: it runs as it is read, so rowsWritten is final only once it has been read.
  const lazy: SqlStorage = {
    sql: {
      exec(sql: string, ...args: SqlValue[]) {
        calls.push({ sql, args });
        let read = false;
        return {
          toArray() {
            read = true;
            return [{ n: 1, blob: new Uint8Array([7, 8]).buffer }];
          },
          get rowsWritten() {
            return read ? 3 : 0;
          },
        };
      },
    },
    transactionSync: (fn) => fn(),
  };
  const sql = storageSql(lazy);
  assert.equal(sql.run('UPDATE t SET n = ?', 4), 3);
  const row = sql.one<{ n: number; blob: Uint8Array }>('SELECT n, blob FROM t WHERE k = ?', 'x');
  assert.equal(row?.n, 1);
  assert.deepEqual([...(row?.blob ?? [])], [7, 8]);
  assert.deepEqual(calls, [{ sql: 'UPDATE t SET n = ?', args: [4] }, { sql: 'SELECT n, blob FROM t WHERE k = ?', args: ['x'] }]);
  let ran = 0;
  sql.batch(() => {
    ran++;
  });
  assert.equal(ran, 1);
});

test('the stand-in opens a file when given a path, so a test can read what was written to disk', async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'shortstop-sql-'));
  try {
    const sql = sqliteSql(join(dir, 'store.db'));
    sql.run(SCHEMA);
    sql.run('INSERT INTO hour_keys (hour, note) VALUES (?, ?)', 'h', 'written-to-disk');
    sql.db.close();
    assert.ok(readFileSync(join(dir, 'store.db')).includes('written-to-disk'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
