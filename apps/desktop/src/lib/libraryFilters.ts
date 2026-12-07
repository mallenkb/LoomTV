import type { MediaItem, TVShow } from '@/contexts/LibraryContext';
import type { StoredProgress } from '@/lib/desktopApi';

export type LibraryFilter = 'all' | 'my-list' | 'favorites' | 'in-progress' | 'unwatched' | 'watched' | 'missing-metadata' | 'missing-artwork';

export interface LibraryFilterOption {
  id: LibraryFilter;
  label: string;
}

export interface LibraryListEntryLike {
  mediaId: string;
  kind: string;
}

export interface LibraryListState {
  myListIds: ReadonlySet<string>;
  favoriteIds: ReadonlySet<string>;
}

export const CONTINUE_WATCHING_LIMIT = 5;

export const primaryLibraryFilterOptions: LibraryFilterOption[] = [
  { id: 'all', label: 'All' },
  { id: 'in-progress', label: 'In Progress' },
  { id: 'unwatched', label: 'Unwatched' },
  { id: 'watched', label: 'Watched' },
];

export const personalLibraryFilterOptions: LibraryFilterOption[] = [
  { id: 'my-list', label: 'My List' },
  { id: 'favorites', label: 'Favorites' },
];

export const issueLibraryFilterOptions: LibraryFilterOption[] = [
  { id: 'missing-metadata', label: 'Missing Metadata' },
  { id: 'missing-artwork', label: 'Missing Artwork' },
];

export const libraryFilterOptions: LibraryFilterOption[] = [
  ...primaryLibraryFilterOptions,
  ...personalLibraryFilterOptions,
  ...issueLibraryFilterOptions,
];

export function createLibraryListState(entries: readonly LibraryListEntryLike[]): LibraryListState {
  const myListIds = new Set<string>();
  const favoriteIds = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === 'watchlist' || entry.kind === 'favorite') myListIds.add(entry.mediaId);
    if (entry.kind === 'favorite') favoriteIds.add(entry.mediaId);
  }
  return { myListIds, favoriteIds };
}

const WATCHED_THRESHOLD = 0.9;

function progressFor(filePath: string | undefined, progress: Record<string, StoredProgress>): StoredProgress | null {
  if (!filePath) return null;
  return progress[filePath] || null;
}

function progressFraction(stored: StoredProgress | null, durationHint = 0): number {
  const position = stored?.position || 0;
  const duration = durationHint > 0 ? durationHint : stored?.duration || 0;
  return position > 0 && duration > 0 ? Math.min(1, Math.max(0, position / duration)) : 0;
}

function isProgressWatched(stored: StoredProgress | null, durationHint = 0): boolean {
  return Boolean(stored?.watched) || progressFraction(stored, durationHint) >= WATCHED_THRESHOLD;
}

function movieProgressState(movie: MediaItem, progress: Record<string, StoredProgress>) {
  const stored = progressFor(movie.filePath, progress);
  const fraction = progressFraction(stored, movie.localMetadata?.durationSeconds);
  return {
    inProgress: (stored?.position || 0) > 10 && fraction > 0 && fraction < WATCHED_THRESHOLD,
    watched: Boolean(stored?.watched) || fraction >= WATCHED_THRESHOLD,
  };
}

/**
 * Return the five most recently played titles whose latest playback file is
 * still unfinished. A completed movie or episode leaves Continue Watching;
 * the title returns once playback resumes in another file.
 */
export function selectContinueWatchingItems(
  items: readonly MediaItem[],
  progress: Record<string, StoredProgress>,
): MediaItem[] {
  const recent: { item: MediaItem; updatedAt: number }[] = [];
  for (const item of items) {
    let latest = progress[item.filePath];
    let updatedAt = latest?.updatedAt || 0;
    let durationHint = item.localMetadata?.durationSeconds;
    if (item.episodeFiles) {
      for (const episode of item.episodeFiles) {
        const stored = progress[episode.filePath];
        if (!stored || (stored.updatedAt || 0) <= updatedAt) continue;
        latest = stored;
        updatedAt = stored.updatedAt;
        durationHint = episode.localMetadata?.durationSeconds;
      }
    }
    if (!latest || updatedAt <= 0) continue;
    if ((latest.position || 0) <= 10 || isProgressWatched(latest, durationHint)) continue;

    const index = recent.findIndex((entry) => entry.updatedAt < updatedAt);
    if (index !== -1) recent.splice(index, 0, { item, updatedAt });
    else if (recent.length < CONTINUE_WATCHING_LIMIT) recent.push({ item, updatedAt });
    if (recent.length > CONTINUE_WATCHING_LIMIT) recent.pop();
  }
  return recent.map(({ item }) => item);
}

function hasMetadata(item: MediaItem | TVShow): boolean {
  return Boolean(
    item.summary?.trim()
    || item.rating > 0
    || item.genres?.length
    || ('episodes' in item && item.episodes?.some((episode) => episode.title || episode.airDate || episode.rating > 0))
  );
}

function hasArtwork(item: MediaItem | TVShow): boolean {
  return Boolean(
    item.poster
    || item.backdrop
    || item.posterCandidates?.length
    || item.backdropCandidates?.length
  );
}

export function matchesLibraryFilter(
  item: MediaItem | TVShow,
  filter: LibraryFilter,
  progress: Record<string, StoredProgress>,
  listState?: LibraryListState,
): boolean {
  if (filter === 'all') return true;
  if (filter === 'my-list') return Boolean(listState?.myListIds.has(item.id));
  if (filter === 'favorites') return Boolean(listState?.favoriteIds.has(item.id));
  if (filter === 'missing-metadata') return !hasMetadata(item);
  if (filter === 'missing-artwork') return !hasArtwork(item);

  if (item.type === 'movie') {
    const state = movieProgressState(item, progress);
    if (filter === 'in-progress') return state.inProgress;
    if (filter === 'watched') return state.watched;
    if (filter === 'unwatched') return !state.inProgress && !state.watched;
    return true;
  }

  const episodeFiles = item.episodeFiles || [];
  if (filter === 'watched') {
    return episodeFiles.length > 0 && episodeFiles.every((file) =>
      isProgressWatched(progressFor(file.filePath, progress), file.localMetadata?.durationSeconds));
  }
  if (filter === 'in-progress' || filter === 'unwatched') {
    const hasActivity = episodeFiles.some((file) => {
      const stored = progressFor(file.filePath, progress);
      if (!stored) return false;
      const fraction = progressFraction(stored, file.localMetadata?.durationSeconds);
      const inProgress = stored.position > 10 && fraction > 0 && fraction < WATCHED_THRESHOLD;
      return inProgress || (filter === 'unwatched' && (Boolean(stored.watched) || fraction >= WATCHED_THRESHOLD));
    });
    return filter === 'in-progress' ? hasActivity : !hasActivity;
  }
  return true;
}
