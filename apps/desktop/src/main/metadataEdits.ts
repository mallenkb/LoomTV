import type { MaintenanceRequest } from '../shared/maintenance.ts';
import type { MediaItem } from './metadata/types.ts';
import {
  getMediaRenameDatabase,
  getMetadataRefreshState,
  recordMetadataRefresh,
  saveLibraryItemToDatabase,
} from './database.ts';

function capture(item: MediaItem) {
  return {
    title: item.title,
    year: item.year,
    genres: item.genres,
    core: getMetadataRefreshState(item.id, 'core')?.locked ?? false,
    artwork: getMetadataRefreshState(item.id, 'artwork')?.locked ?? false,
  };
}
type Fields = ReturnType<typeof capture>;
type Change = { id: string; before: Fields; after: Fields };

export function maintenanceStore() {
  const db = getMediaRenameDatabase();
  db.exec(
    'CREATE TABLE IF NOT EXISTS desktop_manual_roots (folder TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS desktop_metadata_edits (id INTEGER PRIMARY KEY, created INTEGER NOT NULL, changes_json TEXT NOT NULL, undone INTEGER NOT NULL DEFAULT 0)',
  );
  return db;
}

export function editMetadata(
  request: Extract<MaintenanceRequest, { action: 'edit' | 'undo' }>,
  items: MediaItem[],
) {
  const db = maintenanceStore();
  const byId = new Map(items.map((item) => [item.id, item]));
  return db
    .transaction(() => {
      const previous =
        request.action === 'undo'
          ? (db
              .prepare('SELECT id, changes_json FROM desktop_metadata_edits WHERE id=? AND undone=0')
              .get(request.editId) as { id: number; changes_json: string } | undefined)
          : undefined;
      if (!previous && request.action === 'undo') throw new Error('This edit is no longer available to undo.');
      const undo = new Map(
        (previous ? (JSON.parse(previous.changes_json) as Change[]) : []).map((change) => [change.id, change]),
      );
      const ids = request.action === 'edit' ? new Set(request.ids) : new Set(undo.keys());
      if (request.action === 'edit' && request.title && ids.size !== 1)
        throw new Error('Rename one title at a time.');
      const changes: Change[] = [];
      for (const id of ids) {
        const item = byId.get(id);
        if (!item) throw new Error('A selected title has moved. Refresh the library and try again.');
        const before = capture(item);
        const after = { ...before };
        if (request.action === 'edit') {
          if (request.title) after.title = request.title;
          if (request.year) after.year = request.year;
          if (request.genre) after.genres = [...new Set([...before.genres, request.genre])];
          after.core = request.core ?? (request.title || request.year || request.genre ? true : before.core);
          after.artwork = request.artwork ?? before.artwork;
        } else {
          const stored = undo.get(id);
          if (!stored) throw new Error('The edit record is unavailable.');
          if (JSON.stringify(before) !== JSON.stringify(stored.after))
            throw new Error('Metadata changed since this edit. Your newer values were kept.');
          Object.assign(after, stored.before);
        }
        if (JSON.stringify(before) === JSON.stringify(after)) continue;
        saveLibraryItemToDatabase({ ...item, title: after.title, genres: after.genres, year: after.year });
        for (const key of ['core', 'artwork'] as const) {
          if (before[key] !== after[key]) recordMetadataRefresh(id, key, { locked: after[key] });
        }
        changes.push({ id, before, after });
      }
      if (!changes.length) return undefined;
      if (previous) {
        db.prepare('UPDATE desktop_metadata_edits SET undone=1 WHERE id=?').run(previous.id);
        return previous.id;
      }
      return Number(
        db
          .prepare('INSERT INTO desktop_metadata_edits(created,changes_json) VALUES(?,?)')
          .run(Date.now(), JSON.stringify(changes)).lastInsertRowid,
      );
    })
    .immediate();
}

export function editHistory(offset: number) {
  const rows = maintenanceStore()
    .prepare(
      'SELECT id,created,undone,changes_json FROM desktop_metadata_edits ORDER BY id DESC LIMIT 20 OFFSET ?',
    )
    .all(offset) as Array<{ id: number; created: number; undone: number; changes_json: string }>;
  return rows.map(({ changes_json, ...entry }) => {
    const changes = JSON.parse(changes_json) as Change[];
    const summary = changes
      .map(({ before, after }) => {
        const diff = (Object.keys(before) as (keyof Fields)[])
          .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
          .map((key) => key + ' ' + String(before[key] ?? '') + ' → ' + String(after[key] ?? ''));
        return before.title + ' • ' + diff.join(', ');
      })
      .join('\n');
    return { ...entry, summary, count: changes.length };
  });
}
