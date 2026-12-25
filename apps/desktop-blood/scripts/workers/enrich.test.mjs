import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { enrich } from './enrich.mjs';

const fanart = {
  provider: 'fanart', operation: 'poster', kind: 'movie', api_key: 'fixture-key',
  imdb: 'tt0000042', tmdb: '42', tvdb: '97',
};
const mdb = { ...fanart, provider: 'mdblist', operation: 'ratings' };
const missing = { error: 'missing' };
const unavailable = { error: 'unavailable' };
const cdn = 'https://assets.fanart.tv/fanart/';
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
const jpeg = Buffer.from([255, 216, 255, 217]);

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'loom-enrich-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('Fanart movie and series routes keep credentials and local paths out of CDN requests', async t => {
  const folder = await fixture(t);
  for (const [kind, id, path, fields] of [
    ['movie', '42', 'movies', ['movieposter', 'moviebackground', 'hdmovielogo']],
    ['series', '97', 'tv', ['tvposter', 'showbackground', 'hdtvlogo']],
  ]) {
    for (const [index, operation] of ['poster', 'backdrop', 'logo'].entries()) {
      const image = operation === 'logo' ? png : jpeg;
      const ext = operation === 'logo' ? 'png' : 'jpg';
      const urls = [];
      const result = await enrich({ ...fanart, kind, operation, folder }, async (url, options) => {
        urls.push(url.href);
        assert.equal(options.redirect, 'error');
        assert.equal(options.credentials, 'omit');
        assert.equal(options.headers, undefined);
        assert.ok(options.signal instanceof AbortSignal);
        if (urls.length > 1) return new Response(image);
        return Response.json({
          [kind === 'movie' ? 'tmdb_id' : 'thetvdb_id']: Number(id),
          [fields[index]]: [
            { url: cdn + 'foreign.jpg', likes: 500, lang: 'de' },
            { url: cdn + 'lower.jpg', likes: 4, lang: 'en' },
            { url: cdn + 'winning.' + ext, likes: '21', lang: 'en' },
          ],
        });
      });
      assert.deepEqual(urls, ['https://webservice.fanart.tv/v3/' + path + '/' + id + '?api_key=fixture-key',
        cdn + 'winning.' + ext]);
      const parts = relative(folder, result.path).split(sep);
      assert.equal(parts.length, 2);
      assert.match(parts[0], /^fanart-[A-Za-z0-9]{6}$/);
      assert.equal(parts[1], operation + '.' + ext);
      assert.deepEqual(await readFile(result.path), image);
      if (process.platform !== 'win32') assert.equal((await stat(result.path)).mode & 0o777, 0o600);
    }
  }
});

test('Fanart retries a different candidate after a missing image without duplicate downloads', async t => {
  const folder = await fixture(t);
  const urls = [];
  const result = await enrich({ ...fanart, folder }, async url => {
    urls.push(url.href);
    if (urls.length === 1) return Response.json({ movieposter: ['gone', 'gone', 'next'].map(name => ({ url: cdn + name + '.png' })) });
    return url.href.endsWith('gone.png') ? new Response(null, { status: 404 }) : new Response(png);
  });
  assert.deepEqual(urls.slice(1), [cdn + 'gone.png', cdn + 'next.png']);
  assert.deepEqual(await readFile(result.path), png);
});

test('MDBList checks identity and type, selects critic ratings, and rounds to bounded percentages', async () => {
  for (const kind of ['movie', 'series']) {
    const type = kind === 'series' ? 'show' : 'movie';
    const result = await enrich({ ...mdb, kind }, async (url, options) => {
      assert.equal(url.href, 'https://api.mdblist.com/imdb/' + type + '/tt0000042?apikey=fixture-key');
      assert.equal(options.redirect, 'error');
      return Response.json({ imdb_id: mdb.imdb, mediatype: type, ratings: [
        { source: 'popcorn', value: 77 }, { source: 'tomatoesaudience', value: '92' },
        { source: 'metacritic', value: 66.7 }, { source: 'tomatoes', value: '83' },
      ] });
    });
    assert.deepEqual(result, { rotten_tomatoes: 83, metacritic: 67 });
  }
  const record = { imdbid: mdb.imdb, type: 'movie', ratings: [{ source: 'tomatoes', value: 90 }] };
  const lookup = data => enrich(mdb, async () => Response.json(data));
  assert.deepEqual(await lookup(record), { rotten_tomatoes: 90, metacritic: 0 });
  for (const change of [{ imdbid: 'tt1234567' }, { imdbid: null }, { type: 'series' }, { ratings: Array(101).fill(null) }]) {
    assert.deepEqual(await lookup({ ...record, ...change }), unavailable);
  }
  for (const value of ['90%', 'NaN', -2, 101, null, true]) {
    assert.deepEqual(await lookup({ ...record, ratings: [{ source: 'metacritic', value }] }), missing);
  }
});

test('invalid provider, operation, credentials, ID or storage path never send a request', async t => {
  const folder = await fixture(t);
  let calls = 0;
  const fetcher = async () => { calls++; return Response.json({}); };
  for (const [input, error] of [
    [{ provider: 'unknown' }, 'unavailable'], [{ operation: '../poster' }, 'unavailable'],
    [{ operation: ['logo'] }, 'unavailable'], [{ operation: 'ratings' }, 'unavailable'], [{ kind: 'chapter' }, 'unavailable'],
    [{ api_key: ' ' }, 'credentials'], [{ api_key: 'a\nb' }, 'credentials'],
    [{ folder: './relative' }, 'unavailable'], [{ tmdb: '42?token=1' }, 'missing'],
    [{ kind: 'series', tvdb: '0' }, 'missing'], [{ ...mdb, imdb: 'tt../1' }, 'missing'],
  ]) assert.deepEqual(await enrich({ ...fanart, folder, ...input }, fetcher), { error });
  assert.equal(calls, 0);
});

test('disallowed artwork URLs, echoed keys, malformed images and wrong titles cannot produce files', async t => {
  const folder = await fixture(t);
  const movieposter = [
    'http://assets.fanart.tv/poster.png', 'https://assets.fanart.tv.example.invalid/path.jpg',
    'https://assets.fanart.tv:8443/poster.jpg', 'https://user@assets.fanart.tv/poster.jpg',
    'https://127.0.0.1/poster.png', cdn + 'test.png?x=1', cdn + 'test.png#abc',
    cdn + 'fixture-key.png', cdn + '%66ixture-key.png', cdn + 'test.svg',
  ].map(url => ({ url }));
  let calls = 0;
  assert.deepEqual(await enrich({ ...fanart, folder }, async () => { calls++; return Response.json({ movieposter }); }), unavailable);
  assert.equal(calls, 1);
  const valid = { movieposter: [{ url: cdn + 'valid.png' }] };
  for (const payload of [new Response('<html>'), new Response(Buffer.concat([png, Buffer.from('fixture-key')])),
    new Response(png, { headers: { 'content-length': String(8 * 1024 * 1024 + 1) } })]) {
    assert.deepEqual(await enrich({ ...fanart, folder }, async url => url.origin === 'https://assets.fanart.tv' ? payload : Response.json(valid)), unavailable);
  }
  assert.deepEqual(await enrich({ ...fanart, folder }, async () => Response.json({ ...valid, tmdb_id: 13 })), unavailable);
  assert.deepEqual(await readdir(folder), []);
});

test('symlinks cannot substitute for the requested output folder', { skip: process.platform === 'win32' }, async t => {
  const folder = await fixture(t);
  const alias = join(folder, 'link');
  await symlink(folder, alias);
  const result = await enrich({ ...fanart, folder: alias }, async url => url.origin === 'https://assets.fanart.tv'
    ? new Response(png) : Response.json({ movieposter: [{ url: cdn + 'valid.png' }] }));
  assert.deepEqual(result, unavailable);
  assert.deepEqual(await readdir(folder), ['link']);
});

test('bounded responses and failure mapping do not echo credentials or upstream diagnostics', async t => {
  const folder = await fixture(t);
  for (const request of [mdb, { ...fanart, folder }]) {
    for (const [status, error] of [[401, 'credentials'], [403, 'credentials'], [429, 'rate_limit'],
      [404, 'missing'], [302, 'unavailable'], [500, 'unavailable']]) {
      assert.deepEqual(await enrich(request, async () => new Response('fixture-key', { status })), { error });
    }
    assert.deepEqual(await enrich(request, async url => { throw new Error(url.href); }), unavailable);
    assert.deepEqual(await enrich(request, async () => new Response('invalid fixture-key')), unavailable);
  }
  const stream = new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array(65536)); controller.enqueue(new Uint8Array(65537)); controller.close();
  } });
  assert.deepEqual(await enrich(mdb, async () => new Response(stream)), unavailable);
});
