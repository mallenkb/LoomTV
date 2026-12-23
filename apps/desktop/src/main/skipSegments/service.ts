import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  deleteManualSegmentCandidate,
  getManualSegmentCandidates,
  getSegmentCandidates,
  getSegmentSourceCache,
  replaceSegmentCandidatesForSource,
  saveManualSegmentCandidate,
  saveSegmentSourceCache,
  undoManualSegmentCandidate,
} from '../database.ts';
import type { MetadataProviderIds } from '../mediaTags';
import type { EpisodeFile, MediaItem } from '../metadata/types';
import type { ProbeMediaFileResult } from '../mediaProbeFile';
import { chapterType, normalizeSegment, resolveCandidates, segmentRevision } from './normalize.ts';
import { mediaFileRevision } from './fileIdentity.ts';
import {
  aniSkipLookupKey,
  fetchAniSkipSegments,
  fetchSkipDBSegments,
  fetchTheIntroDbSegments,
  skipDbLookupKey,
  theIntroDbLookupKey,
  type ProviderLookupResult,
} from './providers.ts';
import type {
  ManualMediaSegmentInput,
  MediaSegment,
  MediaSegmentCandidate,
  MediaSegmentRequest,
  MediaSegmentResponse,
  MediaSegmentSource,
  NormalizedSegmentInput,
  ProviderCacheEntry,
} from './types';
import type { SkipAnalysisSettings } from '../../shared/desktopProtocol.ts';

type LibraryLike = {
  movies?: MediaItem[];
  tvShows?: MediaItem[];
  animeShows?: MediaItem[];
};

type SegmentContext = {
  item: MediaItem;
  episodeFile: EpisodeFile;
  mediaId: string;
  season: number;
  episode: number;
  filePath: string;
  fileRevision: string;
  durationMs: number;
  providerIds: MetadataProviderIds;
  probe: ProbeMediaFileResult;
};

const POSITIVE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 12 * 60 * 60 * 1000;
const STALE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const RELEASE_HASH_BYTES = 64 * 1024;

const inFlight = new Map<string, Promise<ProviderLookupResult>>();
const providerQueues: Record<ProviderCacheEntry['provider'], Promise<void>> = {
  theintrodb: Promise.resolve(),
  aniskip: Promise.resolve(),
  skipdb: Promise.resolve(),
};
const providerBlockedUntil: Record<ProviderCacheEntry['provider'], number> = {
  theintrodb: 0,
  aniskip: 0,
  skipdb: 0,
};

function skipDbEnabled(deps: { loadSettings?: () => { skipAnalysis?: SkipAnalysisSettings } }): boolean {
  try {
    return deps.loadSettings?.().skipAnalysis?.experimentalProviders?.skipdb === true;
  } catch {
    return false;
  }
}

function hashId(...values: Array<string | number | null | undefined>): string {
  return createHash('sha256').update(values.map((value) => String(value ?? '')).join('|')).digest('hex').slice(0, 24);
}

function defaultAudioTrack(item: EpisodeFile): number {
  const audio = item.localMetadata?.tracks?.find((track) => track.type === 'audio' && track.default)
    || item.localMetadata?.tracks?.find((track) => track.type === 'audio');
  return audio?.index ?? 0;
}

function defaultAudioLanguage(item: EpisodeFile): string {
  const audio = item.localMetadata?.tracks?.find((track) => track.type === 'audio' && track.default)
    || item.localMetadata?.tracks?.find((track) => track.type === 'audio');
  return audio?.language || 'und';
}

;

function releaseKey(filePath: string, durationMs: number, audioTrack: number, audioLanguage: string): string {
  const stats = fs.statSync(filePath);
  const length = Math.min(RELEASE_HASH_BYTES, stats.size);
  const first = Buffer.alloc(length);
  const last = Buffer.alloc(length);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, first, 0, length, 0);
    fs.readSync(fd, last, 0, length, Math.max(0, stats.size - length));
  } finally {
    fs.closeSync(fd);
  }
  return createHash('sha256')
    .update(String(stats.size))
    .update(String(Math.round(durationMs)))
    .update(String(audioTrack))
    .update(audioLanguage)
    .update(first)
    .update(last)
    .digest('hex');
}

function durationBucket(durationMs: number): number {
  return Math.max(1, Math.round(durationMs / 5000));
}

function providerIdsForSeason(ids: MetadataProviderIds | undefined, season: number): MetadataProviderIds {
  // AniSkip is keyed to one MAL entry per cour. The show-level MAL id describes
  // season 1, so it must never stand in for an unmapped later season — that
  // returns season-1 timestamps that pass the duration filter yet sit at the
  // wrong offsets. Prefer no marker to a plausible but wrong cour.
  const malId = ids?.malIdBySeason?.[String(season)] || (season === 1 ? ids?.malId : undefined);
  const seasonIds = { ...(ids || {}) };
  delete seasonIds.malId;
  return { ...seasonIds, ...(malId ? { malId } : {}) };
}

function findItem(library: LibraryLike, mediaId: string): MediaItem | null {
  return [...(library.tvShows || []), ...(library.animeShows || []), ...(library.movies || [])]
    .find((item) => item.id === mediaId) || null;
}

function makeCandidate(
  context: SegmentContext,
  segment: NormalizedSegmentInput,
  options: { releaseKey?: string; expiresAt?: number; status?: MediaSegmentCandidate['status'] } = {},
): MediaSegmentCandidate {
  const now = new Date().toISOString();
  return {
    id: hashId(context.fileRevision, segment.source, segment.type, segment.startMs, segment.endMs),
    mediaId: context.mediaId,
    season: context.season,
    episode: context.episode,
    filePath: context.filePath,
    fileRevision: context.fileRevision,
    releaseKey: options.releaseKey,
    type: segment.type,
    startMs: segment.startMs,
    endMs: segment.endMs,
    confidence: segment.confidence,
    source: segment.source,
    status: options.status || 'active',
    mediaDurationMs: context.durationMs,
    updatedAt: now,
    expiresAt: options.expiresAt,
  };
}

async function queuedLookup(
  provider: ProviderCacheEntry['provider'],
  key: string,
  run: () => Promise<ProviderLookupResult>,
): Promise<ProviderLookupResult> {
  const flightKey = `${provider}:${key}`;
  const existing = inFlight.get(flightKey);
  if (existing) return existing;

  let releaseQueue: () => void = () => undefined;
  const previous = providerQueues[provider];
  providerQueues[provider] = new Promise<void>((resolve) => { releaseQueue = resolve; });
  const promise = (async () => {
    await previous.catch(() => undefined);
    const wait = providerBlockedUntil[provider] - Date.now();
    if (wait > 0) return { kind: 'retry', retryAfterMs: wait } as ProviderLookupResult;
    const result = await run();
    if (result.kind === 'retry' && result.retryAfterMs) {
      providerBlockedUntil[provider] = Date.now() + result.retryAfterMs;
    }
    return result;
  })().finally(() => {
    releaseQueue();
    inFlight.delete(flightKey);
  });
  inFlight.set(flightKey, promise);
  return promise;
}

export function createSkipSegmentService(deps: {
  loadLibrary: () => LibraryLike;
  probeMediaFile: (filePath: string) => Promise<ProbeMediaFileResult>;
  loadSettings?: () => { skipAnalysis?: SkipAnalysisSettings };
}) {
  let warmGeneration = 0;

  function policyFor(context: SegmentContext): {
    excluded: boolean;
    mode: 'full' | 'chapter-only' | 'providers-only';
    enabledTypes?: SkipAnalysisSettings['enabledTypes'];
    durationLimits?: SkipAnalysisSettings['durationLimits'];
    suppressIntro: boolean;
  } {
    const settings = deps.loadSettings?.().skipAnalysis;
    if (!settings) return { excluded: false, mode: 'full', suppressIntro: false };
    const resolvedPath = path.resolve(context.filePath);
    const excluded = (context.item.type !== 'movie' && context.season === 0 && !settings.analyzeSpecials)
      || (context.item.type === 'movie' ? settings.exclusions.movieIds : settings.exclusions.seriesIds).includes(context.mediaId)
      || settings.exclusions.seasons.includes(`${context.mediaId}:${context.season}`)
      || settings.exclusions.paths.some((entry) => resolvedPath === path.resolve(entry) || resolvedPath.startsWith(`${path.resolve(entry)}${path.sep}`));
    return {
      excluded,
      mode: settings.seasonOverrides[`${context.mediaId}:${context.season}`] || 'full',
      enabledTypes: settings.enabledTypes,
      durationLimits: settings.durationLimits,
      suppressIntro: settings.suppressFirstEpisodeIntro && context.episode === 1,
    };
  }

  function policyPermits(
    context: SegmentContext,
    policy: ReturnType<typeof policyFor>,
    segment: Pick<NormalizedSegmentInput, 'type' | 'startMs' | 'endMs'>,
  ): boolean {
    if (policy.enabledTypes?.[segment.type] === false || (segment.type === 'intro' && policy.suppressIntro)) return false;
    const limits = context.item.type === 'movie' && segment.type === 'credits'
      ? policy.durationLimits?.movieCredits
      : policy.durationLimits?.[segment.type];
    if (!limits) return true;
    const durationMs = (segment.endMs ?? context.durationMs) - segment.startMs;
    return durationMs >= limits.minSeconds * 1000 && durationMs <= limits.maxSeconds * 1000;
  }

  async function contextFor(request: MediaSegmentRequest, expectedPath?: string): Promise<SegmentContext | null> {
    const item = findItem(deps.loadLibrary(), String(request.mediaId || ''));
    if (!item) return null;
    if (item.type === 'movie') {
      if (!item.filePath || (expectedPath && path.resolve(item.filePath) !== path.resolve(expectedPath)) || !fs.existsSync(item.filePath)) return null;
      const episodeFile: EpisodeFile = {
        season: 0,
        episode: 0,
        filePath: item.filePath,
        subtitles: item.subtitles,
        localMetadata: item.localMetadata,
      };
      const probe = item.localMetadata
        ? { localMetadata: item.localMetadata }
        : await deps.probeMediaFile(item.filePath);
      const durationSeconds = item.localMetadata?.durationSeconds || probe.localMetadata?.durationSeconds || 0;
      if (!durationSeconds) return null;
      const durationMs = Math.round(durationSeconds * 1000);
      const audioTrack = defaultAudioTrack(episodeFile);
      return {
        item,
        episodeFile,
        mediaId: item.id,
        season: 0,
        episode: 0,
        filePath: item.filePath,
        fileRevision: mediaFileRevision(item.filePath, durationMs, audioTrack, item.localMetadata),
        durationMs,
        providerIds: item.providerIds || {},
        probe,
      };
    }
    const sorted = (item.episodeFiles || []).slice().sort((a, b) => a.season - b.season || a.episode - b.episode);
    const episodeFile = sorted.find((file) =>
      (request.season === undefined || file.season === Number(request.season))
      && (request.episode === undefined || file.episode === Number(request.episode)),
    );
    if (!episodeFile || (expectedPath && path.resolve(episodeFile.filePath) !== path.resolve(expectedPath)) || !fs.existsSync(episodeFile.filePath)) return null;
    const probe = episodeFile.localMetadata
      ? { localMetadata: episodeFile.localMetadata }
      : await deps.probeMediaFile(episodeFile.filePath);
    const durationSeconds = episodeFile.localMetadata?.durationSeconds || probe.localMetadata?.durationSeconds || 0;
    if (!durationSeconds) return null;
    const durationMs = Math.round(durationSeconds * 1000);
    const audioTrack = defaultAudioTrack(episodeFile);
    return {
      item,
      episodeFile,
      mediaId: item.id,
      season: episodeFile.season,
      episode: episodeFile.episode,
      filePath: episodeFile.filePath,
      fileRevision: mediaFileRevision(episodeFile.filePath, durationMs, audioTrack, episodeFile.localMetadata),
      durationMs,
      providerIds: providerIdsForSeason(item.providerIds, episodeFile.season),
      probe,
    };
  }

  function syncChapters(context: SegmentContext): void {
    const policy = policyFor(context);
    const enabledTypes = policy.enabledTypes;
    const candidates = (context.probe.localMetadata?.chapters || []).flatMap((chapter) => {
      const type = chapterType(chapter.title);
      if (!type || enabledTypes?.[type] === false || !policyPermits(context, policy, {
        type, startMs: chapter.startMs, endMs: chapter.endMs,
      })) return [];
      const normalized = normalizeSegment({
        type,
        startMs: chapter.startMs,
        endMs: chapter.endMs,
        source: 'chapter',
        confidence: 0.98,
      }, context.durationMs);
      return normalized ? [makeCandidate(context, normalized)] : [];
    });
    replaceSegmentCandidatesForSource(context.fileRevision, 'chapter', candidates);
  }

  function segmentCandidatesForContext(context: SegmentContext): MediaSegmentCandidate[] {
    const current = getSegmentCandidates(context.fileRevision);
    if (current.some((candidate) => candidate.source === 'manual')) return current;
    const currentReleaseKey = releaseKey(
      context.filePath,
      context.durationMs,
      defaultAudioTrack(context.episodeFile),
      defaultAudioLanguage(context.episodeFile),
    );
    const compatibleManual = getManualSegmentCandidates(context.mediaId, context.season, context.episode)
      .filter((candidate) => candidate.releaseKey === currentReleaseKey)
      .map((candidate) => ({ ...candidate, fileRevision: context.fileRevision, filePath: context.filePath }));
    return [...current, ...compatibleManual];
  }

  function resolvedSegmentsForContext(context: SegmentContext): MediaSegment[] {
    return resolveCandidates(segmentCandidatesForContext(context));
  }

  async function readManualMarkers(request: MediaSegmentRequest, expectedPath: string) {
    const context = await contextFor(request, expectedPath);
    if (!context) return [];
    return resolveCandidates(segmentCandidatesForContext(context).filter((candidate) => candidate.source === 'manual'))
      .flatMap(({ type: kind, startMs, endMs }) => {
        const end = Math.min(endMs ?? context.durationMs, context.durationMs);
        return Number.isSafeInteger(startMs) && Number.isSafeInteger(end) && startMs >= 0 && startMs < end
          ? [{ kind, startMs, endMs: end }]
          : [];
      }).slice(0, 128);
  }

  function applyProviderSegments(
    context: SegmentContext,
    source: Extract<MediaSegmentSource, 'theintrodb' | 'aniskip' | 'skipdb'>,
    segments: NormalizedSegmentInput[],
  ): MediaSegment[] {
    const policy = policyFor(context);
    const enabledTypes = policy.enabledTypes;
    const permitted = (segment: Pick<NormalizedSegmentInput, 'type' | 'startMs' | 'endMs'>) =>
      enabledTypes?.[segment.type] !== false && policyPermits(context, policy, segment);
    const fresh = segments.filter(permitted).map((segment) => {
      const candidate = makeCandidate(context, segment);
      // SkipDB markers are unverified provider timestamps: record source
      // skipdb with status active and fileVerified false in analysisMetadata.
      if (source === 'skipdb') {
        return {
          ...candidate,
          status: 'active' as const,
          analysisMetadata: {
            ...(candidate.analysisMetadata || {}),
            fileVerified: false,
          } as unknown as MediaSegmentCandidate['analysisMetadata'],
        };
      }
      return candidate;
    });
    const refreshedTypes = new Set(fresh.map((segment) => segment.type));
    const lastKnown = getSegmentCandidates(context.fileRevision)
      .filter((candidate) => candidate.source === source
        && permitted(candidate)
        && !(source === 'aniskip' && candidate.type === 'credits')
        && !refreshedTypes.has(candidate.type))
      .map((candidate) => ({ ...candidate, expiresAt: undefined }));

    // Provider responses can occasionally be partial. Replace the types they
    // returned, but retain a previously verified timestamp for omitted types.
    // The file revision remains the invalidation boundary for these markers.
    return replaceSegmentCandidatesForSource(
      context.fileRevision,
      source,
      [...lastKnown, ...fresh],
    );
  }

  async function providerSegments(
    context: SegmentContext,
    provider: ProviderCacheEntry['provider'],
    waitForRefresh = false,
  ): Promise<{ segments: MediaSegment[]; kind: ProviderLookupResult['kind'] }> {
    const lookupKey = provider === 'aniskip'
      ? aniSkipLookupKey(context.providerIds.malId, context.episode)
      : provider === 'skipdb'
        ? (context.item.type === 'movie'
          ? skipDbLookupKey(context.providerIds)
          : skipDbLookupKey(context.providerIds, context.season, context.episode))
        : context.item.type === 'movie'
          ? theIntroDbLookupKey(context.providerIds)
          : theIntroDbLookupKey(context.providerIds, context.season, context.episode);
    if (!lookupKey) return { segments: resolvedSegmentsForContext(context), kind: 'empty' };
    const bucket = durationBucket(context.durationMs);
    const cached = getSegmentSourceCache(provider, lookupKey, bucket);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      if (cached.status === 'success') applyProviderSegments(context, provider, cached.segments);
      return {
        segments: resolvedSegmentsForContext(context),
        kind: cached.status === 'success' ? 'success' : 'empty',
      };
    }
    if (cached?.status === 'success' && cached.staleUntil > now) {
      applyProviderSegments(context, provider, cached.segments);
      void refreshProvider(context, provider, lookupKey, bucket);
      return { segments: resolvedSegmentsForContext(context), kind: 'success' };
    }
    if (waitForRefresh) {
      const result = await refreshProvider(context, provider, lookupKey, bucket);
      return { segments: resolvedSegmentsForContext(context), kind: result.kind };
    }
    void refreshProvider(context, provider, lookupKey, bucket).catch((error) => {
      console.warn(`[skip-segments] ${provider} refresh failed:`, error);
    });
    return { segments: resolvedSegmentsForContext(context), kind: cached?.status || 'retry' };
  }

  async function refreshProvider(
    context: SegmentContext,
    provider: ProviderCacheEntry['provider'],
    lookupKey: string,
    bucket: number,
  ): Promise<ProviderLookupResult> {
    const result = await queuedLookup(provider, `${lookupKey}:${bucket}`, () => {
      if (provider === 'aniskip') {
        return fetchAniSkipSegments({
          malId: context.providerIds.malId,
          episode: context.episode,
          durationMs: context.durationMs,
        });
      }
      if (provider === 'skipdb') {
        return fetchSkipDBSegments({
          ids: context.providerIds,
          ...(context.item.type === 'movie' ? {} : { season: context.season, episode: context.episode }),
          durationMs: context.durationMs,
        });
      }
      return fetchTheIntroDbSegments({
        ids: context.providerIds,
        ...(context.item.type === 'movie' ? {} : { season: context.season, episode: context.episode }),
        durationMs: context.durationMs,
      });
    });
    if (result.kind !== 'success' && result.kind !== 'empty') return result;
    const now = Date.now();
    const expiresAt = now + (result.kind === 'success' ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS);
    const staleUntil = result.kind === 'success' ? now + STALE_TTL_MS : expiresAt;
    saveSegmentSourceCache({
      provider,
      lookupKey,
      durationBucket: bucket,
      status: result.kind,
      segments: result.segments,
      fetchedAt: now,
      expiresAt,
      staleUntil,
    });
    // An empty refresh is not strong enough evidence to erase a timestamp that
    // already worked for this exact file. A later successful response can still
    // replace it, and a changed file naturally receives a new file revision.
    if (result.kind === 'success') applyProviderSegments(context, provider, result.segments);
    return result;
  }

  async function resolveSegments(
    request: MediaSegmentRequest,
    prefetchAdjacent: boolean,
    waitForProvider = false,
  ): Promise<MediaSegmentResponse> {
    const context = await contextFor(request);
    if (!context) return { segments: [], revision: segmentRevision([]) };
    const policy = policyFor(context);
    if (policy.excluded) {
      for (const source of ['chapter', 'aniskip', 'theintrodb', 'skipdb', 'chromaprint'] as const) {
        replaceSegmentCandidatesForSource(context.fileRevision, source, []);
      }
      const segments = resolvedSegmentsForContext(context);
      return { segments, revision: segmentRevision(segments) };
    }
    if (policy.mode === 'providers-only') replaceSegmentCandidatesForSource(context.fileRevision, 'chapter', []);
    else syncChapters(context);
    const localCandidates = getSegmentCandidates(context.fileRevision)
      .filter((candidate) => candidate.source === 'chromaprint');
    const permittedLocalCandidates = localCandidates.filter((candidate) => policyPermits(context, policy, candidate));
    if (permittedLocalCandidates.length !== localCandidates.length) {
      replaceSegmentCandidatesForSource(context.fileRevision, 'chromaprint', permittedLocalCandidates);
    }
    if (policy.mode !== 'full') replaceSegmentCandidatesForSource(context.fileRevision, 'chromaprint', []);
    if (policy.mode === 'chapter-only') {
      replaceSegmentCandidatesForSource(context.fileRevision, 'aniskip', []);
      replaceSegmentCandidatesForSource(context.fileRevision, 'theintrodb', []);
      replaceSegmentCandidatesForSource(context.fileRevision, 'skipdb', []);
      const segments = resolvedSegmentsForContext(context);
      return { segments, revision: segmentRevision(segments) };
    }
    // Merge per type with incumbents winning ties: after SkipDB applies, drop
    // its candidates for types already covered by higher-priority providers so
    // partial results fill only missing enabled types.
    function pruneSkipDbTies(activeContext: SegmentContext, winningSources: MediaSegmentSource[]): void {
      const all = getSegmentCandidates(activeContext.fileRevision);
      const winningTypes = new Set(
        all.filter((candidate) => winningSources.includes(candidate.source) && candidate.status === 'active')
          .map((candidate) => candidate.type),
      );
      if (!winningTypes.size) return;
      const skipCandidates = all.filter((candidate) => candidate.source === 'skipdb');
      const filtered = skipCandidates.filter((candidate) => !winningTypes.has(candidate.type));
      if (filtered.length !== skipCandidates.length) {
        replaceSegmentCandidatesForSource(activeContext.fileRevision, 'skipdb', filtered);
      }
    }
    const useSkipDb = skipDbEnabled(deps);
    let segments: MediaSegment[];
    if (context.item.type === 'anime') {
      // AniSkip supplies anime openings/endings while TheIntroDB supplies
      // independently timestamped intros, recaps, credits, and previews. Load
      // both so an Ending is never used as a substitute for production credits.
      // SkipDB is an opt-in fallback for missing enabled types.
      await Promise.all([
        providerSegments(context, 'aniskip', waitForProvider),
        providerSegments(context, 'theintrodb', waitForProvider),
      ]);
      segments = resolvedSegmentsForContext(context);
      if (useSkipDb) {
        // Partial results still trigger the next provider for missing enabled
        // types, not only empty responses. Transport errors and 429s fall
        // through with existing cooldown behavior via queuedLookup.
        await providerSegments(context, 'skipdb', waitForProvider);
        pruneSkipDbTies(context, ['aniskip', 'theintrodb']);
        segments = resolvedSegmentsForContext(context);
      }
    } else if (context.item.type === 'movie') {
      // Movies query the TheIntroDB movie path plus the SkipDB movie path with
      // season and episode omitted when the flag is on.
      segments = (await providerSegments(context, 'theintrodb', waitForProvider)).segments;
      if (useSkipDb) {
        await providerSegments(context, 'skipdb', waitForProvider);
        pruneSkipDbTies(context, ['theintrodb']);
        segments = resolvedSegmentsForContext(context);
      }
    } else {
      // TV episodes query TheIntroDB plus SkipDB when the flag is on, merged
      // per type with TheIntroDB winning ties.
      segments = (await providerSegments(context, 'theintrodb', waitForProvider)).segments;
      if (useSkipDb) {
        await providerSegments(context, 'skipdb', waitForProvider);
        pruneSkipDbTies(context, ['theintrodb']);
        segments = resolvedSegmentsForContext(context);
      }
    }
    if (prefetchAdjacent) {
      const ordered = (context.item.episodeFiles || []).slice().sort((a, b) => a.season - b.season || a.episode - b.episode);
      const currentIndex = ordered.findIndex((file) => file.filePath === context.filePath);
      const upcoming = currentIndex >= 0 ? ordered.slice(currentIndex + 1, currentIndex + 3) : [];
      upcoming.forEach((file, index) => {
        const timer = setTimeout(() => {
          void resolveSegments({ mediaId: context.mediaId, season: file.season, episode: file.episode }, false)
            .catch(() => undefined);
        }, 100 + index * 150);
        timer.unref?.();
      });
    }
    return { segments, revision: segmentRevision(segments) };
  }

  // Active playback waits for the bounded provider lookup so the response that
  // reaches the player already contains timestamps committed to SQLite.
  const getSegments = (request: MediaSegmentRequest) => resolveSegments(request, true, true);

  function warmLibrary(library: LibraryLike = deps.loadLibrary()): void {
    const generation = ++warmGeneration;
    const requests: MediaSegmentRequest[] = [
      ...(library.movies || []).map((item) => ({ mediaId: item.id })),
      ...[...(library.tvShows || []), ...(library.animeShows || [])].flatMap((item) =>
        (item.episodeFiles || []).map((file) => ({ mediaId: item.id, season: file.season, episode: file.episode }))),
    ];
    const timer = setTimeout(() => {
      void (async () => {
        for (const request of requests) {
          if (generation !== warmGeneration) return;
          await resolveSegments(request, false, true).catch(() => undefined);
          await new Promise<void>((resolve) => {
            const pause = setTimeout(resolve, 100);
            pause.unref?.();
          });
        }
      })();
    }, 250);
    timer.unref?.();
  }

  async function saveManualSegment(input: ManualMediaSegmentInput): Promise<MediaSegmentResponse> {
    const context = await contextFor(input);
    if (!context) throw new Error('That media file is unavailable.');
    const normalized = normalizeSegment({
      type: input.type,
      startMs: input.startMs,
      endMs: input.endMs,
      source: 'manual',
      confidence: 1,
    }, context.durationMs);
    if (!normalized) throw new Error('The manual marker timestamps are invalid.');
    const generatedCandidate = makeCandidate(context, normalized, {
      releaseKey: releaseKey(
        context.filePath,
        context.durationMs,
        defaultAudioTrack(context.episodeFile),
        defaultAudioLanguage(context.episodeFile),
      ),
    });
    const candidate = input.candidateId ? { ...generatedCandidate, id: input.candidateId } : generatedCandidate;
    const segments = saveManualSegmentCandidate(candidate, input.candidateId);
    return { segments, revision: segmentRevision(segments) };
  }

  async function deleteManualSegment(input: MediaSegmentRequest & { candidateId?: string; type: ManualMediaSegmentInput['type'] }): Promise<MediaSegmentResponse> {
    const context = await contextFor(input);
    if (!context) throw new Error('That episode file is unavailable.');
    deleteManualSegmentCandidate(context.fileRevision, input.type, input.candidateId);
    const segments = resolvedSegmentsForContext(context);
    return { segments, revision: segmentRevision(segments) };
  }

  async function undoManualSegment(input: MediaSegmentRequest & { candidateId?: string; type: ManualMediaSegmentInput['type'] }): Promise<MediaSegmentResponse> {
    const context = await contextFor(input);
    if (!context) throw new Error('That episode file is unavailable.');
    const segments = undoManualSegmentCandidate(context.fileRevision, input.type, input.candidateId);
    return { segments, revision: segmentRevision(segments) };
  }

  return { getSegments, warmLibrary, readManualMarkers, saveManualSegment, deleteManualSegment, undoManualSegment };
}
