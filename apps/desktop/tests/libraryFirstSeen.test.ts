import assert from 'node:assert/strict';
import test from 'node:test';
import BetterSqlite3 from 'better-sqlite3';
import { migrateDatabase } from '../src/main/databaseMigrations.ts';
import { episodeSeenKeys, lookupFirstSeen, recordFirstSeen, titleSeenKeys } from '../src/main/libraryFirstSeen.ts';
import type { MediaItem } from '../src/main/metadata/types.ts';

test('first-seen dates read each file once during backfill and skip disk on later reads and scans', (t) => {
  const db = new BetterSqlite3(':memory:');
  t.after(() => { db.close(); });
  migrateDatabase(db);
  const movie: MediaItem = {
    id: 'movie', type: 'movie', title: 'Film', year: 2026, filePath: '/film',
    poster: '', backdrop: '', summary: '', rating: 0, genres: [], cast: [],
  };
  const show: MediaItem = {
    ...movie, id: 'show', type: 'tv', title: 'Series', filePath: '/series',
    episodeFiles: [
      { season: 1, episode: 1, filePath: '/first' },
      { season: 1, episode: 2, filePath: '/second' },
    ],
  };
  const dates = new Map([['/film', 10], ['/first', 30], ['/second', 20]]);
  const reads: string[] = [];
  const initial = recordFirstSeen(db, [movie, show], {
    now: 100,
    fileTime(path) { reads.push(path); return dates.get(path) ?? null; },
  });
  assert.deepEqual(reads.sort(), [...dates.keys()].sort());
  assert.equal(lookupFirstSeen(initial, titleSeenKeys(movie))?.at, 10);
  assert.equal(lookupFirstSeen(initial, titleSeenKeys(show))?.at, 20);
  assert.equal(lookupFirstSeen(initial, episodeSeenKeys(show, 1, 1))?.at, 30);
  assert.equal(lookupFirstSeen(initial, episodeSeenKeys(show, 1, 2))?.at, 20);

  const options = { now: 200, fileTime: () => assert.fail('unexpected file timestamp read') };
  assert.deepEqual(recordFirstSeen(db, [show], options), initial);
  const scanned = recordFirstSeen(db, [show], { ...options, reconcilePresence: true });
  assert.equal(lookupFirstSeen(scanned, titleSeenKeys(movie)), null);
  const restored = recordFirstSeen(db, [movie, show], options);
  assert.equal(lookupFirstSeen(restored, titleSeenKeys(movie))?.at, 200);
});
