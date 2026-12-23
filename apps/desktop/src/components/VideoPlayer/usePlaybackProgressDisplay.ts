import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { clampSeconds, formatTime, seekAccessibilityText } from './helpers';

const POSITION_UI_UPDATE_INTERVAL_MS = 1000;
const MIN_SMOOTHING_SAMPLE_INTERVAL_MS = 32;
const MAX_SMOOTHING_SAMPLE_INTERVAL_MS = 300;
const MAX_TIMELINE_INTERPOLATION_MS = 120;

type ProgressSample = { position: number; duration: number; at: number };
type ProgressAnimation = { from: number; to: number; start: number; durationMs: number };

function updateText(element: HTMLElement, text: string) {
  if (element.textContent !== text) element.textContent = text;
}

function updateAttribute(element: HTMLElement, name: string, value: string) {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value);
}

export function usePlaybackProgressDisplay(
  isLiveStreamRef: RefObject<boolean>,
  playbackPositionRef: RefObject<number>,
  playbackDurationRef: RefObject<number>,
) {
  const seekSliderRef = useRef<HTMLDivElement>(null);
  const progressFillRef = useRef<HTMLDivElement>(null);
  const progressThumbRef = useRef<HTMLDivElement>(null);
  const currentTimeTextRef = useRef<HTMLSpanElement>(null);
  const durationTimeTextRef = useRef<HTMLSpanElement>(null);
  const showRemainingTimeRef = useRef(false);
  const lastPositionUiUpdateRef = useRef(0);
  const publishedPositionRef = useRef(0);
  const publishedDurationRef = useRef(0);
  const previewPositionRef = useRef<number | null>(null);
  const progressRateRef = useRef(0);
  const controlsVisibleRef = useRef(true);
  const reducedMotionRef = useRef(false);
  const renderedProgressPositionRef = useRef(0);
  const progressSampleRef = useRef<ProgressSample | null>(null);
  const progressAnimationRef = useRef<ProgressAnimation | null>(null);
  const progressFrameRef = useRef<number | null>(null);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [showRemainingTime, setShowRemainingTime] = useState(false);
  const [clockEvents] = useState(() => new EventTarget());

  const paintProgress = useCallback((position: number, duration: number) => {
    if (!seekSliderRef.current) return;
    renderedProgressPositionRef.current = position;
    const progressRatio = isLiveStreamRef.current ? 1 : duration > 0 ? position / duration : 0;
    const progressPercent = progressRatio * 100;

    if (progressFillRef.current) {
      const transform = `scaleX(${progressRatio})`;
      if (progressFillRef.current.style.transform !== transform) progressFillRef.current.style.transform = transform;
    }
    // Clips the full-color layer of the timeline marker bands to the played part.
    const played = `${progressPercent}%`;
    if (seekSliderRef.current.style.getPropertyValue('--loom-progress') !== played) {
      seekSliderRef.current.style.setProperty('--loom-progress', played);
    }
    if (progressThumbRef.current) {
      if (progressThumbRef.current.style.left !== played) progressThumbRef.current.style.left = played;
    }
  }, [isLiveStreamRef]);

  const syncPlaybackLabels = useCallback((safePosition: number, safeDuration: number) => {
    const livePlayback = isLiveStreamRef.current;
    if (currentTimeTextRef.current) {
      const displayTime = showRemainingTimeRef.current
        ? `-${formatTime(Math.max(0, safeDuration - safePosition))}`
        : formatTime(safePosition);
      updateText(currentTimeTextRef.current, displayTime);
    }
    if (durationTimeTextRef.current) {
      updateText(durationTimeTextRef.current, formatTime(safeDuration));
    }
    if (seekSliderRef.current) {
      updateAttribute(seekSliderRef.current, 'aria-disabled', livePlayback || safeDuration <= 0 ? 'true' : 'false');
      updateAttribute(seekSliderRef.current, 'aria-valuemax', livePlayback ? '100' : String(safeDuration || 0));
      updateAttribute(seekSliderRef.current, 'aria-valuenow', livePlayback ? '100' : String(Math.min(safePosition, safeDuration || 0)));
      updateAttribute(seekSliderRef.current, 'aria-valuetext', livePlayback ? 'Live' : seekAccessibilityText(safePosition, safeDuration));
    }
  }, [isLiveStreamRef]);

  const cancelProgressFrame = useCallback(() => {
    if (progressFrameRef.current !== null) cancelAnimationFrame(progressFrameRef.current);
    progressFrameRef.current = null;
    progressAnimationRef.current = null;
  }, []);

  const syncPlaybackUi = useCallback((nextPosition: number, nextDuration: number) => {
    // Hidden controls are inert. The clock and captions still receive every
    // sample, and revealing the controls paints the latest confirmed time.
    if (!controlsVisibleRef.current) return;
    const shownPosition = clampSeconds(previewPositionRef.current ?? nextPosition, nextDuration || undefined);
    const paintedPosition = progressAnimationRef.current ? renderedProgressPositionRef.current : shownPosition;
    paintProgress(paintedPosition, nextDuration);
    syncPlaybackLabels(shownPosition, nextDuration);
  }, [paintProgress, syncPlaybackLabels]);

  const resetProgressAnimation = useCallback(() => {
    cancelProgressFrame();
    progressSampleRef.current = null;
    syncPlaybackUi(playbackPositionRef.current, playbackDurationRef.current);
  }, [cancelProgressFrame, playbackPositionRef, playbackDurationRef, syncPlaybackUi]);

  const setPlaybackProgressAnimation = useCallback((playing: boolean, speed: number, controlsVisible = true) => {
    const rate = playing && controlsVisible && Number.isFinite(speed) && speed > 0 ? speed : 0;
    if (rate === progressRateRef.current && controlsVisible === controlsVisibleRef.current) return;
    controlsVisibleRef.current = controlsVisible;
    progressRateRef.current = rate;
    resetProgressAnimation();
  }, [resetProgressAnimation]);

  const animateProgressFrame = useCallback(function paintFrame(now: number) {
    progressFrameRef.current = null;
    const animation = progressAnimationRef.current;
    if (!animation) return;
    const progress = Math.max(0, Math.min(1, (now - animation.start) / animation.durationMs));
    const position = animation.from + progress * (animation.to - animation.from);
    paintProgress(position, playbackDurationRef.current);
    if (progress >= 1) progressAnimationRef.current = null;
    else progressFrameRef.current = requestAnimationFrame(paintFrame);
  }, [paintProgress, playbackDurationRef]);

  useLayoutEffect(() => {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    reducedMotionRef.current = reducedMotion.matches;
    const refreshMotion = () => {
      reducedMotionRef.current = reducedMotion.matches;
      resetProgressAnimation();
    };
    reducedMotion.addEventListener('change', refreshMotion);
    document.addEventListener('visibilitychange', refreshMotion);
    return () => {
      reducedMotion.removeEventListener('change', refreshMotion);
      document.removeEventListener('visibilitychange', refreshMotion);
      cancelProgressFrame();
    };
  }, [cancelProgressFrame, resetProgressAnimation]);

  // A React update can write an older position into the controls between clock samples.
  useLayoutEffect(() => {
    syncPlaybackUi(playbackPositionRef.current, playbackDurationRef.current);
  }, [duration, position, showRemainingTime, syncPlaybackUi, playbackPositionRef, playbackDurationRef]);

  const previewPlaybackPosition = useCallback((nextPosition: number | null, nextDuration = playbackDurationRef.current) => {
    cancelProgressFrame();
    progressSampleRef.current = null;
    previewPositionRef.current = nextPosition;
    syncPlaybackUi(playbackPositionRef.current, nextDuration);
  }, [cancelProgressFrame, syncPlaybackUi, playbackPositionRef, playbackDurationRef]);

  const toggleTimeDisplay = useCallback(() => {
    const nextShowRemainingTime = !showRemainingTimeRef.current;
    showRemainingTimeRef.current = nextShowRemainingTime;
    setShowRemainingTime(nextShowRemainingTime);
    syncPlaybackUi(playbackPositionRef.current, playbackDurationRef.current);
  }, [syncPlaybackUi, playbackPositionRef, playbackDurationRef]);

  const updatePlaybackSnapshot = useCallback((
    nextPosition: number,
    nextDuration = playbackDurationRef.current,
    options: { forceReact?: boolean; animateProgress?: boolean } = {},
  ) => {
    const safeDuration = Number.isFinite(nextDuration) ? Math.max(0, nextDuration) : 0;
    const safePosition = clampSeconds(nextPosition, safeDuration || undefined);
    const changed = playbackPositionRef.current !== safePosition || playbackDurationRef.current !== safeDuration;
    playbackPositionRef.current = safePosition;
    playbackDurationRef.current = safeDuration;
    const now = performance.now();
    const rate = progressRateRef.current;
    if (options.animateProgress && !options.forceReact && rate > 0 && !document.hidden && !reducedMotionRef.current
      && !isLiveStreamRef.current && safeDuration > 0 && previewPositionRef.current === null && seekSliderRef.current) {
      const previous = progressSampleRef.current;
      if (!previous || safePosition !== previous.position || safeDuration !== previous.duration) {
        progressSampleRef.current = { position: safePosition, duration: safeDuration, at: now };
        const elapsed = previous ? now - previous.at : 0;
        const advance = previous ? safePosition - previous.position : 0;
        const expectedAdvance = elapsed * rate / 1000;
        if (previous?.duration === safeDuration && advance > 0
          && elapsed >= MIN_SMOOTHING_SAMPLE_INTERVAL_MS && elapsed <= MAX_SMOOTHING_SAMPLE_INTERVAL_MS
          && Math.abs(advance - expectedAdvance) <= Math.max(0.075, expectedAdvance * 0.5)) {
          // Stay between confirmed samples. The animation finishes at the last
          // reported position even if the decoder stops sending updates.
          progressAnimationRef.current = {
            from: renderedProgressPositionRef.current,
            to: safePosition,
            start: now,
            durationMs: Math.min(elapsed, MAX_TIMELINE_INTERPOLATION_MS),
          };
          progressFrameRef.current ??= requestAnimationFrame(animateProgressFrame);
        } else {
          cancelProgressFrame();
          paintProgress(safePosition, safeDuration);
        }
        syncPlaybackLabels(safePosition, safeDuration);
      }
    } else if (changed || options.forceReact || progressSampleRef.current) {
      cancelProgressFrame();
      progressSampleRef.current = null;
      syncPlaybackUi(safePosition, safeDuration);
    }
    if (changed) clockEvents.dispatchEvent(new Event('change'));

    if (options.forceReact || now - lastPositionUiUpdateRef.current >= POSITION_UI_UPDATE_INTERVAL_MS) {
      if (safePosition === publishedPositionRef.current && safeDuration === publishedDurationRef.current) return;
      lastPositionUiUpdateRef.current = now;
      if (safePosition !== publishedPositionRef.current) {
        publishedPositionRef.current = safePosition;
        setPosition(safePosition);
      }
      if (safeDuration !== publishedDurationRef.current) {
        publishedDurationRef.current = safeDuration;
        setDuration(safeDuration);
      }
    }
  }, [animateProgressFrame, cancelProgressFrame, clockEvents, isLiveStreamRef, paintProgress,
    playbackDurationRef, playbackPositionRef, syncPlaybackLabels, syncPlaybackUi]);

  return { clockEvents, position, duration, showRemainingTime, previewPlaybackPosition, setPlaybackProgressAnimation, syncPlaybackUi, toggleTimeDisplay, updatePlaybackSnapshot, seekSliderRef, progressFillRef, progressThumbRef, currentTimeTextRef, durationTimeTextRef, playbackPositionRef, playbackDurationRef };
}
