import type { MediaItem, TVShow } from '@/contexts/LibraryContext';

function normalizeSearchText(value: string): string {
  return value.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').trim();
}

export function searchQuery(value: string): string {
  return normalizeSearchText(value);
}

export function matchesMediaItem(item: MediaItem | TVShow, query: string): boolean {
  return !query || mediaSearchText(item).includes(query);
}

function filename(value: string): string {
  return value.slice(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1);
}

function mediaSearchText(item: MediaItem | TVShow): string {
  const fields = [item.title, item.year > 0 ? String(item.year) : '', item.summary];
  for (const genre of item.genres ?? []) fields.push(genre);
  for (const person of item.cast ?? []) fields.push(person.name, person.character);
  for (const season of item.seasons ?? []) fields.push(season.title);
  for (const episode of item.episodes ?? []) {
    fields.push(episode.title, episode.summary, episode.airDate,
      `s${String(episode.season).padStart(2, '0')}e${String(episode.number).padStart(2, '0')}`);
  }
  for (const file of item.episodeFiles ?? []) {
    fields.push(file.title || '', filename(file.filePath),
      `s${String(file.season).padStart(2, '0')}e${String(file.episode).padStart(2, '0')}`);
  }
  fields.push(filename(item.filePath));
  return normalizeSearchText(fields.join(' '));
}

const SEARCH_TEXT_CACHE_BYTES = 4 * 1024 * 1024;

// The palette owns this index only while open. Cap the estimated string and
// entry cost, including for catalogs with large episode summaries.
export function createTitleSearchIndex(items: readonly MediaItem[]) {
  const text = new Map<MediaItem, string>();
  let retainedBytes = 0;
  let previous: { query: string; filter: MediaItem['type'] | 'all'; results: MediaItem[] } | undefined;

  function read(item: MediaItem): string {
    const cached = text.get(item);
    if (cached !== undefined) return cached;
    const searchable = mediaSearchText(item);
    const size = searchable.length * 2 + 64;
    if (retainedBytes + size <= SEARCH_TEXT_CACHE_BYTES) {
      text.set(item, searchable);
      retainedBytes += size;
    }
    return searchable;
  }

  return {
    search(query: string, filter: MediaItem['type'] | 'all') {
      const candidates = previous && (previous.filter === 'all' || previous.filter === filter)
        && query.includes(previous.query) ? previous.results : items;
      const results = candidates.filter((item) => (filter === 'all' || item.type === filter)
        && (!query || read(item).includes(query)));
      previous = { query, filter, results };
      return results;
    },
    warm() {
      if (typeof window === 'undefined' || !window.requestIdleCallback || !items.length) return;
      let position = 0;
      function fill(deadline: IdleDeadline) {
        const end = performance.now() + 3;
        while (position < items.length && deadline.timeRemaining() > 1 && performance.now() < end) {
          read(items[position++]);
          if (SEARCH_TEXT_CACHE_BYTES - retainedBytes < 1024) return;
        }
        if (position < items.length) handle = window.requestIdleCallback(fill);
      }
      let handle = window.requestIdleCallback(fill);
      return () => window.cancelIdleCallback(handle);
    },
  };
}
