import { useEffect, useMemo, useState } from 'react';
import { Play, X } from 'lucide-react';
import { useLibrary, EpisodeFile, EpisodeMeta, MediaItem, TVShow } from '@/contexts/LibraryContext';
import { desktopApi } from '@/lib/desktopApi';
import type { StoredProgress } from '@/lib/desktopApi';
import { artworkVariant } from '@/lib/artworkVariants';
import { useProgressSnapshot } from '@/lib/progress';
import { useProfiles } from '@/contexts/ProfileContext';
import { episodeCode } from '@/lib/episodeCode';
import {
  cleanEpisodeTitleForDisplay,
  looksLikeGenericEpisodeTitle,
} from '@/lib/episodeTitles';
import { logoSources, uniqueArtworkSources } from '@/lib/artwork';
import { localEpisodeWatchedKey, localWatchedKey } from '@/lib/watched';
import { parseStoredValue } from '@/lib/desktopDecoders';
import { z } from 'zod';

const WATCHED_THRESHOLD = 0.9;
const DISMISSED_CONTINUE_WATCHING_STORAGE_KEY = 'loomtv.dismissedContinueWatching.v1';

type DismissedCandidate = {
  position: number;
  updatedAt: number;
};

type DismissedCandidates = Record<string, DismissedCandidate>;
const dismissedCandidatesSchema = z.record(z.string(), z.object({
  position: z.number().finite(),
  updatedAt: z.number().finite(),
}));

function dismissedCandidatesStorageKey(profileId: string | null | undefined): string {
  return `${DISMISSED_CONTINUE_WATCHING_STORAGE_KEY}:${profileId || 'default'}`;
}

function readDismissedCandidates(profileId: string | null | undefined): DismissedCandidates {
  if (typeof window === 'undefined') return {};
  return parseStoredValue(
    localStorage.getItem(dismissedCandidatesStorageKey(profileId)),
    dismissedCandidatesSchema,
    {},
  );
}

function writeDismissedCandidates(profileId: string | null | undefined, candidates: DismissedCandidates): void {
  if (typeof window === 'undefined') return;
  try {
    const storageKey = dismissedCandidatesStorageKey(profileId);
    if (Object.keys(candidates).length === 0) {
      localStorage.removeItem(storageKey);
      return;
    }
    localStorage.setItem(storageKey, JSON.stringify(candidates));
  } catch {
    // A persistence failure should never prevent playback controls from working.
  }
}

type ContinueCandidate = {
  key: string;
  filePath: string;
  title: string;
  subtitle: string;
  label: string;
  position: number;
  duration: number;
  fraction: number;
  updatedAt: number;
  onPlayArgs: [
    filePath: string,
    title: string,
    subtitles?: MediaItem['subtitles'],
    episodes?: EpisodeMeta[],
    episodeFiles?: EpisodeFile[],
    currentSeason?: number,
    currentEpisode?: number,
    mediaId?: string,
    artwork?: {
      logo?: string;
      logoCandidates?: string[];
      poster?: string;
      posterCandidates?: string[];
      backdrop?: string;
      backdropCandidates?: string[];
      rating?: number;
    },
  ];
};

interface ContinueWatchingBarProps {
  isHidden?: boolean;
  onPlay: (
    filePath: string,
    title: string,
    subtitles?: MediaItem['subtitles'],
    episodes?: EpisodeMeta[],
    episodeFiles?: EpisodeFile[],
    currentSeason?: number,
    currentEpisode?: number,
    mediaId?: string,
    artwork?: ContinueCandidate['onPlayArgs'][8],
    startPosition?: number,
  ) => void;
}

function progressDetails(stored: StoredProgress, durationHint = 0) {
  const position = stored.position ?? 0;
  const storedDuration = stored.duration ?? 0;
  const duration = durationHint > 0 ? durationHint : storedDuration;
  const fraction = position > 0 && duration > 0 ? Math.min(1, Math.max(0, position / duration)) : 0;
  const updatedAt = stored.updatedAt || 0;
  return {
    position,
    duration,
    fraction,
    updatedAt,
    inProgress: position > 10 && duration > 0 && fraction < WATCHED_THRESHOLD,
    watched: Boolean(stored.watched) || fraction >= WATCHED_THRESHOLD,
  };
}

function formatThumbnailTime(position: number, duration: number): string {
  const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const upperBound = safeDuration > 10 ? safeDuration - 5 : safeDuration;
  const safePosition = Number.isFinite(position) && position > 0 ? position : 180;
  const seconds = Math.floor(Math.max(1, upperBound > 0 ? Math.min(safePosition, upperBound) : safePosition));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function cleanEpisodeTitle(filePath: string, season: number, episode: number): string {
  const name = filePath.split(/[\\/]/).pop() || `Episode ${episode}`;
  return name
    .replace(/\.[^.]+$/, '')
    .replace(new RegExp(`[Ss]0*${season}[._ -]*[Ee]0*${episode}`, 'i'), '')
    .replace(new RegExp(`^(episode|ep|e)?\\s*0*${episode}\\b`, 'i'), '')
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || `Episode ${episode}`;
}

function playerEpisodesFor(show: TVShow): EpisodeMeta[] {
  const byKey = new Map<string, EpisodeMeta>();

  (show.episodes || []).forEach((episode) => {
    byKey.set(`${episode.season}:${episode.number}`, episode);
  });

  (show.episodeFiles || []).forEach((file) => {
    const key = `${file.season}:${file.episode}`;
    if (byKey.has(key)) return;
    const fileTitle = !looksLikeGenericEpisodeTitle(file.title, show.title, file.episode) ? file.title : '';
    byKey.set(key, {
      season: file.season,
      number: file.episode,
      title: fileTitle || cleanEpisodeTitle(file.filePath, file.season, file.episode),
      summary: '',
      still: '',
      rating: 0,
      airDate: '',
      localMetadata: file.localMetadata,
    });
  });

  return Array.from(byKey.values()).sort((a, b) => a.season - b.season || a.number - b.number);
}

type PlaybackDetails = Pick<ReturnType<typeof progressDetails>, 'position' | 'duration' | 'fraction' | 'updatedAt'>;

type ContinueSelection = { item: MediaItem; details: PlaybackDetails } & (
  | { kind: 'movie' }
  | { kind: 'resume' | 'next'; episodeFile: EpisodeFile; item: TVShow }
);

function episodeOrder(left: EpisodeFile, right: EpisodeFile): number {
  return left.season - right.season || left.episode - right.episode;
}

function comparePlayback(left: PlaybackDetails, right: PlaybackDetails): number {
  return left.updatedAt - right.updatedAt || left.position - right.position;
}

function findLatestCandidate(
  movies: MediaItem[],
  shows: TVShow[],
  progress: Record<string, StoredProgress>,
  watchedKeys: ReadonlySet<string>,
): ContinueCandidate | null {
  let resume: ContinueSelection | undefined;
  let next: ContinueSelection | undefined;

  for (const movie of movies) {
    const stored = progress[movie.filePath];
    if (!stored || watchedKeys.has(localWatchedKey(movie.id))) continue;
    const details = progressDetails(stored, movie.localMetadata?.durationSeconds);
    if (details.inProgress && (!resume || comparePlayback(details, resume.details) > 0)) {
      resume = { kind: 'movie', item: movie, details };
    }
  }

  for (const show of shows) {
    if (!show.episodeFiles) continue;
    let hasInProgress = false;
    let latestWatchedAt: number | undefined;
    let nextEpisode: EpisodeFile | undefined;
    let showResume: (PlaybackDetails & { episodeFile: EpisodeFile }) | undefined;

    for (const file of show.episodeFiles) {
      const stored = progress[file.filePath];
      const details = stored ? progressDetails(stored, file.localMetadata?.durationSeconds) : undefined;
      const manuallyWatched = watchedKeys.size > 0 && watchedKeys.has(localEpisodeWatchedKey(show.id, file.season, file.episode));

      if (details?.inProgress) {
        // A manually watched episode can still have progress on disk. It
        // suppresses Up next even though it cannot be selected for resume.
        hasInProgress = true;
        if (manuallyWatched) continue;
        const difference = showResume ? comparePlayback(details, showResume) : 1;
        if (difference > 0 || (difference === 0 && showResume && episodeOrder(file, showResume.episodeFile) < 0)) {
          showResume = { ...details, episodeFile: file };
        }
      } else if (details?.watched || manuallyWatched) {
        latestWatchedAt = Math.max(latestWatchedAt ?? 0, details?.updatedAt || 0);
      } else if (!nextEpisode || episodeOrder(file, nextEpisode) < 0) {
        nextEpisode = file;
      }
    }

    if (showResume && (!resume || comparePlayback(showResume, resume.details) > 0)) {
      resume = { kind: 'resume', item: show, details: showResume, episodeFile: showResume.episodeFile };
    }
    if (!hasInProgress && nextEpisode && latestWatchedAt !== undefined
      && (!next || latestWatchedAt > next.details.updatedAt)) {
      next = {
        kind: 'next',
        item: show,
        episodeFile: nextEpisode,
        details: {
          position: 0,
          duration: nextEpisode.localMetadata?.durationSeconds || 0,
          fraction: 0,
          updatedAt: latestWatchedAt,
        },
      };
    }
  }

  const selected = resume ?? next;
  if (!selected) return null;
  const { item, details } = selected;
  const itemLogoSources = logoSources(item);
  const artwork = {
    logo: itemLogoSources[0] || '',
    logoCandidates: itemLogoSources,
    poster: item.poster,
    posterCandidates: uniqueArtworkSources(item.posterCandidates, item.poster),
    backdrop: item.backdrop,
    backdropCandidates: uniqueArtworkSources(item.backdropCandidates, item.backdrop),
    rating: item.rating,
  };
  const { position, duration, fraction, updatedAt } = details;
  const playback = { title: item.title, position, duration, fraction, updatedAt };

  if (selected.kind === 'movie') {
    return {
      ...playback,
      key: `movie:${item.id}`,
      filePath: item.filePath,
      label: 'Continue watching',
      subtitle: '',
      onPlayArgs: [item.filePath, item.title, item.subtitles, undefined, undefined, undefined, undefined, item.id, artwork],
    };
  }

  const { episodeFile, item: show } = selected;
  const { filePath, season, episode } = episodeFile;
  const playerEpisodes = playerEpisodesFor(show);
  const episodeMeta = playerEpisodes.find((meta) => meta.season === season && meta.number === episode);
  const episodeTitle = cleanEpisodeTitleForDisplay(episodeMeta?.title, show.title, season, episode);
  const isNext = selected.kind === 'next';
  return {
    ...playback,
    key: `${show.type}:${show.id}:${isNext ? 'next:' : ''}${season}:${episode}`,
    filePath,
    label: isNext ? 'Up next' : 'Continue watching',
    subtitle: `${episodeCode(season, episode)}${episodeTitle ? ` · ${episodeTitle}` : ''}`,
    onPlayArgs: [
      filePath, show.title, episodeFile.subtitles || show.subtitles, playerEpisodes, show.episodeFiles,
      season, episode, show.id, artwork,
    ],
  };
}

export default function ContinueWatchingBar({ isHidden = false, onPlay }: ContinueWatchingBarProps) {
  const { state } = useLibrary();
  const { activeProfile, watchedKeys } = useProfiles();
  const progress = useProgressSnapshot();
  const activeProfileId = activeProfile?.id ?? null;
  const [dismissedCandidates, setDismissedCandidates] = useState<DismissedCandidates>({});
  const [dismissalsLoadedForProfile, setDismissalsLoadedForProfile] = useState<string | null | undefined>(undefined);
  const [thumbnailUrl, setThumbnailUrl] = useState('');
  const [thumbnailFallbackUrl, setThumbnailFallbackUrl] = useState('');
  const [failedSources, setFailedSources] = useState<string[]>([]);

  const candidate = useMemo(
    () => isHidden ? null : findLatestCandidate(
      state.movies,
      [...state.tvShows, ...state.animeShows],
      progress,
      watchedKeys,
    ),
    [isHidden, progress, state.animeShows, state.movies, state.tvShows, watchedKeys],
  );

  useEffect(() => {
    setDismissedCandidates(readDismissedCandidates(activeProfileId));
    setDismissalsLoadedForProfile(activeProfileId);
  }, [activeProfileId]);

  const dismissedCandidate = candidate ? dismissedCandidates[candidate.key] : undefined;

  useEffect(() => {
    if (!candidate || !dismissedCandidate) return;
    // Dismissing the bar should remain a dismissal. A metadata/progress sync
    // can update the timestamp without the viewer actually resuming playback.
    const hasNewPlayback = candidate.updatedAt > dismissedCandidate.updatedAt
      && candidate.position > dismissedCandidate.position + 1;
    if (hasNewPlayback || candidate.fraction <= 0 || candidate.fraction >= WATCHED_THRESHOLD) {
      setDismissedCandidates((previous) => {
        const remaining = { ...previous };
        delete remaining[candidate.key];
        writeDismissedCandidates(activeProfileId, remaining);
        return remaining;
      });
    }
  }, [activeProfileId, candidate, dismissedCandidate]);

  const thumbnailPath = candidate?.filePath;
  const thumbnailTime = candidate ? formatThumbnailTime(candidate.position, candidate.duration) : '';
  useEffect(() => {
    let cancelled = false;
    setThumbnailUrl('');
    setThumbnailFallbackUrl('');
    setFailedSources([]);

    if (thumbnailPath === undefined) return () => {
      cancelled = true;
    };

    void desktopApi.getThumbnail(thumbnailPath, thumbnailTime)
      .then(({ url }) => {
        if (!cancelled) setThumbnailUrl(url);
      })
      .catch(() => {
        if (!cancelled) setThumbnailUrl('');
      });

    if (thumbnailTime !== '00:03:00') void desktopApi.getThumbnail(thumbnailPath, '00:03:00')
      .then(({ url }) => {
        if (!cancelled) setThumbnailFallbackUrl(url);
      })
      .catch(() => {
        if (!cancelled) setThumbnailFallbackUrl('');
      });

    return () => {
      cancelled = true;
    };
  }, [thumbnailPath, thumbnailTime]);

  if (dismissalsLoadedForProfile !== activeProfileId || isHidden || !candidate || dismissedCandidate) return null;

  const playCandidate = () => onPlay(...candidate.onPlayArgs, candidate.position);
  const artwork = candidate.onPlayArgs[8];
  const thumbnailSources = [thumbnailUrl, thumbnailFallbackUrl, artwork?.backdrop || '', artwork?.poster || '']
    .filter((source) => source && !failedSources.includes(source));
  const thumbnailSrc = thumbnailSources[0] || '';
  const metaLine = candidate.subtitle;
  const fractionPercent = Math.min(100, Math.max(0, candidate.fraction * 100));

  return (
    <div className="loom-continue-watching-shell pointer-events-none fixed bottom-0 left-48 right-0 z-40 px-5 pb-4">
      <div className="loom-continue-watching group pointer-events-auto relative mx-auto max-w-[var(--loom-frame-max-width)] overflow-hidden rounded-xl bg-[var(--loom-panel)] shadow-[0_14px_42px_rgba(0,0,0,0.42)] backdrop-blur-md">
        {artwork?.backdrop ? (
          <img
            // Painted blurred, at 20% opacity, behind a gradient. A w1280
            // rendition costs 3.7MB of decoded RGBA here and is permanently
            // resident because this bar is fixed. w300 is indistinguishable
            // once blurred.
            src={artworkVariant(artwork.backdrop, 'w300')}
            alt=""
            aria-hidden
            loading="lazy"
            decoding="async"
            className="pointer-events-none absolute inset-0 h-full w-full scale-105 object-cover object-[center_25%] opacity-20 blur-[2px]"
          />
        ) : null}
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 bg-gradient-to-r from-[var(--loom-panel)] via-[var(--loom-panel)]/80 to-[var(--loom-panel)]/40"
        />
        <button
          type="button"
          onClick={playCandidate}
          className="relative flex w-full items-center gap-[19px] pr-[14px] text-left transition-colors hover:bg-[color-mix(in_srgb,var(--loom-text)_4%,transparent)]"
        >
          <span className="relative h-[93px] w-[165px] shrink-0 overflow-hidden bg-[var(--loom-surface-3)]">
            {thumbnailSrc ? (
              <img
                src={thumbnailSrc}
                alt=""
                loading="lazy"
                decoding="async"
                className="h-full w-full object-cover"
                onError={() => setFailedSources((previous) => [...previous, thumbnailSrc])}
              />
            ) : (
              <span className="flex h-full w-full items-center justify-center text-[10px] text-[var(--loom-faint)]">Loom</span>
            )}
            <span className="absolute inset-0 grid place-items-center bg-transparent transition-colors group-hover:bg-black/15">
              <Play className="h-8 w-8 fill-current text-white drop-shadow-[0_2px_8px_rgba(0,0,0,0.6)] transition-transform duration-200 group-hover:scale-110" />
            </span>
          </span>
          <span className="min-w-0 flex-1 py-[14px] leading-tight">
            <span className="block truncate text-[21px] font-semibold text-[var(--loom-text)]">{candidate.title}</span>
            {metaLine ? (
              <span className="mt-1.5 block truncate text-base text-[var(--loom-muted)]">{metaLine}</span>
            ) : null}
          </span>
          <span
            role="button"
            tabIndex={0}
            onClick={(event) => {
              event.stopPropagation();
              setDismissedCandidates((previous) => {
                const next = {
                  ...previous,
                  [candidate.key]: {
                    position: candidate.position,
                    updatedAt: candidate.updatedAt,
                  },
                };
                writeDismissedCandidates(activeProfileId, next);
                return next;
              });
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              event.stopPropagation();
              setDismissedCandidates((previous) => {
                const next = {
                  ...previous,
                  [candidate.key]: {
                    position: candidate.position,
                    updatedAt: candidate.updatedAt,
                  },
                };
                writeDismissedCandidates(activeProfileId, next);
                return next;
              });
            }}
            className="grid h-[37px] w-[37px] shrink-0 place-items-center rounded-lg text-[var(--loom-muted)] opacity-70 transition-all hover:bg-[var(--loom-surface-3)] hover:text-[var(--loom-text)] hover:opacity-100"
            aria-label="Hide continue watching"
          >
            <X className="h-[19px] w-[19px]" />
          </span>
        </button>
        {fractionPercent > 0 ? (
          <span aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-[6px] bg-[color-mix(in_srgb,var(--loom-text)_10%,transparent)]">
            <span
              className="block h-full bg-[var(--loom-accent)]/60"
              style={{ width: `${fractionPercent}%` }}
            />
          </span>
        ) : null}
      </div>
    </div>
  );
}
