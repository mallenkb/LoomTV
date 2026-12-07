import assert from 'node:assert/strict';
import test from 'node:test';
import type { MediaItem } from '../src/contexts/LibraryContext.tsx';
import { createTitleSearchIndex, matchesMediaItem, searchQuery } from '../src/lib/search.ts';

function item(id: string, type: MediaItem['type'], title: string, summary = ''): MediaItem {
  return { id, type, title, summary, filePath: `/media/${id}.mkv`, year: 2025 } as MediaItem;
}

test('title search preserves substring matches, filter changes, and library order', () => {
  const items = [
    item('a', 'movie', 'Amélie'),
    item('b', 'tv', 'Amelie and Friends'),
    { ...item('c', 'anime', 'Another Show'), episodeFiles: [{ filePath: 'Z:\\clips\\Amélie.avi', season: 2, episode: 3 }] },
    item('d', 'movie', 'Echo', 'Amélie returns'),
  ];
  const index = createTitleSearchIndex(items);
  for (const [rawQuery, filter] of [
    ['Amé', 'all'], [' AMÉLIE ', 'all'], ['AMÉLIE', 'movie'], ['AMÉLIE', 'all'],
    ['amélie 2025', 'all'], ['amelie.avi s02e03', 'all'], ['clips', 'all'], ['', 'tv'],
  ] as const) {
    const query = searchQuery(rawQuery);
    const expected = items.filter((entry) => (filter === 'all' || filter === entry.type) && matchesMediaItem(entry, query));
    assert.deepEqual(index.search(query, filter), expected);
  }
});

test('title search skips retaining oversized entries and narrows an extended query', () => {
  let largeReads = 0;
  let smallReads = 0;
  const large = {
    ...item('large', 'movie', 'Large'),
    get summary() { largeReads += 1; return 'a'.repeat(2 * 1024 * 1024); },
  };
  const small = {
    ...item('small', 'movie', 'Small'),
    get summary() { smallReads += 1; return 'Only a needle'; },
  };
  const index = createTitleSearchIndex([large, small]);
  assert.deepEqual(index.search('needle', 'all'), [small]);
  assert.deepEqual(index.search('needle 2', 'all'), []);
  assert.deepEqual(index.search('large', 'all'), [large]);
  assert.deepEqual(index.search('small', 'all'), [small]);
  assert.equal(largeReads, 3);
  assert.equal(smallReads, 1);
});
