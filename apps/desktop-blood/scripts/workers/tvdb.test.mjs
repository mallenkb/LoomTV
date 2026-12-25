import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { details } from './details.mjs';

const request = { provider: 'tvdb', kind: 'series', operation: 'metadata', id: '42', api_key: 'sample-only' };
const token = 'sample.session.only';
const show = { id: 42, name: 'Sample', firstAired: '2024-03-01' };
const data = (data, links) => Response.json({ status: 'success', data, links });

function mock(endpoint) {
  return async (url, init) => {
    const u = new URL(url);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    assert.ok(!u.href.includes(request.api_key) && !u.href.includes(token));
    if (u.origin === 'https://artworks.thetvdb.com') {
      assert.equal(init.headers, undefined);
      assert.equal(init.body, undefined);
      return endpoint(u.pathname, u);
    }
    assert.equal(u.origin, 'https://api4.thetvdb.com');
    if (u.pathname === '/v4/login') {
      assert.equal(init.method, 'POST');
      assert.deepEqual(JSON.parse(init.body), { apikey: request.api_key });
      return data({ token });
    }
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    assert.equal(init.body, undefined);
    return endpoint(u.pathname, u);
  };
}

test('TheTVDB search authenticates once, filters duplicate movie and unsafe IDs, and prefers English titles', async () => {
  const result = await details({ ...request, operation: 'search', query: 'Sample & 1' }, mock((path, u) => {
    assert.equal(path, '/v4/search');
    assert.equal(u.searchParams.get('query'), 'Sample & 1');
    assert.equal(u.searchParams.get('type'), 'series');
    return data([
      { id: 'series-42', name: 'One', translations: { eng: 'Sample' }, year: 2024 },
      { tvdb_id: '42', name: 'Duplicate' }, { id: 'movie-9', type: 'movie', name: 'Movie' },
      { id: 'series-../1', name: 'Bad' },
    ]);
  }));
  assert.deepEqual(result, { matches: [{ title: 'Sample', year: '2024', id: '42' }] });
});

test('TheTVDB matches external IDs, selected seasons and cast, never following untrusted page links', async () => {
  const pages = [];
  const info = await details({ ...request, seasons: [1] }, mock((path, u) => {
    if (path === '/v4/series/42/extended') return data({
      ...show, genres: [{ name: 'Animation' }], originalCountry: 'jpn', score: 9,
      remoteIds: [{ sourceName: 'TheMovieDB.com', id: 11 }, { sourceName: 'TV Maze', id: '12' },
        { sourceName: 'IMDB', id: '0000014' }],
      characters: [{ personName: 'Actor', name: 'Hero', personImgURL: 'people/1.jpg' }],
      averageRuntime: 21,
    });
    if (path === '/v4/series/42/translations/eng') return data({ name: 'English', overview: 'A story' });
    assert.equal(path, '/v4/series/42/episodes/default/eng');
    const page = u.searchParams.get('page');
    pages.push(page);
    if (page === '0') return data({ episodes: [{ seasonNumber: 0, number: 1 }, { seasonNumber: 1, number: 1 }] },
      { next: 'https://invalid.example/path' });
    return data({ episodes: [{ seasonNumber: 1, number: 2, name: 'Finale', aired: '2024-03-07' }] });
  }));
  assert.deepEqual(pages, ['0', '1']);
  assert.equal(info.title, 'English');
  assert.equal(info.tvdb, '42');
  assert.equal(info.tmdb, '11');
  assert.equal(info.tvmaze, '12');
  assert.equal(info.imdb, 'tt0000014');
  assert.equal(info.rating, 0);
  assert.equal(info.anime, true);
  assert.equal(info.runtime, '21 min');
  assert.deepEqual(info.cast, [{ name: 'Actor', role: 'Hero' }]);
  assert.deepEqual(info.episodes.map(ep => ep.order), [1001, 1002]);
  assert.equal(info.episodes[1].air_date, '2024-03-07');
});

test('TheTVDB artwork only uses the chosen operation and sends no authorization to the artwork CDN', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'loom-tvdb-test-'));
  const bytes = Buffer.from([255, 216, 255, 224, 255, 217]);
  try {
    for (const operation of ['poster', 'backdrop', 'logo', 'metadata']) {
      const images = [];
      const result = await details({ ...request, folder, operation, portraits: true }, mock(path => {
        if (path === '/v4/series/42/extended') return data({
          ...show, image: 'poster.jpg',
          artworks: [{ type: 5, image: '/banners/backdrop.jpg' }, { type: 6, image: 'logo.png' }],
          characters: [{ personName: 'One', personImgURL: 'portrait.jpg' }],
        });
        if (path === '/v4/artwork/types') return data([{ id: 5, name: 'Background' }, { id: 6, slug: 'ClearLogo' }]);
        if (path.startsWith('/v4/series/42/')) return data({});
        images.push(path);
        return new Response(bytes);
      }));
      const file = operation === 'metadata' ? result.cast[0].image : result.path;
      assert.ok(file.startsWith(join(folder, 'tvdb-')));
      assert.deepEqual(await readFile(file), bytes);
      assert.deepEqual(images, ['/banners/' + (operation === 'logo' ? 'logo.png' : (operation === 'metadata' ? 'portrait' : operation) + '.jpg')]);
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('TheTVDB rejects bad credentials, movie requests, swapped records and cross-host artwork', async () => {
  let calls = 0;
  for (const overrides of [{ api_key: '' }, { kind: 'movie' }, { id: '42/other' }]) {
    const result = await details({ ...request, ...overrides }, async () => { calls++; });
    assert.ok(result.error);
  }
  assert.equal(calls, 0);
  assert.deepEqual(await details(request, async () => new Response(null, { status: 401 })), { error: 'credentials' });
  assert.deepEqual(await details(request, mock(() => data({ ...show, id: 43 }))), { error: 'unavailable' });
  const bad = await details({ ...request, operation: 'poster', folder: tmpdir() }, mock(() => {
    calls++;
    return data({ ...show, image: 'https://invalid.example/foreign.jpg' });
  }));
  assert.deepEqual(bad, { error: 'unavailable' });
  assert.equal(calls, 1);
});
