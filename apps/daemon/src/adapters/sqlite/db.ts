import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { drizzle, type SqliteRemoteDatabase } from 'drizzle-orm/sqlite-proxy';
import { migrate } from 'drizzle-orm/sqlite-proxy/migrator';
import * as schema from './schema';

export type Db = SqliteRemoteDatabase<typeof schema>;

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '../../../drizzle');

/**
 * SQLite via Node's built-in `node:sqlite` (no native module to rebuild when the
 * repo is shared between macOS and Linux), wired into Drizzle's proxy driver.
 */
export async function openDatabase(file: string): Promise<{ db: Db; close: () => void }> {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const sqlite = new DatabaseSync(file);
  sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

  const db = drizzle(
    async (query, params, method) => {
      const stmt = sqlite.prepare(query);
      if (method === 'run') {
        stmt.run(...(params as never[]));
        return { rows: [] };
      }
      stmt.setReturnArrays(true);
      if (method === 'get') {
        const row = stmt.get(...(params as never[])) as unknown[] | undefined;
        return { rows: (row ?? undefined) as never };
      }
      return { rows: stmt.all(...(params as never[])) as unknown as unknown[][] };
    },
    { schema },
  );

  await migrate(
    db,
    async (queries) => {
      sqlite.exec('BEGIN');
      try {
        for (const q of queries) sqlite.exec(q);
        sqlite.exec('COMMIT');
      } catch (e) {
        sqlite.exec('ROLLBACK');
        throw e;
      }
    },
    { migrationsFolder: MIGRATIONS },
  );

  return { db, close: () => sqlite.close() };
}
