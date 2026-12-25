import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { details } from './details.mjs';

const id = 'tt0000001';
const meta = {
  id, name: 'Fiction', type: 'series', releaseInfo: '2024–', genres: ['Animation'],
  country: 'Japan', cast: ['One', 'One', 'Two'], director: ['Three'], imdbRating: '8.45',
  description: 'First\nline', trailers: [{ source: 'aBCdEfGh-12', type: 'Trailer' }],
  poster: 'https://images.metahub.space/poster/test.jpg',
  videos: [
    { season: 2, episode: 10, name: 'Part 10', released: '2024-03-04T00:00:00Z', overview: 'Story' },
    { season: 2, episode: 10, name: 'Duplicate' }, { season: -1, episode: 1 },
  ],
};
const request = { operation: 'metadata', kind: 'series', id };

test('catalog sends the edited search text and kind, then filters unsafe and duplicate choices', async () => {
  const result = await details({ operation: 'search', kind: 'series', query: 'A & B/1', folder: '/fiction' },
    async (url, options) => {
      assert.equal(url, 'https://v3-cinemeta.strem.io/catalog/series/top/search=A%20%26%20B%2F1.json');
      assert.equal(options.redirect, 'error');
      return Response.json({ metas: [meta, meta, { ...meta, id: '../x' }, { ...meta, id: 'tt0000002', type: 'movie' }] });
    });
  assert.deepEqual(result.matches, [{ title: 'Fiction', year: '2024', id }]);
});

test('title lookup normalizes ratings and episode numbers and keeps URLs out of artwork fields', async () => {
  const info = await details(request, async () => Response.json({ meta }));
  assert.equal(info.title, 'Fiction');
  assert.equal(info.anime, true);
  assert.equal(info.rating, 85);
  assert.equal(info.cast.length, 2);
  assert.equal(info.summary, 'First line');
  assert.equal(info.poster, undefined);
  assert.equal(info.episodes.length, 1);
  assert.equal(info.episodes[0].order, 2010);
  assert.equal(info.episodes[0].air_date, '2024-03-04');
  assert.equal(info.trailer, 'https://www.youtube.com/watch?v=aBCdEfGh-12');
});

test('reject mismatched titles, oversized responses and unsafe poster hosts', async () => {
  await assert.rejects(details(request, async () => Response.json({ meta: { ...meta, id: 'tt0000002' } })));
  await assert.rejects(details(request, async () => new Response('', { headers: { 'content-length': '9830400' } })));
  let requests = 0;
  await assert.rejects(details({ ...request, operation: 'poster', folder: tmpdir() }, async () => {
    requests++;
    return Response.json({ meta: { ...meta, poster: 'https://images.metahub.space.example.invalid/test.jpg' } });
  }));
  assert.equal(requests, 1);
});

test('poster files use unique names beneath the chosen cache, even for repeated downloads', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'loom-details-test-'));
  try {
    const bytes = Buffer.from([255, 216, 255, 224, 255, 217]);
    const fetcher = async url => String(url) === meta.poster ? new Response(bytes) : Response.json({ meta });
    const art = { ...request, operation: 'poster', folder };
    const first = await details(art, fetcher);
    const second = await details(art, fetcher);
    assert.notEqual(first.path, second.path);
    assert.equal(first.path.startsWith(join(folder, 'cinemeta-')), true);
    assert.deepEqual(await readFile(first.path), bytes);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('cast photos require opt-in, use trusted artwork hosts and preserve credits on failure', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'loom-cast-test-'));
  try {
    const cast = [
      { name: 'One', character: 'Lead', profile_path: '/actor.jpg' },
      { name: 'Two', photo: 'https://image.tmdb.org.example.invalid/photo.jpg' },
      { name: 'Three', image: 'https://m.media-amazon.com/photo.jpg' },
      ...Array.from({ length: 9 }, (_, i) => 'Extra ' + i),
      { name: 'Last', profile_path: '/last.jpg' },
    ];
    const bytes = Buffer.from([255, 216, 255, 224, 255, 217]);
    const calls = [];
    const fetcher = async (url, options) => {
      if (typeof url === 'string') return Response.json({ meta: { ...meta, app_extras: { cast } } });
      calls.push([String(url), options.redirect]);
      return url.hostname === 'image.tmdb.org' ? new Response(bytes) : new Response('bad image');
    };
    const plain = await details({ ...request, folder }, fetcher);
    assert.equal(calls.length, 0);
    assert.deepEqual(plain.cast[0], { name: 'One', role: 'Lead' });
    const info = await details({ ...request, folder, portraits: true }, fetcher);
    assert.deepEqual(calls, [
      ['https://image.tmdb.org/t/p/w185/actor.jpg', 'error'],
      ['https://m.media-amazon.com/photo.jpg', 'error'],
    ]);
    assert.deepEqual(await readFile(info.cast[0].image), bytes);
    assert.ok(info.cast[0].image.startsWith(join(folder, 'cinemeta-')));
    assert.deepEqual(info.cast.slice(1), plain.cast.slice(1));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('backdrops download only on request and never substitute a poster', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'loom-backdrop-test-'));
  try {
    const art = { ...request, operation: 'backdrop', folder };
    const background = 'https://images.metahub.space/background/test.jpg';
    const bytes = Buffer.from([255, 216, 255, 224, 255, 217]);
    const images = [];
    const fetcher = async (url, options) => {
      if (typeof url === 'string') return Response.json({ meta: { ...meta, background } });
      images.push([String(url), options.redirect]);
      return new Response(bytes);
    };
    const plain = await details(request, fetcher);
    assert.equal(plain.backdrop, undefined);
    assert.equal(images.length, 0);
    const missing = await details(art, async url => {
      assert.equal(typeof url, 'string');
      return Response.json({ meta });
    });
    assert.deepEqual(missing, { path: '' });
    const { path } = await details(art, fetcher);
    assert.deepEqual(images, [[background, 'error']]);
    assert.ok(path.startsWith(join(folder, 'cinemeta-')));
    assert.ok(path.endsWith('backdrop.jpg'));
    assert.deepEqual(await readFile(path), bytes);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('backdrops reject untrusted providers and oversized images', async () => {
  const art = { ...request, operation: 'backdrop', folder: tmpdir() };
  const calls = [];
  for (const background of ['https://elsewhere.invalid/a.jpg', 'https://image.tmdb.org/test.jpg']) {
    await assert.rejects(details(art, async url => {
      if (typeof url === 'string') return Response.json({ meta: { ...meta, background } });
      calls.push(String(url));
      return new Response(Buffer.from([255, 216, 255]), { headers: { 'content-length': String(8 * 1024 * 1024 + 1) } });
    }));
  }
  assert.deepEqual(calls, ['https://image.tmdb.org/test.jpg']);
});

const mazeRequest = { provider: 'tvmaze', kind: 'series', operation: 'metadata', id: '41' };
const mazeBase = 'https://api.tvmaze.com/shows/41';
const mazeImage = 'https://static.tvmaze.com/uploads/images/original_untouched/0/1.jpg';
const show = {
  id: 41, name: 'Example Series', premiered: '2024-01-01', summary: '<p>Up &amp; <b>away</b></p>',
  rating: { average: 8.3 }, genres: ['Drama'], status: 'Ended', averageRuntime: 44,
  externals: { thetvdb: 123 }, image: { original: mazeImage },
  _embedded: { cast: [{ person: { name: 'Name', image: { medium: mazeImage } }, character: { name: 'Pilot' } }] },
  _links: { self: { href: 'https://untrusted.invalid/' } },
};
const mazeEpisodes = [
  { season: 2, number: 3, name: 'Arrival', summary: '<p>Episode.</p>', rating: { average: 9 }, airdate: '2024-02-01' },
  { season: 2, number: 3, name: 'Duplicate' }, { season: 1, number: null },
];

test('TVmaze search sends the edited query only, with no detail lookup or fallback', async () => {
  const calls = [];
  const result = await details({ ...mazeRequest, operation: 'search', query: '  A&B / 1  ', folder: '/fixture' },
    async (url, options) => {
      calls.push([String(url), options.redirect]);
      return Response.json([{ show }, { show }, { show: { ...show, id: -1 } }]);
    });
  assert.deepEqual(calls, [['https://api.tvmaze.com/search/shows?q=A%26B%20%2F%201', 'error']]);
  assert.deepEqual(result.matches, [{ title: show.name, year: '2024', id: '41' }]);
});

test('TVmaze saves credits, episodes and a stable series ID without fetching images or requiring IMDb', async () => {
  const calls = [];
  const info = await details(mazeRequest, async (url, options) => {
    calls.push(String(url));
    assert.equal(options.redirect, 'error');
    return Response.json(url === mazeBase + '/episodes' ? mazeEpisodes : show);
  });
  assert.deepEqual(calls, [mazeBase + '?embed[]=seasons&embed[]=cast', mazeBase + '/episodes']);
  assert.equal(info.tvmaze, '41');
  assert.equal(info.imdb, '');
  assert.equal(info.tvdb, '123');
  assert.equal(info.rating, 83);
  assert.equal(info.summary, 'Up & away');
  assert.equal(info.runtime, '44 min');
  assert.deepEqual(info.cast, [{ name: 'Name', role: 'Pilot' }]);
  assert.deepEqual(info.episodes, [{ order: 2003, title: 'Arrival', summary: 'Episode.',
    air_date: '2024-02-01', rating: 90, runtime: 0 }]);
  assert.ok(!JSON.stringify(info).includes('https:'));
});

test('TVmaze rejects movie lookups, invalid IDs, substituted titles and cross-provider artwork', async () => {
  let calls = 0;
  const fetcher = async () => {
    calls++;
    return Response.json({ ...show, image: { original: meta.poster } });
  };
  for (const invalid of [{ kind: 'movie' }, { id: '../41' }, { id }, { provider: 'untrusted' }]) {
    await assert.rejects(details({ ...mazeRequest, ...invalid }, fetcher));
  }
  assert.equal(calls, 0);
  await assert.rejects(details({ ...mazeRequest, id: '42' }, fetcher));
  await assert.rejects(details({ ...mazeRequest, operation: 'poster', folder: tmpdir() }, fetcher));
  assert.equal(calls, 2);
});

test('TVmaze downloads poster, backdrop and portraits only through explicit choices', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'loom-tvmaze-test-'));
  try {
    const bytes = Buffer.from([255, 216, 255, 224, 255, 217]);
    const calls = [];
    const fetcher = async (url, options) => {
      calls.push(String(url));
      assert.equal(options.redirect, 'error');
      if (String(url) === mazeImage) return new Response(bytes);
      if (url === mazeBase + '/episodes') return Response.json(mazeEpisodes);
      if (url === mazeBase + '/images') {
        return Response.json([{ type: 'background', resolutions: { original: { url: mazeImage } } }]);
      }
      return Response.json(show);
    };
    const poster = await details({ ...mazeRequest, operation: 'poster', folder }, fetcher);
    const backdrop = await details({ ...mazeRequest, operation: 'backdrop', folder }, fetcher);
    const info = await details({ ...mazeRequest, portraits: true, folder }, fetcher);
    for (const path of [poster.path, backdrop.path, info.cast[0].image]) {
      assert.ok(path.startsWith(join(folder, 'tvmaze-')));
      assert.deepEqual(await readFile(path), bytes);
    }
    assert.deepEqual(calls, [mazeBase, mazeImage, mazeBase, mazeBase + '/images', mazeImage,
      mazeBase + '?embed[]=seasons&embed[]=cast', mazeBase + '/episodes', mazeImage]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('scoped searches preview only the chosen description or artwork for an eligible title', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'loom-picker-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const query = { operation: 'search', kind: 'series', query: 'Fiction', folder };
  const fetcher = async url => {
    if (String(url).includes('/catalog/')) return Response.json({ metas: [meta] });
    if (String(url).includes('/meta/')) return Response.json({ meta });
    assert.equal(String(url), meta.poster);
    return new Response(Uint8Array.from([255, 216, 255, 0]));
  };
  const description = await details({ ...query, target: 'summary' }, fetcher);
  assert.deepEqual(description.matches, [{ title: 'Fiction', year: '2024', id, summary: 'First line' }]);
  const poster = await details({ ...query, target: 'poster' }, fetcher);
  assert.equal(poster.matches[0].id, id);
  assert.match(poster.matches[0].preview, /poster\.jpg$/);
  assert.deepEqual(await details({ ...query, target: 'backdrop' }, fetcher), { matches: [] });
});
