// Finds videos with no subtitle file and no subtitles inside, for Library health.
import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, extname } from 'node:path';
import { isSubtitleFileName, subtitleAssociationKeys } from './electron/main/fileClassification.mjs';
import { assertInside } from './organize-moves.mjs';

// Each video is read once and again only after it changes. A video that cannot be read is
// unknown, never bare. Returns the bare ones and how many are left for the next run.
export async function bareVideos(db, files, roots, { probe, stopped, fresh = false, width = 4 }) {
  const read = db.prepare('SELECT stamp, tracks FROM track_checks WHERE file_path=?');
  const write = db.prepare('INSERT OR REPLACE INTO track_checks VALUES (?, ?, ?, ?)');
  if (fresh) db.prepare('DELETE FROM track_checks').run();
  const folders = new Map();
  const beside = path => {
    const folder = dirname(path);
    if (!folders.has(folder)) {
      const keys = new Set();
      try {
        for (const entry of readdirSync(folder, { withFileTypes: true })) {
          if (!entry.isDirectory() && isSubtitleFileName(entry.name)) for (const key of subtitleAssociationKeys(entry.name)) keys.add(key);
        }
      } catch { /* Not readable. */ }
      folders.set(folder, keys);
    }
    return folders.get(folder).has(basename(path, extname(path)).toLowerCase());
  };
  const bare = [];
  const queue = [];
  for (const { path } of files) {
    if (beside(path)) continue;
    let stamp;
    try {
      assertInside(path, roots);
      const { size, mtimeMs } = statSync(path);
      stamp = `${size}:${mtimeMs}`;
    } catch { continue; }
    const known = read.get(path);
    if (known?.stamp !== stamp) queue.push({ path, stamp });
    else if (known.tracks === 0) bare.push(path);
  }
  let next = 0;
  await Promise.all(Array.from({ length: width }, async () => {
    while (next < queue.length && !stopped()) {
      const { path, stamp } = queue[next++];
      const tracks = await probe(path);
      if (stopped() && !tracks) { next--; return; }
      // -1 marks a video that could not be read, so it is not tried again until it changes.
      write.run(path, stamp, tracks ? tracks.length : -1, tracks?.seconds || 0);
      if (tracks && !tracks.length) bare.push(path);
    }
  }));
  return { bare: bare.sort(), left: queue.length - next };
}
