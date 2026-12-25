// Channel logos and catalog posters, kept in a small folder on this computer.
import { readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { digest, folder, isMain, mapLimit, request, runJob, writeWhole } from './live-lib.mjs';

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 3000;
const MAX_TOTAL = 160 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

export function isImage(bytes) {
  if (bytes.length < 16) return false;
  const text = bytes.toString('latin1', 0, 12);
  return bytes.readUInt32BE(0) === 0x89504e47 || bytes.readUIntBE(0, 3) === 0xffd8ff
    || text.startsWith('GIF8') || (text.startsWith('RIFF') && text.slice(8) === 'WEBP')
    || (text.slice(4, 8) === 'ftyp' && /avif|avis|heic|mif1/.test(text.slice(8)));
}

export function trim(dir, files = MAX_FILES, total = MAX_TOTAL) {
  const entries = readdirSync(dir).filter(name => /^[0-9a-f]{64}$/.test(name)).map(name => {
    try { const info = statSync(join(dir, name)); return { name, size: info.size, used: info.mtimeMs }; } catch { return null; }
  }).filter(Boolean).sort((a, b) => b.used - a.used);
  let sum = 0;
  entries.forEach((entry, index) => {
    sum += entry.size;
    if (index >= files || sum > total) rmSync(join(dir, entry.name), { force: true });
  });
}

export async function handle({ dir, urls }, deps = {}) {
  const art = folder(dir, 'art');
  let added = 0;
  const files = await mapLimit((urls || []).slice(0, 128), 8, async url => {
    const file = join(art, digest(url));
    try {
      const info = statSync(file);
      if (Date.now() - info.mtimeMs > DAY_MS) utimesSync(file, new Date(), new Date());
      return { url, path: file };
    } catch { /* Not stored yet. */ }
    try {
      const response = await request(url.replace(/^http:/, 'https:'), { headers: { accept: 'image/*' } },
        { timeoutMs: 12_000, maxBytes: MAX_BYTES, retries: 0, maxRedirects: 3, operation: 'artwork' }, deps);
      const bytes = response.ok ? Buffer.from(await response.arrayBuffer()) : Buffer.alloc(0);
      if (!isImage(bytes)) return { url, path: '' };
      writeWhole(file, bytes);
      added += 1;
      return { url, path: file };
    } catch {
      return { url, path: '' };
    }
  });
  if (added) trim(art);
  return { files };
}

if (isMain(import.meta)) runJob(input => handle(input));
