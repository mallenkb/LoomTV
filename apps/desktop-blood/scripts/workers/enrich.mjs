// Explicit lookups only. The caller supplies a known provider ID. File paths,
// titles and other metadata never enter a network request.
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const imageFields = {
  movie: { logo: 'hdmovielogo', backdrop: 'moviebackground', poster: 'movieposter' },
  series: { logo: 'hdtvlogo', backdrop: 'showbackground', poster: 'tvposter' },
};
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const jpeg = Buffer.from([255, 216, 255]);
class LookupError extends Error {}

async function read(url, fetcher, signal, limit, image = false) {
  const response = await fetcher(url, { redirect: 'error', credentials: 'omit', signal });
  if (!response.ok || response.redirected || !response.body ||
      Number(response.headers.get('content-length')) > limit) {
    // Discard diagnostics and stop a rejected download before consuming it.
    if (response.body?.cancel) await response.body.cancel().catch(() => {});
    if (response.status === 429) throw new LookupError('rate_limit');
    if (!image && [401, 403].includes(response.status)) throw new LookupError('credentials');
    if (response.status === 404) throw new LookupError('missing');
    throw new LookupError('unavailable');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new LookupError('unavailable');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

function ratings(data, imdb, kind) {
  const ids = [data.imdbid, data.imdb_id].filter(id => id != null);
  const types = [data.mediatype, data.type].filter(type => type != null);
  if (!ids.length || ids.some(id => id !== imdb) ||
      types.some(type => type !== kind && !(kind === 'series' && type === 'show')) ||
      !Array.isArray(data.ratings) || data.ratings.length > 100) throw new LookupError('unavailable');
  const score = source => {
    for (const row of data.ratings) {
      if (row?.source !== source || !['string', 'number'].includes(typeof row.value)) continue;
      const raw = String(row.value).trim();
      if (/^\d+(?:\.\d+)?$/.test(raw) && Number(raw) <= 100) return Math.round(Number(raw));
    }
    return 0;
  };
  const rotten_tomatoes = score('tomatoes');
  const metacritic = score('metacritic');
  return rotten_tomatoes || metacritic ? { rotten_tomatoes, metacritic } : { error: 'missing' };
}

function candidates(rows, key) {
  if (rows == null) return [];
  if (!Array.isArray(rows) || rows.length > 4096) throw new LookupError('unavailable');
  const images = [];
  for (const row of rows) {
    const source = row?.url;
    // Only direct CDN files, with no credentials, ports, URL parameters,
    // escaped path components or provider diagnostics in the second request.
    if (typeof source !== 'string' || source.length > 2048 || source.includes(key) ||
        !/^https:\/\/assets\.fanart\.tv\/[\w./-]+\.(?:png|jpe?g)$/i.test(source) ||
        source.includes('..')) continue;
    const language = !row.lang || row.lang === 'en' ? 1 : 0;
    const likes = Number(row.likes);
    images.push({ source, language, likes: Number.isFinite(likes) ? likes : 0 });
  }
  images.sort((a, b) => b.language - a.language || b.likes - a.likes);
  return [...new Set(images.map(image => image.source))].slice(0, 3);
}

async function artwork(rows, key, folder, operation, fetcher, signal) {
  const images = candidates(rows, key);
  if (!images.length) return { error: rows?.length ? 'unavailable' : 'missing' };
  for (const image of images) {
    let data;
    try {
      data = await read(new URL(image), fetcher, signal, 8 * 1024 * 1024, true);
    } catch (error) {
      if (error instanceof LookupError && error.message === 'missing') continue;
      throw error;
    }
    const ext = data.subarray(0, 8).equals(png) ? 'png' : data.subarray(0, 3).equals(jpeg) ? 'jpg' : '';
    if (!ext || data.includes(key)) throw new LookupError('unavailable');
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (!(await lstat(folder)).isDirectory()) throw new LookupError('unavailable');
    const dir = await mkdtemp(join(folder, 'fanart-'));
    const path = join(dir, operation + '.' + ext);
    try {
      await writeFile(path, data, { flag: 'wx', mode: 0o600, signal });
      return { path };
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }
  return { error: 'missing' };
}

export async function enrich(request, fetcher = fetch) {
  try {
    const { provider, kind, operation, api_key, imdb, tmdb, tvdb, folder } = request;
    if (kind !== 'movie' && kind !== 'series') return { error: 'unavailable' };
    const key = typeof api_key === 'string' ? api_key.trim() : '';
    if (!/^[\w.-]{1,512}$/.test(key)) return { error: 'credentials' };
    const signal = AbortSignal.timeout(15000);
    if (provider === 'mdblist' && operation === 'ratings') {
      if (typeof imdb !== 'string' || !/^tt\d{5,12}$/.test(imdb)) return { error: 'missing' };
      const url = new URL('https://api.mdblist.com/imdb/' + (kind === 'series' ? 'show/' : 'movie/') + imdb);
      url.searchParams.set('apikey', key);
      const data = JSON.parse(await read(url, fetcher, signal, 128 * 1024));
      return ratings(data, imdb, kind);
    }
    if (provider !== 'fanart' || typeof operation !== 'string' || !Object.hasOwn(imageFields[kind], operation) ||
        !isAbsolute(folder) || folder.includes('\0') || folder.includes(key)) return { error: 'unavailable' };
    const movie = kind === 'movie';
    const id = movie ? tmdb : tvdb;
    if (typeof id !== 'string' || !/^[1-9]\d{0,9}$/.test(id)) return { error: 'missing' };
    const url = new URL('https://webservice.fanart.tv/v3/' + (movie ? 'movies/' : 'tv/') + id);
    url.searchParams.set('api_key', key);
    const data = JSON.parse(await read(url, fetcher, signal, 2 * 1024 * 1024));
    const actual = movie ? data.tmdb_id : data.thetvdb_id;
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        (actual != null && String(actual) !== id)) return { error: 'unavailable' };
    return await artwork(data[imageFields[kind][operation]], key, folder, operation, fetcher, signal);
  } catch (error) {
    // Never expose upstream bodies, request URLs, environment paths or errors.
    return { error: error instanceof LookupError ? error.message : 'unavailable' };
  }
}

if (import.meta.main) {
  try {
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 32768) throw new Error();
    }
    process.stdout.write(JSON.stringify(await enrich(JSON.parse(input))));
  } catch {
    process.stdout.write(JSON.stringify({ error: 'unavailable' }));
  }
}
