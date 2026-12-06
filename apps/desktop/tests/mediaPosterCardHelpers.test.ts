import assert from 'node:assert/strict';
import test from 'node:test';

import type { MediaItem, TVShow } from '../src/contexts/LibraryContext.tsx';
import {
  availableSeasonCount,
  firstPlayableMediaPath,
  mediaLink,
  mediaMetaLine,
} from '../src/components/MediaPosterCard.helpers.ts';

function media(overrides: Partial<MediaItem>): MediaItem {
  return {
    id: 'media-1',
    type: 'movie',
    title: 'Example',
    year: 2024,
    poster: '',
    backdrop: '',
    summary: '',
    rating: 0,
    genres: [],
    cast: [],
    filePath: '/movies/example.mkv',
    ...overrides,
  };
}

test('poster helpers select the first sorted episode without mutating episode order', () => {
  const episodeFiles = [
    { season: 2, episode: 1, filePath: '/shows/s02e01.mkv' },
    { season: 1, episode: 2, filePath: '/shows/s01e02.mkv' },
    { season: 1, episode: 1, filePath: '/shows/s01e01.mkv' },
  ];
  const show = media({
    id: 'show-a',
    type: 'tv',
    filePath: '',
    episodeFiles,
    seasons: [],
  }) as TVShow;

  assert.equal(firstPlayableMediaPath(show), '/shows/s01e01.mkv');
  assert.equal(episodeFiles[0]?.filePath, '/shows/s02e01.mkv');
  assert.equal(availableSeasonCount(show), 2);
  assert.equal(mediaLink(show), '/tv/show-a');
  assert.equal(mediaMetaLine(show), '2024 · 2 Seasons');
});
