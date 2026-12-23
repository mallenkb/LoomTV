import { catalogIndex } from '@/lib/catalogIndex';
import HomeSections from '@/components/HomeSections';
import { useMemo, useState } from 'react';
import { Link, useLocation } from '@/lib/navigation';
import { Film, FolderPlus, Tv } from 'lucide-react';
import { libraryMutationMessage, useLibrary, MediaItem } from '@/contexts/LibraryContext';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import MediaRail from '@/components/MediaRail';
import LibrarySearch from '@/components/LibrarySearch';
import { matchesMediaItem, searchQuery } from '@/lib/search';
import { useProgressSnapshot } from '@/lib/progress';
import MediaPosterCard from '@/components/MediaPosterCard';
import ContinueWatchingCard from '@/components/ContinueWatchingCard';
import { mediaMetaLine } from '@/components/MediaPosterCard.helpers';
import { useProfiles } from '@/contexts/ProfileContext';
import { useTheme } from '@/components/ThemeProvider';
import ModernHome from '@/components/ModernHome';
import LibraryFilterBar from '@/components/LibraryFilterBar';
import {
  CONTINUE_WATCHING_LIMIT,
  createLibraryListState,
  selectContinueWatchingItems,
  type LibraryFilter,
} from '@/lib/libraryFilters';
import { excludeOtherFolderMedia } from '@/lib/otherFolderMedia';
import { EpisodeUpdatesProvider } from '@/contexts/EpisodeUpdatesContext';
import { useLibraryItemOrder } from '@/lib/libraryItemOrder';
import { useLibraryFilter } from '@/lib/useLibraryFilter';

export default function Home() {
  const { theme } = useTheme();
  return (
    <EpisodeUpdatesProvider>
      {theme.homeStyle === 'modern' ? <ModernHome /> : <DefaultHome />}
    </EpisodeUpdatesProvider>
  );
}
function DefaultHome() {
  const { state, addLibraryFolder } = useLibrary();
  const { lists } = useProfiles();
  const {
    movies: allMovies,
    tvShows: allTVShows,
    animeShows: allAnimeShows,
    libraryFolderGroups,
    isLoading,
    isScanning,
  } = state;
  const movies = useMemo(
    () => excludeOtherFolderMedia(allMovies, libraryFolderGroups.others || []),
    [allMovies, libraryFolderGroups.others],
  );
  const tvShows = useMemo(
    () => excludeOtherFolderMedia(allTVShows, libraryFolderGroups.others || []),
    [allTVShows, libraryFolderGroups.others],
  );
  const animeShows = useMemo(
    () => excludeOtherFolderMedia(allAnimeShows, libraryFolderGroups.others || []),
    [allAnimeShows, libraryFolderGroups.others],
  );
  const location = useLocation();
  const currentRoute = `${location.pathname}${location.search}`;
  const [query, setQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState<LibraryFilter>('all');
  const [libraryActionError, setLibraryActionError] = useState('');
  const listState = useMemo(() => createLibraryListState(lists), [lists]);
  const normalizedQuery = searchQuery(query);
  const hasLibraryItems = movies.length > 0 || tvShows.length > 0 || animeShows.length > 0;
  const allItems = catalogIndex({movies,tvShows,animeShows}).items;
  const myListItems = useMemo(() => {
    const entries = lists.filter((entry) => entry.kind === 'watchlist' || entry.kind === 'favorite');
    if (entries.length === 0) return [];
    const byId = catalogIndex({movies,tvShows,animeShows}).byId;
    const seen = new Set<string>();
    return entries
      .sort((a, b) => b.createdAt - a.createdAt)
      .filter((entry) => {
        if (seen.has(entry.mediaId)) return false;
        seen.add(entry.mediaId);
        return true;
      })
      .map((entry) => byId.get(entry.mediaId))
      .filter((item): item is MediaItem => Boolean(item));
  }, [movies, tvShows, animeShows, lists]);

  // Recency comes from the active profile's progress, never from the shared
  // catalog, so one profile's viewing cannot reorder Home for another.
  const progress = useProgressSnapshot();
  const matchesFilter = useLibraryFilter(activeFilter, progress, listState);
  const continueWatching = useMemo(() => normalizedQuery ? [] : selectContinueWatchingItems(allItems, progress),
    [allItems, normalizedQuery, progress]);
  const visibleMyListItems = useMemo(
    () => matchesFilter ? myListItems.filter(matchesFilter) : myListItems,
    [matchesFilter, myListItems],
  );
  const visibleContinueWatching = useMemo(
    () => matchesFilter ? continueWatching.filter(matchesFilter) : continueWatching,
    [continueWatching, matchesFilter],
  );
  const filterItems = useMemo(() => (items: MediaItem[]) => {
    if (!normalizedQuery) return matchesFilter ? items.filter(matchesFilter) : items;
    return items.filter((item) => matchesMediaItem(item, normalizedQuery) && (!matchesFilter || matchesFilter(item)));
  }, [matchesFilter, normalizedQuery]);
  const filteredAnime = useMemo(() => filterItems(animeShows), [animeShows, filterItems]);
  const filteredTVShows = useMemo(() => filterItems(tvShows), [filterItems, tvShows]);
  const filteredMovies = useMemo(() => filterItems(movies), [filterItems, movies]);
  const localItems = useMemo(() => [...filteredAnime, ...filteredTVShows, ...filteredMovies],
    [filteredAnime, filteredMovies, filteredTVShows]);
  const orderForHome = useLibraryItemOrder();
  const animeRail = useMemo(() => orderForHome(filteredAnime).slice(0, 10), [filteredAnime, orderForHome]);
  const tvRail = useMemo(() => orderForHome(filteredTVShows).slice(0, 10), [filteredTVShows, orderForHome]);
  const movieRail = useMemo(() => orderForHome(filteredMovies).slice(0, 10), [filteredMovies, orderForHome]);
  const showAnimeSection = isLoading || filteredAnime.length > 0;
  const showTVSection = isLoading || filteredTVShows.length > 0;
  const showMoviesSection = isLoading || filteredMovies.length > 0;
  const handleAddFolder = async (kind?: 'movies' | 'tvShows' | 'anime' | 'others') => {
    setLibraryActionError('');
    try {
      await addLibraryFolder(kind);
    } catch (error) {
      setLibraryActionError(libraryMutationMessage(error));
    }
  };

  return (
    <div className="loom-page h-full overflow-y-auto">
      <LibrarySearch
        value={query}
        onChange={setQuery}
        placeholder="Search all libraries"
        localItems={localItems}
        rightSlot={<LibraryFilterBar activeFilter={activeFilter} onChange={setActiveFilter} />}
      />
      <div className="loom-frame page-bottom-safe pt-24">
        {!normalizedQuery && activeFilter === 'all' && !isLoading && !hasLibraryItems && (
          <HomeEmptyState error={libraryActionError} isScanning={isScanning} onAddFolder={handleAddFolder} />
        )}

        <HomeSections searching={Boolean(normalizedQuery) || activeFilter !== 'all'}>
        {!normalizedQuery && visibleContinueWatching.length > 0 && (
          <MediaRail title="Continue Watching" className="mb-8">
            {visibleContinueWatching.slice(0, CONTINUE_WATCHING_LIMIT).map((item) => (
              <ContinueWatchingCard key={item.id} item={item} from={currentRoute} progress={progress} />
            ))}
          </MediaRail>
        )}

        {!normalizedQuery && visibleMyListItems.length > 0 && (
          <MediaRail title="My List" className="mb-8">
            <PosterCards items={visibleMyListItems.slice(0, 20)} from={currentRoute} />
          </MediaRail>
        )}

        {showAnimeSection && (
          <MediaRail title="Anime" titleHref="/anime" className="mb-8" action={<SeeAllLink to="/anime" />}>
            <PosterCards items={animeRail} from={currentRoute} isLoading={isLoading} />
          </MediaRail>
        )}

        {showTVSection && (
          <MediaRail title="TV Shows" titleHref="/tv" className="mb-8" action={<SeeAllLink to="/tv" />}>
            <PosterCards items={tvRail} from={currentRoute} isLoading={isLoading} />
          </MediaRail>
        )}

        {showMoviesSection && (
          <MediaRail title="Movies" titleHref="/movies" className="mb-8" action={<SeeAllLink to="/movies" />}>
            <PosterCards items={movieRail} from={currentRoute} isLoading={isLoading} />
          </MediaRail>
        )}
        </HomeSections>
        {!isLoading && (normalizedQuery || activeFilter !== 'all') && filteredAnime.length === 0 && filteredTVShows.length === 0 && filteredMovies.length === 0 && (
          <div className="py-12 text-center text-[var(--loom-muted)]">
            {activeFilter !== 'all' && !normalizedQuery ? 'No titles match this filter' : 'No local matches found'}
          </div>
        )}
      </div>
    </div>
  );
}

function SeeAllLink({ to }: { to: string }) {
  return (
    <Link to={to}>
      <Button
        variant="ghost"
        className="h-10 rounded-lg border border-[var(--loom-control-border)] bg-[var(--loom-panel)] px-4 text-[var(--loom-muted)] shadow-lg backdrop-blur-md hover:bg-[var(--loom-active-bg)] hover:text-[var(--loom-active-text)]"
      >
        See All
      </Button>
    </Link>
  );
}

function PosterCards({ items, from, isLoading = false }: { items: MediaItem[]; from: string; isLoading?: boolean }) {
  if (isLoading) {
    return (
      <>
        {Array.from({ length: 8 }).map((_, index) => (
          <Skeleton key={index} className="h-[300px] w-[200px] flex-none rounded-lg" />
        ))}
      </>
    );
  }
  return (
    <>
      {items.map((item) => (
        <MediaPosterCard key={item.id} item={item} from={from} variant="home" metaLine={mediaMetaLine(item)} />
      ))}
    </>
  );
}

function HomeEmptyState({
  error,
  isScanning,
  onAddFolder,
}: {
  error?: string;
  isScanning: boolean;
  onAddFolder: (kind?: 'movies' | 'tvShows' | 'anime' | 'others') => Promise<void>;
}) {
  return (
    <div className="flex min-h-[calc(100vh-220px)] items-center justify-center px-4">
      <div className="w-full max-w-[620px] text-center">
        <div className="mx-auto mb-6 flex h-20 w-20 items-center justify-center rounded-[28px] bg-[var(--loom-panel)]">
          <FolderPlus className="h-9 w-9 text-[var(--loom-accent)]" />
        </div>
        <h2 className="text-2xl font-semibold text-white">Add your first library folder</h2>
        <p className="mx-auto mt-3 max-w-[460px] text-sm leading-6 text-[var(--loom-muted)]">
          Choose where Loom should look for your movies, TV shows, or anime. The folder will be scanned right away.
        </p>
        {error ? <p role="alert" className="mt-4 text-sm text-red-200">{error}</p> : null}
        <div className="mt-8 grid gap-3 sm:grid-cols-3">
          <Button onClick={() => void onAddFolder('movies')} disabled={isScanning} className="h-12 gap-2">
            <Film className="h-4 w-4" />
            Movies
          </Button>
          <Button onClick={() => void onAddFolder('tvShows')} disabled={isScanning} variant="outline" className="h-12 gap-2">
            <Tv className="h-4 w-4" />
            TV Shows
          </Button>
          <Button onClick={() => void onAddFolder('anime')} disabled={isScanning} variant="outline" className="h-12 gap-2">
            <FolderPlus className="h-4 w-4" />
            Anime
          </Button>
        </div>
      </div>
    </div>
  );
}
