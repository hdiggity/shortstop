// The SQL every SQLite-backed Durable Object of Part E speaks (Profiles, OddsBook): four synchronous calls over the
// object's own storage, so a whole op runs inside one transaction with no await between a read and the write that
// depends on it. worker/test/fixtures/sqlite.ts is the same four calls over node:sqlite, for tests.

/** What a statement binds. A BLOB is bound as an ArrayBuffer; it comes back as a Uint8Array. */
export type SqlValue = string | number | null | ArrayBuffer;

export interface Sql {
  /** Runs one statement to its end; the rows it wrote. */
  run(sql: string, ...args: SqlValue[]): number;
  /** The first row, or null. BLOB columns come back as Uint8Array. */
  one<T>(sql: string, ...args: SqlValue[]): T | null;
  /** Every row. BLOB columns come back as Uint8Array. */
  all<T>(sql: string, ...args: SqlValue[]): T[];
  /** Runs fn as one transaction: every write in it lands, or none does when it throws. fn must not await. */
  batch(fn: () => void): void;
}

/** The part of a Durable Object's ctx.storage this needs: SQL refuses BEGIN and COMMIT there, so batch is transactionSync. */
export interface SqlStorage {
  sql: { exec(sql: string, ...args: SqlValue[]): { toArray(): unknown[]; rowsWritten: number } };
  transactionSync<T>(fn: () => T): T;
}

/** A row as a plain object, its BLOBs (an ArrayBuffer from the platform) as Uint8Array, so both adapters agree. */
function plain(row: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
    out[key] = value instanceof ArrayBuffer ? new Uint8Array(value) : value;
  }
  return out;
}

export function storageSql(storage: SqlStorage): Sql {
  const rows = (sql: string, args: SqlValue[]): Record<string, unknown>[] => storage.sql.exec(sql, ...args).toArray().map(plain);
  return {
    run(sql, ...args) {
      const cursor = storage.sql.exec(sql, ...args);
      cursor.toArray(); // the cursor runs the statement as it is read; rowsWritten is final only at its end
      return cursor.rowsWritten;
    },
    one<T>(sql: string, ...args: SqlValue[]): T | null {
      return (rows(sql, args)[0] as T | undefined) ?? null;
    },
    all<T>(sql: string, ...args: SqlValue[]): T[] {
      return rows(sql, args) as T[];
    },
    batch(fn) {
      storage.transactionSync(fn);
    },
  };
}
