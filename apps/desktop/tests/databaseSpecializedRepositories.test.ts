import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import BetterSqlite3 from 'better-sqlite3';
import type { LibraryData } from '../src/main/appContracts.ts';
import { createDatabaseArtworkRepository, hashArtworkFile } from '../src/main/databaseArtworkRepository.ts';
import { migrateDatabase } from '../src/main/databaseMigrations.ts';
import {
  listProfileStremioAccess,
  saveStremioAddonState,
  setProfileStremioAccess,
} from '../src/main/databasePluginRepository.ts';
import { createProfile } from '../src/main/databaseProfilesRepository.ts';
import { createDatabaseSegmentsRepository, FAILED_ANALYSIS_RETRY_MS } from '../src/main/databaseSegmentsRepository.ts';
import type { MediaSegmentCandidate, ProviderCacheEntry } from '../src/main/skipSegments/types.ts';
import type { SegmentAnalysisJob } from '../src/main/skipSegments/analysisJobs.ts';

function createDatabase(): BetterSqlite3.Database {
  const database = new BetterSqlite3(':memory:');
  database.pragma('foreign_keys = ON');
  migrateDatabase(database);
  return database;
}

function candidate(overrides: Partial<MediaSegmentCandidate> = {}): MediaSegmentCandidate {
  return {
    id: 'candidate',
    mediaId: 'show',
    season: 1,
    episode: 1,
    filePath: '/library/show.s01e01.mkv',
    fileRevision: 'revision',
    type: 'intro',
    startMs: 1_000,
    endMs: 60_000,
    confidence: 0.9,
    source: 'chapter',
    status: 'active',
    mediaDurationMs: 2_400_000,
    updatedAt: '2026-07-16T12:00:00.000Z',
    ...overrides,
  };
}

test('segment repository preserves provider cache, resolution, fingerprints, and analysis state', () => {
  const database = createDatabase();
  const repository = createDatabaseSegmentsRepository(database);
  try {
    const cache: ProviderCacheEntry = {
      provider: 'theintrodb',
      lookupKey: 'series:episode',
      durationBucket: 40,
      status: 'success',
      segments: [{ type: 'intro', startMs: 1_000, endMs: 60_000, source: 'theintrodb', confidence: 0.8 }],
      fetchedAt: 100,
      expiresAt: 200,
      staleUntil: 300,
    };
    repository.saveSegmentSourceCache(cache);
    assert.deepEqual(repository.getSegmentSourceCache('theintrodb', 'series:episode', 40), cache);

    const resolved = repository.replaceSegmentCandidatesForSource('revision', 'chapter', [candidate()]);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].id, 'candidate');
    assert.deepEqual(repository.getSegmentCandidates('revision').map((entry) => entry.id), ['candidate']);

    repository.saveMediaFingerprint({
      fileRevision: 'revision',
      audioTrack: 1,
      windowType: 'intro',
      algorithmVersion: 'v1',
      fingerprintJson: '[1,2,3]',
      durationMs: 50_000,
      updatedAt: 123,
    });
    assert.equal(repository.getMediaFingerprint('revision', 1, 'intro', 'v1')?.fingerprintJson, '[1,2,3]');

    repository.saveSegmentAnalysisState('show:1', 'show', 1, 'complete', 'matched');
    assert.deepEqual(repository.getSegmentAnalysisStates('show').map((state) => ({
      jobKey: state.jobKey,
      state: state.state,
      detail: state.detail,
    })), [{ jobKey: 'show:1', state: 'complete', detail: 'matched' }]);
  } finally {
    database.close();
  }
});

test('a manual analysis request supersedes every parked request for the same revision', () => {
  const database = createDatabase();
  const repository = createDatabaseSegmentsRepository(database);
  const job = (jobKey: string, kind: SegmentAnalysisJob['kind'], state: SegmentAnalysisJob['state']): SegmentAnalysisJob => ({
    jobKey, kind, state, mediaId: 'show', season: 1, episode: 1, fileRevision: 'revision',
    configHash: 'config', detail: '', createdAt: 1, updatedAt: 1,
  });
  try {
    repository.enqueueSegmentAnalysisJob(job('incremental', 'incremental', 'pending'));
    repository.enqueueSegmentAnalysisJob(job('manual-old', 'manual', 'waiting_for_peers'));
    repository.enqueueSegmentAnalysisJob(job('manual-new', 'manual', 'pending'));
    const states = new Map(repository.getSegmentAnalysisJobs().map((entry) => [entry.jobKey, entry.state]));
    assert.equal(states.get('incremental'), 'cancelled');
    assert.equal(states.get('manual-old'), 'cancelled');
    assert.equal(states.get('manual-new'), 'pending');
  } finally {
    database.close();
  }
});

test('a failed automatic analysis job requeues after its retry delay, and a manual one at once', () => {
  const database = createDatabase();
  const repository = createDatabaseSegmentsRepository(database);
  const job = (jobKey: string, kind: SegmentAnalysisJob['kind'], updatedAt: number): SegmentAnalysisJob => ({
    jobKey, kind, state: 'pending', mediaId: 'show', season: 1, episode: 1, fileRevision: `revision-${jobKey}`,
    configHash: 'config', detail: '', createdAt: 1, updatedAt,
  });
  const stateOf = (jobKey: string) => repository.getSegmentAnalysisJobs().find((entry) => entry.jobKey === jobKey)?.state;
  try {
    repository.enqueueSegmentAnalysisJob(job('auto', 'incremental', 1_000));
    repository.updateSegmentAnalysisJob('auto', 'running');
    repository.updateSegmentAnalysisJob('auto', 'error', 'Drive unavailable');
    const failedAt = repository.getSegmentAnalysisJobs().find((entry) => entry.jobKey === 'auto')?.updatedAt ?? 0;
    assert.ok(failedAt > 0);

    repository.enqueueSegmentAnalysisJob(job('auto', 'incremental', failedAt + 1_000));
    assert.equal(stateOf('auto'), 'error');
    repository.enqueueSegmentAnalysisJob(job('auto', 'incremental', failedAt + FAILED_ANALYSIS_RETRY_MS));
    assert.equal(stateOf('auto'), 'pending');

    repository.enqueueSegmentAnalysisJob(job('manual', 'manual', 1_000));
    repository.updateSegmentAnalysisJob('manual', 'running');
    repository.updateSegmentAnalysisJob('manual', 'error', 'Decoder failed');
    repository.enqueueSegmentAnalysisJob(job('manual', 'manual', 2_000));
    assert.equal(stateOf('manual'), 'pending');
  } finally {
    database.close();
  }
});

test('Stremio persistence revokes profile grants when an add-on is disabled or re-reviewed', () => {
  const database = createDatabase();
  try {
    const profile = createProfile(database, { name: 'Standard profile' });
    const record = {
      addonId: 'org.example.catalog',
      state: 'enabled' as const,
      reviewToken: 'review-one',
    };
    saveStremioAddonState(database, { stateVersion: 1, addons: [record] });
    assert.equal(setProfileStremioAccess(database, profile.id, record.addonId, true), true);
    assert.deepEqual(listProfileStremioAccess(database, profile.id), [record.addonId]);

    saveStremioAddonState(database, {
      stateVersion: 1,
      addons: [{ ...record, state: 'pending-review', reviewToken: 'review-two' }],
    });
    assert.deepEqual(
      listProfileStremioAccess(database, profile.id),
      [],
      'a new review must not inherit a standard profile grant from an older approval',
    );
  } finally {
    database.close();
  }
});

test('manual segment repository keeps history-backed delete and undo behavior', () => {
  const database = createDatabase();
  const repository = createDatabaseSegmentsRepository(database);
  try {
    const manual = candidate({ id: 'manual', source: 'manual', confidence: 1 });
    assert.equal(repository.saveManualSegmentCandidate(manual)[0].id, 'manual');
    assert.deepEqual(repository.getManualSegmentCandidates('show', 1, 1).map((entry) => entry.id), ['manual']);
    assert.deepEqual(repository.deleteManualSegmentCandidate('revision', 'intro'), []);
    assert.equal(repository.undoManualSegmentCandidate('revision', 'intro')[0].id, 'manual');
  } finally {
    database.close();
  }
});

function artworkLibrary(sourceUrl: string): LibraryData {
  return {
    movies: [{
      id: 'movie',
      type: 'movie',
      title: 'Movie',
      year: 2026,
      poster: sourceUrl,
      backdrop: '',
      summary: '',
      rating: 0,
      genres: [],
      cast: [],
      filePath: '/library/movie.mkv',
    }],
    tvShows: [],
    animeShows: [],
    libraryFolders: ['/library'],
  };
}

test('artwork repository persists custom artwork and maintains the disk cache through an injected fetcher', async (t) => {
  const database = createDatabase();
  const cacheDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'loomtv-artwork-repository-'));
  t.after(() => {
    database.close();
    fs.rmSync(cacheDirectory, { recursive: true, force: true });
  });
  const fetched: string[] = [];
  const repository = createDatabaseArtworkRepository(database, {
    cacheDirectory,
    fetchArtworkBytes: async (sourceUrl) => {
      fetched.push(sourceUrl);
      const bytes = Buffer.from(`image:${sourceUrl}`);
      return {
        bytes,
        mimeType: 'image/png',
        byteLength: bytes.byteLength,
        contentHash: createHash('sha256').update(bytes).digest('hex'),
      };
    },
  });

  const poster = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/dsAAAAASUVORK5CYII=';
  repository.importCustomArtwork({ movie: { poster, cover: '' } });
  assert.deepEqual(repository.getCustomArtwork('movie'), { poster });
  assert.equal(repository.getCustomArtworkData('movie', 'poster')?.dataUrl, poster);
  assert.equal(repository.getCustomArtworkMap().get('movie')?.get('poster'), poster);
  assert.throws(() => repository.importCustomArtwork({ movie: { cover: 'https://example.com/cover.png' }, bad: { poster: 'javascript:alert(1)' } }));
  assert.deepEqual(repository.getCustomArtwork('movie'), { poster });

  const firstUrl = 'https://image.tmdb.org/first.png';
  const first = await repository.cacheArtworkSource(firstUrl);
  assert.ok(first?.cachePath && fs.existsSync(first.cachePath));
  assert.equal((await repository.cacheArtworkSource(firstUrl))?.cachePath, first?.cachePath);
  assert.deepEqual(fetched, [firstUrl]);

  const secondUrl = 'https://image.tmdb.org/second.png';
  await repository.cacheLibraryArtwork(artworkLibrary(secondUrl));
  assert.equal(repository.getCachedArtwork(firstUrl), null);
  assert.ok(repository.getCachedArtwork(secondUrl)?.cachePath);
  assert.equal(first?.cachePath ? fs.existsSync(first.cachePath) : true, false);
  assert.deepEqual(fetched, [firstUrl, secondUrl]);
});

test('artwork repository reads existing PNG and new JPEG files with their stored hashes and mime types', async (t) => {
  const database = createDatabase();
  const cacheDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'loomtv-artwork-formats-'));
  t.after(() => {
    database.close();
    fs.rmSync(cacheDirectory, { recursive: true, force: true });
  });
  let fetches = 0;
  const repository = createDatabaseArtworkRepository(database, {
    cacheDirectory,
    fetchArtworkBytes: async (sourceUrl) => {
      fetches += 1;
      const bytes = Buffer.from(`sanitized:${sourceUrl}`);
      return { bytes, mimeType: 'image/jpeg', byteLength: bytes.length, contentHash: createHash('sha256').update(bytes).digest('hex') };
    },
  });
  const png = Buffer.from('existing PNG bytes');
  const pngPath = path.join(cacheDirectory, 'existing.png');
  fs.writeFileSync(pngPath, png);
  const pngHash = createHash('sha256').update(png).digest('hex');
  database.prepare('INSERT INTO artwork_cache (source_url, data_url, cache_path, mime_type, byte_length, content_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('https://example.com/old.jpg', '', pngPath, 'image/png', png.length, pngHash, 1);
  const existing = await repository.cacheArtworkSource('https://example.com/old.jpg');
  assert.deepEqual(existing, { cachePath: pngPath, mimeType: 'image/png', byteLength: png.length, contentHash: pngHash });
  assert.equal(fetches, 0);

  const source = 'https://example.com/new.jpg';
  const jpeg = await repository.cacheArtworkSource(source);
  assert.ok(jpeg?.cachePath?.endsWith('.jpg'));
  assert.equal(jpeg?.mimeType, 'image/jpeg');
  assert.deepEqual(repository.getCachedArtwork(source), jpeg);
  assert.equal(fetches, 1);
  assert.equal(jpeg?.contentHash, createHash('sha256').update(fs.readFileSync(jpeg?.cachePath || '')).digest('hex'));
  assert.ok(fs.existsSync(pngPath));
  fs.writeFileSync(jpeg?.cachePath || '', 'corrupted JPEG');
  assert.equal(repository.getCachedArtwork(source), null);
  assert.ok(fs.existsSync(pngPath));
});

test('artwork quota evicts oldest rows across batches and keeps the newest rows once there is room', async (t) => {
  const database = createDatabase();
  const cacheDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'loomtv-artwork-quota-'));
  t.after(() => {
    database.close();
    fs.rmSync(cacheDirectory, { recursive: true, force: true });
  });
  const bytes = Buffer.from('jpeg');
  const repository = createDatabaseArtworkRepository(database, {
    cacheDirectory,
    fetchArtworkBytes: async () => ({
      bytes, mimeType: 'image/jpeg', byteLength: bytes.length, contentHash: createHash('sha256').update(bytes).digest('hex'),
    }),
  });
  const oldestFile = path.join(cacheDirectory, 'oldest.jpg');
  fs.writeFileSync(oldestFile, 'x');
  const recentUrl = 'https://example.com/recent.jpg';
  const incomingUrl = 'https://example.com/incoming.jpg';
  const insert = database.prepare("INSERT INTO artwork_cache (source_url, data_url, cache_path, mime_type, byte_length, updated_at) VALUES (?, '', ?, 'image/jpeg', ?, ?)");
  database.transaction(() => {
    for (let index = 0; index < 40; index += 1) {
      insert.run(`https://example.com/${index}.jpg`, index === 0 ? oldestFile : null, 1, index);
    }
    insert.run(recentUrl, null, 256 * 1024 * 1024 - bytes.length, 40);
  })();

  assert.ok(await repository.cacheArtworkSource(incomingUrl));
  const remaining = database.prepare('SELECT source_url FROM artwork_cache ORDER BY updated_at').pluck().all();
  assert.deepEqual(remaining, [recentUrl, incomingUrl]);
  assert.equal(fs.existsSync(oldestFile), false);
});

test('artwork repository derives resized copies from the cached original and keeps them while the original is in the library', async (t) => {
  const database = createDatabase();
  const cacheDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'loomtv-artwork-resized-'));
  t.after(() => {
    database.close();
    fs.rmSync(cacheDirectory, { recursive: true, force: true });
  });
  const sanitized = (text: string) => {
    const bytes = Buffer.from(text);
    return { bytes, mimeType: 'image/jpeg', byteLength: bytes.byteLength, contentHash: createHash('sha256').update(bytes).digest('hex') };
  };
  const resizes: Array<[string, number]> = [];
  const repository = createDatabaseArtworkRepository(database, {
    cacheDirectory,
    fetchArtworkBytes: async (sourceUrl) => sanitized(`original:${sourceUrl}`),
    resizeArtworkBytes: async (bytes, _mimeType, maxWidth) => {
      resizes.push([bytes.toString(), maxWidth]);
      return bytes.toString().includes('narrow') ? null : sanitized(`${bytes.toString()}@${maxWidth}`);
    },
  });

  const wide = 'https://artworks.thetvdb.com/wide.jpg';
  assert.equal(await repository.cacheResizedArtwork(wide, 780), null, 'nothing to resize before the original is cached');
  const original = await repository.cacheArtworkSource(wide);
  const resized = await repository.cacheResizedArtwork(wide, 780);
  assert.ok(resized?.cachePath && resized.cachePath !== original?.cachePath);
  assert.equal(fs.readFileSync(resized.cachePath, 'utf8'), `original:${wide}@780`);
  assert.deepEqual(repository.getResizedArtwork(wide, 780), resized);
  assert.equal(repository.getResizedArtwork(wide, 300), null);
  assert.deepEqual(repository.getCachedArtwork(wide), original);

  const narrow = 'https://artworks.thetvdb.com/narrow.jpg';
  await repository.cacheArtworkSource(narrow);
  assert.equal(await repository.cacheResizedArtwork(narrow, 780), null);
  assert.equal(await repository.cacheResizedArtwork(narrow, 780), null);
  assert.deepEqual(resizes, [[`original:${wide}`, 780], [`original:${narrow}`, 780]], 'a narrow original is inspected once');

  const tmdbOriginal = 'https://image.tmdb.org/t/p/original/backdrop.jpg';
  const tmdbSmaller = 'https://image.tmdb.org/t/p/w780/backdrop.jpg';
  await repository.cacheArtworkSource(tmdbSmaller);
  await repository.cacheLibraryArtwork([wide, tmdbOriginal]);
  assert.deepEqual(repository.getResizedArtwork(wide, 780), resized, 'a sync keeps the copy of a kept original');
  assert.ok(repository.getCachedArtwork(tmdbSmaller), 'a sync keeps smaller TMDB renditions of a kept original');
  await repository.cacheLibraryArtwork(artworkLibrary('https://artworks.thetvdb.com/other.jpg'));
  assert.equal(repository.getResizedArtwork(wide, 780), null);
  assert.equal(fs.existsSync(resized.cachePath), false, 'the copy is removed with its original');
  assert.equal(repository.getCachedArtwork(tmdbSmaller), null);
});

test('artwork file digests are reused per file version and recomputed after any rewrite', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'loomtv-artwork-digest-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'poster.png');
  const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

  const original = Buffer.from('original poster bytes');
  fs.writeFileSync(filePath, original);
  assert.deepEqual(hashArtworkFile(filePath), { byteLength: original.byteLength, contentHash: sha256(original) });
  assert.deepEqual(hashArtworkFile(filePath), { byteLength: original.byteLength, contentHash: sha256(original) });

  // Same length and a restored mtime still change ctime, so tampering is caught.
  const { mtime } = fs.statSync(filePath);
  const tampered = Buffer.from('tampered poster bytes');
  assert.equal(tampered.byteLength, original.byteLength);
  fs.writeFileSync(filePath, tampered);
  fs.utimesSync(filePath, mtime, mtime);
  assert.deepEqual(hashArtworkFile(filePath), { byteLength: tampered.byteLength, contentHash: sha256(tampered) });
});
