import { looksLikeGenericEpisodeTitle } from '../../lib/episodeTitles.ts';
import type { LibraryItemDetailsPayload } from '../../shared/desktopProtocol.ts';
import { episodeFileKey } from './episodeIndex.ts';
import type { EpisodeMeta } from './types.ts';

// Keep only display fields. Playback paths, progress and permissions come
// from the current playlist, never from a previous player session.
export function libraryEpisodeMetadata(
  payload: LibraryItemDetailsPayload | null | undefined,
  mediaId: string,
  revision: number | null,
): EpisodeMeta[] | undefined {
  if (!payload || payload.item.id !== mediaId || (revision !== null && payload.revision !== revision)) return;
  const { episodes, episodeFiles } = payload.item;
  if (!episodes?.length) return;
  const images = new Map<string, string>();
  for (const file of episodeFiles || []) {
    const image = file.still || file.thumbnail;
    if (image) images.set(episodeFileKey(file.season, file.episode), image);
  }
  return episodes.map(({ season, number, title, summary, still, rating, airDate }) => ({
    season, number, title, summary, rating, airDate,
    still: still || images.get(episodeFileKey(season, number)) || '',
  }));
}

export function mergeEpisodeMetadata(episodes: EpisodeMeta[], saved: EpisodeMeta[] | undefined, seriesTitle: string) {
  if (!saved?.length) return episodes;
  const byEpisode = new Map(saved.map(item => [episodeFileKey(item.season, item.number), item]));
  return episodes.map(episode => {
    const item = byEpisode.get(episodeFileKey(episode.season, episode.number));
    if (!item) return episode;
    return {
      ...episode,
      title: looksLikeGenericEpisodeTitle(item.title, seriesTitle, episode.number) ? episode.title : item.title,
      summary: item.summary?.trim() || episode.summary,
      rating: Number.isFinite(item.rating) && item.rating > 0 ? item.rating : episode.rating,
      still: item.still || episode.still,
      airDate: item.airDate || episode.airDate,
    };
  });
}
