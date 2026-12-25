// Pictures taken from the videos themselves, for cards and episodes that have no artwork.
// The time, size, quality and cache limits match Electron's thumbnail service.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { ffmpeg, ffprobe, inputOptions, run } from './media-tools.mjs';

const maxEntries = 8192, maxBytes = 256 * 1024 * 1024, hour = 60 * 60 * 1000;
const scale = "scale='min(640,iw)':-2";
const quiet = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-threads', '2', '-filter_threads', '1', ...inputOptions];
const picture = ['-vf', scale, '-frames:v', '1', '-f', 'image2', '-vcodec', 'mjpeg', '-q:v', '2', 'pipe:1'];
const local = value => typeof value === 'string' && isAbsolute(value) && !/^[\\/]{2}/.test(value) && !value.includes('\0');

async function facts(file) {
  const data = JSON.parse(await run(ffprobe, ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', ...inputOptions, '-i', 'fd:'], { file, timeout: 15_000 }));
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const cover = streams.find(s => Number.isInteger(s.index) && s.disposition?.attached_pic === 1);
  return { duration: Number(data.format?.duration) || 0, cover: cover?.index,
    video: streams.some(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1) };
}

// Artwork stored in the file wins. Otherwise use the frame at three minutes, or
// an earlier one when the video is shorter.
async function frame(file) {
  const media = await facts(file);
  if (media.cover !== undefined) {
    try {
      const image = await run(ffmpeg, [...quiet, '-i', 'fd:', '-map', '0:' + media.cover, ...picture], { file });
      if (image.length) return image;
    } catch { /* fall back to a frame */ }
  }
  if (!media.video) throw new Error('No video');
  for (const seconds of [180, 60, 10, 0]) {
    if (media.duration && seconds && seconds >= media.duration) continue;
    const image = await run(ffmpeg, [...quiet, '-ss', String(seconds), '-i', 'fd:', '-map', '0:V:0', ...picture], { file }).catch(() => Buffer.alloc(0));
    if (image.length) return image;
  }
  throw new Error('No frame');
}

export function cacheName(file, info) {
  const key = createHash('sha256').update(JSON.stringify([file, info.size, Math.round(info.mtimeMs), '00:03:00'])).digest('hex');
  return join(key.slice(0, 2), key + '.jpg');
}

function ready(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || !info.size) return false;
  const now = Date.now();
  if (now - info.mtimeMs >= hour) try { utimesSync(path, now / 1000, now / 1000); } catch { /* order only */ }
  return true;
}

// Removes the least recently used pictures until the cache fits its limits.
export function prune(folder, entries = maxEntries, bytes = maxBytes) {
  const files = [];
  let total = 0;
  for (const shard of readdirSync(folder)) {
    if (!/^[0-9a-f]{2}$/.test(shard) || !lstatSync(join(folder, shard)).isDirectory()) continue;
    for (const name of readdirSync(join(folder, shard))) {
      if (!/^[0-9a-f]{64}\.jpg$/.test(name)) continue;
      const path = join(folder, shard, name);
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info?.isFile()) continue;
      total += info.size;
      files.push({ path, size: info.size, used: info.mtimeMs });
    }
  }
  files.sort((a, b) => a.used - b.used);
  let left = files.length;
  for (const file of files) {
    if (left <= entries && total <= bytes) break;
    rmSync(file.path, { force: true });
    left -= 1;
    total -= file.size;
  }
  return files.length - left;
}

export async function thumbnails({ folder, paths }, capture = frame) {
  if (!local(folder) || basename(folder) !== 'thumbnails' || basename(dirname(folder)) !== 'loomtv-blood' ||
      !Array.isArray(paths) || paths.length > 64) throw new Error('Invalid request');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!lstatSync(dirname(folder)).isDirectory() || !lstatSync(folder).isDirectory()) throw new Error('Invalid folder');
  const results = paths.map(path => ({ path, image: '' }));
  let next = 0, made = 0;
  // Two at a time, like Electron.
  await Promise.all([0, 1].map(async () => {
    while (next < results.length) {
      const result = results[next++];
      try {
        if (!local(result.path)) continue;
        const info = lstatSync(result.path);
        if (!info.isFile() || !info.size) continue;
        const target = join(folder, cacheName(result.path, info));
        if (lstatSync(dirname(target), { throwIfNoEntry: false })?.isSymbolicLink()) continue;
        if (!ready(target)) {
          const image = await capture(result.path);
          mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
          const temporary = target + '.' + process.pid + '.tmp';
          writeFileSync(temporary, image, { mode: 0o600 });
          renameSync(temporary, target);
          made += 1;
        }
        result.image = target;
      } catch { /* an unreadable video keeps its placeholder */ }
    }
  }));
  if (made) prune(folder);
  return { results };
}

if (import.meta.main) {
  try {
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) input += chunk;
    process.stdout.write(JSON.stringify(await thumbnails(JSON.parse(input))));
  } catch {
    process.exitCode = 1;
  }
}
