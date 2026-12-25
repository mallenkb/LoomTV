// The desktop library is a separate, opt-in source. Never run migrations,
// initialize Electron, attach to a server, or take a writable SQLite handle.
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { readSnapshot } from './import.mjs';
import { rendererLayout } from './layout-reader.mjs';

export function desktopFile(env = process.env, platform = process.platform, home = homedir()) {
  const configured = env.LOOMTV_DATA_DIR?.trim();
  const appData = platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : platform === 'win32' ? env.APPDATA || join(home, 'AppData', 'Roaming')
    : env.XDG_CONFIG_HOME || join(home, '.config');
  const directory = configured ? resolve(configured) : join(appData, 'LoomTV');
  return join(directory, 'loomtv-canonical.sqlite');
}

function fingerprint(file) {
  const info = lstatSync(file, { throwIfNoEntry: false, bigint: true });
  if (!info) return '';
  if (!info.isFile()) throw new Error('Invalid desktop library');
  return [info.dev, info.ino, info.size, info.mtimeNs].join('-');
}

export function desktopLibrary(path = desktopFile(), layout = false) {
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) return { issue: 'format' };
  let db;
  try {
    const before = fingerprint(path);
    if (!before) return { issue: 'missing' };
    const wal = fingerprint(path + '-wal');
    const shared = fingerprint(path + '-shm');
    // Never ignore committed WAL frames, create missing sidecars or try to
    // recover an interrupted transaction. Ask the writer to finish first.
    if (fingerprint(path + '-journal') || Boolean(wal) !== Boolean(shared)) return { issue: 'busy' };
    const url = pathToFileURL(path);
    url.searchParams.set('mode', 'ro');
    if (!wal) url.searchParams.set('immutable', '1');
    db = new DatabaseSync(url.href, { readOnly: true, allowExtension: false });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=750; BEGIN');
    const data = readSnapshot(db, true, layout ? owner => rendererLayout(path, owner) : undefined);
    db.exec('ROLLBACK');
    if (!wal && (before !== fingerprint(path) || fingerprint(path + '-wal') || fingerprint(path + '-journal'))) {
      return { issue: 'busy' };
    }
    return data;
  } catch (error) {
    if (error?.errcode === 5 || error?.errcode === 6) return { issue: 'busy' };
    return { issue: error instanceof RangeError ? 'size' : 'format' };
  } finally {
    db?.close();
  }
}

if (import.meta.main) {
  const request = JSON.parse(readFileSync(0, 'utf8') || '{}');
  const data = desktopLibrary(desktopFile(), request.layout === true);
  const payload = JSON.stringify(request.settingsOnly === true && !data.issue ? { settings: data.settings, skipped: data.skipped } : data);
  process.stdout.write(Buffer.byteLength(payload) <= 32 * 1024 * 1024 ? payload : '{"issue":"size"}');
}
