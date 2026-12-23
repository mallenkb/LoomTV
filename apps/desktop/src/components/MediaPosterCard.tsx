import { openTools } from '@/lib/desktopLayout';
import { memo, useEffect, useMemo, useState } from 'react';
import { Link } from '@/lib/navigation';
import CardPlayContent, { CARD_PLAY_ACTION_CLASS, CARD_PLAY_OVERLAY_CLASS } from './CardPlayContent';
import type { MediaItem } from '@/contexts/LibraryContext';
import { useProfiles } from '@/contexts/ProfileContext';
import SafeArtwork from '@/components/SafeArtwork';
import TelevisionPlaceholder from '@/components/TelevisionPlaceholder';
import WatchedToggle from '@/components/WatchedToggle';
import RatingBadge from '@/components/RatingBadge';
import ContentRatingBadge from '@/components/ContentRatingBadge';
import { posterSources, routeArtworkState, uniqueArtworkSources } from '@/lib/artwork';
import { artworkVariant } from '@/lib/artworkVariants';
import { desktopApi } from '@/lib/desktopApi';
import { firstPlayableMediaPath, mediaLink } from '@/components/MediaPosterCard.helpers';
import { resetProgress, useWatchedProgress } from '@/lib/progress';
import { isLocalItemWatched, localProgressPathsForItem, localWatchedKeysForItem } from '@/lib/watched';
import { useArtworkSuspended } from '@/contexts/ArtworkSuspensionContext';
import { usePosterEpisodeUpdates } from '@/contexts/EpisodeUpdatesContext';
import { newBadgeFor } from '@/lib/newBadges';
import { createPosterThumbnails } from './posterThumbnails';

const memoryGB = (globalThis.navigator as Navigator & { deviceMemory?: number })?.deviceMemory;
const requestPosterThumbnail = createPosterThumbnails(
  (file, time) => desktopApi.getThumbnail(file, time),
  memoryGB !== undefined && memoryGB <= 4 ? 1 : 2,
);

type MediaPosterCardVariant = 'home' | 'movies' | 'tv' | 'others';

interface MediaPosterCardProps {
  item: MediaItem;
  from: string;
  variant: MediaPosterCardVariant;
  metaLine?: string;
  onPlay?: (item: MediaItem) => void;
}

/* Home rail cards are approximately 200x384. VirtualPosterGrid gives library
   cards an explicit height, which their h-full root inherits even when content
   visibility skips their internals. contain-intrinsic-size takes width first. */
const SKIPPED_CARD_SIZE = '[contain-intrinsic-size:200px_384px] [content-visibility:auto]';

const ROOT_CLASS: Record<MediaPosterCardVariant, string> = {
  home: `loom-poster-link group block w-[200px] flex-none ${SKIPPED_CARD_SIZE}`,
  movies: `loom-poster-link loom-virtual-poster-card group flex h-full w-full flex-col overflow-hidden ${SKIPPED_CARD_SIZE}`,
  tv: `loom-poster-link loom-virtual-poster-card group flex h-full w-full flex-col overflow-hidden ${SKIPPED_CARD_SIZE}`,
  others: `loom-poster-link loom-virtual-poster-card group flex h-full w-full flex-col overflow-hidden ${SKIPPED_CARD_SIZE}`,
};

const FALLBACK_CLASS = 'flex h-full w-full flex-col items-center justify-center gap-2 bg-[var(--loom-surface)] p-3';
const FALLBACK_TEXT_CLASS = 'line-clamp-4 text-center text-xs leading-tight text-[var(--loom-muted)]';
const BACKDROP_CLASS = 'absolute inset-0 bg-black/0 transition-colors group-hover:bg-black/40';
const PLAY_OVERLAY_CLASS = CARD_PLAY_OVERLAY_CLASS;

function fileNameForItem(item: MediaItem): string {
  const filePath = firstPlayableMediaPath(item);
  return filePath.split(/[\\/]/).filter(Boolean).pop() || item.title;
}

function usePosterArtwork(item: MediaItem, fallbackFilePath: string, preferGenerated: boolean) {
  const artworkSuspended = useArtworkSuspended();
  const [nearViewport, setNearViewport] = useState(false);
  const [thumbnail, setThumbnail] = useState<{file: string; preferGenerated: boolean; url: string}>();
  const fallbackThumbnail = thumbnail?.file === fallbackFilePath && thumbnail.preferGenerated === preferGenerated
    ? thumbnail.url : '';
  const baseImageSources = useMemo(() => posterSources(item), [item]);
  const generatedSources = useMemo(
    () => fallbackThumbnail ? [fallbackThumbnail] : [],
    [fallbackThumbnail],
  );
  const imageSources = useMemo(() => {
    if (!generatedSources.length) return baseImageSources;
    return preferGenerated
      ? uniqueArtworkSources(generatedSources, baseImageSources)
      : uniqueArtworkSources(baseImageSources, generatedSources);
  }, [baseImageSources, generatedSources, preferGenerated]);
  // Grid and rail posters paint into roughly a 150px-wide box, which is 300
  // device pixels on a 2x display. w342 is the smallest TMDB rendition that
  // still covers that, and it decodes to well under half the resident memory
  // of w500 (342x513 vs 500x750 of RGBA). routeArtwork deliberately keeps the
  // full-size sources, because the detail view it hands off to paints large.
  const cardSources = useMemo(
    () => imageSources.map((source) => artworkVariant(source, 'w342')),
    [imageSources],
  );
  const routeArtwork = useMemo(
    () => routeArtworkState(item, imageSources),
    [imageSources, item],
  );

  const needsThumbnail = Boolean(fallbackFilePath && !fallbackThumbnail && (preferGenerated || !baseImageSources.length));
  useEffect(() => {
    if (!needsThumbnail || artworkSuspended || !nearViewport) return;
    return requestPosterThumbnail(fallbackFilePath, preferGenerated ? '00:00:00' : '00:03:00', (url) => {
      setThumbnail({ file: fallbackFilePath, preferGenerated, url });
    });
  }, [artworkSuspended, fallbackFilePath, nearViewport, needsThumbnail, preferGenerated]);

  return { cardSources, routeArtwork, onNearViewportChange: needsThumbnail ? setNearViewport : undefined };
}

const MediaPosterCard = memo(function MediaPosterCard({
  item,
  from,
  variant,
  metaLine = '',
  onPlay,
}: MediaPosterCardProps) {
  const { cardSources, routeArtwork, onNearViewportChange } = usePosterArtwork(item, firstPlayableMediaPath(item), variant === 'others');
  const isImage = variant === 'others' && item.format?.toLowerCase() === 'image';
  const displayTitle = variant === 'others' ? fileNameForItem(item) : item.title;
  const { watchedKeys, setWatchedEntries } = useProfiles();
  const watchedByProgress = useWatchedProgress(item);
  const watched = watchedByProgress || isLocalItemWatched(item, watchedKeys);
  const { newEpisodesByShow, newSeasonByShow, newlyAdded } = usePosterEpisodeUpdates();
  const newBadge = newBadgeFor(item, { watched, watchedKeys, newEpisodesByShow, newSeasonByShow, newlyAdded });

  const toggleWatched = () => {
    const present = !watched;
    if (!present && watchedByProgress) void resetProgress(localProgressPathsForItem(item));
    void setWatchedEntries(localWatchedKeysForItem(item), present);
  };

  const cardContent = (
    <>
      <div className={variant === 'others'
        ? 'relative flex h-24 min-h-0 shrink-0 items-center justify-center overflow-visible bg-transparent transition-all duration-200'
        : 'loom-poster-frame relative aspect-[2/3] min-h-0 shrink-0 overflow-hidden rounded-lg transition-all duration-200'}>
        <SafeArtwork
          src={cardSources}
          onNearViewportChange={onNearViewportChange}
          alt={displayTitle}
          className={variant === 'others'
            ? 'flex h-full w-full items-center justify-center bg-transparent'
            : 'h-full w-full transition-transform group-hover:scale-105'}
          naturalSize={variant === 'others'}
          imgClassName={variant === 'others'
            ? 'rounded-lg object-contain shadow-sm'
            : 'object-cover'}
          fallback={variant === 'others' ? (
            <div className="h-full w-full bg-transparent" />
          ) : (
            <div className={FALLBACK_CLASS}>
              <TelevisionPlaceholder />
              <p className={FALLBACK_TEXT_CLASS}>{item.title}</p>
            </div>
          )}
        />
        {variant !== 'others' ? <RatingBadge rating={item.rating} providerRatings={item.providerRatings} /> : null}
        {variant !== 'others' && !isImage ? (
          <>
            <div className={BACKDROP_CLASS} />
            <div className={PLAY_OVERLAY_CLASS}>
              {/* Matches the Discover card's hover mark. It stays a span rather
                  than a button because the whole card is already a link, and a
                  nested button would be invalid inside it. */}
              <span className={CARD_PLAY_ACTION_CLASS}>
                <CardPlayContent />
              </span>
            </div>
          </>
        ) : null}
        {variant !== 'others' && newBadge && (
          <span className="pointer-events-none absolute inset-x-2 bottom-0 z-10 mx-auto w-fit rounded-t bg-red-600 px-3 py-1 text-center text-xs font-semibold text-white">
            {newBadge.label}
          </span>
        )}
      </div>
      <div className="mt-2 shrink-0 overflow-hidden text-left">
        <h4 className={variant === 'others'
          ? 'line-clamp-2 min-h-[2rem] w-full break-all text-center text-xs font-normal leading-snug text-[var(--loom-text)]'
          : 'line-clamp-2 text-sm font-semibold leading-tight text-[var(--loom-text)]'}>{displayTitle}</h4>
        {variant !== 'others' && (metaLine || item.contentRating) && (
          <div className="loom-poster-meta mt-1.5 flex min-w-0 items-center gap-x-1.5 gap-y-1">
            {metaLine && <p className="min-w-0 truncate text-xs text-[var(--loom-muted)]">{metaLine}</p>}
            {item.contentRating && (
              <ContentRatingBadge rating={item.contentRating} className="shrink-0 bg-[var(--loom-surface-3)]" />
            )}
          </div>
        )}
      </div>
    </>
  );

  return (
    <div className={ROOT_CLASS[variant] + ' relative'} draggable={variant !== 'others'}
      onDragStart={event => {
        if (variant === 'others') return;
        event.stopPropagation();
        event.dataTransfer.clearData();
        event.dataTransfer.setData('application/x-loom-title', item.id);
        event.dataTransfer.effectAllowed = 'copyMove';
      }}
      onContextMenu={event => {
        if (variant === 'others') return;
        event.preventDefault();
        openTools('Preview', item.id);
      }}
      onKeyDown={event => {
        if (event.key !== ' ' || variant === 'others' || (event.target as HTMLElement).closest('button')) return;
        event.preventDefault();
        openTools('Preview', item.id);
      }}>
      {onPlay ? (
        <button type="button" data-search-result onClick={() => onPlay(item)} className="flex h-full w-full flex-col">
          {cardContent}
        </button>
      ) : (
        <Link to={mediaLink(item)} state={{ from, artwork: routeArtwork }} className="flex h-full w-full flex-col">
          {cardContent}
        </Link>
      )}
      {variant !== 'others' ? (
        <WatchedToggle
          watched={watched}
          onToggle={toggleWatched}
          className="loom-poster-watched-toggle absolute left-2 top-2 z-20"
          iconClassName="h-4 w-4"
          size="compact"
        />
      ) : null}
    </div>
  );
});

export default MediaPosterCard;
