// Download clutter goes to a holding folder in the state folder and can always be put back.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, linkSync, lstatSync, mkdirSync, openSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { QUIET_MS } from './electron/main/fileRename/fileSettling.mjs';
import { inventoryIdentity, within } from './electron/main/fileRename/importInventory.mjs';
import { CLEANUP_REASON_LABELS, createCleanupStore, discoverCleanup } from './electron/main/libraryCleanup.mjs';
import { assertInside } from './organize-moves.mjs';
import { OrganizeError } from './organize-store.mjs';

const idOf = item => createHash('sha1').update([item.path, item.reason, item.stamp, item.videoStamp].join('\0')).digest('hex').slice(0, 20);
const sizeOf = path => { try { return lstatSync(path).size; } catch { return 0; } };

export function cleanupStore(db, state, roots, hooks = {}) {
  const holding = join(state, 'library-cleanup');
  mkdirSync(holding, { recursive: true, mode: 0o700 });
  const store = createCleanupStore(() => db, holding, { validatePath: path => assertInside(path, roots), ...hooks });
  store.hasPending();
  followDrives(db);
  return store;
}

// Records name a file by drive number and file number. macOS can number a drive differently
// after a restart, so refresh the drive part when the rest still matches.
function followDrives(db) {
  const current = (path, recorded) => {
    const now = recorded && path ? inventoryIdentity(path) : null;
    return now && now !== recorded && now.slice(now.indexOf(':')) === recorded.slice(recorded.indexOf(':')) ? now : recorded;
  };
  const rows = db.prepare("SELECT batch, ordinal, item FROM desktop_cleanup_files WHERE state IN ('holding','held','restoring')").all();
  const save = db.prepare('UPDATE desktop_cleanup_files SET item=? WHERE batch=? AND ordinal=?');
  db.transaction(() => {
    for (const row of rows) {
      const item = JSON.parse(row.item);
      const move = item.transfer;
      if (!move) continue;
      const source = current(move.from, move.sourceIdentity);
      if (source !== move.sourceIdentity) {
        move.sourceStamp = source + move.sourceStamp.slice(move.sourceIdentity.length);
        if (move.publishedIdentity === move.sourceIdentity) move.publishedIdentity = source;
        move.sourceIdentity = source;
      }
      move.publishedIdentity = current(existsSync(move.to) ? move.to : move.staging, move.publishedIdentity);
      const json = JSON.stringify(item);
      if (json !== row.item) save.run(json, row.batch, row.ordinal);
    }
  })();
}

// Putting a file back uses a hard link, which cannot replace anything. A drive without
// them could take a file but never return it, so its clutter stays.
function canReturn(path) {
  const probe = join(dirname(path), `.loom-transfer-${randomUUID()}`);
  try { linkSync(path, probe); unlinkSync(probe); return true; } catch { return false; }
}

export async function planCleanup(store, { roots, state, tools = null, checkpoint = async () => {} }) {
  const found = await discoverCleanup(roots, tools, store.subtitleCache, checkpoint);
  const keep = store.restoredPaths(found.map(item => item.path));
  const drives = new Map();
  const kept = [];
  let stuck = 0;
  for (const item of found) {
    if (keep.has(resolve(item.path)) || within(item.path, state)) continue;
    try { assertInside(item.path, roots); } catch { continue; }
    const drive = statSync(item.path).dev;
    if (!drives.has(drive)) drives.set(drive, canReturn(item.path));
    if (!drives.get(drive)) { stuck++; continue; }
    kept.push({ ...item, id: idOf(item) });
  }
  return { candidates: kept, stuck };
}

// The only files taken without asking, as in Electron: Windows leftovers that have not
// changed for five minutes.
export const systemClutter = item => {
  try { return /^(?:thumbs\.db|desktop\.ini)$/i.test(basename(item.path)) && Date.now() - statSync(item.path).mtimeMs >= QUIET_MS; }
  catch { return false; }
};

export const presentClutter = item => ({
  id: item.id, name: basename(item.path), folder: basename(dirname(item.path)), reason: CLEANUP_REASON_LABELS[item.reason], size: sizeOf(item.path),
});

export function applyCleanup(store, candidates, ids) {
  const wanted = new Set(ids);
  const chosen = candidates.filter(item => wanted.has(item.id));
  if (chosen.length !== wanted.size) throw new OrganizeError('Some of these files changed since the review. Review the files again.');
  if (!chosen.length) return { archived: 0, kept: 0 };
  const batch = store.hold(chosen);
  const archived = batch ? batch.items.filter(item => item.state === 'held').length : 0;
  return { archived, kept: chosen.length - archived };
}

export function cleanupHistory(store, roots, limit = 20) {
  const mine = store.history().filter(batch => batch.items.every(item => roots.some(root => within(item.from, root))));
  return mine.slice(0, limit).map(batch => ({
    id: batch.id, created: Math.floor(batch.createdAt / 1000), when: new Date(batch.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }), restored: batch.restoredAt > 0,
    waiting: batch.items.filter(item => item.state !== 'restored' && item.state !== 'expired').length,
    failed: batch.items.filter(item => item.error).length,
    items: batch.items.slice(0, 50).map(item => ({ name: basename(item.from), folder: basename(dirname(item.from)), error: item.error || '', reason: CLEANUP_REASON_LABELS[item.reason] || '', restored: item.state === 'restored' })),
  }));
}

// Answers from earlier checks only, so approving a review never starts a new one.
export const rememberedSubtitles = {
  probe: async () => null, extract: async () => '', convert: async () => '',
};

// Read subtitles with the bundled ffmpeg. Files are passed as open descriptors, so no path or
// title appears in the process list.
export function subtitleTools(folder, budget = 60_000) {
  const ffmpeg = join(folder, 'ffmpeg');
  const ffprobe = join(folder, 'ffprobe');
  if (!existsSync(ffmpeg) || !existsSync(ffprobe)) return null;
  const until = Date.now() + budget;
  const running = new Set();
  const run = (program, args, path, timeout) => new Promise((done, fail) => {
    const input = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    let child;
    try { child = spawn(program, args, { stdio: ['ignore', 'pipe', 'ignore', input], timeout, killSignal: 'SIGKILL' }); }
    finally { closeSync(input); }
    running.add(child);
    const parts = [];
    let size = 0;
    child.stdout.on('data', part => {
      size += part.length;
      if (size > 64 * 1024 * 1024) child.kill('SIGKILL');
      else parts.push(part);
    });
    child.on('error', error => { running.delete(child); fail(error); });
    child.on('close', code => {
      running.delete(child);
      if (code === 0) done(Buffer.concat(parts).toString()); else fail(new Error('The subtitles could not be read.'));
    });
  });
  const toSrt = (args, path) => run(ffmpeg, ['-nostdin', '-v', 'error', ...args, '-f', 'srt', '-'], path, 120_000);
  let stopped = false;
  const tools = {
    probe: async video => {
      try {
        const text = await run(ffprobe, ['-v', 'error', '-select_streams', 's', '-show_entries',
          'stream=index,codec_name:stream_tags=language,title:stream_disposition=forced,hearing_impaired:format=duration', '-of', 'json', '/dev/fd/3'], video, 30_000);
        const data = JSON.parse(text);
        const tracks = (data.streams || []).map(stream => ({
          index: stream.index, codec: stream.codec_name || '', language: stream.tags?.language || '',
          title: `${stream.tags?.title || ''}${stream.disposition?.hearing_impaired ? ' SDH' : ''}`, forced: Boolean(stream.disposition?.forced),
        }));
        return Object.assign(tracks, { seconds: Number(data.format?.duration) || 0 });
      } catch { return null; }
    },
    extract: (video, index) => toSrt(['-i', '/dev/fd/3', '-map', `0:${index}`], video),
    convert: sidecar => toSrt(['-f', { '.srt': 'srt', '.vtt': 'webvtt' }[sidecar.slice(-4).toLowerCase()] || 'ass', '-i', '/dev/fd/3'], sidecar),
    shouldStop: () => {
      if (Date.now() > until) stopped = true;
      return stopped;
    },
  };
  return { tools, stopped: () => stopped, stop: () => { stopped = true; for (const child of running) child.kill('SIGKILL'); } };
}
