// The preview and commit use the same planner. Only paths computed here may be
// changed. An approved plan cannot direct the worker to arbitrary destinations.
import { linkSync, lstatSync, readFileSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const video = /^\.(3gp|avi|divx|flv|m2ts|m4v|mkv|mov|mp4|mpeg|mpg|mts|mxf|ogm|ogv|ts|vob|webm|wmv)$/i;
const caption = /^(?:[.-][a-z0-9_]+)*\.(?:srt|ass|ssa|vtt|sub|idx|sup)$/i;
const artwork = /^(?:[.-](?:poster|thumb|banner|backdrop|clearlogo|fanart|logo|landscape|art))?\.(?:jpg|jpeg|png|webp|nfo)$/i;
const fold = name => name.normalize('NFC').toLowerCase();
const invalid = /[\p{Cc}\p{Cf}]/u;
const stat = file => lstatSync(file, { bigint: true });
const identity = s => [s.dev, s.ino, s.size, s.mtimeNs].join('/');
const stamp = file => identity(stat(file));
const fail = message => { throw new Error(message); };

function folder(path, roots) {
  if (!isAbsolute(path) || resolve(path) !== path || invalid.test(path) || !stat(path).isDirectory()) {
    fail('Choose an existing library folder.');
  }
  const canonical = realpathSync.native(path);
  if (!roots.some(root => {
    if (!isAbsolute(root)) return false;
    const part = relative(root, path);
    if (isAbsolute(part) || part === '..' || part.startsWith('..' + sep)) return false;
    // Permit canonical aliases above the selected root (e.g. /var on macOS),
    // but reject symlink and junction escapes below it.
    try {
      let cursor = root;
      if (!stat(root).isDirectory() || join(realpathSync.native(root), part) !== canonical) return false;
      for (const name of part.split(sep).filter(Boolean)) {
        cursor = join(cursor, name);
        if (!stat(cursor).isDirectory()) return false;
      }
      return true;
    } catch { return false; }
  })) fail('Choose a folder inside this profile’s library.');
  return canonical;
}

function titleName({ title, year, episode, episode_title }) {
  let name = title.trim();
  if (/^\d{4}$/.test(year)) name += ' (' + year + ')';
  if (episode) {
    name += ' - ' + episode;
    if (episode_title) name += ' - ' + episode_title;
  }
  name = name.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').replace(/[ .]+$/, '').trim();
  if (!name || name.startsWith('.') || invalid.test(name) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) {
    fail('Edit the title before renaming this video.');
  }
  return name;
}

export function plan(request) {
  const { path, roots, folder: destination } = request;
  if (!isAbsolute(path) || resolve(path) !== path || invalid.test(path) || !video.test(extname(path))) {
    fail('Choose a local video.');
  }
  const source = dirname(path);
  const target = destination || source;
  folder(source, roots);
  folder(target, roots);
  if (stat(source).dev !== stat(target).dev) fail('Choose a destination on the same volume.');
  const current = basename(path);
  const original = basename(path, extname(path));
  const name = destination ? original : titleName(request);
  const entries = readdirSync(source).sort();
  if (!entries.includes(current)) fail('The video has changed. Scan the library again.');
  const otherVideos = entries.filter(entry => entry !== current && video.test(extname(entry)))
    .map(entry => fold(basename(entry, extname(entry))));
  const inputs = [current];
  for (const entry of entries) {
    if (fold(entry.slice(0, original.length)) !== fold(original)) continue;
    const suffix = entry.slice(original.length);
    if (!caption.test(suffix) && !artwork.test(suffix)) continue;
    if (otherVideos.some(stem => stem.length >= fold(original).length && fold(entry).startsWith(stem + '.'))) {
      fail('Multiple videos may use the same sidecar. Separate those files before organizing.');
    }
    inputs.push(entry);
    if (inputs.length > 65) fail('Choose a video with up to 64 matching sidecars.');
  }
  const taken = new Set((source === target ? entries : readdirSync(target)).map(fold));
  const files = inputs.map(entry => {
    const from = join(source, entry);
    const next = name + entry.slice(original.length);
    if (invalid.test(next) || Buffer.byteLength(next) > 255) fail('Choose a shorter title without control characters.');
    const to = join(target, next);
    if (from === to) fail('The file already has that name and location.');
    if (taken.has(fold(next))) fail('A destination file already exists. No files were moved.');
    taken.add(fold(next));
    const info = stat(from);
    if (!info.isFile() || info.ino === 0n) fail('Choose regular files without symbolic links.');
    return { from, to, stamp: identity(info) };
  });
  return files;
}

// Reserve every destination before removing any original. On conflict, restore
// missing originals with exclusive links and never remove a replaced file.
export function commit(files, operations = { linkSync, unlinkSync }) {
  const staged = [];
  const removed = [];
  try {
    for (const file of files) {
      if (stamp(file.from) !== file.stamp) fail('Source changed');
      operations.linkSync(file.from, file.to);
      staged.push(file);
      if (stamp(file.to) !== file.stamp) fail('Link changed');
    }
    for (const file of [...staged].reverse()) {
      if (stamp(file.from) !== file.stamp || stamp(file.to) !== file.stamp) fail('File changed');
      operations.unlinkSync(file.from);
      removed.push(file);
    }
  } catch {
    let restored = true;
    for (const file of removed) {
      try {
        if (stamp(file.to) !== file.stamp) fail('File changed');
        linkSync(file.to, file.from);
      } catch { restored = false; }
    }
    for (const file of staged) {
      try {
        if (stamp(file.from) !== file.stamp || stamp(file.to) !== file.stamp) fail('File changed');
        unlinkSync(file.to);
      } catch { restored = false; }
    }
    fail(restored
      ? 'Move canceled. The originals are intact. Check permissions and hard link support.'
      : 'Some files changed during the move. Check both folders and rescan the library.');
  }
}

export function organize(request) {
  try {
    const files = plan(request);
    if (request.apply) {
      if (JSON.stringify(files) !== request.approval) fail('The files changed. Preview the move again.');
      commit(files);
    }
    return { files: files.map(({ from, to }) => ({ from, to })), approval: JSON.stringify(files) };
  } catch (error) {
    return { error: error.code ? 'Could not read the files. Check the folder and its permissions.' : error.message };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(JSON.stringify(organize(JSON.parse(readFileSync(0, 'utf8')))));
}
