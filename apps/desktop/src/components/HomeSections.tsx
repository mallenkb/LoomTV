import { catalogIndex } from '@/lib/catalogIndex';
import { Children, Fragment, useMemo, type ReactNode } from 'react';
import { useLibrary } from '@/contexts/LibraryContext';
import { homeSections, useDesktopLayout } from '@/lib/desktopLayout';
import MediaRail from './MediaRail';
import MediaPosterCard from './MediaPosterCard';

export default function HomeSections({ children, searching }: { children: ReactNode; searching?: boolean }) {
  const { state } = useLibrary();
  const { layout } = useDesktopLayout();
  const pinned = useMemo(() => {
    if (!layout.pins.length) return [];
    const results = catalogIndex({
      movies: state.movies,
      tvShows: state.tvShows,
      animeShows: state.animeShows,
    }).byId;
    return layout.pins.flatMap((id) => results.get(id) || []);
  }, [layout.pins, state.movies, state.tvShows, state.animeShows]);
  if (searching) return <>{children}</>;
  const rows: ReactNode[] = [
    pinned.length ? (
      <MediaRail key="pinned" title="Pinned" className="mb-8">
        {pinned.map((item) => (
          <MediaPosterCard key={item.id} item={item} from="/" variant="home" />
        ))}
      </MediaRail>
    ) : null,
  ];
  Children.forEach(children, (child) => {
    rows.push(child);
  });
  return (
    <>
      {layout.order.map((name) =>
        layout.hidden.includes(name) ? null : <Fragment key={name}>{rows[homeSections.indexOf(name)]}</Fragment>,
      )}
    </>
  );
}
