// Turns the app's files and titles into the items Electron's rename planner reads.
import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, sep } from 'node:path';
import { hasPartialSibling, PARTIAL_EXTENSIONS, QUIET_MS } from './electron/main/fileRename/fileSettling.mjs';
import { within } from './electron/main/fileRename/importInventory.mjs';
import { confirmationIsFresh, createMatchConfirmationStore, evaluateConfirmation, gatherConfirmation, searchTermsFor } from './electron/main/fileRename/matchConfirmation.mjs';
import { planRenames, titleAgrees } from './electron/main/fileRename/renamePlanner.mjs';
import { isExcludedLibraryAuxiliaryDirectory, seasonFromRelativePath, seasonNumberFromDirectoryName } from './electron/main/libraryScanFiles.mjs';
import { cleanMediaTitle } from './electron/main/metadata/helpers.mjs';
import { seriesTitleFromEpisodeFileName } from './electron/main/scanClassification.mjs';
import { fingerprint, isLocked, sameDrive } from './organize-moves.mjs';

const SAMPLE = /(?:^|[\s._-])sample(?:[\s._-]|$)/i;
// Folders that sort a library. They are never named after the one title inside them.
const SHELF = /^(?:movies?|films?|cinema|tv|tv ?shows?|television|shows?|series|anime|animes|donghua|cartoons?|documentar(?:y|ies)|videos?|media|downloads?|incoming|complete|completed|unsorted|new|misc|other|others|kids|4k|uhd|hd)$/i;

function list(folder) {
  try { return readdirSync(folder); } catch { return null; }
}

// A name like "S01E01-E03" holds more episodes than the first one.
function episodesIn(name, first) {
  const found = name.match(/[Ss]\d{1,2}[Ee](\d{1,3})((?:-?[Ee]\d{1,3}|-\d{1,3}(?![\dp]))+)/);
  if (!found || Number(found[1]) !== first) return [first];
  const numbers = found[2].match(/\d+/g).map(Number);
  const last = numbers.at(-1);
  if ([first, ...numbers].some((number, i, all) => i && number <= all[i - 1]) || last - first > 10) return null;
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

function identity(info, own) {
  const ids = Object.fromEntries(Object.entries({
    imdbId: info?.imdb, tmdbId: info?.tmdb, tvdbId: info?.tvdb, malId: info?.anilist && `anilist:${info.anilist}`,
  }).filter(([, id]) => id));
  if (!Object.keys(ids).length && !own) return null;
  // The planner asks for the IDs its own scanner records. Stand-ins only group copies of one
  // title: no ID is ever part of a name.
  const known = ids.tmdbId || ids.tvdbId || ids.imdbId || ids.malId;
  return { ids, planned: { ...ids, tmdbId: ids.tmdbId || `title:${known || own}` } };
}

export function describeLibrary({ files, titles, roots }) {
  const skipped = [];
  const matched = [];
  const inside = new Map();
  for (const file of files) {
    const root = roots.filter(value => within(file.path, value)).sort((a, b) => b.length - a.length)[0];
    if (!root) continue;
    const parts = dirname(file.path).slice(root.length).split(sep).filter(Boolean);
    const name = basename(file.path);
    if (SAMPLE.test(name) || parts.some(isExcludedLibraryAuxiliaryDirectory)) continue;
    const info = titles[file.title];
    const title = file.own_title || info?.title || '';
    const year = Number(file.own_title ? file.own_year : info?.year);
    const own = file.own_title || info?.locked ? `${title}|${year}` : '';
    const match = identity(info, own);
    const skip = reason => skipped.push({ title: title || cleanMediaTitle(name).title, name, reason });
    const entry = { file, root, info, title, year, own, match, name, skip, key: `?${file.path}` };
    if (match && title && year > 0) entry.key = `${file.order ? 'show' : 'movie'}:${match.planned.tmdbId}`;
    for (let folder = dirname(file.path); folder !== root && within(folder, root); folder = dirname(folder)) {
      inside.set(folder, (inside.get(folder) || new Set()).add(entry.key));
    }
    if (!match) skip('No metadata match.');
    else if (!title || !(year > 0)) skip('The match has no title or year.');
    else matched.push(entry);
  }

  // A folder belongs to a title when it is named for it and holds no other title. Episodes
  // may sit beside videos without a match, but a movie may not.
  const shared = new Set();
  const namedFor = (folder, entry) => {
    const named = cleanMediaTitle(basename(folder)).title.trim();
    if (SHELF.test(named) || !/[\p{L}\p{N}]/u.test(named)) return false;
    const spoken = entry.file.order ? seriesTitleFromEpisodeFileName(entry.name) : cleanMediaTitle(entry.name).title;
    return [entry.title, spoken].some(title => title && ((titleAgrees(named, [title]) && titleAgrees(title, [named]))
      || named.toLowerCase() === title.trim().toLowerCase()));
  };
  const alone = (folder, entry) => [...(inside.get(folder) || [])]
    .every(key => key === entry.key || (entry.file.order && key.startsWith('?')));
  const belongs = (folder, entry) => namedFor(folder, entry) && alone(folder, entry);

  const items = new Map();
  for (const entry of matched) {
    const { file, root, info, title, year, match, name, skip } = entry;
    const base = {
      title, year, providerIds: match.planned, poster: '', backdrop: '', summary: '', rating: 0, genres: [], runtime: info?.runtime || '',
      identity: match.ids, trusted: Boolean(entry.own || info?.locked), spoken: [],
    };
    const localMetadata = file.seconds ? { durationSeconds: file.seconds } : undefined;
    if (!file.order) {
      const folder = dirname(file.path);
      if (folder !== root && namedFor(folder, entry) && !alone(folder, entry)) {
        skip(`"${basename(folder)}" holds other videos too, so this movie is left as it is.`);
        continue;
      }
      if (folder !== root && !namedFor(folder, entry)) shared.add(folder);
      items.set(file.path, { ...base, id: file.path, type: 'movie', filePath: file.path, localMetadata, spoken: [cleanMediaTitle(name).title] });
      continue;
    }
    let folder = dirname(file.path);
    const inSeason = folder !== root && seasonNumberFromDirectoryName(basename(folder)) !== null;
    if (inSeason) folder = dirname(folder);
    let owned = folder !== root && belongs(folder, entry);
    if (owned) while (dirname(folder) !== root && belongs(dirname(folder), entry)) folder = dirname(folder);
    if (!owned && inSeason) {
      skip(`"${basename(folder)}" is not a folder for this show, so its season folders are left as they are.`);
      continue;
    }
    if (!owned && folder !== root) shared.add(folder);
    const place = owned ? folder : file.path;
    const season = (owned ? seasonFromRelativePath(folder, dirname(file.path)) : null) ?? Math.floor(file.order / 1000);
    const numbers = episodesIn(name, file.order % 1000);
    if (!numbers) { skip('The file name lists several episodes that do not follow each other.'); continue; }
    const id = `${place}|${entry.key}`;
    const item = items.get(id) || {
      ...base, id, type: info?.anime ? 'anime' : 'tv', filePath: place, episodeFiles: [],
      episodes: (info?.episodes || []).map(({ order, title: name_ }) => ({ season: Math.floor(order / 1000), number: order % 1000, title: name_ || '' })),
    };
    item.spoken.push(seriesTitleFromEpisodeFileName(name) || '');
    for (const episode of numbers) item.episodeFiles.push({ season, episode, filePath: file.path, localMetadata });
    items.set(id, item);
  }

  // Two titles with one name and year would land in one folder.
  const names = new Map();
  for (const item of items.values()) {
    const name = `${item.type === 'movie' ? 'movie' : 'show'}|${item.title.toLowerCase()}|${item.year}`;
    names.set(name, (names.get(name) || new Set()).add(item.providerIds.tmdbId));
  }
  const kept = [];
  for (const item of items.values()) {
    const name = `${item.type === 'movie' ? 'movie' : 'show'}|${item.title.toLowerCase()}|${item.year}`;
    if (names.get(name).size === 1) kept.push(item);
    else skipped.push({ title: item.title, name: basename(item.filePath), reason: 'Another match has the same title and year, so neither is renamed.' });
  }
  return { items: kept, shared: [...shared], skipped };
}

// Automatic runs wait until a file has stopped changing for five minutes. Jobs are short, so
// what they saw is kept in the store instead of in memory.
export function settling(db, now = Date.now()) {
  const read = db.prepare('SELECT stamp, at FROM settling WHERE file_path=?');
  const write = db.prepare('INSERT OR REPLACE INTO settling VALUES (?, ?, ?)');
  const waits = new Map();
  const wait = path => {
    let stat;
    try { stat = statSync(path); } catch { return QUIET_MS; }
    if (unfinished(path, stat)) return QUIET_MS;
    const stamp = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    const seen = read.get(path);
    if (seen?.stamp !== stamp) { write.run(path, stamp, now); return QUIET_MS; }
    return Math.max(0, QUIET_MS - (now - seen.at), QUIET_MS - (now - Math.max(stat.mtimeMs, stat.ctimeMs)));
  };
  return {
    waits,
    busy: path => {
      if (!waits.has(path)) waits.set(path, wait(path));
      return waits.get(path) > 0;
    },
    prune: () => { for (const { file_path: path } of db.prepare('SELECT file_path FROM settling').all()) if (!waits.has(path)) db.prepare('DELETE FROM settling WHERE file_path=?').run(path); },
  };
}

function unfinished(path, stat) {
  const name = basename(path);
  return !stat.size || PARTIAL_EXTENSIONS.has(extname(name).toLowerCase()) || hasPartialSibling(name, list(dirname(path)) || []);
}

// The subtitle check also noted how long each video runs, which catches a wrong match.
function withLengths(db, files) {
  const read = db.prepare('SELECT stamp, seconds FROM track_checks WHERE file_path=?');
  return files.map(file => {
    const known = file.seconds ? null : read.get(file.path);
    if (!known?.seconds) return file;
    try {
      const { size, mtimeMs } = statSync(file.path);
      return known.stamp === `${size}:${mtimeMs}` ? { ...file, seconds: known.seconds } : file;
    } catch { return file; }
  });
}

export function planLibrary(db, request, roots, { now = Date.now(), drives = sameDrive } = {}) {
  const { items, shared, skipped } = describeLibrary({ ...request, files: withLengths(db, request.files), roots });
  const confirmations = createMatchConfirmationStore(() => db);
  const verdict = item => {
    if (item.trusted) return { status: 'confirmed', note: 'You matched this title.', knownTitles: item.spoken.filter(Boolean) };
    const subject = { ...item, providerIds: item.identity };
    const stored = confirmations.get(item.id);
    return stored && confirmationIsFresh(stored, subject, now) ? evaluateConfirmation(subject, stored) : null;
  };
  const settled = request.automatic ? settling(db, now) : null;
  const virtual = new Map();
  const plan = () => planRenames({
    items, libraryRoots: [...roots, ...shared], movieFolders: true, sameDrive: drives, verify: verdict,
    knownTitles: item => verdict(item)?.knownTitles ?? [],
    isLocked: (path, name) => isLocked(db, path, name),
    isRecentlyModified: settled ? settled.busy : path => {
      try { return unfinished(path, statSync(path)); } catch { return false; }
    },
    listDirectory: folder => {
      if (virtual.has(folder)) return [];
      const names = list(folder);
      return names && [...names, ...[...virtual].filter(([, parent]) => parent === folder).map(([path]) => basename(path))];
    },
  });
  // One transaction, because an automatic run may record thousands of files.
  const run = db.transaction(plan);
  let result = run();
  // The planner lets one loose episode claim a new show folder. Treat that folder as already
  // there, so the show's other loose episodes can follow in the same batch.
  if (result.skipped.some(skip => skip.reason.endsWith('so no additional show folder is created.'))) {
    for (const { showFolder } of result.entries) if (showFolder && list(showFolder) === null) virtual.set(showFolder, dirname(showFolder));
    if (virtual.size) result = run();
  }
  // The planner's ID only covers the paths. A replacement at the same path or a
  // changed match must invalidate approval, even when the proposed name is identical.
  if (!request.automatic) {
    const subjects = new Map(items.map(item => [item.id, item]));
    for (const entry of result.entries) {
      const item = subjects.get(entry.mediaId);
      const signature = [entry.id, item?.identity, item?.trusted, entry.verification?.status,
        fingerprint(entry.from), ...entry.sidecars.map(sidecar => fingerprint(sidecar.from))];
      entry.id = createHash('sha256').update(JSON.stringify(signature)).digest('hex');
    }
  }
  settled?.prune();
  const waits = [...(settled?.waits.values() || [])].filter(wait => wait > 0);
  return {
    items, shared, entries: result.entries,
    skipped: [...skipped, ...result.skipped.map(({ mediaTitle, filePath, reason }) => ({ title: mediaTitle, name: basename(filePath), reason }))],
    unmatched: result.skipped.filter(skip => skip.reason.includes('which does not match')).map(skip => skip.mediaId),
    waiting: waits.length, retry: waits.length ? Math.ceil(Math.max(1000, Math.min(...waits) + 1000) / 1000) : 0,
  };
}

// Ask the free metadata sources about titles the plan would change. Results are kept, so a
// confirmed title is asked about once. Returns how many are left for the next run.
export async function confirmMatches(db, planned, roots, sources, { budget = 20_000, now = Date.now, stopped = () => false } = {}) {
  const confirmations = createMatchConfirmationStore(() => db);
  const wanted = new Set([...planned.entries.map(entry => entry.mediaId), ...planned.unmatched]);
  const until = now() + budget;
  let left = 0;
  for (const item of planned.items) {
    if (!wanted.has(item.id) || item.trusted) continue;
    const subject = { ...item, providerIds: item.identity };
    const stored = confirmations.get(item.id);
    if (stored && confirmationIsFresh(stored, subject, now())) continue;
    if (stopped() || now() >= until) { left++; continue; }
    const file = cleanMediaTitle(basename(item.filePath));
    confirmations.set(item.id, await gatherConfirmation(subject, searchTermsFor(item, roots), sources, {
      now: now(), likelyAnime: item.type === 'anime',
      ...(item.type === 'movie' ? { localEvidence: { fileTitle: file.title, fileYear: file.year || undefined } } : {}),
    }));
  }
  return left;
}

export function presentEntry(entry) {
  const parent = dirname(entry.to);
  const moved = entry.kind === 'file' && parent !== dirname(entry.from);
  // Show every folder the move creates, such as "Show (2019)/Season 01".
  let into = moved ? basename(parent) : '';
  if (moved && entry.createFolder && list(dirname(entry.createFolder)) === null) into = join(basename(dirname(parent)), into);
  return {
    id: entry.id, folder: entry.kind === 'folder', title: entry.mediaTitle, kind: entry.mediaType, label: entry.label,
    from: basename(entry.from), to: basename(entry.to), into, creates: Boolean(entry.createFolder),
    sidecars: entry.sidecars.map(sidecar => basename(sidecar.to)),
    confirmed: entry.verification?.status === 'confirmed', conflict: entry.verification?.status === 'conflict', note: entry.verification?.note || '',
  };
}
