import { useEffect, useMemo, useState } from 'react';
import { useLocation } from '@/lib/navigation';
import { Film } from 'lucide-react';
import { libraryMutationMessage, useLibrary } from '@/contexts/LibraryContext';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { matchesMediaItem, searchQuery } from '@/lib/search';
import VirtualPosterGrid from '@/components/VirtualPosterGrid';
import { useProgressSnapshot } from '@/lib/progress';
import { useProfiles } from '@/contexts/ProfileContext';
import { createLibraryListState, matchesLibraryFilter, type LibraryFilter } from '@/lib/libraryFilters';
import { excludeOtherFolderMedia } from '@/lib/otherFolderMedia';
import LibraryPageLayout from '@/components/LibraryPageLayout';
import MediaPosterCard from '@/components/MediaPosterCard';
import { EpisodeUpdatesProvider } from '@/contexts/EpisodeUpdatesContext';
import { useLibraryItemOrder } from '@/lib/libraryItemOrder';

export default function Movies() {
  return <EpisodeUpdatesProvider><MoviesContent /></EpisodeUpdatesProvider>;
}

function MoviesContent() {
  const { state, addLibraryFolder } = useLibrary();
  const { movies: allMovies, libraryFolderGroups, isLoading, isScanning } = state;
  const movies = useMemo(
    () => excludeOtherFolderMedia(allMovies, libraryFolderGroups.others || []),
    [allMovies, libraryFolderGroups.others],
  );
  const { lists } = useProfiles();
  const location = useLocation();
  const currentRoute = `${location.pathname}${location.search}`;
  const [query, setQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState<LibraryFilter>('all');
  const [libraryActionError, setLibraryActionError] = useState('');
  const progress = useProgressSnapshot();
  const orderItems = useLibraryItemOrder();
  const listState = useMemo(() => createLibraryListState(lists), [lists]);
  const normalizedQuery = searchQuery(query);
  const searchItems = useMemo(
    () => movies.filter(item => matchesLibraryFilter(item, activeFilter, progress, listState)),
    [movies, activeFilter, progress, listState],
  );
  const filteredMovies = useMemo(
    () => orderItems(searchItems.filter(item => matchesMediaItem(item, normalizedQuery))),
    [searchItems, normalizedQuery, orderItems],
  );
  const gridReady = !isLoading && filteredMovies.length > 0;
  useEffect(() => {
    if (!gridReady || document.documentElement.dataset.loomRenderer !== 'webkit') return;
    // Give the populated grid a paint opportunity before warming the first detail route.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        void import('./MovieDetail').catch(() => { /* Navigation handles load errors. */ });
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [gridReady]);
  const handleAddFolder = async () => {
    setLibraryActionError('');
    try {
      await addLibraryFolder('movies');
    } catch (error) {
      setLibraryActionError(libraryMutationMessage(error));
    }
  };

  return (
    <LibraryPageLayout
      title="Movies"
      query={query}
      onQueryChange={setQuery}
      searchItems={searchItems}
      placeholder="Search movies"
      activeFilter={activeFilter}
      onFilterChange={setActiveFilter}
    >
        {isLoading ? (
          <div className="grid grid-cols-[repeat(auto-fit,minmax(140px,200px))] justify-start gap-6">
            {Array.from({ length: 12 }).map((_, i) => (
              <Skeleton key={i} className="h-[300px] w-full max-w-[200px] rounded-lg" />
            ))}
          </div>
        ) : (
          <VirtualPosterGrid
            items={filteredMovies}
            renderItem={(item) => (
              <MediaPosterCard
                item={item}
                from={currentRoute}
                variant="movies"
                metaLine={item.year > 0 ? String(item.year) : ''}
              />
            )}
          />
        )}
        {movies.length === 0 && !isLoading && (
          <EmptyMoviesState error={libraryActionError} isScanning={isScanning} onAddFolder={handleAddFolder} />
        )}
        {movies.length > 0 && filteredMovies.length === 0 && !isLoading && (
          <div className="py-12 text-center text-[var(--loom-muted)]">
            {activeFilter === 'all' ? 'No local matches found' : 'No movies match this filter'}
          </div>
        )}
    </LibraryPageLayout>
  );
}

function EmptyMoviesState({
  error,
  isScanning,
  onAddFolder,
}: {
  error?: string;
  isScanning: boolean;
  onAddFolder: () => Promise<void>;
}) {
  return (
    <div className="flex min-h-[calc(100vh-260px)] items-center justify-center px-4">
      <div className="w-full max-w-[520px] text-center">
        <div className="mx-auto mb-6 flex h-20 w-20 items-center justify-center rounded-[28px] bg-[var(--loom-panel)]">
          <Film className="h-9 w-9 text-[var(--loom-accent)]" />
        </div>
        <h3 className="text-2xl font-semibold text-white">Add a Movies folder</h3>
        <p className="mx-auto mt-3 max-w-[420px] text-sm leading-6 text-[var(--loom-muted)]">
          Choose a folder containing your films. Loom will scan it and build your movie library.
        </p>
        {error ? <p role="alert" className="mt-4 text-sm text-red-200">{error}</p> : null}
        <Button onClick={() => void onAddFolder()} disabled={isScanning} className="mt-8 h-12 gap-2 px-5">
          <Film className="h-4 w-4" />
          Add Movies Folder
        </Button>
      </div>
    </div>
  );
}
