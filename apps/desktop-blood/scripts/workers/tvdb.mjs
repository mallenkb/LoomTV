import { ProviderError } from './metadata-provider.mjs';

const base = 'https://api4.thetvdb.com/v4';
const list = value => Array.isArray(value) ? value : [];
const text = value => typeof value === 'string' ? value.trim() : '';
const numeric = value => /^[1-9]\d{0,9}$/.test(String(value)) ? String(value) : '';
const seriesId = item => numeric(String(item?.tvdb_id ?? item?.tvdbId ?? item?.id).replace(/^series-/, ''));

async function login(key, read) {
  const apikey = text(key);
  if (!/^[\w-]{1,4096}$/.test(apikey)) throw new ProviderError('credentials');
  const auth = await read(base + '/login', {
    Accept: 'application/json', 'Content-Type': 'application/json',
  }, JSON.stringify({ apikey }));
  const token = text(auth?.data?.token ?? auth?.token);
  if (!/^[\w.-]{1,8192}$/.test(token)) throw new ProviderError('credentials');
  // The worker is short-lived. Share this token within the current operation
  // only, and never use it for artwork or a URL supplied by a response.
  return async route => {
    const payload = await read(base + route, { Accept: 'application/json', Authorization: 'Bearer ' + token });
    if (payload?.status === 'failure' || payload?.data == null) throw new ProviderError('unavailable');
    const serialized = JSON.stringify(payload.data);
    if ([token, apikey].some(secret => secret.length >= 8 && serialized.includes(secret))) {
      throw new ProviderError('unavailable');
    }
    return payload;
  };
}

export async function tvdbSearch({ api_key, query }, read) {
  const get = await login(api_key, read);
  const { data } = await get('/search?' + new URLSearchParams({ query: query.trim(), type: 'series' }));
  if (!Array.isArray(data)) throw new ProviderError('unavailable');
  return data.filter(item => item && (!item.type || item.type === 'series')).map(item => ({
    id: seriesId(item), name: text(item.translations?.eng) || item.name || item.title,
    year: item.year || item.firstAired || item.first_aired || item.first_air_time,
  }));
}

function externalIds(series) {
  const ids = { imdb: '', tvmaze: '', tmdb: '' };
  for (const item of list(series.remoteIds ?? series.remote_ids)) {
    const source = text(item?.sourceName || item?.source || item?.type).replace(/\s+/g, '').toLowerCase();
    const id = String(item?.id ?? item?.value ?? item?.remoteId);
    if (source.includes('imdb') && /^(?:tt)?\d{7,12}$/.test(id)) ids.imdb ||= id.startsWith('tt') ? id : 'tt' + id;
    if (source.includes('tvmaze')) ids.tvmaze ||= numeric(id);
    if (/tmdb|themoviedb/.test(source)) ids.tmdb ||= numeric(id);
  }
  return ids;
}

async function episodeList(get, route, seasons) {
  const videos = [];
  const selected = new Set(list(seasons).filter(n => Number.isInteger(n) && n >= 0 && n <= 99).slice(0, 15));
  for (let page = 0; page < 40 && videos.length < 1500; page++) {
    const result = await get(route + '/episodes/default/eng?page=' + page).catch(() => null);
    const rows = list(result?.data?.episodes ?? result?.data?.series?.episodes).slice(0, 500);
    for (const ep of rows) {
      const season = Number(ep?.seasonNumber ?? ep?.season ?? ep?.season_number);
      if (!ep || (selected.size && !selected.has(season))) continue;
      videos.push({
        season, episode: Number(ep.number ?? ep.episodeNumber ?? ep.episode_number),
        name: ep.name || ep.title, overview: ep.overview || ep.summary,
        runtime: ep.runtime, released: ep.aired || ep.airDate || ep.air_date,
      });
    }
    if (!rows.length || !result.links?.next) break;
  }
  return videos;
}

function image(value) {
  const path = text(value);
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) return path.replace(/^http:/i, 'https:');
  if (path.startsWith('//')) return 'https:' + path;
  return 'https://artworks.thetvdb.com/banners/' + path.replace(/^\/?(?:banners\/)?/i, '');
}

async function artworkRecord(series, operation, get) {
  const artworks = list(series.artworks || series.artwork);
  const types = new Map();
  if (artworks.length) {
    const response = await get('/artwork/types').catch(() => null);
    for (const type of list(response?.data)) types.set(String(type?.id), text(type?.name || type?.slug));
  }
  const match = operation === 'logo' ? /clear\s*logo/i : operation === 'poster' ? /poster/i : /background/i;
  for (const art of artworks) {
    if (!art || ![art.type, types.get(String(art.type)), art.artworkType, art.name, art.slug].some(v => match.test(text(v)))) continue;
    const source = image(art.image || art.image_url || art.url || art.thumbnail);
    if (source && (operation !== 'logo' || /\.png$/i.test(source))) {
      return { [operation === 'backdrop' ? 'background' : operation]: source };
    }
  }
  return { poster: image(series.image || series.image_url || series.poster) };
}

export async function tvdbRecord({ api_key, operation, id, seasons }, read) {
  const get = await login(api_key, read);
  const route = '/series/' + id;
  const { data: series } = await get(route + '/extended');
  if (seriesId(series) !== id) throw new ProviderError('unavailable');
  if (operation !== 'metadata') return artworkRecord(series, operation, get);
  const translation = await get(route + '/translations/eng').catch(() => null);
  const name = text(translation?.data?.name) || text(series.name);
  if (!name) throw new ProviderError('unavailable');
  const minutes = Number(series.averageRuntime || series.runtime);
  return {
    ...externalIds(series), name, year: series.year || series.firstAired || series.first_aired || series.firstAirDate,
    description: text(translation?.data?.overview) || series.overview, status: series.status?.name ?? series.status,
    genres: series.genres, country: series.originalCountry === 'jpn' ? 'Japan' : series.originalCountry,
    runtime: Number.isInteger(minutes) && minutes > 0 && minutes < 1440 ? minutes + ' min' : '',
    certification: list(series.contentRatings).find(r => r?.country === 'usa')?.name,
    studios: series.companies,
    cast: list(series.characters || series.cast).slice(0, 64).map(c => ({
      name: c?.personName || c?.person_name || c?.name,
      character: c?.characterName || c?.character || c?.character_name || (c?.personName ? c.name : ''),
      image: image(c?.personImgURL || c?.personImage || c?.image),
    })),
    videos: await episodeList(get, route, seasons),
  };
}
