import { chmodSync, closeSync, openSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { BaseSqliteStorage, BaseSqliteStorageDriver } from '@mtcute/node';
import type { ISqliteDatabase, ISqliteStatement, ITelegramStorageProvider } from '@mtcute/node';

// DGX-2202: mtcute's persistent storage over the built-in node:sqlite. The image
// cannot compile better-sqlite3 (pnpm-workspace.yaml allowBuilds: false), and
// @mtcute/node's SqliteStorage dies at runtime with "Could not locate the
// bindings file". node:sqlite is stdlib since Node 22.13 (pods run 22.23) and
// mtcute exports BaseSqliteStorageDriver, so only the ISqliteDatabase shim is ours.

class NodeSqliteDatabase implements ISqliteDatabase {
  private readonly db: DatabaseSync;

  constructor(filename: string) {
    // DGX-2202 C4: the file holds the auth key. Owner-only before SQLite opens it
    // (the -wal/-shm files SQLite creates copy this mode).
    closeSync(openSync(filename, 'a', 0o600));
    chmodSync(filename, 0o600);
    this.db = new DatabaseSync(filename);
    this.db.exec('PRAGMA journal_mode = WAL');
  }

  // shortcut: mtcute's transaction bodies are synchronous (driver._runMany,
  // _initialize); no async fns, no nesting. Upgrade to savepoints if a caller ever needs it.
  transaction<F extends (...args: any[]) => any>(fn: F): F {
    return ((...args: unknown[]) => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn(...args);
        this.db.exec('COMMIT');
        return result;
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }) as F;
  }

  prepare<T extends unknown[]>(sql: string): ISqliteStatement<T> {
    const stmt = this.db.prepare(sql);
    return {
      run: (...params: T) => void stmt.run(...(params as unknown as SQLInputValue[])),
      get: (...params: T) => stmt.get(...(params as unknown as SQLInputValue[])),
      all: (...params: T) => stmt.all(...(params as unknown as SQLInputValue[])),
    };
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  close(): void {
    this.db.close();
  }
}

export class NodeSqliteStorageDriver extends BaseSqliteStorageDriver {
  constructor(private readonly filename: string) {
    super();
  }

  _createDatabase(): ISqliteDatabase {
    return new NodeSqliteDatabase(this.filename);
  }
}

/**
 * Persistent mtcute storage: the update state (pts/qts/date/seq) and peers live
 * in a SQLite file, so `catchUp` can resume where the connector left off.
 */
export class NodeSqliteStorage extends BaseSqliteStorage implements ITelegramStorageProvider {
  constructor(filename: string) {
    super(new NodeSqliteStorageDriver(filename));
  }
}
