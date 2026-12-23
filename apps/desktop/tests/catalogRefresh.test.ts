import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import * as ts from 'typescript';
import { createConditionalLibraryIndex } from '../src/main/libraryIndexFingerprint.ts';
import { libraryFolderStatusesFor, mergeLibraryFolderStatuses } from '../src/main/libraryFolders.ts';
import type { LibraryData, LibraryFolderStatus } from '../src/main/appContracts.ts';
import type { LibraryIndexPayload, LibraryIndexUnchanged } from '../src/shared/desktopProtocol.ts';

// Exercise the real IPC reader, loadLibrary and idle eviction without starting Electron.
const main = fs.readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
const source = main.slice(main.indexOf('let cachedVideoRevision'), main.indexOf('function getRendererCatalogIdentity'))
  + main.slice(main.indexOf('function releaseInactiveLibrarySnapshot'), main.indexOf('const idleMemoryTrimmer'));
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

test('local catalog polling preserves the idle clock and rebuilds for its projection inputs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-refresh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const folder = path.join(dir, 'Movies');
  const poster = path.join(dir, 'poster.jpg');
  fs.mkdirSync(folder);
  let now = 100;
  let dbRevision = 'initial';
  let profileId = 'owner';
  let selectionRevision = 1;
  let maximumAge = 18;
  let port = 3847;
  let artworkSecret = 'one';
  let resourceEvictions = 0;
  let builds = 0;
  let loads = 0;
  let lastPlayed: number | undefined;
  const detailReads: string[] = [];
  const groups = { movies: [folder], tvShows: [], anime: [], others: [] };
  const recorded: LibraryFolderStatus[] = [];
  const host = vm.createContext({
    cachedLibrary: null, trimmedFolderStatuses: undefined, libraryLastReadAt: 0, libraryMutationVersion: 1,
    Date: { now: () => now }, activeScans: new Set(), IDLE_TRIM_AFTER_SECONDS: 1,
    isPlaybackActivityActive: () => false, hasNativePlaybackSession: () => false, isMediaSessionPlaying: () => false,
    getVideoDatabaseRevision: () => dbRevision, getDesktopActiveProfileState: () => ({ profileId, selectionRevision }),
    getCatalogProfilePolicy: () => ({ maximumAge }), getMediaServerPort: () => port, LOCAL_ACCESS_TOKEN: 'local',
    getLanHmacSecret: () => artworkSecret, getResourceEvictionVersion: () => resourceEvictions, createConditionalLibraryIndex,
    advanceLibraryMutationVersion: () => { host.libraryMutationVersion++; },
    getDesktopActiveProfileId: () => profileId,
    resolveCanonicalVideoId: (id: string) => id === 'alias' ? 'film' : null,
    loadLibraryItemFromDatabase: (id: string) => {
      detailReads.push(id);
      return id === 'film' ? { id } : null;
    },
    filterLibraryItemForProfile: (item: { id: string }) => maximumAge < 13 ? null : item,
    projectLibraryItemForRenderer: (item: { id: string }, revision: number) => ({ item, revision }),
    loadLibraryUncached: () => {
      loads++;
      return { movies: [{ id: 'film', lastPlayed }], libraryFolderGroups: groups };
    },
    filterLibraryForProfile: (data: LibraryData) => maximumAge < 13 ? { ...data, movies: [] } : data,
    projectLibraryIndexForRenderer: (data: LibraryData, revision: number, exists: (file: string) => boolean) => {
      builds++;
      return {
        catalogVersion: 1, revision, movies: data.movies, tvShows: [], animeShows: [],
        libraryFolderGroups: groups, libraryFolders: [folder],
        libraryFolderStatuses: mergeLibraryFolderStatuses(libraryFolderStatusesFor(groups), data.libraryFolderStatuses),
        others: exists(poster) ? [{ id: 'artwork' }] : [],
      };
    },
  });
  vm.runInContext(js, host);
  const read = host.compactLibraryIndexIfChanged as (known?: string) => LibraryIndexPayload | LibraryIndexUnchanged;
  let known: string | undefined;
  function rebuild(unchanged = false) {
    const before = builds;
    const response = read(known);
    assert.equal(builds, before + 1);
    assert.equal('unchanged' in response, unchanged);
    known = response.fingerprint;
    assert.ok(known);
    return response;
  }
  rebuild();
  now += 1100;
  assert.ok('unchanged' in read(known));
  assert.equal(host.libraryLastReadAt, 100);
  host.releaseInactiveLibrarySnapshot();
  assert.equal(host.cachedLibrary, null);
  assert.ok('unchanged' in read(known));
  assert.equal(host.libraryLastReadAt, 100);
  assert.equal(builds, 1);
  assert.equal(loads, 1);

  assert.equal(host.compactLibraryItemForRenderer('alias').item.id, 'film');
  assert.deepEqual(detailReads, ['alias', 'film']);
  maximumAge = 10;
  assert.equal(host.compactLibraryItemForRenderer('film'), null);
  maximumAge = 18;
  assert.equal(host.cachedLibrary, null);
  assert.equal(loads, 1);

  dbRevision = 'unrelated update';
  rebuild(); // An external write advances the revision even after idle eviction.
  host.libraryMutationVersion++;
  rebuild();
  profileId = 'child';
  rebuild();
  selectionRevision++;
  rebuild();
  maximumAge = 12;
  const restricted = rebuild();
  assert.ok(!('unchanged' in restricted) && restricted.movies.length === 0);
  maximumAge = 18;
  rebuild();
  fs.rmdirSync(folder);
  rebuild();
  fs.mkdirSync(folder);
  rebuild();
  lastPlayed = 42;
  dbRevision = 'last_played write';
  const played = rebuild();
  assert.ok(!('unchanged' in played) && played.movies[0].lastPlayed === 42);
  fs.writeFileSync(poster, '');
  rebuild();
  resourceEvictions++;
  rebuild(true);
  port++;
  rebuild(true);
  host.LOCAL_ACCESS_TOKEN = 'rotated';
  rebuild(true);
  artworkSecret = 'two';
  rebuild(true);
  recorded.push({ ...libraryFolderStatusesFor(groups)[0], state: 'degraded', message: 'Scan interrupted' });
  host.cachedLibrary.libraryFolderStatuses = recorded;
  vm.runInContext('conditionalLibraryIndex.invalidate()', host); // Scanner publishes a checkpoint.
  rebuild();
  now += 1100;
  host.releaseInactiveLibrarySnapshot();
  assert.ok('unchanged' in read(known));
  fs.rmdirSync(folder);
  rebuild();
  fs.mkdirSync(folder);
  const restored = rebuild();
  assert.ok(!('unchanged' in restored) && restored.libraryFolderStatuses?.[0].message === 'Scan interrupted');
  known = undefined; // New renderer, same main process.
  rebuild();
});
