import { chmodSync, mkdirSync } from "node:fs";
import { isWindows } from "../platform/paths.js";
import { join } from "node:path";
import { migrateDatabase } from "./migrations.js";
import { openSqlite, type SqliteDatabase } from "./sqlite.js";

export { transaction, type SqliteDatabase } from "./sqlite.js";

export interface DatabaseHandle {
  sqlite: SqliteDatabase;
  checkpoint(): void;
  close(): void;
}

export function databasePath(stateDir: string): string {
  return join(stateDir, "gemini-workspace.sqlite");
}

const WAL_CHECKPOINT_INTERVAL_MS = 30 * 60_000;

export function openDatabase(stateDir: string): DatabaseHandle {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  if (!isWindows) chmodSync(stateDir, 0o700);
  const path = databasePath(stateDir);
  const sqlite = openSqlite(path);
  if (!isWindows) chmodSync(path, 0o600);
  sqlite.exec(`
    pragma journal_mode = WAL;
    pragma synchronous = NORMAL;
    pragma busy_timeout = 5000;
    pragma foreign_keys = ON;
  `);
  migrateDatabase(sqlite);

  const checkpoint = () => {
    try {
      sqlite.exec("pragma wal_checkpoint(TRUNCATE);");
    } catch {
      /* best effort; DB may be busy or closed */
    }
  };

  const walTimer = setInterval(checkpoint, WAL_CHECKPOINT_INTERVAL_MS);
  walTimer.unref();

  return {
    sqlite,
    checkpoint,
    close: () => {
      clearInterval(walTimer);
      checkpoint();
      sqlite.close();
    },
  };
}
