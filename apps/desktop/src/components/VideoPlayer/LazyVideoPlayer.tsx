import { lazy, Suspense, useLayoutEffect, useState, type ComponentProps } from 'react';

type VideoPlayerComponent = (typeof import('../VideoPlayer'))['default'];
let loadedVideoPlayer: VideoPlayerComponent | null = null;
const loadVideoPlayer = () => import('../VideoPlayer').then((module) => {
  loadedVideoPlayer = module.default;
  return module;
});
const PendingVideoPlayer = lazy(loadVideoPlayer);

// Parse the player while the library screen is idle so clicking Play does not
// have to download and evaluate the largest renderer chunk first.
if (typeof window !== 'undefined') {
  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(() => { void loadVideoPlayer(); }, { timeout: 1_500 });
  } else {
    globalThis.setTimeout(() => { void loadVideoPlayer(); }, 0);
  }
}

type LazyVideoPlayerProps = ComponentProps<VideoPlayerComponent>;

function PlayerLoadingFallback() {
  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black">
      <p className="loom-player-opening text-sm text-white/80" role="status" aria-live="polite">
        Opening video...
      </p>
    </div>
  );
}

export default function LazyVideoPlayer(props: LazyVideoPlayerProps) {
  // `lazy` suspends on its first render even when the chunk is in memory, and
  // React then keeps the fallback up for 300 ms. Skip it once the chunk loads.
  const [VideoPlayer] = useState(() => loadedVideoPlayer ?? PendingVideoPlayer);
  useLayoutEffect(() => {
    document.documentElement.classList.add('loom-player-open');
    return () => document.documentElement.classList.remove('loom-player-open');
  }, []);
  return (
    <Suspense fallback={<PlayerLoadingFallback />}>
      <VideoPlayer {...props} />
    </Suspense>
  );
}
