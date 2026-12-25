// Local files only. The queue supplies paths from the completed folder scan,
// never a URL, playlist or a path supplied by a connected catalog.
import { withSkipDB } from './skip-providers.mjs';
import { acceptsRange, beginMs, durationLimit, durationMs, openingMs, untilMs } from '../skip-limits.mjs';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, sep } from 'node:path';

const probeBinary = process.platform === 'darwin' ? join(import.meta.dirname, '../../ffmpeg/mac/ffprobe')
  : process.env.FFPROBE_PATH || 'ffprobe';
const formats = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf,mpeg,mpegts,mpegvideo,flv,ogg,mxf';
const kinds = ['intro', 'recap', 'credits'];
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const local = value => typeof value === 'string' && isAbsolute(value) && !/^[\\/]{2}/.test(value) &&
  !value.includes('\0') && !value.split(/[\\/]/).includes('..');

function media(root, file) {
  if (!local(file) || !/\.(?:3gp|avi|divx|flv|m2ts|m4v|mkv|mov|mp4|mpeg|mpg|mts|mxf|ogm|ogv|ts|vob|webm|wmv)$/i.test(file)) {
    throw new Error('Invalid local video');
  }
  const rel = relative(root, file);
  if (!rel || isAbsolute(rel) || rel.startsWith('..' + sep) ||
      realpathSync(file) !== join(realpathSync(root), rel)) throw new Error('Outside library');
  const fileInfo = lstatSync(file);
  if (!fileInfo.isFile() || fileInfo.size === 0) throw new Error('Invalid video');
  return [file, fileInfo.size, fileInfo.mtimeMs, fileInfo.ino];
}

function validateCache(cache, create) {
  if (!local(cache) || basename(cache) !== 'coverage' || basename(dirname(cache)) !== 'loomtv-blood') {
    throw new Error('Invalid cache path');
  }
  for (const dir of [dirname(cache), cache]) {
    if (create && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw new Error('Invalid cache directory');
  }
}

export function maintainCoverage({ cache, operation, profile, paths, imdb, season }) {
  if (!['stats', 'cleanup', 'rebuild', 'erase-season'].includes(operation) || typeof profile !== 'string' || !profile ||
      !Array.isArray(paths) || !paths.every(local)) throw new Error('Invalid maintenance request');
  validateCache(cache, true);
  const owner = digest(profile);
  const scope = /^tt\d{5,12}$/.test(imdb) && Number.isSafeInteger(season) && season >= 0 && season <= 99
    ? digest([imdb, season]) : null;
  const present = new Set(paths.map(path => digest([profile, path]) + '.json'));
  let entries = 0, bytes = 0, removed = 0;
  for (const name of readdirSync(cache)) {
    if (!/^(skipdb-)?[a-f0-9]{64}\.json$/.test(name)) continue;
    const file = join(cache, name);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 4096) continue;
    let entry;
    try { entry = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    if (entry?.owner !== owner) continue;
    const stale = name.startsWith('skipdb-')
      ? entry.expiresAt <= Date.now() && !entry.segments?.some(segment => segment.staleUntil > Date.now())
      : !present.has(name);
    const selected = present.has(name) || (scope && entry.scope === scope && name.startsWith('skipdb-'));
    if (operation === 'rebuild' || (operation === 'cleanup' && stale) || (operation === 'erase-season' && selected)) {
      rmSync(file, { force: true });
      removed++;
    } else {
      entries++;
      bytes += stat.size;
    }
  }
  return { found: 0, cached: false, entries, bytes, removed };
}

function identity(request, create = false) {
  const { path, root, peer, cache, profile } = request;
  if (!local(root) || root === parse(root).root || !lstatSync(root).isDirectory() ||
      typeof profile !== 'string' || !profile || (request.skipdb?.enabled !== true && !kinds.some(kind => request[kind] === true))) {
    throw new Error('Invalid analysis request');
  }
  const file = media(root, path);
  const other = request.intro && peer ? media(root, peer) : null;
  validateCache(cache, create);
  // Integral openings retain the original signature so old caches remain usable.
  const opening = openingMs(request) === durationMs(request) ? 0 : openingMs(request) / 1000;
  const signature = digest([2, file, other, opening, ...kinds.map(kind => request[kind] && durationLimit(request, kind))]);
  return { file: join(cache, digest([profile, path]) + '.json'), signature };
}

function valid(ranges, runtime, request) {
  return Array.isArray(ranges) && ranges.length <= 8 && ranges.every(r => {
    if (!kinds.includes(r?.kind) || r.source || request[r.kind] !== true ||
        !Number.isSafeInteger(r.begin) || !Number.isSafeInteger(r.until)) return false;
    const start = beginMs(r), end = untilMs(r);
    if (r.begin_ms || r.until_ms) {
      if (!Number.isSafeInteger(r.begin_ms) || !Number.isSafeInteger(r.until_ms) ||
          r.until_ms <= 0 || Math.floor(start / 1000) !== r.begin || Math.ceil(end / 1000) !== r.until) return false;
    }
    return start >= 0 && end > start && end <= runtime;
  });
}

function cached(request, key) {
  try {
    const file = lstatSync(key.file);
    if (!file.isFile() || file.size > 4096) return null;
    const data = JSON.parse(readFileSync(key.file, 'utf8'));
    const runtime = durationMs(data);
    if (data.signature !== key.signature || !Number.isSafeInteger(runtime) || runtime < 300000 || runtime > 86400000 ||
        data.duration !== Math.ceil(runtime / 1000) ||
        (request.duration && Math.abs(durationMs(request) - runtime) > 2000) ||
        !valid(data.ranges, runtime, request) || !data.ranges.every(range => acceptsRange(request, range))) return null;
    return data;
  } catch { return null; }
}

// Playback reads existing suggestions only. A changed file, peer, setting or
// manual intro boundary falls back to the usual playback detector.
export function playbackCoverage(request) {
  try { return cached(request, identity(request))?.ranges ?? null; } catch { return null; }
}

export async function playbackRanges(request, analyze, signal, deps) {
  const local = playbackCoverage(request) ?? await analyze(request);
  signal?.throwIfAborted();
  if (request.skipdb?.enabled !== true) return local;
  let key;
  try { key = identity(request, true); } catch { return local; }
  const ranges = await withSkipDB(request, local, signal, deps);
  return identity(request).signature === key.signature ? ranges : [];
}

// The marker editor can inspect completed work without probing, decoding,
// requesting new provider data or overwriting the analysis cache.
export async function reviewCoverage(request, signal) {
  const saved = cached(request, identity(request, true));
  const ranges = saved ? await withSkipDB({ ...request, duration: saved.duration, duration_ms: durationMs(saved) }, saved.ranges, signal,
    { cacheOnly: true }) : [];
  return { found: ranges.length, cached: !!saved, ranges };
}

function durationOf(path, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(probeBinary, [
      '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', formats,
      '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', '-i', path,
    ], { signal, timeout: 20000, killSignal: 'SIGKILL', maxBuffer: 65536 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(Number(stdout.trim()));
    });
    if (child.pid) { try { setPriority(child.pid, 10); } catch { /* Optional. */ } }
  });
}

export async function coverage(request, analyze, probe = durationOf, signal, deps) {
  const key = identity(request, true);
  if (request.automatic) {
    const saved = cached(request, key);
    if (saved) {
      const ranges = await withSkipDB({ ...request, duration: saved.duration, duration_ms: durationMs(saved) }, saved.ranges, signal, deps);
      return { found: ranges.length, cached: true };
    }
  }
  const duration_ms = Math.round((await probe(request.path, signal)) * 1000);
  if (!Number.isSafeInteger(duration_ms) || duration_ms < 300000 || duration_ms > 86400000) return { found: 0, cached: false };
  // Older readers check range.until <= duration before accepting a cache.
  // Enclose a fractional final frame with the same upper bound as its marker.
  const duration = Math.ceil(duration_ms / 1000);
  const input = { ...request, duration, duration_ms };
  signal?.throwIfAborted();
  const detected = await analyze(input);
  signal?.throwIfAborted();
  if (!valid(detected, duration_ms, request) || identity(request).signature !== key.signature) throw new Error('Stale analysis');
  const ranges = detected.filter(range => acceptsRange(request, range));
  const temp = key.file + '.' + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify({ owner: digest(request.profile), signature: key.signature, duration, duration_ms, ranges }), { flag: 'wx', mode: 0o600 });
    renameSync(temp, key.file);
  } finally { rmSync(temp, { force: true }); }
  const combined = await withSkipDB(input, ranges, signal, deps);
  return { found: combined.length, cached: false };
}

if (import.meta.main) {
  const { analyze, cancelDetection } = await import('../detection.mjs');
  const controller = new AbortController();
  process.once('SIGTERM', () => { controller.abort(); cancelDetection(); process.exit(1); });
  try {
    const request = JSON.parse(readFileSync(0, 'utf8'));
    const result = request.review === true ? await reviewCoverage(request, controller.signal)
      : request.operation ? maintainCoverage(request)
      : await coverage(request, analyze, durationOf, controller.signal);
    if (!controller.signal.aborted) process.stdout.write(JSON.stringify(result));
  } catch { process.exitCode = 1; }
}
