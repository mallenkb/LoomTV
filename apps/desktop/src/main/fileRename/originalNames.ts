import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';

/**
 * The name and location each file had before LoomTV first renamed or moved
 * it, recorded once and never changed afterwards.
 *
 * Files are identified by device, inode and size, which a rename or a move on
 * the same drive keeps, so a file renamed twice still maps to its first name.
 * The size guards against the drive reusing an inode for a different file.
 */

type Move = { from: string; to: string };
type LoggedMove = Move & { role: string };
type History = Iterable<{ undoneAt: number; operations: readonly LoggedMove[] }>;

export function fileIdentity(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.size}` : null;
  } catch {
    return null;
  }
}

export function createOriginalNameStore(getDatabase: () => BetterSqlite3.Database) {
  /** Call after files have moved. A file already on record keeps its first name. */
  function recordMoves(moves: readonly Move[], now = Date.now(), identities?: readonly (string | null)[]): number {
    const database = getDatabase();
    const insert = database.prepare('INSERT OR IGNORE INTO media_original_names (identity, original_path, current_path, recorded_at) VALUES (?, ?, ?, ?)');
    const update = database.prepare('UPDATE media_original_names SET current_path = ? WHERE identity = ?');
    let recorded = 0;
    database.transaction(() => {
      for (const [index, move] of moves.entries()) {
        const identity = identities ? identities[index] : fileIdentity(move.to);
        if (!identity) continue;
        recorded++;
        if (insert.run(identity, move.from, move.to, now).changes === 0) update.run(move.to, identity);
      }
    })();
    return recorded;
  }

  /** The file's first recorded path, or null when LoomTV never renamed it. */
  function originalPath(filePath: string): string | null {
    const identity = fileIdentity(filePath);
    if (!identity) return null;
    const row = getDatabase().prepare('SELECT original_path FROM media_original_names WHERE identity = ?').get(identity) as { original_path?: string } | undefined;
    return row?.original_path && path.resolve(row.original_path) !== path.resolve(filePath) ? row.original_path : null;
  }

  /**
   * Fill the record from rename history kept before this table existed:
   * replay every batch oldest first, following renamed folders, and record
   * each file that is still where history left it. Undone batches put files
   * back, so they are skipped. Returns the number of files recorded.
   */
  function historyMoves(batches: History): Move[] {
    const origin = new Map<string, string>();
    for (const batch of batches) {
      if (batch.undoneAt) continue;
      for (const operation of batch.operations) {
        if (!operation.from || !operation.to) continue;
        if (operation.role === 'folder') {
          const prefix = operation.from + path.sep;
          for (const [current, first] of [...origin]) {
            if (!current.startsWith(prefix)) continue;
            origin.delete(current);
            origin.set(operation.to + current.slice(operation.from.length), first);
          }
          continue;
        }
        if (operation.role !== 'video' && operation.role !== 'sidecar') continue;
        const first = origin.get(operation.from) ?? operation.from;
        origin.delete(operation.from);
        origin.set(operation.to, first);
      }
    }
    return [...origin].map(([to, from]) => ({ from, to }));
  }

  function backfillFromHistory(batches: History): number {
    return recordMoves(historyMoves(batches));
  }

  // Read one operation log at a time. Undo records cannot contribute a name.
  function* history(): Generator<{ undoneAt: number; operations: LoggedMove[] }> {
    const rows = getDatabase().prepare(
      'SELECT operations_json FROM media_rename_batches WHERE undone_at = 0 ORDER BY created_at, id',
    ).iterate() as Iterable<{ operations_json: string }>;
    for (const row of rows) yield { undoneAt: 0, operations: JSON.parse(row.operations_json) as LoggedMove[] };
  }

  const key = 'desktop_original_names_backfill_v1';
  function pendingBackfill(readHistory: () => History) {
    const database = getDatabase();
    // Completed batches are immutable apart from undo. Read their small headers
    // before decoding operation logs or touching files on removable drives.
    const headers = database.prepare('SELECT id, undone_at FROM media_rename_batches ORDER BY created_at DESC, id DESC').all();
    if (!headers.length) return;
    const digest = createHash('sha256').update(JSON.stringify(headers)).digest('hex');
    // The canonical server creates this table, but a standalone desktop
    // database can run this migration before the server has opened it.
    database.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    if (database.prepare('SELECT value FROM meta WHERE key = ?').pluck().get(key) === digest) return;
    return { digest, moves: historyMoves(readHistory()) };
  }

  function complete(digest: string, expected: number, recorded: number) {
    // A disconnected disk must be retried on the next launch.
    if (recorded === expected) {
      getDatabase().prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(key, digest);
    }
    return recorded;
  }

  function backfillIfNeeded(readHistory: () => History = history): number {
    const pending = pendingBackfill(readHistory);
    return pending ? complete(pending.digest, pending.moves.length, recordMoves(pending.moves)) : 0;
  }

  async function backfillInBackground(shouldStop: () => boolean): Promise<number | null> {
    const pending = pendingBackfill(history);
    if (!pending) return 0;
    let recorded = 0;
    for (let offset = 0; offset < pending.moves.length; offset += 16) {
      if (shouldStop()) return null;
      const batch = pending.moves.slice(offset, offset + 16);
      const identities = await Promise.all(batch.map(async (move) => {
        try {
          const stat = await fs.promises.stat(move.to);
          return stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.size}` : null;
        } catch {
          return null;
        }
      }));
      // A foreground rename can finish the migration while stat is in flight.
      if (shouldStop()) return null;
      recorded += recordMoves(batch, Date.now(), identities);
    }
    return complete(pending.digest, pending.moves.length, recorded);
  }

  function isEmpty(): boolean {
    return !getDatabase().prepare('SELECT 1 FROM media_original_names LIMIT 1').get();
  }

  return { recordMoves, originalPath, backfillFromHistory, backfillIfNeeded, backfillInBackground, isEmpty };
}
