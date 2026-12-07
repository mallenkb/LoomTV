import type React from 'react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';

const NATIVE_SCRUB_PREVIEW_INTERVAL_MS = 50;
const SCRUB_HOLD_MS = 140;
const WINDOW_POINTER_OPTIONS = { capture: true };

type PlayerScrubbingInput = {
  duration: number;
  getScrubPreview: () => ((targetSeconds: number, precise?: boolean) => Promise<void>) | undefined;
  refineKeyframes?: boolean;
  isScrubbingRef: React.RefObject<boolean>;
  playbackPositionRef: React.RefObject<number>;
  scopeKey: string;
  seekTo: (targetSeconds: number) => void;
  previewPlaybackPosition: (position: number | null, duration?: number) => void;
};

export function usePlayerScrubbing({
  duration,
  getScrubPreview,
  refineKeyframes,
  isScrubbingRef,
  playbackPositionRef,
  scopeKey,
  seekTo,
  previewPlaybackPosition,
}: PlayerScrubbingInput) {
  const [isScrubbing, setIsScrubbing] = useState(false);
  const cleanupScrubRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => () => cleanupScrubRef.current?.(), [scopeKey]);

  const handleProgressPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (!(duration > 0) || event.button !== 0 || cleanupScrubRef.current) return;
    const bar = event.currentTarget;
    const pointerId = event.pointerId;
    const { left, width } = bar.getBoundingClientRect();
    if (width <= 0) return;

    event.preventDefault();
    bar.setPointerCapture(pointerId);
    const positionAt = (clientX: number) =>
      Math.min(1, Math.max(0, (clientX - left) / width)) * duration;
    const originalPosition = playbackPositionRef.current;
    const requestPreview = getScrubPreview();
    let pendingPosition = positionAt(event.clientX);
    let previewFrame: number | null = null;
    let pressFrame: number | null = null;
    let pressedPosition: number | null = null;
    let nativePreviewTimer: ReturnType<typeof setTimeout> | null = null;
    let holdTimer: ReturnType<typeof setTimeout> | null = null;
    let lastPreviewAt = -Infinity;
    let lastPreviewPosition: number | null = null;

    isScrubbingRef.current = true;
    setIsScrubbing(true);
    bar.dataset.scrubbing = 'true';
    if (requestPreview) bar.dataset.scrubPreview = 'native';
    previewPlaybackPosition(pendingPosition, duration);

    // Let a stationary mouse press start decoding on the next frame. The
    // release normally comes tens of milliseconds later. Touch, remote media
    // and the end of an episode stay release-only so a cancel cannot skip it.
    const grabbedThumb = Math.abs(pendingPosition - originalPosition) * width / duration <= 5;
    if (requestPreview && event.pointerType === 'mouse' && !grabbedThumb && pendingPosition < duration - 2) {
      pressFrame = requestAnimationFrame(() => {
        pressFrame = null;
        pressedPosition = pendingPosition;
        isScrubbingRef.current = false;
        seekTo(pressedPosition);
      });
    }

    const flushNativePreview = () => {
      nativePreviewTimer = null;
      if (!requestPreview || pendingPosition === lastPreviewPosition) return;
      lastPreviewAt = performance.now();
      lastPreviewPosition = pendingPosition;
      // A failed preview doesn't prevent the release seek from trying the exact target.
      void requestPreview(pendingPosition).catch(() => undefined);
      if (refineKeyframes) {
        // A keyframe can be seconds away from the pointer on a long GOP.
        // Decode the precise frame once the drag settles, even before release.
        if (holdTimer !== null) clearTimeout(holdTimer);
        const target = pendingPosition;
        holdTimer = setTimeout(() => {
          holdTimer = null;
          if (pendingPosition === target) void requestPreview(target, true).catch(() => undefined);
        }, SCRUB_HOLD_MS);
      }
    };

    const paintPreview = () => {
      previewFrame = null;
      previewPlaybackPosition(pendingPosition, duration);
      if (!requestPreview || pendingPosition === lastPreviewPosition || nativePreviewTimer !== null) return;
      const delay = NATIVE_SCRUB_PREVIEW_INTERVAL_MS - (performance.now() - lastPreviewAt);
      if (delay <= 0) flushNativePreview();
      else nativePreviewTimer = setTimeout(flushNativePreview, delay);
    };

    const handleMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      const position = positionAt(moveEvent.clientX);
      if (position === pendingPosition) return;
      if (pressFrame !== null) {
        cancelAnimationFrame(pressFrame);
        pressFrame = null;
      }
      isScrubbingRef.current = true;
      pendingPosition = position;
      previewFrame ??= requestAnimationFrame(paintPreview);
    };

    const cleanup = () => {
      cleanupScrubRef.current = null;
      if (pressFrame !== null) cancelAnimationFrame(pressFrame);
      if (previewFrame !== null) cancelAnimationFrame(previewFrame);
      if (nativePreviewTimer !== null) clearTimeout(nativePreviewTimer);
      if (holdTimer !== null) clearTimeout(holdTimer);
      window.removeEventListener('pointermove', handleMove, WINDOW_POINTER_OPTIONS);
      window.removeEventListener('pointerup', handleUp, WINDOW_POINTER_OPTIONS);
      window.removeEventListener('pointercancel', handleCancel, WINDOW_POINTER_OPTIONS);
      bar.removeEventListener('lostpointercapture', handleCancel);
      window.removeEventListener('blur', cancelScrub);
      if (bar.hasPointerCapture(pointerId)) bar.releasePointerCapture(pointerId);
      delete bar.dataset.scrubbing;
      delete bar.dataset.scrubPreview;
      isScrubbingRef.current = false;
      setIsScrubbing(false);
      previewPlaybackPosition(null);
    };

    const cancelScrub = () => {
      cleanup();
      if (pressedPosition !== null || lastPreviewPosition !== null) seekTo(originalPosition);
    };

    const handleCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId === pointerId) cancelScrub();
    };

    const handleUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return;
      const target = positionAt(upEvent.clientX);
      const alreadySent = pressedPosition === target && !isScrubbingRef.current;
      cleanup();
      if (!alreadySent) seekTo(target);
    };

    cleanupScrubRef.current = cleanup;
    // A release elsewhere in the window still ends the drag if capture drops.
    window.addEventListener('pointermove', handleMove, WINDOW_POINTER_OPTIONS);
    window.addEventListener('pointerup', handleUp, WINDOW_POINTER_OPTIONS);
    window.addEventListener('pointercancel', handleCancel, WINDOW_POINTER_OPTIONS);
    bar.addEventListener('lostpointercapture', handleCancel);
    window.addEventListener('blur', cancelScrub);
  }, [duration, getScrubPreview, isScrubbingRef, playbackPositionRef, previewPlaybackPosition, refineKeyframes, seekTo]);

  const handleProgressKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!duration) return;
    // Arrow keys are handled once by the player's window capture listener.
    if (event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
    if (event.key === 'PageDown') {
      event.preventDefault();
      seekTo(playbackPositionRef.current - duration * 0.1);
    } else if (event.key === 'PageUp') {
      event.preventDefault();
      seekTo(playbackPositionRef.current + duration * 0.1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      seekTo(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      seekTo(duration);
    }
  }, [duration, playbackPositionRef, seekTo]);

  return { handleProgressKeyDown, handleProgressPointerDown, isScrubbing };
}
