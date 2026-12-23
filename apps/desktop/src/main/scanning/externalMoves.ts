import fs from 'node:fs';
import { assertLibraryPath, inventoryIdentity, within, type ImportRecord } from '../fileRename/importInventory.ts';
import type { MediaItem } from '../metadata/types.ts';

function files(items: readonly MediaItem[]) {
  const paths = new Map<string, MediaItem>();
  for (const item of items) {
    if (item.type === 'movie') paths.set(item.filePath, item);
    for (const episode of item.episodeFiles ?? []) paths.set(episode.filePath, item);
  }
  return paths;
}

// Never infer a move from a matching title, filename, or size. Require a
// unique device/inode, birth time, size and modification time in one root.
export function detectExternalMoves(
  records: ImportRecord[],
  before: MediaItem[],
  after: MediaItem[],
  removedPaths: string[],
  removedIds: string[],
  roots: string[],
) {
  const previous = files(before);
  const removed = new Set(removedPaths);
  const vanished = new Set(removedIds);
  const existingIds = new Set(before.map((item) => item.id));
  const candidates = new Map<string, { from: string; root: string } | null>();
  const knownPaths = new Set<string>();
  for (const record of records) {
    if (record.removedAt || !roots.includes(record.root)) continue;
    for (const entry of record.entries) {
      if (!entry.video || !entry.identity || entry.held) continue;
      knownPaths.add(entry.current);
      const match = !candidates.has(entry.identity) && removed.has(entry.current) && previous.has(entry.current);
      candidates.set(entry.identity, match ? { from: entry.current, root: record.root } : null);
    }
  }
  const moves = new Map<string, string>();
  const aliases = new Map<string, string>();
  for (const [to, item] of files(after)) {
    if (previous.has(to) || knownPaths.has(to)) continue;
    try {
      const root = roots.find((root) => within(to, root));
      if (!root) continue;
      assertLibraryPath(to, root);
      const stat = fs.lstatSync(to);
      if (!stat.isFile() || stat.nlink !== 1 || !stat.ino || !stat.birthtimeMs) continue;
      const match = candidates.get(inventoryIdentity(to) || '');
      if (!match || match.root !== root) continue;
      const { from } = match;
      assertLibraryPath(from, root);
      if (inventoryIdentity(from) !== null) continue;
      const old = previous.get(from);
      if (!old || old.type !== item.type) continue;
      moves.set(from, to);
      // A moved episode alone cannot prove a series was renamed.
      if (item.type === 'movie' && vanished.has(old.id) && !existingIds.has(item.id)) aliases.set(old.id, item.id);
    } catch {
      /* Inaccessible or ambiguous files follow the normal scan path. */
    }
  }
  return { moves, aliases };
}
