import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { desktopApi } from '@/lib/desktopApi';
import { DETAIL_CACHE_TTL_MS, queryClient, queryScope } from '@/lib/queryClient';
import type { LibraryItemDetailsPayload } from '@/shared/desktopProtocol';
import { libraryEpisodeMetadata, mergeEpisodeMetadata } from './episodeMetadata';
import type { EpisodeMeta } from './types';

export function usePlayerEpisodes(
  episodes: EpisodeMeta[],
  title: string,
  mediaId: string | undefined,
  profileId: string | undefined,
  revision: number | null,
) {
  const hasEpisodes = episodes.length > 0;
  const [openingRevision] = useState(revision);
  const needsDetails = useMemo(() => revision !== openingRevision || episodes.some(episode =>
    !episode.summary?.trim() || !episode.still || !(episode.rating > 0) || !episode.title?.trim(),
  ), [episodes, openingRevision, revision]);
  const keys = useMemo(() => {
    if (!mediaId || !hasEpisodes || !profileId) return null;
    const detail = ['detail', ...queryScope(), mediaId];
    return { detail, episodes: [...detail, 'player-episodes', revision] };
  }, [hasEpisodes, mediaId, profileId, revision]);
  // Share the detail page's result, including an in-flight read. Only the
  // small episode projection outlives the 15-second full-item cache.
  const { data } = useQuery({
    queryKey: keys?.episodes ?? ['player-episodes-disabled'],
    enabled: Boolean(keys) && needsDetails,
    initialData: () => keys && mediaId ? libraryEpisodeMetadata(
      queryClient.getQueryData<LibraryItemDetailsPayload>(keys.detail), mediaId, revision,
    ) : undefined,
    queryFn: async () => {
      if (!keys || !mediaId) return null;
      const payload = await desktopApi.getLibraryItem(mediaId);
      return libraryEpisodeMetadata(payload, mediaId, revision) ?? null;
    },
    // The existing detail cache has count and byte limits. LibraryContext
    // invalidates it on revision changes. Legacy catalogs have no revision.
    staleTime: query => revision !== null && query.state.data ? Infinity : 0,
    gcTime: keys && revision !== null ? Infinity : DETAIL_CACHE_TTL_MS,
  });
  return useMemo(() => mergeEpisodeMetadata(episodes, data ?? undefined, title), [episodes, data, title]);
}
