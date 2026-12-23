export type PlaybackClock = {
  mode: 'absolute' | 'offset';
  offsetSeconds: number;
};

export function absoluteMediaSeconds(playerSeconds: number, clock: PlaybackClock): number {
  const safePlayerSeconds = Number.isFinite(playerSeconds) ? Math.max(0, playerSeconds) : 0;
  return clock.mode === 'offset' ? clock.offsetSeconds + safePlayerSeconds : safePlayerSeconds;
}

export function playerSecondsForAbsolute(mediaSeconds: number, clock: PlaybackClock): number {
  const safeMediaSeconds = Number.isFinite(mediaSeconds) ? Math.max(0, mediaSeconds) : 0;
  return Math.max(0, clock.mode === 'offset' ? safeMediaSeconds - clock.offsetSeconds : safeMediaSeconds);
}

export function subtitleMediaSeconds(
  playerSeconds: number,
  nativeSeconds?: number,
  timelineOffsetSeconds?: number,
  seekableTimeline = false,
): number {
  if (typeof nativeSeconds === 'number' && Number.isFinite(nativeSeconds)) return nativeSeconds;
  return absoluteMediaSeconds(playerSeconds, {
    mode: timelineOffsetSeconds !== undefined && !seekableTimeline ? 'offset' : 'absolute',
    offsetSeconds: timelineOffsetSeconds ?? 0,
  });
}

// Positive delay moves a cue later relative to the picture and audio.
export function subtitleCueSeconds(mediaSeconds: number, delaySeconds: number): number {
  return mediaSeconds - (Number.isFinite(delaySeconds) ? delaySeconds : 0);
}

// HTML media emits timeupdate periodically. Only wake between those events
// for a nearby cue edge. The timer rechecks media time before changing text.
export function subtitleBoundaryDelay(
  cueTime: number,
  until: number,
  video: Pick<HTMLVideoElement, 'paused' | 'ended' | 'seeking' | 'readyState' | 'playbackRate'>,
): number | undefined {
  if (video.paused || video.ended || video.seeking || video.readyState < 3 || video.playbackRate <= 0) return;
  const remaining = (until - cueTime) * 1000 / video.playbackRate;
  // A stalled or quantized clock must not spin on a sub-millisecond gap.
  if (remaining > 0 && remaining <= 1_000) return Math.max(8, Math.ceil(remaining));
}
