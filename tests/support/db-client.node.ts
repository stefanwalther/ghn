import { DatabaseSync, type StatementSync } from "node:sqlite";
import { rmSync } from "node:fs";
import { createTableRelationsHelpers, extractTablesRelationalConfig } from "drizzle-orm";
import { BetterSQLiteSession } from "drizzle-orm/better-sqlite3/session";
import { BaseSQLiteDatabase, SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import * as schema from "@/db/schema";
import { ensureSchema } from "@/db/ensure-schema";
import type { Db } from "@/db/client";

export interface TestDb {
  db: Db;
  sqlite: DatabaseSync;
  close(): void;
}

type Params = Parameters<StatementSync["run"]>;

function isThenable(value: unknown): boolean {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * The part of the better-sqlite3 API that Drizzle's synchronous session
 * uses, over `node:sqlite`.
 *
 * The production client is synchronous `bun:sqlite`, so the suite uses a
 * synchronous driver too: statements run when they are called, and a
 * transaction callback runs between BEGIN and COMMIT before the call
 * returns. A callback that returns a promise is refused, as better-sqlite3
 * does, because `bun:sqlite` would commit before the promise settled.
 *
 * `prepare` is looked up on the handle at call time, so a check can spy on
 * the statements the application prepares.
 */
function syncClient(sqlite: DatabaseSync) {
  return {
    prepare(sqlText: string) {
      const stmt = sqlite.prepare(sqlText);
      return {
        run: (...params: Params) => stmt.run(...params),
        all: (...params: Params) => stmt.all(...params),
        get: (...params: Params) => stmt.get(...params),
        raw() {
          stmt.setReturnArrays(true);
          return {
            all: (...params: Params) => stmt.all(...params),
            get: (...params: Params) => stmt.get(...params),
          };
        },
      };
    },
    transaction<A extends unknown[], R>(fn: (...args: A) => R) {
      const begin =
        (behavior: "DEFERRED" | "IMMEDIATE" | "EXCLUSIVE") =>
        (...args: A): R => {
          sqlite.exec(`BEGIN ${behavior}`);
          try {
            const result = fn(...args);
            if (isThenable(result)) {
              throw new TypeError("Transaction function cannot return a promise");
            }
            sqlite.exec("COMMIT");
            return result;
          } catch (err) {
            if (sqlite.isTransaction) sqlite.exec("ROLLBACK");
            throw err;
          }
        };
      return {
        deferred: begin("DEFERRED"),
        immediate: begin("IMMEDIATE"),
        exclusive: begin("EXCLUSIVE"),
      };
    },
  };
}

/**
 * A Drizzle client over `node:sqlite`, for the tests that need a real
 * database on the Node runtime.
 *
 * The production client uses `bun:sqlite`. This one runs Drizzle's
 * synchronous SQLite session over `node:sqlite`, so the same schema, the
 * same query code and the same transaction semantics run in both places.
 */
export function createDb(path: string): TestDb {
  const sqlite = new DatabaseSync(path);
  ensureSchema(sqlite);

  const dialect = new SQLiteSyncDialect();
  const tables = extractTablesRelationalConfig(schema, createTableRelationsHelpers);
  const relational = {
    fullSchema: schema,
    schema: tables.tables,
    tableNamesMap: tables.tableNamesMap,
  };
  const session = new BetterSQLiteSession(
    syncClient(sqlite) as never,
    dialect,
    relational,
    {}
  );
  const db = new BaseSQLiteDatabase("sync", dialect, session, relational) as unknown as Db;

  return {
    db,
    sqlite,
    close: () => sqlite.close(),
  };
}

export function createMemoryDb(): TestDb {
  return createDb(":memory:");
}

/**
 * The path the test suite's database client opens.
 *
 * It never falls back to the application's own database file. A test that
 * opened the real database would be able to delete the maintainer's inbox.
 *
 * The default is an in-memory database. A file would leave one database per
 * test file behind in the temporary directory, because a worker that is
 * killed rather than closed never runs its cleanup.
 */
export const TEST_DB_PATH: string = process.env.GHN_DB_PATH ?? ":memory:";

const instance = createDb(TEST_DB_PATH);

// The handle is closed when the worker exits.
process.once("exit", () => {
  try {
    instance.sqlite.close();
  } catch {
    // The handle may already be closed.
  }
  if (TEST_DB_PATH === ":memory:") return;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${TEST_DB_PATH}${suffix}`, { force: true });
    } catch {
      // The file may already be gone.
    }
  }
});

/** The database the aliased `@/db/client` resolves to inside a test. */
export const db: Db = instance.db;

export const sqlite: DatabaseSync = instance.sqlite;
