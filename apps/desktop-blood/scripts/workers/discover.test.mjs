import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { desktopJob, handle, numberEpisodes, resolution } from './discover.mjs';

const KEY = 'ab'.repeat(32);
const reply = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
function web(routes) {
  const seen = [];
  const fetch = async url => {
    seen.push(String(url));
    for (const [part, value] of routes) if (String(url).includes(part)) {
      if (value instanceof Error) throw value;
      return typeof value === 'function' ? value(String(url)) : reply(value);
    }
    return new Response('{}', { status: 404 });
  };
  return { seen, fetch };
}
const temporary = t => { const dir = mkdtempSync(join(tmpdir(), 'loom-discover-')); t.after(() => rmSync(dir, { recursive: true })); return dir; };
const manifest = extra => ({ id: 'org.example.shows', version: '1.0.0', name: 'Example shows', description: 'Made up', types: ['movie', 'series'],
  resources: ['catalog', 'meta', { name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt'] }],
  catalogs: [{ type: 'movie', id: 'top', name: 'Top', extra: [{ name: 'search' }, { name: 'skip' }, { name: 'genre', options: ['Drama'] }] }], ...extra });

test('Cinemeta merges one request per genre and follows the year catalog', async () => {
  const net = web([['genre=Drama', { metas: [{ id: 'tt1', name: 'One', genres: ['Drama'], releaseInfo: '2020', imdbRating: '7.5', poster: 'http://img.example/1.jpg' }] }],
    ['genre=War', { metas: [{ id: 'tt1', name: 'One', genres: ['Drama', 'War'] }, { id: 'tt2', name: 'Two', genres: ['War'] }, { id: 'bad', name: 'Skip' }] }],
    ['genre=1999', { metas: [{ id: 'tt3', name: 'Three', releaseInfo: '1999', genres: [] }, { id: 'tt4', name: 'Four', releaseInfo: '2001' }] }]]);
  const both = await handle({ do: 'browse', type: 'movie', section: 'trending', genres: ['Drama', 'War'] }, net);
  assert.deepEqual(both.items.map(item => item.id), ['tt1', 'tt2']);
  const year = await handle({ do: 'browse', type: 'tv', section: 'trending', year: '1999' }, net);
  assert.deepEqual(year.items.map(item => item.title), ['Three']);
  assert.ok(net.seen.at(-1).endsWith('/catalog/series/year/genre=1999.json'));
  const one = await handle({ do: 'browse', type: 'movie', genres: ['Drama'] }, net);
  assert.equal(one.items[0].rating, 7.5);
  assert.equal(one.items[0].poster, 'https://img.example/1.jpg');
});

test('TMDB is used with a key and filters by provider in every region', async () => {
  const net = web([['genre/movie/list', { genres: [{ id: 18, name: 'Drama' }] }],
    ['discover/movie', url => reply({ results: [{ id: url.includes('region=GB') ? 2 : 1, title: 'Film', genre_ids: [18], release_date: '2020-01-02', poster_path: '/a.jpg' }] })]]);
  const { items } = await handle({ do: 'browse', type: 'movie', section: 'top_rated', genres: ['Drama'], provider: '8', region: 'ALL', tmdb: 'secret' }, net);
  assert.equal(items.length, 2);
  assert.deepEqual(items[0].genres, ['Drama']);
  assert.equal(net.seen.filter(url => url.includes('discover/movie')).length, 4);
  assert.ok(net.seen.at(-1).includes('with_genres=18') && net.seen.at(-1).includes('sort_by=vote_average.desc'));
});

test('anime falls back from AniList to Jikan, and offline is reported as such', async () => {
  const net = web([['anilist', new Error('down')], ['jikan.moe/v4/top/anime', { data: [{ mal_id: 5, title: 'Show', year: 1998, episodes: 26, genres: [{ name: 'Action' }] }] }]]);
  const { items } = await handle({ do: 'browse', type: 'anime', section: 'trending' }, net);
  assert.equal(items[0].id, 'jikan:5');
  assert.equal(items[0].runtime, '26 eps');
  const gone = web([['', Object.assign(new Error('fetch failed'), { code: 'ENOTFOUND' })]]);
  assert.deepEqual(await handle({ do: 'browse', type: 'movie' }, gone), { error: 'offline' });
});

test('an add-on review checks the link and names what stays private', async () => {
  const net = web([['manifest.json', manifest()]]);
  const open = await handle({ do: 'review', url: 'stremio://shows.example/manifest.json' }, net);
  assert.equal(open.private, false);
  assert.equal(open.catalogs, 1);
  const closed = await handle({ do: 'review', url: 'https://shows.example/token=abc/manifest.json' }, net);
  assert.equal(closed.private, true);
  assert.equal(closed.origin, 'https://shows.example');
  await assert.rejects(handle({ do: 'review', url: 'http://shows.example/manifest.json' }, net), /uses HTTP/);
  await assert.rejects(handle({ do: 'review', url: 'https://shows.example/' }, net), /not an add-on manifest/);
  await assert.rejects(handle({ do: 'review', url: 'https://10.0.0.1/manifest.json' }, net), /could not read/);
  await assert.rejects(handle({ do: 'review', url: 'https://x.example/manifest.json' }, web([['x.example', manifest({ id: 'com.linvo.cinemeta' })]])), /built into LoomTV/);
});

test('a private add-on is encrypted on disk and its catalog pages', async t => {
  const dir = temporary(t);
  const net = web([['manifest.json', manifest()], ['/catalog/movie/top', { metas: [{ id: 'tt9', type: 'movie', name: 'Nine', genres: ['Drama'] }] }]]);
  const addon = { id: 'a1', url: 'https://shows.example/token=abc/manifest.json', private: true };
  assert.deepEqual(await handle({ do: 'install', dir, key: KEY, addon }, net), { ok: true });
  const file = join(dir, 'addons', readdirSync(join(dir, 'addons'))[0]);
  assert.ok(!readFileSync(file).includes('token=abc') && !readFileSync(file).includes('Example shows'));
  const before = net.seen.length;
  const page = await handle({ do: 'catalog', dir, key: KEY, addon, type: 'movie', catalog: 'top', query: 'nine', genre: 'Drama', offset: 0 }, net);
  assert.equal(page.items[0].title, 'Nine');
  assert.equal(net.seen.length, before + 1);
  assert.ok(net.seen.at(-1).includes('/token=abc/catalog/movie/top/'));
  const { catalogs } = await handle({ do: 'catalogs', dir, key: KEY, addon }, net);
  assert.deepEqual(catalogs[0], { id: 'top', type: 'movie', name: 'Top', search: true, needs: [], genres: ['Drama'], skip: true });
});

test('sources leave torrents out, keep headers and name slow add-ons', async t => {
  const dir = temporary(t);
  const net = web([['a.example/manifest.json', manifest()], ['b.example/manifest.json', manifest({ id: 'org.example.slow' })],
    ['b.example/stream', () => new Promise(() => {})],
    ['a.example/stream', { streams: [{ infoHash: 'a'.repeat(40), name: 'Torrent' },
      { url: 'https://v.example/a.mp4', name: 'Direct 1080p', description: 'File\n1.5 GB' },
      { url: 'https://v.example/b.mp4', name: '4K', behaviorHints: { proxyHeaders: { request: { Referer: 'https://a.example/' } } } },
      { externalUrl: 'https://watch.example/x', name: 'Watch' }] }]]);
  const addons = [{ id: 'a', url: 'https://a.example/manifest.json' }, { id: 'b', url: 'https://b.example/manifest.json' }];
  const { groups, waiting } = await handle({ do: 'sources', dir, type: 'movie', video: 'tt1', addons }, { ...net, wait: 80 });
  assert.deepEqual(waiting, ['b']);
  const [direct, headers, page] = groups[0].sources;
  assert.equal(groups[0].sources.length, 3);
  assert.equal(direct.quality, '1080');
  assert.equal(direct.size, 1536);
  assert.deepEqual(headers.headers, ['referer: https://a.example/']);
  assert.equal(headers.kind, 'play');
  assert.equal(page.kind, 'web');
  assert.equal(page.host, 'watch.example');
});

test('details come from the add-on first and are completed by Cinemeta', async t => {
  const dir = temporary(t);
  const net = web([['a.example/manifest.json', manifest()], ['a.example/meta', { meta: { id: 'tt1', type: 'series', name: 'Show', videos: [
    { id: 'tt1:1:2', title: 'Two', season: 1, episode: 2 }, { id: 'tt1:x', title: 'Loose', season: 1 }] } }],
  ['v3-cinemeta', { meta: { id: 'tt1', name: 'Show', description: 'A longer description', runtime: '40 min' } }]]);
  const reply = await handle({ do: 'detail', dir, item: { id: 'tt1', type: 'tv', title: 'Show' }, addon: { id: 'a', url: 'https://a.example/manifest.json' } }, net);
  assert.equal(reply.item.about, 'A longer description');
  assert.deepEqual(reply.episodes.map(entry => `${entry.season}:${entry.episode} ${entry.title}`), ['1:1 Loose', '1:2 Two']);
});

test('episode numbers stay unique and specials come last', () => {
  const placed = numberEpisodes([{ season: 0, episode: 1 }, { season: 1, episode: 1 }, { season: 1, episode: 1 }]);
  assert.deepEqual(placed.map(entry => [entry.season, entry.episode]), [[1, 1], [1, 2], [0, 1]]);
  assert.equal(resolution({ name: 'WEB 1920x1080' }), '1080');
  assert.equal(resolution({ name: 'Plain' }), 'unknown');
});

test('Blood displays ranked series results and sends a search once encoded', async () => {
  const net = web([['catalog/series', { metas: [{ id: 'tt1', name: 'Example Show', imdbRating: '7.5', poster: 'https://images.metahub.space/poster/tt1.jpg' }] }]]);
  const result = await desktopJob({ cmd: 'browse', kind: 'series', query: 'Example Show' }, net);
  assert.match(net.seen[0], /search=Example%20Show/);
  assert.equal(result.rows[0].kind, 'series');
  assert.equal(result.rows[0].rating, '7.5');
  assert.equal(result.rows[0].poster, 'https://images.metahub.space/poster/tt1.jpg');
});

test('Blood verifies the reviewed manifest and never returns its configured URL as a preference', async t => {
  const dir = temporary(t);
  const url = 'https://shows.example/config=sample/manifest.json';
  const net = web([['manifest.json', manifest()]]);
  const result = await desktopJob({ cmd: 'review', url }, net);
  assert.equal(result.configured, true);
  assert.equal(result.origin, 'https://shows.example');
  assert.ok(!JSON.stringify(result).includes('config=sample'));
  const request = { cmd: 'install', url, dir, key: KEY, id: 'a1', approval: result.approval };
  await assert.rejects(desktopJob(request, web([['manifest.json', manifest({ version: '2.0.0' })]])), /changed/);
  assert.deepEqual(await desktopJob(request, net), { ok: true });
  assert.ok(!readFileSync(join(dir, 'addons', 'a1')).includes('config=sample'));
  const catalogs = await desktopJob({ ...request, cmd: 'catalogs', approval: '' }, net);
  assert.equal(catalogs.rows[0].kind, 'movie');
  await desktopJob({ cmd: 'forget', dir, id: 'a1' }, net);
  assert.deepEqual(readdirSync(join(dir, 'addons')), []);
});

test('desktop torrent review keeps only the validated descriptor and never contacts the service', async t => {
  const dir = temporary(t);
  const infoHash = 'b'.repeat(40);
  const net = web([['manifest.json', manifest()], ['stream/', { streams: [
    { name: 'Example', infoHash, fileIdx: 2 }, { name: 'Invalid', infoHash: 'bad' },
    { externalUrl: 'https://external.example/' }, { url: 'https://media.example/movie.mp4', name: 'Direct' },
  ] }]]);
  const result = await desktopJob({ cmd: 'sources', dir, kind: 'movie', video: 'tt1', id: 'a', url: 'https://a.example/manifest.json' }, net);
  assert.equal(result.rows.length, process.platform === 'darwin' ? 2 : 1);
  assert.equal(result.rows[0].url, 'https://media.example/movie.mp4');
  if (process.platform === 'darwin') {
    assert.equal(result.rows[1].hash, infoHash);
    assert.equal(result.rows[1].file, 3);
    assert.equal(result.rows[1].url, undefined);
  }
  assert.equal(net.seen.length, 2);
});
