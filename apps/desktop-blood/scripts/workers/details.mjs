// Only the edited search text, media type and selected IMDb ID leave the app.
// The local artwork directory is never used to construct a network request.
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const provider = 'https://v3-cinemeta.strem.io';
const idPattern = /^tt\d{7,12}$/;
const list = value => Array.isArray(value) ? value : [];
const clean = (value, length = 180) => typeof value === 'string'
  ? value.replace(/\p{C}|\s/gu, ' ').replace(/ +/g, ' ').trim().slice(0, length).toWellFormed() : '';
const names = value => [...new Set(list(value).map(v => clean(v?.name ?? v, 90)).filter(Boolean))].slice(0, 16);
const rating = n => Number(n) > 0 && Number(n) <= 10 ? Math.round(Number(n) * 10) : 0;
const year = item => String(item.year ?? item.releaseInfo ?? '').match(/^(?:18|19|20)\d\d/)?.[0] ?? '';
const imdb = item => clean(item.imdb_id || item.id);
function credits(meta) {
  const people = new Map();
  for (const person of list(meta.app_extras?.cast).length ? meta.app_extras.cast : list(meta.cast)) {
    const name = clean(person?.name ?? person, 90);
    if (name && !people.has(name)) people.set(name, person);
    if (people.size === 16) break;
  }
  return people;
}

function shape(meta, kind, id, people) {
  if (!meta || imdb(meta) !== id || !clean(meta.name) || (meta.type && meta.type !== kind)) {
    throw new Error('Unexpected title');
  }
  const genres = names(meta.genres);
  const trailer = list(meta.trailers).find(t => /^[a-zA-Z0-9_-]{11}$/.test(t?.source) &&
    (!t.type || clean(t.type).toLowerCase() === 'trailer'));
  const episodes = [];
  const orders = new Set();
  if (kind === 'series') {
    for (const ep of list(meta.videos)) {
      if (!Number.isInteger(ep?.season) || !Number.isInteger(ep.episode) ||
          ep.season < 0 || ep.season > 99 || ep.episode < 1 || ep.episode > 999) continue;
      const order = ep.season * 1000 + ep.episode;
      if (orders.has(order)) continue;
      orders.add(order);
      episodes.push({
        order, title: clean(ep.name || ep.title), summary: clean(ep.overview || ep.description, 600),
        air_date: clean(ep.released).match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? '',
        rating: rating(ep.rating), runtime: Number.isInteger(ep.runtime) && ep.runtime > 0 && ep.runtime < 1440 ? ep.runtime : 0,
      });
      if (episodes.length === 1500) break;
    }
  }
  const cast = Array.from(people, ([name, person]) => ({
    name, role: clean(person.character || person.role || person.asCharacter, 90),
  }));
  return {
    key: '', title: clean(meta.name), year: year(meta), kind: kind === 'series' ? 'Series' : 'Movie',
    summary: clean(meta.description, 1800), tagline: clean(meta.tagline), rating: rating(meta.imdbRating),
    content_rating: clean(meta.certification || meta.mpaaRating, 30), runtime: clean(meta.runtime, 30),
    status: clean(meta.status, 60), genres, cast,
    crew: names(meta.director).map(name => ({ name, role: 'Director' })),
    anime: genres.some(g => /^anime$/i.test(g)) || (genres.includes('Animation') && /\bJapan\b/i.test(clean(meta.country))),
    trailer: trailer ? 'https://www.youtube.com/watch?v=' + trailer.source : '',
    episodes, imdb: id, updated: Math.floor(Date.now() / 1000),
  };
}

async function read(url, fetcher, signal, imageLimit = 0) {
  const res = await fetcher(url, { redirect: 'error', signal });
  const limit = imageLimit || 4 * 1024 * 1024;
  if (!res.ok || Number(res.headers.get('content-length')) > limit) throw new Error('Unavailable');
  const parts = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > limit) throw new Error('Too large');
    parts.push(chunk);
  }
  const data = Buffer.concat(parts);
  return imageLimit ? data : JSON.parse(data.toString('utf8'));
}

async function artwork(source, folder, fetcher, signal, type) {
  const url = new URL(source);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !['images.metahub.space', 'image.tmdb.org', 'm.media-amazon.com', 'v3-cinemeta.strem.io'].includes(url.hostname) ||
      !isAbsolute(folder)) throw new Error('Unavailable artwork');
  const data = await read(url, fetcher, signal, (type === 'portrait' ? 2 : 8) * 1024 * 1024);
  const ext = data.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ? 'jpg'
    : data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'png' : '';
  if (!ext) throw new Error('Unsupported artwork');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  if (!(await lstat(folder)).isDirectory()) throw new Error('Invalid folder');
  const temp = await mkdtemp(join(folder, 'cinemeta-'));
  const path = join(temp, type + '.' + ext);
  try {
    await writeFile(path, data, { flag: 'wx', mode: 0o600 });
    return { path };
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    throw error;
  }
}

export async function details(request, fetcher = fetch) {
  const { operation, kind, query, id, folder } = request;
  const signal = AbortSignal.timeout(18_000);
  if (!['movie', 'series'].includes(kind)) throw new Error('Invalid type');
  if (operation === 'search') {
    if (typeof query !== 'string' || !query.trim() || query.length > 256) throw new Error('Invalid search');
    const url = provider + '/catalog/' + kind + '/top/search=' + encodeURIComponent(query.trim()) + '.json';
    const catalog = await read(url, fetcher, signal);
    const matches = [];
    for (const item of list(catalog.metas)) {
      if (!item || (item.type && item.type !== kind)) continue;
      const title = clean(item.name), id = imdb(item);
      if (!title || !idPattern.test(id) || matches.some(m => m.id === id)) continue;
      matches.push({ title, year: year(item), id });
      if (matches.length === 10) break;
    }
    return { matches };
  }
  if (!['metadata', 'poster', 'backdrop'].includes(operation) || typeof id !== 'string' || !idPattern.test(id)) {
    throw new Error('Invalid selection');
  }
  const { meta } = await read(provider + '/meta/' + kind + '/' + id + '.json', fetcher, signal);
  const people = credits(meta ?? {});
  const result = shape(meta, kind, id, people);
  if (operation === 'poster' || operation === 'backdrop') {
    const source = operation === 'backdrop' ? meta.background : meta.poster;
    if (typeof source !== 'string' || !source.trim()) return { path: '' };
    return artwork(source, folder, fetcher, signal, operation);
  }
  if (request.portraits === true && typeof folder === 'string' && isAbsolute(folder)) {
    // Only trust images attached to the selected title's own credits.
    const cast = result.cast.slice(0, 12);
    for (let i = 0; i < cast.length && !signal.aborted; i += 3) {
      await Promise.allSettled(cast.slice(i, i + 3).map(async actor => {
        const person = people.get(actor.name);
        const source = person.photo || person.image || person.profile || person.profile_path;
        if (typeof source !== 'string') return;
        const url = /^\/[a-zA-Z0-9_-]+\.(?:jpg|png)$/i.test(source)
          ? 'https://image.tmdb.org/t/p/w185' + source : source;
        actor.image = (await artwork(url, folder, fetcher, signal, 'portrait')).path;
      }));
    }
  }
  return result;
}

if (import.meta.main) {
  try {
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 32768) throw new Error('Invalid request');
    }
    process.stdout.write(JSON.stringify(await details(JSON.parse(input))));
  } catch {
    process.exitCode = 1;
  }
}
