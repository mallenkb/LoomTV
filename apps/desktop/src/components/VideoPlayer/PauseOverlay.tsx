import { memo, useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Star } from 'lucide-react';
import { epCode } from './helpers';
import { normalizeIptvLogoUrl } from '@/shared/iptvLogoUrl';

type PauseOverlayProps = {
  visible: boolean;
  title: string;
  logoSources: string[];
  hasEpisodes: boolean;
  currentSeason: number;
  currentEpisode: number;
  episodeTitle: string;
  rating: number;
  isLiveStream?: boolean;
  centered?: boolean;
};

function PauseOverlay({
  visible,
  title,
  logoSources,
  hasEpisodes,
  currentSeason,
  currentEpisode,
  episodeTitle,
  rating,
  isLiveStream = false,
  centered = false,
}: PauseOverlayProps) {
  const [logoIndex, setLogoIndex] = useState(0);
  const logoSourceKey = logoSources.join('\n');
  useEffect(() => setLogoIndex(0), [logoSourceKey, visible]);
  const logoSource = isLiveStream
    ? normalizeIptvLogoUrl(logoSources[logoIndex])
    : logoSources[logoIndex] || '';

  return (
    <div className="pointer-events-none absolute inset-0 z-10 overflow-hidden" aria-hidden="true">
      <AnimatePresence>
        {visible && (
          <motion.div
            key="pause-overlay"
            className={centered ? 'absolute inset-0 flex flex-col items-center justify-center px-6 py-32 text-center text-white' : 'absolute bottom-32 left-6 right-6 flex max-w-2xl flex-col items-start text-white sm:bottom-36'}
            style={{ textShadow: '0 1px 4px rgb(0 0 0 / 90%), 0 3px 12px rgb(0 0 0 / 60%)' }}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 4 }}
            transition={{ duration: 0.15, ease: [0.22, 1, 0.36, 1] }}
          >
            {logoSource ? (
              <img
                key={logoSource}
                src={logoSource}
                alt={title}
                decoding="async"
                referrerPolicy="no-referrer"
                className={`${centered ? 'mb-2 h-auto max-h-32 w-[min(28rem,70vw)]' : `${isLiveStream ? 'mb-3 h-[6.2rem] max-h-[20vh]' : 'mb-4 h-40 max-h-[28vh]'} w-[min(48rem,84vw)]`} object-contain ${centered ? 'object-center' : 'object-left-bottom'} drop-shadow-[0_3px_18px_rgba(0,0,0,0.75)]`}
                onError={(event) => {
                  event.currentTarget.style.display = 'none';
                  setLogoIndex((index) => index + 1);
                }}
              />
            ) : (
              <h2 className="mb-2 max-w-[min(34rem,78vw)] text-4xl font-black uppercase leading-none tracking-normal drop-shadow-[0_3px_18px_rgba(0,0,0,0.75)] sm:text-5xl">
                {title}
              </h2>
            )}
            {isLiveStream && logoSources.length > 0 ? (
              <h2 className="mb-2 max-w-[min(46rem,84vw)] text-3xl font-black uppercase leading-none tracking-normal drop-shadow-[0_3px_18px_rgba(0,0,0,0.75)] sm:text-4xl">
                {title}
              </h2>
            ) : null}
            {!centered && !hasEpisodes && !isLiveStream && logoSource && (
              <h2 className="mb-2 max-w-[min(46rem,84vw)] text-2xl font-semibold leading-tight drop-shadow-[0_3px_18px_rgba(0,0,0,0.75)] sm:text-3xl">
                {title}
              </h2>
            )}
            {(hasEpisodes || episodeTitle) && (
              <div className="flex max-w-3xl min-w-0 flex-wrap items-center gap-x-3 gap-y-2 text-white">
                {hasEpisodes && (
                  <span className="shrink-0 text-[24px] font-semibold leading-tight text-white/85">
                    {epCode(currentSeason, currentEpisode)}
                  </span>
                )}
                {episodeTitle && (
                  <span className="min-w-[8rem] flex-1 truncate text-[24px] font-bold leading-tight">
                    {episodeTitle}
                  </span>
                )}
                {rating > 0 && (
                  <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--loom-rating-surface)] px-3 py-1 text-sm font-bold leading-none text-[var(--loom-rating)] shadow-[0_4px_16px_rgba(0,0,0,0.35)]">
                    <Star className="h-4 w-4 fill-current" />
                    {rating.toFixed(1)}
                  </span>
                )}
              </div>
            )}
            {rating > 0 && !hasEpisodes && !episodeTitle && (
              <span className={`${centered ? '' : 'mt-3'} inline-flex items-center gap-1.5 rounded-full bg-[var(--loom-rating-surface)] px-3 py-1 text-sm font-bold text-[var(--loom-rating)] shadow-[0_4px_16px_rgba(0,0,0,0.35)]`}>
                <Star className="h-4 w-4 fill-current" />
                {rating.toFixed(1)}
              </span>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export default memo(PauseOverlay);
