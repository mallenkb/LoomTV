import { useEffect, useRef, useState } from 'react';
import SeekPreviewCache from './SeekPreviewCache';
import { formatTime } from './helpers';

export default function SeekHoverPreview({ filePath, duration, sliderRef, visible }: {
  filePath: string;
  visible: boolean;
  duration: number;
  sliderRef: React.RefObject<HTMLDivElement | null>;
}) {
  const [hover, setHover] = useState<{ seconds: number; left: number; width: number; showThumbnail: boolean } | null>(null);
  const cache = useRef<SeekPreviewCache | null>(null);
  const [image, setImage] = useState<ReturnType<SeekPreviewCache['nearest']>>(null);
  const target = useRef<number | null>(null);
  const animation = useRef<number | null>(null);

  useEffect(() => {
    const previews = new SeekPreviewCache(filePath, duration, () => {
      if (target.current !== null) setImage(previews.nearest(target.current));
    });
    cache.current = previews;
    const trim = () => {
      if (animation.current !== null) cancelAnimationFrame(animation.current);
      animation.current = null;
      previews.trim();
      target.current = null;
      setHover(null);
      setImage(null);
    };
    const onVisibility = () => { if (document.hidden) trim(); };
    const unsubscribe = window.desktopApi?.onMemoryTrim?.(trim);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      unsubscribe?.();
      document.removeEventListener('visibilitychange', onVisibility);
      if (animation.current !== null) cancelAnimationFrame(animation.current);
      animation.current = null;
      previews.dispose();
      cache.current = null;
    };
  }, [filePath, duration]);

  useEffect(() => {
    let thumbnailSuspended = false;
    const hide = () => {
      if (animation.current !== null) cancelAnimationFrame(animation.current);
      animation.current = null;
      cache.current?.suspend();
      target.current = null;
      setImage(null);
      thumbnailSuspended = false;
      setHover(null);
    };
    const slider = sliderRef.current;
    if (!visible || !slider) {
      hide();
      return;
    }
    let latestX = 0;
    const move = (event: PointerEvent) => {
      // The slider captures drag events; this preview never issues seek commands.
      if (document.hidden || event.buttons > 1) { hide(); return; }
      latestX = event.clientX;
      if (animation.current !== null) return;
      animation.current = requestAnimationFrame(() => {
        animation.current = null;
        const bounds = slider.getBoundingClientRect();
        if (bounds.width <= 0) return;
        const x = Math.max(0, Math.min(bounds.width, latestX - bounds.left));
        const width = Math.min(168, bounds.width);
        const seconds = x / bounds.width * duration;
        const showThumbnail = slider.dataset.scrubPreview !== 'native';
        target.current = showThumbnail ? seconds : null;
        setImage(showThumbnail ? cache.current?.nearest(seconds) ?? null : null);
        if (showThumbnail) cache.current?.request(seconds);
        else if (!thumbnailSuspended) cache.current?.suspend();
        thumbnailSuspended = !showThumbnail;
        setHover({
          seconds,
          left: Math.max(width / 2, Math.min(bounds.width - width / 2, x)),
          width,
          showThumbnail,
        });
      });
    };
    slider.addEventListener('pointermove', move, { passive: true });
    slider.addEventListener('pointerdown', move, { passive: true });
    slider.addEventListener('pointerleave', hide);
    slider.addEventListener('lostpointercapture', hide);
    slider.addEventListener('pointercancel', hide);
    window.addEventListener('blur', hide);
    return () => {
      if (animation.current !== null) cancelAnimationFrame(animation.current);
      animation.current = null;
      slider.removeEventListener('pointermove', move);
      slider.removeEventListener('pointerleave', hide);
      slider.removeEventListener('pointerdown', move);
      slider.removeEventListener('lostpointercapture', hide);
      slider.removeEventListener('pointercancel', hide);
      window.removeEventListener('blur', hide);
    };
  }, [duration, sliderRef, visible]);

  if (!hover || !visible) return null;
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute bottom-full z-20 mb-3 flex -translate-x-1/2 flex-col items-center gap-2"
      style={{ left: hover.left, width: hover.width }}
    >
      {hover.showThumbnail && (
        <div className="aspect-video w-full overflow-hidden rounded-lg border-2 border-white/80 bg-black/80 shadow-lg">
          {image && (
            <img
              src={image.url}
              alt=""
              draggable={false}
              className="h-full w-full object-contain"
            />
          )}
        </div>
      )}
      <div className="rounded-full bg-black/55 px-3 py-1 text-center text-xs font-semibold tabular-nums text-white shadow-md backdrop-blur-md">
        {formatTime(hover.seconds)}
      </div>
    </div>
  );
}
