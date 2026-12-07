import { useMemo } from 'react';
import type { MediaItem } from '@/contexts/LibraryContext';
import type { StoredProgress } from '@/lib/desktopApi';
import { matchesLibraryFilter, type LibraryFilter, type LibraryListState } from '@/lib/libraryFilters';

const EMPTY_PROGRESS: Record<string, StoredProgress> = {};

export function useLibraryFilter(
  filter: LibraryFilter,
  progress: Record<string, StoredProgress>,
  listState: LibraryListState,
): ((item: MediaItem) => boolean) | undefined {
  const relevantProgress = filter === 'in-progress' || filter === 'unwatched' || filter === 'watched'
    ? progress : EMPTY_PROGRESS;
  const relevantLists = filter === 'my-list' || filter === 'favorites' ? listState : undefined;
  return useMemo(() => {
    if (filter === 'all') return undefined;
    return (item: MediaItem) => matchesLibraryFilter(item, filter, relevantProgress, relevantLists);
  }, [filter, relevantProgress, relevantLists]);
}
