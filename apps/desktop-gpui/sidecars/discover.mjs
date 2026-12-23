import { spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { createStremioAddonRegistry, redactStremioUrl } from '../../../packages/stremio-adapter/src/index.mjs';
import { subtitleLanguageLabel } from '../../desktop/src/lib/openSubtitlesV3.ts';
import { fetchCinemetaMeta } from '../../desktop/src/main/metadata/cinemeta.ts';
import { resolveSafeProviderAddress, safeFetch } from '../../desktop/src/main/safeFetch.ts';
import { captionTextToSrt, subtitleLimit } from './caption-text.mjs';

const SERVICE = 'com.mallenkb.loommediaserver.gpui.discover';
const CATALOG_LIMIT = 30;
const ARCHIVE_MANIFEST = 'https://dev.nebulawp.org/stremio/archive.org-addon/manifest.json';
const CINEMETA_MANIFEST = 'https://v3-cinemeta.strem.io/manifest.json';
const CINEMETA_HOSTS = ['v3-cinemeta.strem.io', 'cinemeta-catalogs.strem.io', 'cinemeta-live.strem.io'];
const OPENSUBTITLES_MANIFEST = 'https://opensubtitles-v3.strem.io/manifest.json';
const ANIME_QUERY = `query ($page:Int!, $search:String, $genre:String, $year:Int, $sort:[MediaSort]) {
  Page(page:$page,perPage:30) { pageInfo { hasNextPage } media(type:ANIME, isAdult:false, search:$search, genre:$genre, seasonYear:$year, sort:$sort) {
    id format seasonYear genres averageScore description(asHtml:false) title { english romaji native } coverImage { large medium }
  } } }`;

console.info = console.warn;
class DiscoverError extends Error {}
const safeText = (value, length = 500) => (typeof value === 'string' ? value.trim().slice(0, length) : '');
const plainText = (value) => safeText(value, 20_000).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const firstString = (value) => Array.isArray(value) ? value.find((text) => typeof text === 'string') : value;
const blankSettings = () => ({ configuration: new Map(), tmdb: '' });
const rating = value => Number(value) > 0 && Number(value) <= 10 ? Number(value) : undefined;

let settings = blankSettings();
let registry = makeRegistry(settings);
let vault;
let storage;
let scopeHash;
let revision = 0;
let pending;
let catalog;
let results = [];
let selected;
let streams = [];
let videoTarget;
let playback;
let persistence = 'session';

function makeRegistry(current, snapshot) {
  const next = createStremioAddonRegistry({
    getConfiguration(addonId) { return current.configuration.get(addonId); },
    isAddonConfigured(record) {
      const fields = record.manifest.config || [];
      if (record.manifest.behaviorHints.configurationRequired && !fields.length) return false;
      const values = current.configuration.get(record.addonId) || {};
      return fields.every((field) => !field.required || Object.hasOwn(values, field.key));
    },
    fetchImpl(url, init) {
      const target = new URL(url);
      const subtitle = init.headers?.accept?.startsWith('text/vtt');
      const cinemeta = !subtitle && target.hostname === 'v3-cinemeta.strem.io' && target.pathname.startsWith('/catalog/');
      return safeFetch(target, init, { timeoutMs: 20000, maxBytes: subtitle ? subtitleLimit : 4 * 1024 * 1024, retries: 0, maxRedirects: cinemeta ? 1 : 0 });
    },
  });
  if (snapshot) next.loadPersistedState(snapshot);
  return next;
}

function vaultCommand(binary, args, input) {
  return spawnSync(binary, args, { input, timeout: 5000, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
}

function vaultKey(create) {
  let read;
  let write;
  if (process.platform === 'darwin') {
    read = () => vaultCommand('/usr/bin/security', ['find-generic-password', '-a', scopeHash, '-s', SERVICE, '-w']);
    // Use security's stdin command mode so the generated key stays out of argv.
    write = (value) => vaultCommand('/usr/bin/security', ['-i', '-q'], `add-generic-password -a ${scopeHash} -s ${SERVICE} -w ${value}\n`);
  } else if (process.platform === 'linux') {
    read = () => vaultCommand('secret-tool', ['lookup', 'service', SERVICE, 'scope', scopeHash]);
    write = (value) => vaultCommand('secret-tool', ['store', '--label=LoomTV Discover', 'service', SERVICE, 'scope', scopeHash], value);
  } else return null;
  const existing = read();
  const parseKey = (result) => result.status === 0 && /^[a-f0-9]{64}$/.test(result.stdout.trim()) ? Buffer.from(result.stdout.trim(), 'hex') : null;
  const key = parseKey(existing);
  if (key || !create || existing.status !== (process.platform === 'darwin' ? 44 : 1)) return key;
  write(randomBytes(32).toString('hex'));
  return parseKey(read());
}

function decrypt(envelope) {
  const bytes = Buffer.from(envelope);
  if (bytes.length < 28 || bytes.length > 12 * 1024 * 1024) throw new Error('Invalid saved add-ons');
  const decoder = createDecipheriv('aes-256-gcm', vault, bytes.subarray(0, 12));
  decoder.setAAD(Buffer.from(`${SERVICE}\0${scopeHash}\0${revision}`));
  decoder.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([decoder.update(bytes.subarray(28)), decoder.final()]).toString('utf8'));
}

function restore(row) {
  const previous = revision;
  revision = row.revision;
  try {
    if (!row.data) { settings = blankSettings(); registry = makeRegistry(settings); return; }
    const restored = decrypt(row.data);
    const next = { configuration: new Map(restored.configuration), tmdb: safeText(restored.tmdb) };
    registry = makeRegistry(next, restored.registry);
    settings = next;
  } catch (error) {
    revision = previous;
    throw error;
  }
}

function save(next, config = settings) {
  if (vault && storage) {
    const nextRevision = revision + 1;
    const nonce = randomBytes(12);
    const encoder = createCipheriv('aes-256-gcm', vault, nonce);
    encoder.setAAD(Buffer.from(`${SERVICE}\0${scopeHash}\0${nextRevision}`));
    const snapshot = JSON.stringify({ registry: next.toJSON(), configuration: [...config.configuration], tmdb: config.tmdb });
    if (Buffer.byteLength(snapshot) > 12 * 1024 * 1024 - 28) throw new DiscoverError('The saved add-ons exceed the storage limit.');
    const encrypted = Buffer.concat([encoder.update(snapshot), encoder.final()]);
    const envelope = Buffer.concat([nonce, encoder.getAuthTag(), encrypted]);
    const result = storage.prepare('UPDATE prefs SET revision = ?, data = ? WHERE id = 1 AND revision = ?')
      .run(nextRevision, envelope, revision);
    if (result.changes !== 1) throw new DiscoverError('Another Loom window changed these add-ons. Reload saved add-ons and try again.');
    revision = nextRevision;
  }
  registry = next;
  settings = config;
}

async function initialize(scope) {
  if (typeof scope !== 'string' || !scope || scope.length > 1024) throw new DiscoverError('Choose a profile to open Discover.');
  scopeHash = createHash('sha256').update(scope).digest('hex');
  const root = process.platform === 'darwin' ? path.join(homedir(), 'Library', 'Application Support')
    : process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config');
  const directory = path.join(root, 'LoomTV GPUI Client', 'discover', scopeHash);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const dbPath = path.join(directory, 'addons.sqlite');
    const file = await open(dbPath, 'a', 0o600);
    await file.close();
    storage = new DatabaseSync(dbPath);
    storage.exec(`PRAGMA busy_timeout=12000; CREATE TABLE IF NOT EXISTS prefs(id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, data BLOB);
      INSERT OR IGNORE INTO prefs VALUES(1, 0, NULL); BEGIN IMMEDIATE;`);
    try {
      const row = storage.prepare('SELECT revision, data FROM prefs WHERE id = 1').get();
      vault = vaultKey(!row.data);
      if (vault) {
        restore(row);
        persistence = 'saved';
      }
    } finally { storage.exec('COMMIT'); }
  } catch {
    vault = null;
    persistence = 'session';
  }
  if (!vault) { storage?.close(); storage = undefined; }
}

function state(note = '') {
  const review = pending?.review;
  return {
    note, persistence, tmdbConfigured: Boolean(settings.tmdb),
    addons: registry.list().map(row => ({
      id: row.addonId, label: row.manifest.name, state: row.state, origin: row.manifestOrigin,
      catalogs: row.state === 'enabled' ? row.manifest.catalogs.map(c => ({
        id: c.id, kind: c.type, label: c.name || c.id,
      })) : [],
    })),
    review: review ? {
      name: review.manifest.name, origin: redactStremioUrl(pending.url), warnings: review.reviewWarnings,
      capabilities: review.manifest.supportedLoomCapabilities,
      fields: (review.manifest.config || []).map(field => ({
        key: field.key, label: field.title || field.key, kind: field.type, required: field.required,
        options: field.options || [], stored: Object.hasOwn(settings.configuration.get(review.addonId) || {}, field.key),
      })),
      externalConfig: review.manifest.behaviorHints.configurationRequired && !(review.manifest.config || []).length,
    } : null,
    catalog: catalog?.label,
    genres: catalog?.genres || [],
    page: catalog?.page || 1,
    next: Boolean(catalog?.next),
    results: results.map(item => ({ id: item.id, label: item.title, year: item.releaseInfo, rating: item.rating,
      artwork: safeText(item.posterUrl || item.backgroundUrl, 8193) || undefined })),
    item: selected ? { id: selected.catalogId, label: selected.title, summary: selected.description,
      year: selected.releaseInfo, rating: selected.rating, genres: selected.genres || [],
      videos: (selected.videos || []).map(v => ({ id: v.id, label: v.title || v.id })) } : null,
    streamTitle: videoTarget?.title,
    streams: streams.map((stream, index) => ({
      index, label: stream.name || stream.description || 'Stream',
      provider: stream.source.addonId, providerLabel: registry.get(stream.source.addonId)?.manifest.name || 'Add-on',
      description: stream.name ? stream.description : undefined,
      transport: stream.sourceKind,
      resolution: sourceResolution(stream),
      playable: playable(stream),
      external: Boolean(stream.externalUrl || stream.ytId),
      reason: stream.requestHeadersRequired && !stream.requestHeaders ? 'Uses unsupported provider request headers' : stream.reason || stream.reasonCode,
    })),
  };
}

function installationUrl(addonId) {
  return registry.toJSON().addons.find((addon) => addon.addonId === addonId)?.manifestUrl;
}

async function reviewAddon(command) {
  const currentUrl = command.provider && installationUrl(command.provider);
  const value = String(command.url || '').trim().replace(/^stremio:\/\//i, 'https://');
  const builtins = { archive: ARCHIVE_MANIFEST, cinemeta: CINEMETA_MANIFEST, opensubtitles: OPENSUBTITLES_MANIFEST };
  const url = value || currentUrl || (Object.hasOwn(builtins, command.builtin) ? builtins[command.builtin] : '');
  if (!url) throw new DiscoverError('Enter an add-on manifest URL.');
  const candidate = makeRegistry(settings, registry.toJSON());
  const reviewed = await candidate.reviewManifestUrl(url);
  if (command.provider && reviewed.addonId !== command.provider) throw new DiscoverError('The new manifest belongs to a different add-on. Install it separately.');
  pending = { candidate, review: reviewed, url };
}

function configuration(passed = {}) {
  const review = pending.review;
  const saved = settings.configuration.get(review.addonId) || {};
  const values = Object.create(null);
  for (const field of review.manifest.config || []) {
    const value = safeText(passed[field.key], 513);
    if (!value && Object.hasOwn(saved, field.key)) { values[field.key] = saved[field.key]; continue; }
    if (!value) {
      if (field.required) throw new DiscoverError('Fill in the required add-on settings.');
      continue;
    }
    // Strip or reject ASCII control characters in external input.
    // oxlint-disable-next-line no-control-regex
    if (value.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) throw new DiscoverError('An add-on setting is too long or contains invalid characters.');
    if (field.type === 'number' && !Number.isFinite(Number(value))) throw new DiscoverError('Enter numbers for number settings.');
    if (['checkbox', 'boolean'].includes(field.type) && !['true', 'false'].includes(value)) throw new DiscoverError('Choose true or false for boolean settings.');
    if (field.options?.length && !field.options.includes(value)) throw new DiscoverError('Choose an available add-on setting.');
    values[field.key] = value;
  }
  return values;
}

function clearStreams() { streams = []; videoTarget = undefined; playback = undefined; }
function clearSelection() { selected = undefined; clearStreams(); }
function clearBrowse() { catalog = undefined; results = []; clearSelection(); }

async function providerJson(url, options = {}, host = new URL(url).hostname) {
  const response = await safeFetch(url, options, { allowedHosts: [host], maxBytes: 4 * 1024 * 1024, maxRedirects: 0, timeoutMs: 18000 });
  if (!response.ok) throw new DiscoverError(`The catalog provider returned HTTP ${response.status}.`);
  return response.json();
}

async function tmdb(resource, query, credential = settings.tmdb) {
  if (!credential) throw new DiscoverError('Add a TMDB credential to browse its catalogs.');
  const url = new URL(`https://api.themoviedb.org/3/${resource}`);
  for (const [name, value] of Object.entries({ language: 'en-US', ...query })) url.searchParams.set(name, value);
  const bearer = /^[\w-]+\.[\w-]+\.[\w-]+$/.test(credential);
  if (!bearer) url.searchParams.set('api_key', credential);
  return providerJson(url, bearer ? { headers: { authorization: `Bearer ${credential}` } } : {});
}

function tmdbItem(item, kind) {
  if (!Number.isSafeInteger(item?.id) || item.adult === true || !safeText(item.title || item.name)) return null;
  return { id: `tmdb:${kind}:${item.id}`, nativeId: item.id, title: safeText(item.title || item.name),
    type: kind === 'tv' ? 'series' : 'movie', releaseInfo: safeText(item.release_date || item.first_air_date, 4),
    posterUrl: /^\/[A-Za-z0-9_.-]+$/.test(item.poster_path) ? `https://image.tmdb.org/t/p/w342${item.poster_path}` : undefined,
    rating: rating(item.vote_average), description: plainText(item.overview),
    genres: (Array.isArray(item.genres) ? item.genres : []).map(g => safeText(g?.name)).filter(Boolean) };
}

async function cinemetaCatalog(type, query, { sort, genre, year }) {
  const id = query ? 'top' : year || sort === 'latest' ? 'year' : sort === 'featured' ? 'imdbRating' : 'top';
  const extra = [query && `search=${encodeURIComponent(query)}`, (id === 'year' || genre) &&
    `genre=${encodeURIComponent(id === 'year' ? year || new Date().getFullYear() : genre)}`].filter(Boolean).join('&');
  const url = `https://${CINEMETA_HOSTS[0]}/catalog/${type}/${id}${extra ? `/${extra}` : ''}.json`;
  const response = await safeFetch(url, { headers: { accept: 'application/json' } }, {
    allowedHosts: CINEMETA_HOSTS, timeoutMs: 15000, maxBytes: 4 * 1024 * 1024, retries: 0, maxRedirects: 1,
  });
  if (!response.ok) throw new DiscoverError('Cinemeta could not return this catalog.');
  const { metas } = await response.json();
  if (!Array.isArray(metas)) throw new DiscoverError('Cinemeta could not return this catalog.');
  const items = metas.filter(item => /^tt\d{5,12}$/.test(item?.id) && safeText(item.name)).map(item => ({
    id: item.id, type, title: safeText(item.name), releaseInfo: safeText(item.releaseInfo || item.released, 30),
    genres: Array.isArray(item.genres) ? item.genres.map(genre => safeText(genre, 80)).filter(Boolean) : [],
    description: plainText(item.description), posterUrl: item.poster, backgroundUrl: item.background, rating: rating(item.imdbRating),
  }));
  return { label: type === 'series' ? 'Series' : 'Movies', items, next: false };
}

async function browseBuiltin(provider, kind, query, page, filters) {
  const { sort, genre, year } = filters;
  if (provider === 'cinemeta') return cinemetaCatalog(kind === 'tv' ? 'series' : 'movie', query, filters);
  if (provider === 'tmdb') {
    const type = kind === 'tv' ? 'tv' : 'movie';
    let response;
    const { genres } = await tmdb(`genre/${type}/list`).catch(() => ({}));
    const genreMap = new Map((Array.isArray(genres) ? genres : []).map(entry => [entry.id, safeText(entry.name, 80)]).filter(([id, label]) => Number.isSafeInteger(id) && label));
    const genreId = [...genreMap].find(([, label]) => label.toLowerCase() === genre.toLowerCase())?.[0];
    const dateField = type === 'tv' ? 'first_air_date' : 'primary_release_date';
    const yearField = type === 'tv' ? 'first_air_date_year' : 'primary_release_year';
    if (query) response = await tmdb(`search/${type}`, { page, query, include_adult: 'false', ...(year && {[yearField]: year}) });
    else if (sort === 'trending' && !genre && !year) response = await tmdb(`trending/${type}/day`, { page });
    else response = await tmdb(`discover/${type}`, {
      page, include_adult: 'false', sort_by: sort === 'latest' ? `${dateField}.desc` : sort === 'featured' ? 'vote_average.desc' : 'popularity.desc',
      ...(sort === 'featured' && { 'vote_count.gte': 100 }), ...(year && {[yearField]: year}), ...(genreId && {with_genres: genreId}),
    });
    const items = (Array.isArray(response.results) ? response.results : []).slice(0, CATALOG_LIMIT).flatMap(item => {
      const normalized = tmdbItem(item, type);
      if (!normalized) return [];
      normalized.genres = (Array.isArray(item.genre_ids) ? item.genre_ids : []).map(id => genreMap.get(id)).filter(Boolean);
      return [normalized];
    });
    return { label: type === 'tv' ? 'Series' : 'Movies', items, genres: [...genreMap.values()], next: page < (response.total_pages || 0) && page < 500 };
  }
  if (provider === 'anilist') {
    const order = { trending: 'TRENDING_DESC', popular: 'POPULARITY_DESC', latest: 'START_DATE_DESC', featured: 'SCORE_DESC' };
    const response = await providerJson('https://graphql.anilist.co', { method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ query: ANIME_QUERY, variables: { page, search: query || null,
        genre: genre || null, year: year ? Number(year) : null, sort: [order[sort]] } }),
    });
    const data = response.data?.Page;
    if (!data || response.errors?.length) throw new DiscoverError('AniList could not return this catalog.');
    const items = data.media.slice(0, CATALOG_LIMIT).filter(item => Number.isSafeInteger(item.id)).map(item => ({
      id: `anilist:${item.id}`, title: safeText(item.title?.english || item.title?.romaji || item.title?.native),
      releaseInfo: item.seasonYear ? String(item.seasonYear) : '', type: item.format === 'MOVIE' ? 'movie' : 'series',
      posterUrl: item.coverImage?.large || item.coverImage?.medium, rating: rating(item.averageScore / 10),
      genres: Array.isArray(item.genres) ? item.genres.map(genre => safeText(genre)) : [], description: plainText(item.description),
    })).filter(item => item.title);
    return { label: 'Anime', items, next: data.pageInfo.hasNextPage === true };
  }
  const url = new URL('https://archive.org/advancedsearch.php');
  const licenses = ['http:', 'https:'].flatMap(protocol => ['publicdomain/mark/1.0/', 'publicdomain/zero/1.0/', 'licenses/publicdomain/']
    .map(license => `licenseurl:"${protocol}//creativecommons.org/${license}"`));
  const terms = ['mediatype:movies', 'collection:feature_films', `(${licenses.join(' OR ')})`,
    'NOT subject:(adult OR nudity OR sex OR porn OR pornography OR exploitation)'];
  if (query) terms.push(`title:"${query.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`);
  if (year) terms.push(`year:${year}`);
  url.searchParams.set('q', terms.join(' AND '));
  for (const field of ['identifier', 'title', 'description', 'year', 'date']) url.searchParams.append('fl[]', field);
  for (const [name, value] of Object.entries({ 'sort[]': sort === 'latest' ? 'date desc' : 'downloads desc', rows: CATALOG_LIMIT, page, output: 'json' })) url.searchParams.set(name, value);
  const response = (await providerJson(url)).response;
  if (!Array.isArray(response?.docs)) throw new DiscoverError('Internet Archive could not return this catalog.');
  const items = response.docs.slice(0, CATALOG_LIMIT).filter(item => /^[a-z0-9_.-]{1,100}$/i.test(item.identifier)).map(item => ({
    id: `archive:${item.identifier}`, title: safeText(firstString(item.title)) || item.identifier,
    releaseInfo: String(item.year || item.date || '').slice(0, 4), type: 'movie', genres: [], description: plainText(firstString(item.description)),
    posterUrl: `https://archive.org/services/img/${encodeURIComponent(item.identifier)}`,
  }));
  return { label: 'Internet Archive', items, next: page * CATALOG_LIMIT < response.numFound };
}

async function browse(command, page) {
  const query = safeText(command.query, 250);
  const sort = ['trending', 'popular', 'latest', 'featured'].includes(command.sort) ? command.sort : 'trending';
  const genre = safeText(command.genre, 80);
  const year = /^\d{4}$/.test(command.year) ? command.year : '';
  const filters = { sort, genre, year };
  const { provider, kind, id } = command;
  const builtIn = command.builtin === true;
  let next;
  let items;
  let label;
  let genres;
  let offset = 0;
  const offsets = page === 1 ? [0] : catalog?.offsets || [0];
  if (builtIn) {
    if (!['anilist', 'tmdb', 'archive', 'cinemeta'].includes(provider)) throw new DiscoverError('Choose an available catalog.');
    ({ label, items, next, genres } = await browseBuiltin(provider, kind, query, page, filters));
  } else {
    const addon = registry.get(provider);
    const declared = addon?.manifest.catalogs.find(row => row.type === kind && row.id === id);
    if (!declared || addon.state !== 'enabled') throw new DiscoverError('This add-on no longer lists that catalog.');
    const extras = declared.extra || [];
    const search = extras.find(extra => extra.name === 'search');
    const genreExtra = extras.find(extra => extra.name.toLowerCase() === 'genre' && extra.options?.length);
    const yearExtra = extras.find(extra => ['year', 'releaseyear'].includes(extra.name.toLowerCase()));
    genres = genreExtra?.options;
    const skip = extras.some(extra => extra.name === 'skip');
    if (!query && search?.isRequired) throw new DiscoverError('Enter a search term for this catalog.');
    offset = offsets[page - 1] || 0;
    const extra = Object.fromEntries(extras.filter(e => e.name !== 'search' && e.name !== 'skip' && e.isRequired && e.options?.length)
      .map(e => [e.name, e.options[0]]));
    if (query && search) extra.search = query;
    if (genre && genreExtra) extra[genreExtra.name] = genre;
    if (year && yearExtra) extra[yearExtra.name] = year;
    if (skip && offset) extra.skip = offset;
    const response = await registry.fetchCatalog(provider, { type: kind, catalogId: id, extra });
    items = response.items;
    const repeated = page > 1 && items.length > 0 && items[0]?.id === catalog?.firstId && items.length === catalog?.itemCount;
    next = skip && items.length > 0 && !repeated && page < 1000;
    offsets[page] = offset + items.length;
    if (query && !search) items = items.filter(item => item.title.toLowerCase().includes(query.toLowerCase()));
    label = declared.name || declared.id;
  }
  const knownGenres = Array.from(new Set([...(genres || []), ...(catalog?.provider === provider && catalog?.kind === kind && catalog?.id === id ? catalog.genres : []),
    ...items.flatMap(item => item.genres || [])])).sort((left, right) => left.localeCompare(right));
  catalog = { label, provider, kind, id, builtin: builtIn, query, page, next, offsets, ...filters, genres: knownGenres,
    firstId: items[0]?.id, itemCount: items.length };
  results = items.filter(item => (!year || item.releaseInfo?.slice(0, 4) === year) &&
    (!genre || item.genres?.some(value => value.toLowerCase() === genre.toLowerCase()) ||
      !builtIn && Boolean(genres?.includes(genre)))).slice(0, 250);
  clearSelection();
  return state(!builtIn && query && !registry.get(provider).manifest.catalogs.find(row => row.type === kind && row.id === id).extra?.some(extra => extra.name === 'search')
    ? 'This add-on supports search within the current page.' : '');
}

async function itemDetails(id) {
  const item = results.find(item => item.id === id);
  if (!item) throw new DiscoverError('Select a title in this catalog.');
  let detail = item;
  let note = '';
  try {
    if (catalog.builtin && catalog.provider === 'tmdb') {
      const kind = item.type === 'series' ? 'tv' : 'movie';
      const response = await tmdb(`${kind}/${item.nativeId}`, { append_to_response: 'external_ids' });
      detail = { ...item, ...tmdbItem(response, kind), streamId: response.external_ids?.imdb_id || response.imdb_id || item.id };
    } else if (!catalog.builtin && registry.get(catalog.provider)?.manifest.resources.some(resource => resource.name === 'meta')) {
      detail = (await registry.fetchMeta(catalog.provider, { type: item.type, id: item.id })).item || item;
    }
    const imdbId = detail.streamId || detail.id;
    if (catalog.builtin && /^tt\d{5,12}$/.test(imdbId)) {
      const meta = await fetchCinemetaMeta(detail.type, imdbId);
      if (meta) detail = { ...detail, description: meta.summary || detail.description,
        genres: meta.genres.length ? meta.genres : detail.genres, videos: meta.episodes.map(episode => ({
          id: `${imdbId}:${episode.season}:${episode.number}`, title: `S${episode.season} E${episode.number}${episode.title ? ` · ${episode.title}` : ''}`,
        })) };
    }
  } catch { note = 'The provider could not load additional details.'; }
  selected = { ...detail, catalogId: item.id };
  clearStreams();
  return state(note);
}

function supports(addon, name, { type, videoId }) {
  return addon.state === 'enabled' && addon.manifest.resources.some(resource =>
    resource.name === name && resource.types.includes(type) &&
    (!resource.idPrefixes.length || resource.idPrefixes.some(prefix => videoId.startsWith(prefix))));
}

async function findStreams(id) {
  if (!selected) throw new DiscoverError('Select a title first.');
  const video = id && (selected.videos || []).find(video => video.id === id);
  if (id && !video) throw new DiscoverError('Choose an available episode.');
  const videoId = id || selected.defaultVideoId || selected.streamId || selected.id;
  clearStreams();
  videoTarget = { type: selected.type, videoId, episodeId: id,
    title: video?.title ? `${selected.title} · ${video.title}` : selected.title };
  const providers = registry.list().filter(addon => supports(addon, 'stream', videoTarget));
  const settled = await Promise.allSettled(providers.map(provider => registry.fetchStreams(provider.addonId, videoTarget)));
  streams = settled.flatMap(result => result.status === 'fulfilled' ? result.value.sources : []);
  return state(streams.length ? '' : selected.id.startsWith('archive:')
    ? 'Enable the Internet Archive add-on to find media for this title.' : 'Enabled add-ons returned no streams for this title.');
}

function sourceResolution(stream) {
  for (const text of [stream.name || '', stream.description || '']) {
    const dimensions = /(?:^|\D)\d{3,5}\s*[x×]\s*(4320|2160|1440|1080|720|480|360)(?:\D|$)/i.exec(text);
    if (dimensions) return dimensions[1];
    const match = /(?:^|[^a-z0-9])(4320|2160|1440|1080|720|480|360)(?:p(?:\d{2,3})?)?(?:$|[^a-z0-9])/i.exec(text);
    if (match) return match[1];
    if (/\b8k\b/i.test(text)) return '4320';
    if (/\b(?:4k|uhd)\b/i.test(text)) return '2160';
    if (/\bsd\b/i.test(text)) return 'sd';
  }
  return 'unknown';
}

function playable(source) {
  return Boolean(source?.playableByLoom && source.url?.startsWith('https://') &&
    (!source.requestHeadersRequired || source.requestHeaders));
}

function play(index) {
  const source = Number.isSafeInteger(index) && streams[index];
  if (!videoTarget || !playable(source)) throw new DiscoverError('This stream requires an unsupported transport.');
  registry.requireEnabledRecord(source.source.addonId);
  const addonSubtitles = Boolean(source.subtitles?.length || registry.list().some(addon => supports(addon, 'subtitles', videoTarget)));
  const grant = randomBytes(24).toString('base64url');
  playback = addonSubtitles ? { grant, source, target: videoTarget, choices: new Map() } : undefined;
  const { type, videoId } = videoTarget;
  const subtitleKey = ((type === 'movie' && /^tt\d{5,12}$/.test(videoId)) ||
    (type === 'series' && /^tt\d{5,12}:\d{1,4}:[1-9]\d{0,3}$/.test(videoId))) ? videoId : undefined;
  return { ...state(), playback: { url: source.url, headers: source.requestHeaders, title: videoTarget.title,
    ...(addonSubtitles ? { subtitleGrant: grant } : {}), subtitleKey } };
}

async function listSubtitles(current) {
  const addons = registry.list().filter(addon => supports(addon, 'subtitles', current.target));
  const settled = await Promise.allSettled(addons.map(addon => registry.fetchSubtitles(addon.addonId, current.target)));
  const results = [];
  const counts = new Map();
  const seen = new Map();
  current.choices.clear();
  const add = (subtitle, label) => {
    const { source: { addonId }, url } = subtitle;
    let urls = seen.get(addonId);
    if (!urls) { urls = new Set(); seen.set(addonId, urls); }
    if (results.length >= 500 || urls.has(url)) return;
    urls.add(url);
    const language = subtitleLanguageLabel(/^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/i.test(subtitle.language) ? subtitle.language : undefined);
    const key = `${addonId}\0${language}`;
    const count = (counts.get(key) || 0) + 1;
    counts.set(key, count);
    const reference = randomBytes(18).toString('base64url');
    current.choices.set(reference, { addonId, url });
    results.push({ name: `${language} ${count}`, language, source: label, reference });
  };
  for (const subtitle of current.source.subtitles || []) add(subtitle, 'From this stream');
  settled.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      for (const subtitle of result.value.subtitles) add(subtitle, addons[index].manifest.name);
    }
  });
  if (!results.length && settled.some(result => result.status === 'rejected')) {
    throw new DiscoverError('An add-on could not list subtitles. Try again.');
  }
  return { results };
}

async function subtitleAction(command) {
  if (!playback || command.grant !== playback.grant) throw new DiscoverError('This playback session has ended.');
  registry.requireEnabledRecord(playback.source.source.addonId);
  if (command.action === 'list-subtitles') return listSubtitles(playback);
  const choice = playback.choices.get(command.reference);
  if (!choice) throw new DiscoverError('This subtitle listing has expired. Search again.');
  const text = await registry.fetchSubtitleFile(choice.addonId, choice.url);
  const { srt, error } = captionTextToSrt(text);
  if (error) throw new DiscoverError(error);
  return { srt };
}

async function handle(command) {
  switch (command.action) {
    case 'init': await initialize(command.scope); break;
    case 'reload': {
      if (!storage || !vault) throw new DiscoverError('Secure storage is unavailable.');
      restore(storage.prepare('SELECT revision, data FROM prefs WHERE id = 1').get());
      pending = undefined;
      clearBrowse();
      break;
    }
    case 'review': await reviewAddon(command); break;
    case 'enable': {
      if (!pending) throw new DiscoverError('Review the add-on before enabling it.');
      if (pending.review.manifest.behaviorHints.configurationRequired && !pending.review.manifest.config?.length) {
        throw new DiscoverError('This add-on requires configuration on its own website. Paste its configured manifest URL.');
      }
      const next = { configuration: new Map(settings.configuration), tmdb: settings.tmdb };
      next.configuration.set(pending.review.addonId, configuration(command.values));
      const candidate = makeRegistry(next, pending.candidate.toJSON());
      candidate.approve(pending.review.addonId, { confirmed: true, reviewToken: pending.review.reviewToken });
      save(candidate, next);
      pending = undefined;
      clearBrowse();
      break;
    }
    case 'cancel': pending = undefined; break;
    case 'disable': case 'remove': {
      const next = { configuration: new Map(settings.configuration), tmdb: settings.tmdb };
      const candidate = makeRegistry(next, registry.toJSON());
      if (command.action === 'remove') { candidate.remove(command.provider); next.configuration.delete(command.provider); }
      else candidate.disable(command.provider);
      save(candidate, next);
      pending = undefined;
      if (command.provider === catalog?.provider) clearBrowse();
      else clearStreams();
      break;
    }
    case 'tmdb-settings': {
      const credential = safeText(command.credential, 501);
      if (credential && !/^[A-Za-z0-9_.-]{8,500}$/.test(credential)) throw new DiscoverError('Enter a valid TMDB API key or access token.');
      if (credential) await tmdb('configuration', {}, credential);
      const next = { configuration: new Map(settings.configuration), tmdb: credential };
      save(makeRegistry(next, registry.toJSON()), next);
      if (catalog?.provider === 'tmdb') clearBrowse();
      return state(credential ? (persistence === 'saved' ? 'TMDB credential saved.' : 'TMDB credential set for this session.') : 'TMDB credential removed.');
    }
    case 'catalog': {
      const result = await browse(command, 1);
      pending = undefined;
      return { ...result, review: null };
    }
    case 'page': {
      if (!catalog) throw new DiscoverError('Choose a catalog first.');
      const offset = command.next === true ? 1 : -1;
      if (offset === 1 && !catalog.next || offset === -1 && catalog.page === 1) return state();
      return browse(catalog, catalog.page + offset);
    }
    case 'detail': return itemDetails(command.id);
    case 'streams': return findStreams(command.refresh === true ? videoTarget?.episodeId : command.id);
    case 'close-streams': clearStreams(); break;
    case 'play': return play(command.index);
    case 'list-subtitles': case 'download-subtitle': return subtitleAction(command);
    case 'close-playback':
      if (playback?.grant === command.grant) playback = undefined;
      return {};
    case 'external': {
      const source = streams[command.index];
      const url = source?.externalUrl || (source?.ytId ? `https://www.youtube.com/watch?v=${source.ytId}` : null);
      if (!url) throw new DiscoverError('That external link is no longer available.');
      registry.requireEnabledRecord(source.source.addonId);
      await resolveSafeProviderAddress(new URL(url));
      return { ...state(), external: url };
    }
    case 'back': clearSelection(); break;
    default: throw new DiscoverError('Choose an available Discover action.');
  }
  return state();
}

for await (const line of createInterface({ input: process.stdin, terminal: false })) {
  try {
    const command = JSON.parse(line);
    if (scopeHash ? command.action === 'init' : command.action !== 'init') {
      throw new DiscoverError('Open Discover again to restart the add-on service.');
    }
    process.stdout.write(JSON.stringify({ ok: true, data: await handle(command) }) + '\n');
  } catch (error) {
    const code = /^[A-Z_]{1,64}$/.test(String(error.code)) ? ` (${error.code})` : '';
    const detail = error instanceof DiscoverError ? error.message : `The add-on request failed${code}. Check the URL, catalog, or provider.`;
    process.stdout.write(JSON.stringify({ ok: false, error: detail }) + '\n');
  }
}
storage?.close();
