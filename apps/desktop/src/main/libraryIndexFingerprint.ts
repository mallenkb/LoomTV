import { createHash } from 'node:crypto';
import { libraryFolderStatusesFor } from './libraryFolders.ts';
import type { LibraryData, LibraryFolderGroups } from './appContracts.ts';
import type { LibraryIndexPayload, LibraryIndexUnchanged } from '../shared/desktopProtocol';

/**
 * The renderer refreshes its catalog every 30 seconds and on focus, and most
 * of those refreshes find nothing new. Answer with a fingerprint instead of
 * sending the whole index again. The fingerprint covers the payload itself,
 * because folder status and lastPlayed change without a mutation version,
 * plus the profile scope it was built for.
 */
export function libraryIndexIfChanged(
  index: LibraryIndexPayload,
  scope: string,
  knownFingerprint?: string,
): LibraryIndexPayload | LibraryIndexUnchanged {
  // checkedAt records when each folder was last looked at, so it differs on
  // every build; the status itself is what the renderer shows.
  const comparable = {
    ...index,
    libraryFolderStatuses: index.libraryFolderStatuses?.map(({ checkedAt: _checkedAt, ...status }) => status),
  };
  const fingerprint = createHash('sha256')
    .update(`${scope}\n`)
    .update(JSON.stringify(comparable))
    .digest('hex')
    .slice(0, 32);
  if (knownFingerprint === fingerprint) return { catalogVersion: 1, unchanged: true, fingerprint };
  return { ...index, fingerprint };
}

// Remember only the receipt and the folder health of a committed snapshot.
// Never retain the projected cards or reuse them for a different client.
const receipts = new WeakMap<LibraryData, {
  stamp: string;
  fingerprint: string;
  groups: LibraryFolderGroups;
  health: string;
}>();

function folderHealth(statuses: LibraryIndexPayload['libraryFolderStatuses']): string {
  // A degraded status is a reachable folder with a recorded scan error.
  return JSON.stringify(statuses?.map(status => status.state === 'unavailable' ? status.message : null));
}

export function readDesktopIndex(
  data: LibraryData,
  scope: string,
  stamp: string,
  known: string | undefined,
  project: () => LibraryIndexPayload,
): LibraryIndexPayload | LibraryIndexUnchanged {
  const key = JSON.stringify([scope, stamp]);
  const previous = receipts.get(data);
  if (previous && known === previous.fingerprint && previous.stamp === key
    && folderHealth(libraryFolderStatusesFor(previous.groups)) === previous.health) {
    return { catalogVersion: 1, unchanged: true, fingerprint: previous.fingerprint };
  }
  const index = project();
  const result = libraryIndexIfChanged(index, scope, known);
  if (index.libraryFolderGroups && result.fingerprint) {
    receipts.set(data, {
      stamp: key, fingerprint: result.fingerprint, groups: index.libraryFolderGroups,
      health: folderHealth(index.libraryFolderStatuses),
    });
  }
  return result;
}
