// Local files only. The queue supplies paths from the completed folder scan,
// never a URL, playlist or a path supplied by a connected catalog.
import { acceptsRange, durationLimit } from '../skip-limits.mjs';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

function identity(request, create = false) {
  const { path, root, peer, cache, profile } = request;
  if (!local(root) || root === parse(root).root || !lstatSync(root).isDirectory() ||
      !local(cache) || basename(cache) !== 'coverage' || basename(dirname(cache)) !== 'loomtv-blood' ||
      typeof profile !== 'string' || !profile || !kinds.some(kind => request[kind] === true)) {
    throw new Error('Invalid analysis request');
  }
  const file = media(root, path);
  const other = request.intro && peer ? media(root, peer) : null;
  for (const dir of [dirname(cache), cache]) {
    if (create && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw new Error('Invalid cache directory');
  }
  const opening = request.opening === request.duration ? 0 : request.opening;
  const signature = digest([2, file, other, opening, ...kinds.map(kind => request[kind] && durationLimit(request, kind))]);
  return { file: join(cache, digest([profile, path]) + '.json'), signature };
}

function valid(ranges, duration, request) {
  return Array.isArray(ranges) && ranges.length <= 8 && ranges.every(r =>
    kinds.includes(r?.kind) && request[r.kind] === true && Number.isInteger(r.begin) && Number.isInteger(r.until)
    && r.begin >= 0 && r.until > r.begin && r.until <= duration);
}

function cached(request, key) {
  try {
    const file = lstatSync(key.file);
    if (!file.isFile() || file.size > 4096) return null;
    const data = JSON.parse(readFileSync(key.file, 'utf8'));
    if (data.signature !== key.signature || !Number.isInteger(data.duration) ||
        (request.duration && Math.abs(request.duration - data.duration) > 2) ||
        !valid(data.ranges, data.duration, request) || !data.ranges.every(range => acceptsRange(request, range))) return null;
    return data.ranges;
  } catch { return null; }
}

// Playback reads existing suggestions only. A changed file, peer, setting or
// manual intro boundary falls back to the usual playback detector.
export function playbackCoverage(request) {
  try { return cached(request, identity(request)); } catch { return null; }
}

function durationOf(path, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(probeBinary, [
      '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', formats,
      '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', '-i', path,
    ], { signal, timeout: 20000, killSignal: 'SIGKILL', maxBuffer: 65536 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(Math.floor(Number(stdout.trim())));
    });
    if (child.pid) { try { setPriority(child.pid, 10); } catch { /* Optional. */ } }
  });
}

export async function coverage(request, analyze, probe = durationOf, signal) {
  const key = identity(request, true);
  if (request.automatic) {
    const ranges = cached(request, key);
    if (ranges) return { found: ranges.length, cached: true };
  }
  const duration = await probe(request.path, signal);
  if (!Number.isInteger(duration) || duration < 300 || duration > 86400) return { found: 0, cached: false };
  signal?.throwIfAborted();
  const detected = await analyze({ ...request, duration });
  signal?.throwIfAborted();
  if (!valid(detected, duration, request) || identity(request).signature !== key.signature) throw new Error('Stale analysis');
  const ranges = detected.filter(range => acceptsRange(request, range));
  const temp = key.file + '.' + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify({ signature: key.signature, duration, ranges }), { flag: 'wx', mode: 0o600 });
    renameSync(temp, key.file);
  } finally { rmSync(temp, { force: true }); }
  return { found: ranges.length, cached: false };
}

if (import.meta.main) {
  const { analyze, cancelDetection } = await import('../detection.mjs');
  const controller = new AbortController();
  process.once('SIGTERM', () => { controller.abort(); cancelDetection(); });
  try {
    const result = await coverage(JSON.parse(readFileSync(0, 'utf8')), analyze, durationOf, controller.signal);
    if (!controller.signal.aborted) process.stdout.write(JSON.stringify(result));
  } catch { process.exitCode = 1; }
}
