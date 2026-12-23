import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCanonicalStateStore } from '../../server/src/canonical-state-store.js';
import { openDesktopServerDatabase } from '../src/main/canonicalServerHost.ts';
import { canonicalVideoConnection, openConsolidatedVideoDatabase } from '../src/main/consolidatedVideoDatabase.ts';
import { saveProgress } from '../src/main/databasePlaybackRepository.ts';
import { getOwnerProfile, saveProfileRestrictions } from '../src/main/databaseProfilesRepository.ts';

const movie = {
  id: 'movie-1', rootId: 'root-a', path: '/media/a/one.mkv', relativePath: 'one.mkv', type: 'movie', kind: 'movie' as const,
  title: 'One', extension: 'mkv', sizeBytes: 10, modifiedAtMs: 10, available: true, indexedAt: 10,
};

async function shared(context: { after: (cleanup: () => Promise<void>) => void }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'loomtv-shared-revision-'));
  const desktop = openConsolidatedVideoDatabase(directory);
  const store = createCanonicalStateStore({ dataDir: directory, openDatabase: openDesktopServerDatabase });
  await store.start();
  context.after(async () => { await store.stop(); desktop.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const admin = store.readAdminState();
  store.replaceAdminState({ ...admin, roots: [{ id: 'root-a', path: '/media/a', kind: 'movies', createdAt: 1 }], catalog: [movie] });
  return { desktop, raw: canonicalVideoConnection(desktop), store };
}

test('desktop progress keeps the server catalog, and a pending admin save still succeeds', async (context) => {
  const { desktop, store } = await shared(context);
  const state = store.readAdminState();
  const initial = store.catalogRevision();
  saveProgress(desktop, getOwnerProfile(desktop).id, movie.path, 30, 600);
  assert.equal(store.catalogRevision(), initial);
  assert.equal(store.readClientState().progress.length, 1);
  store.replaceAdminState(state, { catalogUnchanged: true });
});

test('desktop catalog, folder, account and permission changes discard the server catalog', async (context) => {
  const { desktop, raw, store } = await shared(context);
  const changes: Array<[string, () => void]> = [
    ['title', () => { raw.prepare("UPDATE catalog_items SET title='Renamed' WHERE id='movie-1'").run(); }],
    ['source', () => { raw.prepare("UPDATE media_sources SET state='offline'").run(); }],
    ['folder', () => { raw.prepare("UPDATE library_roots SET state='offline'").run(); }],
    ['account', () => { raw.prepare('UPDATE accounts SET disabled=1-disabled').run(); }],
    ['folder access', () => { raw.prepare('INSERT INTO profile_path_grants(profile_id,folder_path) VALUES(?,?)').run(getOwnerProfile(desktop).id, '/media/a'); }],
    ['restrictions', () => { saveProfileRestrictions(desktop, getOwnerProfile(desktop).id, { country: 'US', maximumAge: 12, allowedFolders: [] }); }],
  ];
  for (const [name, change] of changes) {
    const stale = store.readAdminState();
    const before = store.catalogRevision();
    change();
    assert.notEqual(store.catalogRevision(), before, name);
    assert.throws(() => store.replaceAdminState(stale), { code: 'canonical_state_changed' }, name);
  }
  assert.equal((store.readAdminState() as { catalog: Array<{ title: string }> }).catalog[0].title, 'Renamed');
});

test('writes from both connections between checks discard the server catalog', async (context) => {
  const { desktop, raw, store } = await shared(context);
  const stale = store.readAdminState();
  raw.prepare("UPDATE catalog_items SET title='Desktop' WHERE id='movie-1'").run();
  store.updateScanState({ state: 'idle' });
  assert.throws(() => store.replaceAdminState(stale), { code: 'canonical_state_changed' });
  const before = store.catalogRevision();
  raw.prepare("UPDATE catalog_items SET title='Again' WHERE id='movie-1'").run();
  store.appendOperationalLog({ timestamp: Date.now(), level: 'info', message: 'between' });
  saveProgress(desktop, getOwnerProfile(desktop).id, movie.path, 40, 600);
  assert.notEqual(store.catalogRevision(), before);
});
