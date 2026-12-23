import assert from 'node:assert/strict';
import test from 'node:test';

import { libraryEpisodeMetadata, mergeEpisodeMetadata } from '../src/components/VideoPlayer/episodeMetadata.ts';
import type { LibraryItemDetailsPayload } from '../src/shared/desktopProtocol.ts';

const episode = { season: 1, number: 1, title: 'Opening', summary: '', rating: 0, still: '', airDate: '' };
const payload = {
  catalogVersion: 1,
  revision: 3,
  item: {
    id: 'show',
    episodes: [
      { ...episode, title: 'Episode 1', summary: 'First season', rating: 6.7 },
      { ...episode, season: 2, summary: 'Second season', rating: 8, still: 'still.jpg' },
    ],
    episodeFiles: [{ season: 1, episode: 1, filePath: '/episode.mkv', thumbnail: 'thumbnail.jpg' }],
  },
} as LibraryItemDetailsPayload;

test('a compact episode list receives saved details by season and episode without expanding the playlist', () => {
  const metadata = libraryEpisodeMetadata(payload, 'show', 3);
  const playlist = [{ ...episode, season: 2 }, episode];
  const merged = mergeEpisodeMetadata(playlist, metadata, 'Series');
  assert.deepEqual(merged, [
    { ...episode, season: 2, summary: 'Second season', rating: 8, still: 'still.jpg' },
    { ...episode, summary: 'First season', rating: 6.7, still: 'thumbnail.jpg' },
  ]);
  assert.equal(mergeEpisodeMetadata([episode], metadata, 'Series').length, 1);
  assert.equal(episode.summary, '');
});

test('a stale or unrelated library response cannot supply episode information', () => {
  assert.equal(libraryEpisodeMetadata(payload, 'show', 4), undefined);
  assert.equal(libraryEpisodeMetadata(payload, 'other-show', 3), undefined);
  assert.equal(libraryEpisodeMetadata(null, 'show', 3), undefined);
});

test('missing or invalid metadata preserves the details already provided for playback', () => {
  const rich = { ...episode, summary: 'Summary', rating: 8.5, still: 'saved.jpg', airDate: '2026-01-15' };
  assert.deepEqual(mergeEpisodeMetadata([rich], [{ ...episode, rating: NaN, summary: '  ' }], 'Series'), [rich]);
});
