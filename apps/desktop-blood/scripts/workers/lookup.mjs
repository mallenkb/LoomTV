// Fetches posters, details and episode lists after a scan. The providers, matching rules
// and their order are Electron's own modules. Providers receive titles, years and IDs,
// never a path. Results and pictures go to the app's own folders.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ffmpeg, run } from './media-tools.mjs';
import { createMetadataItemBuilders } from './electron/main/metadataItemBuilders.mjs';
import { probeMediaFileAsync } from './electron/main/mediaProbeFile.mjs';
import { restoreProviderHealth, safeFetch } from './electron/main/safeFetch.mjs';
import { fetchJikanEpisodesForLocalAnimeSeasons } from './electron/main/scanClassification.mjs';
import { mapWithConcurrency } from './electron/main/libraryScanConcurrency.mjs';
import { computeEpisodeUpdates } from './electron/main/libraryInsights.mjs';
import { recordFirstSeen } from './electron/main/libraryFirstSeen.mjs';
import { createScheduleFetchers, readShowSchedules, refreshShowSchedules } from './electron/main/showSchedule.mjs';
import * as anilist from './electron/main/metadata/anilist.mjs';
import * as cinemeta from './electron/main/metadata/cinemeta.mjs';
import * as fanart from './electron/main/metadata/fanart.mjs';
import * as jikan from './electron/main/metadata/jikan.mjs';
import * as omdb from './electron/main/metadata/omdb.mjs';
import { fetchVideoProviderRatings } from './electron/main/metadata/providerRatings.mjs';
import * as tmdb from './electron/main/metadata/tmdb.mjs';
import * as tvdb from './electron/main/metadata/tvdb.mjs';
import * as tvmaze from './electron/main/metadata/tvmaze.mjs';

const day = 24 * 60 * 60 * 1000;
const list = value => Array.isArray(value) ? value : [];
const text = (value, length = 180) => typeof value === 'string'
  ? value.replace(/\p{C}|\s/gu, ' ').replace(/ +/g, ' ').trim().slice(0, length).toWellFormed() : '';
const names = (value, limit) => [...new Set(list(value).map(v => text(v?.name ?? v, 90)).filter(Boolean))].slice(0, limit);
const tenths = value => Number(value) > 0 && Number(value) <= 10 ? Math.round(Number(value) * 10) : 0;
const numeric = value => /^[1-9]\d{0,9}$/.test(String(value ?? '')) ? String(value) : '';
const year = value => /^(?:18|19|20)\d\d$/.test(String(value)) ? String(value) : '';
const seconds = () => Math.floor(Date.now() / 1000);
const local = value => typeof value === 'string' && isAbsolute(value) && !/^[\\/]{2}/.test(value) && !value.includes('\0');

// Electron's modules report every request on the console. Those reports say whether a
// provider answered, and nothing else may reach the output.
const traffic = { answered: 0, failed: 0 };
export function listen() {
  const note = (label, event) => {
    if (label !== '[operation]' || typeof event !== 'string') return;
    const code = /"resultCode":"(\w+)"/.exec(event)?.[1];
    if (code === 'success' || code === 'http_error') traffic.answered += 1;
    else if (code) traffic.failed += 1;
  };
  console.info = note;
  console.warn = note;
  console.log = console.error = console.debug = () => {};
}

function ownFolder(path, name) {
  if (!local(path) || basename(path) !== name || basename(dirname(path)) !== 'loomtv-blood') throw new Error('Invalid folder');
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(dirname(path)).isDirectory() || !lstatSync(path).isDirectory()) throw new Error('Invalid folder');
  return path;
}

function save(path, data) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (!lstatSync(dirname(path)).isDirectory()) throw new Error('Invalid folder');
  const temporary = path + '.' + process.pid + '.tmp';
  writeFileSync(temporary, data, { mode: 0o600 });
  renameSync(temporary, path);
}

const readJson = path => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return undefined; } };

// ---- Pictures ----

// The width each picture is shown at, doubled for sharp screens.
const widths = { poster: 600, backdrop: 1920, logo: 800, still: 480, face: 256 };

// A picture's place follows from its address, so a record can name it before it arrives.
export function pictureFile(folder, url, kind) {
  const hash = createHash('sha256').update(kind + ' ' + url).digest('hex');
  return join(folder, hash.slice(0, 2), hash + (kind === 'logo' ? '.png' : '.jpg'));
}

export const have = path => { const info = lstatSync(path, { throwIfNoEntry: false }); return Boolean(info?.isFile() && info.size); };

async function download(folder, url, kind) {
  if (!/^https:\/\//i.test(url)) return '';
  const target = pictureFile(folder, url, kind);
  if (lstatSync(dirname(target), { throwIfNoEntry: false })?.isSymbolicLink()) return '';
  if (have(target)) return target;
  const response = await safeFetch(url, { headers: { accept: 'image/*' } },
    { maxBytes: 20 * 1024 * 1024, timeoutMs: 15_000, retries: 1, operation: 'artwork' });
  if (!response.ok) return '';
  const data = Buffer.from(await response.arrayBuffer());
  const jpeg = data.subarray(0, 3).equals(Buffer.from([255, 216, 255]));
  const png = data.subarray(0, 4).equals(Buffer.from([137, 80, 78, 71]));
  const webp = data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP';
  if (!jpeg && !png && !webp) return '';
  let picture = data;
  if (data.length > (kind === 'logo' ? 200 : 120) * 1024 || webp) {
    try {
      picture = await run(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-threads', '1', '-f', jpeg ? 'jpeg_pipe' : png ? 'png_pipe' : 'webp_pipe',
        '-i', 'pipe:0', '-vf', `scale='min(${widths[kind]},iw)':-2`, '-frames:v', '1', '-f', 'image2',
        ...(kind === 'logo' ? ['-vcodec', 'png'] : ['-vcodec', 'mjpeg', '-q:v', '3']), 'pipe:1'],
      { input: data, limit: 16 * 1024 * 1024 });
    } catch { /* keep the original */ }
  }
  save(target, picture.length ? picture : data);
  return target;
}

// Electron tries at most two addresses for each kind of artwork.
async function firstPicture(folder, urls, kind) {
  for (const url of [...new Set(urls.filter(url => /^https:\/\//i.test(url ?? '')))].slice(0, 2)) {
    try {
      const path = await download(folder, url, kind);
      if (path) return path;
    } catch { /* try the next one */ }
  }
  return '';
}

// ---- Titles ----

const online = () => ({
  ...anilist, ...cinemeta, ...fanart, ...jikan, ...omdb, ...tmdb, ...tvdb, ...tvmaze,
  fetchJikanEpisodesForLocalAnimeSeasons, fetchVideoProviderRatings,
});

const seasonFolder = name => /^(?:s\d{1,2}|(?:season|series)\s*\d{1,2}|specials?)$/i.test(name.trim());

function showFolder(path) {
  const parent = dirname(path);
  return seasonFolder(basename(parent)) ? dirname(parent) : parent;
}

function builders(request, providers, probe) {
  // Pin the search term. Guessing from a parent directory can expose private folder names.
  const ids = request.ids ?? {};
  const existing = { title: request.known || request.title, year: Number(request.year) || 0, providerIds: {
    imdbId: ids.imdb, tmdbId: ids.tmdb, tvdbId: ids.tvdb, tvmazeId: ids.tvmaze, malId: ids.mal } };
  const files = list(request.episodes).map(({ path, order }) => ({
    season: Math.floor(order / 1000), episode: order % 1000, filePath: path, title: '', subtitles: [] }));
  const keys = request.keys ?? {};
  return { files, ...createMetadataItemBuilders({
    ...providers,
    getExistingItem: () => existing,
    scanEpisodeFiles: async () => files,
    extractSeasons: async () => [...new Set(files.map(f => f.season))].sort((a, b) => a - b).map(number => ({
      number, title: number ? 'Season ' + number : 'Specials', episodeCount: files.filter(f => f.season === number).length })),
    // The first files are enough to read a show's own tags and picture format.
    probeMediaFile: async path => files.length && files.findIndex(f => f.filePath === path) > 3 ? {} : probe(path),
    enrichProviderRatings: async item => ({ ...item, providerRatings: await providers.fetchVideoProviderRatings(item.providerIds?.imdbId,
      item.type === 'movie' || item.format?.toLowerCase() === 'movie' ? 'movie' : 'series',
      { omdbApiKey: keys.omdb, mdblistApiKey: keys.mdblist, existing: item.providerRatings }) }),
    // The scan already prefers artwork beside the video, and thumbnails are made on demand.
    getEmbeddedArtworkUrl: () => '', getLocalFolderArtworkUrl: () => '', getLocalMovieArtworkUrl: () => '', getLocalThumbnailUrl: () => '',
    orderedArtworkCandidates: (...urls) => [...new Set(urls.filter(url => url?.trim()))],
  }) };
}

function contentRating(item) {
  const ratings = item.contentRatings ?? {};
  for (const country of ['US', 'GB', 'CA', 'AU', ...Object.keys(ratings)]) {
    const code = text(ratings[country]?.code, 30);
    if (code) return code;
  }
  return text(item.contentRating, 30);
}

const scoreLabels = [['imdb', 'IMDb', 10], ['rottenTomatoes', 'Rotten Tomatoes', 100], ['popcornmeter', 'Popcornmeter', 100], ['metacritic', 'Metacritic', 100]];

// Turns Electron's record into Blood's. `later` collects the pictures to fetch after the cards are filled.
export function shape(item, request, folder, later) {
  const picture = (url, kind) => {
    if (!/^https:\/\//i.test(url ?? '')) return '';
    const path = pictureFile(folder, url, kind);
    if (!have(path)) later.push({ url, kind });
    return path;
  };
  const ids = item.providerIds ?? {};
  const facts = item.localMetadata ?? {};
  const whole = value => Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  const trailer = /^https:\/\/(?:www\.)?(?:youtube\.com\/watch\?v=|youtu\.be\/)([a-zA-Z0-9_-]{11})/.exec(item.trailerUrl ?? '')?.[1];
  return {
    key: request.key, title: text(item.title, 500) || request.title, year: year(item.year) || request.year,
    kind: request.kind, anime: item.type === 'anime', format: text(item.format, 40),
    summary: text(item.summary, 2500), rating: tenths(item.rating),
    scores: scoreLabels.flatMap(([key, source, scale]) => {
      const score = item.providerRatings?.[key];
      return Number.isFinite(score?.value) && score.value > 0 && score.value <= scale ? [{ source, value: score.value + '/' + scale }] : [];
    }),
    content_rating: contentRating(item), runtime: text(item.runtime, 40), genres: names(item.genres, 16),
    cast: list(item.cast).slice(0, 24).flatMap(person => {
      const name = text(person?.characterName || person?.name, 90);
      if (!name) return [];
      const anime = item.type === 'anime';
      return [{ name, role: text(anime ? person.characterRole : person.character, 90), image: picture(anime ? person.characterImage : person.image, 'face'),
        ...(anime && person.voiceActorName && { actor: text(person.voiceActorName, 90), actor_image: picture(person.voiceActorImage, 'face') }) }];
    }),
    providers: names(item.streamingProviders, 16), trailer: trailer ? 'https://www.youtube.com/watch?v=' + trailer : '',
    imdb: /^tt\d{7,12}$/.test(ids.imdbId) ? ids.imdbId : '', tmdb: numeric(ids.tmdbId), tvdb: numeric(ids.tvdbId),
    tvmaze: numeric(ids.tvmazeId), mal: numeric(ids.malId), anilist: numeric(ids.anilistId),
    tagline: text(item.tagline), status: text(item.status || item.showStatus, 80), studios: names(item.studios, 16),
    seasons: list(item.seasons).filter(s => Number.isSafeInteger(s?.number) && s.number >= 0).map(season => ({ number: season.number, title: text(season.title, 120) })),
    media: { width: whole(facts.width), height: whole(facts.height), video: text(facts.videoCodec, 24), audio: text(facts.audioCodec, 24),
      duration: whole(facts.durationSeconds), size: whole(facts.fileSize || item.fileSize), subtitles: whole(facts.subtitleTracks) },
    episodes: request.kind !== 'Series' ? [] : list(item.episodes).filter(ep =>
      Number.isSafeInteger(ep?.season) && ep.season >= 0 && Number.isSafeInteger(ep.number) && ep.number > 0 && ep.number < 1000).map(ep => ({
      order: ep.season * 1000 + ep.number, title: text(ep.title), summary: text(ep.summary, 1600), still: picture(ep.still, 'still'),
      air_date: /^\d{4}-\d\d-\d\d/.exec(ep.airDate ?? '')?.[0] ?? '', rating: tenths(ep.rating), runtime: whole(ep.runtime) })),
    updated: seconds(),
  };
}

const matched = info => Boolean(info.imdb || info.tmdb || info.tvdb || info.tvmaze || info.mal || info.anilist);

export async function lookupTitle(request, folder, later, providers = online(), probe = probeMediaFileAsync) {
  if (!local(request.path) || !text(request.title) || list(request.episodes).some(ep => !local(ep?.path))) {
    return { key: request.key, error: 'missing' };
  }
  const before = { ...traffic };
  const number = Number(request.year) || 0;
  const keys = request.keys ?? {};
  const { files, buildMovieItemFromFile, buildTVItemFromFolder } = builders(request, providers, probe);
  const credentials = { omdbApiKey: keys.omdb, tmdbApiKey: keys.tmdb, tvdbApiKey: keys.tvdb, fanartApiKey: keys.fanart };
  const forced = { movies: 'movie', anime: 'anime' }[request.folder_kind];
  let item;
  if (request.kind === 'Series') {
    if (!files.length) return { key: request.key, error: 'missing' };
    const fullPath = showFolder(files[0].filePath);
    item = await buildTVItemFromFolder({ fullPath, entryName: basename(fullPath), id: request.key, subtitles: [], year: number,
      cleanTitle: request.title, itemType: forced === 'anime' ? 'anime' : 'tv', ...credentials });
  } else {
    item = await buildMovieItemFromFile({ fullPath: request.path, fileName: basename(request.path), titleFallback: request.title,
      subtitles: [], year: number, forcedType: forced, ...credentials });
  }
  if (!item) return { key: request.key, error: 'missing' };
  // A folder's own kind wins over the providers' guess.
  if (request.folder_kind === 'tvShows' && item.type === 'anime') item.type = 'tv';
  const info = shape(item, request, folder, later);
  // No answer from anyone is a connection problem, not a missing title.
  if (!matched(info) && traffic.answered === before.answered && traffic.failed > before.failed) return { key: request.key, error: 'offline' };
  [info.poster, info.backdrop, info.logo] = await Promise.all([
    firstPicture(folder, [item.poster, ...list(item.posterCandidates)], 'poster'),
    firstPicture(folder, [item.backdrop, ...list(item.backdropCandidates)], 'backdrop'),
    firstPicture(folder, [item.logo, ...list(item.logoCandidates)], 'logo'),
  ]);
  return { key: request.key, info };
}

const waiting = folder => join(folder, 'waiting.json');

async function titles(request, folder) {
  const later = [];
  const keys = request.keys ?? {};
  // Electron builds two titles at a time.
  const results = await mapWithConcurrency(list(request.titles).slice(0, 16), 2, async entry => {
    try {
      return await lookupTitle({ ...entry, keys }, folder, later);
    } catch {
      return { key: entry.key, error: 'unavailable' };
    }
  });
  if (request.manual === true) {
    // A one-title request must never drain a previous automatic queue.
    await mapWithConcurrency(later.slice(0, 24), 4, entry => download(folder, entry.url, entry.kind).catch(() => ''));
    for (const { info } of results) {
      for (const person of info?.cast ?? []) {
        if (person.image && !have(person.image)) person.image = '';
        if (person.actor_image && !have(person.actor_image)) person.actor_image = '';
      }
      for (const episode of info?.episodes ?? []) if (episode.still && !have(episode.still)) episode.still = '';
    }
  } else if (later.length) {
    const queued = new Map();
    for (const entry of [...list(readJson(waiting(folder))), ...later]) {
      if (entry?.url && Object.hasOwn(widths, entry.kind)) queued.set(entry.kind + ' ' + entry.url, entry);
    }
    save(waiting(folder), JSON.stringify([...queued.values()].slice(-100_000)));
  }
  return { results, left: 0, missing: [] };
}

// Cast photos and episode stills, once every card has its own artwork.
async function pictures(folder) {
  const queue = list(readJson(waiting(folder)));
  const batch = queue.splice(0, 48);
  const missing = [];
  await mapWithConcurrency(batch, 4, async entry => {
    if (typeof entry?.url !== 'string' || !Object.hasOwn(widths, entry.kind)) return;
    const path = await download(folder, entry.url, entry.kind).catch(() => '');
    if (!path) missing.push(pictureFile(folder, entry.url, entry.kind));
  });
  if (queue.length) save(waiting(folder), JSON.stringify(queue));
  else rmSync(waiting(folder), { force: true });
  return { results: [], left: queue.length, missing };
}

// Removes pictures no title uses. New ones stay for a day in case a save is pending.
export function clean(folder, used, now = Date.now()) {
  const keep = new Set(used);
  let removed = 0;
  for (const shard of readdirSync(folder)) {
    if (!/^[0-9a-f]{2}$/.test(shard) || !lstatSync(join(folder, shard)).isDirectory()) continue;
    for (const name of readdirSync(join(folder, shard))) {
      const path = join(folder, shard, name);
      if (!/^[0-9a-f]{64}\.(?:jpg|png)$/.test(name) || keep.has(path)) continue;
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info?.isFile() || now - info.mtimeMs < day) continue;
      rmSync(path, { force: true });
      removed += 1;
    }
  }
  return removed;
}

// ---- New, missing and upcoming episodes ----

function openUpdates(file) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=DELETE; PRAGMA busy_timeout=2000;
    CREATE TABLE IF NOT EXISTS show_schedule_cache (cache_key TEXT PRIMARY KEY, episodes_json TEXT NOT NULL, fetched_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS library_first_seen (seen_key TEXT PRIMARY KEY, first_seen_at INTEGER NOT NULL, bulk INTEGER NOT NULL DEFAULT 0, present INTEGER NOT NULL DEFAULT 1);`);
  // The one better-sqlite3 call Electron's modules make that Node's SQLite lacks.
  db.transaction = work => (...args) => {
    db.exec('BEGIN');
    try { work(...args); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  return db;
}

const added = path => { try { const info = statSync(path); return info.birthtimeMs || info.mtimeMs || null; } catch { return null; } };

export async function updates(request, file, fetchers, now = Date.now()) {
  const progress = {};
  const items = list(request.items).map(entry => {
    const files = list(entry.episodes).map(ep => ({ season: Math.floor(ep.order / 1000), episode: ep.order % 1000, filePath: ep.path }));
    for (const ep of [entry, ...list(entry.episodes)]) if (ep.started) progress[ep.path] = { position: 1, duration: 0, watched: false };
    return { id: entry.key, type: entry.anime ? 'anime' : entry.kind === 'Movie' ? 'movie' : 'tv', title: entry.title, year: Number(entry.year) || 0,
      filePath: entry.path, episodeFiles: files, providerIds: {
        imdbId: entry.ids.imdb, tmdbId: entry.ids.tmdb, tvdbId: entry.ids.tvdb, tvmazeId: entry.ids.tvmaze, malId: entry.ids.mal } };
  });
  const db = openUpdates(file);
  try {
    const seen = recordFirstSeen(db, items, { now, fileTime: added, reconcilePresence: request.complete === true });
    const offline = request.online !== true;
    let left = 0;
    if (!offline) {
      const { stale } = readShowSchedules(db, items, { offline, now });
      const batch = stale.slice(0, 12);
      await refreshShowSchedules(db, batch, { now, fetchers });
      // Only one refresh per pass for older schedules that lacked summaries.
      const normalize = db.prepare('SELECT episodes_json FROM show_schedule_cache WHERE cache_key = ?');
      const normalized = db.prepare('UPDATE show_schedule_cache SET episodes_json = ? WHERE cache_key = ?');
      for (const { key } of batch) {
        const row = normalize.get(key);
        if (!row) continue;
        try {
          const episodes = JSON.parse(row.episodes_json);
          if (episodes.length && !episodes.some(ep => 'summary' in ep)) {
            normalized.run(JSON.stringify(episodes.map(ep => ({ ...ep, summary: '' }))), key);
          }
        } catch { normalized.run('[]', key); }
      }
      // A show nobody lists would otherwise be asked for on every pass.
      const mark = db.prepare("INSERT OR IGNORE INTO show_schedule_cache (cache_key, episodes_json, fetched_at) VALUES (?, '[]', ?)");
      const touch = db.prepare('UPDATE show_schedule_cache SET fetched_at = ? WHERE cache_key = ?');
      for (const { key } of batch) { mark.run(key, now); touch.run(now, key); }
      left = stale.length - batch.length;
    }
    const { schedules } = readShowSchedules(db, items, { offline: true, now });
    // An empty list means unknown. Electron then falls back to the library's own episodes.
    for (const [key, episodes] of schedules) if (!episodes.length) schedules.delete(key);
    const found = computeEpisodeUpdates(items, { progress, now, seen, schedules });
    const row = ep => ({ order: ep.season * 1000 + ep.episode, title: text(ep.title), summary: text(ep.summary, 1600), still: '',
      air_date: /^\d{4}-\d\d-\d\d/.exec(ep.airDate ?? '')?.[0] ?? '', rating: 0, runtime: 0 });
    return { left, added: found.newlyAdded, shows: found.shows.map(show => ({
      key: show.mediaId, season: show.newSeason ?? 0, fresh: show.newEpisodes.map(ep => ep.season * 1000 + ep.episode),
      missing: show.missing.slice(0, 2000).map(row), next: show.nextAirs ? [row(show.nextAirs)] : [] })) };
  } finally {
    db.close();
  }
}

export async function lookup(request) {
  if (['titles', 'pictures'].includes(request.operation) && request.online !== true) {
    return { results: [], left: 0, missing: [] };
  }
  if (request.manual && request.titles?.length !== 1) throw new Error('Expected one selected title');
  const folder = ownFolder(request.folder, 'artwork');
  const state = dirname(folder);
  const health = join(state, 'provider-health.json');
  restoreProviderHealth(readJson(health), value => { try { save(health, JSON.stringify(value)); } catch { /* retried next time */ } });
  if (request.operation === 'titles') return titles(request, folder);
  if (request.operation === 'pictures') return existsSync(waiting(folder)) ? pictures(folder) : { results: [], left: 0, missing: [] };
  if (request.operation === 'clean') return { removed: clean(folder, list(request.used)) };
  if (request.operation === 'updates') {
    const keys = request.keys ?? {};
    return updates(request, join(state, 'updates.sqlite'), createScheduleFetchers({ tvdb: () => keys.tvdb ?? '', tmdb: () => keys.tmdb ?? '' }));
  }
  throw new Error('Invalid operation');
}

if (import.meta.main) {
  listen();
  try {
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) input += chunk;
    const reply = JSON.stringify(await lookup(JSON.parse(input)));
    process.stdout.write(reply, () => process.exit(0));
  } catch {
    process.exitCode = 1;
  }
}
