import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import { isImageFileName, isSubtitleFileName, isVideoFileName, normalizedArtworkBaseName, subtitleAssociationKeys } from './fileClassification.ts';
import { subtitleLanguageFromFileName } from './subtitleLanguage.ts';
import { digest, digestAsync, fileStamp, planFileTransfer, resumeFileTransfer, resumeFileTransferAsync, type FileTransfer } from './fileRename/recoverableFileMove.ts';
import { assertLibraryPath, inventoryIdentity, type ImportRecord } from './fileRename/importInventory.ts';
import { PARTIAL_EXTENSIONS } from './fileRename/fileSettling.ts';

/** Legacy age threshold, retained for older recovery clients. Archives no longer expire. */

export const CLEANUP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const JUNK_EXTENSIONS = new Set(['.url', '.webloc', '.website', '.torrent', '.nzb']);
const JUNK_NAMES = new Set(['thumbs.db', 'desktop.ini']);
const ARTWORK_WORDS = ['poster', 'folder', 'cover', 'thumbnail', 'thumb', 'default', 'movie', 'backdrop', 'fanart', 'background', 'landscape', 'banner', 'logo', 'clearlogo', 'clearart', 'disc', 'season', 'specials'];

export type CleanupReason = 'download-note' | 'not-artwork' | 'only-junk' | 'embedded-copy' | 'episode-copy' | 'embedded-coverage';

export const CLEANUP_REASON_LABELS: Record<CleanupReason, string> = {
  'embedded-coverage': 'Embedded subtitles cover this language and purpose',
  'download-note': 'Text or link file left by a download',
  'not-artwork': 'Image that is not artwork',
  'only-junk': 'Folder holding only such files',
  'embedded-copy': 'Similar text to a subtitle built into the video',
  'episode-copy': 'The same subtitle file copied onto other episodes',
};

export type CleanupCandidate = { path: string; reason: CleanupReason; stamp?: string; video?: string; videoStamp?: string };

type Entry = { name: string; isDirectory: boolean; isSymbolicLink?: boolean };
export type CleanupFileSystem = {
  list: (directory: string) => Entry[] | null;
};

const defaultFileSystem: CleanupFileSystem = {
  list: (directory) => {
    try {
      return fs.readdirSync(directory, { withFileTypes: true }).map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory(), isSymbolicLink: entry.isSymbolicLink() }));
    } catch {
      return null;
    }
  },
};

function junkReason(name: string, directory: string, videoStems: readonly string[]): CleanupReason | null {
  const lower = name.toLowerCase();
  if (name.startsWith('.') || isVideoFileName(name) || isSubtitleFileName(name) || PARTIAL_EXTENSIONS.has(path.extname(lower) || lower)) return null;
  if (JUNK_NAMES.has(lower) || JUNK_EXTENSIONS.has(path.extname(lower)) || (/\.(?:txt|html?|lnk)$/i.test(lower) && /downloaded[ ._-]?from|visit[ ._-]?(?:us|our)|website|torrent|advert|sample[ ._-]?url/.test(lower))) return 'download-note';
  if (isImageFileName(name)) {
    const base = normalizedArtworkBaseName(name);
    const folder = normalizedArtworkBaseName(path.basename(directory));
    const isArtwork = ARTWORK_WORDS.some((word) => base === word || base.startsWith(`${word} `) || base.endsWith(` ${word}`) || base.includes(`${word} `))
      || videoStems.some((stem) => base === stem || base.startsWith(`${stem} `))
      || (folder && base === folder);
    return !isArtwork && /website|advert|downloaded[ ._-]?from|torrent|visit[ ._-]?us|www\.[a-z0-9-]+\.(?:com|org|net|to|mx)/i.test(name) ? 'not-artwork' : null;
  }
  return null;
}

/** Individual files only. A stale directory candidate must never sweep new content. */
/** Walk once using asynchronous directory reads. Reuse the classifiers on a single
 * directory at a time so a pause never leaves a partially applied job. */
export async function discoverCleanup(
  roots: readonly string[],
  tools: SubtitleTools | null,
  cache: SubtitleCache,
  checkpoint: () => Promise<void>,
  systemOnly = false,
): Promise<CleanupCandidate[]> {
  const found: CleanupCandidate[] = [];
  const queue = roots.map((root) => path.resolve(root));
  const visited = new Set<string>();
  while (queue.length) {
    await checkpoint();
    // Overlap a bounded number of directory reads. Probing stays serial.
    const directories: string[] = [];
    while (queue.length && directories.length < 4) {
      const directory = queue.pop();
      if (!directory || visited.has(directory)) continue;
      visited.add(directory);
      directories.push(directory);
    }
    const listings = await Promise.all(
      directories.map(async (directory) => ({
        directory,
        entries: await fs.promises.readdir(directory, { withFileTypes: true }).catch(() => null),
      })),
    );
    for (const { directory, entries } of listings) {
      await checkpoint();
      if (!entries) continue;
      const files: Entry[] = [];
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) queue.push(path.join(directory, entry.name));
        else if (entry.isFile()) files.push({ name: entry.name, isDirectory: false });
      }
      if (systemOnly && !files.some((entry) => JUNK_NAMES.has(entry.name.toLowerCase()))) continue;
      const local = { list: () => files };
      found.push(...findLeftovers([directory], local));
      if (tools && files.some((file) => isSubtitleFileName(file.name))) {
        found.push(...(await findRedundantSubtitles([directory], tools, cache, local)));
      }
    }
  }
  return found;
}

export function findLeftovers(roots: readonly string[], fileSystem: CleanupFileSystem = defaultFileSystem): CleanupCandidate[] {
  const candidates: CleanupCandidate[] = [];
  const visit = (directory: string) => {
    const entries = fileSystem.list(directory);
    if (!entries) return;
    const files = entries.filter((entry) => !entry.isDirectory).map((entry) => entry.name);
    const pending = new Set<string>();
    for (const name of files) {
      const ext = path.extname(name).toLowerCase();
      if (PARTIAL_EXTENSIONS.has(ext) || ext === '.aria2') pending.add(name.slice(0, -ext.length));
    }
    const videoStems = entries.filter((entry) => !entry.isDirectory && isVideoFileName(entry.name)).map((entry) => normalizedArtworkBaseName(entry.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink) continue;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory) { visit(target); continue; }
      if (pending.has(entry.name)) continue;
      const reason = junkReason(entry.name, directory, videoStems);
      if (reason) {
        try { candidates.push({ path: target, reason, stamp: fileStamp(target) }); } catch { /* Inaccessible files stay. */ }
      }
    }
  };
  for (const root of roots) visit(path.resolve(root));
  return candidates;
}

// ── Subtitle copies ────────────────────────────────────────────────────────

export type EmbeddedTrack = { index: number; codec: string; language: string; title: string; forced: boolean };

const TEXT_CODECS = new Set(['subrip', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);
let languageNames: Intl.DisplayNames | null = null;

/** "en", "eng" and "English" all compare equal. */
export function sameLanguage(left: string, right: string): boolean {
  const name = (code: string) => {
    const value = code.trim().toLowerCase();
    if (!value || value === 'und') return '';
    try {
      languageNames ??= new Intl.DisplayNames(['en'], { type: 'language' });
      return (languageNames.of(value) || value).toLowerCase();
    } catch {
      return value;
    }
  };
  const a = name(left);
  return Boolean(a) && a === name(right);
}

function isFullTrack(track: EmbeddedTrack): boolean {
  return !track.forced && !/sign|song|forced|commentary/i.test(track.title)
    && /\b(?:full|dialogue|dialog|complete)\b/i.test(track.title);
}

type Cue = { start: number; text: string };

function toMs(value: string): number {
  const match = value.match(/(\d+):(\d+):(\d+)[.,](\d+)/);
  return match ? ((+match[1] * 60 + +match[2]) * 60 + +match[3]) * 1000 + Number(match[4].padEnd(3, '0').slice(0, 3)) : Number.NaN;
}

/** Cues from SRT text (ffmpeg converts every text format to SRT first). */
export function parseSrtCues(srt: string): Cue[] {
  return srt.split(/\r?\n\r?\n/).map((block) => {
    const lines = block.trim().split(/\r?\n/);
    const timing = lines.findIndex((line) => line.includes('-->'));
    if (timing < 0) return null;
    const text = lines.slice(timing + 1).join(' ')
      .replace(/\{[^}]*\}/g, '').replace(/<[^>]*>/g, '').replace(/\\N/gi, ' ')
      .replace(/[^a-z0-9 ]/gi, '').replace(/\s+/g, ' ').trim().toLowerCase();
    return text ? { start: toMs(lines[timing].split('-->')[0]), text } : null;
  }).filter((cue): cue is Cue => Boolean(cue));
}

/**
 * Whether a sidecar holds the same subtitles as a built-in track: nearly
 * every line present, at the same times (median gap a quarter second).
 */
export function sameSubtitles(sidecar: readonly Cue[], embedded: readonly Cue[]): boolean {
  if (sidecar.length === 0 || embedded.length === 0) return false;
  const starts = new Map<string, number>();
  for (const cue of embedded) if (!starts.has(cue.text)) starts.set(cue.text, cue.start);
  const matched = sidecar.filter((cue) => starts.has(cue.text));
  if (matched.length / sidecar.length < 0.95) return false;
  const gaps = matched.map((cue) => Math.abs(cue.start - (starts.get(cue.text) ?? 0))).sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)] <= 250;
}

export type SubtitleTools = {
  /** Subtitle tracks built into a video, or null when it cannot be read. */
  probe: (video: string) => Promise<EmbeddedTrack[] | null>;
  /** A built-in text track converted to SRT. */
  extract: (video: string, trackIndex: number) => Promise<string>;
  /** A sidecar file converted to SRT. */
  convert: (sidecar: string) => Promise<string>;
  /** Stop early, for example when playback starts. */
  shouldStop?: () => boolean;
};

export type SubtitleCache = {
  get: (sidecar: string, signature: string) => CleanupReason | 'keep' | undefined;
  set: (sidecar: string, signature: string, verdict: CleanupReason | 'keep') => void;
};

function indexVideosForSubtitles(files: readonly string[]) {
  const videos = new Map<string, string | null>();
  for (const file of files) {
    if (!isVideoFileName(file)) continue;
    const stem = path.basename(file, path.extname(file)).toLowerCase();
    videos.set(stem, videos.has(stem) ? null : file);
  }
  return (subtitle: string) => {
    let match: string | undefined;
    for (const key of subtitleAssociationKeys(subtitle)) {
      const video = videos.get(key);
      if (video === undefined) continue;
      // Keep the sidecar if two videos share a stem or match different prefixes.
      if (video === null || match !== undefined) return undefined;
      match = video;
    }
    return match;
  };
}

/** Prefer a full embedded track of the same language and purpose; unknown coverage stays. */
export async function findRedundantSubtitles(
  roots: readonly string[], tools: SubtitleTools, cache?: SubtitleCache,
  fileSystem: CleanupFileSystem = defaultFileSystem,
): Promise<CleanupCandidate[]> {
  const pairs: Array<{ video: string; sidecar: string; language: string; purpose: string }> = [];
  const purposeOf = (value: string) => /\b(?:sdh|cc|hearing impaired)\b/i.test(value) ? 'accessibility'
    : /\bcommentary\b/i.test(value) ? 'commentary'
      : /\b(?:signs|songs)\b/i.test(value) ? 'signs' : /\bforced\b/i.test(value) ? 'forced' : 'dialogue';
  const walk = (directory: string) => {
    const entries = (fileSystem.list(directory) || []).filter((entry) => !entry.isSymbolicLink);
    const files = entries.filter((entry) => !entry.isDirectory && !entry.name.startsWith('.')).map((entry) => entry.name);
    let videoFor: ReturnType<typeof indexVideosForSubtitles> | undefined;
    for (const name of files.filter(isSubtitleFileName)) {
      if (/\.loomtv-clean-/i.test(name)) continue;
      const language = subtitleLanguageFromFileName(name, '');
      if (!language) continue;
      videoFor ??= indexVideosForSubtitles(files);
      const video = videoFor(name);
      if (!video) continue;
      pairs.push({ video: path.join(directory, video), sidecar: path.join(directory, name), language, purpose: !sameLanguage(language, 'hi') && /\.hi\./i.test(name) ? 'accessibility' : purposeOf(name.replace(/[._-]/g, ' ')) });
    }
    for (const entry of entries) if (entry.isDirectory && !entry.name.startsWith('.')) walk(path.join(directory, entry.name));
  };
  for (const root of roots) walk(path.resolve(root));
  const results: CleanupCandidate[] = [];
  const probes = new Map<string, EmbeddedTrack[] | null>();
  for (const pair of pairs) {
    if (tools.shouldStop?.()) break;
    let stamp: string;
    let videoStamp: string;
    try { stamp = fileStamp(pair.sidecar); videoStamp = fileStamp(pair.video); } catch { continue; }
    const signature = `coverage-v2|${stamp}|${videoStamp}|${pair.purpose}`;
    const cached = cache?.get(pair.sidecar, signature);
    let verdict: CleanupReason | 'keep' = cached || 'keep';
    if (!cached) {
      if (!probes.has(pair.video)) probes.set(pair.video, await tools.probe(pair.video));
      const tracks = (probes.get(pair.video) || []).filter((track) => sameLanguage(track.language, pair.language));
      const covered = tracks.some((track) => {
        const labelled = purposeOf(track.title);
        const purpose = labelled === 'dialogue' && track.forced ? 'forced' : labelled;
        return purpose === pair.purpose && (purpose === 'dialogue' || purpose === 'accessibility' ? isFullTrack(track) : true);
      });
      if (covered) verdict = 'embedded-coverage';
      else {
        // An exact text match is also sufficient, without guessing full coverage.
        for (const track of tracks.filter((value) => TEXT_CODECS.has(value.codec) && !value.forced && purposeOf(value.title) === pair.purpose)) {
          if (tools.shouldStop?.()) break;
          try {
            if (sameSubtitles(parseSrtCues(await tools.convert(pair.sidecar)), parseSrtCues(await tools.extract(pair.video, track.index)) )) { verdict = 'embedded-copy'; break; }
          } catch { /* Probe/conversion failure keeps the sidecar. */ }
        }
      }
      // Retry transient failed probes on a later scan.
      if (probes.get(pair.video) !== null) cache?.set(pair.sidecar, signature, verdict);
    }
    if (tools.shouldStop?.()) break;
    if (verdict !== 'keep') results.push({ path: pair.sidecar, reason: verdict, stamp, video: pair.video, videoStamp });
  }
  return results;
}

// ── Holding, history and restore ──────────────────────────────────────────

export type CleanupItem = {
  from: string; held: string; reason: CleanupReason;
  state?: 'holding' | 'held' | 'restoring' | 'restored' | 'expired' | 'blocked';
  transfer?: FileTransfer;
  restoredTo?: string;
  error?: string;
};
export type CleanupBatch = { id: string; createdAt: number; restoredAt: number; items: CleanupItem[] };
type CleanupHooks = {
  beforeHold?: (paths: string[]) => void;
  moved?: (from: string, to: string, held: boolean) => void;
  validatePath?: (file: string) => void;
};

export function createCleanupStore(
  getDatabase: () => BetterSqlite3.Database,
  holdingRoot: string,
  hooks: CleanupHooks = {},
) {
  type BatchRow = { id: string; created_at: number; restored_at: number; items_json: string };
  let connection: BetterSqlite3.Database | undefined;
  const positions = new WeakMap<CleanupItem, number>();
  function database() {
    const db = getDatabase();
    if (connection !== db) {
      db.transaction(() => {
        const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE name='desktop_cleanup_files'").get();
        db.exec(`
          CREATE TABLE IF NOT EXISTS desktop_cleanup_files(
            batch TEXT NOT NULL REFERENCES library_cleanup_batches(id) ON DELETE CASCADE,
            ordinal INTEGER NOT NULL, state TEXT NOT NULL, location TEXT NOT NULL, item TEXT NOT NULL,
            PRIMARY KEY(batch,ordinal)
          ) WITHOUT ROWID;
          CREATE TABLE IF NOT EXISTS desktop_cleanup_dirty(
            batch TEXT PRIMARY KEY REFERENCES library_cleanup_batches(id) ON DELETE CASCADE
          ) WITHOUT ROWID;
          CREATE INDEX IF NOT EXISTS desktop_cleanup_state ON desktop_cleanup_files(state,location);
          CREATE INDEX IF NOT EXISTS desktop_cleanup_date ON library_cleanup_batches(created_at DESC,id DESC);
        `);
        if (!exists)
          db.exec(`INSERT INTO desktop_cleanup_files
          SELECT b.id, e.key, CASE WHEN b.restored_at != 0 THEN 'restored' ELSE COALESCE(json_extract(e.value,'$.state'),'legacy') END,
          COALESCE(json_extract(e.value,'$.restoredTo'),json_extract(e.value,'$.from')),e.value
          FROM library_cleanup_batches b,json_each(b.items_json) e`);
      })();
      connection = db;
    }
    return db;
  }
  function readBatch(row: BatchRow): CleanupBatch {
    const rows = database()
      .prepare('SELECT ordinal,item FROM desktop_cleanup_files WHERE batch=? ORDER BY ordinal')
      .all(row.id) as Array<{ ordinal: number; item: string }>;
    const items: CleanupItem[] = rows.length
      ? rows.map((entry) => JSON.parse(entry.item) as CleanupItem)
      : JSON.parse(row.items_json);
    items.forEach((item, i) => positions.set(item, i));
    return { id: row.id, createdAt: row.created_at, restoredAt: row.restored_at, items };
  }
  function batchById(id: string) {
    const row = database().prepare('SELECT * FROM library_cleanup_batches WHERE id=?').get(id) as
      | BatchRow
      | undefined;
    return row && readBatch(row);
  }
  // Persist only the changed file at each durable step. Keep one batch
  // summary at operation boundaries for legacy import readers.
  function save(batch: CleanupBatch, changed?: CleanupItem) {
    const db = database();
    db.transaction(() => {
      const store = db.prepare(
        'INSERT INTO desktop_cleanup_files(batch,ordinal,state,location,item) VALUES(?,?,?,?,?) ON CONFLICT(batch,ordinal) DO UPDATE SET state=excluded.state,location=excluded.location,item=excluded.item',
      );
      if (changed) {
        if (!positions.has(changed)) {
          db.prepare(
            "INSERT OR IGNORE INTO library_cleanup_batches(id,created_at,restored_at,items_json) VALUES(?,?,0,'[]')",
          ).run(batch.id, batch.createdAt);
          positions.set(changed, batch.items.indexOf(changed));
        }
        db.prepare('INSERT OR IGNORE INTO desktop_cleanup_dirty(batch) VALUES(?)').run(batch.id);
        store.run(
          batch.id,
          positions.get(changed),
          changed.state ?? 'legacy',
          changed.restoredTo || changed.from,
          JSON.stringify(changed),
        );
      } else {
        db.prepare('DELETE FROM desktop_cleanup_dirty WHERE batch=?').run(batch.id);
        db.prepare('UPDATE library_cleanup_batches SET restored_at=?,items_json=? WHERE id=?').run(
          batch.restoredAt,
          JSON.stringify(batch.items),
          batch.id,
        );
        if (batch.items.some((entry, i) => positions.get(entry) !== i)) {
          db.prepare('DELETE FROM desktop_cleanup_files WHERE batch=?').run(batch.id);
          batch.items.forEach((entry, i) => {
            positions.set(entry, i);
            store.run(batch.id, i, entry.state ?? 'legacy', entry.restoredTo || entry.from, JSON.stringify(entry));
          });
        }
      }
    })();
  }
  // The same journal state machine is used at startup and during interactive
  // jobs. Long-running transfers yield only between fully committed files.
  type Step =
    | { kind: 'move'; batch: CleanupBatch; item: CleanupItem }
    | { kind: 'verify'; file: string; hash: string }
    | { kind: 'checkpoint' };
  type Flow<T> = Generator<Step, T, boolean>;
  function persistTransfer(batch: CleanupBatch, item: CleanupItem) {
    const transfer = item.transfer;
    if (!transfer) throw new Error('The file has no transfer journal.');
    return { transfer, persist: () => save(batch, item) };
  }
  function sync<T>(flow: Flow<T>): T {
    let next = flow.next();
    while (!next.done) {
      const job = next.value;
      try {
        if (job.kind === 'move') {
          const { transfer, persist } = persistTransfer(job.batch, job.item);
          resumeFileTransfer(transfer, persist);
          finish(job.batch, job.item, transfer);
        } else if (job.kind === 'verify' && digest(job.file) !== job.hash)
          throw new Error('Archive checksum mismatch. The archive was kept.');
      } catch (error) {
        next = flow.throw(error);
        continue;
      }
      next = flow.next(true);
    }
    return next.value;
  }
  async function background<T>(flow: Flow<T>, checkpoint: () => Promise<boolean>): Promise<T> {
    let next = flow.next();
    while (!next.done) {
      const job = next.value;
      if (job.kind === 'checkpoint') {
        next = flow.next(await checkpoint());
        continue;
      }
      try {
        if (job.kind === 'move') {
          const { transfer, persist } = persistTransfer(job.batch, job.item);
          await resumeFileTransferAsync(transfer, persist);
          finish(job.batch, job.item, transfer);
        } else if ((await digestAsync(job.file)) !== job.hash)
          throw new Error('Archive checksum mismatch. The archive was kept.');
      } catch (error) {
        next = flow.throw(error);
        continue;
      }
      next = flow.next(true);
    }
    return next.value;
  }
  function finish(batch: CleanupBatch, item: CleanupItem, transfer: FileTransfer) {
    const previousState = item.state;
    try {
      getDatabase().transaction(() => {
        hooks.moved?.(transfer.from, transfer.to, previousState === 'holding');
        item.state = previousState === 'holding' ? 'held' : 'restored';
        item.error = undefined;
        save(batch, item);
      })();
    } catch (error) {
      item.state = previousState;
      throw error;
    }
  }
  function history(limit = Number.MAX_SAFE_INTEGER, offset = 0, search = ''): CleanupBatch[] {
    const filter = search
      ? ' WHERE EXISTS (SELECT 1 FROM desktop_cleanup_files f WHERE f.batch=b.id AND instr(lower(f.location),lower(?))>0)'
      : '';
    const rows = database()
      .prepare(
        'SELECT * FROM library_cleanup_batches b' + filter + ' ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?',
      )
      .all(...(search ? [search, limit, offset] : [limit, offset])) as BatchRow[];
    return rows.map(readBatch);
  }
  function recoverInterrupted(): void {
    const pending = database()
      .prepare(
        "SELECT batch FROM desktop_cleanup_files WHERE state IN ('legacy','holding','restoring') UNION SELECT batch FROM desktop_cleanup_dirty",
      )
      .all() as { batch: string }[];
    for (const row of pending) {
      const batch = batchById(row.batch);
      if (!batch) continue;
      if (!batch.restoredAt) {
        expandLegacyDirectories(batch);
        for (const item of batch.items) {
          if (item.state || !fs.existsSync(item.held) || !fs.lstatSync(item.held).isFile()) continue;
          item.state = 'held';
          if (isVideoFileName(path.basename(item.from)))
            item.error =
              'A video was found in older cleanup storage. It is kept for recovery and will not expire.';
          item.transfer = {
            from: item.from,
            to: item.held,
            sourceIdentity: '',
            sourceStamp: '',
            staging: `${item.held}.legacy-staging`,
            publishedIdentity: inventoryIdentity(item.held) || '',
            phase: 'moved',
          };
          save(batch, item);
        }
      }
      for (const item of batch.items) {
        if (!item.transfer || (item.state !== 'holding' && item.state !== 'restoring')) continue;
        try {
          hooks.validatePath?.(item.state === 'holding' ? item.from : item.transfer.to);
          const { transfer, persist } = persistTransfer(batch, item);
          resumeFileTransfer(transfer, persist);
          finish(batch, item, transfer);
        } catch (error) {
          item.error = error instanceof Error ? error.message : String(error);
          save(batch, item);
        }
      }
      if (batch.items.every((item) => item.state === 'restored')) {
        batch.restoredAt ||= Date.now();
      }
      save(batch);
    }
  }
  function hold(candidates: readonly CleanupCandidate[], now = Date.now()) {
    return sync(holdSteps(candidates, now));
  }
  function holdAsync(candidates: readonly CleanupCandidate[], checkpoint: () => Promise<boolean>) {
    return background(holdSteps(candidates, Date.now()), checkpoint);
  }
  function* holdSteps(candidates: readonly CleanupCandidate[], now: number): Flow<CleanupBatch | null> {
    if (!candidates.length) return null;
    const batch: CleanupBatch = { id: randomUUID(), createdAt: now, restoredAt: 0, items: [] };
    for (let offset = 0; offset < candidates.length; offset++) {
      if (!(yield { kind: 'checkpoint' })) break;
      if (offset % 32 === 0) {
        try {
          hooks.beforeHold?.(candidates.slice(offset, offset + 32).map((candidate) => candidate.path));
        } catch (error) {
          if (!batch.items.length) throw error;
          console.warn('[cleanup] Could not record more original paths. Stopping this batch.', error);
          break;
        }
      }
      const candidate = candidates[offset];
      try {
        hooks.validatePath?.(candidate.path);
        if (isVideoFileName(path.basename(candidate.path))) continue;
        if (!candidate.stamp || fileStamp(candidate.path) !== candidate.stamp) continue;
        if (candidate.video && fileStamp(candidate.video) !== candidate.videoStamp) continue;
        const held = path.join(holdingRoot, batch.id, `${batch.items.length}-${path.basename(candidate.path)}`);
        const item: CleanupItem = {
          from: candidate.path,
          held,
          reason: candidate.reason,
          state: 'holding',
          transfer: planFileTransfer(candidate.path, held),
        };
        batch.items.push(item);
        try {
          save(batch, item); // Persist before the first filesystem mutation.
        } catch (error) {
          batch.items.pop();
          throw error;
        }
        try {
          yield { kind: 'move', batch, item };
        } catch (error) {
          item.error = error instanceof Error ? error.message : String(error);
          save(batch, item);
        }
      } catch (error) {
        console.warn(
          '[cleanup] Kept a changed or unavailable file:',
          error instanceof Error ? error.message : error,
        );
      }
    }
    if (batch.items.length) save(batch);
    return batch.items.length ? batch : null;
  }
  function* restoreItem(batch: CleanupBatch, item: CleanupItem, target: string): Flow<boolean> {
    try {
      hooks.validatePath?.(target);
      if (item.state === 'expired') return false;
      if (item.state === 'restored') return true;
      if (item.state === 'holding') yield { kind: 'move', batch, item };
      if (item.state !== 'restoring') {
        if (fs.existsSync(target)) throw new Error('The original destination is occupied.');
        const archived = item.transfer;
        if (archived?.publishedIdentity && inventoryIdentity(item.held) !== archived.publishedIdentity) {
          throw new Error('The archived file was replaced. Restore stopped and the archive was kept.');
        }
        const restore = planFileTransfer(item.held, target);
        if (archived?.digest) yield { kind: 'verify', file: item.held, hash: archived.digest };
        restore.digest = archived?.digest;
        item.transfer = restore;
        item.restoredTo = target;
        item.state = 'restoring';
        save(batch, item);
      }
      yield { kind: 'move', batch, item };
      return true;
    } catch (error) {
      item.error = error instanceof Error ? error.message : String(error);
      save(batch, item);
      return false;
    }
  }
  function expandLegacyDirectories(batch: CleanupBatch): void {
    const expanded: CleanupItem[] = [];
    let changed = false;
    const visit = (item: CleanupItem) => {
      if (item.state || !fs.existsSync(item.held) || !fs.lstatSync(item.held).isDirectory()) {
        expanded.push(item);
        return;
      }
      changed = true;
      for (const name of fs.readdirSync(item.held)) {
        visit({ from: path.join(item.from, name), held: path.join(item.held, name), reason: item.reason });
      }
    };
    for (const item of batch.items) visit(item);
    if (changed && expanded.length) {
      batch.items = expanded;
      save(batch);
    }
  }
  function restore(batchId: string, now = Date.now(), index?: number) {
    return sync(restoreSteps(batchId, now, index));
  }
  function restoreAsync(batchId: string, index: number | undefined, checkpoint: () => Promise<boolean>) {
    return background(restoreSteps(batchId, Date.now(), index), checkpoint);
  }
  function* restoreSteps(
    batchId: string,
    now: number,
    index?: number,
  ): Flow<{ restored: number; skipped: string[] }> {
    const batch = batchById(batchId);
    if (!batch) throw new Error('That cleanup could not be found.');
    expandLegacyDirectories(batch);
    let restored = 0;
    const skipped: string[] = [];
    if (index !== undefined && !batch.items[index]) throw new Error('Refresh history before restoring this file.');
    for (const [position, item] of batch.items.entries()) {
      if (index !== undefined && position !== index) continue;
      if (item.state === 'restored' || batch.restoredAt || item.state === 'expired') continue;
      if (!(yield { kind: 'checkpoint' })) {
        skipped.push(
          ...batch.items
            .slice(position)
            .filter(
              (entry) =>
                entry.state !== 'restored' && entry.state !== 'expired' && (index === undefined || entry === item),
            )
            .map((entry) => entry.from),
        );
        break;
      }
      if (yield* restoreItem(batch, item, item.from)) restored += 1;
      else skipped.push(item.from);
    }
    if (!skipped.length && batch.items.every((item) => item.state === 'restored')) batch.restoredAt = now;
    save(batch);
    // Never remove the holding directory of a partial restore.
    return { restored, skipped };
  }
  function restoreImport(record: ImportRecord): void {
    sync(restoreImportSteps(record));
  }
  function restoreImportAsync(record: ImportRecord, checkpoint: () => Promise<boolean>) {
    return background(restoreImportSteps(record), checkpoint);
  }
  function* restoreImportSteps(record: ImportRecord): Flow<boolean> {
    const groups = new Map<string, typeof record.entries>();
    for (const entry of record.entries) {
      if (!entry.held) continue;
      const id = path.relative(holdingRoot, entry.current).split(path.sep)[0];
      const group = groups.get(id) ?? [];
      group.push(entry);
      groups.set(id, group);
    }
    for (const [id, entries] of groups) {
      const batch = batchById(id);
      if (!batch) continue;
      expandLegacyDirectories(batch);
      const byPath = new Map(batch.items.map((item) => [item.held, item]));
      for (const entry of entries) {
        const item = byPath.get(entry.current);
        if (!item || item.state === 'restored') continue;
        if (!(yield { kind: 'checkpoint' })) {
          save(batch);
          return false;
        }
        assertLibraryPath(entry.original, record.root);
        if (inventoryIdentity(entry.current) !== entry.identity) continue;
        yield* restoreItem(batch, item, entry.original);
      }
      if (batch.items.every((item) => item.state === 'restored')) batch.restoredAt ||= Date.now();
      save(batch);
    }
    return true;
  }
  // Compatibility for old callers. Time alone never authorizes destruction.
  function purgeExpired(_now = Date.now()): number {
    return 0;
  }
  function restoredPaths(candidates?: readonly string[]): Set<string> {
    const db = database();
    if (candidates) {
      const has = db.prepare("SELECT 1 FROM desktop_cleanup_files WHERE state='restored' AND location=? LIMIT 1");
      return new Set(candidates.map((file) => path.resolve(file)).filter((file) => has.get(file)));
    }
    return new Set(
      (
        db.prepare("SELECT location FROM desktop_cleanup_files WHERE state='restored'").all() as {
          location: string;
        }[]
      ).map((row) => path.resolve(row.location)),
    );
  }

  const subtitleCache: SubtitleCache = {
    get: (sidecar, signature) => {
      const row = getDatabase()
        .prepare('SELECT signature, verdict_json FROM subtitle_check_cache WHERE sidecar_path = ?')
        .get(sidecar) as { signature: string; verdict_json: string } | undefined;
      if (!row || row.signature !== signature) return undefined;
      try {
        return JSON.parse(row.verdict_json) as CleanupReason | 'keep';
      } catch {
        return undefined;
      }
    },
    set: (sidecar, signature, verdict) => {
      getDatabase()
        .prepare(
          'INSERT OR REPLACE INTO subtitle_check_cache (sidecar_path, signature, verdict_json, checked_at) VALUES (?, ?, ?, ?)',
        )
        .run(sidecar, signature, JSON.stringify(verdict), Date.now());
    },
  };

  const hasPending = () =>
    Boolean(
      database()
        .prepare("SELECT 1 FROM desktop_cleanup_files WHERE state IN ('holding','restoring') LIMIT 1")
        .get(),
    );
  return {
    hold,
    holdAsync,
    history,
    restore,
    restoreAsync,
    restoreImport,
    restoreImportAsync,
    recoverInterrupted,
    hasPending,
    purgeExpired,
    restoredPaths,
    subtitleCache,
  };
}

/** The subtitle file a stored subtitle URL points at, if any. */

function subtitlePath(url: string): string | null {
  try {
    return new URL(url, 'http://localhost').searchParams.get('path');
  } catch {
    return null;
  }
}

/**
 * The library without catalog entries for subtitle files that were moved
 * away, so the player stops offering them before the next scan.
 */
export function withoutRemovedSubtitles<T extends { subtitles?: Array<{ url: string }>; episodeFiles?: Array<{ subtitles?: Array<{ url: string }> }> }>(
  items: readonly T[],
  removed: ReadonlySet<string>,
): { items: T[]; changed: boolean } {
  let changed = false;
  const keep = (subtitle: { url: string }) => {
    const target = subtitlePath(subtitle.url);
    const gone = Boolean(target && removed.has(path.resolve(target)));
    if (gone) changed = true;
    return !gone;
  };
  const next = items.map((item) => ({
    ...item,
    ...(item.subtitles ? { subtitles: item.subtitles.filter(keep) } : {}),
    ...(item.episodeFiles ? { episodeFiles: item.episodeFiles.map((file) => (file.subtitles ? { ...file, subtitles: file.subtitles.filter(keep) } : file)) } : {}),
  }));
  return { items: next, changed };
}
