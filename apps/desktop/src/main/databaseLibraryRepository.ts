import type BetterSqlite3 from 'better-sqlite3';
import type { LibraryData, LibraryFolderGroups, ScanCacheEntry } from './appContracts.ts';
import { customArtworkReference } from './artworkCache.ts';
import type { EpisodeFile, EpisodeMeta, MediaItem } from './metadata/types.ts';
import {
  lanCastMemberSchema,
  lanContentRatingSchema,
  lanLocalMediaDetailsSchema,
  lanOriginPlatformSchema,
  lanProviderRatingsSchema,
  lanStreamingProviderSchema,
  lanSubtitleRecordSchema,
} from '@loom-media-server/lan-protocol';
import { z } from 'zod';
import { parseStoredJson } from './runtimeValidation.ts';
import { parseDatabaseRow, parseDatabaseRows } from './databaseRows.ts';
import { createDatabaseSegmentsRepository } from './databaseSegmentsRepository.ts';

type SeasonEntry = { number: number; title: string; episodeCount: number };

const stringArraySchema = z.array(z.string());
const subtitleArraySchema = z.array(lanSubtitleRecordSchema);
const castArraySchema = z.array(lanCastMemberSchema);
const optionalLocalMetadataSchema = lanLocalMediaDetailsSchema.optional();
const optionalStreamingProvidersSchema = z.array(lanStreamingProviderSchema).optional();
const optionalOriginPlatformSchema = lanOriginPlatformSchema.optional();
const providerIdsSchema = z.object({
  tmdbId: z.string().optional(),
  imdbId: z.string().optional(),
  tvdbId: z.string().optional(),
  tvmazeId: z.string().optional(),
  malId: z.string().optional(),
  malIdBySeason: z.record(z.string(), z.string()).optional(),
});
const contentRatingsSchema = z.record(z.string(), lanContentRatingSchema);
const mediaTypeSchema = z.enum(['movie', 'tv', 'anime']);
const scanCacheFolderKindSchema = z.enum(['movies', 'tv', 'anime', 'auto']);
const nullableString = z.string().nullable();
const nullableNumber = z.number().finite().nullable();
const mediaItemRowSchema = z.object({
  id: z.string(),
  type: z.string(),
  added_at: z.number().finite().nonnegative(),
  format: z.string(),
  title: z.string(),
  year: z.number().finite(),
  poster: z.string(),
  backdrop: z.string(),
  logo: z.string(),
  summary: z.string(),
  rating: z.number().finite(),
  content_rating: z.string(),
  trailer_url: z.string(),
  runtime: z.string(),
  season_count: nullableNumber,
  episode_count: nullableNumber,
  provider_ratings_json: nullableString,
  file_path: z.string(),
  file_size: nullableNumber,
  last_played: nullableNumber,
  genres_json: nullableString,
  cast_json: nullableString,
  subtitles_json: nullableString,
  local_metadata_json: nullableString,
  provider_ids_json: nullableString,
  streaming_providers_json: nullableString,
  origin_platform_json: nullableString,
  poster_candidates_json: nullableString,
  backdrop_candidates_json: nullableString,
  logo_candidates_json: nullableString,
  content_ratings_json: nullableString,
});
const folderRowSchema = z.object({ path: z.string(), kind: z.string() });
const countRowSchema = z.object({ count: z.number().finite().nonnegative() });
const seasonRowSchema = z.object({
  media_id: z.string(),
  number: z.number().finite(),
  title: z.string(),
  episode_count: z.number().finite().nonnegative(),
});
const episodeRowSchema = z.object({
  media_id: z.string(),
  season: z.number().finite(),
  number: z.number().finite(),
  title: z.string(),
  summary: z.string(),
  still: z.string(),
  rating: z.number().finite(),
  air_date: z.string(),
  local_metadata_json: nullableString,
});
const episodeFileRowSchema = z.object({
  media_id: z.string(),
  season: z.number().finite(),
  episode: z.number().finite(),
  file_path: z.string(),
  title: nullableString,
  thumbnail: nullableString,
  still: nullableString,
  subtitles_json: nullableString,
  local_metadata_json: nullableString,
});
const scanCacheRowSchema = z.object({
  folder_path: z.string(),
  version: z.number().finite(),
  folder_kind: z.string(),
  signature: z.string(),
  subtitle_profile: nullableString,
  file_count: z.number().finite().nonnegative(),
  item_count: z.number().finite().nonnegative(),
  scanned_at: z.number().finite().nonnegative(),
  ratings_refreshed_at: z.number().finite().nonnegative(),
  child_signatures: nullableString,
});

const childSignaturesSchema = z.record(z.string().max(4096), z.string().max(256));

function parseChildSignatures(value: string | null | undefined): Record<string, string> | undefined {
  if (!value) return undefined;
  try {
    const parsed = childSignaturesSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}

function serializeChildSignatures(value: Record<string, string> | undefined): string {
  return value && Object.keys(value).length ? JSON.stringify(value) : '';
}

function jsonString(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function folderGroupsFromRows(rows: Array<{ path: string; kind: string }>): LibraryFolderGroups {
  const groups: LibraryFolderGroups = { movies: [], tvShows: [], anime: [], others: [] };
  for (const row of rows) {
    if (row.kind === 'tvShows') groups.tvShows.push(row.path);
    else if (row.kind === 'anime') groups.anime.push(row.path);
    else if (row.kind === 'others') groups.others.push(row.path);
    else groups.movies.push(row.path);
  }
  return groups;
}

function flattenFolders(groups: LibraryFolderGroups): string[] {
  return [...groups.movies, ...groups.tvShows, ...groups.anime, ...(groups.others || [])];
}

function isInlineArtworkSource(source?: string | null): boolean {
  return /^data:/i.test(source || '');
}

function durableArtworkSource(source?: string | null): string {
  return isInlineArtworkSource(source) ? '' : (source || '').trim();
}

function durableArtworkSources(sources?: string[]): string[] {
  return Array.from(new Set((sources || []).map(durableArtworkSource).filter(Boolean)));
}

// Only used for newly decoded database records owned by loadLibrary.
function finalizeLoadedItem(
  item: MediaItem,
  custom: Map<string, Set<string>>,
): MediaItem {
  const next = item;
  const itemCustom = custom.get(item.id);

  next.poster = durableArtworkSource(next.poster);
  next.backdrop = durableArtworkSource(next.backdrop);
  next.logo = durableArtworkSource(next.logo);
  next.posterCandidates = durableArtworkSources(next.posterCandidates);
  next.backdropCandidates = durableArtworkSources(next.backdropCandidates);
  next.logoCandidates = durableArtworkSources(next.logoCandidates);
  for (const credit of next.cast) {
    credit.image = durableArtworkSource(credit.image);
    credit.characterImage = durableArtworkSource(credit.characterImage);
    credit.voiceActorImage = durableArtworkSource(credit.voiceActorImage);
  }
  next.episodes ??= [];
  for (const episode of next.episodes) episode.still = durableArtworkSource(episode.still);

  delete next.lastPlayed;

  if (itemCustom) {
    const cover = itemCustom.has('cover');
    const poster = itemCustom.has('poster');
    const thumbnail = itemCustom.has('thumbnail');
    const logo = itemCustom.has('logo');
    if (cover) {
      const coverReference = customArtworkReference(item.id, 'cover');
      next.backdrop = coverReference;
      next.backdropCandidates = [coverReference, ...(next.backdropCandidates || []).filter((source) => source !== coverReference)];
    }
    if (poster || thumbnail) {
      const primaryTarget = poster ? 'poster' : 'thumbnail';
      const primary = customArtworkReference(item.id, primaryTarget);
      next.poster = primary;
      next.posterCandidates = [primary, ...(next.posterCandidates || []).filter((source) => source !== primary)];
    }
    if (logo) {
      const logoReference = customArtworkReference(item.id, 'logo');
      next.logo = logoReference;
      next.logoCandidates = [logoReference, ...(next.logoCandidates || []).filter((source) => source !== logoReference)];
    }
  }

  return next;
}

function appendToMap<T>(map: Map<string, T[]>, mediaId: string, value: T): void {
  const existing = map.get(mediaId);
  if (existing) existing.push(value);
  else map.set(mediaId, [value]);
}

function hasLibraryData(database: BetterSqlite3.Database): boolean {
  const row = parseDatabaseRow(database.prepare('SELECT EXISTS(SELECT 1 FROM media_items) AS count').get(), countRowSchema, 'media count');
  const folders = parseDatabaseRow(database.prepare('SELECT EXISTS(SELECT 1 FROM library_folders) AS count').get(), countRowSchema, 'folder count');
  return row.count > 0 || folders.count > 0;
}

export function loadLibrary(
  database: BetterSqlite3.Database,
  custom: Map<string, Set<string>>,
): LibraryData | null {
  if (!hasLibraryData(database)) return null;

  const folderRows = parseDatabaseRows(database.prepare('SELECT path, kind FROM library_folders ORDER BY added_at ASC').all(), folderRowSchema, 'library folder');
  const folderGroups = folderGroupsFromRows(folderRows);

  const scanCacheRows = parseDatabaseRows(database.prepare('SELECT * FROM scan_cache').all(), scanCacheRowSchema, 'scan cache');
  const scanCache = Object.fromEntries(scanCacheRows.map((row): [string, ScanCacheEntry] => [
    row.folder_path,
    {
      version: row.version,
      folderKind: scanCacheFolderKindSchema.parse(row.folder_kind),
      signature: row.signature,
      subtitleProfile: row.subtitle_profile || '',
      fileCount: row.file_count,
      itemCount: row.item_count,
      scannedAt: row.scanned_at,
      ratingsRefreshedAt: row.ratings_refreshed_at || row.scanned_at,
      childSignatures: parseChildSignatures(row.child_signatures),
    },
  ]));

  return {
    ...readLibraryItems(database, custom),
    libraryFolders: flattenFolders(folderGroups),
    libraryFolderGroups: folderGroups,
    scanCache,
  };
}

export function readLibraryItems(
  database: BetterSqlite3.Database,
  custom: Map<string, Set<string>>,
  mediaId?: string,
): Pick<LibraryData, 'movies' | 'tvShows' | 'animeShows'> {
  const data: Pick<LibraryData, 'movies' | 'tvShows' | 'animeShows'> = { movies: [], tvShows: [], animeShows: [] };
  const childFilter = mediaId === undefined ? '' : ' WHERE media_id = ?';
  const itemFilter = mediaId === undefined ? '' : ' WHERE id = ?';
  const parameters = mediaId === undefined ? [] : [mediaId];
  // Validate rows as they arrive so raw and validated copies of entire tables
  // do not coexist with the assembled library.
  const seasonsByMedia = new Map<string, SeasonEntry[]>();
  for (const raw of database.prepare(`SELECT * FROM seasons${childFilter} ORDER BY number ASC`).iterate(...parameters)) {
    const row = parseDatabaseRow(raw, seasonRowSchema, 'season');
    appendToMap(seasonsByMedia, row.media_id, {
      number: row.number,
      title: row.title,
      episodeCount: row.episode_count,
    });
  }

  const episodesByMedia = new Map<string, EpisodeMeta[]>();
  for (const raw of database.prepare(`SELECT * FROM episodes${childFilter} ORDER BY season ASC, number ASC`).iterate(...parameters)) {
    const row = parseDatabaseRow(raw, episodeRowSchema, 'episode');
    appendToMap(episodesByMedia, row.media_id, {
      season: row.season,
      number: row.number,
      title: row.title,
      summary: row.summary,
      still: row.still,
      rating: row.rating,
      airDate: row.air_date,
      localMetadata: parseStoredJson(row.local_metadata_json, optionalLocalMetadataSchema, undefined),
    });
  }

  const episodeFilesByMedia = new Map<string, EpisodeFile[]>();
  for (const raw of database.prepare(`SELECT * FROM episode_files${childFilter} ORDER BY season ASC, episode ASC`).iterate(...parameters)) {
    const row = parseDatabaseRow(raw, episodeFileRowSchema, 'episode file');
    appendToMap(episodeFilesByMedia, row.media_id, {
      season: row.season,
      episode: row.episode,
      filePath: row.file_path,
      title: row.title || undefined,
      thumbnail: row.thumbnail ? durableArtworkSource(row.thumbnail) : undefined,
      still: row.still ? durableArtworkSource(row.still) : undefined,
      subtitles: parseStoredJson(row.subtitles_json, subtitleArraySchema, []),
      localMetadata: parseStoredJson(row.local_metadata_json, optionalLocalMetadataSchema, undefined),
    });
  }

  for (const raw of database.prepare(`SELECT * FROM media_items${itemFilter} ORDER BY title COLLATE NOCASE ASC`).iterate(...parameters)) {
    const row = parseDatabaseRow(raw, mediaItemRowSchema, 'media item');
    const item = finalizeLoadedItem({
      id: row.id,
      type: mediaTypeSchema.parse(row.type),
      addedAt: row.added_at,
      format: row.format || undefined,
      title: row.title,
      year: row.year,
      poster: row.poster,
      backdrop: row.backdrop,
      logo: row.logo,
      posterCandidates: parseStoredJson(row.poster_candidates_json, stringArraySchema, []),
      backdropCandidates: parseStoredJson(row.backdrop_candidates_json, stringArraySchema, []),
      logoCandidates: parseStoredJson(row.logo_candidates_json, stringArraySchema, []),
      summary: row.summary,
      rating: row.rating,
      contentRating: row.content_rating || undefined,
      trailerUrl: row.trailer_url || undefined,
      runtime: row.runtime || undefined,
      seasonCount: row.season_count ?? undefined,
      episodeCount: row.episode_count ?? undefined,
      providerRatings: parseStoredJson(row.provider_ratings_json, lanProviderRatingsSchema, {}),
      contentRatings: parseStoredJson(row.content_ratings_json, contentRatingsSchema, {}),
      streamingProviders: parseStoredJson(row.streaming_providers_json, optionalStreamingProvidersSchema, undefined),
      originPlatform: parseStoredJson(row.origin_platform_json, optionalOriginPlatformSchema, undefined),
      genres: parseStoredJson(row.genres_json, stringArraySchema, []),
      cast: parseStoredJson(row.cast_json, castArraySchema, []),
      filePath: row.file_path,
      fileSize: row.file_size || undefined,
      subtitles: parseStoredJson(row.subtitles_json, subtitleArraySchema, []),
      localMetadata: parseStoredJson(row.local_metadata_json, optionalLocalMetadataSchema, undefined),
      providerIds: parseStoredJson(row.provider_ids_json, providerIdsSchema.optional(), undefined),
      seasons: seasonsByMedia.get(row.id) || undefined,
      episodes: episodesByMedia.get(row.id) || undefined,
      episodeFiles: episodeFilesByMedia.get(row.id) || undefined,
    }, custom);

    // The assembled item now owns these records; drop the staging references.
    seasonsByMedia.delete(row.id);
    episodesByMedia.delete(row.id);
    episodeFilesByMedia.delete(row.id);

    if (item.type === 'movie') data.movies.push(item);
    else if (item.type === 'anime') data.animeShows.push(item);
    else data.tvShows.push(item);
  }

  return data;
}

export function remapLibraryMediaReferences(
  database: BetterSqlite3.Database,
  aliases: ReadonlyMap<string, string>,
): void {
  if (aliases.size === 0) return;

  const tx = database.transaction(() => {
    const copyListEntries = database.prepare(`
      INSERT OR IGNORE INTO profile_media_lists (profile_id, media_id, list_kind, created_at)
      SELECT profile_id, ?, list_kind, created_at
      FROM profile_media_lists
      WHERE media_id = ?
    `);
    const deleteListEntries = database.prepare('DELETE FROM profile_media_lists WHERE media_id = ?');
    const copyCustomArtwork = database.prepare(`
      INSERT OR IGNORE INTO custom_artwork (media_id, target, data_url, updated_at)
      SELECT ?, target, data_url, updated_at
      FROM custom_artwork
      WHERE media_id = ?
    `);
    const deleteCustomArtwork = database.prepare('DELETE FROM custom_artwork WHERE media_id = ?');
    const copyMetadataRefreshState = database.prepare(`
      INSERT OR IGNORE INTO media_metadata_refresh_state (
        media_id, category, refreshed_at, attempted_at, last_error, locked
      )
      SELECT ?, category, refreshed_at, attempted_at, last_error, locked
      FROM media_metadata_refresh_state
      WHERE media_id = ?
    `);
    const deleteMetadataRefreshState = database.prepare('DELETE FROM media_metadata_refresh_state WHERE media_id = ?');
    const preserveAddedAt = database.prepare(`
      UPDATE media_items SET added_at = MIN(added_at, (SELECT added_at FROM media_items WHERE id = ?))
      WHERE id = ? AND EXISTS (SELECT 1 FROM media_items WHERE id = ?)
    `);

    for (const [sourceId, targetId] of aliases) {
      if (!sourceId || !targetId || sourceId === targetId) continue;
      preserveAddedAt.run(sourceId, targetId, sourceId);
      copyListEntries.run(targetId, sourceId);
      deleteListEntries.run(sourceId);
      copyCustomArtwork.run(targetId, sourceId);
      deleteCustomArtwork.run(sourceId);
      copyMetadataRefreshState.run(targetId, sourceId);
      deleteMetadataRefreshState.run(sourceId);
    }
  });
  tx();
}

export function saveLibrary(database: BetterSqlite3.Database, data: LibraryData): void {
  const now = Date.now();
  const folderGroups = data.libraryFolderGroups || { movies: [], tvShows: [], anime: [], others: [] };
  const tx = database.transaction(() => {
    const previousAddedAt = new Map((database.prepare('SELECT id, added_at FROM media_items').all() as Array<{ id: string; added_at: number }>)
      .map((row) => [row.id, row.added_at]));
    database.exec('DELETE FROM episode_files; DELETE FROM episodes; DELETE FROM seasons; DELETE FROM media_items; DELETE FROM library_folders; DELETE FROM scan_cache;');

    const insertFolder = database.prepare('INSERT OR REPLACE INTO library_folders (path, kind, added_at) VALUES (?, ?, ?)');
    for (const folder of folderGroups.movies || []) insertFolder.run(folder, 'movies', now);
    for (const folder of folderGroups.tvShows || []) insertFolder.run(folder, 'tvShows', now);
    for (const folder of folderGroups.anime || []) insertFolder.run(folder, 'anime', now);
    for (const folder of folderGroups.others || []) insertFolder.run(folder, 'others', now);

    const insertItem = database.prepare(`
      INSERT OR REPLACE INTO media_items (
        id, type, format, title, year, poster, backdrop, logo, summary, rating, content_rating, trailer_url, runtime, season_count, episode_count, provider_ratings_json, file_path, file_size, last_played,
        genres_json, cast_json, subtitles_json, local_metadata_json, provider_ids_json, streaming_providers_json, origin_platform_json, poster_candidates_json, backdrop_candidates_json, logo_candidates_json, content_ratings_json, added_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
    `);
    const insertSeason = database.prepare('INSERT OR REPLACE INTO seasons (media_id, number, title, episode_count) VALUES (?, ?, ?, ?)');
    const insertEpisode = database.prepare(`
      INSERT OR REPLACE INTO episodes (media_id, season, number, title, summary, still, rating, air_date, local_metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertEpisodeFile = database.prepare(`
      INSERT OR REPLACE INTO episode_files (media_id, season, episode, file_path, title, thumbnail, still, subtitles_json, local_metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const item of [...(data.movies || []), ...(data.tvShows || []), ...(data.animeShows || [])]) {
      insertItem.run(
        item.id,
        item.type,
        item.format || '',
        item.title || '',
        item.year || 0,
        durableArtworkSource(item.poster),
        durableArtworkSource(item.backdrop),
        durableArtworkSource(item.logo),
        item.summary || '',
        item.rating || 0,
        item.contentRating || '',
        item.trailerUrl || '',
        item.runtime || '',
        item.seasonCount ?? null,
        item.episodeCount ?? null,
        jsonString(item.providerRatings || {}),
        item.filePath || '',
        item.fileSize || null,
        null,
        jsonString(item.genres || []),
        jsonString((item.cast || []).map((credit) => ({
          ...credit,
          image: durableArtworkSource(credit.image),
          characterImage: durableArtworkSource(credit.characterImage),
          voiceActorImage: durableArtworkSource(credit.voiceActorImage),
        }))),
        jsonString(item.subtitles || []),
        item.localMetadata ? jsonString(item.localMetadata) : null,
        item.providerIds ? jsonString(item.providerIds) : null,
        item.streamingProviders ? jsonString(item.streamingProviders) : null,
        item.originPlatform ? jsonString(item.originPlatform) : null,
        jsonString(durableArtworkSources(item.posterCandidates || [])),
        jsonString(durableArtworkSources(item.backdropCandidates || [])),
        jsonString(durableArtworkSources(item.logoCandidates || [])),
        jsonString(item.contentRatings || {}),
        previousAddedAt.get(item.id) ?? item.addedAt ?? now,
        now,
      );

      for (const season of item.seasons || []) {
        insertSeason.run(item.id, season.number, season.title || '', season.episodeCount || 0);
      }
      for (const episode of item.episodes || []) {
        insertEpisode.run(
          item.id,
          episode.season,
          episode.number,
          episode.title || '',
          episode.summary || '',
          durableArtworkSource(episode.still),
          episode.rating || 0,
          episode.airDate || '',
          episode.localMetadata ? jsonString(episode.localMetadata) : null,
        );
      }
      for (const episodeFile of item.episodeFiles || []) {
        insertEpisodeFile.run(
          item.id,
          episodeFile.season,
          episodeFile.episode,
          episodeFile.filePath,
          episodeFile.title || null,
          durableArtworkSource(episodeFile.thumbnail),
          durableArtworkSource(episodeFile.still),
          jsonString(episodeFile.subtitles || []),
          episodeFile.localMetadata ? jsonString(episodeFile.localMetadata) : null,
        );
      }
    }

    const insertScanCache = database.prepare(`
      INSERT OR REPLACE INTO scan_cache (folder_path, version, folder_kind, signature, subtitle_profile, file_count, item_count, scanned_at, ratings_refreshed_at, child_signatures)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const [folder, entry] of Object.entries(data.scanCache || {})) {
      insertScanCache.run(
        folder,
        entry.version || null,
        entry.folderKind || '',
        entry.signature || '',
        entry.subtitleProfile || '',
        entry.fileCount || 0,
        entry.itemCount || 0,
        entry.scannedAt || now,
        entry.ratingsRefreshedAt || entry.scannedAt || now,
        serializeChildSignatures(entry.childSignatures),
      );
    }
    database.prepare(`
      DELETE FROM media_metadata_refresh_state
      WHERE media_id NOT IN (SELECT id FROM media_items)
    `).run();
  });
  tx();
}

/**
 * Persist one catalog item without rewriting unrelated titles or scan state.
 * Child rows are reconciled in the same transaction so readers never observe
 * a partially updated season or episode graph.
 */
const itemStatements = new WeakMap<BetterSqlite3.Database, Map<string, BetterSqlite3.Statement>>();
function itemStatement(database: BetterSqlite3.Database, sql: string): BetterSqlite3.Statement {
  let statements = itemStatements.get(database);
  if (!statements) { statements = new Map(); itemStatements.set(database, statements); }
  let statement = statements.get(sql);
  if (!statement) { statement = database.prepare(sql); statements.set(sql, statement); }
  return statement;
}

export function saveLibraryItem(database: BetterSqlite3.Database, item: MediaItem): void {
  database.transaction(() => writeLibraryItem(database, item))();
}

// Batch callers already own the transaction. Avoid a savepoint and transaction
// closure for every item while retaining atomic writes for standalone callers.
function writeLibraryItem(database: BetterSqlite3.Database, item: MediaItem): void {
  const now = Date.now();
  itemStatement(database, `
    INSERT INTO media_items (
      id, type, format, title, year, poster, backdrop, logo, summary, rating, content_rating, trailer_url, runtime, season_count, episode_count, provider_ratings_json, file_path, file_size, last_played,
      genres_json, cast_json, subtitles_json, local_metadata_json, provider_ids_json, streaming_providers_json, origin_platform_json, poster_candidates_json, backdrop_candidates_json, logo_candidates_json, content_ratings_json, added_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    )
    ON CONFLICT(id) DO UPDATE SET
      type = excluded.type,
      format = excluded.format,
      title = excluded.title,
      year = excluded.year,
      poster = excluded.poster,
      backdrop = excluded.backdrop,
      logo = excluded.logo,
      summary = excluded.summary,
      rating = excluded.rating,
      content_rating = excluded.content_rating,
      trailer_url = excluded.trailer_url,
      runtime = excluded.runtime,
      season_count = excluded.season_count,
      episode_count = excluded.episode_count,
      provider_ratings_json = excluded.provider_ratings_json,
      file_path = excluded.file_path,
      file_size = excluded.file_size,
      genres_json = excluded.genres_json,
      cast_json = excluded.cast_json,
      subtitles_json = excluded.subtitles_json,
      local_metadata_json = excluded.local_metadata_json,
      provider_ids_json = excluded.provider_ids_json,
      streaming_providers_json = excluded.streaming_providers_json,
      origin_platform_json = excluded.origin_platform_json,
      poster_candidates_json = excluded.poster_candidates_json,
      backdrop_candidates_json = excluded.backdrop_candidates_json,
      logo_candidates_json = excluded.logo_candidates_json,
      content_ratings_json = excluded.content_ratings_json,
      updated_at = excluded.updated_at
  `).run(
    item.id,
    item.type,
    item.format || '',
    item.title || '',
    item.year || 0,
    durableArtworkSource(item.poster),
    durableArtworkSource(item.backdrop),
    durableArtworkSource(item.logo),
    item.summary || '',
    item.rating || 0,
    item.contentRating || '',
    item.trailerUrl || '',
    item.runtime || '',
    item.seasonCount ?? null,
    item.episodeCount ?? null,
    jsonString(item.providerRatings || {}),
    item.filePath || '',
    item.fileSize || null,
    null,
    jsonString(item.genres || []),
    jsonString((item.cast || []).map((credit) => ({
      ...credit,
      image: durableArtworkSource(credit.image),
      characterImage: durableArtworkSource(credit.characterImage),
      voiceActorImage: durableArtworkSource(credit.voiceActorImage),
    }))),
    jsonString(item.subtitles || []),
    item.localMetadata ? jsonString(item.localMetadata) : null,
    item.providerIds ? jsonString(item.providerIds) : null,
    item.streamingProviders ? jsonString(item.streamingProviders) : null,
    item.originPlatform ? jsonString(item.originPlatform) : null,
    jsonString(durableArtworkSources(item.posterCandidates || [])),
    jsonString(durableArtworkSources(item.backdropCandidates || [])),
    jsonString(durableArtworkSources(item.logoCandidates || [])),
    jsonString(item.contentRatings || {}),
    item.addedAt ?? now,
    now,
  );

  const children = [
    { table: 'seasons', keys: ['number'], values: (item.seasons || []).map((s) => [s.number]) },
    { table: 'episodes', keys: ['season', 'number'], values: (item.episodes || []).map((e) => [e.season, e.number]) },
    { table: 'episode_files', keys: ['season', 'episode', 'file_path'], values: (item.episodeFiles || []).map((e) => [e.season, e.episode, e.filePath]) },
  ];
  for (const child of children) {
    const retained = new Set(child.values.map((values) => JSON.stringify(values)));
    const rows = itemStatement(database, `SELECT ${child.keys.join(',')} FROM ${child.table} WHERE media_id = ?`).all(item.id) as Record<string, unknown>[];
    const remove = itemStatement(database, `DELETE FROM ${child.table} WHERE media_id = ? AND ${child.keys.map((key) => `${key} = ?`).join(' AND ')}`);
    for (const row of rows) {
      const values = child.keys.map((key) => row[key]);
      if (!retained.has(JSON.stringify(values))) remove.run(item.id, ...values);
    }
  }

  const insertSeason = itemStatement(database, 'INSERT INTO seasons (media_id, number, title, episode_count) VALUES (?, ?, ?, ?) ON CONFLICT(media_id, number) DO UPDATE SET title=excluded.title, episode_count=excluded.episode_count WHERE title IS NOT excluded.title OR episode_count IS NOT excluded.episode_count');
  const insertEpisode = itemStatement(database, `
    INSERT INTO episodes (media_id, season, number, title, summary, still, rating, air_date, local_metadata_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(media_id, season, number) DO UPDATE SET title=excluded.title, summary=excluded.summary,
    still=excluded.still, rating=excluded.rating, air_date=excluded.air_date, local_metadata_json=excluded.local_metadata_json
    WHERE title IS NOT excluded.title OR summary IS NOT excluded.summary OR still IS NOT excluded.still
    OR rating IS NOT excluded.rating OR air_date IS NOT excluded.air_date OR local_metadata_json IS NOT excluded.local_metadata_json
  `);
  const insertEpisodeFile = itemStatement(database, `
    INSERT INTO episode_files (media_id, season, episode, file_path, title, thumbnail, still, subtitles_json, local_metadata_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(media_id, season, episode, file_path) DO UPDATE SET title=excluded.title, thumbnail=excluded.thumbnail,
    still=excluded.still, subtitles_json=excluded.subtitles_json, local_metadata_json=excluded.local_metadata_json
    WHERE title IS NOT excluded.title OR thumbnail IS NOT excluded.thumbnail OR still IS NOT excluded.still
    OR subtitles_json IS NOT excluded.subtitles_json OR local_metadata_json IS NOT excluded.local_metadata_json
  `);

  for (const season of item.seasons || []) {
    insertSeason.run(item.id, season.number, season.title || '', season.episodeCount || 0);
  }
  for (const episode of item.episodes || []) {
    insertEpisode.run(
      item.id,
      episode.season,
      episode.number,
      episode.title || '',
      episode.summary || '',
      durableArtworkSource(episode.still),
      episode.rating || 0,
      episode.airDate || '',
      episode.localMetadata ? jsonString(episode.localMetadata) : null,
    );
  }
  for (const episodeFile of item.episodeFiles || []) {
    insertEpisodeFile.run(
      item.id,
      episodeFile.season,
      episodeFile.episode,
      episodeFile.filePath,
      episodeFile.title || null,
      durableArtworkSource(episodeFile.thumbnail),
      durableArtworkSource(episodeFile.still),
      jsonString(episodeFile.subtitles || []),
      episodeFile.localMetadata ? jsonString(episodeFile.localMetadata) : null,
    );
  }
}

/** Commit completed roots only. Folder configuration is owned by folder mutations. */
export function saveLibraryScanDelta(
  database: BetterSqlite3.Database,
  changed: MediaItem[],
  removed: string[],
  cache: Record<string, ScanCacheEntry>,
  aliases: ReadonlyMap<string, string> = new Map(),
  confirmedRemovedFiles: readonly string[] = [],
): number {
  const changes = database.prepare('SELECT total_changes() AS n');
  const before = (changes.get() as { n: number }).n;
  const cacheStatement = database.prepare(`INSERT INTO scan_cache
    (folder_path, version, folder_kind, signature, subtitle_profile, file_count, item_count, scanned_at, ratings_refreshed_at, child_signatures)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(folder_path) DO UPDATE SET version=excluded.version, folder_kind=excluded.folder_kind,
    signature=excluded.signature, subtitle_profile=excluded.subtitle_profile, file_count=excluded.file_count,
    item_count=excluded.item_count, scanned_at=excluded.scanned_at, ratings_refreshed_at=excluded.ratings_refreshed_at,
    child_signatures=excluded.child_signatures`);
  const remove = database.prepare('DELETE FROM media_items WHERE id = ?');
  const removeMetadata = database.prepare('DELETE FROM media_metadata_refresh_state WHERE media_id = ?');
  database.transaction(() => {
    for (const item of changed) writeLibraryItem(database, item);
    remapLibraryMediaReferences(database, aliases);
    for (const id of removed) { remove.run(id); removeMetadata.run(id); }
    if (confirmedRemovedFiles.length) {
      const segments = createDatabaseSegmentsRepository(database);
      for (let start = 0; start < confirmedRemovedFiles.length; start += 256) {
        const paths = confirmedRemovedFiles.slice(start, start + 256);
        while (segments.cleanupOrphanedAutomaticSegments(1000, paths) > 0) { /* Drain this confirmed batch. */ }
      }
    }
    for (const [folder, entry] of Object.entries(cache)) cacheStatement.run(folder, entry.version ?? null,
      entry.folderKind, entry.signature, entry.subtitleProfile || '', entry.fileCount, entry.itemCount,
      entry.scannedAt, entry.ratingsRefreshedAt || entry.scannedAt, serializeChildSignatures(entry.childSignatures));
  })();
  return (changes.get() as { n: number }).n - before;
}
