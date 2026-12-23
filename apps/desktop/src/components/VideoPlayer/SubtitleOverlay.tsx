import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { subtitleCueWindow, type SubtitleCue } from './subtitleCues';
import type { SubtitleStyleSettings } from './types';
import { subtitleBoundaryDelay, subtitleCueSeconds, subtitleMediaSeconds } from './playbackClock';
import StyledSubtitleText from './StyledSubtitleText';
import { DEFAULT_SUBTITLE_STYLE } from './constants';
import type { SubtitleBlurRegion } from '../../shared/playbackProtocol';

/** Seek row (24px + 8px gap) plus the 56px button row, with a small margin. */
const CONTROL_BAR_CLEARANCE_PX = 100;

export type SubtitleClockSample = { position: number; at: number; rate: number };

// Allow one regular VLC poll plus scheduling jitter. Never keep advancing a stalled decoder.
const MAX_CAPTION_PREDICTION_MS = 125;

interface SubtitleOverlayProps {
  controlsVisible: boolean;
  cues: SubtitleCue[];
  delaySeconds?: number;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  currentTimeRef?: React.RefObject<number>;
  nativeClock?: React.RefObject<SubtitleClockSample | null>;
  timelineOffsetRef?: React.RefObject<number>;
  seekableTimelineRef?: React.RefObject<boolean>;
  style: SubtitleStyleSettings;
  visible: boolean;
  clockEvents: EventTarget;
  onBlurLayout?: (region: SubtitleBlurRegion | null) => void;
}

function SubtitleOverlay({
  controlsVisible,
  cues,
  delaySeconds = 0,
  videoRef,
  currentTimeRef,
  nativeClock,
  timelineOffsetRef,
  seekableTimelineRef,
  style,
  visible,
  clockEvents,
  onBlurLayout,
}: SubtitleOverlayProps) {
  const [caption, setCaption] = useState({ cues, text: '' });
  const text = visible && caption.cues === cues ? caption.text : '';
  const [bounds, setBounds] = useState({ blockHeight: 0, viewportHeight: 0 });
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const sortedCues = useMemo(
    () => cues.slice().sort((a, b) => a.start - b.start || a.end - b.end),
    [cues],
  );
  const prefixEndTimes = useMemo(() => {
    const ends: number[] = [];
    for (const cue of sortedCues) ends.push(Math.max(ends.at(-1) ?? -Infinity, cue.end));
    return ends;
  }, [sortedCues]);

  useEffect(() => {
    if (!visible || sortedCues.length === 0) return;
    let displayed: string | undefined;
    let boundaryTimer: number | undefined;
    let lastLookup = Infinity;
    let until = -Infinity;
    const video = currentTimeRef ? null : videoRef.current;
    const update = () => {
      if (boundaryTimer !== undefined) {
        window.clearTimeout(boundaryTimer);
        boundaryTimer = undefined;
      }
      if (document.hidden) return;
      const nativeTime = currentTimeRef?.current;
      if (!video && !Number.isFinite(nativeTime)) return;
      const time = subtitleMediaSeconds(
        video?.currentTime ?? 0,
        nativeTime,
        timelineOffsetRef?.current,
        seekableTimelineRef?.current,
      );
      const sample = nativeClock?.current;
      const elapsed = sample ? Math.max(0, performance.now() - sample.at) : 0;
      const rate = sample && sample.position === time && sample.rate > 0 ? sample.rate : 0;
      const ahead = Math.min(elapsed, MAX_CAPTION_PREDICTION_MS) * rate / 1000;
      const cueTime = subtitleCueSeconds(time + ahead, delaySeconds);
      if (cueTime < lastLookup || cueTime >= until) {
        const next = subtitleCueWindow(sortedCues, cueTime, prefixEndTimes);
        lastLookup = cueTime;
        until = next.until;
        if (next.text !== displayed) {
          displayed = next.text;
          setCaption(current => current.cues === cues && current.text === next.text
            ? current : { cues, text: next.text });
        }
      }
      // Schedule only an upcoming cue edge. The next decoder sample replaces
      // this estimate. No frame loop runs for a native subtitle overlay.
      if (video) {
        const delay = subtitleBoundaryDelay(cueTime, until, video);
        if (delay !== undefined) boundaryTimer = window.setTimeout(update, delay);
      } else if (rate > 0 && until > cueTime) {
        const remaining = (until - cueTime) * 1000 / rate;
        if (elapsed + remaining <= MAX_CAPTION_PREDICTION_MS) {
          boundaryTimer = window.setTimeout(update, Math.ceil(remaining));
        }
      }
    };
    const events = ['play', 'playing', 'pause', 'waiting', 'ended', 'ratechange', 'seeking', 'seeked', 'timeupdate', 'loadedmetadata', 'emptied'];
    events.forEach(event => video?.addEventListener(event, update));
    clockEvents.addEventListener('change', update);
    document.addEventListener('visibilitychange', update);
    update();
    return () => {
      if (boundaryTimer !== undefined) window.clearTimeout(boundaryTimer);
      events.forEach(event => video?.removeEventListener(event, update));
      clockEvents.removeEventListener('change', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, [cues, sortedCues, prefixEndTimes, videoRef, currentTimeRef, nativeClock, timelineOffsetRef, seekableTimelineRef, visible, clockEvents, delaySeconds]);

  const fontSize = Math.round(style.fontSize * style.scale);
  const verticalPosition = Math.max(0, Math.min(100, style.position));
  const lineHeight = style.backgroundEnabled ? 1.21 : 1.3;

  useLayoutEffect(() => {
    const node = overlayRef.current;
    const viewport = node?.parentElement;
    if (!node || !viewport || !visible || !text) return undefined;

    const measure = () => {
      const nextBounds = {
        blockHeight: node.offsetHeight,
        viewportHeight: viewport.clientHeight,
      };
      setBounds((current) => (
        current.blockHeight === nextBounds.blockHeight
        && current.viewportHeight === nextBounds.viewportHeight
          ? current
          : nextBounds
      ));
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [fontSize, lineHeight, style.backgroundEnabled, text, visible]);

  if (!visible || !text) return null;

  const baseBottomPx = bounds.viewportHeight * ((100 - verticalPosition) / 100);
  // While the controls show, every position lifts by what the Bottom preset
  // needs to clear the seek bar, then drops back by the same amount.
  const bottomPresetPx = bounds.viewportHeight * ((100 - DEFAULT_SUBTITLE_STYLE.position) / 100);
  const controlsLiftPx = controlsVisible ? Math.max(0, CONTROL_BAR_CLEARANCE_PX - bottomPresetPx) : 0;
  const maxBottomPx = Math.max(0, bounds.viewportHeight - bounds.blockHeight - 16);
  const bottom = bounds.viewportHeight > 0
    ? `${Math.min(baseBottomPx + controlsLiftPx, maxBottomPx)}px`
    : controlsVisible
      ? `calc(${100 - verticalPosition}% + max(0px, ${CONTROL_BAR_CLEARANCE_PX}px - ${100 - DEFAULT_SUBTITLE_STYLE.position}%))`
      : `${100 - verticalPosition}%`;

  return (
    <div
      ref={overlayRef}
      className="pointer-events-none absolute inset-x-0 z-[1] px-[5%] text-center"
      style={{
        bottom,
        fontSize: `${fontSize}px`,
        lineHeight,
        transition: 'bottom 300ms ease-out',
      }}
    >
      <StyledSubtitleText text={text} style={style} fontSize={fontSize} onBlurLayout={onBlurLayout} />
    </div>
  );
}

export default memo(SubtitleOverlay);
