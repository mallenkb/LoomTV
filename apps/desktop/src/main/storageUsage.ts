import fs from 'node:fs/promises';
import path from 'node:path';
import type { StorageUsage } from '../shared/desktopPerformance.ts';

// Only named app-owned directories. Never follow media symlinks or return paths.
async function bytesAt(target: string): Promise<number> {
  const pending = [target];
  let bytes = 0;
  async function inspect(file: string) {
    try {
      const stat = await fs.lstat(file);
      if (stat.isFile()) bytes += stat.size;
      if (stat.isDirectory()) {
        for (const name of await fs.readdir(file)) pending.push(path.join(file, name));
      }
    } catch (error) {
      // Files in active caches can be evicted during measurement.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  while (pending.length) await Promise.all(pending.splice(-4).map(inspect));
  return bytes;
}

export async function measureStorage(root: string): Promise<StorageUsage> {
  async function group(...names: string[]) {
    let bytes = 0;
    try {
      for (const name of names) bytes += await bytesAt(path.join(root, name));
      return bytes;
    } catch {
      return null;
    }
  }
  return {
    artwork: await group('artwork-cache', 'plugin-artwork-cache'),
    previews: await group('thumbnail-cache'),
    browser: await group('Cache', 'Code Cache', 'GPUCache', 'v8-compile-cache'),
    backups: await group('backups', 'video-consolidation-backups', 'loomtv-migration/backups','loomtv-pre-profiles-backup.sqlite'),
    snapshots: await group('Library snapshots'),
    archives: await group('library-cleanup'),
    database: await group('loomtv-canonical.sqlite', 'loomtv-canonical.sqlite-wal', 'loomtv-canonical.sqlite-shm'),
  };
}
