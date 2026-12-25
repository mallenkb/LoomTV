// Rename history, the crash journal and cleanup records, in one SQLite file in the state folder.
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class OrganizeError extends Error {}

// better-sqlite3's interface over node:sqlite, so Electron's stores run unchanged.
function adapt(sqlite) {
  let depth = 0;
  return {
    prepare: sql => sqlite.prepare(sql),
    exec: sql => sqlite.exec(sql),
    transaction: run => (...args) => {
      const name = `step_${depth++}`;
      sqlite.exec(`SAVEPOINT ${name}`);
      try {
        const result = run(...args);
        sqlite.exec(`RELEASE ${name}`);
        return result;
      } catch (error) {
        sqlite.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
        throw error;
      } finally { depth--; }
    },
    close: () => sqlite.close(),
  };
}

export function openStore(state) {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const file = join(state, 'organize.sqlite');
  let sqlite;
  try {
    sqlite = new DatabaseSync(file, { timeout: 5000 });
    // Holding the lock for the whole job keeps two jobs from moving files at once. Every
    // commit reaches the disk before the next move, so the journal is never behind the files.
    sqlite.exec(`PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
      PRAGMA fullfsync=1; PRAGMA foreign_keys=ON; BEGIN EXCLUSIVE; COMMIT`);
    chmodSync(file, 0o600);
    if (sqlite.prepare('PRAGMA user_version').get().user_version > 1) throw new OrganizeError('A newer LoomTV wrote the rename history. Update LoomTV to organize files.');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, undone_at INTEGER NOT NULL,
        automatic INTEGER NOT NULL, renamed INTEGER NOT NULL, operations_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS journal(id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, roots_json TEXT NOT NULL,
        operations_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS locks(file_path TEXT NOT NULL, rejected_name TEXT NOT NULL, PRIMARY KEY(file_path, rejected_name));
      CREATE TABLE IF NOT EXISTS deliveries(id INTEGER PRIMARY KEY AUTOINCREMENT, moves_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settling(file_path TEXT PRIMARY KEY, stamp TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS media_match_confirmations(media_id TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, result_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS library_cleanup_batches(id TEXT PRIMARY KEY, created_at INTEGER NOT NULL,
        restored_at INTEGER NOT NULL DEFAULT 0, items_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS subtitle_check_cache(sidecar_path TEXT PRIMARY KEY, signature TEXT NOT NULL,
        verdict_json TEXT NOT NULL, checked_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS track_checks(file_path TEXT PRIMARY KEY, stamp TEXT NOT NULL, tracks INTEGER NOT NULL, seconds REAL NOT NULL DEFAULT 0);
      PRAGMA user_version=1;
    `);
  } catch (error) {
    sqlite?.close();
    if (error instanceof OrganizeError) throw error;
    if (/locked|busy/i.test(error.message)) throw new OrganizeError('Another job is organizing files. Try again when it finishes.');
    throw new OrganizeError('The rename history could not be opened, so no files were changed. Check organize.sqlite and its permissions.');
  }
  return adapt(sqlite);
}
