// Moves files without ever replacing one, and puts everything back when a batch cannot finish.
// This follows renameExecutor.ts. That module needs Electron's database and uses plain renames.
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import { assertLibraryPath, within } from './electron/main/fileRename/importInventory.mjs';
import { createPathMapper } from './electron/main/fileRename/renamePlanner.mjs';
import { OrganizeError } from './organize-store.mjs';

const isMove = operation => operation.role !== 'mkdir' && operation.role !== 'rmdir';
const isFile = operation => operation.role === 'video' || operation.role === 'sidecar';

// The drive number is left out, because it can change when a drive is connected again.
export function fingerprint(path) {
  let stat;
  try { stat = lstatSync(path, { bigint: true }); } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
  const kind = stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'folder' : stat.isFile() ? 'file' : 'other';
  return { kind, node: `${stat.ino}`, born: `${stat.birthtimeNs}`, size: `${stat.size}`, changed: `${stat.mtimeNs}` };
}

export function sameThing(left, right) {
  if (!left || !right || left.kind !== right.kind || left.born !== right.born) return false;
  // Some drives number files by position, so an untouched file also counts by size and time.
  return left.node === right.node || left.kind === 'folder' || (left.size === right.size && left.changed === right.changed);
}

// "inception.mkv" and "Inception.mkv" are one entry on most Mac drives.
const folded = path => path.normalize('NFC').toLowerCase();
const taken = path => new OrganizeError(`"${basename(path)}" already exists, so nothing was renamed.`);

export function moveFile(from, to, { link = linkSync, note = () => {} } = {}) {
  const source = fingerprint(from);
  const target = fingerprint(to);
  if (target) {
    if (folded(from) !== folded(to) || source?.node !== target.node) throw taken(to);
    renameSync(from, to);
    return;
  }
  try {
    link(from, to);
  } catch (error) {
    if (error.code === 'EEXIST') throw taken(to);
    if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EINVAL', 'EMLINK'].includes(error.code)) throw error;
    // This drive has no hard links. Claim the name first, then replace only that empty claim.
    try { closeSync(openSync(to, 'wx')); } catch (claim) { throw claim.code === 'EEXIST' ? taken(to) : claim; }
    const claim = fingerprint(to);
    note(claim);
    try {
      if (!sameThing(claim, fingerprint(to)) || claim.size !== '0') throw taken(to);
      renameSync(from, to);
    } catch (failed) {
      const left = fingerprint(to);
      if (left?.size === '0' && sameThing(left, claim)) unlinkSync(to);
      throw failed;
    }
    return;
  }
  try { unlinkSync(from); } catch (error) { unlinkSync(to); throw error; }
}

function place(operation, options) {
  const { role, from, to } = operation;
  if (role === 'mkdir') mkdirSync(to);
  else if (role === 'rmdir') removeEmpty(from);
  else if (role === 'folder') {
    // A folder rename fails by itself when the target holds anything.
    const target = fingerprint(to);
    if (target && (folded(from) !== folded(to) || fingerprint(from)?.node !== target.node)) throw taken(to);
    renameSync(from, to);
  } else moveFile(from, to, options);
}

// A folder that gained anything stays.
function removeEmpty(folder) {
  try { rmdirSync(folder); return true; } catch (error) {
    if (['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code)) return false;
    throw error;
  }
}

// Where a journaled move got to: 'source', 'target', 'both' names on one file, or 'gone'.
function located(operation) {
  const { from, to, mark, role } = operation;
  let source = fingerprint(from);
  let target = fingerprint(to);
  if (source && target && folded(from) === folded(to)) {
    // Both spellings can open one entry, so only the listing says which one is there.
    const names = readdirSync(dirname(to));
    if (!names.includes(basename(from))) source = null;
    if (!names.includes(basename(to))) target = null;
  }
  if (source && target) {
    if (role !== 'folder' && source.node === target.node && source.born === target.born) return 'both';
    if (sameThing(source, mark)) return 'source';
    if (sameThing(target, mark)) throw new OrganizeError(`An interrupted rename could not be put back, because "${basename(from)}" exists again. Move that file, then reopen LoomTV.`);
    throw new OrganizeError(`An interrupted rename could not be put back, because "${basename(to)}" was replaced. Its record was kept.`);
  }
  if (source) return 'source';
  if (!target) return 'gone';
  if (!sameThing(target, mark)) throw new OrganizeError(`An interrupted rename could not be put back, because "${basename(to)}" was replaced. Its record was kept.`);
  return 'target';
}

// Judged from the disk alone, newest step first, so it can run again after any interruption.
function reverse(operations, roots, options) {
  for (const root of roots) {
    if (!sameThing(fingerprint(root.path), root.mark)) {
      throw new OrganizeError(`An interrupted rename needs "${basename(root.path)}". Connect its drive, then reopen LoomTV.`);
    }
  }
  const paths = roots.map(root => root.path);
  for (const operation of [...operations].reverse()) {
    if (operation.missing) continue;
    const { role, from, to } = operation;
    // A parent could have become a symlink while the app was stopped.
    if (from) assertInside(from, paths);
    if (to) assertInside(to, paths);
    if (role === 'mkdir') { removeEmpty(to); continue; }
    if (role === 'rmdir') { if (!fingerprint(from) && fingerprint(dirname(from))) mkdirSync(from); continue; }
    const where = located(operation);
    if (where === 'both') unlinkSync(to);
    if (where === 'target') place({ role, from: to, to: from }, options);
    if (where === 'source' && operation.claim) {
      const left = fingerprint(to);
      if (left?.size === '0' && sameThing(left, operation.claim)) unlinkSync(to);
    }
  }
}

export function recover(db, options) {
  const rows = db.prepare('SELECT id, roots_json, operations_json FROM journal ORDER BY created_at').all();
  for (const row of rows) {
    reverse(JSON.parse(row.operations_json), JSON.parse(row.roots_json), options);
    db.prepare('DELETE FROM journal WHERE id=?').run(row.id);
  }
  return rows.length;
}

export const hasPending = db => Boolean(db.prepare('SELECT 1 FROM journal LIMIT 1').get());

export function assertInside(path, roots) {
  const root = roots.filter(value => within(path, value)).sort((a, b) => b.length - a.length)[0];
  if (!root || resolve(path) !== path) throw new OrganizeError('A file is outside the library folders, so nothing was renamed.');
  try { assertLibraryPath(path, root); } catch {
    throw new OrganizeError(`"${basename(path)}" is behind a link or an unavailable folder, so nothing was renamed.`);
  }
}

function execute(db, { operations, roots, keep = [], undo = false, finish, options = {} }) {
  if (hasPending(db)) throw new OrganizeError('An unfinished rename needs recovery first. Connect the drive it used, then reopen LoomTV.');
  const used = roots.filter(root => operations.some(operation => within(operation.to || operation.from, root)));
  const id = randomUUID();
  const save = db.prepare('UPDATE journal SET operations_json=? WHERE id=?');
  if (!undo) for (const operation of operations) if (isMove(operation)) inspect(operation, roots);
  const watched = used.map(path => ({ path, mark: fingerprint(path) }));
  db.prepare('INSERT INTO journal VALUES (?, ?, ?, ?)').run(id, Date.now(),
    JSON.stringify(watched), JSON.stringify(operations));
  const done = [];
  try {
    for (const operation of operations) {
      const { role, from, to } = operation;
      if (from) assertInside(from, roots);
      if (to) assertInside(to, roots);
      if (undo && (isMove(operation) ? !inspect(operation, roots, true) : role === 'mkdir' && fingerprint(to)?.kind === 'folder')) {
        operation.missing = true;
        save.run(JSON.stringify(operations), id);
        continue;
      }
      if (isMove(operation) && !sameThing(fingerprint(from), operation.mark)) throw new OrganizeError(`"${basename(from)}" changed while files were being renamed, so nothing was renamed.`);
      place(operation, { ...options, note: claim => { operation.claim = claim; save.run(JSON.stringify(operations), id); } });
      delete operation.claim;
      done.push(operation);
      options.step?.(done.length);
    }
    if (!undo) for (const folder of emptied(operations)) {
      let current = folder;
      while (![...roots, ...keep].some(value => within(value, current)) && isEmpty(current)) {
        const removal = { role: 'rmdir', from: current, to: '' };
        operations.push(removal);
        save.run(JSON.stringify(operations), id);
        if (!removeEmpty(current)) { operations.pop(); break; }
        done.push(removal);
        options.step?.(done.length);
        current = dirname(current);
      }
    }
    flush(done);
    options.finishing?.();
    db.transaction(() => {
      finish(done);
      db.prepare('INSERT INTO deliveries(moves_json) VALUES (?)').run(JSON.stringify(delivery(done, undo)));
      db.prepare('DELETE FROM journal WHERE id=?').run(id);
    })();
  } catch (error) {
    reverse(operations, watched, options);
    db.prepare('DELETE FROM journal WHERE id=?').run(id);
    if (error instanceof OrganizeError) throw error;
    throw new OrganizeError(`The files could not be renamed (${error.code || 'unknown error'}), so they kept their names. Check the folder permissions.`);
  }
  return done;
}

// Record what is about to move. An undo leaves out files that are no longer there.
function inspect(operation, roots, undo = false) {
  assertInside(operation.from, roots);
  const now = fingerprint(operation.from);
  const known = operation.mark;
  const kind = operation.role === 'folder' ? 'folder' : 'file';
  if (undo && isFile(operation) && !sameThing(now, known)) return false;
  if (!now || (undo && !sameThing(now, known))) throw new OrganizeError(`"${basename(operation.from)}" is no longer where LoomTV put it, so nothing was changed.`);
  if (now.kind !== kind) throw new OrganizeError(`"${basename(operation.from)}" is not a regular ${kind}, so nothing was renamed.`);
  operation.mark = now;
  return true;
}

// Reach the drive before the journal is cleared, in case the power goes.
function flush(operations) {
  for (const folder of new Set(operations.flatMap(({ from, to }) => [from, to]).filter(Boolean).map(dirname))) {
    try {
      const descriptor = openSync(folder, 'r');
      try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
    } catch { /* The folder moved in this batch, or the drive cannot sync folders. */ }
  }
}

function isEmpty(folder) {
  try { return readdirSync(folder).length === 0; } catch { return false; }
}

function emptied(operations) {
  const map = createPathMapper(operations.filter(isMove));
  const folders = operations.filter(operation => isFile(operation) && dirname(operation.from) !== dirname(operation.to))
    .map(operation => map(dirname(operation.from)));
  return [...new Set(folders)].sort((a, b) => b.length - a.length);
}

// What the app must do to every path it stores.
function delivery(operations, foldersFirst) {
  const pick = test => operations.filter(test).map(({ from, to }) => ({ from, to }));
  return { folders_first: foldersFirst, files: pick(isFile), folders: pick(operation => operation.role === 'folder') };
}

const depth = path => path.split(sep).length;

export function applyEntries(db, { entries, roots, keep, automatic = false, options }) {
  // Folders a move needs come first, parents before children.
  const missing = new Set();
  for (const entry of entries) {
    if (!entry.createFolder) continue;
    let folder = entry.createFolder;
    while (!fingerprint(folder)) {
      assertInside(folder, roots);
      missing.add(folder);
      folder = dirname(folder);
    }
  }
  const files = entries.filter(entry => entry.kind === 'file');
  const operations = [
    ...[...missing].sort((a, b) => depth(a) - depth(b)).map(to => ({ role: 'mkdir', from: '', to })),
    ...files.flatMap(entry => [
      ...entry.sidecars.map(({ from, to }) => ({ role: 'sidecar', from, to })),
      { role: 'video', from: entry.from, to: entry.to },
    ]),
    ...entries.filter(entry => entry.kind === 'folder').sort((a, b) => depth(b.from) - depth(a.from))
      .map(({ from, to }) => ({ role: 'folder', from, to })),
  ];
  const id = randomUUID();
  const renamed = files.length;
  execute(db, { operations, roots, keep, options, finish: done => {
    db.prepare('INSERT INTO batches VALUES (?, ?, 0, ?, ?, ?)').run(id, Date.now(), automatic ? 1 : 0, renamed, JSON.stringify(done));
  } });
  return { batch: id, renamed, folders: entries.length - files.length };
}

export function undoBatch(db, { batch: id, roots, options }) {
  const row = db.prepare('SELECT * FROM batches WHERE id=?').get(id);
  if (!row) throw new OrganizeError('That rename could not be found.');
  if (row.undone_at) throw new OrganizeError('That rename was already undone.');
  const made = JSON.parse(row.operations_json);
  const finalPath = createPathMapper(made.filter(isMove));
  const results = made.filter(isMove).map(operation => finalPath(operation.to));
  const later = db.prepare('SELECT operations_json FROM batches WHERE undone_at=0 AND id!=? AND rowid>(SELECT rowid FROM batches WHERE id=?)').all(id, id);
  const touched = later.flatMap(batch => JSON.parse(batch.operations_json)).filter(isMove);
  if (touched.some(operation => results.some(path => within(path, operation.from) || within(operation.from, path)))) {
    throw new OrganizeError('A later rename changed these files again. Undo that one first.');
  }
  const operations = [...made].reverse().map(operation => {
    if (operation.role === 'mkdir') return { role: 'rmdir', from: operation.to, to: '' };
    if (operation.role === 'rmdir') return { role: 'mkdir', from: '', to: operation.from };
    return { role: operation.role, from: operation.to, to: operation.from, mark: operation.mark };
  });
  let restored = 0;
  execute(db, { operations, roots, undo: true, options, finish: done => {
    restored = done.filter(operation => operation.role === 'video').length;
    if (!done.some(isMove)) throw new OrganizeError('These files have moved or been deleted since, so there is nothing to put back.');
    db.prepare('UPDATE batches SET undone_at=? WHERE id=?').run(Date.now(), id);
    // The same match must not rename these again.
    const lock = db.prepare('INSERT OR REPLACE INTO locks VALUES (?, ?)');
    for (const { role, from, to } of made) if (role === 'video' || role === 'folder') lock.run(from, basename(to).toLowerCase());
  } });
  return { restored, missing: operations.filter(operation => operation.missing && operation.role === 'video').length };
}

export const isLocked = (db, path, name) =>
  Boolean(db.prepare('SELECT 1 FROM locks WHERE file_path=? AND rejected_name=?').get(path, name.toLowerCase()));

export function sameDrive(left, right) {
  const nearest = path => {
    for (let current = resolve(path); ; current = dirname(current)) {
      try { return statSync(current).dev; } catch { if (dirname(current) === current) return null; }
    }
  };
  const drive = nearest(left);
  return drive !== null && drive === nearest(right);
}

// Only batches inside the open library folders, so one profile never sees another's files.
export function renameHistory(db, roots, limit = 20) {
  const rows = [];
  for (const row of db.prepare('SELECT * FROM batches ORDER BY created_at DESC, rowid DESC').iterate()) {
    const operations = JSON.parse(row.operations_json);
    if (!operations.every(({ from, to }) => roots.some(root => within(to || from, root)))) continue;
    rows.push({ row, operations });
    if (rows.length === limit) break;
  }
  return rows.map(({ row, operations }) => {
    const videos = operations.filter(operation => operation.role === 'video');
    return {
      id: row.id, created: Math.floor(row.created_at / 1000), when: new Date(row.created_at).toLocaleString(), undone: row.undone_at > 0, automatic: row.automatic > 0,
      files: videos.length, folders: operations.filter(operation => operation.role === 'folder').length,
      names: (videos.length ? videos : operations.filter(isMove)).slice(0, 50).map(({ from, to }) => ({ from: basename(from), to: basename(to) })),
    };
  });
}

export function pendingDeliveries(db, seen) {
  db.prepare('DELETE FROM deliveries WHERE id<=?').run(seen);
  return db.prepare('SELECT id, moves_json FROM deliveries ORDER BY id').all().map(row => ({ id: row.id, ...JSON.parse(row.moves_json) }));
}
