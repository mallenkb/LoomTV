const BUFFERED_SEEK_TOLERANCE_SECONDS = 0.35;

export function resolveEngineTrackId({
  engineKind,
  tracks,
  type,
  streamIndex,
}: {
  engineKind: 'libvlc' | 'mpv' | 'browser' | null;
  tracks: Array<{ index: number; nativeId?: number; type: string }>;
  type: 'video' | 'audio' | 'subtitle';
  streamIndex: number;
}): number | null {
  if (streamIndex === -1) return null;
  if (engineKind !== 'libvlc') return streamIndex < 0 ? null : streamIndex;
  return tracks.find((track) => track.type === type && track.index === streamIndex)?.nativeId ?? null;
}

export function resolveInitialPlaybackPosition(explicitPosition: number | undefined, savedPosition: number): number {
  const explicit = Number.isFinite(explicitPosition) ? Math.max(0, Number(explicitPosition)) : 0;
  const saved = Number.isFinite(savedPosition) ? Math.max(0, savedPosition) : 0;
  return explicit > 10 ? explicit : saved;
}

export function hasReachedInitialResumePosition(currentTime: number, resumePosition: number): boolean {
  const resume = Number.isFinite(resumePosition) ? Math.max(0, resumePosition) : 0;
  if (resume <= 10) return true;
  const current = Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0;
  return current >= resume - 1;
}

export function initialStreamOffset(resumePosition: number, requiresSeekRestart: boolean): number {
  if (!requiresSeekRestart || !Number.isFinite(resumePosition)) return 0;
  return Math.floor(Math.max(0, resumePosition));
}

export function initialHlsStartPosition({
  resumePosition,
  streamIsTranscoded,
  streamIsSeekable,
}: {
  resumePosition: number;
  streamIsTranscoded: boolean;
  streamIsSeekable: boolean;
}): number {
  const resume = Number.isFinite(resumePosition) ? Math.max(0, resumePosition) : 0;
  if (!streamIsTranscoded || streamIsSeekable) return resume;
  // A non-seekable transcode already starts its window at the requested
  // absolute position, so its HLS timeline must begin at zero.
  return 0;
}

export function playbackProgressForExit({
  videoPosition,
  snapshotPosition,
  transcodeStartSeconds,
  streamIsTranscoded,
  probedDuration,
  snapshotDuration,
  videoDuration,
}: {
  videoPosition: number;
  snapshotPosition: number;
  transcodeStartSeconds: number;
  streamIsTranscoded: boolean;
  probedDuration: number;
  snapshotDuration: number;
  videoDuration: number;
}): { position: number; duration: number } {
  const durationCandidates = [probedDuration, snapshotDuration, videoDuration]
    .filter((value) => Number.isFinite(value) && value > 0);
  const duration = durationCandidates[0] || 0;
  const safeVideoPosition = Number.isFinite(videoPosition) ? Math.max(0, videoPosition) : 0;
  const absoluteVideoPosition = streamIsTranscoded
    ? Math.max(0, transcodeStartSeconds) + safeVideoPosition
    : safeVideoPosition;
  const safeSnapshotPosition = Number.isFinite(snapshotPosition) ? Math.max(0, snapshotPosition) : 0;
  // Browsers can reset currentTime to zero as an ended source is released.
  // The snapshot is updated throughout playback, so keep the furthest verified
  // position rather than overwriting a completed item with that zero value.
  const position = Math.max(absoluteVideoPosition, safeSnapshotPosition);

  return {
    position: duration > 0 ? Math.min(position, duration) : position,
    duration,
  };
}

export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLInputElement) {
    // Player sliders and toggles do not own playback shortcuts. Preserve keys
    // only for inputs where the user can type, including numeric settings.
    switch (target.type) {
      case 'range': case 'checkbox': case 'radio': case 'button':
      case 'submit': case 'reset': case 'color': case 'file':
      case 'image': case 'hidden':
        return false;
      default:
        return true;
    }
  }
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLSelectElement) return false;
  return target.isContentEditable || Boolean(target.closest('[contenteditable="true"], [role="textbox"]'));
}

/**
 * Targets where Left and Right keep their native meaning even though seeking
 * otherwise bypasses focus guards: dropdowns and native sliders both move
 * with arrows, and firing a seek on top would double-handle the keypress.
 */
export function isSliderShortcutTarget(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false;
  return Boolean(target.closest('select, input[type="range"], [role="slider"]'));
}

/**
 * Controls that must keep focus inside the player. Buttons give focus back
 * so Space and the arrows stay on the shortcut path, but a field the user
 * types into, a dropdown, a slider, or a color picker stops working if it
 * loses focus the moment it gains it.
 */
export function keepsPlayerFocus(target: EventTarget | null): boolean {
  if (isEditableShortcutTarget(target) || isSliderShortcutTarget(target)) return true;
  return typeof HTMLInputElement !== 'undefined'
    && target instanceof HTMLInputElement
    && target.type === 'color';
}

export type SurfaceClick = Pick<MouseEvent, 'timeStamp' | 'clientX' | 'clientY'>;

// The OS may count two separate play/pause taps as a double-click. Apply
// a tighter limit only to fullscreen, without delaying the first tap.
export function isFullscreenDoubleClick(first: SurfaceClick, second: SurfaceClick): boolean {
  const elapsed = second.timeStamp - first.timeStamp;
  return elapsed > 0 && elapsed <= 220
    && Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY) <= 5;
}

export function isPlayerControlTarget(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false;
  return Boolean(target.closest(
    'button, input, select, textarea, a, [role="slider"], [data-player-control], summary, [contenteditable], [role="menu"], .player-side-panel',
  ));
}

export function isTimeBuffered(
  buffered: TimeRanges | null | undefined,
  seconds: number,
  toleranceSeconds = BUFFERED_SEEK_TOLERANCE_SECONDS,
): boolean {
  if (!buffered || !Number.isFinite(seconds)) return false;
  const tolerance = Math.max(0, Number.isFinite(toleranceSeconds) ? toleranceSeconds : 0);
  for (let index = 0; index < buffered.length; index += 1) {
    const start = buffered.start(index);
    const end = buffered.end(index);
    if (seconds >= start - tolerance && seconds <= end + tolerance) return true;
  }
  return false;
}

export function shouldRestartUnseekableDirectStream({
  streamIsTranscoded,
  seekable,
  targetSeconds,
}: {
  streamIsTranscoded: boolean;
  seekable: TimeRanges | null | undefined;
  targetSeconds: number;
}): boolean {
  return !streamIsTranscoded && !isTimeBuffered(seekable, targetSeconds);
}

export function transcodeSeekRestartOptions({ forceRestart }: { forceRestart: boolean }) {
  return {
    force: true,
    allowNearEnd: true,
    showSeekingStatus: true,
    keepReadyDuringRestart: !forceRestart,
    deferStopCurrent: !forceRestart,
  };
}

export function shouldShowSubtitleOverlay({
  subtitlesEnabled,
  selectedSubtitleTrackIndex,
  cueCount,
  subtitleIsBurnedIn,
}: {
  subtitlesEnabled: boolean;
  selectedSubtitleTrackIndex: number;
  cueCount: number;
  subtitleIsBurnedIn: boolean;
}): boolean {
  if (!subtitlesEnabled || selectedSubtitleTrackIndex === -1 || cueCount <= 0) return false;
  return !subtitleIsBurnedIn;
}

export function shouldRestartTranscodedSubtitleStyle({
  subtitleIsBurnedIn,
}: {
  subtitleIsBurnedIn: boolean;
}): boolean {
  return subtitleIsBurnedIn;
}

export type SubtitleTrackPlaybackAction = 'overlay' | 'burn-in' | 'reload-source';

export function subtitleTrackPlaybackAction({
  selectedTrackIndex,
  selectedSubtitleIsBitmap,
  activeSubtitleIsBurnedIn,
}: {
  selectedTrackIndex: number;
  selectedSubtitleIsBitmap: boolean;
  activeSubtitleIsBurnedIn: boolean;
}): SubtitleTrackPlaybackAction {
  if (selectedTrackIndex >= 0 && selectedSubtitleIsBitmap) return 'burn-in';
  return activeSubtitleIsBurnedIn ? 'reload-source' : 'overlay';
}

export function shouldUseNativeSubtitleTracks({
  subtitlesEnabled,
  selectedSubtitleTrackIndex,
  overlayVisible,
  subtitleIsBurnedIn,
}: {
  subtitlesEnabled: boolean;
  selectedSubtitleTrackIndex: number;
  overlayVisible: boolean;
  subtitleIsBurnedIn: boolean;
}): boolean {
  return subtitlesEnabled
    && selectedSubtitleTrackIndex <= -1000
    && !overlayVisible
    && !subtitleIsBurnedIn;
}

// A native engine reports ready before it draws. Its clock starts with the
// first picture, and a paused engine has already put its frame up.
export function hasShownFirstPicture(state: { status: string; paused?: boolean; position?: number }): boolean {
  return state.status === 'ready' && (state.paused === true || (state.position ?? 0) > 0);
}

// LibVLC selects a subtitle track before the file probe reports its format.
// Until then LibVLC draws it, so a second copy would appear and then vanish.
export function awaitsSubtitleFormat(engine: string | null, trackIndex: number, codec: string): boolean {
  return engine === 'libvlc' && trackIndex >= 0 && !codec;
}

// A text track LibVLC is already drawing stays there until Loom's cues load.
export function canStayOnLibVlcSubtitle(options: {
  codec?: string;
  formatted: boolean;
  alreadyDrawn: boolean;
}): boolean {
  return !options.codec || options.formatted || options.alreadyDrawn;
}
