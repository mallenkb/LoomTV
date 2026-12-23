import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { measureStorage } from '../src/main/storageUsage.ts';

test('storage accounting excludes unrelated media and never traverses linked directories', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-storage-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const artwork = path.join(root, 'artwork-cache');
  const media = path.join(root, 'library');
  await fs.mkdir(artwork);
  await fs.mkdir(media);
  await fs.writeFile(path.join(artwork, 'poster'), '123');
  await fs.writeFile(path.join(media, 'video'), '456789');
  await fs.symlink(media, path.join(artwork, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await fs.writeFile(path.join(root, 'loomtv-canonical.sqlite-wal'), '12');
  for (const [folder, contents] of [['Library snapshots', '1234'], ['library-cleanup', '12345']]) {
    await fs.mkdir(path.join(root, folder));
    await fs.writeFile(path.join(root, folder, 'file'), contents);
  }
  assert.deepEqual(await measureStorage(root), {
    artwork: 3, previews: 0, browser: 0, backups: 0, snapshots: 4, archives: 5, database: 2,
  });
});
