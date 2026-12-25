// Live TV sources: download and store playlists and guides, and answer the
// questions the Live TV page asks about them. Follows Electron's iptvService.
import { createReadStream, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createGunzip, gunzipSync } from 'node:zlib';
import { JobError, digest, electron, folder, isMain, isOffline, readJson, request, requireId, runJob, seal, unseal } from './live-lib.mjs';

const PLAYLIST_MAX_BYTES = 24 * 1024 * 1024;
const GUIDE_MAX_BYTES = 64 * 1024 * 1024;
const GUIDE_MAX_TEXT = 1024 * 1024 * 1024;
const CHUNK = 256 * 1024;
const FETCH_TIMEOUT_MS = 45_000;
const HOUR = 3600;

export function normalizeUrl(value, label) {
  const text = String(value || '').trim();
  if (!text) throw new JobError(`Enter a ${label} URL.`);
  let url;
  try { url = new URL(text); } catch { throw new JobError(`That ${label} URL is not a valid address.`); }
  if (url.protocol !== 'https:') throw new JobError(`The ${label} URL must use https. LoomTV does not open plain-HTTP providers.`);
  if (url.username || url.password) throw new JobError(`The ${label} URL can't have a username before the server name.`);
  url.hash = '';
  return url.toString();
}

async function download(url, label, maxBytes, deps) {
  let response;
  try {
    response = await request(url, {}, { timeoutMs: FETCH_TIMEOUT_MS, maxBytes, operation: `iptv.${label}` }, deps);
  } catch (error) {
    if (isOffline(error)) throw new JobError(`LoomTV could not reach the ${label} server. Check your connection and try again.`);
    if (error?.name === 'AbortError' || /abort|timed? ?out|not responding/i.test(error?.message || '')) throw new JobError(`The ${label} server took too long to answer.`);
    if (/byte limit|exceed|too large/i.test(error?.message || '')) throw new JobError(`The ${label} is too large to read.`);
    if (/^(Private network|Only HTTPS|Provider URLs|Provider host|Provider redirect)/.test(error?.message || '')) throw new JobError(`LoomTV does not open this ${label} address.`);
    throw new JobError(`The ${label} could not be downloaded.`);
  }
  if (!response.ok) throw new JobError(`The ${label} server answered ${response.status}.`);
  return Buffer.from(await response.arrayBuffer());
}

function localFile(path, label, maxBytes) {
  try {
    const info = statSync(path);
    if (!info.isFile()) throw new Error();
    if (info.size > maxBytes) throw new JobError(`The ${label} is too large to read.`);
    return path;
  } catch (error) {
    if (error instanceof JobError) throw error;
    throw new JobError(`LoomTV could not find the ${label} file. Check that it has not moved.`);
  }
}

const gzipped = bytes => bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;

function playlistText(bytes) {
  if (!gzipped(bytes)) return bytes.toString('utf8');
  try { return gunzipSync(bytes, { maxOutputLength: PLAYLIST_MAX_BYTES * 4 }).toString('utf8'); }
  catch { throw new JobError('The playlist could not be read.'); }
}

// Decompress in pieces, so a large guide never exists in memory as a whole.
async function* textChunks(source, packed) {
  const decoder = new TextDecoder('utf-8');
  const stream = packed ? source.pipe(createGunzip({ chunkSize: CHUNK })) : source;
  let total = 0;
  try {
    for await (const chunk of stream) {
      total += chunk.length;
      if (total > GUIDE_MAX_TEXT) throw new JobError('The guide is too large to read.');
      yield decoder.decode(chunk, { stream: true });
    }
    yield decoder.decode();
  } catch (error) {
    throw error instanceof JobError ? error : new JobError('The guide could not be read.');
  } finally {
    source.destroy();
    stream.destroy();
  }
}

const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;

const channelFile = (dir, id) => join(folder(dir, 'live'), `${requireId(id)}.channels`);
const guideFile = (dir, id) => join(folder(dir, 'live'), `${requireId(id)}.guide.sqlite`);
export const healthFile = dir => join(folder(dir, 'live'), 'health.json');

export async function readChannels({ dir, key, id }) {
  return unseal(channelFile(dir, id), key);
}

// The stored rows are already in category order, and each row knows its place in
// the alphabet, so the app never compares names itself.
export async function arrangeChannels(parsed) {
  const { displayChannelName } = await electron('shared/iptvChannelName');
  const { guideChannelKey } = await electron('main/iptv/xmltvGuide');
  const rows = parsed.map((channel, position) => ({
    position, sortName: channel.name.toLowerCase(), sortGroup: channel.groupTitle.toLowerCase(),
    k: digest(channel.channelId).slice(0, 16),
    n: displayChannelName(channel.name),
    g: channel.groupTitle,
    x: ` ${channel.searchText}`,
    v: channel.tvgId,
    e: guideChannelKey(channel.tvgId),
    l: channel.logoUrl,
    b: Boolean(channel.isGeoBlocked),
    u: channel.streamUrl,
  }));
  const byName = (a, b) => compare(a.sortName, b.sortName) || a.position - b.position;
  [...rows].sort(byName).forEach((row, rank) => { row.r = rank; });
  rows.sort((a, b) => Number(!a.sortGroup) - Number(!b.sortGroup) || compare(a.sortGroup, b.sortGroup) || byName(a, b));
  const names = new Map();
  for (const row of rows) {
    row.c = [];
    for (const part of row.g.split(';').map(name => name.trim()).filter(Boolean)) {
      const id = part.toLowerCase().replace(/\s+/g, '');
      if (!names.has(id)) names.set(id, { name: part, rows: [] });
      const group = names.get(id);
      if (group.rows.at(-1) !== row) group.rows.push(row);
    }
  }
  const groups = [...names.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  groups.forEach((group, index) => group.rows.forEach(row => row.c.push(index)));
  return {
    groups: groups.map(group => group.name),
    channels: rows.map(({ k, n, g, x, v, e, l, b, u, r, c }) => ({ k, n, g, x, v, e, l, b, u, r, c })),
  };
}

async function refreshPlaylist({ dir, key, id, url, path, guide, now }, deps) {
  const target = channelFile(dir, id);
  const bytes = path ? readFileSync(localFile(path, 'playlist', PLAYLIST_MAX_BYTES))
    : await download(normalizeUrl(url, 'playlist'), 'playlist', PLAYLIST_MAX_BYTES, deps);
  const { parseM3uPlaylist } = await electron('main/iptv/m3uPlaylist');
  const parsed = parseM3uPlaylist(playlistText(bytes));
  if (!parsed.channels.length) {
    throw new JobError(parsed.skippedInsecure > 0
      ? `Every channel in this playlist streams over plain HTTP, which LoomTV cannot open (${parsed.skippedInsecure} skipped).`
      : 'That playlist contains no channels.');
  }
  const stored = { ...await arrangeChannels(parsed.channels), epg: parsed.epgUrl };
  seal(target, stored, key);
  return {
    channels: parsed.channels.length,
    insecure: parsed.skippedInsecure,
    invalid: parsed.skippedMalformed + parsed.skippedDuplicate,
    guide: Boolean(guide || parsed.epgUrl),
    refreshed: Number(now) || Math.floor(Date.now() / 1000),
  };
}

async function openGuide(file, write = false) {
  if (!write && !existsSync(file)) return null;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: !write });
  if (write) {
    db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=OFF;
      CREATE TABLE IF NOT EXISTS programme (k TEXT NOT NULL, s INTEGER NOT NULL, e INTEGER NOT NULL, t TEXT NOT NULL, d TEXT NOT NULL);`);
  }
  return db;
}

async function refreshGuide({ dir, key, id, guide, guide_path: guidePath, count }, deps) {
  const file = guideFile(dir, id);
  const stored = await readChannels({ dir, key, id });
  if (!stored) throw new JobError('That live TV source no longer exists.');
  const url = guide || (guidePath ? '' : stored.epg);
  if (!url && !guidePath) {
    rmSync(file, { force: true });
    return { entries: 0 };
  }
  try {
    let source;
    let packed;
    if (guidePath) {
      const path = localFile(guidePath, 'guide', GUIDE_MAX_BYTES * 4);
      const head = createReadStream(path, { end: 3 });
      const start = [];
      for await (const chunk of head) start.push(chunk);
      packed = gzipped(Buffer.concat(start));
      source = createReadStream(path, { highWaterMark: CHUNK });
    } else {
      const bytes = await download(normalizeUrl(url, 'guide'), 'guide', GUIDE_MAX_BYTES, deps);
      packed = gzipped(bytes);
      const pieces = [];
      for (let at = 0; at < bytes.length; at += CHUNK) pieces.push(bytes.subarray(at, at + CHUNK));
      source = Readable.from(pieces);
    }
    const { parseXmltvGuideChunks } = await electron('main/iptv/xmltvGuide');
    const known = new Set(stored.channels.map(channel => channel.e).filter(Boolean));
    const parsed = await parseXmltvGuideChunks(textChunks(source, packed), known);
    const next = `${file}.next`;
    rmSync(next, { force: true });
    const db = await openGuide(next, true);
    try {
      db.exec('BEGIN');
      const insert = db.prepare('INSERT INTO programme VALUES (?, ?, ?, ?, ?)');
      for (const item of parsed.programmes) {
        insert.run(item.tvgId, Math.floor(item.startMs / 1000), Math.floor(item.endMs / 1000), item.title, item.description);
      }
      db.exec('COMMIT; CREATE INDEX programme_time ON programme (k, s);');
    } finally {
      db.close();
    }
    const { chmodSync, renameSync } = await import('node:fs');
    chmodSync(next, 0o600);
    renameSync(next, file);
    return { entries: parsed.programmes.length };
  } catch (error) {
    const reason = error instanceof JobError ? error.message : 'The guide could not be read.';
    return { entries: Number(count) || 0, warning: `Channels were updated, but the guide was not: ${reason}`.slice(0, 300) };
  }
}

const verified = entry => entry?.status === 'ok' && entry.analyzed >= entry.checked;
export const healthKey = url => digest(url).slice(0, 24);

// One character per stored channel: 0 waits for a check, 1 plays, 2 is hidden.
export async function healthState({ dir, key, ids, id }) {
  const book = readJson(healthFile(dir), {});
  const streams = book.streams || {};
  const sources = [];
  let states = '';
  for (const source of ids || []) {
    const stored = await readChannels({ dir, key, id: source });
    const count = { id: source, working: 0, hidden: 0, waiting: 0 };
    let line = '';
    for (const channel of stored?.channels || []) {
      const entry = streams[healthKey(channel.u)];
      const state = verified(entry) ? 1 : entry?.hidden ? 2 : 0;
      count[state === 1 ? 'working' : state === 2 ? 'hidden' : 'waiting'] += 1;
      if (source === id) line += state;
    }
    if (source === id) states = line;
    sources.push(count);
  }
  return { states, sources, progress: book.progress || null };
}

async function load(input) {
  const stored = await readChannels(input);
  if (!stored) return { missing: true, groups: [], channels: [], states: '', guide: false };
  const health = await healthState({ ...input, ids: [input.id] });
  const db = await openGuide(guideFile(input.dir, input.id));
  if (db) {
    try {
      const listed = new Set(db.prepare('SELECT DISTINCT k FROM programme').all().map(row => row.k));
      for (const channel of stored.channels) channel.p = listed.has(channel.e);
    } finally {
      db.close();
    }
  }
  return { groups: stored.groups, channels: stored.channels, states: health.states, guide: Boolean(db) };
}

// Listings for the channels on screen, in the order they were asked for.
async function guideWindow({ dir, id, keys, from, to }) {
  const db = await openGuide(guideFile(dir, id));
  if (!db) return { rows: (keys || []).map(() => []) };
  try {
    const find = db.prepare('SELECT s, e, t, d FROM programme WHERE k = ? AND e > ? AND s < ? ORDER BY s LIMIT 60');
    const rows = (keys || []).slice(0, 400).map(key => {
      if (!key) return [];
      let last = 0;
      return find.all(key, from, to).filter(item => {
        // Some guides repeat an entry. Keep the first of any that overlap.
        if (item.s < last) return false;
        last = item.e;
        return true;
      }).map(item => ({ start: item.s, end: item.e, title: item.t, about: item.d }));
    });
    return { rows };
  } finally {
    db.close();
  }
}

// Which channels show a program matching the search in the next few hours.
async function findProgrammes({ dir, id, query, now }) {
  const { iptvSearchTerms } = await electron('shared/iptvSearch');
  const terms = iptvSearchTerms(String(query || ''));
  const db = terms.length ? await openGuide(guideFile(dir, id)) : null;
  if (!db) return { keys: [] };
  try {
    const clause = terms.map(() => "t LIKE ? ESCAPE '!'").join(' AND ');
    const rows = db.prepare(`SELECT DISTINCT k FROM programme WHERE e > ? AND s < ? AND ${clause} LIMIT 2000`)
      .all(now, now + 6 * HOUR, ...terms.map(term => `%${term.replace(/[!%_]/g, '!$&')}%`));
    return { keys: rows.map(row => row.k) };
  } finally {
    db.close();
  }
}

async function describeProblem({ url }, deps) {
  const describe = deps.describe || (await electron('main/iptv/iptvStreamHealth')).describeStreamProblem;
  return { reason: await describe(url) || '' };
}

function forget({ dir, id }) {
  for (const file of [channelFile(dir, id), guideFile(dir, id)]) rmSync(file, { force: true });
  return { done: true };
}

export async function handle(input, deps = {}) {
  switch (input.cmd) {
    case 'playlist': return refreshPlaylist(input, deps);
    case 'guide': return refreshGuide(input, deps);
    case 'load': return load(input);
    case 'state': return healthState(input);
    case 'window': return guideWindow(input);
    case 'find': return findProgrammes(input);
    case 'problem': return describeProblem(input, deps);
    case 'forget': return forget(input);
    default: throw new JobError('Unknown request.');
  }
}

if (isMain(import.meta)) runJob(input => handle(input));
