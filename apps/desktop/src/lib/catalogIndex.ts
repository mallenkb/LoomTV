import type { MediaItem } from '@/contexts/LibraryContext';
type Catalog = { movies: MediaItem[]; tvShows: MediaItem[]; animeShows: MediaItem[] };
function group(item: MediaItem) {
  return (
    item.type +
    '/' +
    item.title
      .toLowerCase()
      .replace(
        /\s*[([]?(?:director.s cut|extended(?: edition)?|theatrical(?: cut)?|remastered|unrated|4k|1080p)[)\]]?$/i,
        '',
      )
      .trim() +
    '/' +
    item.year
  );
}

// Catalog arrays are immutable. Retain the indexes only as long as their
// source arrays are live. Build the larger secondary indexes on first use.
const cache = new WeakMap<MediaItem[], CatalogIndex>();
export function catalogIndex(source: Catalog) {
  const previous = cache.get(source.movies);
  if (previous && previous.tvShows === source.tvShows && previous.animeShows === source.animeShows)
    return previous;
  const index = new CatalogIndex(source);
  cache.set(source.movies, index);
  return index;
}
class CatalogIndex {
  readonly tvShows: MediaItem[];
  readonly animeShows: MediaItem[];
  readonly items: MediaItem[];
  private ids?: Map<string, MediaItem>;
  private paths?: Map<string, MediaItem>;
  private editions?: Map<string, MediaItem[]>;
  private titles?: string[];
  constructor({ movies, tvShows, animeShows }: Catalog) {
    this.items = [...movies, ...tvShows, ...animeShows];
    this.tvShows = tvShows;
    this.animeShows = animeShows;
  }
  get byId() {
    if (!this.ids) {
      this.ids = new Map();
      for (const item of this.items) if (!this.ids.has(item.id)) this.ids.set(item.id, item);
    }
    return this.ids;
  }
  byPath(path: string) {
    if (!this.paths) {
      this.paths = new Map();
      for (const item of this.items) {
        if (item.filePath && !this.paths.has(item.filePath)) this.paths.set(item.filePath, item);
        for (const episode of item.episodeFiles ?? [])
          if (!this.paths.has(episode.filePath)) this.paths.set(episode.filePath, item);
      }
    }
    return this.paths.get(path);
  }
  versions(item: MediaItem) {
    if (!this.editions) {
      const editions = new Map<string, MediaItem[]>();
      for (const movie of this.items) {
        const key = group(movie);
        const groupItems = editions.get(key);
        if (groupItems) groupItems.push(movie);
        else editions.set(key, [movie]);
      }
      this.editions = editions;
    }
    return this.editions.get(group(item)) ?? [];
  }
  search(query: string, duplicates: boolean, limit = 80) {
    const filter = query.trim().toLowerCase();
    if (filter && !this.titles) this.titles = this.items.map((item) => item.title.toLowerCase());
    const matches: MediaItem[] = [];
    for (let i = 0; i < this.items.length && matches.length < limit; i++) {
      const item = this.items[i];
      if (filter ? this.titles?.[i].includes(filter) : !duplicates || this.versions(item).length > 1)
        matches.push(item);
    }
    return matches;
  }
}
