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

// The palette owns this index only while open. Keep positions aligned with the
// immutable source array so a new profile or hydrated card replaces the index.
export function createTitleSearchIndex(items: readonly MediaItem[]) {
  const text = new Array<string | undefined>(items.length);
  function read(position: number): string {
    return text[position] ??= mediaSearchText(items[position]);
  }
  return {
    search(query: string, filter: MediaItem['type'] | 'all') {
      return items.filter((item, i) => (filter === 'all' || item.type === filter) && read(i).includes(query));
    },
    warm() {
      if (!window.requestIdleCallback || !items.length) return;
      let position = 0;
      function fill(deadline: IdleDeadline) {
        const end = performance.now() + 3;
        while (position < items.length && deadline.timeRemaining() > 1 && performance.now() < end) {
          read(position++);
        }
        if (position < items.length) handle = window.requestIdleCallback(fill);
      }
      let handle = window.requestIdleCallback(fill);
      return () => window.cancelIdleCallback(handle);
    },
  };
}
