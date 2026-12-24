// A preview reads only an explicitly selected Electron export. Never initialize
// Electron, inspect the live app directory or resolve media paths while reading it.
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { extname, isAbsolute, normalize, parse, sep } from 'node:path';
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

// Read only fields stored by Electron's profile export or profile_preferences.
// Layout, pins and keyboard mappings live in renderer localStorage, not in either export.
function profileSettings(result, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const settings = result.settings;
  if (['yellow', 'red', 'blue', 'orange', 'twitch'].includes(value.appThemeColor)) {
    settings.color = value.appThemeColor;
  }
  if (['continue-watching', 'featured'].includes(value.appModernHeroMode)) {
    settings.featured = value.appModernHeroMode === 'featured';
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

function profile(bundle) {
  if (bundle?.format !== 'loomtv.profile.v1' || !['owner', 'standard'].includes(bundle.profile?.type) ||
      !bundle.progress || typeof bundle.progress !== 'object' || Array.isArray(bundle.progress)) {
    return { issue: 'format' };
  }
  const result = snapshot();
  profileSettings(result, bundle.preferences);
  const rows = Object.entries(bundle.progress);
  if (rows.length > maxRows) return { issue: 'size' };
  rows.sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0));
  for (const [path, value] of rows) watch(result, path, value);
  // Profile exports have no mapping from opaque list IDs to local files.
  result.skipped += Array.isArray(bundle.lists) ? bundle.lists.length : 0;
  return result;
}

function database(path) {
  if (['-wal', '-journal', '-shm'].some(suffix => existsSync(path + suffix))) return { issue: 'live' };
  // immutable=1 also suppresses SQLite's normal WAL and shared-memory files.
  const db = new DatabaseSync(pathToFileURL(path).href + '?mode=ro&immutable=1', { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY');
    const rows = (query, ...values) => {
      const data = db.prepare(query + ' LIMIT ' + (maxRows + 1)).all(...values);
      if (data.length > maxRows) throw new RangeError();
      return data;
    };
    const owner = db.prepare(`SELECT id, has_pin FROM profiles WHERE kind='adult' AND
      id=(SELECT value FROM meta WHERE key='native_owner_profile')`).get();
    if (!owner || owner.has_pin !== 0) return { issue: 'owner' };
    const result = snapshot();
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='profile_preferences'").get()) {
      const row = db.prepare(`SELECT preferences_json FROM profile_preferences
        WHERE profile_id=? AND length(preferences_json) <= 1048576`).get(owner.id);
      if (typeof row?.preferences_json === 'string') {
        try { profileSettings(result, JSON.parse(row.preferences_json)); }
        catch { result.skipped++; }
      }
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
    for (const source of rows("SELECT media_id, locator FROM media_sources ORDER BY state='online' DESC, indexed_at DESC")) {
      const file = local(source.locator);
      if (file && !files.has(source.media_id)) files.set(source.media_id, file);
    }
    const watched = new Map();
    for (const row of rows(`SELECT p.media_id, l.locator, p.position_seconds AS position, p.duration_seconds AS duration,
      p.watched FROM watch_progress p LEFT JOIN native_progress_locators l ON p.media_id=l.media_id AND p.profile_id=l.profile_id
      WHERE p.profile_id=? ORDER BY p.updated_at DESC`, owner.id)) {
      const file = files.get(row.media_id) || local(row.locator);
      if (file) watched.set(file, row);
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
    for (const row of rows(`SELECT media_kind, title, year, anime_likely,
      substr(COALESCE(json_extract(extension_json,'$.summary'),json_extract(extension_json,'$.metadata.summary'),''),1,2500) AS summary
      FROM catalog_items WHERE media_kind IN ('movie','series') AND COALESCE(json_extract(extension_json,'$.nativeRemoved'),0)=0`)) {
      if (typeof row.title !== 'string' || !row.title.trim() || row.title.length > 500) { result.skipped++; continue; }
      result.titles.push({ title: row.title.trim(), kind: row.media_kind === 'movie' ? 'Movie' : 'Series',
        year: /^[12]\d{3}$/.test(row.year) ? String(row.year) : '', anime: row.anime_likely === 1,
        summary: typeof row.summary === 'string' ? row.summary : '' });
    }
    return result;
  } finally {
    db.close();
  }
}

export function preview(path) {
  try {
    if (typeof path !== 'string' || !isAbsolute(path) || /^[\\/]{2}/.test(path)) return { issue: 'format' };
    const info = lstatSync(path);
    if (!info.isFile()) return { issue: 'format' };
    const ext = extname(path).toLowerCase();
    if (ext === '.json') {
      if (info.size > 25 * 1024 * 1024) return { issue: 'size' };
      return profile(JSON.parse(readFileSync(path, 'utf8')));
    }
    if (ext === '.db' || ext === '.sqlite' || ext === '.sqlite3') return database(path);
    return { issue: 'format' };
  } catch (error) {
    return { issue: error instanceof RangeError ? 'size' : 'format' };
  }
}

if (import.meta.main) {
  const result = JSON.stringify(preview(JSON.parse(readFileSync(0, 'utf8'))));
  process.stdout.write(Buffer.byteLength(result) <= maxBytes ? result : '{"issue":"size"}');
}
