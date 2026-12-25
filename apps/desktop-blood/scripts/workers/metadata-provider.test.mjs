import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { details } from './details.mjs';

const tmdb = { provider: 'tmdb', operation: 'metadata', kind: 'series', id: '14', api_key: 'mock.key.value' };
const omdb = { provider: 'omdb', operation: 'metadata', kind: 'movie', id: 'tt0000001', api_key: 'fixture-only' };
const series = { id: 14, name: 'Sample', first_air_date: '2021-04-03' };
const movie = { imdbID: omdb.id, Title: 'Sample', Year: '2023', Type: 'movie', Response: 'True' };

test('TMDB search uses the correct API endpoint for each kind and supports both credential forms', async () => {
  for (const kind of ['movie', 'series']) {
    const isMovie = kind === 'movie';
    const api_key = isMovie ? 'sample-key' : 'Bearer ' + tmdb.api_key;
    const hit = isMovie ? { id: 14, title: 'Sample', release_date: '2021-04-03' } : series;
    const matches = await details({ ...tmdb, api_key, operation: 'search', kind, query: ' A&B ? ', folder: '/fixture' },
      async (url, options) => {
        const u = new URL(url);
        assert.equal(u.origin, 'https://api.themoviedb.org');
        assert.equal(u.pathname, '/3/search/' + (isMovie ? 'movie' : 'tv'));
        assert.equal(u.searchParams.get('query'), 'A&B ?');
        assert.equal(u.searchParams.get('api_key'), isMovie ? api_key : null);
        assert.equal(options.headers?.Authorization, isMovie ? undefined : api_key);
        assert.equal(options.redirect, 'error');
        assert.ok(options.signal instanceof AbortSignal);
        assert.ok(!url.includes('fixture'));
        return Response.json({ results: [hit, hit, { ...hit, id: -1 }, { ...hit, id: 42, adult: true }] });
      });
    assert.deepEqual(matches, { matches: [{ id: '14', title: 'Sample', year: '2021' }] });
  }
});

test('TMDB metadata saves local season details, external IDs, trailer, ratings, credits and providers', async () => {
  const paths = [];
  const result = await details({ ...tmdb, seasons: [-1, 2, 2, 0, 101, 1.5, '1'] }, async url => {
    const u = new URL(url);
    paths.push(u.pathname);
    if (u.pathname === '/3/tv/14') return Response.json({
      ...series, external_ids: { imdb_id: omdb.id, tvdb_id: 12 }, episode_run_time: [28],
      origin_country: ['JP'], genres: [{ name: 'Animation' }], vote_average: 8.62,
      content_ratings: { results: [{ iso_3166_1: 'US', rating: 'TV-14' }] },
      credits: { cast: [{ name: 'Star', character: 'Hero', profile_path: '/star.jpg' }] },
      'watch/providers': { results: { US: { flatrate: [{ provider_name: 'Studio' }] } } },
      videos: { results: [{ site: 'YouTube', type: 'Trailer', key: 'abcdefghijk' }] },
    });
    const season = Number(u.pathname.split('/').pop());
    return Response.json({ season_number: season, episodes: [
      { episode_number: 3, season_number: season, name: 'Finale', runtime: 29, vote_average: 7.5 },
    ] });
  });
  assert.deepEqual(paths, ['/3/tv/14', '/3/tv/14/season/0', '/3/tv/14/season/2']);
  assert.equal(result.tmdb, '14');
  assert.equal(result.imdb, omdb.id);
  assert.equal(result.tvdb, '12');
  assert.equal(result.anime, true);
  assert.equal(result.content_rating, 'TV-14');
  assert.equal(result.rating, 86);
  assert.equal(result.runtime, '28 min');
  assert.deepEqual(result.providers, ['Studio']);
  assert.deepEqual(result.cast, [{ name: 'Star', role: 'Hero' }]);
  assert.equal(result.trailer, 'https://www.youtube.com/watch?v=abcdefghijk');
  assert.deepEqual(result.episodes.map(ep => ep.order), [3, 2003]);
  assert.equal(result.episodes[0].rating, 75);
});

test('OMDb filters search type, keeps ratings from several sources and skips unavailable metadata', async () => {
  const result = await details({ ...omdb, operation: 'search', query: 'Sample' }, async url => {
    const u = new URL(url);
    assert.equal(u.origin, 'https://www.omdbapi.com');
    assert.equal(u.searchParams.get('apikey'), omdb.api_key);
    assert.equal(u.searchParams.get('s'), 'Sample');
    assert.equal(u.searchParams.get('type'), 'movie');
    return Response.json({ Search: [movie, { ...movie, Type: 'series', imdbID: 'tt0000002' }] });
  });
  assert.deepEqual(result, { matches: [{ id: omdb.id, title: 'Sample', year: '2023' }] });
  const info = await details(omdb, async () => Response.json({
    ...movie, Director: 'One', Actors: 'Two, Three', Plot: 'N/A', imdbRating: '7.3',
    Ratings: [{ Source: 'Rotten Tomatoes', Value: '91%' }], Metascore: '75',
  }));
  assert.equal(info.rating, 73);
  assert.deepEqual(info.scores.map(s => s.value), ['7.3/10', '91/100', '75/100']);
  assert.equal(info.summary, '');
  assert.deepEqual(info.cast.map(p => p.name), ['Two', 'Three']);
  assert.deepEqual(info.crew, [{ name: 'One', role: 'Director' }]);
});

test('OMDb series requests only selected seasons and stops when quota runs out', async () => {
  const calls = [];
  const info = await details({ ...omdb, kind: 'series', seasons: [1, 2, 3] }, async url => {
    const u = new URL(url);
    assert.equal(u.searchParams.get('i'), omdb.id);
    const season = u.searchParams.get('Season');
    calls.push(season);
    if (!season) return Response.json({ ...movie, Type: 'series' });
    if (season === '1') return Response.json({ Season: '1', Episodes: [
      { Episode: '1', Title: 'Pilot', Released: '2023-01-01', imdbRating: '8.0' },
    ] });
    return Response.json({ Response: 'False', Error: 'Request limit reached!' });
  });
  assert.deepEqual(calls, [null, '1', '2']);
  assert.equal(info.episodes[0].order, 1001);
  assert.equal(info.episodes[0].rating, 80);
});

test('provider artwork is only fetched from approved hosts and never receives API credentials', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'loom-api-art-'));
  const bytes = Buffer.from([255, 216, 255, 224, 255, 217]);
  try {
    for (const [req, operation, image] of [
      [tmdb, 'logo', 'https://image.tmdb.org/t/p/w500/logo.png'],
      [tmdb, 'poster', 'https://image.tmdb.org/t/p/w780/poster.jpg'],
      [tmdb, 'backdrop', 'https://image.tmdb.org/t/p/w1280/wide.jpg'],
      [omdb, 'poster', 'https://m.media-amazon.com/images/sample.jpg'],
      [tmdb, 'metadata', 'https://image.tmdb.org/t/p/w185/star.jpg'],
    ]) {
      const art = await details({ ...req, folder, operation, portraits: true }, async (url, options) => {
        if (new URL(url).hostname === 'api.themoviedb.org') return Response.json({
          ...series, poster_path: '/poster.jpg', backdrop_path: '/wide.jpg',
          images: { logos: [{ iso_639_1: 'en', file_path: '/logo.png' }] },
          credits: { cast: [{ name: 'Star', profile_path: '/star.jpg' }] },
        });
        if (new URL(url).hostname === 'www.omdbapi.com') return Response.json({ ...movie, Poster: image });
        assert.equal(options.headers, undefined);
        assert.equal(options.redirect, 'error');
        assert.equal(String(url), image);
        return new Response(bytes);
      });
      const path = operation === 'metadata' ? art.cast[0].image : art.path;
      assert.ok(path.startsWith(join(folder, req.provider + '-')));
      assert.deepEqual(await readFile(path), bytes);
    }
    const backdrop = await details({ ...omdb, operation: 'backdrop', folder }, async () => assert.fail());
    assert.deepEqual(backdrop, { path: '' });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('reject malformed requests without network access and return only fixed errors', async () => {
  let calls = 0;
  for (const req of [{ ...tmdb, api_key: '' }, { ...omdb, api_key: 'a\nb' }, { ...tmdb, id: '../12' },
    { ...omdb, id: '12' }, { ...tmdb, kind: 'movie/path' }, { ...omdb, operation: 'logo' }]) {
    const rejected = await details(req, async () => { calls++; });
    assert.ok(['credentials', 'unavailable'].includes(rejected.error));
  }
  assert.equal(calls, 0);
  for (const [req, response, error] of [
    [omdb, { ...movie, Poster: 'https://m.media-amazon.com.invalid/image.jpg' }, 'unavailable'],
    [omdb, { ...movie, imdbID: 'tt0000002' }, 'unavailable'],
    [omdb, { Response: 'False', Error: 'Invalid API key! ' + omdb.api_key }, 'credentials'],
    [tmdb, 401, 'credentials'], [tmdb, 429, 'rate_limit'], [tmdb, 500, 'unavailable'],
  ]) {
    let count = 0;
    const result = await details({ ...req, folder: tmpdir(), operation: 'poster' }, async () => {
      count++;
      return typeof response === 'number' ? new Response(null, { status: response }) : Response.json(response);
    });
    assert.deepEqual(result, { error });
    assert.equal(count, 1);
  }
  assert.deepEqual(await details(omdb, async url => { throw new Error(url); }), { error: 'unavailable' });
});

test('never save a reflected API request in title text or send it to an artwork host', async () => {
  for (const operation of ['metadata', 'poster']) {
    let calls = 0;
    const result = await details({ ...omdb, operation, folder: tmpdir() }, async url => {
      calls++;
      return Response.json({ ...movie, Plot: url, Poster: 'https://m.media-amazon.com/' + omdb.api_key });
    });
    assert.deepEqual(result, { error: 'unavailable' });
    assert.equal(calls, 1);
  }
});

test('movie details use TMDB release dates and certification, with no season fetches', async () => {
  const metadata = await details({ ...tmdb, kind: 'movie', seasons: [1] }, async url => {
    assert.equal(new URL(url).pathname, '/3/movie/14');
    return Response.json({
      id: 14, title: 'Sample', release_date: '2024-06-01', runtime: 125, genres: [{ name: 'Mystery' }],
      release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'PG' }] }] },
      production_companies: [{ name: 'Studio' }], credits: { crew: [{ name: 'Director', job: 'Director' }] },
    });
  });
  assert.equal(metadata.year, '2024');
  assert.equal(metadata.kind, 'Movie');
  assert.equal(metadata.runtime, '125 min');
  assert.equal(metadata.content_rating, 'PG');
  assert.deepEqual(metadata.studios, ['Studio']);
  assert.deepEqual(metadata.crew, [{ name: 'Director', role: 'Director' }]);
  assert.deepEqual(metadata.episodes, []);
});
