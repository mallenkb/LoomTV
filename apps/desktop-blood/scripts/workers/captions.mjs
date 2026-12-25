import { lstatSync, opendirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { requestOnlineSubtitles } from './online-subtitles.mjs';
import { subtitleLanguageFromFileName } from './electron/main/subtitleLanguage.mjs';

const types = new Set(['.srt', '.ass', '.ssa', '.vtt', '.sub', '.idx', '.sup', '.smi', '.ttml']);
const names = new Intl.DisplayNames(['en'], { type: 'language' });
const normalize = text => text.normalize('NFC').toLowerCase();

function captionLabel(file) {
  const language = subtitleLanguageFromFileName(file, '');
  const label = language ? names.of(language) : '';
  return label ? label + ' · ' + file : file;
}

function discover(video) {
  if (!isAbsolute(video) || !lstatSync(video).isFile()) throw new Error('Invalid video');
  const local = realpathSync.native(video);
  const folder = dirname(local);
  const title = normalize(basename(local, extname(local)));
  const sources = [{ dir: folder, level: 0 }];
  const files = [];
  let visited = 0;
  let truncated = false;
  // Inspect only sibling files, conventional subtitle folders and a folder
  // named for this exact video inside them. Never follow a directory symlink.
  for (const { dir, level } of sources) {
    let stream;
    try {
      stream = opendirSync(dir);
      for (let entry; (entry = stream.readSync());) {
        if (++visited > 25000 || files.length >= 256) { truncated = true; break; }
        const name = entry.name;
        if (name.startsWith('.') || [...name].some(c => c < ' ' || c.charCodeAt(0) === 127)) continue;
        const path = join(dir, name);
        if (entry.isDirectory()) {
          if ((level === 0 && /^(?:subs?|subtitles?|captions)$/i.test(name))
              || (level === 1 && normalize(name) === title)) {
            sources.push({ dir: path, level: level + 1 });
          }
          continue;
        }
        const ext = extname(name);
        if (!entry.isFile() || !types.has(ext.toLowerCase())) continue;
        const stem = normalize(basename(name, ext));
        if (level < 2 && stem !== title &&
            !(stem.startsWith(title) && '. _[(-'.includes(stem[title.length]))) continue;
        const stat = lstatSync(path, { throwIfNoEntry: false });
        if (!stat?.isFile() || !stat.size || stat.size > 64 * 1024 * 1024) continue;
        files.push({ path, label: captionLabel(name) });
      }
    } catch (error) {
      if (level === 0) throw error;
    } finally {
      stream?.closeSync();
    }
    if (truncated) break;
  }
  // VobSub uses two files. Selecting the index opens its companion automatically.
  const indices = new Set(files.filter(f => /\.idx$/i.test(f.path)).map(f => f.path.slice(0, -4)));
  return {
    files: files.filter(f => !/\.sub$/i.test(f.path) || !indices.has(f.path.slice(0, -4)))
      .sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true })),
    truncated,
  };
}

try {
  const request = JSON.parse(readFileSync(0, 'utf8'));
  const result = request.operation === 'align'
    ? await (await import('./captions-alignment.mjs')).alignCaptions(request)
    : request.operation ? await requestOnlineSubtitles(request) : discover(request.video);
  process.stdout.write(JSON.stringify(result));
} catch {
  process.exitCode = 1;
}
