// Tests only: worker/src/sql.ts's four calls over node:sqlite's DatabaseSync (Node 26 loads it with no flag), and a
// stand-in for a Durable Object's ctx.storage over the same engine, so storageSql itself runs in tests.
//
// Both keep the platform's rules, so a test fails where production would:
// - a string holding several statements runs each in turn, its arguments bound to the last, as the platform's
//   sql.exec does (node:sqlite's prepare alone would run only the first and drop the rest without a word);
// - BEGIN, COMMIT, ROLLBACK, SAVEPOINT, RELEASE and END are refused: the platform's SQL refuses them, and a
//   transaction is batch() (transactionSync there; BEGIN and COMMIT here, a savepoint when nested);
// - a batch function that returns a promise is rolled back and refused: an await inside a transaction would end it;
// - rows are plain objects with BLOBs as Uint8Array. The storage stand-in hands BLOBs back as ArrayBuffer, as the
//   platform does, so storageSql's conversion is what tests see.
// Rows written are SQLite's count of rows changed by the call, every statement in it. The platform also counts each
// index entry a write touches, so a count there can be higher.

import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, StatementSync } from 'node:sqlite';
import type { Sql, SqlStorage, SqlValue } from '../../src/sql.ts';

export interface TestSql extends Sql { db: DatabaseSync }
export interface TestStorage extends SqlStorage { db: DatabaseSync }

/** Whitespace, semicolons and comments only: nothing left to run. */
const NOTHING = /^(?:\s|;|--[^\n]*(?:\n|$)|\/\*[\s\S]*?(?:\*\/|$))*$/;
const LEADING = /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?(?:\*\/|$))*/;
const CONTROL = /^(?:begin|commit|end|rollback|savepoint|release)\b/i;

const open = (db: DatabaseSync | string): DatabaseSync => (typeof db === 'string' ? new DatabaseSync(db) : db);
const bind = (args: SqlValue[]): SQLInputValue[] => args.map((a) => (a instanceof ArrayBuffer ? new Uint8Array(a) : a));
const plain = (row: unknown): Record<string, unknown> => ({ ...(row as Record<string, unknown>) });
/**
 * Rows changed on this connection so far, triggers included. A statement's own `changes` is no use: SQLite leaves it
 * at the last INSERT, UPDATE or DELETE, so a CREATE or SELECT run after a write would report that write again.
 */
const changed = (db: DatabaseSync): number => Number((db.prepare('SELECT total_changes() AS n').get() as { n: number }).n);

/**
 * Every statement in the string, in order, as SQLite's own parser splits it: each is prepared only once the one
 * before it has run, so a table made by one statement can be used by the next. `last` runs the final statement
 * with the arguments; the others run with none. Returns what `last` returned.
 */
function statements<T>(db: DatabaseSync, sql: string, args: SqlValue[], last: (stmt: StatementSync, args: SQLInputValue[]) => T): T {
  let rest = sql;
  for (;;) {
    const stmt = db.prepare(rest); // throws on an empty string, as the platform does
    const text = stmt.sourceSQL;
    if (CONTROL.test(text.replace(LEADING, ''))) {
      throw new Error(`the Durable Object's SQL refuses transaction statements (${text.replace(LEADING, '').split(/\s/)[0]}); use batch()`);
    }
    rest = rest.slice(text.length);
    if (NOTHING.test(rest)) return last(stmt, bind(args));
    stmt.run();
  }
}

/** fn as one transaction: BEGIN and COMMIT, or a savepoint inside another; rolled back when it throws or returns a promise. */
let savepoints = 0;
function transaction<T>(db: DatabaseSync, fn: () => T): T {
  const outer = !db.isTransaction;
  const name = `sp${++savepoints}`;
  db.exec(outer ? 'BEGIN' : `SAVEPOINT ${name}`);
  let value: T;
  try {
    value = fn();
    if (value !== null && typeof value === 'object' && typeof (value as { then?: unknown }).then === 'function') {
      throw new TypeError('a batch function must be synchronous: an await inside it would end the transaction');
    }
  } catch (err) {
    db.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`);
    throw err;
  }
  db.exec(outer ? 'COMMIT' : `RELEASE ${name}`);
  return value;
}

/** Sql over node:sqlite: what a store's tests run on. Pass a file path to look at the file afterwards; in memory by default. */
export function sqliteSql(db: DatabaseSync | string = ':memory:'): TestSql {
  const base = open(db);
  const rows = (sql: string, args: SqlValue[]): Record<string, unknown>[] =>
    statements(base, sql, args, (stmt, bound) => stmt.all(...bound)).map(plain);
  return {
    db: base,
    run: (sql, ...args) => {
      const before = changed(base);
      statements(base, sql, args, (stmt, bound) => stmt.run(...bound));
      return changed(base) - before;
    },
    one: <T>(sql: string, ...args: SqlValue[]): T | null => (rows(sql, args)[0] as T | undefined) ?? null,
    all: <T>(sql: string, ...args: SqlValue[]): T[] => rows(sql, args) as T[],
    batch: (fn) => {
      transaction(base, fn);
    },
  };
}

/** A BLOB as the platform hands it back: an ArrayBuffer of exactly its bytes. */
function platformRow(row: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
    out[key] = value instanceof Uint8Array ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) : value;
  }
  return out;
}

/**
 * A stand-in for a SQLite-backed Durable Object's ctx.storage (its sql.exec and transactionSync), over node:sqlite.
 * The cursor is read once, as the platform's is; rowsWritten counts the rows every statement in the string changed.
 */
export function sqliteStorage(db: DatabaseSync | string = ':memory:'): TestStorage {
  const base = open(db);
  return {
    db: base,
    sql: {
      exec(sql: string, ...args: SqlValue[]) {
        const before = changed(base);
        let rows: Record<string, unknown>[] = statements(base, sql, args, (stmt, bound) => stmt.all(...bound)).map(platformRow);
        const rowsWritten = changed(base) - before;
        return {
          toArray: (): unknown[] => {
            const out = rows;
            rows = [];
            return out;
          },
          rowsWritten,
        };
      },
    },
    transactionSync: <T>(fn: () => T): T => transaction(base, fn),
  };
}
