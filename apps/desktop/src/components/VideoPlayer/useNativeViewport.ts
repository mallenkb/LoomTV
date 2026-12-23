import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import { desktopApi } from '@/lib/desktopApi';
import type { PlaybackControlBackdrop, PlaybackViewport, SubtitleBlurRegion } from '@/shared/playbackProtocol';

export function useNativeViewport(
  element: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  sessionId: string | null,
) {
  const blur = useRef<SubtitleBlurRegion | null>(null);
  const controls = useRef<PlaybackControlBackdrop[]>([]);
  const frame = useRef<number | null>(null);
  const sent = useRef<PlaybackViewport | null>(null);

  const cancel = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }, []);

  const commit = useCallback(
    async (force: boolean) => {
      cancel();
      if (!enabled) return true;
      const rect = element.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return false;
      const previous = sent.current;
      if (
        !force &&
        previous &&
        previous.x === rect.left &&
        previous.y === rect.top &&
        previous.width === rect.width &&
        previous.height === rect.height &&
        previous.subtitleBlur === blur.current &&
        previous.controlBackdrops === controls.current
      )
        return true;

      const viewport: PlaybackViewport = {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
        subtitleBlur: blur.current,
        controlBackdrops: controls.current,
      };
      sent.current = viewport;
      const ok = await desktopApi.libvlc.setViewport(viewport).catch(() => false);
      if (!ok && sent.current === viewport) sent.current = null;
      return ok;
    },
    [cancel, element, enabled],
  );

  const schedule = useCallback(() => {
    if (!enabled || frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      void commit(false);
    });
  }, [commit, enabled]);

  // First layout and fullscreen handshakes must reach the host immediately.
  // Subsequent resize, subtitle and control measurements share one frame.
  const syncNativeViewport = useCallback(() => commit(true), [commit]);
  useLayoutEffect(() => {
    if (!enabled) return;
    void syncNativeViewport();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
    if (element.current) observer?.observe(element.current);
    window.addEventListener('resize', schedule);
    return () => {
      cancel();
      sent.current = null;
      observer?.disconnect();
      window.removeEventListener('resize', schedule);
    };
  }, [cancel, element, enabled, schedule, sessionId, syncNativeViewport]);

  const syncNativeSubtitleBlur = useCallback(
    (region: SubtitleBlurRegion | null) => {
      const rect = region && element.current?.getBoundingClientRect();
      const next =
        region && rect
          ? {
              ...region,
              lines: region.lines.map((line) => ({ ...line, x: line.x - rect.left, y: line.y - rect.top })),
            }
          : null;
      if (JSON.stringify(next) === JSON.stringify(blur.current)) return;
      blur.current = next;
      schedule();
    },
    [element, schedule],
  );

  const syncNativeControlBackdrops = useCallback(
    (regions: PlaybackControlBackdrop[]) => {
      controls.current = regions;
      schedule();
    },
    [schedule],
  );

  return { schedule, syncNativeViewport, syncNativeSubtitleBlur, syncNativeControlBackdrops };
}
