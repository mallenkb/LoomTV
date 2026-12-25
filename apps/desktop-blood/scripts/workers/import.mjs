// Backup previews and the optional desktop connection share the schema reader.
// Only the dedicated desktop worker can open the active database with its WAL.
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, normalize, parse, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const maxRows = 100000;
const maxBytes = 32 * 1024 * 1024;
const formats = new Set('3gp avi divx flv m2ts m4v mkv mov mp4 mpeg mpg mts mxf ogm ogv ts vob webm wmv'.split(' '));

function local(path, folder = false) {
  if (typeof path !== 'string' || !isAbsolute(path) || /^[\\/]{2}/.test(path) ||
      path.length > 4096 || [...path].some(c => c < ' ' || c.charCodeAt(0) === 127) || path.split(/[\\/]/).includes('..')) return '';
  const file = normalize(path);
  if (file === parse(file).root) return '';
  if (folder) return file.endsWith(sep) ? file.slice(0, -1) : file;
  return formats.has(extname(file).slice(1).toLowerCase()) ? file : '';
}

function snapshot() {
  return { roots: [], root_kinds: [], favorites: [], watchlist: [], history: [], titles: [], settings: {}, skipped: 0 };
}

const sidebar = ['anime', 'tv', 'movies', 'discover', 'my-list', 'divider'];
function sidebarIds(values, hidden) {
  if (!Array.isArray(values) || values.length > 256 || values.some(v => typeof v !== 'string')) return;
  const ids = [...new Set(values.map(v => v.trim()).filter(id => {
    if (!id || id.length > 8192 || /\p{Cc}/u.test(id)) return false;
    return sidebar.includes(id) || ['others','live','downloads','history'].includes(id)
      || /^(?:group|folder|live|stremio):.+/.test(id)
      || (hidden && ['photos','music','audiobooks','books','comics'].includes(id));
  }))];
  if (!hidden) {
    // Match normalizeSidebarNavOrder when a built-in was added after export.
    for (const [index, id] of sidebar.entries()) {
      if (ids.includes(id)) continue;
      const next = sidebar.slice(index + 1).find(other => ids.includes(other));
      ids.splice(next ? ids.indexOf(next) : ids.length, 0, id);
    }
  }
  return ids;
}

// The renderer stores title IDs. Resolve them against this owner's catalog
// only, after series IDs have been associated with playable episodes.
function desktopLayout(result, layout, resolvePin) {
  if (!layout || ![layout.order, layout.hidden, layout.pins].every(values =>
    Array.isArray(values) && values.length <= maxRows && values.every(id => typeof id === 'string'))) return;
  const sections = ['Continue Watching', 'My List', 'Anime', 'TV Shows', 'Movies', 'Pinned'];
  const order = layout.order.map(name => sections.indexOf(name));
  if (order.length === 5 && !order.includes(5)) order.unshift(5);
  const settings = result.settings;
  if (order.length === 6 && new Set(order).size === 6 && !order.includes(-1)) settings.home_order = order;
  if (layout.hidden.every(name => sections.includes(name))) {
    settings.hidden_rows = layout.hidden.reduce((mask, name) => mask | (1 << sections.indexOf(name)), 0);
  }
  if ([0.8, 1, 1.2].includes(layout.scale)) settings.poster_scale = Math.round(layout.scale * 100);
  if ([0.5, 1, 1.5].includes(layout.spacing)) settings.grid_spacing = Math.round(layout.spacing * 100);
  const defaults = [...'kjlfr,.'];
  const map = layout.shortcuts;
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    const keys = defaults.map(key => Object.hasOwn(map, key) ? map[key] : key);
    if (keys.every(k => typeof k === 'string' && /^[a-z.,]$/.test(k) && !'msa'.includes(k))
      && new Set(keys).size === defaults.length) settings.keys = keys.join('');
    else result.skipped++;
  }
  const pins = new Set();
  for (const id of layout.pins) {
    const path = resolvePin(id);
    if (path) pins.add(path);
    else result.skipped++;
  }
  if (pins.size) settings.pins = [...pins];
}

// Standard exports omit the renderer's per-profile layout.
function profileSettings(result, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const settings = result.settings;
  const order = sidebarIds(value.sidebarNavOrder, false), hidden = sidebarIds(value.hiddenSidebarItems, true);
  if (order) settings.sidebar_order = order;
  if (hidden) settings.hidden_sidebar = hidden;
  if (['yellow', 'red', 'blue', 'orange', 'twitch'].includes(value.appThemeColor)) {
    settings.color = value.appThemeColor;
  }
  if (['dark', 'light'].includes(value.appThemeMode)) settings.light_mode = value.appThemeMode === 'light';
  if (['default', 'modern'].includes(value.appHomeStyle)) settings.classic_home = value.appHomeStyle === 'default';
  if (typeof value.showProviderRatingBadges === 'boolean') settings.show_ratings = value.showProviderRatingBadges;
  const loader = ['play-mark', 'logo-mark', 'horizontal-logo'].indexOf(value.appLoaderStyle);
  if (loader >= 0) settings.loader = loader;
  if (['continue-watching', 'featured'].includes(value.appModernHeroMode)) {
    settings.featured = value.appModernHeroMode === 'featured';
  }
  if (['pill', 'default'].includes(value.appPlayerControlStyle)) {
    settings.classic_controls = value.appPlayerControlStyle === 'default';
  }
  if (typeof value.autoplayNextEnabled === 'boolean') settings.autoplay = value.autoplayNextEnabled;
  for (const [source, target, min, max] of [
    ['playbackSkipBackSeconds', 'skip_back_seconds', 1, 3600],
    ['playbackSkipForwardSeconds', 'skip_forward_seconds', 1, 3600],
    ['playbackRewindOnResumeSeconds', 'rewind_seconds', 0, 30],
  ]) {
    const number = value[source];
    if (Number.isInteger(number) && number >= min && number <= max) settings[target] = number;
  }
}

function watch(result, path, value) {
  const file = local(path);
  const seconds = n => Number.isFinite(n) && n >= 0 && n <= 4294967295;
  if (!file || !seconds(value?.duration) || !seconds(value?.position)) {
    result.skipped++;
    return;
  }
  const duration = Math.floor(value.duration);
  const position = Math.floor(value.position);
  result.history.push({
    path: file, position_seconds: duration ? Math.min(duration, position) : position,
    duration_seconds: duration, completed: value.watched === true || value.watched === 1,
  });
}

// File-specific track indexes have no meaning in a different edition.
function playbackDefaults(result, preference) {
  for (const key of ['audio', 'subtitle']) {
    const item = preference?.[key];
    if (typeof item?.enabled !== 'boolean') continue;
    const choice = { enabled: item.enabled };
    for (const [field, limit] of [['language', 48], ['title', 128], ['codec', 48]]) {
      if (typeof item[field] === 'string' && Buffer.byteLength(item[field]) <= limit && !/[\\/\p{Cc}]/u.test(item[field])) {
        const value = text(item[field], limit);
        if (value) choice[field] = value;
      }
    }
    if (item.forced === true) choice.forced = true;
    result.settings[key + '_preference'] = choice;
  }
}

function profile(bundle) {
  if (bundle?.format !== 'loomtv.profile.v1' || !['owner', 'standard'].includes(bundle.profile?.type) ||
      !bundle.progress || typeof bundle.progress !== 'object' || Array.isArray(bundle.progress)) {
    return { issue: 'format' };
  }
  const result = snapshot();
  profileSettings(result, bundle.preferences);
  desktopLayout(result, bundle.desktopLayout ?? bundle.preferences?.desktopLayout ?? bundle.preferences?.layout,
    id => local(Object.hasOwn(bundle.mediaPaths ?? {}, id) ? bundle.mediaPaths[id] : id));
  playbackDefaults(result, bundle.trackPreferences?.['player:defaults']);
  const rows = Object.entries(bundle.progress);
  if (rows.length > maxRows) return { issue: 'size' };
  rows.sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0));
  for (const [path, value] of rows) watch(result, path, value);
  // Profile exports have no mapping from opaque list IDs to local files.
  result.skipped += Array.isArray(bundle.lists) ? bundle.lists.length : 0;
  return result;
}

const list = value => Array.isArray(value) ? value : [];
const text = (value, length = 180) => typeof value === 'string'
  ? value.replace(/\p{Cc}/gu, ' ').trim().slice(0, length).toWellFormed() : '';
const names = values => [...new Set(list(values).slice(0, 32).map(v => text(v?.name ?? v, 90)).filter(Boolean))];
const rating = value => Number.isFinite(value) && value > 0 && value <= 10 ? Math.round(10 * value) : 0;
const numericId = value => /^(?:[1-9]\d{0,11})$/.test(String(value)) ? String(value) : '';
const timestamp = value => Number.isSafeInteger(value) && value > 0 ? Math.floor(value > 1e11 ? value / 1000 : value) : 0;
const columns = (db, table) => new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(c => c.name));
const image = /\.(?:png|webp|gif|avif|jpe?g|heic)$/i;
const underRoot = (roots, file) => roots.some(root => file.startsWith(root + sep));

function extension(value) {
  try {
    const item = JSON.parse(value || '{}');
    return item && typeof item === 'object' && !Array.isArray(item) ? item : null;
  } catch { return null; }
}

// Mirror Electron's artworkCacheOwner without fetching an original or exposing
// the provider URL. TMDB and locally resized copies can have different keys.
function rendition(source) {
  const base = source.replace(/#loom-width=\d+$/, '');
  const owner = base.replace(/^(https?:\/\/image\.tmdb\.org\/t\/p\/)(w\d+|original)\//, '$1*/');
  const size = source.match(/#loom-width=(\d+)$/)?.[1] || source.match(/\/t\/p\/w(\d+)\//)?.[1];
  return { owner, width: size ? Number(size) : Infinity };
}

function imageResolver(db, roots, live) {
  const main = db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
  const cache = main ? join(dirname(main), 'artwork-cache') : '';
  const cached = new Map();
  const attrs = columns(db, 'artwork_cache');
  const regular = path => {
    try {
      const st = lstatSync(path);
      return st.isFile() && st.size > 0 && st.size <= 32 * 1024 * 1024;
    } catch { return false; }
  };
  if (cache && attrs.has('source_url') && attrs.has('cache_path') &&
      lstatSync(cache, { throwIfNoEntry: false })?.isDirectory()) {
    const entries = db.prepare('SELECT source_url,cache_path FROM artwork_cache WHERE length(source_url)<=4096 AND length(cache_path)<=4096 LIMIT ' + maxRows);
    for (const row of entries.iterate()) {
      const path = local(row.cache_path, true);
      if (!path || !image.test(path) || typeof row.source_url !== 'string') continue;
      // SQLite expands macOS /var and /tmp aliases when reporting the main database.
      const parent = dirname(path);
      if (parent !== cache && !(process.platform === 'darwin' && /^\/(?:var|tmp)\//.test(parent) &&
          '/private' + parent === cache)) continue;
      const { owner, width } = rendition(row.source_url);
      if ((cached.get(owner)?.width ?? 0) < width && regular(path)) cached.set(owner, { path, width });
    }
  }
  return (...choices) => {
    for (const source of choices) {
      if (typeof source !== 'string' || !source || source.length > 4096) continue;
      const entry = cached.get(rendition(source).owner);
      if (entry) return entry.path;
      // An exported backup must not cause arbitrary paths from its JSON to
      // be opened. Only the user's live library can name local sidecars.
      if (!live) continue;
      const file = local(source, true);
      if (file && image.test(file) && underRoot(roots, file) && regular(file)) return file;
    }
    return '';
  };
}

function titleRecord(row, ext, art) {
  const meta = ext.metadata ?? {};
  const ids = ext.providerIds ?? meta.providerIds ?? {};
  const artwork = field => art(meta[field], ext.artwork?.[field], ...list(meta[field + 'Candidates']).slice(0, 16));
  const people = values => list(values).slice(0, 24).flatMap(person => {
    const name = text(person?.name ?? person?.voiceActorName ?? person, 90);
    if (!name) return [];
    const role = text(person?.character || person?.characterName || person?.role, 90);
    const image = art(person?.image, person?.voiceActorImage, person?.characterImage);
    return [{ name, ...(role && { role }), ...(image && { image }) }];
  });
  const scores = [];
  for (const [key, source, scale] of [['imdb', 'IMDb', 10], ['rottenTomatoes', 'Rotten Tomatoes', 100],
    ['popcornmeter', 'Popcornmeter', 100], ['metacritic', 'Metacritic', 100]]) {
    const score = meta.providerRatings?.[key];
    if (score?.scale === scale && Number.isFinite(score.value) && score.value >= 0 && score.value <= scale) {
      scores.push({ source, value: score.value + '/' + scale });
    }
  }
  const info = {
    title: text(row.title, 500), kind: row.media_kind === 'movie' ? 'Movie' : 'Series',
    year: /^[12]\d{3}$/.test(row.year) ? String(row.year) : '', anime: row.anime_likely === 1,
    summary: text(ext.summary ?? meta.summary, 2500),
  };
  const optional = {
    poster: artwork('poster'), backdrop: artwork('backdrop'), logo: artwork('logo'),
    rating: rating(ext.rating ?? meta.rating), scores, content_rating: text(meta.contentRating, 30),
    genres: names(ext.genres ?? meta.genres), runtime: text(meta.runtime, 40), status: text(meta.showStatus ?? meta.status, 60),
    tagline: text(meta.tagline), cast: people(meta.cast), crew: people(meta.crew), studios: names(meta.studios),
    providers: names(meta.streamingProviders), added: timestamp(row.created_at), updated: timestamp(row.updated_at),
    imdb: typeof ids.imdbId === 'string' && /^tt\d{7,12}$/.test(ids.imdbId) ? ids.imdbId : '',
    tmdb: numericId(ids.tmdbId), tvdb: numericId(ids.tvdbId), tvmaze: numericId(ids.tvmazeId),
    anilist: numericId(ids.anilistId ?? ids.aniListId),
    trailer: typeof meta.trailerUrl === 'string' && /^https:\/\/www\.youtube\.com\/watch\?v=[a-zA-Z0-9_-]{11}$/.test(meta.trailerUrl)
      ? meta.trailerUrl : '',
  };
  for (const [key, value] of Object.entries(optional)) {
    if (Array.isArray(value) ? value.length : value) info[key] = value;
  }
  return info;
}

function readCatalog(db, sourceRows, result, live, files) {
  const art = imageResolver(db, result.roots, live);
  const attrs = columns(db, 'catalog_items');
  const extra = ['id', 'series_season', 'series_episode', 'created_at', 'updated_at'].filter(c => attrs.has(c));
  const titles = new Map();
  const sources = new Map();
  const seenEpisodes = new Map();
  const firstEpisode = new Map();
  // Parent IDs are authoritative. Two releases can share a series title.
  const items = db.prepare('SELECT ' + [...extra, 'media_kind', 'title', 'year', 'anime_likely', 'extension_json'].join(',') +
    " FROM catalog_items WHERE media_kind IN ('movie','series','episode') AND COALESCE(length(extension_json),0)<=1048576" +
    " ORDER BY media_kind='episode' LIMIT " + (maxRows + 1));
  let count = 0;
  for (const row of items.iterate()) {
    if (++count > maxRows) throw new RangeError();
    const ext = extension(row.extension_json);
    if (!ext) { result.skipped++; continue; }
    if (ext.nativeRemoved || ext.nativeEpisodeHidden) continue;
    if (row.media_kind !== 'episode') {
      if (typeof row.title !== 'string' || !row.title.trim() || row.title.length > 500) { result.skipped++; continue; }
      const title = titleRecord(row, ext, art);
      result.titles.push(title);
      if (row.id != null) {
        if (title.kind === 'Series') titles.set(row.id, title);
        else if (live) sources.set(row.id, { title });
      }
      continue;
    }
    const title = titles.get(ext.seriesId);
    const season = row.series_season, number = row.series_episode;
    if (!title || !Number.isInteger(season) || !Number.isInteger(number) ||
        season < 0 || season > 99 || number < 1 || number > 999) continue;
    const order = season * 1000 + number;
    // Series favorites are keyed by the series ID, but local files belong
    // to individual episodes. Use the earliest available episode as the anchor.
    const path = files.get(row.id);
    const first = firstEpisode.get(ext.seriesId);
    if (path && (!first || order < first.order)) firstEpisode.set(ext.seriesId, { order, path });
    const meta = ext.metadata ?? {};
    const episode = 'S' + String(season).padStart(2, '0') + 'E' + String(number).padStart(2, '0');
    const name = text(row.title);
    if (live && row.id != null) sources.set(row.id, { title, episode, order, name });
    if (!seenEpisodes.has(title)) seenEpisodes.set(title, new Set());
    const orders = seenEpisodes.get(title);
    if (orders.has(order)) continue;
    orders.add(order);
    const entry = { order, title: name };
    const summary = text(ext.summary ?? meta.summary, 1600);
    if (summary) entry.summary = summary;
    const still = art(meta.still, ext.artwork?.still, meta.thumbnail);
    if (still) entry.still = still;
    const score = rating(ext.rating ?? meta.rating);
    if (score) entry.rating = score;
    if (typeof meta.airDate === 'string' && /^\d{4}-\d\d-\d\d$/.test(meta.airDate)) entry.air_date = meta.airDate;
    const duration = meta.localMetadata?.durationSeconds;
    if (Number.isFinite(duration) && duration > 0 && duration < 86400) entry.runtime = Math.round(duration / 60);
    (title.episodes ??= []).push(entry);
  }
  for (const title of titles.values()) title.episodes?.sort((a, b) => a.order - b.order);
  for (const [id, first] of firstEpisode) {
    if (!files.has(id)) files.set(id, first.path);
  }
  if (!live) return;
  result.catalog = [];
  const seen = new Set();
  for (const row of sourceRows) {
    const match = sources.get(row.media_id);
    const path = local(row.locator);
    if (!match || !path || seen.has(path) || !underRoot(result.roots, path)) continue;
    seen.add(path);
    const { title, episode, order, name } = match;
    const item = { path, title: title.title, kind: title.kind, year: title.year };
    if (episode) {
      item.episode = episode;
      item.episode_order = order;
      item.episode_title = text(extension(row.extra)?.title) || name;
    }
    result.catalog.push(item);
  }
}

// Regular previews return a count. A separate confirmed request may read the
// URLs from an immutable backup. The connected library never requests them.
function liveSources(db, include) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='iptv_sources'").get()) return {};
  const fields = new Set(db.prepare("SELECT name FROM pragma_table_info('iptv_sources')").all().map(row => row.name));
  if (!fields.has('playlist_url')) return {};
  const count = db.prepare("SELECT count(*) AS n FROM (SELECT 1 FROM iptv_sources WHERE playlist_url LIKE 'https://%' LIMIT 24)").get().n;
  if (!include) return { live_count: count };
  const expr = name => fields.has(name) ? name : "''";
  const sort = fields.has('sort_order') ? 'ORDER BY sort_order' : '';
  const rows = db.prepare(`SELECT substr(${expr('name')},1,60) AS name, substr(${expr('icon_id')},1,32) AS icon,
    playlist_url AS playlist, CASE WHEN length(${expr('epg_url')}) <= 4096 THEN ${expr('epg_url')} END AS guide
    FROM iptv_sources WHERE playlist_url LIKE 'https://%' AND length(playlist_url) <= 4096 ${sort} LIMIT 24`).all();
  const secure = text => {
    if (typeof text !== 'string' || !URL.canParse(text)) return '';
    const url = new URL(text);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
  };
  const sources = [];
  for (const row of rows) {
    const playlist = secure(row.playlist);
    if (!playlist || sources.some(item => item.playlist === playlist)) continue;
    // An address used as a label must never escape into preferences.
    const name = typeof row.name === 'string' && !/[/:@?=&#]/.test(row.name) ? row.name.trim() : '';
    const icon = ['entertainment', 'movies', 'series', 'kids', 'news', 'sports'].includes(row.icon) ? row.icon : 'general';
    sources.push({ name: name || 'Live TV', icon, playlist, guide: secure(row.guide) });
  }
  return { sources };
}

function database(path, sourcesOnly = false) {
  if (['-wal', '-journal', '-shm'].some(suffix => existsSync(path + suffix))) return { issue: 'live' };
  // immutable=1 also suppresses SQLite's normal WAL and shared-memory files.
  const db = new DatabaseSync(pathToFileURL(path).href + '?mode=ro&immutable=1', { readOnly: true });
  try {
    if (sourcesOnly) {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY');
      if (!unlockedOwner(db)) return { issue: 'owner' };
      return liveSources(db, true);
    }
    return readSnapshot(db);
  } finally {
    db.close();
  }
}

function unlockedOwner(db) {
  const owner = db.prepare(`SELECT id, has_pin FROM profiles WHERE kind='adult' AND
    id=(SELECT value FROM meta WHERE key='native_owner_profile')`).get();
  return owner?.has_pin === 0 ? owner : null;
}

// The desktop connection supplies a read-only transaction. An exported
// backup instead uses the immutable connection above.
export function readSnapshot(db, live = false, lookupLayout) {
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY');
  const rows = (query, ...values) => {
    const data = db.prepare(query + ' LIMIT ' + (maxRows + 1)).all(...values);
    if (data.length > maxRows) throw new RangeError();
    return data;
  };
  const owner = unlockedOwner(db);
  if (!owner) return { issue: 'owner' };
  const result = snapshot();
  if (!live) Object.assign(result, liveSources(db, false));
  // Electron exposes preferences_json through a temporary view. The
  // canonical file itself uses two payload_json tables. Apply shared
  // preferences last to match the desktop's native profile projection.
  for (const [table, field] of [
    ['native_profile_ui', 'payload_json'],
    ['profile_preferences', 'preferences_json'],
    ['profile_preferences', 'payload_json'],
  ]) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) ||
        !db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table, field)) continue;
    const row = db.prepare(`SELECT ${field} AS payload FROM ${table}
      WHERE profile_id=? AND length(${field}) <= 1048576`).get(owner.id);
    if (typeof row?.payload !== 'string') continue;
    try {
      const value = JSON.parse(row.payload);
      if (table === 'profile_preferences' && field === 'payload_json') {
        profileSettings(result, {
          appThemeColor: value?.themeColor, autoplayNextEnabled: value?.autoplayNextEnabled,
          sidebarNavOrder: value?.sidebarNavOrder, hiddenSidebarItems: value?.hiddenSidebarItems,
          playbackSkipBackSeconds: value?.skipBackSeconds, playbackSkipForwardSeconds: value?.skipForwardSeconds,
          playbackRewindOnResumeSeconds: value?.rewindOnResumeSeconds,
        });
      } else profileSettings(result, value);
    } catch { result.skipped++; }
  }
  for (const [table, field] of [
    ['playback_track_preferences', 'preferences_json'],
    ['track_preferences', 'payload_json'],
  ]) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) ||
        !columns(db, table).has(field)) continue;
    const defaults = db.prepare(`SELECT ${field} AS data FROM ${table}
      WHERE profile_id=? AND scope='player:defaults' AND length(${field})<=65536`).get(owner.id);
    if (typeof defaults?.data !== 'string') continue;
    try { playbackDefaults(result, JSON.parse(defaults.data)); }
    catch { result.skipped++; }
  }
  const hasKind = db.prepare("SELECT 1 FROM pragma_table_info('library_roots') WHERE name='kind'").get();
  const rootKind = hasKind ? 'kind' : "'' AS kind";
  for (const row of rows(`SELECT locator, ${rootKind} FROM library_roots WHERE state!='removed' ORDER BY created_at`)) {
    const root = local(row.locator, true);
    if (!root) { result.skipped++; continue; }
    result.roots.push(root);
    result.root_kinds.push(['movies', 'tvShows', 'anime', 'others'].includes(row.kind) ? row.kind : '');
  }
  const files = new Map();
  // Use the same active sources for playback, list anchors and progress.
  // Otherwise a missing episode can hide a later playable series favorite.
  const attrs = columns(db, 'media_sources');
  const rootCheck = live && attrs.has('root_id') && columns(db, 'library_roots').has('id')
    ? " AND root_id IN (SELECT id FROM library_roots WHERE state!='removed')" : '';
  const extra = live && attrs.has('extension_json') ? ',substr(extension_json,1,65536) AS extra' : '';
  const where = live ? " WHERE state!='missing'" + rootCheck : '';
  const sourceRows = rows("SELECT media_id, locator" + extra + " FROM media_sources" +
    where + " ORDER BY state='online' DESC, indexed_at DESC");
  for (const source of sourceRows) {
    const file = local(source.locator);
    if (file && (!live || underRoot(result.roots, file)) && !files.has(source.media_id)) files.set(source.media_id, file);
  }
  readCatalog(db, sourceRows, result, live, files);
  if (live && lookupLayout) {
    const stored = lookupLayout(owner.id);
    if (stored) {
      desktopLayout(result, stored.layout, id => files.get(id));
      if (!result.settings.hidden_sidebar) profileSettings(result, { hiddenSidebarItems: stored.hiddenSidebarItems });
    }
  }
  const watched = new Map();
  for (const row of rows(`SELECT p.media_id, l.locator, p.position_seconds AS position, p.duration_seconds AS duration,
    p.watched FROM watch_progress p LEFT JOIN native_progress_locators l ON p.media_id=l.media_id AND p.profile_id=l.profile_id
    WHERE p.profile_id=? ORDER BY p.updated_at DESC`, owner.id)) {
    const file = files.get(row.media_id) || local(row.locator);
    if (file && (!live || underRoot(result.roots, file))) watched.set(file, row);
    else result.skipped++;
  }
  for (const row of rows('SELECT media_id, kind FROM profile_list_entries WHERE profile_id=? ORDER BY created_at DESC', owner.id)) {
    const file = files.get(row.media_id);
    if (!file) result.skipped++;
    else if (row.kind === 'favorite') result.favorites.push(file);
    else if (row.kind === 'watchlist') result.watchlist.push(file);
    else if (row.kind === 'watched') watched.set(file, { position: 0, duration: 0, ...watched.get(file), watched: 1 });
    else result.skipped++;
  }
  for (const [file, row] of watched) watch(result, file, row);
  return result;
}

export function preview(path, sourcesOnly = false) {
  try {
    if (typeof path !== 'string' || !isAbsolute(path) || /^[\\/]{2}/.test(path)) return { issue: 'format' };
    const info = lstatSync(path);
    if (!info.isFile()) return { issue: 'format' };
    const ext = extname(path).toLowerCase();
    if (ext === '.json' && !sourcesOnly) {
      if (info.size > 25 * 1024 * 1024) return { issue: 'size' };
      return profile(JSON.parse(readFileSync(path, 'utf8')));
    }
    if (ext === '.db' || ext === '.sqlite' || ext === '.sqlite3') return database(path, sourcesOnly === true);
    return { issue: 'format' };
  } catch (error) {
    return { issue: error instanceof RangeError ? 'size' : 'format' };
  }
}

if (import.meta.main) {
  const request = JSON.parse(readFileSync(0, 'utf8'));
  const result = JSON.stringify(request?.sourcesOnly === true ? preview(request.path, true) : preview(request));
  process.stdout.write(Buffer.byteLength(result) <= maxBytes ? result : '{"issue":"size"}');
}
