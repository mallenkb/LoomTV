import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createCanonicalStateStore } from '../src/canonical-state-store.js';
import { createHeadlessClientState } from '../src/client-state.js';

const owner = { id: 'owner-1', name: 'Owner', salt: 'salt', hash: 'hash', createdAt: 1 };
const roots = [{ id: 'root-a', path: '/media/a', kind: 'movies', createdAt: 1 }];
const catalog = ['movie-1', 'movie-2'].map((id) => ({
  id, rootId: 'root-a', path: `/media/a/${id}.mkv`, relativePath: `${id}.mkv`, type: 'movie', kind: 'movie',
  title: id, extension: 'mkv', sizeBytes: 10, modifiedAtMs: 10, available: true, indexedAt: 10,
}));

async function openStore(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-catalog-revision-'));
  const store = createCanonicalStateStore({ dataDir });
  await store.start();
  t.after(async () => { await store.stop(); await fs.rm(dataDir, { recursive: true, force: true }); });
  store.replaceAdminState({ owner, roots, catalog });
  const client = createHeadlessClientState({ store });
  const profile = await client.createProfile({ name: 'Viewer' }, owner.id);
  return { store, client, profile };
}

/** Record which client tables a write touches. */
function watchTables(t, store, tables) {
  const database = new DatabaseSync(store.databasePath);
  t.after(() => database.close());
  database.exec('CREATE TABLE write_probe(name TEXT)');
  for (const table of tables) for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
    database.exec(`CREATE TRIGGER probe_${table}_${event} AFTER ${event} ON ${table} BEGIN INSERT INTO write_probe VALUES('${table}'); END`);
  }
  return () => {
    const names = database.prepare('SELECT DISTINCT name FROM write_probe ORDER BY name').all().map((row) => row.name);
    database.exec('DELETE FROM write_probe');
    return names;
  };
}

test('viewing activity keeps the catalog revision and catalog writes change it', async (t) => {
  const { store, client, profile } = await openStore(t);
  const initial = store.catalogRevision();
  await client.saveProgress(profile.id, 'movie-1', { position: 30, duration: 600 }, owner.id);
  await client.saveTrackPreferences(profile.id, 'movie-1', { audio: { enabled: true, language: 'eng' } }, owner.id);
  await client.saveProfilePreferences(profile.id, { themeMode: 'light' }, owner.id);
  store.appendOperationalLog({ timestamp: Date.now(), level: 'info', message: 'viewed' });
  assert.equal(store.catalogRevision(), initial);

  store.replaceAdminState({ ...store.readAdminState(), users: [] });
  assert.notEqual(store.catalogRevision(), initial);
});

test('a failed viewing write does not keep the cached catalog', async (t) => {
  const { store } = await openStore(t);
  const initial = store.catalogRevision();
  assert.throws(() => store.mutateClientState((state) => {
    state.progress.push({ profileId: 'missing-profile', mediaId: 'movie-1', positionSeconds: 1, durationSeconds: 2, watched: false, updatedAt: 1 });
  }));
  assert.notEqual(store.catalogRevision(), initial);
  assert.deepEqual(store.readClientState({ complete: true }).progress, []);
});

test('a client change rewrites only the tables it used', async (t) => {
  const { store, client, profile } = await openStore(t);
  await client.saveProgress(profile.id, 'movie-1', { position: 30, duration: 600 }, owner.id);
  await client.saveProfilePreferences(profile.id, { themeMode: 'light' }, owner.id);
  const before = store.readClientState({ complete: true });
  const written = watchTables(t, store, ['watch_progress', 'watch_history', 'profile_preferences', 'profile_restrictions', 'track_preferences']);
  await client.saveTrackPreferences(profile.id, 'movie-1', { audio: { enabled: true, language: 'eng' } }, owner.id);
  assert.deepEqual(written(), ['track_preferences']);
  const after = store.readClientState({ complete: true });
  assert.deepEqual({ ...after, trackPreferences: [] }, { ...before, trackPreferences: [] });
  assert.equal(after.trackPreferences.length, 1);
});

test('one resume position is read without loading the progress table', async (t) => {
  const { client, profile } = await openStore(t);
  await client.saveProgress(profile.id, 'movie-1', { position: 30, duration: 600 }, owner.id);
  const saved = await client.getProgress(profile.id, 'movie-1', owner.id);
  assert.deepEqual({ ...saved, updatedAt: 0 }, { position: 30, duration: 600, watched: false, updatedAt: 0 });
  assert.equal(await client.getProgress(profile.id, 'movie-2', owner.id), null);
  await assert.rejects(client.getProgress(profile.id, 'movie-1', 'someone-else'));
});

test('an account save can leave the catalog and roots alone', async (t) => {
  const { store } = await openStore(t);
  const written = watchTables(t, store, ['catalog_items', 'media_sources', 'library_roots', 'account_sessions']);
  const state = store.readAdminState();
  const session = { id: 's1', tokenHash: 'hash', userId: owner.id, deviceId: null, createdAt: 1, lastSeenAt: 1, idleExpiresAt: 9e15, absoluteExpiresAt: 9e15, expiresAt: 9e15 };
  store.replaceAdminState({ ...state, sessions: [session] }, { catalogUnchanged: true });
  assert.deepEqual(written(), ['account_sessions']);
  assert.deepEqual(store.readAdminState().catalog, state.catalog);
  assert.equal(store.readAdminState().sessions.length, 1);
});

test('without desktop catalog triggers every external commit discards the cache', async (t) => {
  const { store, profile } = await openStore(t);
  const initial = store.catalogRevision();
  const external = new DatabaseSync(store.databasePath);
  t.after(() => external.close());
  external.prepare('INSERT INTO watch_progress(profile_id,media_id,position_seconds,duration_seconds,watched,updated_at) VALUES(?,?,1,2,0,1)').run(profile.id, 'movie-1');
  assert.notEqual(store.catalogRevision(), initial);
});
