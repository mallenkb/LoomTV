import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Play, Star, X } from 'lucide-react';
import SafeArtwork from '../SafeArtwork';
import { WatchedSolidIcon } from '../LoomIcons';
import { desktopApi } from '@/lib/desktopApi';
import { isWatched, progressFraction } from '@/lib/progress';
import { ScrollArea } from '../ui/scroll-area';
import { clampSidePanelWidth, epCode, getStoredDuration, isInProgress } from './helpers';
import type { EpisodeFile, EpisodeMeta } from './types';
import { episodeFileKey, indexEpisodeFiles } from './episodeIndex';
import SharedListHighlight from '../SharedListHighlight';

interface PlayerEpisodePanelProps {
  sourceMode?: boolean;
  episodePanelWidth: number;
  setEpisodePanelWidth: React.Dispatch<React.SetStateAction<number>>;
  startSidePanelResize: (
    event: React.MouseEvent<HTMLDivElement>,
    currentWidth: number,
    setWidth: React.Dispatch<React.SetStateAction<number>>,
  ) => void;
  title: string;
  onClose: () => void;
  tick: number;
  sortedSeasons: number[];
  groupedEpisodes: Record<number, EpisodeMeta[]>;
  episodeFiles: EpisodeFile[];
  currentSeason: number;
  currentEpisode: number;
  duration: number;
  position: number;
  displayEpisodeTitle: (season: number, episode: number, rawTitle?: string, filePath?: string) => string;
  goToEpisode: (season: number, episode: number) => void;
}

function runtimeLabel(secs?: number): string {
  if (!secs || !Number.isFinite(secs) || secs <= 0) return '';
  const totalMinutes = Math.max(1, Math.round(secs / 60));
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function seasonCode(season: number): string {
  return `S${String(Math.max(0, season)).padStart(2, '0')}`;
}

function EpisodeThumbnail({
  nearViewport,
  code,
  episode,
  file,
  title,
}: {
  nearViewport: boolean;
  code: string;
  episode: EpisodeMeta;
  file?: EpisodeFile;
  title: string;
}) {
  const [generated, setGenerated] = useState<{ path: string; url: string } | null>(null);
  const filePath = file?.filePath || '';
  const existingThumbnail = episode.still || file?.still || file?.thumbnail || '';
  const generatedThumbnail = generated?.path === filePath ? generated.url : '';

  useEffect(() => {
    if (!nearViewport || !filePath || filePath.startsWith('addon-video:') || existingThumbnail || generatedThumbnail) return;
    let cancelled = false;
    void desktopApi.getThumbnail(filePath, '00:03:00')
      .then(({ url }) => {
        if (!cancelled && url) setGenerated({ path: filePath, url });
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [existingThumbnail, filePath, generatedThumbnail, nearViewport]);

  const sources = useMemo(() => [
    episode.still,
    file?.still,
    file?.thumbnail,
    generatedThumbnail,
  ].filter(Boolean) as string[], [episode.still, file?.still, file?.thumbnail, generatedThumbnail]);

  return (
    <SafeArtwork
      src={sources}
      alt={`${title} thumbnail`}
      className="aspect-video w-full rounded-[8px] bg-white/[0.04]"
      imgClassName="object-cover"
      fallback={(
        <div className="absolute inset-0 grid place-items-center bg-white/[0.03]">
          <span className="font-mono text-[10px] font-medium text-[var(--loom-muted)]">{code}</span>
        </div>
      )}
    />
  );
}

interface PlayerEpisodeRowProps {
  sourceMode?: boolean;
  episode: EpisodeMeta;
  file?: EpisodeFile;
  isCurrent: boolean;
  currentDuration?: number;
  currentPosition?: number;
  progressRevision: number;
  displayEpisodeTitle: PlayerEpisodePanelProps['displayEpisodeTitle'];
  goToEpisode: PlayerEpisodePanelProps['goToEpisode'];
  buttonRef?: RefObject<HTMLButtonElement | null>;
}

const PlayerEpisodeRow = memo(function PlayerEpisodeRow({
  sourceMode = false,
  episode,
  file,
  isCurrent,
  currentDuration,
  currentPosition,
  progressRevision,
  displayEpisodeTitle,
  goToEpisode,
  buttonRef,
}: PlayerEpisodeRowProps) {
  const epPath = file?.filePath;
  const thumbnailRef = useRef<HTMLSpanElement | null>(null);
  const [isNearViewport, setIsNearViewport] = useState(false);
  const [probe, setProbe] = useState<{ filePath: string; duration: number } | null>(null);
  const savedDuration = file?.localMetadata?.durationSeconds || (epPath ? getStoredDuration(epPath) : 0);
  const epDur = (isCurrent && currentDuration && currentDuration > 0 ? currentDuration : 0)
    || savedDuration || (probe && probe.filePath === epPath ? probe.duration : 0);

  useEffect(() => {
    const thumbnail = thumbnailRef.current;
    if (!thumbnail || typeof IntersectionObserver === 'undefined') {
      setIsNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        setIsNearViewport(true);
        observer.disconnect();
      }
    }, { rootMargin: '480px 0px' });
    observer.observe(thumbnail);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!isNearViewport || sourceMode || !epPath || epPath.startsWith('addon-video:')
      || savedDuration > 0 || probe?.filePath === epPath
      || (isCurrent && currentDuration && currentDuration > 0)) return;
    let cancelled = false;
    void desktopApi.media.probe(epPath).then((result) => {
      const duration = (result.data as { durationSeconds?: unknown } | undefined)?.durationSeconds;
      if (!cancelled && result.ok && typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
        setProbe({ filePath: epPath, duration });
      }
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [currentDuration, epPath, isCurrent, isNearViewport, probe?.filePath, savedDuration, sourceMode]);
  const episodeTitle = displayEpisodeTitle(episode.season, episode.number, episode.title, epPath);
  const watched = !sourceMode && epPath ? isWatched(epPath, epDur) : false;
  const inProgress = !sourceMode && epPath ? isInProgress(epPath, epDur) : false;
  const episodeRating = !sourceMode && Number.isFinite(episode.rating) && episode.rating > 0 ? episode.rating : 0;
  const code = sourceMode ? `Source ${episode.number}` : epCode(episode.season, episode.number);
  const runtime = sourceMode ? '' : runtimeLabel(epDur);
  const progFrac = isCurrent && currentDuration && currentDuration > 0
    ? (currentPosition || 0) / currentDuration
    : epPath
      ? progressFraction(epPath, epDur)
      : 0;
  void progressRevision;

  return (
    <button
      ref={buttonRef}
      type="button"
      disabled={!file}
      onClick={() => file && goToEpisode(episode.season, episode.number)}
      aria-label={`${isCurrent ? 'Now playing. ' : ''}${code}: ${episodeTitle}${runtime ? `. Runtime ${runtime}.` : ''}${watched ? '. Watched.' : inProgress ? '. In progress.' : ''}${!file ? '. File unavailable.' : ''}`}
      aria-current={isCurrent ? 'true' : undefined}
      data-shared-highlight-item
      data-shared-highlight-id={`${episode.season}-${episode.number}`}
      className={`group relative z-10 flex w-full items-center gap-3.5 px-5 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--loom-accent)]
        ${!file ? 'cursor-not-allowed opacity-30' : ''}`}
    >
      <span ref={thumbnailRef} className="relative block w-32 shrink-0 overflow-hidden rounded-[8px]">
        <EpisodeThumbnail
          nearViewport={isNearViewport}
          code={code}
          episode={episode}
          file={file}
          title={episodeTitle}
        />
        {file && !isCurrent && !watched && (
          <span className="absolute inset-0 grid place-items-center rounded-[inherit] bg-black/45 opacity-0 transition-opacity group-hover:opacity-100">
            <span className="grid h-8 w-8 place-items-center rounded-full bg-white/95 shadow-lg">
              <Play className="ml-0.5 h-3.5 w-3.5 fill-black text-black" />
            </span>
          </span>
        )}
        {isCurrent && (
          <span className="pointer-events-none absolute inset-0 z-10 grid place-items-center rounded-[inherit] bg-black/30">
            <span className="grid h-8 w-8 place-items-center rounded-full bg-white/95 shadow-lg">
              <Play className="ml-0.5 h-3.5 w-3.5 fill-black text-black" aria-hidden="true" />
            </span>
          </span>
        )}
        {watched && !isCurrent && (
          <span className="pointer-events-none absolute inset-0 z-10 grid place-items-center rounded-[inherit] bg-black/35">
            <WatchedSolidIcon
              role="img"
              aria-label="Watched"
              className="h-6 w-6 text-emerald-500 drop-shadow-[0_1px_4px_rgba(0,0,0,0.6)]"
            />
          </span>
        )}
        {runtime && (
          <span className="absolute bottom-1.5 right-1.5 rounded bg-black/75 px-1.5 py-1 text-[11px] font-medium leading-none tabular-nums text-white">
            {runtime}
          </span>
        )}
        {!watched && (inProgress || isCurrent) && progFrac > 0 && (
          <span className="absolute inset-x-0 bottom-0 h-[3px] overflow-hidden bg-white/20">
            <span
              className="block h-full bg-[var(--loom-accent)]"
              style={{ width: `${Math.min(100, progFrac * 100)}%` }}
            />
          </span>
        )}
      </span>

      <span className="min-w-0 flex-1">
        <span className="flex items-start justify-between gap-2">
          <span className={`min-w-0 break-words text-[13px] font-medium leading-snug ${isCurrent ? 'font-semibold text-[var(--loom-active-text)]' : 'text-white'}`}>
            {sourceMode ? episodeTitle : `${episode.number}. ${episodeTitle}`}
          </span>
          {episodeRating > 0 && (
            <span className="flex shrink-0 items-center gap-1 rounded-full bg-[var(--loom-rating-surface)] px-1.5 py-0.5 text-[10px] font-semibold tabular-nums leading-none text-[var(--loom-rating)]">
              <Star className="h-2.5 w-2.5 fill-current" />
              {episodeRating.toFixed(1)}
            </span>
          )}
        </span>
        {episode.summary ? (
          <span className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-[var(--loom-muted)]">
            {episode.summary}
          </span>
        ) : (
          <span className="mt-1 block font-mono text-[10px] text-[var(--loom-muted)]/70">
            {code}
          </span>
        )}
      </span>
    </button>
  );
});

export default function PlayerEpisodePanel({
  sourceMode = false,
  episodePanelWidth,
  setEpisodePanelWidth,
  startSidePanelResize,
  title,
  onClose,
  tick,
  sortedSeasons,
  groupedEpisodes,
  episodeFiles,
  currentSeason,
  currentEpisode,
  duration,
  position,
  displayEpisodeTitle,
  goToEpisode,
}: PlayerEpisodePanelProps) {
  const hasMultipleSeasons = sortedSeasons.length > 1;
  const defaultSeason = sortedSeasons.includes(currentSeason)
    ? currentSeason
    : sortedSeasons[0] ?? currentSeason;
  // Season currently in view in the scroll list; drives the tab highlight.
  const [activeSeason, setActiveSeason] = useState(defaultSeason);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const sectionRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const tabRefs = useRef<Record<number, HTMLButtonElement | null>>({});
  const currentEpisodeRef = useRef<HTMLButtonElement | null>(null);
  const totalEpisodeCount = sortedSeasons.reduce(
    (count, season) => count + (groupedEpisodes[season] || []).length,
    0,
  );
  const episodeFileByCode = useMemo(() => indexEpisodeFiles(episodeFiles), [episodeFiles]);

  const handleScroll = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    // The section whose top has crossed the viewport top (offset by the
    // sticky header height) is the one the user is looking at.
    const threshold = viewport.scrollTop + 48;
    let inView = sortedSeasons[0] ?? defaultSeason;
    for (const season of sortedSeasons) {
      const section = sectionRefs.current[season];
      if (section && section.offsetTop <= threshold) inView = season;
    }
    setActiveSeason(inView);
  }, [defaultSeason, sortedSeasons]);

  const jumpToSeason = useCallback((season: number) => {
    const viewport = viewportRef.current;
    const section = sectionRefs.current[season];
    if (!viewport || !section) return;
    setActiveSeason(season);
    viewport.scrollTo({ top: section.offsetTop, behavior: 'smooth' });
  }, []);

  // Keep the active season tab visible as the list scrolls past seasons.
  useEffect(() => {
    tabRefs.current[activeSeason]?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
  }, [activeSeason]);

  // On open, bring the currently playing episode into view.
  useEffect(() => {
    const viewport = viewportRef.current;
    const target = currentEpisodeRef.current;
    if (!viewport || !target) return;
    viewport.scrollTop = Math.max(0, target.offsetTop - viewport.clientHeight / 2 + target.clientHeight / 2);
    handleScroll();
  }, [handleScroll]);

  return (
    <aside
      aria-label={`${title} ${sourceMode ? 'sources' : 'episodes'}`}
      className="loom-no-drag player-side-panel absolute inset-y-0 right-0 z-50 flex flex-col border-l border-white/10 bg-[#111] shadow-2xl"
      style={{ width: clampSidePanelWidth(episodePanelWidth), maxWidth: '40vw' }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <div
        className="absolute left-0 top-0 z-20 flex h-full w-3 -translate-x-1/2 cursor-col-resize items-center justify-center group"
        onMouseDown={(event) => startSidePanelResize(event, episodePanelWidth, setEpisodePanelWidth)}
        title="Drag to resize"
      >
        <span className="h-12 w-1 rounded-full bg-[var(--loom-accent)]/70 opacity-0 transition-opacity group-hover:opacity-100" />
      </div>

      <div className="flex items-start justify-between gap-3 px-5 pb-3 pt-4">
        <div className="min-w-0">
          <p className="truncate text-base font-semibold tracking-tight text-white">{title}</p>
          <p className="mt-0.5 text-[11px] text-[var(--loom-muted)]">
            {!sourceMode && hasMultipleSeasons ? `${sortedSeasons.length} seasons · ` : ''}
            {totalEpisodeCount} {sourceMode ? 'sources' : 'episodes'}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-[var(--loom-muted)] transition-colors hover:bg-white/10 hover:text-white"
          aria-label={`Close ${sourceMode ? 'source' : 'episode'} panel`}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {!sourceMode && hasMultipleSeasons && (
        <div className="border-b border-white/[0.07] px-4 pb-3">
          <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1">
            {sortedSeasons.map((season) => {
              const isActive = season === activeSeason;
              const isCurrentSeason = season === currentSeason;
              const seasonEpisodeCount = (groupedEpisodes[season] || []).length;

              return (
                <button
                  key={season}
                  type="button"
                  ref={(node) => {
                    tabRefs.current[season] = node;
                  }}
                  onClick={() => jumpToSeason(season)}
                  title={isCurrentSeason ? `${seasonCode(season)} · now playing` : undefined}
                  aria-pressed={isActive}
                  aria-label={`${seasonCode(season)}, ${seasonEpisodeCount} episodes${isCurrentSeason ? ', now playing' : ''}`}
                  className={`relative z-10 flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] font-semibold tracking-tight transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--loom-accent)]
                    ${isActive ? 'bg-white text-neutral-950' : 'bg-white/[0.06] text-white/70 hover:bg-white/10 hover:text-white'}
                  `}
                >
                  {isCurrentSeason && (
                    <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--loom-accent)]" />
                  )}
                  <span>{seasonCode(season)}</span>
                  <span className={`text-[10px] font-medium tabular-nums ${isActive ? 'text-neutral-950/60' : 'text-white/45'}`}>
                    {seasonEpisodeCount}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <ScrollArea className="flex-1" ref={viewportRef} onScroll={handleScroll}>
        <SharedListHighlight
          activeId={`${currentSeason}-${currentEpisode}`}
          preserveActiveOnHover
          className="loom-shared-highlight-player-episodes"
        >
          {tick >= 0 && sortedSeasons.map((season) => (
            <div
              key={season}
              ref={(node) => {
                sectionRefs.current[season] = node;
              }}
            >
              <div className="sticky top-0 z-20 flex items-baseline justify-between border-b border-white/[0.07] bg-[#111]/90 px-5 py-2.5 backdrop-blur-md">
                <span className="text-xs font-semibold text-white">
                  {sourceMode ? 'Sources' : season === 0 ? 'Specials' : `Season ${season}`}
                </span>
                <span className="text-[10px] font-medium text-[var(--loom-muted)]">
                  {(groupedEpisodes[season] || []).length} {sourceMode ? 'sources' : 'episodes'}
                </span>
              </div>
              {(groupedEpisodes[season] || []).map((ep) => {
                const file = episodeFileByCode.get(episodeFileKey(ep.season, ep.number));
                const isCurrent = ep.season === currentSeason && ep.number === currentEpisode;
                return (
                  <PlayerEpisodeRow
                    key={`${ep.season}-${ep.number}`}
                    sourceMode={sourceMode}
                    episode={ep}
                    file={file}
                    isCurrent={isCurrent}
                    currentDuration={isCurrent ? duration : undefined}
                    currentPosition={isCurrent ? position : undefined}
                    progressRevision={tick}
                    displayEpisodeTitle={displayEpisodeTitle}
                    goToEpisode={goToEpisode}
                    buttonRef={isCurrent ? currentEpisodeRef : undefined}
                  />
                );
              })}
            </div>
          ))}
        </SharedListHighlight>
      </ScrollArea>
    </aside>
  );
}
