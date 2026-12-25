// Lookups send the edited query or selected ID, media type, requested season numbers and provider credential.
// The local artwork directory is never used to construct a network request.
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { tvdbRecord, tvdbSearch } from './tvdb.mjs';
import { ProviderError, providerRecord, providerSearch } from './metadata-provider.mjs';

const cinemeta = 'https://v3-cinemeta.strem.io';
const tvmaze = 'https://api.tvmaze.com';
const numericId = /^[1-9]\d{0,9}$/;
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

function shape(meta, kind, people) {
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
    episodes, updated: Math.floor(Date.now() / 1000),
  };
}

async function read(url, fetcher, signal, imageLimit = 0, headers, body) {
  const res = await fetcher(url, { redirect: 'error', signal, headers, ...(body ? { method: 'POST', body } : {}) });
  if (body && res.status === 400) throw new ProviderError('credentials');
  if (!imageLimit && res.status === 429) throw new ProviderError('rate_limit');
  if (!imageLimit && (res.status === 401 || res.status === 403)) throw new ProviderError('credentials');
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

async function artwork(source, folder, fetcher, signal, type, provider) {
  const url = new URL(source);
  const hosts = provider === 'tmdb' ? ['image.tmdb.org']
    : provider === 'omdb' ? ['m.media-amazon.com', 'images-na.ssl-images-amazon.com', 'ia.media-imdb.com']
    : provider === 'tvdb' ? ['artworks.thetvdb.com']
    : provider === 'tvmaze' ? ['static.tvmaze.com']
    : ['images.metahub.space', 'image.tmdb.org', 'm.media-amazon.com', 'v3-cinemeta.strem.io'];
  if (provider === 'omdb' && (url.search || url.hash)) throw new Error('Invalid poster');
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !hosts.includes(url.hostname) || !isAbsolute(folder)) throw new Error('Unavailable artwork');
  const data = await read(url, fetcher, signal, (type === 'portrait' ? 2 : 8) * 1024 * 1024);
  const ext = data.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ? 'jpg'
    : data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'png' : '';
  if (!ext) throw new Error('Unsupported artwork');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  if (!(await lstat(folder)).isDirectory()) throw new Error('Invalid folder');
  const temp = await mkdtemp(join(folder, provider + '-'));
  const path = join(temp, type + '.' + ext);
  try {
    await writeFile(path, data, { flag: 'wx', mode: 0o600 });
    return { path };
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    throw error;
  }
}

function plainText(value) {
  if (typeof value !== 'string') return '';
  const entities = { amp: '&', quot: '"', apos: "'", '#39': "'", lt: '<', gt: '>', nbsp: ' ' };
  return value.slice(0, 8192).replace(/<[^<>]*>/g, ' ')
    .replace(/&(amp|quot|apos|#39|lt|gt|nbsp);/g, (_, key) => entities[key]);
}

async function search(request, fetcher, signal, apiRead) {
  const { provider = 'cinemeta', kind, query } = request;
  if (typeof query !== 'string' || !query.trim() || query.length > 256) throw new Error('Invalid search');
  const title = encodeURIComponent(query.trim());
  const maze = provider === 'tvmaze';
  const url = maze ? tvmaze + '/search/shows?q=' + title
    : cinemeta + '/catalog/' + kind + '/top/search=' + title + '.json';
  const keyedSearch = provider === 'tvdb' ? tvdbSearch : providerSearch;
  const catalog = apiRead ? { metas: await keyedSearch(request, apiRead) } : await read(url, fetcher, signal);
  const matches = [];
  for (const entry of list(maze ? catalog : catalog.metas)) {
    const item = maze ? entry?.show : entry;
    if (!item || (!maze && item.type && item.type !== kind)) continue;
    if (maze && !Number.isSafeInteger(item.id)) continue;
    const title = clean(item.name);
    const id = maze ? String(item.id) : imdb(item);
    if (!title || !(maze || provider === 'tmdb' || provider === 'tvdb' ? numericId : idPattern).test(id) || matches.some(m => m.id === id)) continue;
    matches.push({ title, year: year(maze ? { year: item.premiered } : item), id });
    if (matches.length === 10) break;
  }
  // Only an explicit, field-specific search requests previews. Keep the
  // ordinary title search lightweight and isolate failures to one result.
  const { target, folder } = request;
  if (!['summary', 'poster', 'backdrop', 'logo'].includes(target)) return { matches };
  const description = target === 'summary';
  if (!description && (!folder || !isAbsolute(folder))) throw new Error('Invalid artwork folder');
  const choices = await Promise.all(matches.slice(0, description ? 6 : 4).map(async match => {
    try {
      const result = await lookup({
        operation: description ? 'metadata' : target, provider, kind, id: match.id,
        folder: description ? '' : folder, portraits: false, seasons: [],
      }, fetcher, Boolean(apiRead), signal);
      if (description) return result.summary?.trim() ? { ...match, summary: result.summary } : null;
      return result.path ? { ...match, preview: result.path } : null;
    } catch { return null; }
  }));
  return { matches: choices.filter(Boolean) };
}

// Use the selected show's fixed API endpoints. Never follow URLs returned in
// _links, and only request the artwork gallery for explicit artwork downloads.
async function tvmazeRecord(id, operation, fetcher, signal) {
  const base = tvmaze + '/shows/' + id;
  const show = await read(base + (operation === 'metadata' ? '?embed[]=seasons&embed[]=cast' : ''), fetcher, signal);
  if (!Number.isSafeInteger(show?.id) || String(show.id) !== id || !clean(show.name)) throw new Error('Unexpected show');
  if (operation !== 'metadata') {
    const key = operation === 'backdrop' ? 'background' : 'poster';
    const poster = show.image?.original || show.image?.medium;
    if (key === 'poster' && poster) return { poster };
    const images = list(await read(base + '/images', fetcher, signal));
    const match = images.find(image => image?.type === key && image.main) || images.find(image => image?.type === key);
    return { [key]: match?.resolutions?.original?.url || match?.resolutions?.medium?.url };
  }
  const episodes = await read(base + '/episodes', fetcher, signal);
  const minutes = show.averageRuntime || show.runtime;
  return {
    name: show.name, year: show.premiered, genres: show.genres, status: show.status,
    description: plainText(show.summary), country: show.network?.country?.name || show.webChannel?.country?.name,
    runtime: Number.isInteger(minutes) && minutes > 0 && minutes < 1440 ? minutes + ' min' : '',
    rating: show.rating?.average,
    imdb: typeof show.externals?.imdb === 'string' && idPattern.test(show.externals.imdb) ? show.externals.imdb : '',
    tvdb: numericId.test(String(show.externals?.thetvdb)) ? String(show.externals.thetvdb) : '',
    cast: list(show._embedded?.cast).slice(0, 64).map(entry => ({
      name: entry?.person?.name, character: entry?.character?.name,
      photo: entry?.person?.image?.medium || entry?.person?.image?.original,
    })),
    videos: list(episodes).filter(ep => ep?.season > 0).slice(0, 1500).map(ep => ({
      name: ep.name, season: ep.season, episode: ep.number, overview: plainText(ep.summary),
      rating: ep.rating?.average, released: ep.airdate, runtime: ep.runtime,
    })),
  };
}

async function lookup(request, fetcher, keyed, signal = AbortSignal.timeout(18_000)) {
  const { operation, kind, id, folder, provider = 'cinemeta' } = request;
  const maze = provider === 'tvmaze';
  const tmdb = provider === 'tmdb';
  const tvdb = provider === 'tvdb';
  if (maze || tvdb ? kind !== 'series' : (!keyed && provider !== 'cinemeta') || !['movie', 'series'].includes(kind)) {
    throw new Error('Invalid provider or type');
  }
  const apiRead = keyed ? (url, headers, body) => read(url, fetcher, signal, 0, headers, body) : undefined;
  if (operation === 'search') return search(request, fetcher, signal, apiRead);
  const art = operation === 'poster' || operation === 'backdrop' || ((tmdb || tvdb) && operation === 'logo');
  if ((!art && operation !== 'metadata') || typeof id !== 'string' ||
      !(maze || tmdb || tvdb ? numericId : idPattern).test(id)) throw new Error('Invalid selection');
  let meta;
  if (keyed) {
    meta = await (tvdb ? tvdbRecord : providerRecord)(request, apiRead);
  } else if (maze) {
    meta = await tvmazeRecord(id, operation, fetcher, signal);
  } else {
    ({ meta } = await read(cinemeta + '/meta/' + kind + '/' + id + '.json', fetcher, signal));
    if (!meta || imdb(meta) !== id || !clean(meta.name) || (meta.type && meta.type !== kind)) {
      throw new Error('Unexpected title');
    }
  }
  if (art) {
    const source = operation === 'backdrop' ? meta.background : meta[operation];
    if (typeof source !== 'string' || !source.trim()) return { path: '' };
    return artwork(source, folder, fetcher, signal, operation, provider);
  }
  const people = credits(meta);
  const result = shape(meta, kind, people);
  if (keyed) {
    result.imdb = meta.imdb;
    if (tmdb) {
      result.tmdb = id;
      result.tvdb = meta.tvdb;
    } else if (tvdb) {
      result.tvdb = id;
      result.tmdb = meta.tmdb;
      result.tvmaze = meta.tvmaze;
    }
    result.studios = names(meta.studios);
    result.providers = names(meta.providers);
    result.scores = list(meta.scores);
  } else if (maze) {
    result.tvmaze = id;
    result.tvdb = meta.tvdb;
    result.imdb = meta.imdb;
    result.rating = rating(meta.rating);
  } else {
    result.imdb = id;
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
        actor.image = (await artwork(url, folder, fetcher, signal, 'portrait', provider)).path;
      }));
    }
  }
  return result;
}

export async function details(request, fetcher = fetch) {
  if (!['tmdb', 'omdb', 'tvdb'].includes(request.provider)) return lookup(request, fetcher, false);
  try {
    return await lookup(request, fetcher, true);
  } catch (error) {
    // Do not serialize a fetch error, its cause, or any provider-supplied text.
    return { error: error instanceof ProviderError ? error.message : 'unavailable' };
  }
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
