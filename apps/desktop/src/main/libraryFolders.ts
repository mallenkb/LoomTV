import path from 'node:path';
import fs from 'node:fs';
import { isNetworkLikePath } from '../shared/mediaPath.ts';
import type {
  LibraryData,
  LibraryFolderGroups,
  LibraryFolderKind,
  LibraryFolderStatus,
} from './appContracts.ts';

export { isNetworkLikePath };
export type { LibraryFolderStatus } from './appContracts.ts';

export function defaultLibraryFolderGroups(): LibraryFolderGroups {
  return { movies: [], tvShows: [], anime: [], others: [] };
}

export function flattenLibraryFolders(groups: LibraryFolderGroups): string[] {
  return Array.from(new Set([...groups.movies, ...groups.tvShows, ...groups.anime, ...groups.others]));
}

function normalizeFolderKindName(folderPath: string): string {
  return path.basename(folderPath).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function detectLibraryFolderKind(folderPath: string): 'movies' | 'tv' | 'anime' | undefined {
  const name = normalizeFolderKindName(folderPath);
  if (/^(movies?|films?|cinema)$/.test(name)) return 'movies';
  if (/^(tv|tv shows?|television|shows?|series)$/.test(name)) return 'tv';
  if (/^(anime|animes|donghua)$/.test(name)) return 'anime';
  return undefined;
}

export function normalizeLibraryFolderGroups(data?: Partial<LibraryData>): LibraryFolderGroups {
  const normalized = defaultLibraryFolderGroups();
  const groups = data?.libraryFolderGroups;
  if (groups) {
    normalized.movies = [...(groups.movies || [])];
    normalized.tvShows = [...(groups.tvShows || [])];
    normalized.anime = [...(groups.anime || [])];
    normalized.others = [...(groups.others || [])];
  }

  const knownFolders = new Set(flattenLibraryFolders(normalized));
  for (const folder of data?.libraryFolders || []) {
    if (knownFolders.has(folder)) continue;
    const detected = detectLibraryFolderKind(folder);
    if (detected === 'movies') normalized.movies.push(folder);
    else if (detected === 'tv') normalized.tvShows.push(folder);
    else if (detected === 'anime') normalized.anime.push(folder);
    else normalized.others.push(folder);
    knownFolders.add(folder);
  }

  return {
    movies: Array.from(new Set(normalized.movies)),
    tvShows: Array.from(new Set(normalized.tvShows)),
    anime: Array.from(new Set(normalized.anime)),
    others: Array.from(new Set(normalized.others)),
  };
}

function folderStatus(folderPath: string, kind: LibraryFolderKind, result: 'available' | 'unreadable' | 'missing'): LibraryFolderStatus {
  const isNetworkLike = isNetworkLikePath(folderPath);
  const message = result === 'unreadable' ? 'This path is not a readable folder.'
    : result === 'available' ? (isNetworkLike ? 'Mounted network folder is available.' : 'Folder is available.')
    : isNetworkLike ? 'Network folder is unavailable. Reconnect the share, then sync again.'
    : 'Folder is unavailable. Reconnect or choose a different folder.';
  return {
    path: folderPath, kind, state: result === 'available' ? 'available' : 'unavailable',
    isNetworkLike, checkedAt: Date.now(), message,
  };
}

export function getLibraryFolderStatus(folderPath: string, kind: LibraryFolderKind): LibraryFolderStatus {
  try {
    if (!fs.statSync(folderPath).isDirectory()) return folderStatus(folderPath, kind, 'unreadable');
    fs.accessSync(folderPath, fs.constants.R_OK);
    return folderStatus(folderPath, kind, 'available');
  } catch {
    return folderStatus(folderPath, kind, 'missing');
  }
}

// A disconnected share can block stat for seconds. Refresh it off the UI
// thread, with at most two outstanding filesystem requests per refresh.
// The renderer can display compact, profile-filtered cards while macOS or
// Windows is still waiting for a network volume. Never assume it is online.
export function checkingFolders(groups: LibraryFolderGroups): LibraryFolderStatus[] {
  return (['movies','tvShows','anime','others'] as const).flatMap(kind => groups[kind].map(folder => ({
    ...folderStatus(folder, kind, 'missing'), message: 'Checking drive availability…',
  })));
}

export async function refreshFolderStatuses(groups: LibraryFolderGroups): Promise<LibraryFolderStatus[]> {
  const folders = (['movies', 'tvShows', 'anime', 'others'] as const)
    .flatMap(kind => groups[kind].map(folder => ({ folder, kind })));
  const results: LibraryFolderStatus[] = [];
  let next = 0;
  async function inspect() {
    while (next < folders.length) {
      const i = next++;
      const { folder, kind } = folders[i];
      try {
        if (!(await fs.promises.stat(folder)).isDirectory()) {
          results[i] = folderStatus(folder, kind, 'unreadable');
          continue;
        }
        await fs.promises.access(folder, fs.constants.R_OK);
        results[i] = folderStatus(folder, kind, 'available');
      } catch {
        results[i] = folderStatus(folder, kind, 'missing');
      }
    }
  }
  await Promise.all([inspect(), inspect()]);
  return results;
}

/**
 * Live connectivity plus the outcome of the last scan. A folder that is
 * reachable now but whose last scan failed stays degraded, with the scan's
 * explanation, instead of reading as available.
 */
export function mergeLibraryFolderStatuses(
  live: LibraryFolderStatus[],
  recorded: readonly LibraryFolderStatus[] | undefined,
): LibraryFolderStatus[] {
  if (!recorded?.length) return live;
  const degraded = new Map(recorded
    .filter((status) => status.state === 'degraded' || status.message?.startsWith('The previously populated folder is empty.'))
    .map((status) => [`${status.kind}\0${status.path}`, status]));
  return live.map((status) => {
    const scan = status.state === 'available' ? degraded.get(`${status.kind}\0${status.path}`) : undefined;
    return scan ? { ...status, state: 'degraded', message: scan.message } : status;
  });
}

export function libraryFolderStatusesFor(groups: LibraryFolderGroups): LibraryFolderStatus[] {
  return [
    ...groups.movies.map((folder) => getLibraryFolderStatus(folder, 'movies')),
    ...groups.tvShows.map((folder) => getLibraryFolderStatus(folder, 'tvShows')),
    ...groups.anime.map((folder) => getLibraryFolderStatus(folder, 'anime')),
    ...groups.others.map((folder) => getLibraryFolderStatus(folder, 'others')),
  ];
}
