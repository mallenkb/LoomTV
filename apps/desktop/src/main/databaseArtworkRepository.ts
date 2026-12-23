import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type BetterSqlite3 from 'better-sqlite3';
import { z } from 'zod';
import type { LibraryData } from './appContracts.ts';
import { artworkCacheFileName, collectArtworkSourcesForCache } from './artworkCache.ts';
import { runBoundedArtworkFetch } from './artworkFetchAdmission.ts';
import { parseDatabaseRow, parseDatabaseRows } from './databaseRows.ts';
import { artworkCacheOwner, resizedArtworkCacheKey } from '../shared/artworkRenditions.ts';
import {
  assertArtworkStorageTarget,
  prepareCustomArtworkImport,
  validateArtworkValue,
} from '../lib/artworkInputValidation.ts';

export type CachedArtwork = {
  dataUrl?: string;
  cachePath?: string;
  mimeType: string;
  byteLength: number;
  contentHash?: string;
};

export type FetchedArtworkBytes = {
  bytes: Buffer;
  mimeType: string;
  byteLength: number;
  contentHash: string;
};

type ArtworkRepositoryDependencies = {
  cacheDirectory: string;
  fetchArtworkBytes: (sourceUrl: string) => Promise<FetchedArtworkBytes | null>;
  /** Returns null when the image is already no wider than `maxWidth`. */
  resizeArtworkBytes?: (bytes: Buffer, mimeType: string, maxWidth: number) => Promise<FetchedArtworkBytes | null>;
};

// Originals that are already narrow enough, so repeat requests skip the read.
const MAX_UNRESIZABLE_ARTWORK = 2_048;
const ARTWORK_CACHE_BATCH_SIZE = 32;

const customArtworkRowSchema = z.object({ target: z.string(), data_url: z.string() });
const customArtworkMapRowSchema = customArtworkRowSchema.extend({ media_id: z.string() });
const customArtworkTargetRowSchema = z.object({ media_id: z.string(), target: z.string() });
const customArtworkDataRowSchema = z.object({ data_url: z.string(), updated_at: z.number().finite() });
const cachedArtworkRowSchema = z.object({
  data_url: z.string(),
  cache_path: z.string().nullable().optional(),
  mime_type: z.string(),
  byte_length: z.number().finite(),
  content_hash: z.string().nullable().optional(),
});
const artworkQuotaRowSchema = z.object({ count: z.number().finite(), bytes: z.number().finite() });
const artworkCacheEntryRowSchema = z.object({
  source_url: z.string(),
  cache_path: z.string().nullable().optional(),
  byte_length: z.number().finite(),
});

type ArtworkFileDigest = { byteLength: number; contentHash: string };

// Grids request the same posters on every render, and each read used to hash
// the whole file again on the main thread. Remember the digest per file
// version instead. Any rewrite, replacement, or utimes() call changes the
// inode or ctime, and ctime cannot be set back without root, so a changed
// file is always hashed again.
const MAX_VERIFIED_ARTWORK_FILES = 2_048;
const verifiedArtworkFiles = new Map<string, ArtworkFileDigest & { identity: string }>();

export function hashArtworkFile(filePath: string): ArtworkFileDigest {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const identity = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    const known = verifiedArtworkFiles.get(filePath);
    if (known?.identity === identity) {
      verifiedArtworkFiles.delete(filePath);
      verifiedArtworkFiles.set(filePath, known);
      return { byteLength: known.byteLength, contentHash: known.contentHash };
    }
    const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(stat.size, 256 * 1024)));
    const hash = createHash('sha256');
    let byteLength = 0;
    let read: number;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read));
      byteLength += read;
    }
    const digest = { byteLength, contentHash: hash.digest('hex') };
    verifiedArtworkFiles.delete(filePath);
    if (verifiedArtworkFiles.size >= MAX_VERIFIED_ARTWORK_FILES) {
      const oldest = verifiedArtworkFiles.keys().next().value;
      if (oldest !== undefined) verifiedArtworkFiles.delete(oldest);
    }
    verifiedArtworkFiles.set(filePath, { ...digest, identity });
    return digest;
  } finally {
    fs.closeSync(fd);
  }
}

export function createDatabaseArtworkRepository(
  database: BetterSqlite3.Database,
  deps: ArtworkRepositoryDependencies,
) {
  const pendingArtwork = new Map<string, Promise<CachedArtwork | null>>();
  const unresizableArtwork = new Set<string>();

  function saveCustomArtwork(mediaId: string, target: string, dataUrl: string): void {
    if (typeof mediaId !== 'string' || !mediaId.trim() || mediaId.length > 1024) throw new Error('Artwork media id is invalid.');
    assertArtworkStorageTarget(target);
    const validation = validateArtworkValue(dataUrl);
    if (!validation.ok) throw new Error(validation.message);
    database.prepare(`
      INSERT OR REPLACE INTO custom_artwork (media_id, target, data_url, updated_at)
      VALUES (?, ?, ?, ?)
    `).run(mediaId, target, dataUrl, Date.now());
  }

  function getCustomArtwork(mediaId: string): Record<string, string> {
    const rows = parseDatabaseRows(
      database.prepare('SELECT target, data_url FROM custom_artwork WHERE media_id = ?').all(mediaId),
      customArtworkRowSchema,
      'custom artwork',
    );
    return Object.fromEntries(rows
      .map((row): [string, string] => [row.target, row.data_url]));
  }

  function getCustomArtworkData(mediaId: string, target: string): { dataUrl: string; updatedAt: number } | null {
    const row = parseDatabaseRow(
      database.prepare('SELECT data_url, updated_at FROM custom_artwork WHERE media_id = ? AND target = ?').get(mediaId, target),
      customArtworkDataRowSchema.optional(),
      'custom artwork data',
    );
    return row ? { dataUrl: row.data_url, updatedAt: row.updated_at } : null;
  }

  function importCustomArtwork(entries: Record<string, Record<string, string>>): void {
    const records = prepareCustomArtworkImport(entries);
    const tx = database.transaction(() => {
      for (const record of records) saveCustomArtwork(record.mediaId, record.target, record.dataUrl);
    });
    tx();
  }

  function getCustomArtworkMap(): Map<string, Map<string, string>> {
    const result = new Map<string, Map<string, string>>();
    for (const raw of database.prepare('SELECT media_id, target, data_url FROM custom_artwork').iterate()) {
      const row = parseDatabaseRow(raw, customArtworkMapRowSchema, 'custom artwork map');
      let targetMap = result.get(row.media_id);
      if (!targetMap) {
        targetMap = new Map();
        result.set(row.media_id, targetMap);
      }
      targetMap.set(row.target, row.data_url);
    }
    return result;
  }

  function getCustomArtworkTargets(mediaId?: string): Map<string, Set<string>> {
    const result = new Map<string, Set<string>>();
    const sql = "SELECT media_id, target FROM custom_artwork WHERE data_url <> ''";
    const rows = mediaId === undefined
      ? database.prepare(sql).iterate()
      : database.prepare(sql + ' AND media_id = ?').iterate(mediaId);
    for (const raw of rows) {
      const row = parseDatabaseRow(raw, customArtworkTargetRowSchema, 'custom artwork target');
      let targets = result.get(row.media_id);
      if (!targets) {
        targets = new Set();
        result.set(row.media_id, targets);
      }
      targets.add(row.target);
    }
    return result;
  }

  function getCachedArtwork(sourceUrl: string): CachedArtwork | null {
    const row = parseDatabaseRow(
      database.prepare('SELECT data_url, cache_path, mime_type, byte_length, content_hash FROM artwork_cache WHERE source_url = ?').get(sourceUrl),
      cachedArtworkRowSchema.optional(),
      'artwork cache',
    );
    if (!row) return null;
    const cachePath = row.cache_path || undefined;
    try {
      // Artwork is normalized before insertion by the bounded worker. Cache
      // reads verify the immutable bytes without decoding again on Electron's
      // main thread. Legacy/unverifiable rows fail closed and are refetched.
      let byteLength: number;
      let contentHash: string;
      const diskPath = cachePath && fs.existsSync(cachePath) ? cachePath : undefined;
      if (diskPath) {
        ({ byteLength, contentHash } = hashArtworkFile(diskPath));
      } else if (row.data_url) {
        const encoded = row.data_url.includes(',') ? row.data_url.slice(row.data_url.indexOf(',') + 1) : '';
        if (!encoded) return null;
        const bytes = Buffer.from(encoded, 'base64');
        byteLength = bytes.byteLength;
        contentHash = createHash('sha256').update(bytes).digest('hex');
      } else {
        return null;
      }
      const normalizedMimeType = row.mime_type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
      if (
        (row.mime_type !== 'image/png' && row.mime_type !== 'image/jpeg')
        || row.byte_length !== byteLength
        || !/^[a-f0-9]{64}$/.test(row.content_hash || '')
        || row.content_hash !== contentHash
      ) throw new Error('Cached artwork integrity check failed.');
      if (diskPath) {
        if (row.data_url) {
          database.prepare("UPDATE artwork_cache SET data_url = '' WHERE source_url = ?")
            .run(sourceUrl);
        }
        return { cachePath: diskPath, mimeType: normalizedMimeType, byteLength, contentHash };
      }
      return { dataUrl: row.data_url, mimeType: normalizedMimeType, byteLength, contentHash };
    } catch {
      if (cachePath) {
        try { if (fs.existsSync(cachePath)) fs.unlinkSync(cachePath); } catch { /* best effort */ }
      }
      database.prepare('DELETE FROM artwork_cache WHERE source_url = ?').run(sourceUrl);
      return null;
    }
  }

  function enforceQuota(incomingBytes: number, sourceUrl: string): void {
    const MAX_ENTRIES = 4_096;
    const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
    const current = parseDatabaseRow(
      database.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(byte_length), 0) AS bytes FROM artwork_cache WHERE source_url <> ?').get(sourceUrl),
      artworkQuotaRowSchema,
      'artwork cache quota',
    );
    let count = current.count;
    let bytes = current.bytes;
    const overQuota = () => count + 1 > MAX_ENTRIES || bytes + incomingBytes > MAX_TOTAL_BYTES;
    if (!overQuota()) return;
    const oldest = database.prepare('SELECT source_url, cache_path, byte_length FROM artwork_cache WHERE source_url <> ? ORDER BY updated_at ASC LIMIT ?');
    const remove = database.prepare('DELETE FROM artwork_cache WHERE source_url = ?');
    const removeBatch = database.transaction((rows: z.infer<typeof artworkCacheEntryRowSchema>[]) => {
      for (const row of rows) {
        if (!overQuota()) break;
        if (row.cache_path) {
          try { fs.unlinkSync(row.cache_path); } catch { /* best effort */ }
        }
        remove.run(row.source_url);
        count -= 1;
        bytes -= row.byte_length;
      }
    });
    while (overQuota()) {
      const rows = parseDatabaseRows(oldest.all(sourceUrl, ARTWORK_CACHE_BATCH_SIZE), artworkCacheEntryRowSchema, 'artwork cache entry');
      if (!rows.length) break;
      removeBatch(rows);
    }
  }

  // The desktop is the LAN artwork source. When an older library entry has not
  // been pre-cached yet, fetch and persist the image here instead of making a
  // paired device follow a redirect to the metadata provider.
  async function cacheArtworkSource(sourceUrl: string): Promise<CachedArtwork | null> {
    const existing = getCachedArtwork(sourceUrl);
    if (existing) return existing;
    const pending = pendingArtwork.get(sourceUrl);
    if (pending) return pending;

    const request = (async () => {
      const cached = await runBoundedArtworkFetch(() => deps.fetchArtworkBytes(sourceUrl));
      if (!cached) return null;

      return storeArtwork(sourceUrl, cached);
    })().finally(() => {
      pendingArtwork.delete(sourceUrl);
    });
    pendingArtwork.set(sourceUrl, request);
    return request;
  }

  function storeArtwork(cacheKey: string, cached: FetchedArtworkBytes): CachedArtwork {
    enforceQuota(cached.byteLength, cacheKey);
    const cachePath = path.join(deps.cacheDirectory, artworkCacheFileName(cacheKey, cached.mimeType));
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, cached.bytes);
    database.prepare(`
      INSERT OR REPLACE INTO artwork_cache (source_url, data_url, cache_path, mime_type, byte_length, content_hash, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      cacheKey,
      '',
      cachePath,
      cached.mimeType,
      cached.byteLength,
      cached.contentHash,
      Date.now(),
    );
    return {
      cachePath,
      mimeType: cached.mimeType,
      byteLength: cached.byteLength,
      contentHash: cached.contentHash,
    };
  }

  /** The cached copy of `sourceUrl` at most `maxWidth` wide, if one exists. */
  function getResizedArtwork(sourceUrl: string, maxWidth: number): CachedArtwork | null {
    return getCachedArtwork(resizedArtworkCacheKey(sourceUrl, maxWidth));
  }

  /**
   * Derive a narrower copy from the cached original. Returns null when there
   * is no cached original, the original is narrow enough, or resizing fails;
   * the caller then keeps serving the original.
   */
  async function cacheResizedArtwork(sourceUrl: string, maxWidth: number): Promise<CachedArtwork | null> {
    const key = resizedArtworkCacheKey(sourceUrl, maxWidth);
    if (!deps.resizeArtworkBytes || unresizableArtwork.has(key)) return null;
    const existing = getCachedArtwork(key);
    if (existing) return existing;
    const pending = pendingArtwork.get(key);
    if (pending) return pending;
    const resize = deps.resizeArtworkBytes;

    const request = (async () => {
      const original = getCachedArtwork(sourceUrl);
      if (!original) return null;
      const bytes = original.cachePath
        ? await fs.promises.readFile(original.cachePath)
        : Buffer.from(original.dataUrl?.slice(original.dataUrl.indexOf(',') + 1) || '', 'base64');
      const resized = await resize(bytes, original.mimeType, maxWidth).catch(() => null);
      if (!resized) {
        if (unresizableArtwork.size >= MAX_UNRESIZABLE_ARTWORK) unresizableArtwork.clear();
        unresizableArtwork.add(key);
        return null;
      }
      return storeArtwork(key, resized);
    })().finally(() => {
      pendingArtwork.delete(key);
    });
    pendingArtwork.set(key, request);
    return request;
  }

  async function cacheLibraryArtwork(data: LibraryData | string[]): Promise<void> {
    const sources = Array.isArray(data) ? data : collectArtworkSourcesForCache(data);

    const cacheDir = deps.cacheDirectory;
    fs.mkdirSync(cacheDir, { recursive: true });
    const sourceSet = new Set(sources);
    const ownerSet = new Set(sources.map(artworkCacheOwner));
    const rows = parseDatabaseRows(
      database.prepare("SELECT source_url, cache_path, byte_length, data_url != '' AS inline_data FROM artwork_cache").all(),
      artworkCacheEntryRowSchema.extend({ inline_data: z.number().optional() }),
      'artwork cache path',
    );
    const deleteStale = database.prepare('DELETE FROM artwork_cache WHERE source_url = ?');
    const pruneStale = database.transaction(() => {
      for (const row of rows) {
        // Smaller renditions and resized copies live as long as their original.
        if (!ownerSet.has(artworkCacheOwner(row.source_url))) {
          if (row.cache_path) {
            try {
              if (fs.existsSync(row.cache_path)) fs.unlinkSync(row.cache_path);
            } catch {
              // Cache file cleanup is best-effort; the database row is authoritative.
            }
          }
          deleteStale.run(row.source_url);
        }
      }
    });
    pruneStale();

    if (sources.length === 0) return;

    // Only deciding what to download: a file of the recorded size counts as
    // cached. Hashing every cached image here held the main thread for about
    // half a second after each sync; the full check still runs whenever an
    // image is served, and a file that fails it is fetched again then.
    const existing = new Set<string>();
    for (let offset = 0; offset < rows.length; offset += ARTWORK_CACHE_BATCH_SIZE) {
      await Promise.all(rows.slice(offset, offset + ARTWORK_CACHE_BATCH_SIZE).map(async (row) => {
        if (!sourceSet.has(row.source_url)) return;
        if (row.cache_path) {
          try {
            const stat = await fs.promises.stat(row.cache_path);
            if (stat.size === row.byte_length) existing.add(row.source_url);
          } catch { /* missing file: fetch again */ }
        } else if (row.inline_data) {
          existing.add(row.source_url);
        }
      }));
    }
    const pending = sources.filter((source) => !existing.has(source));
    let index = 0;
    const workers = Array.from({ length: Math.min(4, pending.length) }, async () => {
      while (index < pending.length) {
        const source = pending[index++];
        await cacheArtworkSource(source);
      }
    });
    await Promise.all(workers);
  }

  return {
    cacheArtworkSource,
    cacheLibraryArtwork,
    cacheResizedArtwork,
    getCachedArtwork,
    getResizedArtwork,
    getCustomArtwork,
    getCustomArtworkData,
    getCustomArtworkMap,
    getCustomArtworkTargets,
    importCustomArtwork,
    saveCustomArtwork,
  };
}
