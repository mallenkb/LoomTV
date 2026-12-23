import { useSyncExternalStore } from 'react';
import { useProfiles } from '@/contexts/ProfileContext';

export const homeSections = ['Pinned', 'Continue Watching', 'My List', 'Anime', 'TV Shows', 'Movies'];
export type DesktopLayout = {
  order: string[];
  hidden: string[];
  pins: string[];
  editions: string[][];
  scale: number;
  spacing: number;
  shortcuts: Record<string, string>;
};
const defaults: DesktopLayout = {
  order: homeSections,
  hidden: [],
  pins: [],
  editions: [],
  scale: 1,
  spacing: 1,
  shortcuts: {},
};
const cache = new Map<string, DesktopLayout>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function read(key: string) {
  const cached = cache.get(key);
  if (cached) return cached;
  let value = defaults;
  try {
    const entry = JSON.parse(localStorage.getItem(key) || 'null') as DesktopLayout | null;
    if (
      entry &&
      [entry.order, entry.hidden, entry.pins].every(
        (list) => Array.isArray(list) && list.every((id) => typeof id === 'string'),
      ) &&
      entry.shortcuts &&
      typeof entry.shortcuts === 'object' &&
      [0.8, 1, 1.2].includes(entry.scale) &&
      [0.5, 1, 1.5].includes(entry.spacing)
    ) {
      const editions = Array.isArray(entry.editions)
        ? entry.editions.filter(
            (ids) =>
              Array.isArray(ids) &&
              ids.length >= 2 &&
              ids.length <= 4 &&
              ids.every((id) => typeof id === 'string'),
          )
        : [];
      value = { ...entry, editions };
    }
  } catch {
    /* Defaults also work without storage. */
  }
  cache.set(key, value);
  return value;
}
export function useDesktopLayout() {
  const { activeProfile } = useProfiles();
  const key = 'loom:layout:1:' + activeProfile?.id;
  const layout = useSyncExternalStore(subscribe, () => read(key));
  function update(patch: Partial<DesktopLayout>) {
    const next = { ...read(key), ...patch };
    cache.set(key, next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      /* Session only. */
    }
    listeners.forEach((listener) => listener());
  }
  return { layout, update };
}
export type Tool = 'Commands' | 'Preview' | 'Layout' | 'Library' | 'Compare' | 'Maintenance' | 'Shortcuts';
export function openTools(tab: Tool, id?: string) {
  window.dispatchEvent(new CustomEvent('loom:open-tools', { detail: { tab, id } }));
}
