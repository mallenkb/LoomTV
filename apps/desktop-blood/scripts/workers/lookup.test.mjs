import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';

// The worker uses the same staged provider modules as the shipped app.
const base = mkdtempSync(join(tmpdir(), 'loom-lookup-'));
after(() => rmSync(base, { recursive: true, force: true }));
execFileSync(process.execPath, ['--no-warnings', join(import.meta.dirname, '../workers-package.mjs'), join(base, 'T.app')]);
const { lookup, lookupTitle, shape, pictureFile, updates, clean } = await import(join(base, 'T.app/Contents/Resources/Server/workers/lookup.mjs'));
const folder = join(base, 'loomtv-blood/artwork');
mkdirSync(folder, { recursive: true });
const path = join(base, 'Synthetic.mp4');
writeFileSync(path, 'sample');
const movie = { key: 'movie|synthetic|2024', path, title: 'Synthetic', year: '2024', kind: 'Movie', folder_kind: 'movies', ids: {} };
const show = { ...movie, key: 'series|synthetic|2024', kind: 'Series', folder_kind: 'tvShows', ids: { tvmaze: '17' }, episodes: [{ path, order: 1001 }] };
const noArt = async () => ({ posterCandidates: [], backdropCandidates: [], logoCandidates: [] });
const providers = {
  fetchTMDBMovieMetadata: async () => ({ title: movie.title, year: 2024, runtime: '93m', providerIds: { tmdbId: '42' } }),
  fetchCinemetaMetadataCandidates: async () => [], fetchCinemetaMeta: async () => null, fetchOMDbMetadata: async () => null,
  fetchFanartMovieArtwork: noArt, fetchFanartTVArtwork: noArt, fetchVideoProviderRatings: async () => ({}),
  fetchTMDBTVMetadata: async () => null, fetchTVDBMetadata: async () => null, fetchTVMetadataById: async () => null,
};

test('offline and unspecified consent skip title and artwork providers', async () => {
  for (const online of [undefined, false, 'true']) {
    for (const operation of ['titles', 'pictures']) {
      const result = await lookup({ operation, folder, online, titles: [movie] });
      assert.deepEqual(result.results, []);
    }
  }
  await assert.rejects(lookup({ operation: 'titles', online: true, manual: true, folder, titles: [movie, show] }));
});

test('the movie builder uses the requested title, metadata and local probe', async () => {
  const terms = [];
  const result = await lookupTitle(movie, folder, [], { ...providers, fetchOMDbMetadata: async title => { terms.push(title); return null; } },
    async () => ({ localMetadata: { width: 1920, durationSeconds: 5580 } }));
  assert.deepEqual(terms, [movie.title]);
  assert.equal(result.info.tmdb, '42');
  assert.equal(result.info.runtime, '93m');
  assert.equal(result.info.media.width, 1920);
  assert.equal(result.info.media.duration, 5580);
  assert.ok(!JSON.stringify(result).includes(base));
});

test('the series builder keeps the existing match and episode ordering', async () => {
  const result = await lookupTitle(show, folder, [], providers, async () => ({}));
  assert.equal(result.info.tvmaze, '17');
  assert.equal(result.info.episodes[0].order, 1001);
});

test('provider records normalize ratings, artwork paths and episode fields', () => {
  const queue = [];
  const info = shape({
    type: 'anime', title: 'Synthetic', rating: 8.41, providerIds: { malId: 12 }, contentRatings: { US: { code: 'TV-PG' } },
    genres: ['Drama', 'Drama'], streamingProviders: [{ name: 'Example' }], providerRatings: { imdb: { value: 9 } },
    cast: [{ characterName: 'Hero', characterImage: 'https://example.invalid/one', voiceActorName: 'Voice' }],
    episodes: [{ number: 3, season: 2, still: 'https://example.invalid/two', airDate: '2024-11-12T00:00Z' }, { number: -1, season: 2 }],
  }, show, folder, queue);
  assert.equal(info.rating, 84);
  assert.equal(info.mal, '12');
  assert.deepEqual(info.scores, [{ source: 'IMDb', value: '9/10' }]);
  assert.equal(info.content_rating, 'TV-PG');
  assert.deepEqual(info.providers, ['Example']);
  assert.deepEqual(info.genres, ['Drama']);
  assert.equal(info.episodes.length, 1);
  assert.equal(info.episodes[0].order, 2003);
  assert.equal(info.episodes[0].air_date, '2024-11-12');
  assert.equal(info.cast[0].image, pictureFile(folder, queue[0].url, 'face'));
  assert.equal(info.cast[0].actor, 'Voice');
  assert.equal(queue.length, 2);
});

test('missing and upcoming episodes come from saved schedules when offline', async () => {
  const file = join(base, 'schedule.sqlite');
  const items = [show];
  const now = Date.UTC(2024, 1, 6);
  const tv = async () => [
    { season: 1, number: 2, title: 'Missing', airDate: '2024-02-01' },
    { season: 1, number: 3, title: 'Upcoming', airDate: '2024-02-08' },
  ];
  await updates({ items, online: true }, file, { tv }, now);
  const cached = await updates({ items, online: false }, file, {}, now);
  assert.equal(cached.shows[0].missing[0].order, 1002);
  assert.equal(cached.shows[0].next[0].order, 1003);
  const fresh = await updates({ items, online: true }, file, { tv: assert.fail }, now);
  assert.deepEqual(fresh, cached);
});

test('cleanup preserves current art, unrelated files and linked folders', () => {
  const keep = pictureFile(folder, 'one', 'poster');
  const stale = pictureFile(folder, 'two', 'logo');
  for (const file of [keep, stale]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'synthetic');
  }
  const outside = join(base, 'other');
  mkdirSync(outside);
  const file = join(outside, 'b'.repeat(64) + '.jpg');
  writeFileSync(file, 'synthetic');
  symlinkSync(outside, join(folder, '00'), 'dir');
  assert.equal(clean(folder, [keep], Date.now() + 100_000_000), 1);
  assert.ok(existsSync(keep) && existsSync(file) && !existsSync(stale));
});
