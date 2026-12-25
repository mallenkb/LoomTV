// The online catalogs behind Discover: Cinemeta, TMDB with a key, AniList and
// Jikan. The requests and their order follow Electron's Discover page.
import { mapLimit, request } from './live-lib.mjs';

export const LIMIT = 30;
export const REGIONS = ['US', 'GB', 'CA', 'AU'];
const CINEMETA = 'https://v3-cinemeta.strem.io';
const TMDB = 'https://api.themoviedb.org/3';
const SECTIONS = {
  movie: { trending: 'trending/movie/day', popular: 'movie/popular', top_rated: 'movie/top_rated', new: 'movie/upcoming' },
  tv: { trending: 'trending/tv/day', popular: 'tv/popular', top_rated: 'tv/top_rated', new: 'tv/on_the_air' },
};
const ANILIST_SORT = { trending: 'TRENDING_DESC', popular: 'POPULARITY_DESC', top_rated: 'SCORE_DESC', new: 'START_DATE_DESC' };
const ANIME_GENRES = {
  Action: [28, 10759], Adventure: [12, 10759], Comedy: [35], Drama: [18], Fantasy: [14, 10765],
  Horror: [27], Mystery: [9648], Romance: [10749], 'Sci-Fi': [878, 10765], Thriller: [53],
};
const MEDIA_FIELDS = `id title { userPreferred english native } description(asHtml: false) genres averageScore format duration episodes
  startDate { year } coverImage { extraLarge large } trailer { id site }`;

export const text = (value, limit = 4000) => typeof value === 'string'
  ? value.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, limit) : '';
const plain = value => text(String(value || '').replace(/<[^>]*>/g, ' ')
  .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
export const secure = value => {
  const url = typeof value === 'string' ? value.trim().replace(/^http:\/\//i, 'https://') : '';
  return url.startsWith('https://') && url.length <= 4096 ? url : '';
};
const yearOf = (...values) => {
  for (const value of values) {
    const match = /(19|20)\d{2}/.exec(String(value ?? ''));
    if (match) return match[0];
  }
  return '';
};
const list = value => Array.isArray(value) ? value : [];
const names = value => list(value).map(entry => text(entry, 80)).filter(Boolean);

export function card(value) {
  return {
    id: '', imdb: '', type: 'movie', title: '', year: '', runtime: '', rating: 0, poster: '', backdrop: '', logo: '',
    about: '', genres: [], cast: [], trailer: '', ...value,
  };
}

async function json(url, init, deps) {
  const response = await request(url, init, { timeoutMs: 15_000, maxBytes: 4 * 1024 * 1024 }, deps);
  if (!response.ok) throw new Error(`provider ${response.status}`);
  return response.json();
}

export function fromMeta(meta, type) {
  const rating = Number(meta.imdbRating);
  return card({
    id: text(meta.id, 200), imdb: /^tt\d+$/.test(meta.id) ? meta.id : '', type,
    title: text(meta.name, 300), year: yearOf(meta.releaseInfo, meta.released) || text(meta.releaseInfo, 20),
    runtime: text(meta.runtime, 40), rating: rating > 0 && rating <= 10 ? rating : 0,
    poster: secure(meta.poster), backdrop: secure(meta.background), logo: secure(meta.logo),
    about: plain(meta.description), genres: names(meta.genres ?? meta.genre),
    cast: names(meta.cast).slice(0, 12), trailer: youtube(list(meta.trailers)[0]?.source),
  });
}
const youtube = id => /^[A-Za-z0-9_-]{11}$/.test(id || '') ? `https://www.youtube.com/watch?v=${id}` : '';

// Cinemeta

const cinemeta = (path, deps) => json(`${CINEMETA}/${path}`, {}, deps);

export async function cinemetaGenres(type, deps) {
  const manifest = await cinemeta('manifest.json', deps);
  const kind = type === 'tv' ? 'series' : 'movie';
  return names(list(manifest.catalogs).find(entry => entry.type === kind && entry.id === 'top')?.genres);
}

async function cinemetaCatalog({ type, section, query, genres, year }, deps) {
  const kind = type === 'tv' ? 'series' : 'movie';
  const catalog = query ? 'top' : year || section === 'new' ? 'year' : section === 'top_rated' ? 'imdbRating' : 'top';
  const groups = catalog === 'year' ? [year || String(new Date().getFullYear())] : genres.length ? genres : [''];
  const found = new Map();
  for (const group of groups) {
    const extras = [query && `search=${encodeURIComponent(query)}`, group && `genre=${encodeURIComponent(group)}`].filter(Boolean).join('&');
    const reply = await cinemeta(`catalog/${kind}/${catalog}${extras ? `/${extras}` : ''}.json`, deps);
    if (!Array.isArray(reply?.metas)) throw new Error('unreadable catalog');
    for (const meta of reply.metas) if (/^tt\d+$/.test(meta?.id) && text(meta.name)) found.set(meta.id, fromMeta(meta, type));
  }
  return [...found.values()].filter(item => (!genres.length || matches(item, genres)) && (!year || item.year === year));
}
const matches = (item, genres) => item.genres.some(genre => genres.some(name => name.toLowerCase() === genre.toLowerCase()));

export async function cinemetaMeta(type, id, deps) {
  const reply = await cinemeta(`meta/${type === 'movie' ? 'movie' : 'series'}/${encodeURIComponent(id)}.json`, deps);
  return reply?.meta && typeof reply.meta === 'object' ? reply.meta : null;
}

// TMDB

function tmdb(path, query, credential, deps) {
  const url = new URL(`${TMDB}/${path}`);
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, String(value));
  // A v4 token is a JWT and travels in a header. A v3 key is a query value.
  const bearer = credential.startsWith('eyJ');
  if (!bearer) url.searchParams.set('api_key', credential);
  return json(url.href, bearer ? { headers: { authorization: `Bearer ${credential}` } } : {}, deps);
}
const picture = (path, size) => /^\/[\w.-]+$/.test(path || '') ? `https://image.tmdb.org/t/p/${size}${path}` : '';

function fromTmdb(media, type, genres = new Map()) {
  return card({
    id: String(media.id), type, title: text(media.title || media.name, 300) || 'Unknown title',
    year: yearOf(type === 'movie' ? media.release_date : media.first_air_date),
    rating: Number(media.vote_average) || 0, poster: picture(media.poster_path, 'w500'),
    backdrop: picture(media.backdrop_path, 'w1280') || picture(media.poster_path, 'w1280'),
    about: plain(media.overview), genres: list(media.genre_ids).map(id => genres.get(id) || String(id)),
  });
}

async function tmdbGenreMap(type, credential, deps) {
  const reply = await tmdb(`genre/${type}/list`, {}, credential, deps);
  return new Map(list(reply.genres).map(genre => [genre.id, text(genre.name, 80)]));
}

const PROVIDERS = ['Netflix', 'Hulu', 'Disney+', 'Prime Video', 'Max', 'Paramount+', 'Apple TV+', 'Peacock', 'MGM+', 'Crunchyroll', 'Discovery+', 'AMC+', 'BritBox'];
function providerName(value) {
  const name = text(value, 80);
  const low = name.toLowerCase();
  if (low.startsWith('netflix')) return 'Netflix';
  if (low.startsWith('hulu')) return 'Hulu';
  if (low.startsWith('disney')) return 'Disney+';
  if (low.includes('prime video')) return 'Prime Video';
  if (low === 'max' || low.startsWith('hbo max') || low.startsWith('max ')) return 'Max';
  if (low.startsWith('paramount')) return 'Paramount+';
  if (low === 'apple tv' || low.startsWith('apple tv plus') || low.startsWith('apple tv+')) return 'Apple TV+';
  if (low.startsWith('peacock')) return 'Peacock';
  if (low.startsWith('mgm')) return 'MGM+';
  if (low.startsWith('crunchyroll')) return 'Crunchyroll';
  if (low.startsWith('discovery')) return 'Discovery+';
  if (low.startsWith('amc')) return 'AMC+';
  if (low.startsWith('britbox')) return 'BritBox';
  return name;
}
const regions = region => region === 'ALL' ? REGIONS : [REGIONS.includes(region) ? region : 'US'];

export async function tmdbProviders(type, region, credential, deps) {
  const replies = await Promise.all(regions(region).map(code => tmdb(`watch/providers/${type}`, { watch_region: code }, credential, deps)));
  const groups = new Map();
  const rank = name => { const at = PROVIDERS.indexOf(name); return at < 0 ? PROVIDERS.length : at; };
  replies.flatMap(reply => list(reply.results)).filter(entry => Number.isFinite(entry?.provider_id) && text(entry.provider_name))
    .sort((a, b) => (a.display_priority ?? 1e9) - (b.display_priority ?? 1e9) || rank(providerName(a.provider_name)) - rank(providerName(b.provider_name)))
    .forEach(entry => {
      const name = providerName(entry.provider_name);
      groups.set(name, [...new Set([...(groups.get(name) || []), entry.provider_id])]);
    });
  return [...groups].map(([label, ids]) => ({ label, value: ids.join(',') }));
}

async function tmdbCatalog({ type, section, query, genres, year, provider, region }, credential, deps) {
  const map = await tmdbGenreMap(type, credential, deps);
  const ids = genres.map(name => [...map].find(([, label]) => label.toLowerCase() === name.toLowerCase())?.[0]).filter(Boolean);
  const filtered = !query && (ids.length || year || provider);
  const date = type === 'movie' ? 'primary_release_date' : 'first_air_date';
  const search = query ? { query, include_adult: false } : filtered ? {
    include_adult: false,
    sort_by: section === 'top_rated' ? 'vote_average.desc' : section === 'new' ? `${date}.desc` : 'popularity.desc',
    ...(ids.length ? { with_genres: ids.join(',') } : {}),
    ...(year ? { [`${date}.gte`]: `${year}-01-01`, [`${date}.lte`]: `${year}-12-31` } : {}),
    ...(provider ? { with_watch_providers: provider, with_watch_monetization_types: 'flatrate' } : {}),
  } : {};
  const path = query ? `search/${type}` : filtered ? `discover/${type}` : SECTIONS[type][section];
  const places = filtered && provider ? regions(region) : [''];
  const replies = await Promise.all(places.map(code => tmdb(path, { ...search, ...(code ? { watch_region: code } : {}), page: 1 }, credential, deps)));
  const seen = new Map();
  for (const media of replies.flatMap(reply => list(reply.results))) if (!seen.has(media.id)) seen.set(media.id, fromTmdb(media, type, map));
  let items = [...seen.values()].slice(0, LIMIT);
  if (query) {
    items = items.filter(item => (!genres.length || matches(item, genres)) && (!year || item.year === year));
    if (provider) {
      const wanted = provider.split(',');
      const keep = await mapLimit(items, 4, item => tmdb(`${type}/${item.id}/watch/providers`, {}, credential, deps)
        .then(reply => regions(region).some(code => list(reply.results?.[code]?.flatrate).some(entry => wanted.includes(String(entry.provider_id)))), () => false));
      items = items.filter((_, index) => keep[index]);
    }
  }
  return items;
}

export async function tmdbDetail(type, id, credential, deps) {
  const reply = await tmdb(`${type}/${encodeURIComponent(id)}`, { append_to_response: 'credits,images,videos,external_ids' }, credential, deps);
  const video = list(reply.videos?.results).filter(entry => entry.site === 'YouTube')
    .sort((a, b) => (b.type === 'Trailer') - (a.type === 'Trailer'))[0];
  const logo = list(reply.images?.logos).find(entry => entry.iso_639_1 === 'en') || list(reply.images?.logos)[0];
  const imdb = reply.imdb_id || reply.external_ids?.imdb_id || '';
  return card({
    ...fromTmdb(reply, type), id: String(id), imdb: /^tt\d+$/.test(imdb) ? imdb : '',
    runtime: reply.runtime > 0 ? `${reply.runtime}m` : '', genres: list(reply.genres).map(genre => text(genre.name, 80)).filter(Boolean),
    cast: list(reply.credits?.cast).map(person => text(person.name, 80)).filter(Boolean).slice(0, 12),
    logo: picture(logo?.file_path, 'w500'), trailer: youtube(video?.key),
  });
}

export async function tmdbMatch(item, credential, deps) {
  const type = item.runtime && !/\beps?\b/i.test(item.runtime) ? 'movie' : 'tv';
  const reply = await tmdb(`search/${type}`, { query: item.title, include_adult: false, page: 1 }, credential, deps);
  const results = list(reply.results);
  const year = entry => yearOf(entry.release_date || entry.first_air_date);
  const same = entry => !item.year || year(entry) === item.year;
  const match = results.find(entry => text(entry.title || entry.name).toLowerCase() === item.title.trim().toLowerCase() && same(entry))
    || results.find(same) || results[0];
  return match ? { type, ...(await tmdbDetail(type, match.id, credential, deps)) } : null;
}

// Anime

async function anilist(query, variables, deps) {
  const reply = await json('https://graphql.anilist.co', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ query, variables }),
  }, deps);
  if (reply?.errors?.length) throw new Error('anilist refused the request');
  return reply.data;
}

function fromAnilist(media) {
  const movie = media.format === 'MOVIE';
  return card({
    id: String(media.id), type: 'anime', title: text(media.title?.userPreferred || media.title?.english || media.title?.native, 300) || 'Unknown title',
    year: media.startDate?.year ? String(media.startDate.year) : '', rating: media.averageScore ? Number((media.averageScore / 10).toFixed(1)) : 0,
    runtime: movie && media.duration > 0 ? `${media.duration}m` : media.episodes > 0 && !movie ? `${media.episodes} eps` : '',
    poster: secure(media.coverImage?.extraLarge || media.coverImage?.large), about: plain(media.description), genres: names(media.genres),
    trailer: media.trailer?.site?.toLowerCase() === 'youtube' ? youtube(media.trailer.id) : '',
  });
}

async function anilistCatalog({ section, query, genres, year }, deps) {
  const replies = await Promise.all((genres.length ? genres : ['']).map(genre => anilist(
    `query ($sort: [MediaSort], $search: String, $genre: String, $seasonYear: Int) { Page(page: 1, perPage: ${LIMIT}) {
      media(type: ANIME, isAdult: false, sort: $sort, search: $search, genre: $genre, seasonYear: $seasonYear) { ${MEDIA_FIELDS} } } }`,
    { sort: [ANILIST_SORT[section]], ...(query ? { search: query } : {}), ...(genre ? { genre } : {}), ...(year ? { seasonYear: Number(year) } : {}) }, deps)));
  const seen = new Map();
  for (const media of replies.flatMap(data => list(data?.Page?.media))) if (!seen.has(media.id)) seen.set(media.id, fromAnilist(media));
  return [...seen.values()];
}

const jikan = (path, query, deps) => json(`https://api.jikan.moe/v4/${path}?${new URLSearchParams(query)}`, {}, deps);

async function jikanCatalog({ section, query, genres, year }, deps) {
  let ids = [];
  if (genres.length) {
    const reply = await jikan('genres/anime', {}, deps);
    ids = list(reply.data).filter(genre => genres.some(name => name.toLowerCase() === String(genre.name).toLowerCase())).map(genre => genre.mal_id);
  }
  const base = { limit: 25, sfw: true };
  const plainList = !query && !ids.length && !year;
  const [path, extra] = plainList
    ? section === 'new' ? ['seasons/now', {}]
      : ['top/anime', section === 'trending' ? { filter: 'airing' } : section === 'popular' ? { filter: 'bypopularity' } : {}]
    : ['anime', {
      ...(section === 'top_rated' ? { order_by: 'score', sort: 'desc' } : section === 'new' ? { order_by: 'start_date', sort: 'desc' } : { order_by: 'popularity', sort: 'asc' }),
      ...(query ? { q: query } : {}), ...(ids.length ? { genres: ids.join(',') } : {}),
      ...(year ? { start_date: `${year}-01-01`, end_date: `${year}-12-31` } : {}),
    }];
  const reply = await jikan(path, { ...base, ...extra }, deps);
  return list(reply.data).map(media => card({
    id: `jikan:${media.mal_id}`, type: 'anime', title: text(media.title_english || media.title || media.title_japanese, 300) || 'Unknown title',
    year: yearOf(media.year, media.aired?.from), rating: Number(media.score) || 0,
    runtime: text(media.duration, 40) || (media.episodes > 0 ? `${media.episodes} eps` : ''),
    poster: secure(media.images?.webp?.large_image_url || media.images?.jpg?.large_image_url), about: plain(media.synopsis),
    genres: [...new Set([...list(media.genres), ...list(media.themes), ...list(media.demographics)].map(entry => text(entry?.name, 80)).filter(Boolean))],
    trailer: youtube(media.trailer?.youtube_id),
  }));
}

async function tmdbAnime({ section, query, year }, credential, deps) {
  const replies = await Promise.all(['tv', 'movie'].map(async type => {
    const date = type === 'tv' ? 'first_air_date' : 'primary_release_date';
    const reply = await tmdb(query ? `search/${type}` : `discover/${type}`, {
      include_adult: false, page: 1,
      ...(query ? { query } : {
        with_genres: 16, with_original_language: 'ja',
        sort_by: section === 'top_rated' ? 'vote_average.desc' : section === 'new' ? `${date}.desc` : 'popularity.desc',
        ...(section === 'new' ? { [`${date}.lte`]: new Date().toISOString().slice(0, 10) } : {}),
        ...(section === 'top_rated' ? { 'vote_count.gte': 50 } : {}),
        ...(year ? { [type === 'tv' ? 'first_air_date_year' : 'primary_release_year']: year } : {}),
      }),
    }, credential, deps);
    return list(reply.results).filter(media => media.original_language === 'ja' && list(media.genre_ids).includes(16)).map(media => ({
      ...fromTmdb(media, type), genres: Object.entries(ANIME_GENRES).filter(([, ids]) => ids.some(id => media.genre_ids.includes(id))).map(([name]) => name),
    }));
  }));
  return replies.flat();
}

export async function animeGenres(deps) {
  try {
    const data = await anilist('query { GenreCollection }', {}, deps);
    const found = names(data?.GenreCollection);
    if (found.length) return found.sort((a, b) => a.localeCompare(b));
  } catch { /* fall through to the next provider */ }
  try {
    const found = names(list((await jikan('genres/anime', {}, deps)).data).map(genre => genre?.name));
    if (found.length) return [...new Set(found)].sort((a, b) => a.localeCompare(b));
  } catch { /* fall through to the fixed list */ }
  return Object.keys(ANIME_GENRES);
}

export async function browse(filters, credential, deps) {
  let items;
  if (filters.type === 'anime') {
    items = await anilistCatalog(filters, deps)
      .catch(error => jikanCatalog(filters, deps).catch(() => {
        if (!credential) throw error;
        return tmdbAnime(filters, credential, deps);
      }));
    items = items.filter(item => (!filters.genres.length || matches(item, filters.genres)) && (!filters.year || item.year === filters.year));
  } else {
    items = credential ? await tmdbCatalog(filters, credential, deps) : await cinemetaCatalog(filters, deps);
  }
  return items.slice(0, LIMIT);
}

export async function genres(type, credential, deps) {
  if (type === 'anime') return animeGenres(deps);
  if (!credential) return cinemetaGenres(type, deps);
  return [...(await tmdbGenreMap(type, credential, deps)).values()].sort((a, b) => a.localeCompare(b));
}
