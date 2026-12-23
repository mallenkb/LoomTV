import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { cpus, release, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import BetterSqlite3 from 'better-sqlite3';
import type { LibraryIndexUpdate } from '../src/shared/desktopProtocol.ts';
import type { LibraryData, LibraryFolderStatus } from '../src/main/appContracts.ts';
import { loadLibrary, readLibraryItems } from '../src/main/databaseLibraryRepository.ts';
import { flattenLibraryFolders, libraryFolderStatusesFor, normalizeLibraryFolderGroups } from '../src/main/libraryFolders.ts';
import { createDesktopIndexReader, libraryIndexIfChanged } from '../src/main/libraryIndexFingerprint.ts';
import { createLibraryDeliveryProjections } from '../src/main/libraryProjections.ts';

const [mode, dbFile] = process.argv.slice(2);
const mib = 1024 ** 2;

async function measure(filename: string, optimized: boolean) {
  const db = new BetterSqlite3(filename, { readonly: true });
  const collectGarbage = global.gc;
  assert.ok(collectGarbage, 'Run the benchmark worker with --expose-gc');
  // The fixture measures catalog projection and SQLite hydration. Artwork URLs
  // are deterministic stand-ins. Electron, the GPU and network I/O are excluded.
  const projections = createLibraryDeliveryProjections({
    artworkDeliveryUrl: source => source || '', artworkDeliveryUrls: sources => sources || [],
    remoteArtworkDeliveryUrl: source => source || '',
    getRemoteThumbnailUrl: () => '', progressKeyFor: file => file, signedStreamUrlForRemote: () => '',
    localMetadataWithTracks: (_file, metadata) => metadata,
    subtitleRecordsForLocalNetwork: rows => rows, subtitleRecordsForRenderer: rows => rows,
    flattenLibraryFolders, libraryFolderStatusesFor, normalizeLibraryFolderGroups,
  });
  // Run the two real IPC handlers and the real idle-eviction decision without
  // starting Electron. Both variants use identical synthetic data and policy.
  const src = 'apps/desktop/src/main.ts';
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  const main = optimized ? readFileSync(path.join(repo, src), 'utf8')
    : execFileSync('git', ['show', '2fad853f:' + src], { cwd: repo, encoding: 'utf8' });
  const section = (from: string, until: string) => {
    const start = main.indexOf(from);
    const end = main.indexOf(until, start);
    assert.ok(start >= 0 && end > start);
    return main.slice(start, end);
  };
  const handlers = section('let cachedVideoRevision', 'function getRendererCatalogIdentity')
    + section('function releaseInactiveLibrarySnapshot', 'const idleMemoryTrimmer');
  const js = ts.transpileModule(handlers, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let now = 1;
  let builds = 0;
  const host = vm.createContext({
    Date: { now: () => now }, cachedLibrary: null, trimmedFolderStatuses: undefined, libraryLastReadAt: 0,
    libraryMutationVersion: 1, activeScans: new Set(), IDLE_TRIM_AFTER_SECONDS: 300,
    isPlaybackActivityActive: () => false, hasNativePlaybackSession: () => false, isMediaSessionPlaying: () => false,
    loadLibraryUncached: () => {
      const data = loadLibrary(db, new Map());
      assert.ok(data);
      return data;
    },
    getDesktopActiveProfileState: () => ({ profileId: 'owner', selectionRevision: 1 }),
    getDesktopActiveProfileId: () => 'owner', desktopCatalogWriteStamp: () => 'fixture',
    getVideoDatabaseRevision: () => 'fixture', resourceEvictionCount: () => 0,
    getMediaServerPort: () => 3847, LOCAL_ACCESS_TOKEN: 'fixture', getLanHmacSecret: () => 'fixture',
    resolveCanonicalVideoId: () => null,
    loadLibraryItemFromDatabase: (id: string) => readLibraryItems(db, new Map(), id).tvShows[0],
    filterLibraryForProfile: (data: LibraryData) => data,
    filterLibraryItemForProfile: (item: unknown) => item,
    projectLibraryItemForRenderer: projections.libraryItemForRenderer,
    libraryIndexIfChanged, createDesktopIndexReader, normalizeLibraryFolderGroups,
    projectLibraryIndexForRenderer: (data: LibraryData, revision: number, live?: LibraryFolderStatus[], imageExists?: (file: string) => boolean) => {
      builds++;
      return projections.libraryIndexForRenderer(data, revision, live, imageExists);
    },
  });
  vm.runInContext(js, host);
  const refresh = vm.runInContext('compactLibraryIndexIfChanged', host) as (known?: string) => LibraryIndexUpdate | Promise<LibraryIndexUpdate>;
  async function firstRead() {
    const response = await refresh();
    assert.ok(!('unchanged' in response) && !('changes' in response));
    const { fingerprint, ...payload } = response;
    assert.ok(fingerprint);
    // Use the reader's own cache key for polling. Compare the two projections
    // under one scope because the two revisions encode profile identity differently.
    return { known: fingerprint, initial: libraryIndexIfChanged(payload, 'owner:1').fingerprint };
  }
  const { known, initial } = await firstRead();
  const warmBuilds = builds;
  const start = performance.now();
  for (let poll = 1; poll <= 12; poll++) {
    now += 30_000;
    assert.ok('unchanged' in await refresh(known));
    if (poll % 2 === 0) host.releaseInactiveLibrarySnapshot();
  }
  const meanPollMs = (performance.now() - start) / 12;
  assert.equal(host.cachedLibrary === null, optimized);
  collectGarbage();
  const warmHeapMiB = process.memoryUsage().heapUsed / mib;
  now += 360_000;
  host.releaseInactiveLibrarySnapshot();
  assert.equal(host.cachedLibrary, null);
  collectGarbage();
  const beforeDetail = process.memoryUsage().heapUsed;
  const detailStart = performance.now();
  const detail = host.compactLibraryItemForRenderer('show-100');
  assert.equal(detail.item.episodeFiles.length, 20);
  const detailMs = performance.now() - detailStart;
  collectGarbage();
  const detailHeapMiB = (process.memoryUsage().heapUsed - beforeDetail) / mib;
  assert.equal(host.cachedLibrary === null, optimized);
  db.close();
  return { initial, pollBuilds: builds - warmBuilds, meanPollMs, warmHeapMiB, detailMs, detailHeapMiB };
}

if (mode === 'before' || mode === 'after') {
  console.log(JSON.stringify(await measure(dbFile, mode === 'after')));
} else {
  const dir = mkdtempSync(path.join(tmpdir(), 'loom-catalog-poll-'));
  const fixture = path.join(dir, 'fixture.sqlite');
  const script = fileURLToPath(import.meta.url);
  const nodeArgs = ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--expose-gc'];
  try {
    execFileSync(process.execPath, [...nodeArgs, path.join(path.dirname(script), 'benchmark-library-load.ts'), 'fixture', fixture]);
    const runs: Array<Awaited<ReturnType<typeof measure>> & { variant: string }> = [];
    for (const variant of ['before', 'after', 'after', 'before', 'before', 'after']) {
      const data = execFileSync(process.execPath, [...nodeArgs, script, variant, fixture], { encoding: 'utf8' });
      runs.push({ variant, ...JSON.parse(data) });
    }
    assert.equal(new Set(runs.map(run => run.initial)).size, 1);
    console.log(JSON.stringify({
      baseline: '2fad853fecd6dffb51a9fb5900aa17aae425f56b',
      platform: process.platform, arch: process.arch, kernel: release(), cpu: cpus()[0].model,
      node: process.version,
      fixture: { movies: 10_000, shows: 2_000, episodes: 40_000, elapsedSecondsPerPoll: 30, pollsPerRun: 12 },
      method: 'Three interleaved fresh Node processes per variant. Real desktop IPC functions and idle decision, synthetic clock, SQLite fixture, unrestricted policy stub and fixture artwork URLs. Heap measured after garbage collection. No Electron UI, NAS or playback.',
      runs,
    }, null, 2));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
