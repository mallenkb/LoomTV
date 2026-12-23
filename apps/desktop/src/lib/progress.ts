import type { MediaItem } from '@/contexts/LibraryContext';
import { useArtworkSuspended } from '@/contexts/ArtworkSuspensionContext';
import { matchesLibraryFilter } from '@/lib/libraryFilters';
import { localProgressPathsForItem } from '@/lib/watched';
import { replaceEqualDeep } from '@tanstack/react-query';
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { desktopApi, type StoredProgress } from '@/lib/desktopApi';
import { createProgressRefreshSubscription } from '@/lib/progressSubscription';
import { parseStoredValue } from '@/lib/desktopDecoders';
import { z } from 'zod';

const PROGRESS_KEY = 'videoProgress';
const PROGRESS_MIGRATION_KEY = 'loomtvProgressMigrationVersion';
const PROGRESS_MIGRATION_VERSION = '1';
const WATCHED_THRESHOLD = 0.9;
const REPLAY_FROM_START_REMAINING_SECONDS = 8;

type LegacyProgress = number | { position?: number; duration?: number; updatedAt?: number; watched?: boolean };
const legacyProgressSchema = z.record(z.string(), z.union([
  z.number().finite(),
  z.object({
    position: z.number().finite().optional(),
    duration: z.number().finite().optional(),
    updatedAt: z.number().finite().optional(),
    watched: z.boolean().optional(),
  }),
]));

let progressCache: Record<string, StoredProgress> = readLocalProgress();
// The mutable index is never shared with React. Only consumers that need
// the entire library materialize an immutable snapshot, once per revision.
let published: Record<string, StoredProgress> | undefined;
const titleListeners = new Map<string, Set<() => void>>();
let hydrated = false;
let progressRefreshRevision = 0;
let activeProfileId: string | null = null;
let profileGeneration = 0;
let writeRevision = 0;
let refreshGeneration = 0;
const pendingWrites = new Set<Promise<void>>();
let dispatchingInternalProgressEvent = false;
let progressRefreshSubscription: ReturnType<typeof createProgressRefreshSubscription> | null = null;

// Local IPC only. Hold the last unacknowledged write until the host has
// committed it. Do not send one profile's pending records to a remote host.
function journalKey(profile: string | undefined) {
  return profile && typeof window !== 'undefined' && window.desktopApi?.importProgress && !desktopApi.isRemoteLibraryMode()
    ? 'loom:pending-progress:' + profile : null;
}
function queued(key: string): Record<string,StoredProgress> {
  const result: Record<string, StoredProgress> = Object.create(null);
  for (const [path,raw] of Object.entries(parseStoredValue(localStorage.getItem(key), legacyProgressSchema, {}))) {
    const entry = normalizeProgress(raw, path.startsWith('addon-video:'));
    if (entry && entry.updatedAt > 0) result[path] = entry;
  }
  return result;
}
function journal(key: string | null, entries: Record<string, StoredProgress>, ack = false) {
  if (!key) return;
  try {
    const records = queued(key);
    for (const [path, entry] of Object.entries(entries)) {
      if (ack) {
        const pending = records[path];
        if (pending?.updatedAt === entry.updatedAt && pending.position === entry.position
          && pending.duration === entry.duration) delete records[path];
      } else records[path] = entry;
    }
    if (Object.keys(records).length) localStorage.setItem(key, JSON.stringify(records));
    else localStorage.removeItem(key);
  } catch { /* The primary database write must still run when storage is full. */ }
}
async function recoverWrites(profile: string | undefined) {
  const key = journalKey(profile);
  if (!key || pendingWrites.size) return;
  const records = queued(key);
  if (!Object.keys(records).length) return;
  // The database import uses a strict updated_at comparison. A newer save
  // on another device, including a rewind, wins over a stale local entry.
  if (await desktopApi.importProgress(records, profile)) {
    journal(key, records, true);
  }
}

function normalizeProgress(value: LegacyProgress | StoredProgress | null | undefined, preservePosition = false): StoredProgress | null {
  if (value == null) return null;
  const position = typeof value === 'number' ? value : Number(value.position || 0);
  const duration = typeof value === 'object' ? Number(value.duration || 0) : 0;
  const updatedAt = typeof value === 'object' && value.updatedAt ? Number(value.updatedAt) : 0;
  const watched = duration > 0 && position / duration >= WATCHED_THRESHOLD;
  return {
    position: watched && !preservePosition ? duration : position,
    duration,
    updatedAt,
    watched,
  };
}

function readLocalProgress(): Record<string, StoredProgress> {
  const raw = parseStoredValue(localStorage.getItem(PROGRESS_KEY), legacyProgressSchema, {});
  return Object.fromEntries(Object.entries(raw)
    .map(([filePath, value]) => [filePath, normalizeProgress(value, filePath.startsWith('addon-video:'))] as const)
    .filter((entry): entry is readonly [string, StoredProgress] => Boolean(entry[1])));
}

function writeLocalProgress(paths?: readonly string[]): void {
  published = undefined;
  const changed = new Set<() => void>();
  const groups = paths ? paths.map(path => titleListeners.get(path)) : titleListeners.values();
  for (const listeners of groups) listeners?.forEach(listener => changed.add(listener));
  changed.forEach(listener => listener());

  const subscription = getProgressRefreshSubscription();
  if (subscription) subscription.publish();
  else progressRefreshRevision += 1;

  dispatchingInternalProgressEvent = true;
  try {
    window.dispatchEvent(new Event('loomtv-progress'));
  } finally {
    dispatchingInternalProgressEvent = false;
  }
}

function getProgressRefreshSubscription() {
  if (typeof window === 'undefined') return null;
  if (!progressRefreshSubscription) {
    progressRefreshSubscription = createProgressRefreshSubscription({
      eventTarget: window,
      onRefresh: () => {
        progressRefreshRevision += 1;
      },
      setInterval: (callback, delayMs) => window.setInterval(() => {
        if (!document.hidden) callback();
      }, delayMs),
      clearInterval: (timerId) => window.clearInterval(timerId),
      intervalMs: 0,
      shouldRefreshEvent: () => !dispatchingInternalProgressEvent,
    });
  }
  return progressRefreshSubscription;
}

function subscribeToProgress(listener: () => void): () => void {
  return getProgressRefreshSubscription()?.subscribe(listener) || (() => undefined);
}

function progressDataSnapshot(): Record<string, StoredProgress> {
  return published ??= { ...progressCache };
}

function progressRevisionSnapshot(): number {
  return progressRefreshRevision;
}

function mergeProgress(...sources: Array<Record<string, StoredProgress>>): Record<string, StoredProgress> {
  const merged: Record<string, StoredProgress> = {};
  for (const source of sources) {
    for (const [filePath, progress] of Object.entries(source)) {
      if (!merged[filePath] || (progress.updatedAt || 0) > (merged[filePath].updatedAt || 0)) {
        merged[filePath] = progress;
      }
    }
  }
  return merged;
}

export async function hydrateProgressFromDatabase(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  const generation = profileGeneration;
  try {
    await recoverWrites(activeProfileId ?? undefined).catch(() => undefined);
    if (generation !== profileGeneration) return;
    const localProgress = localStorage.getItem(PROGRESS_MIGRATION_KEY) === PROGRESS_MIGRATION_VERSION
      ? {}
      : readLocalProgress();
    const remote = await desktopApi.getProgress();
    if (generation !== profileGeneration) return;
    const databaseProgress = remote && !('position' in remote)
      ? remote as Record<string, StoredProgress>
      : {};
    // Database is merged first and therefore wins equal timestamps.
    progressCache = mergeProgress(databaseProgress, localProgress, progressCache);
    // Only legacy localStorage progress is imported; re-importing the
    // database's own rows would be wasted writes, and after a profile switch
    // it must never happen at all.
    if (Object.keys(localProgress).length > 0) {
      const unmigrated = Object.fromEntries(Object.entries(localProgress).filter(([path, record]) =>
        progressCache[path] === record && (!databaseProgress[path] || record.updatedAt > databaseProgress[path].updatedAt)));
      if (Object.keys(unmigrated).length) await desktopApi.importProgress(unmigrated, activeProfileId ?? undefined);
      if (generation !== profileGeneration) return;
    }
    localStorage.setItem(PROGRESS_MIGRATION_KEY, PROGRESS_MIGRATION_VERSION);
    localStorage.removeItem(PROGRESS_KEY);
    writeLocalProgress();
  } catch {
    if (generation !== profileGeneration) return;
    // Keep any more recent local writes made while the host was unavailable.
    progressCache = mergeProgress(progressCache, readLocalProgress());
    writeLocalProgress();
  }
}

export async function refreshProgressFromDatabase(): Promise<void> {
  if (!activeProfileId) return;
  if (!hydrated) {
    await hydrateProgressFromDatabase();
    return;
  }
  const generation = profileGeneration;
  const revision = writeRevision;
  const refresh = ++refreshGeneration;
  const hadPendingWrites = pendingWrites.size > 0;
  try {
    await recoverWrites(activeProfileId).catch(() => undefined);
    if (generation !== profileGeneration || refresh !== refreshGeneration) return;
    const remote = await desktopApi.getProgress();
    if (generation !== profileGeneration || refresh !== refreshGeneration
      || hadPendingWrites || pendingWrites.size > 0 || revision !== writeRevision) return;
    const databaseProgress = remote && !('position' in remote)
      ? remote as Record<string, StoredProgress>
      : {};
    const next = replaceEqualDeep(progressCache, mergeProgress(databaseProgress, progressCache));
    if (next !== progressCache) {
      progressCache = next;
      writeLocalProgress();
    }
  } catch {
    // Keep the last responsive snapshot while the host is temporarily busy.
  }
}

export async function setProgressProfile(profileId: string | null): Promise<void> {
  if (activeProfileId === profileId && hydrated) return;
  activeProfileId = profileId;
  profileGeneration += 1;
  progressCache = {};
  hydrated = false;
  writeLocalProgress();
  if (profileId) await hydrateProgressFromDatabase();
}

export async function flushProgressWrites(): Promise<void> {
  await Promise.allSettled([...pendingWrites]);
}

// The library stays mounted under the player. Stop waking its selectors for
// each checkpoint. React reads the current snapshot when the page returns.
const skipSubscription = () => () => undefined;

function useLibraryProgress<T>(read: () => T, subscribe = subscribeToProgress): T {
  const suspended = useArtworkSuspended();
  const value = useSyncExternalStore(suspended ? skipSubscription : subscribe, read, read);
  useEffect(() => { void hydrateProgressFromDatabase(); }, []);
  return value;
}

export function useWatchedProgress(item: MediaItem): boolean {
  const subscribe = useCallback((listener: () => void) => {
    const paths = localProgressPathsForItem(item);
    for (const path of paths) {
      const listeners = titleListeners.get(path) ?? new Set<() => void>();
      listeners.add(listener);
      titleListeners.set(path, listeners);
    }
    return () => {
      for (const path of paths) {
        const listeners = titleListeners.get(path);
        listeners?.delete(listener);
        if (listeners?.size === 0) titleListeners.delete(path);
      }
    };
  }, [item]);
  const read = useCallback(() => matchesLibraryFilter(item, 'watched', progressCache), [item]);
  return useLibraryProgress(read, subscribe);
}

export function useProgressSnapshot(): Record<string, StoredProgress> {
  return useLibraryProgress(progressDataSnapshot);
}

export function useProgressRefreshRevision(): number {
  return useLibraryProgress(progressRevisionSnapshot);
}

export function getProgressState(filePath: string | null, durationHint = 0) {
  if (!filePath) return { position: 0, duration: 0, fraction: 0, watched: false, inProgress: false, updatedAt: 0 };
  let resourceKey = filePath;
  try {
    const parsed = new URL(filePath);
    resourceKey = parsed.searchParams.get('resourceId') || parsed.searchParams.get('mediaId') || filePath;
  } catch {
    // Local paths and compact resource IDs are already valid progress keys.
  }
  const stored = progressCache[filePath] || progressCache[resourceKey];
  const position = stored?.position ?? 0;
  const storedDuration = stored?.duration ?? 0;
  const duration = durationHint > 0 ? durationHint : storedDuration;
  const fraction = position > 0 && duration > 0 ? Math.min(1, Math.max(0, position / duration)) : 0;
  const watched = duration > 0 && fraction >= WATCHED_THRESHOLD;
  const inProgress = position > 10 && !watched;
  return { position, duration, fraction, watched, inProgress, updatedAt: stored?.updatedAt || 0 };
}

export function getPlayableStartPosition(filePath: string, durationHint = 0): number {
  const progress = getProgressState(filePath, durationHint);
  // Add-on sources share the title/episode timeline, including after the watched threshold.
  if (filePath.startsWith('addon-video:')) {
    if (progress.position <= 0 || (progress.duration > 0 && progress.duration - progress.position <= REPLAY_FROM_START_REMAINING_SECONDS)) return 0;
    return progress.position;
  }
  if (!progress.position || progress.position <= 10) return 0;
  if (!progress.duration || progress.duration <= 0) return progress.position;

  const remaining = progress.duration - progress.position;
  if (progress.watched || remaining <= REPLAY_FROM_START_REMAINING_SECONDS) return 0;
  return progress.position;
}

export function progressFraction(filePath: string, duration?: number): number {
  return getProgressState(filePath, duration).fraction;
}

export function isWatched(filePath: string, duration?: number): boolean {
  return getProgressState(filePath, duration).watched;
}

export async function saveProgress(
  filePath: string, position: number, duration: number, expectedProfileId?: string,
): Promise<void> {
  if (expectedProfileId !== undefined && expectedProfileId !== activeProfileId) return;
  const local = normalizeProgress({ position, duration, updatedAt: Date.now() }, filePath.startsWith('addon-video:'));
  if (!local || local.position <= (filePath.startsWith('addon-video:') ? 0 : 10) || local.duration <= 0) return;
  writeRevision += 1;
  progressCache[filePath] = local;
  const generation = profileGeneration;
  const profileId = activeProfileId ?? undefined;
  const key = journalKey(profileId);
  journal(key, { [filePath]: local });
  writeLocalProgress([filePath]);
  const write = desktopApi.saveProgress(filePath, local.position, local.duration, profileId)
    .then((stored) => {
      journal(key, { [filePath]: local }, true);
      if (generation !== profileGeneration || profileId !== activeProfileId || progressCache[filePath] !== local) return;
      if (stored.position === local.position && stored.duration === local.duration && stored.watched === local.watched) return;
      progressCache[filePath] = stored;
      writeLocalProgress([filePath]);
    })
    .catch(() => {
      // Hydration and refresh retry the journal without replacing newer host rows.
      if (generation === profileGeneration) window.dispatchEvent(new Event('loom:progress-unsaved'));
    });
  pendingWrites.add(write);
  await write.finally(() => pendingWrites.delete(write));
}

/**
 * Mark a title as unwatched without leaving its completed playback row in the
 * watched filter. The normal playback writer intentionally ignores positions
 * at or below ten seconds, so this path explicitly persists the reset.
 */
export async function resetProgress(filePaths: readonly string[]): Promise<void> {
  const paths = [...new Set(filePaths.filter(Boolean))];
  if (paths.length === 0) return;

  const generation = profileGeneration;
  const profileId = activeProfileId ?? undefined;
  const resets: Record<string, StoredProgress> = Object.create(null);
  for (const path of paths) {
    const previous = progressCache[path];
    if (!previous || (previous.position <= 0 && !previous.watched)) continue;
    const reset = { position: 0, duration: previous.duration, updatedAt: Date.now(), watched: false };
    resets[path] = reset;
    progressCache[path] = reset;
  }
  const changed = Object.keys(resets);
  if (!changed.length) return;
  writeRevision += 1;
  const key = journalKey(profileId);
  journal(key, resets);
  writeLocalProgress(changed);

  // Direct host writes preserve explicit user intent. Only the desktop bridge
  // implements transactional import. Remote clients must use the save route.
  const persist = async () => {
    if (key && changed.length > 1) {
      if (await desktopApi.importProgress(resets, profileId)) journal(key, resets, true);
      return;
    }
    const results = await Promise.allSettled(changed.map(async path => {
      const stored = await desktopApi.saveProgress(path, 0, resets[path].duration, profileId);
      journal(key, { [path]: resets[path] }, true);
      if (generation === profileGeneration && progressCache[path] === resets[path]) progressCache[path] = stored;
    }));
    if (generation === profileGeneration) writeLocalProgress(changed);
    if (results.some(result => result.status === 'rejected')) throw new Error('A progress reset was not saved.');
  };
  const write = persist().catch(() => {
    if (generation === profileGeneration) window.dispatchEvent(new Event('loom:progress-unsaved'));
  });
  pendingWrites.add(write);
  await write.finally(() => pendingWrites.delete(write));
}
