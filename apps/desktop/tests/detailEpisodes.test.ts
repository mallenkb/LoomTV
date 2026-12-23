import assert from 'node:assert/strict';
import test from 'node:test';
import { firstByEpisode, indexDetailEpisodes } from '../src/lib/detailEpisodes.ts';

const episode = (number: number, title: string) => ({
  season: 1, number, title, summary: '', still: '', rating: 0, airDate: '',
});

test('detail rows keep the first file, last metadata and stable playback order', () => {
  const files = [
    { season: 1, episode: 2, filePath: '/Second.mkv' },
    { season: 1, episode: 1, filePath: '/Original.mkv' },
    { season: 1, episode: 1, filePath: '/Copy.mkv' },
    { season: 0, episode: 1, filePath: '/Special.mkv' },
  ];
  const metadata = [episode(1, 'Draft'), episode(3, 'Missing'), episode(1, 'Final')];
  const missing = [1, 3].map(number => ({ season: 1, episode: number, title: 'Missing' }));
  const index = indexDetailEpisodes(metadata, files, false, missing);
  assert.equal(index.firstFile.get('1:1'), files[1]);
  assert.equal(index.firstFile.get('0:1'), files[3]);
  assert.deepEqual(index.playable.get(1), [files[1], files[2], files[0]]);
  assert.deepEqual(index.bySeason.get(1)?.map(row => row.title), ['Final', 'Second']);
  assert.deepEqual(index.notAdded.get(1)?.map(row => row.number), [3]);
});

test('detail rows respect empty local libraries and metadata-only add-ons', () => {
  const metadata = [episode(1, 'One')];
  assert.equal(indexDetailEpisodes(metadata, [], false).bySeason.size, 0);
  assert.deepEqual(indexDetailEpisodes(metadata, undefined, false).bySeason.get(1), metadata);
  assert.deepEqual(indexDetailEpisodes(metadata, [], true).bySeason.get(1), metadata);
  const entries = [episode(1, 'First provider'), episode(1, 'Other provider')];
  assert.equal(firstByEpisode(entries, row => `${row.season}:${row.number}`).get('1:1'), entries[0]);
});
