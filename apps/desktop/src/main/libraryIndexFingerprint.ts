import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { checkingFolders, refreshFolderStatuses } from './libraryFolders.ts';
import type { LibraryFolderGroups, LibraryFolderStatus } from './appContracts.ts';
import type { LibraryCard, LibraryIndexDelta, LibraryIndexPayload, LibraryIndexUpdate } from '../shared/desktopProtocol';

const BLOCK_SIZE = 256;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);

// Bound the temporary JSON string even on libraries with tens of thousands of
// titles. Keep only a digest per block between calls, never the cards themselves.
function blockDigests(cards: LibraryCard[]) {
  const hashes: string[] = [];
  for (let offset = 0; offset < cards.length; offset += BLOCK_SIZE) {
    hashes.push(digest(cards.slice(offset, offset + BLOCK_SIZE)));
  }
  return hashes;
}

function describeIndex(index: LibraryIndexPayload, scope: string) {
  const { movies, tvShows, animeShows, others, libraryFolderStatuses, ...metadata } = index;
  const hashes = {
    movies: blockDigests(movies), tvShows: blockDigests(tvShows), animeShows: blockDigests(animeShows),
    others: others && blockDigests(others),
  };
  // checkedAt changes on every poll. Only changes visible to the user count.
  const statuses = libraryFolderStatuses?.map(({ checkedAt: _checkedAt, ...status }) => status);
  return { hashes, fingerprint: digest([scope, metadata, statuses, hashes]) };
}

type Description = ReturnType<typeof describeIndex>;

export function libraryIndexIfChanged(
  index: LibraryIndexPayload,
  scope: string,
  known?: string,
  previous?: Description,
  { hashes, fingerprint } = describeIndex(index, scope),
): LibraryIndexUpdate {
  if (known === fingerprint) return { catalogVersion: 1, unchanged: true, fingerprint };
  const { movies, tvShows, animeShows, others: _others, ...metadata } = index;
  const count = movies.length + tvShows.length + animeShows.length;
  if (previous && known === previous.fingerprint && count >= BLOCK_SIZE * 2
    && JSON.stringify(hashes.others) === JSON.stringify(previous.hashes.others)) {
    let sent = 0;
    function changes(key: keyof LibraryIndexDelta['changes']) {
      const cards = index[key];
      const blocks: LibraryIndexDelta['changes']['movies']['blocks'] = [];
      hashes[key].forEach((hash, i) => {
        if (previous?.hashes[key][i] === hash) return;
        const offset = i * BLOCK_SIZE;
        const slice = cards.slice(offset, offset + BLOCK_SIZE);
        sent += slice.length;
        blocks.push({ offset, cards: slice });
      });
      return { length: cards.length, blocks };
    }
    const delta = { movies: changes('movies'), tvShows: changes('tvShows'), animeShows: changes('animeShows') };
    if (sent < count / 2) return { ...metadata, baseFingerprint: previous.fingerprint, fingerprint, changes: delta };
  }
  return { ...index, fingerprint };
}

function folderHealth(statuses: LibraryIndexPayload['libraryFolderStatuses']): string {
  // A degraded status is a reachable folder with a recorded scan error.
  return JSON.stringify(statuses?.map(status => status.state === 'unavailable' ? status.message : null));
}

// Check only loose files consulted by the last projection, including missing
// poster candidates. Limit filesystem concurrency on slow network volumes.
async function artworkUnchanged(files: ReadonlyMap<string, boolean>): Promise<boolean> {
  const pending = files.entries();
  let unchanged = true;
  async function inspect() {
    while (unchanged) {
      const entry = pending.next();
      if (entry.done) return;
      const [file, existed] = entry.value;
      const exists = await fs.promises.access(file).then(() => true, () => false);
      if (exists !== existed) unchanged = false;
    }
  }
  await Promise.all([inspect(), inspect()]);
  return unchanged;
}

type DesktopIndexSource = {
  scope: string;
  stamp: string;
  prepare: () => {
    groups: LibraryFolderGroups;
    project: (live: LibraryFolderStatus[], imageExists: (file: string) => boolean) => LibraryIndexPayload;
  };
};

export function createDesktopIndexReader(source: () => DesktopIndexSource) {
  // Coalesce retries while the OS is still trying to reach a mount. Retain
  // one completed response for the first refresh after a timed-out read.
  let pending: {key:string; task:Promise<LibraryFolderStatus[]>} | undefined;
  async function boundedHealth(groups: LibraryFolderGroups) {
    const key = JSON.stringify(groups);
    if (pending?.key !== key) pending = {key, task:refreshFolderStatuses(groups)};
    const probe = pending;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        probe.task, new Promise<null>(resolve => {timer = setTimeout(() => resolve(null), 160);}),
      ]);
      if (!result) return checkingFolders(groups);
      if (pending === probe) pending = undefined;
      return result;
    } catch (error) {
      if (pending === probe) pending = undefined;
      throw error;
    } finally { if (timer) clearTimeout(timer); }
  }
  let last: Description & {
    scope: string;
    stamp: string;
    groups: LibraryFolderGroups;
    health: string;
    imageFiles: Map<string, boolean>;
  } | undefined;
  return async (known?: string): Promise<LibraryIndexUpdate> => {
    const previous = last;
    let current = source();
    let prepared: ReturnType<DesktopIndexSource['prepare']> | undefined;
    let groups: LibraryFolderGroups;
    if (previous && known === previous.fingerprint
      && previous.scope === current.scope && previous.stamp === current.stamp) {
      groups = previous.groups;
    } else {
      prepared = current.prepare();
      groups = prepared.groups;
    }
    for (;;) {
      const live = await boundedHealth(groups);
      const reuse = !prepared && previous && folderHealth(live) === previous.health
        && await artworkUnchanged(previous.imageFiles);
      // A grant, profile, port or catalog can change while a share is offline.
      // Reuse the filesystem results only when the newly scoped paths match.
      const latest = source();
      if (latest.scope !== current.scope || latest.stamp !== current.stamp) {
        current = latest;
        prepared = undefined;
      } else if (reuse && previous) {
        return { catalogVersion: 1, unchanged: true, fingerprint: previous.fingerprint };
      }
      prepared ??= current.prepare();
      if (JSON.stringify(groups) !== JSON.stringify(prepared.groups)) {
        groups = prepared.groups;
        continue;
      }
      const imageFiles = new Map<string, boolean>();
      const index = prepared.project(live, (file) => {
        let exists = imageFiles.get(file);
        if (exists === undefined) {
          exists = fs.existsSync(file);
          imageFiles.set(file, exists);
        }
        return exists;
      });
      const description = describeIndex(index, current.scope);
      last = { ...description, scope: current.scope, stamp: current.stamp, groups, health: folderHealth(live), imageFiles };
      return libraryIndexIfChanged(index, current.scope, known, previous?.scope === current.scope ? previous : undefined, description);
    }
  };
}
