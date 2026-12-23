import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { publicationEntries, publicationEntry } from '../../desktop/src/main/publicationArchive.ts';

const exec = promisify(execFile);
const MAX_XML = 4 * 1024 * 1024;

function entities(text) {
  return text.replace(
    /&(#x[\da-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|nbsp|mdash|ndash|hellip);/gi,
    (whole, key) => {
      const value = key.toLowerCase();
      const named = {
        amp: '&',
        lt: '<',
        gt: '>',
        quot: '"',
        apos: "'",
        nbsp: ' ',
        mdash: '—',
        ndash: '–',
        hellip: '…',
      };
      if (Object.hasOwn(named, value)) return named[value];
      const code = value.startsWith('#x') ? Number.parseInt(value.slice(2), 16) : Number(value.slice(1));
      return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
        ? String.fromCodePoint(code)
        : whole;
    },
  );
}

function xml(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  return new TextDecoder().decode(bytes);
}

function* tags(source, name) {
  const pattern = new RegExp(`<(?:[\\w.-]+:)?${name}(?:\\s+[^<>]*|/?)>`, 'gi');
  for (const tag of source.replace(/<!--[\s\S]*?-->/g, '').matchAll(pattern)) {
    const attributes = Object.create(null);
    for (const [, key, , value] of tag[0].matchAll(/\s([\w:.-]+)\s*=\s*(["'])(.*?)\2/gs)) {
      attributes[key.toLowerCase()] = entities(value);
    }
    yield attributes;
  }
}

function entryName(parent, href) {
  if (typeof href !== 'string') return null;
  let decoded;
  try {
    decoded = decodeURIComponent(href.split(/[?#]/, 1)[0]);
  } catch {
    return null;
  }
  if (!decoded || /[:\\\0]/.test(decoded) || decoded.startsWith('/')) return null;
  const name = path.posix.normalize(path.posix.join(parent, decoded));
  return name === '..' || name.startsWith('../') ? null : name;
}

function chapterText(markup) {
  const body =
    /<(?:[\w.-]+:)?body(?:\s[^<>]*)?>([\s\S]*)<\/(?:[\w.-]+:)?body\s*>/i.exec(markup)?.[1] ?? markup;
  const text = body
    .replace(/[\r\n]/g, ' ')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|head)\b[^<>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(?:[\w.-]+:)?(?:h[1-6]|p|li|blockquote|pre|div|section|article|tr|br|hr)\b[^<>]*>/gi, '\n')
    .replace(/<[^<>]*>/g, '');
  const paragraphs = entities(text)
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (paragraphs.length > 2_000) throw new Error('This EPUB chapter contains too many paragraphs.');
  return paragraphs.join('\n\n');
}

async function chapterBlocks(markup, chapter, entries, file) {
  const body = (
    /<(?:[\w.-]+:)?body(?:\s[^<>]*)?>([\s\S]*)<\/(?:[\w.-]+:)?body\s*>/i.exec(markup)?.[1] || markup
  ).replace(/<!--[\s\S]*?-->|<(script|style|head)\b[^<>]*>[\s\S]*?<\/\1\s*>/gi, '');
  const blocks = [];
  let imageBytes = 0;
  let images = 0;
  function addText(source, kind = 'text') {
    for (const text of chapterText(source).split('\n\n').filter(Boolean)) {
      if (blocks.length >= 2000) throw new Error('This EPUB chapter contains too many sections.');
      blocks.push({ kind, text });
    }
  }
  const inserts = /<(?:[\w.-]+:)?(?:img|image)\b[^<>]*>|<((?:[\w.-]+:)?h[1-6])\b[^<>]*>[\s\S]*?<\/\1\s*>/gi;
  let last = 0;
  for (const match of body.matchAll(inserts)) {
    addText(body.slice(last, match.index));
    last = match.index + match[0].length;
    if (match[1]) {
      addText(match[0], 'heading');
      continue;
    }
    const attr = [...tags(match[0], '(?:img|image)')][0] || {};
    const name = entryName(path.posix.dirname(chapter), attr.src || attr.href || attr['xlink:href']);
    const entry = entries.get(name);
    if (
      entry &&
      /\.(?:jpe?g|png|webp|gif)$/i.test(name) &&
      entry.size > 0 &&
      images < 12 &&
      imageBytes + entry.size <= 8 * 1024 * 1024
    ) {
      const bytes = await publicationEntry(file, entry);
      blocks.push({ kind: 'image', data: bytes.toString('base64'), alt: (attr.alt || '').slice(0, 800) });
      imageBytes += bytes.length;
      images++;
    } else if (attr.alt) {
      addText(attr.alt);
    }
  }
  addText(body.slice(last));
  if (!blocks.length) throw new Error('This chapter has no supported text or images.');
  return blocks;
}

async function epubChapters(read, entries) {
  const container = await read(entries.get('META-INF/container.xml'));
  const rootfile = [...tags(container, 'rootfile')].find((item) => entryName('', item['full-path']));
  const root = entryName('', rootfile?.['full-path']);
  if (!root) throw new Error('The EPUB does not identify its package document.');
  const packageDocument = await read(entries.get(root));
  const manifest = new Map();
  for (const item of tags(packageDocument, 'item')) {
    const name = entryName(path.posix.dirname(root), item.href);
    if (item.id && name && entries.has(name) && /\.(?:xhtml|html|htm)$/i.test(name))
      manifest.set(item.id, name);
  }
  const spine = [...tags(packageDocument, 'itemref')].map((item) => manifest.get(item.idref)).filter(Boolean);
  return spine.length ? spine : [...manifest.values()];
}

async function zipPublication(operation, kind, filename, index) {
  const before = await lstat(filename, { bigint: true });
  if (!before.isFile()) throw new Error('Choose a regular publication file.');
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat({ bigint: true });
    const current = await lstat(filename, { bigint: true });
    if (
      !opened.isFile() ||
      !current.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.dev !== current.dev ||
      opened.ino !== current.ino
    ) {
      throw new Error('The publication file changed while opening.');
    }
    if (process.platform === 'win32') {
      const normalize = (value) => path.toNamespacedPath(value).toLowerCase();
      if (normalize(await realpath(filename)) !== normalize(filename))
        throw new Error('The publication file moved.');
    }
    const entries = new Map((await publicationEntries(file)).map((entry) => [entry.name, entry]));
    const read = async (entry) => {
      if (!entry || entry.size > MAX_XML)
        throw new Error('This EPUB section is missing or too large to read.');
      return xml(await publicationEntry(file, entry));
    };
    const parts =
      kind === 'epub'
        ? await epubChapters(read, entries)
        : [...entries.keys()]
            .filter((name) => /\.(?:jpe?g|png|webp|gif)$/i.test(name) && !name.startsWith('__MACOSX/'))
            .sort(new Intl.Collator('en', { numeric: true, sensitivity: 'base' }).compare);
    if (!parts.length)
      throw new Error(
        kind === 'epub' ? 'No readable EPUB chapters were found.' : 'No supported page images were found.',
      );
    if (operation === 'describe') return JSON.stringify({ count: parts.length });
    const entry = entries.get(parts[index]);
    if (!entry) throw new Error('This publication page is out of range.');
    if (kind === 'cbz') return publicationEntry(file, entry);
    return JSON.stringify(await chapterBlocks(await read(entry), parts[index], entries, file));
  } finally {
    await file.close();
  }
}

async function pdfPublication(operation, filename, index) {
  const extras = process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'] : [];
  const executablePath = [process.env.PATH, ...extras].filter(Boolean).join(path.delimiter);
  const options = {
    env: { ...process.env, PATH: executablePath, LC_ALL: 'C' },
    encoding: 'buffer',
    timeout: 15_000,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
  };
  try {
    const bundled = path.join(path.dirname(process.execPath), 'loom-pdf');
    if (process.platform === 'darwin' && path.basename(process.execPath) === 'loom-node') {
      return (await exec(bundled, [operation, filename, String(index)], options)).stdout;
    }
    if (operation === 'describe') {
      const { stdout } = await exec('pdfinfo', [filename], options);
      const count = Number(/^Pages:\s+(\d+)\s*$/m.exec(stdout.toString())?.[1]);
      if (!Number.isSafeInteger(count) || count < 1 || count > 50_000)
        throw new Error('The PDF page count is unavailable.');
      return JSON.stringify({ count });
    }
    const page = String(index + 1);
    const { stdout } = await exec(
      'pdftoppm',
      ['-f', page, '-l', page, '-png', '-singlefile', '-scale-to', '1800', filename],
      options,
    );
    if (!stdout.length) throw new Error('No PDF page was rendered.');
    return stdout;
  } catch (error) {
    if (error.code === 'ENOENT')
      throw new Error('PDF reading requires the Poppler tools pdfinfo and pdftoppm.');
    throw new Error('Could not read this PDF. Check that the file opens and has no password.');
  }
}

try {
  const [operation, kind, filename, value] = process.argv.slice(2);
  const index = Number(value ?? 0);
  if (
    !['describe', 'part'].includes(operation) ||
    !['epub', 'cbz', 'pdf'].includes(kind) ||
    typeof filename !== 'string' ||
    !path.isAbsolute(filename) ||
    !Number.isSafeInteger(index) ||
    index < 0
  ) {
    throw new Error('Expected an absolute publication path and a valid page number.');
  }
  const data =
    kind === 'pdf'
      ? await pdfPublication(operation, filename, index)
      : await zipPublication(operation, kind, filename, index);
  process.stdout.write(data);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
