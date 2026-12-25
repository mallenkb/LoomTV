// Only this adapter receives a key. Text and artwork requests use separate HTTP
// calls so credentials never follow an image URL returned by a provider.
const list = value => Array.isArray(value) ? value : [];
const string = value => typeof value === 'string' && value !== 'N/A' ? value.trim() : '';
const split = value => string(value).split(',').map(s => s.trim()).filter(Boolean);
const imdbId = value => /^tt\d{7,12}$/.test(string(value)) ? string(value) : '';
const numberId = value => Number.isSafeInteger(value) && value > 0 && value <= 9999999999 ? String(value) : '';
const tmdbImage = (file, size) => /^\/[\w-]+\.(jpg|png)$/i.test(string(file))
  ? 'https://image.tmdb.org/t/p/' + size + string(file) : '';

export class ProviderError extends Error {}

function api(provider, key, read) {
  const tmdb = provider === 'tmdb';
  const token = tmdb ? string(key).replace(/^Bearer\s+/i, '') : string(key);
  const bearer = tmdb && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token);
  if (token.length > 4096 || (!bearer && !/^[\w-]+$/.test(token))) throw new ProviderError('credentials');
  return async (route, params = {}) => {
    const url = new URL(tmdb ? 'https://api.themoviedb.org/3/' + route : 'https://www.omdbapi.com/');
    if (tmdb) url.searchParams.set('language', 'en-US');
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    if (!bearer) url.searchParams.set(tmdb ? 'api_key' : 'apikey', token);
    const data = await read(url.href, bearer ? { Authorization: 'Bearer ' + token } : undefined);
    if (tmdb && data?.success === false) {
      if ([3, 7, 10, 14, 30, 31, 32, 33, 35].includes(data.status_code)) throw new ProviderError('credentials');
      throw new ProviderError(data.status_code === 25 ? 'rate_limit' : 'unavailable');
    }
    if (!tmdb && data?.Response === 'False') {
      const message = string(data.Error);
      if (/limit|quota/i.test(message)) throw new ProviderError('rate_limit');
      if (/api key|unauthorized/i.test(message)) throw new ProviderError('credentials');
      if (params.s && /not found/i.test(message)) return { Search: [] };
      throw new ProviderError('unavailable');
    }
    // An upstream diagnostic must never become saved title text or a URL
    // for a second request, even if the API returns a successful HTTP status.
    if (token.length >= 8 && JSON.stringify(data).includes(token)) throw new ProviderError('unavailable');
    return data;
  };
}

export async function providerSearch(request, read) {
  const { provider, api_key, kind, query } = request;
  const get = api(provider, api_key, read);
  if (provider === 'tmdb') {
    const movie = kind === 'movie';
    const { results } = await get(movie ? 'search/movie' : 'search/tv', { query: query.trim(), include_adult: 'false' });
    if (!Array.isArray(results)) throw new ProviderError('unavailable');
    return results.filter(item => item && !item.adult).map(item => ({
      id: numberId(item.id), name: movie ? item.title : item.name, year: movie ? item.release_date : item.first_air_date,
    }));
  }
  const { Search } = await get('', { s: query.trim(), type: kind });
  if (!Array.isArray(Search)) throw new ProviderError('unavailable');
  return Search.filter(item => item?.Type === kind).map(item => ({
    id: imdbId(item.imdbID), name: string(item.Title), year: item.Year,
  }));
}

// A selected title may have hundreds of seasons. Fetch only the local seasons,
// in order, and keep already fetched episodes if another request fails.
async function episodes(seasons, fetchSeason) {
  const values = list(seasons).filter(n => Number.isInteger(n) && n >= 0 && n <= 99);
  const videos = [];
  for (const season of [...new Set(values)].sort((a, b) => a - b).slice(0, 15)) {
    try {
      const items = await fetchSeason(season);
      videos.push(...items.slice(0, 1500 - videos.length));
      if (videos.length >= 1500) break;
    } catch {
      break;
    }
  }
  return videos;
}

function certification(data, movie) {
  const rows = list(movie ? data.release_dates?.results : data.content_ratings?.results);
  const us = rows.find(row => row?.iso_3166_1 === 'US');
  return movie ? list(us?.release_dates).find(row => string(row?.certification))?.certification : us?.rating;
}

async function tmdbRecord({ kind, id, operation, seasons }, get) {
  const movie = kind === 'movie';
  const route = (movie ? 'movie/' : 'tv/') + id;
  const metadata = operation === 'metadata';
  const params = metadata ? {
    append_to_response: 'credits,external_ids,videos,watch/providers,' + (movie ? 'release_dates' : 'content_ratings'),
    include_video_language: 'en,null,ja,ko,zh,es,fr,de,it,pt,hi',
  } : {};
  if (operation === 'logo') {
    params.append_to_response = 'images';
    params.include_image_language = 'en,null';
  }
  const data = await get(route, params);
  const name = movie ? data?.title : data?.name;
  if (!string(name) || numberId(data.id) !== id) throw new ProviderError('unavailable');
  if (operation === 'logo') {
    const logos = list(data.images?.logos).filter(item => tmdbImage(item?.file_path, 'w500'));
    const logo = logos.find(item => item.iso_639_1 === 'en') || logos[0];
    return { logo: tmdbImage(logo?.file_path, 'w500') };
  }
  if (!metadata) return {
    poster: tmdbImage(data.poster_path, 'w780'), background: tmdbImage(data.backdrop_path, 'w1280'),
  };
  const videos = movie ? [] : await episodes(seasons, async season => {
    const page = await get(route + '/season/' + season);
    if (page?.season_number !== season) return [];
    return list(page.episodes).filter(ep => ep?.season_number === season).slice(0, 999).map(ep => ({
      name: ep.name, season, episode: ep.episode_number, overview: ep.overview,
      released: ep.air_date, runtime: ep.runtime, rating: ep.vote_average,
    }));
  });
  const mins = movie ? data.runtime : list(data.episode_run_time)[0] ?? data.last_episode_to_air?.runtime;
  const availability = data['watch/providers']?.results?.US;
  const crew = list(data.credits?.crew).filter(person => person?.job === 'Director');
  return {
    name, year: movie ? data.release_date : data.first_air_date,
    imdb: imdbId(data.imdb_id) || imdbId(data.external_ids?.imdb_id), tvdb: numberId(data.external_ids?.tvdb_id),
    description: data.overview, tagline: data.tagline, imdbRating: data.vote_average, genres: data.genres,
    certification: certification(data, movie), status: data.status,
    runtime: Number.isInteger(mins) && mins > 0 && mins < 1440 ? mins + ' min' : '',
    country: list(data.origin_country).includes('JP') ? 'Japan'
      : list(data.production_countries).map(c => c?.name).join(', '),
    director: crew, studios: data.production_companies,
    cast: list(data.credits?.cast).slice(0, 64).map(person => ({
      name: person?.name, character: person?.character, image: tmdbImage(person?.profile_path, 'w185'),
    })),
    providers: ['flatrate', 'free', 'ads', 'rent', 'buy'].flatMap(group =>
      list(availability?.[group]).map(item => item?.provider_name)),
    trailers: list(data.videos?.results).filter(t => t?.site === 'YouTube' && t.type === 'Trailer')
      .map(t => ({ source: t.key })), videos,
  };
}

function omdbScores(data) {
  const scores = [];
  const bySource = source => list(data.Ratings).find(item => item?.Source === source)?.Value;
  for (const [source, value, scale] of [
    ['IMDb', string(data.imdbRating) || bySource('Internet Movie Database'), 10],
    ['Rotten Tomatoes', bySource('Rotten Tomatoes'), 100],
    ['Metacritic', string(data.Metascore) || bySource('Metacritic'), 100],
  ]) {
    const score = Number.parseFloat(string(value));
    if (Number.isFinite(score) && score >= 0 && score <= scale) scores.push({ source, value: score + '/' + scale });
  }
  return scores;
}

async function omdbRecord({ kind, id, operation, seasons }, get) {
  if (operation === 'backdrop') return {};
  const data = await get('', { i: id, plot: 'full' });
  if (data?.imdbID !== id || data.Type !== kind || !string(data.Title)) throw new ProviderError('unavailable');
  if (operation === 'poster') return { poster: string(data.Poster) };
  const videos = kind !== 'series' ? [] : await episodes(seasons, async season => {
    const page = await get('', { i: id, Season: season });
    if (String(page?.Season) !== String(season)) return [];
    return list(page.Episodes).slice(0, 999).map(ep => ({
      season, episode: Number(ep?.Episode), name: string(ep?.Title), released: ep?.Released, rating: ep?.imdbRating,
    }));
  });
  return {
    name: data.Title, year: data.Year, imdb: id, description: string(data.Plot), imdbRating: data.imdbRating,
    certification: string(data.Rated), genres: split(data.Genre), country: data.Country, runtime: string(data.Runtime),
    cast: split(data.Actors), director: split(data.Director), studios: split(data.Production), scores: omdbScores(data), videos,
  };
}

export function providerRecord(request, read) {
  const get = api(request.provider, request.api_key, read);
  return request.provider === 'tmdb' ? tmdbRecord(request, get) : omdbRecord(request, get);
}
