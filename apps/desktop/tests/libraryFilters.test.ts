import assert from 'node:assert/strict';
import test from 'node:test';
import type { MediaItem } from '../src/contexts/LibraryContext.tsx';
import type { StoredProgress } from '../src/lib/desktopApi.ts';

import {
  issueLibraryFilterOptions,
  matchesLibraryFilter,
  primaryLibraryFilterOptions,
  selectContinueWatchingItems,
} from '../src/lib/libraryFilters.ts';

test('library filters keep maintenance filters out of the primary row', () => {
  assert.deepEqual(primaryLibraryFilterOptions.map((option) => option.id), [
    'all',
    'in-progress',
    'unwatched',
    'watched',
  ]);

  assert.deepEqual(issueLibraryFilterOptions.map((option) => option.id), [
    'missing-metadata',
    'missing-artwork',
  ]);
});

test('show filters distinguish unwatched, partially watched, in progress, and finished titles', () => {
  const show = { id: 'show', type: 'tv', episodeFiles: [1, 2].map((episode) => ({
    filePath: `ep-${episode}`, season: 1, episode, localMetadata: { durationSeconds: 100 },
  })) } as MediaItem;
  const completed = { position: 91, duration: 200, updatedAt: 1, watched: false };
  const resumed = { position: 15, duration: 200, updatedAt: 2, watched: false };
  assert.equal(matchesLibraryFilter(show, 'unwatched', {}), true);
  assert.equal(matchesLibraryFilter(show, 'watched', { 'ep-1': completed }), false);
  assert.equal(matchesLibraryFilter(show, 'unwatched', { 'ep-1': completed }), false);
  assert.equal(matchesLibraryFilter(show, 'in-progress', { 'ep-1': completed }), false);
  assert.equal(matchesLibraryFilter(show, 'in-progress', { 'ep-1': completed, 'ep-2': resumed }), true);
  assert.equal(matchesLibraryFilter(show, 'watched', { 'ep-1': completed, 'ep-2': completed }), true);
});

test('continue watching uses the latest file and keeps library order on ties', () => {
  const movie = (id: string) => ({ id, filePath: id, type: 'movie' }) as MediaItem;
  const progress = (updatedAt: number, position = 20, watched = false): StoredProgress => ({
    updatedAt, position, duration: 100, watched,
  });
  const tied = Array.from({ length: 6 }, (_, i) => movie(`tied-${i}`));
  const completed: MediaItem = {
    ...movie('completed'), type: 'tv',
    episodeFiles: [{ filePath: 'last-episode', season: 1, episode: 2 }],
  };
  const equalFiles: MediaItem = {
    ...movie('equal-files'), type: 'tv',
    episodeFiles: [{ filePath: 'equal-episode', season: 1, episode: 2 }],
  };
  const resumed: MediaItem = {
    ...movie('resumed'), type: 'anime',
    episodeFiles: [{ filePath: 'resumed-episode', season: 1, episode: 2 }],
  };
  const latest = selectContinueWatchingItems([...tied, completed, equalFiles, resumed, movie('barely-started')], {
    ...Object.fromEntries(tied.map((item) => [item.filePath, progress(50)])),
    completed: progress(100),
    'last-episode': progress(200, 90),
    'equal-files': progress(80),
    'equal-episode': progress(80, 20, true),
    resumed: progress(80, 100, true),
    'resumed-episode': progress(300),
    'barely-started': progress(400, 10),
  });
  assert.deepEqual(latest.map((item) => item.id), ['resumed', 'equal-files', 'tied-0', 'tied-1', 'tied-2']);
});
