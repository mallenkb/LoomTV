import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { parseM3uPlaylist } from '../../desktop/src/main/iptv/m3uPlaylist.ts';
import { guideChannelKey, parseXmltvGuideChunks } from '../../desktop/src/main/iptv/xmltvGuide.ts';
import { safeFetch } from '../../desktop/src/main/safeFetch.ts';

const MAX_PLAYLIST_BYTES = 24 * 1024 * 1024;
const MAX_GUIDE_BYTES = 64 * 1024 * 1024;
const MAX_EXPANDED_GUIDE_BYTES = 1024 * 1024 * 1024;
const MAX_SOURCES = 12;
const guideTime = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  hour: 'numeric',
  minute: '2-digit',
});

class SourceError extends Error {}

function providerAddress(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new SourceError('Enter a valid HTTPS provider URL.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.href.length > 8192) {
    throw new SourceError('Use an HTTPS provider URL without a username, password, or fragment.');
  }
  return url.href;
}

function locator(value) {
  if (value?.file && path.isAbsolute(value.file)) return { file: value.file };
  if (value?.url) return { url: providerAddress(value.url) };
  return null;
}

async function readSource(target, label, limit) {
  try {
    if (target.file) {
      const file = await open(target.file, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stats = await file.stat();
        if (!stats.isFile() || stats.size > limit)
          throw new SourceError(`The ${label} file is too large or unavailable.`);
        const result = Buffer.alloc(stats.size);
        let offset = 0;
        while (offset < stats.size) {
          const { bytesRead } = await file.read(result, offset, stats.size - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        return result.subarray(0, offset);
      } finally {
        await file.close();
      }
    }
    const response = await safeFetch(
      target.url,
      {},
      {
        timeoutMs: 30_000,
        retries: 0,
        maxRedirects: 2,
        maxBytes: limit,
        operation: `gpui.iptv.${label}`,
      },
    );
    if (!response.ok) throw new SourceError(`The ${label} provider returned HTTP ${response.status}.`);
    return Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (error instanceof SourceError) throw error;
    throw new SourceError(`Could not read the ${label}.`);
  }
}

async function* textChunks(bytes, limit) {
  const decoder = new TextDecoder();
  let length = 0;
  const input = Readable.from(
    (function* () {
      for (let index = 0; index < bytes.length; index += 64 * 1024)
        yield bytes.subarray(index, index + 64 * 1024);
    })(),
  );
  const compressed = bytes[0] === 0x1f && bytes[1] === 0x8b;
  const stream = compressed ? input.pipe(createGunzip()) : input;
  for await (const chunk of stream) {
    length += chunk.byteLength;
    if (length > limit) throw new SourceError('The provider file is too large.');
    yield decoder.decode(chunk, { stream: true });
  }
  yield decoder.decode();
}

async function load(source, db) {
  const buffer = await readSource(JSON.parse(source.playlist), 'playlist', MAX_PLAYLIST_BYTES);
  const chunks = [];
  for await (const chunk of textChunks(buffer, MAX_PLAYLIST_BYTES)) chunks.push(chunk);
  const playlist = parseM3uPlaylist(chunks.join(''));
  const entries = playlist.channels.filter(({ streamUrl }) => {
    try {
      providerAddress(streamUrl);
      return true;
    } catch {
      return false;
    }
  });
  if (!entries.length) throw new SourceError('The playlist has no supported HTTPS channels.');
  const state = new Map(
    db
      .prepare('SELECT channel, favorite, played FROM channel_state WHERE source = ?')
      .all(source.id)
      .map((entry) => [entry.channel, entry]),
  );
  const channels = entries.map((entry) => {
    const id = createHash('sha256').update(entry.channelId).digest('base64url');
    const saved = state.get(id);
    return {
      id,
      name: entry.name,
      group: entry.groupTitle,
      url: entry.streamUrl,
      geo: entry.isGeoBlocked,
      guideKey: guideChannelKey(entry.tvgId),
      favorite: Boolean(saved?.favorite),
      played: saved?.played || 0,
    };
  });
  const programmes = {};
  let warning = '';
  const guide = source.guide ? JSON.parse(source.guide) : playlist.epgUrl ? { url: playlist.epgUrl } : null;
  if (guide) {
    try {
      const bytes = await readSource(guide, 'guide', MAX_GUIDE_BYTES);
      const keys = new Set(channels.map(({ guideKey }) => guideKey).filter(Boolean));
      const parsed = await parseXmltvGuideChunks(textChunks(bytes, MAX_EXPANDED_GUIDE_BYTES), keys);
      const now = Date.now();
      const byKey = new Map();
      for (const programme of parsed.programmes) {
        if (programme.endMs < now || programme.startMs > now + 24 * 60 * 60 * 1000) continue;
        const next = byKey.get(programme.tvgId) || [];
        next.push({ title: programme.title, start: programme.startMs, end: programme.endMs });
        byKey.set(programme.tvgId, next);
      }
      for (const [key, entries] of byKey) {
        // Guide data only covers the upcoming listings shown by the client.
        Object.defineProperty(programmes, key, {
          value: entries
            .sort((a, b) => a.start - b.start)
            .slice(0, 48)
            .map((entry) => ({ ...entry, slot: guideTime.format(entry.start) })),
          enumerable: true,
        });
      }
      if (!byKey.size) warning = 'No guide listings match these channels.';
    } catch {
      warning = 'Could not load the program guide.';
    }
  }
  const skipped =
    playlist.skippedInsecure +
    playlist.skippedMalformed +
    playlist.skippedDuplicate +
    playlist.channels.length -
    channels.length;
  if (!warning && (skipped || playlist.truncated))
    warning = 'Some entries were skipped. Use an M3U playlist with HTTPS channels.';
  return { channels, programmes, warning };
}

function summaries(db) {
  return db.prepare('SELECT id, name FROM sources ORDER BY rowid').all();
}

async function perform(db, request) {
  const source = request.id ? db.prepare('SELECT * FROM sources WHERE id = ?').get(request.id) : null;
  switch (request.action) {
    case 'list':
      return { sources: summaries(db) };
    case 'load':
      if (!source) throw new SourceError('That live TV source is no longer available.');
      return { sources: summaries(db), selected: source.id, ...(await load(source, db)) };
    case 'save': {
      const name = String(request.name || '')
        .trim()
        .slice(0, 60);
      if (!name) throw new SourceError('Enter a name for this source.');
      const playlist = locator(request.playlist);
      const guide = locator(request.guide);
      if (!playlist && !source) throw new SourceError('Enter an M3U playlist URL or choose an M3U file.');
      if (request.id && !source) throw new SourceError('That live TV source is no longer available.');
      const record = {
        id: source?.id || randomUUID(),
        name,
        playlist: playlist ? JSON.stringify(playlist) : source.playlist,
        guide: guide ? JSON.stringify(guide) : request.removeGuide ? null : source?.guide || null,
      };
      if (!source && summaries(db).length >= MAX_SOURCES)
        throw new SourceError('Loom supports 12 live TV sources.');
      const catalog = await load(record, db);
      db.exec('BEGIN IMMEDIATE');
      try {
        if (!source && summaries(db).length >= MAX_SOURCES)
          throw new SourceError('Loom supports 12 live TV sources.');
        if (source) {
          const current = db.prepare('SELECT * FROM sources WHERE id = ?').get(source.id);
          if (
            !current ||
            current.name !== source.name ||
            current.playlist !== source.playlist ||
            current.guide !== source.guide
          ) {
            throw new SourceError('Another Loom window changed this source. Reload it and try again.');
          }
        }
        db.prepare(
          `INSERT INTO sources (id, name, playlist, guide) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
          name = excluded.name, playlist = excluded.playlist, guide = excluded.guide`,
        ).run(record.id, name, record.playlist, record.guide);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return { sources: summaries(db), selected: record.id, ...catalog };
    }
    case 'remove':
      db.prepare('DELETE FROM sources WHERE id = ?').run(request.id);
      return { sources: summaries(db) };
    case 'favorite':
      if (!source) throw new SourceError('That live TV source is no longer available.');
      db.prepare(
        `INSERT INTO channel_state (source, channel, favorite) VALUES (?, ?, ?) ON CONFLICT(source,channel)
        DO UPDATE SET favorite = excluded.favorite`,
      ).run(source.id, request.channel, Number(request.favorite));
      return {};
    case 'played':
      if (!source) throw new SourceError('That live TV source is no longer available.');
      db.prepare(
        `INSERT INTO channel_state (source, channel, played) VALUES (?, ?, ?) ON CONFLICT(source,channel)
        DO UPDATE SET played = excluded.played`,
      ).run(source.id, request.channel, Date.now());
      return {};
    default:
      throw new SourceError('Unknown live TV request.');
  }
}

async function main() {
  let command = '';
  for await (const chunk of process.stdin) {
    command += chunk.toString('utf8');
    if (command.length > 64 * 1024) throw new SourceError('The source address is too large.');
  }
  const input = JSON.parse(command);
  if (typeof input.scope !== 'string' || !input.scope || input.scope.length > 1024) {
    throw new SourceError('Choose a profile to open live TV.');
  }
  const root =
    process.platform === 'darwin'
      ? path.join(homedir(), 'Library', 'Application Support')
      : process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config');
  const scope = createHash('sha256').update(input.scope).digest('hex');
  const data = path.join(root, 'LoomTV GPUI Client', 'live-tv', scope);
  await mkdir(data, { recursive: true, mode: 0o700 });
  const dbPath = path.join(data, 'live-tv.sqlite');
  const file = await open(dbPath, 'a', 0o600);
  await file.close();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, name TEXT NOT NULL, playlist TEXT NOT NULL, guide TEXT);
      CREATE TABLE IF NOT EXISTS channel_state (
        source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE, channel TEXT NOT NULL,
        favorite INTEGER NOT NULL DEFAULT 0, played INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (source, channel));`);
    return await perform(db, input);
  } finally {
    db.close();
  }
}

try {
  process.stdout.write(JSON.stringify(await main()));
} catch (error) {
  process.stdout.write(
    JSON.stringify({ error: error instanceof SourceError ? error.message : 'Could not update live TV.' }),
  );
}
