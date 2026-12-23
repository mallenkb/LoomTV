import type { WireEpisodeFile as EpisodeFile, WireEpisodeMeta as EpisodeMeta, LibraryEpisodeRef } from '../shared/desktopProtocol';

const cleanEpisodeTitle = (filePath: string, episode: number): string => {
  const name = filePath.split(/[\\/]/).pop() || `Episode ${episode}`;
  return name
    .replace(/\.[^.]+$/, '')
    .replace(/[Ss]0*\d{1,2}[._ -]*[Ee]0*\d{1,3}/i, '')
    .replace(new RegExp(`^(episode|ep|e)?\\s*0*${episode}\\b`, 'i'), '')
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || `Episode ${episode}`;
};

// The detail page selects the first matching source, even when two files or
// provider videos share the same episode number.
export function firstByEpisode<T>(items: readonly T[], keyOf: (item: T) => string) {
  const byEpisode = new Map<string, T>();
  for (const item of items) {
    const key = keyOf(item);
    if (!byEpisode.has(key)) byEpisode.set(key, item);
  }
  return byEpisode;
}

function append<T>(groups: Map<number, T[]>, season: number, item: T) {
  const group = groups.get(season);
  if (group) group.push(item);
  else groups.set(season, [item]);
}

export function indexDetailEpisodes(
  metadata: readonly EpisodeMeta[] = [],
  files: readonly EpisodeFile[] | undefined,
  remote: boolean,
  missing: readonly LibraryEpisodeRef[] = [],
) {
  const firstFile = firstByEpisode(files ?? [], file => `${file.season}:${file.episode}`);
  const episodes = new Map<string, EpisodeMeta>();
  const playable = new Map<number, EpisodeFile[]>();
  for (const episode of metadata) {
    const key = `${episode.season}:${episode.number}`;
    // Absent file data allows metadata-only rows. An explicitly empty local
    // file list means that no episodes are available.
    if (remote || !files || firstFile.has(key)) episodes.set(key, episode);
  }
  for (const file of files ?? []) {
    const { season, episode, filePath } = file;
    if (filePath) append(playable, season, file);
    const key = `${season}:${episode}`;
    const existing = episodes.get(key);
    if (!existing?.title) {
      const title = cleanEpisodeTitle(filePath, episode);
      episodes.set(key, existing ? { ...existing, title } : {
        season, number: episode, title, summary: '', still: '', rating: 0, airDate: '',
      });
    }
  }
  const bySeason = new Map<number, EpisodeMeta[]>();
  for (const episode of episodes.values()) append(bySeason, episode.season, episode);
  for (const group of bySeason.values()) group.sort((a, b) => a.number - b.number);
  for (const group of playable.values()) group.sort((a, b) => a.episode - b.episode);

  const notAdded = new Map<number, EpisodeMeta[]>();
  for (const episode of missing) {
    if (episodes.has(`${episode.season}:${episode.episode}`)) continue;
    append(notAdded, episode.season, {
      season: episode.season, number: episode.episode, title: episode.title,
      summary: episode.summary || '', still: episode.still || '', rating: 0, airDate: episode.airDate || '',
    });
  }
  return { firstFile, bySeason, playable, notAdded };
}
