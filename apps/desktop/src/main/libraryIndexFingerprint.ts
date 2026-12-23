import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { libraryFolderStatusesFor, mergeLibraryFolderStatuses } from './libraryFolders.ts';
import type { LibraryFolderGroups, LibraryFolderStatus } from './appContracts.ts';
import type { LibraryIndexPayload, LibraryIndexUnchanged } from '../shared/desktopProtocol';

function comparableStatuses(statuses?: LibraryFolderStatus[]) {
  return statuses?.map(({ checkedAt: _checkedAt, ...status }) => status);
}

export function libraryIndexIfChanged(
  index: LibraryIndexPayload,
  scope: string,
  knownFingerprint?: string,
): (LibraryIndexPayload & { fingerprint: string }) | LibraryIndexUnchanged {
  // checkedAt records when each folder was last looked at, so it differs on
  // every build; the status itself is what the renderer shows.
  const comparable = {
    ...index,
    libraryFolderStatuses: comparableStatuses(index.libraryFolderStatuses),
  };
  const fingerprint = createHash('sha256')
    .update(`${scope}\n`)
    .update(JSON.stringify(comparable))
    .digest('hex')
    .slice(0, 32);
  if (knownFingerprint === fingerprint) return { catalogVersion: 1, unchanged: true, fingerprint };
  return { ...index, fingerprint };
}

type LocalIndex = LibraryIndexPayload & { libraryFolderGroups: LibraryFolderGroups; libraryFolderStatuses: LibraryFolderStatus[] };

export function createConditionalLibraryIndex(build: (
  profileId: string | null,
  imageExists: (path: string) => boolean,
) => { index: LocalIndex; recordedStatuses?: LibraryFolderStatus[] }) {
  let last: {
    token: string;
    fingerprint: string;
    groups: LibraryFolderGroups;
    recordedStatuses?: LibraryFolderStatus[];
    folderToken: string;
    imageFiles: Map<string, boolean>;
  } | undefined;

  return {
    invalidate() { last = undefined; },
    read(inputs: {
      profileId: string | null; selectionRevision: number; policy: unknown;
      databaseRevision: string; mutationVersion: number;
      resourceEvictions: number; port: number; localToken: string; artworkSecret: string;
    }, knownFingerprint?: string): LibraryIndexPayload | LibraryIndexUnchanged {
      const token = JSON.stringify(inputs);
      if (last && knownFingerprint === last.fingerprint && token === last.token) {
        const live = mergeLibraryFolderStatuses(libraryFolderStatusesFor(last.groups), last.recordedStatuses);
        const sameFolders = JSON.stringify(comparableStatuses(live)) === last.folderToken;
        if (sameFolders && last.imageFiles.entries().every(([path, existed]) => fs.existsSync(path) === existed)) {
          return { catalogVersion: 1, unchanged: true, fingerprint: last.fingerprint };
        }
      }

      // Keep only the paths whose existence artworkDeliveryUrl actually tested,
      // including missing candidates and paths reached through custom artwork.
      const imageFiles = new Map<string, boolean>();
      const { index, recordedStatuses } = build(inputs.profileId, (path) => {
        let exists = imageFiles.get(path);
        if (exists === undefined) {
          exists = fs.existsSync(path);
          imageFiles.set(path, exists);
        }
        return exists;
      });
      const scope = `${inputs.profileId ?? 'profile:none'}:${inputs.selectionRevision}`;
      const result = libraryIndexIfChanged(index, scope, knownFingerprint);
      last = {
        // loadLibrary can advance the mutation version when it observes a database write.
        token: JSON.stringify({ ...inputs, mutationVersion: index.revision }),
        fingerprint: result.fingerprint, groups: index.libraryFolderGroups,
        recordedStatuses, folderToken: JSON.stringify(comparableStatuses(index.libraryFolderStatuses)), imageFiles,
      };
      return result;
    },
  };
}
