import { useEffect, useState } from 'react';
import { useArtworkSuspended } from '@/contexts/ArtworkSuspensionContext';
import { desktopApi } from '@/lib/desktopApi';
import type { LibraryEpisodeUpdates } from '@/shared/desktopProtocol';
import { msUntilNextLocalMidnight } from '@/lib/localMidnight';

const EMPTY: LibraryEpisodeUpdates = { shows: [], newlyAdded: [] };

// Coalesce bursts of changes while the library is visible.
const RELOAD_DEBOUNCE_MS = 2_000;

/**
 * New, upcoming, and missing episodes for the active profile. Re-read when
 * the page mounts, after files are organized or library folders change,
 * after watch progress changes, at local midnight, and when the window
 * becomes visible again, so "next" and "Airs today" never go stale.
 */
export function useEpisodeUpdates(enabled = true): LibraryEpisodeUpdates {
  const [updates, setUpdates] = useState<LibraryEpisodeUpdates>(EMPTY);
  // The library stays mounted behind the player. Resume with one fresh read
  // instead of racing the two-second playback checkpoint with the debounce.
  const suspended = useArtworkSuspended();
  useEffect(() => {
    if (!enabled || suspended) return;
    let cancelled = false;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    let midnight: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      void desktopApi.libraryEpisodeUpdates()
        .then((next) => { if (!cancelled) setUpdates(next); })
        .catch(() => undefined);
    };
    const loadSoon = () => {
      clearTimeout(debounce);
      debounce = setTimeout(load, RELOAD_DEBOUNCE_MS);
    };
    const scheduleMidnight = () => {
      midnight = setTimeout(() => { load(); scheduleMidnight(); }, msUntilNextLocalMidnight());
    };
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    load();
    scheduleMidnight();
    const unsubscribeOrganized = desktopApi.onLibraryFilesOrganized(load);
    // Schedules come from the cache at once and refresh in the background.
    const unsubscribeSchedules = desktopApi.onLibraryEpisodeUpdatesChanged(load);
    window.addEventListener('loomtv-progress', loadSoon);
    window.addEventListener('loomtv:library-roots-changed', loadSoon);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      clearTimeout(debounce);
      clearTimeout(midnight);
      unsubscribeOrganized();
      unsubscribeSchedules();
      window.removeEventListener('loomtv-progress', loadSoon);
      window.removeEventListener('loomtv:library-roots-changed', loadSoon);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled, suspended]);
  return updates;
}
