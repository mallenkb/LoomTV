import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createDesktopIndexReader, libraryIndexIfChanged } from '../src/main/libraryIndexFingerprint.ts';
import type { LibraryIndexPayload } from '../src/shared/desktopProtocol';

const index = (lastPlayed?: number, checkedAt = 1, status = 'online'): LibraryIndexPayload => ({
  catalogVersion: 1,
  revision: 7,
  movies: [{ id: 'm1', title: 'Movie', type: 'movie', lastPlayed } as LibraryIndexPayload['movies'][number]],
  tvShows: [],
  animeShows: [],
  libraryFolderStatuses: [{ path: '/media', status, checkedAt } as never],
});

test('an unchanged index is answered with its fingerprint only', () => {
  const first = libraryIndexIfChanged(index(), 'p1:0');
  assert.ok(!('unchanged' in first));
  assert.match(first.fingerprint ?? '', /^[0-9a-f]{32}$/);
  assert.deepEqual(libraryIndexIfChanged(index(), 'p1:0', first.fingerprint), { catalogVersion: 1, unchanged: true, fingerprint: first.fingerprint });
});

test('changes outside the revision number still send the full index', () => {
  const first = libraryIndexIfChanged(index(), 'p1:0');
  const played = libraryIndexIfChanged(index(1_700_000_000_000), 'p1:0', first.fingerprint);
  assert.ok(!('unchanged' in played), 'lastPlayed changed with the same revision');
  const otherProfile = libraryIndexIfChanged(index(), 'p2:0', first.fingerprint);
  assert.ok(!('unchanged' in otherProfile), 'a different profile scope never matches');
});

test('the folder check time alone does not count as a change', () => {
  const first = libraryIndexIfChanged(index(undefined, 1), 'p1:0');
  assert.ok('unchanged' in libraryIndexIfChanged(index(undefined, 2), 'p1:0', first.fingerprint));
  assert.ok(!('unchanged' in libraryIndexIfChanged(index(undefined, 2, 'offline'), 'p1:0', first.fingerprint)));
});

test('freshness checks skip projection, notice a lost mount and recheck profile changes during I/O', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-refresh-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const groups = { movies: [root], tvShows: [], anime: [], others: [] };
  let profile = 'owner';
  let stamp = 'v1';
  let projections = 0;
  const read = createDesktopIndexReader(() => ({
    scope: profile, stamp,
    prepare: () => ({
      groups,
      project(live) {
        projections++;
        return { ...index(), libraryFolderGroups: groups, libraryFolderStatuses: live };
      },
    }),
  }));
  const initial = await read();
  assert.ok('unchanged' in await read(initial.fingerprint));
  assert.equal(projections, 1);
  await fs.rmdir(root);
  const offline = await read(initial.fingerprint);
  assert.ok(!('unchanged' in offline));
  assert.equal(offline.libraryFolderStatuses?.[0].state, 'unavailable');
  const pending = read(offline.fingerprint);
  profile = 'child';
  const switched = await pending;
  assert.ok(!('unchanged' in switched));
  assert.notEqual(switched.fingerprint, offline.fingerprint);
  stamp = 'v2';
  await read(switched.fingerprint);
  assert.equal(projections, 4);
});

test('a refresh sends only changed blocks and never reuses a different profile or unknown base', async () => {
  const groups = { movies: [], tvShows: [], anime: [], others: [] };
  const movies = Array.from({ length: 1024 }, (_, i) => ({ ...index().movies[0], id: String(i) }));
  let scope = 'p1';
  let revision = 0;
  const read = createDesktopIndexReader(() => ({
    scope, stamp: String(revision),
    prepare: () => ({ groups, project: () => ({ ...index(), movies, revision }) }),
  }));
  const initial = await read();
  assert.ok('movies' in initial);
  movies[505] = { ...movies[505], title: 'Edited' };
  revision++;
  const edit = await read(initial.fingerprint);
  assert.ok('changes' in edit);
  assert.equal(edit.baseFingerprint, initial.fingerprint);
  assert.deepEqual(edit.changes.movies.blocks, [{ offset: 256, cards: movies.slice(256, 512) }]);
  assert.ok('unchanged' in await read(edit.fingerprint));
  movies.length = 768;
  revision++;
  const smaller = await read(edit.fingerprint);
  assert.ok('changes' in smaller);
  assert.deepEqual(smaller.changes.movies, { length: 768, blocks: [] });
  assert.ok('movies' in await read(initial.fingerprint));
  scope = 'p2';
  assert.ok('movies' in await read(smaller.fingerprint));
});
