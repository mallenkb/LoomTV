import AddonSourcePicker from './AddonSourcePicker';
import PlaybackLoadingProgress from './VideoPlayer/PlaybackLoadingProgress';
import LoomLoader from './LoomLoader';
import { addonProgressKey, rememberAddonVideo } from '@/lib/addonWatchHistory';
import { DEFAULT_RESUME_REWIND_SECONDS, normalizeResumeRewind, resumeRewindTarget } from '@/shared/resumeRewind';
/**
 * VideoPlayer — native-first player with browser and transcode fallback.
 *
 * Uses the local media server stream for native playback and attempts a
 * one-time H.264/AAC transcode fallback when direct playback fails.
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Subtitles, Volume2, VolumeX } from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { useSeekFeedback } from './VideoPlayer/useSeekFeedback';
import { useNativeControlBackdrops } from './VideoPlayer/useNativeControlBackdrops';
import { usePlaybackProgressDisplay } from './VideoPlayer/usePlaybackProgressDisplay';
import type Hls from 'hls.js';
import type { ErrorData } from 'hls.js';
import { useToast } from '@/components/ToastProvider';
import { useTheme } from '@/components/ThemeProvider';
import { useModalLayer } from '@/components/ui/dialog';
import { useLibrary, type LocalMediaDetails } from '@/contexts/LibraryContext';
import { useProfiles } from '@/contexts/ProfileContext';
import {
  desktopApi,
  type ManagedMediaSegment,
  type MediaSegment,
  type MediaSegmentType,
} from '@/lib/desktopApi';
import { isNetworkLikePath } from '../shared/mediaPath.ts';
import { isMediaProtocolUrl } from '../shared/mediaProtocol.ts';
import { isIptvPlaybackReference } from '../shared/iptvPlayback.ts';
import { isTrustedVideoPageUrl, parseExternalPlaybackReference, videoPageEmbedUrl } from '../shared/externalPlayback.ts';
import { parseAddonPlaybackReference } from '../shared/addonPlaybackReference.ts';
import { cleanEpisodeTitleForDisplay, looksLikeGenericEpisodeTitle } from '@/lib/episodeTitles';
import { registerPlaybackShutdown } from '@/lib/playbackLifecycle';
import {
  getPlayableStartPosition,
  hydrateProgressFromDatabase,
  saveProgress as saveResumeProgress,
} from '@/lib/progress';
import {
  DEFAULT_EPISODE_PANEL_WIDTH,
  DEFAULT_MEDIA_PANEL_WIDTH,
  DEFAULT_SKIP_BACK_SECONDS,
  DEFAULT_SKIP_FORWARD_SECONDS,
  END_COMPLETION_TOLERANCE_SECONDS,
  HLS_RECOVERY_ATTEMPTS,
  HLS_TRANSCODE_RESTART_ATTEMPTS,
  MAX_AUDIO_REAPPLY_ATTEMPTS,
  NEXT_EPISODE_PROMPT_REMAINING_SECONDS,
  REPLAY_FROM_START_REMAINING_SECONDS,
  TRANSCODE_SEEK_DEBOUNCE_MS,
  TRANSCODE_SEEK_HOLD_TIMEOUT_MS,
  WATCHED_THRESHOLD,
} from './VideoPlayer/constants';
import type {
  AspectMode,
  ControlTab,
  CropMode,
  EpisodeFile,
  EpisodeMeta,
  MediaTrack,
  PlaybackTrackPreferences,
  PlayerState,
  RotationMode,
  SubtitleStyleSettings,
  VideoPlayerProps,
} from './VideoPlayer/types';
export type { VideoPlayerProps } from './VideoPlayer/types';
import {
  cleanEpisodeTitle,
  clampSeconds,
  epCode,
  externalSubtitleOrdinal,
  firstSubtitleTrackIndex,
  firstTrackIndex,
  getStoredDuration,
  hlsErrorSummary,
  isBitmapSubtitleCodec,
  loadSharedTrackPreferences,
  loadSubtitlesDefaultEnabled,
  mediaErrorMessage,
  parseVttCues,
  preferredTrackIndex,
  probeDurationSeconds,
  probeTracks,
  saveSubtitlesDefaultEnabled,
  saveTrackPreference,
  selectedEmbeddedSubtitle,
  shouldRenderSubtitleNativelyInLibVlc,
  shouldRestartMissingLocalHls,
  subtitleSource,
  trackPreferenceScope,
  transcodeErrorMessage,
  type SubtitleCue,
} from './VideoPlayer/helpers';
import { factsVideoSpecs, mergeVideoSpecs, probeVideoSpecs, videoSpecRows, type VideoSpecs } from './VideoPlayer/videoSpecs';
import PauseOverlay from './VideoPlayer/PauseOverlay';
import NextEpisodePrompt from './VideoPlayer/NextEpisodePrompt';
import StillWatchingPrompt from './VideoPlayer/StillWatchingPrompt';
import LiveProblemPanel, { LiveNowPlaying } from './VideoPlayer/LiveChannelOverlay';
import PlayerChannelPanel from './VideoPlayer/PlayerChannelPanel';
import PlayerGuide from './VideoPlayer/PlayerGuide';
import { nowAndNext, useLiveGuide } from '@/lib/useLiveGuide';
import { adjacentLiveChannel, lastLiveChannel, liveLineup, livePosition, noteLiveChannelPlaying } from '@/lib/liveChannelLineup';
import { useStillWatching } from './VideoPlayer/useStillWatching';
import PlayerControlBar from './VideoPlayer/PlayerControlBar';
import PlayerEpisodePanel from './VideoPlayer/PlayerEpisodePanel';
import PlayerMarkerEditor from './VideoPlayer/PlayerMarkerEditor';
import PlayerSettingsPanel, { type SkipRescanState } from './VideoPlayer/PlayerSettingsPanel';
import OpenSubtitlesV3Panel, { type PanelSubtitle } from './VideoPlayer/OpenSubtitlesV3Panel';
import { findAddonSubtitles, type AddonSubtitleOption } from '../lib/addonPlayback';
import { findOnlineSubtitles, downloadOnlineSubtitle, subtitleLanguageLabel, type SubtitleVideo } from '../lib/openSubtitlesV3';
import { hasSubtitleImdbId, resolveOnlineSubtitleVideo } from '../lib/subtitleVideoResolver';
import { cachedDesktopRead } from '@/lib/queryClient';
import SubtitleOverlay from './VideoPlayer/SubtitleOverlay';
import { applySubtitleStylePreset, MAX_SOFT_BOX_OPACITY, MIN_SOFT_BOX_OPACITY, selectedSubtitleStylePreset, type SubtitleStylePreset } from './VideoPlayer/subtitleStylePresets';
import { isAssDialogueTrack, isAssSignsTrack, parseAssDialogueCues } from './VideoPlayer/subtitleCues';
import TopPlayerControls from './VideoPlayer/TopPlayerControls';
import { loadSubtitleStyle, saveSubtitleStyle } from './VideoPlayer/subtitleStyleStorage';
import { subtitleBackgroundColor } from '../shared/subtitleBackground.ts';
import type { PlaybackControlBackdrop, SubtitleBlurRegion } from '../shared/playbackProtocol';
import { absoluteMediaSeconds, playerSecondsForAbsolute } from './VideoPlayer/playbackClock';
import { activeSkipSegmentAt, buildSkipAction, pinVisibleTarget, shouldShowSkipPrompt, skipPromptLabel, timelineSegmentBands } from './VideoPlayer/skipPrompt';
import { isProfileSelectionRequiredError } from './VideoPlayer/playbackProfileGuard';
import {
  groupEpisodesBySeason,
  nextPlayableEpisodeFile,
  sortedPlayableEpisodeFiles,
  sortedSeasonNumbers,
} from './VideoPlayer/episodeIndex';
import {
  hasReachedInitialResumePosition,
  initialHlsStartPosition,
  initialStreamOffset,
  isTimeBuffered,
  isPlayerControlTarget,
  keepsPlayerFocus,
  playbackProgressForExit,
  resolveEngineTrackId,
  resolveInitialPlaybackPosition,
  shouldRestartUnseekableDirectStream,
  shouldRestartTranscodedSubtitleStyle,
  shouldShowSubtitleOverlay,
  shouldUseNativeSubtitleTracks,
  subtitleTrackPlaybackAction,
  transcodeSeekRestartOptions,
} from './VideoPlayer/playerControls';
import { usePlayerChrome } from './VideoPlayer/usePlayerChrome';
import { useSidePanelResize } from './VideoPlayer/useSidePanelResize';
import { useEpisodeNavigation } from './VideoPlayer/useEpisodeNavigation';
import { useMediaControlSession } from './VideoPlayer/useMediaControlSession';
import { usePlayerKeyboardShortcuts } from './VideoPlayer/usePlayerKeyboardShortcuts';
import { usePlayerMediaCommands } from './VideoPlayer/usePlayerMediaCommands';
import { usePlayerScrubbing } from './VideoPlayer/usePlayerScrubbing';
import LibVlcPlaybackEngine from './VideoPlayer/engines/LibVlcPlaybackEngine';
import MpvPlaybackEngine from './VideoPlayer/engines/MpvPlaybackEngine';
import type { PlaybackEngine, PlaybackEngineKind, PlaybackEngineState } from './VideoPlayer/engines/PlaybackEngine';

// LazyVideoPlayer imports this module while the library screen is idle. Warm
// the native runtime then, not after the user clicks Play.
void LibVlcPlaybackEngine.available().catch(() => false);
void MpvPlaybackEngine.available().catch(() => false);

const EMPTY_EPISODES: EpisodeMeta[] = [];
const EMPTY_EPISODE_FILES: EpisodeFile[] = [];
const EMPTY_SUBTITLES: NonNullable<VideoPlayerProps['subtitles']> = [];
const PROGRESS_SAVE_INTERVAL_MS = 2000;

function engineTrackId(
  engine: PlaybackEngine | null,
  tracks: MediaTrack[],
  type: 'video' | 'audio' | 'subtitle',
  streamIndex: number,
): number | null {
  return resolveEngineTrackId({
    engineKind: engine?.kind ?? null,
    tracks,
    type,
    streamIndex,
  });
}
// Allow the native seek deadline to settle before accepting an untagged clock.
const NATIVE_SEEK_GUARD_TIMEOUT_MS = 5500;
// Suppress duplicate fullscreen signals from click-count and dblclick events.
const SURFACE_DOUBLE_CLICK_WINDOW_MS = 500;

type PlaybackTimingAttempt = {
  requestId: string;
  requestedAtMs: number;
  loadStartedAtMs: number;
  source: 'local' | 'remote';
  mode: 'native-direct' | 'direct' | 'transcode';
  engine: PlaybackEngineKind | null;
  sourceOpenedReported: boolean;
  firstFrameReported: boolean;
  metadataReported: boolean;
};

// ─── Component ────────────────────────────────────────────────────────────────

const SKIP_RESCAN_POLL_MS = 2000;
const SKIP_RESCAN_TIMEOUT_MS = 10 * 60_000;

export default function VideoPlayer({
  playbackRequestId,
  playRequestedAtMs,
  mediaId,
  filePath,
  title,
  artwork,
  subtitles = EMPTY_SUBTITLES,
  episodes = EMPTY_EPISODES,
  episodeFiles = EMPTY_EPISODE_FILES,
  currentSeason = 1,
  currentEpisode = 1,
  startPosition,
  isLiveStream = false,
  preparingAddonSource = false,
  onlineSubtitleVideo,
  addonSubtitles,
  addonTarget,
  onRefreshAddonSources,
  onAddonSourceChange,
  onPlayLiveChannel,
  onClose,
  onEpisodeChange,
}: VideoPlayerProps) {
  const { seekFeedback, showSeekFeedback } = useSeekFeedback(filePath);
  const reduceSeekMotion = useReducedMotion();
  const [playbackWindowSessionId] = useState(() => crypto.randomUUID());
  // Classify the original source so local files keep their loading indicator
  // even when playback falls back to a local HTTP transcode stream.
  const showStreamingLoadingProgress = Boolean(
    addonTarget || isLiveStream || isIptvPlaybackReference(filePath)
    || parseAddonPlaybackReference(filePath) || parseExternalPlaybackReference(filePath)
    || /^https?:/i.test(filePath),
  );
  const torrentSubtitlesOnly = addonSubtitles?.opensubtitlesOnly === true;
  const torrentSubtitlesOnlyRef = useRef(torrentSubtitlesOnly);
  torrentSubtitlesOnlyRef.current = torrentSubtitlesOnly;
  const { activeProfile, openGate } = useProfiles();
  const isLiveStreamRef = useRef(isLiveStream);
  isLiveStreamRef.current = isLiveStream;
  const playbackPositionRef = useRef(0);
  const playbackDurationRef = useRef(0);
  const { clockEvents, position, duration, showRemainingTime, toggleTimeDisplay, updatePlaybackSnapshot, previewPlaybackPosition, setPlaybackProgressAnimation, seekSliderRef, progressFillRef, progressThumbRef, currentTimeTextRef, durationTimeTextRef } = usePlaybackProgressDisplay(isLiveStreamRef, playbackPositionRef, playbackDurationRef);
  const pendingAddonRelease = useRef<{ path: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  useEffect(() => {
    // The grant belongs to the selected source, not to a decoder attempt.
    // StrictMode's immediate effect replay must not revoke that same grant.
    if (pendingAddonRelease.current?.path === filePath) {
      clearTimeout(pendingAddonRelease.current.timer);
      pendingAddonRelease.current = null;
    }
    if (!parseAddonPlaybackReference(filePath)) return;
    return () => {
      const timer = setTimeout(() => {
        void desktopApi.stopStremioPlayback(filePath).catch(() => { /* Host may already be closed. */ });
        if (pendingAddonRelease.current?.timer === timer) pendingAddonRelease.current = null;
      }, 0);
      pendingAddonRelease.current = { path: filePath, timer };
    };
  }, [filePath]);
  const lastProgressWriteRef = useRef<{ profileId: string | undefined; path: string; position: number; duration: number; request: Promise<void> } | null>(null);
  const confirmedAddonPlaybackRef = useRef<string | null>(null);
  const rememberedAddonPlaybackRef = useRef<string | null>(null);
  const [showAddonSources, setShowAddonSources] = useState(false);
  const addonSourcePickerTarget = useMemo(() => addonTarget && addonTarget.inlineStreams === undefined
    ? { ...addonTarget, sourceAddonId: undefined, sourceRestriction: undefined } : addonTarget, [addonTarget]);
  // Every progress write in this component goes through here so a live channel
  // cannot leave a resume point behind, whichever engine reported the position.
  const savePlaybackProgress = useCallback(
    (path: string, position: number, duration: number): Promise<void> => {
      if (isLiveStreamRef.current) return Promise.resolve();
      const previous = lastProgressWriteRef.current;
      if (previous?.profileId === activeProfile?.id && previous?.path === path && previous.position === position && previous.duration === duration) return previous.request;
      const progressPath = addonTarget ? addonProgressKey(addonTarget) : path;
      if (addonTarget && activeProfile?.id && position > 10 && duration > 0
        && confirmedAddonPlaybackRef.current === path && rememberedAddonPlaybackRef.current !== path) {
        rememberAddonVideo(activeProfile.id, addonTarget, artwork);
        rememberedAddonPlaybackRef.current = path;
      }
      const request = saveResumeProgress(progressPath, position, duration).catch(error => {
        if (lastProgressWriteRef.current?.request === request) lastProgressWriteRef.current = null;
        throw error;
      });
      lastProgressWriteRef.current = { profileId: activeProfile?.id, path, position, duration, request };
      return request;
    },
    [activeProfile?.id, addonTarget, artwork],
  );
  const playableStartPosition = useCallback(
    (path: string, probedDuration: number): number =>
      isLiveStreamRef.current ? 0 : getPlayableStartPosition(addonTarget ? addonProgressKey(addonTarget) : path, probedDuration),
    [addonTarget],
  );

  const videoRef = useRef<HTMLVideoElement>(null);
  const nativeSubtitleBlurRef = useRef<SubtitleBlurRegion | null>(null);
  const nativeControlBackdropsRef = useRef<PlaybackControlBackdrop[]>([]);
  const nativeSubtitleBlurKeyRef = useRef('');
  const { state: libraryState } = useLibrary();
  const [playbackActivityKey] = useState(() => `desktop-player:${crypto.randomUUID()}`);
  const playbackActivityKeyRef = useRef(playbackActivityKey);
  const { theme } = useTheme();
  const isModern = theme.homeStyle === 'modern';
  const containerRef = useRef<HTMLDivElement>(null);
  const videoViewportRef = useRef<HTMLDivElement>(null);
  const errorRetryButtonRef = useRef<HTMLButtonElement>(null);
  const errorCloseButtonRef = useRef<HTMLButtonElement>(null);
  const errorDialogRef = useRef<HTMLDivElement>(null);
  const mediaPanelDialogRef = useRef<HTMLDivElement>(null);
  const episodePanelDialogRef = useRef<HTMLDivElement>(null);
  const markerDialogRef = useRef<HTMLElement>(null);
  const surfaceDoubleClickGuardUntilMsRef = useRef(0);
  const surfaceClickRef = useRef<{ paused: boolean; position: number } | null>(null);
  const dismissedPanelRef = useRef(false);
  const hlsRef = useRef<Hls | null>(null);
  const transcodeSessionIdRef = useRef<string | null>(null);
  const pendingSourceSwapRef = useRef<{
    streamUrl: string;
    previousSessionId: string | null;
    nextSessionId: string;
    position: number;
    wasPaused: boolean;
    volume: number;
    muted: boolean;
    playbackRate: number;
    seekable: boolean;
    transcodeStartSeconds: number;
  } | null>(null);
  const trackChangeGenerationRef = useRef(0);
  const loadTokenRef = useRef(0);
  const addonRevokedRef = useRef(false);
  // Native engines tried for the current load token. Each playback request
  // tries each engine at most once, so two engines that both fail after
  // startup end in the browser fallback instead of swapping forever.
  const nativeEnginesAttemptedRef = useRef<{ loadToken: number; kinds: Set<PlaybackEngine['kind']> }>({ loadToken: -1, kinds: new Set() });
  const markNativeEngineAttempted = useCallback((kind: PlaybackEngine['kind']) => {
    const attempted = nativeEnginesAttemptedRef.current;
    if (attempted.loadToken !== loadTokenRef.current) {
      nativeEnginesAttemptedRef.current = { loadToken: loadTokenRef.current, kinds: new Set([kind]) };
    } else {
      attempted.kinds.add(kind);
    }
  }, []);
  const nativeEngineAttempted = useCallback((kind: PlaybackEngine['kind']) => {
    const attempted = nativeEnginesAttemptedRef.current;
    return attempted.loadToken === loadTokenRef.current && attempted.kinds.has(kind);
  }, []);
  const sourceLoadTokenRef = useRef(0);
  const playerActiveRef = useRef(true);
  const nativeAutoplayIssuedRef = useRef(false);
  const playbackTimingAttemptRef = useRef<PlaybackTimingAttempt | null>(null);
  const lastPlaybackRequestIdRef = useRef('');
  const shutdownPromiseRef = useRef<Promise<void> | null>(null);
  const userPausedRef = useRef(false);
  const suppressPauseIntentUntilMsRef = useRef(0);
  const didTryTranscodeRef = useRef(false);
  const hasPlayableDataRef = useRef(false);
  const transcodeStartSecondsRef = useRef(0);
  const hlsRecoveryAttemptsRef = useRef(0);
  const hlsTranscodeRestartAttemptsRef = useRef(0);
  const probedDurationRef = useRef(0);
  const probeTracksRef = useRef<MediaTrack[]>([]);
  const lastNativeTrackProjectionRef = useRef<{
    engine: PlaybackEngine | null;
    source: NonNullable<PlaybackEngineState['tracks']>;
    displayed: MediaTrack[];
  } | null>(null);
  const selectedVideoTrackIndexRef = useRef<number | undefined>(undefined);
  const selectedAudioTrackIndexRef = useRef<number | undefined>(undefined);
  const libVlcTrackSelectionRevisionRef = useRef({ audio: 0, video: 0 });
  /* selectedAudioTrackIndexRef records what we *asked* for, and the engine's
     track-list snapshots overwrite it with whatever is actually playing. These
     two keep the request itself, so a snapshot that disagrees can be corrected
     instead of silently accepted. Attempts are bounded: if the engine will not
     honour the request, the UI adopts the truth rather than showing a track
     that is not playing. */
  const desiredAudioTrackIndexRef = useRef<number | undefined>(undefined);
  const audioReapplyAttemptsRef = useRef(0);
  const selectedSubtitleTrackIndexRef = useRef<number>(-1);
  const subtitleSelectionExplicitRef = useRef(false);
  const [initialSubtitlesDefaultEnabled] = useState(() => !torrentSubtitlesOnly && loadSubtitlesDefaultEnabled());
  const subtitlesDefaultEnabledRef = useRef(initialSubtitlesDefaultEnabled);
  const [initialSubtitleStyle] = useState(loadSubtitleStyle);
  const subtitleStyleRef = useRef<SubtitleStyleSettings>(initialSubtitleStyle);
  const audioDelayRef = useRef(0);
  const applyNativeTextTrackVisibilityRef = useRef<() => void>(() => undefined);
  const lastProgressSaveRef = useRef(0);
  const initialResumePositionRef = useRef(0);
  const loadedFilePathRef = useRef('');
  const isScrubbingRef = useRef(false);
  const nextSeekIdRef = useRef(0);
  const nativeSeekGuardRef = useRef<{ id: number; expiresAt: number } | null>(null);
  const nativeSeekLoadingRef = useRef<{ landedPosition?: number } | null>(null);
  const [seekLoading, setSeekLoading] = useState(false);
  useEffect(() => { nativeSeekLoadingRef.current = null; setSeekLoading(false); }, [filePath]);
  const transcodeSeekTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingTranscodeSeekRef = useRef<number | null>(null);
  const transcodeSeekActiveRef = useRef(false);
  const transcodeSeekGenerationRef = useRef(0);
  const browserStreamGenerationRef = useRef(0);
  const transcodeSeekSafetyRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // True when the active transcoded stream is a full-duration seekable VOD,
  // so seeking is a native currentTime change instead of an encoder restart.
  const streamIsSeekableRef = useRef(false);
  // Remux/direct-stream playback copies the original video whenever Chromium
  // can decode it. Seeking restarts that lightweight stream at the requested
  // timestamp instead of falling back to a full HLS video transcode.
  const streamUsesBrowserPipelineRef = useRef(false);
  const subtitleStyleApplyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nativeSubtitleFallbackRef = useRef(false);
  const libVlcSubtitleFallbackRef = useRef(false);
  const assDialogueSelectionRef = useRef(false);
  const nativeSubtitleStyleRefreshRafRef = useRef<number | null>(null);
  // Set before handing control to the next episode so queued events from the
  // outgoing media element cannot restart that same episode during teardown.
  const pendingEpisodeTransitionRef = useRef<string | null>(null);
  // An open-ended credits marker means "finish this episode". Keep that
  // intent across the final seek so an ended event advances instead of being
  // treated as an interrupted transcode that should restart this file.
  const pendingCreditsCompletionRef = useRef(false);
  const playbackEngineRef = useRef<PlaybackEngine | null>(null);
  const nativeInitialTracksAppliedRef = useRef(false);
  const applyResolvedNativePreferencesRef = useRef<(preferences: PlaybackTrackPreferences) => void>(() => undefined);

  const resetSurfaceDoubleClickGuard = useCallback((preserveDoubleClickGuard = false) => {
    surfaceClickRef.current = null;
    if (!preserveDoubleClickGuard) surfaceDoubleClickGuardUntilMsRef.current = 0;
  }, []);

  const [bufferingPercent, setBufferingPercent] = useState<number | null>(null);
  const [bufferedRanges, setBufferedRanges] = useState<Array<{ start: number; end: number }>>([]);
  const bufferSessionRef = useRef<string | null>(null);
  const nativeBufferingRef = useRef(false);
  useEffect(() => {
    bufferSessionRef.current = null;
    nativeBufferingRef.current = false;
    setBufferedRanges([]);
    setBufferingPercent(null);
  }, [filePath]);
  useEffect(() => () => resetSurfaceDoubleClickGuard(), [filePath, resetSurfaceDoubleClickGuard]);
  const { showToast } = useToast();
  const [downloadBusy, setDownloadBusy] = useState(false);
  const downloadCurrentVideo = useCallback(async () => {
    if (downloadBusy || !parseAddonPlaybackReference(filePath)) return;
    setDownloadBusy(true);
    try {
      await desktopApi.stremioSourceAction(filePath, 'download', title.slice(0, 256));
      showToast({ title: 'Download requested', description: 'Torrent sources open in your default torrent app; direct videos use the save dialog.', tone: 'success' });
    } catch (error) {
      showToast({ title: 'Could not start download', description: error instanceof Error ? error.message : 'Try another source.', tone: 'error' });
    } finally { setDownloadBusy(false); }
  }, [downloadBusy, filePath, title, showToast]);
  const [streamUrl, setStreamUrl] = useState<string>('');
  const [streamIsTranscoded, setStreamIsTranscoded] = useState(false);
  const [playerState, setPlayerState] = useState<PlayerState>('loading');
  const [statusMessage, setStatusMessage] = useState('Preparing player...');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const expiredAddonSource = Boolean(addonTarget && /addon source expired|access changed|source.*expired/i.test(errorMessage || ''));
  const [externalIframeUrl, setExternalIframeUrl] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [nativePlaybackActive, setNativePlaybackActive] = useState(false);
  const [nativeEngineKind, setNativeEngineKind] = useState<PlaybackEngineKind | null>(null);
  // Native engine session id. The main process needs it to run a media command
  // against the running LibVLC or mpv player without a renderer round trip.
  const [nativeSessionId, setNativeSessionId] = useState<string | null>(null);
  const [nativeDecoder, setNativeDecoder] = useState<{
    sessionId: string; hardware?: boolean; name?: string;
  } | null>(null);
  // The file's video stream from this session's probe, and the frame size the
  // engine reports decoding. Both feed Playback information.
  const [probedVideoSpecs, setProbedVideoSpecs] = useState<VideoSpecs>({});
  const [playingVideoSize, setPlayingVideoSize] = useState<{ width: number; height: number } | null>(null);
  useEffect(() => {
    setProbedVideoSpecs({});
    setPlayingVideoSize(null);
  }, [filePath]);
  // Set by a system stop command. It releases the media session without closing
  // the player, and clears again the moment playback resumes, which is how
  // LoomTV takes the session back after another app has held it.
  const [mediaSessionStopped, setMediaSessionStopped] = useState(false);
  const nativePlaybackEndedRef = useRef(false);
  const libVlcEofReachedRef = useRef(false);
  // Only engines reporting an in-window surface participate in native layout.
  // The MPV process currently uses an external window in both desktop apps.
  const libVlcSurfaceActive = nativePlaybackActive && (
    nativeEngineKind === 'libvlc'
    || playbackEngineRef.current?.surface === 'composited-window'
  );

  // The renderer is transparent only while a live native surface is expected
  // beneath it. Derive that global class from React state so an unmount, retry,
  // or terminal native-player event cannot leave the library shell transparent.
  useEffect(() => {
    document.documentElement.classList.toggle('loom-native-active', nativePlaybackActive);
    return () => document.documentElement.classList.remove('loom-native-active');
  }, [nativePlaybackActive]);

  const cachedMediaFacts = useMemo<LocalMediaDetails>(() => {
    const items = [...libraryState.movies, ...libraryState.tvShows, ...libraryState.animeShows];
    const media = (mediaId ? items.find((item) => item.id === mediaId) : undefined)
      || items.find((item) => item.filePath === filePath || item.episodeFiles?.some((episode) => episode.filePath === filePath));
    if (!media) return {};
    if (media.filePath === filePath || media.type === 'movie') return media.localMetadata || {};
    const episode = media.episodeFiles?.find((candidate) =>
      candidate.filePath === filePath
      || (candidate.season === currentSeason && candidate.episode === currentEpisode),
    );
    return episode?.localMetadata || {};
  }, [currentEpisode, currentSeason, filePath, libraryState.animeShows, libraryState.movies, libraryState.tvShows, mediaId]);
  const cachedMediaFactsRef = useRef(cachedMediaFacts);
  cachedMediaFactsRef.current = cachedMediaFacts;
  const libraryDurationHint = cachedMediaFacts.durationSeconds || 0;

  const logPlaybackTiming = useCallback((event: string, details: Record<string, unknown> = {}) => {
    const attempt = playbackTimingAttemptRef.current;
    if (!attempt) return;
    const now = performance.now();
    const facts = cachedMediaFactsRef.current;
    console.info('[playback-timing]', JSON.stringify({
      event,
      requestId: attempt.requestId,
      elapsedMs: Math.max(0, Math.round(now - attempt.requestedAtMs)),
      playerLoadMs: Math.max(0, Math.round(now - attempt.loadStartedAtMs)),
      platform: navigator.platform || 'unknown',
      source: attempt.source,
      mode: attempt.mode,
      engine: attempt.engine || 'pending',
      metadataCache: Object.keys(facts).length > 0 ? 'hit' : 'miss',
      container: facts.container || 'unknown',
      videoCodec: facts.videoCodec || 'unknown',
      audioCodec: facts.audioCodec || 'unknown',
      ...details,
    }));
  }, []);

  const reportFirstFrame = useCallback((engine: PlaybackEngineKind) => {
    const attempt = playbackTimingAttemptRef.current;
    if (!attempt || attempt.firstFrameReported) return;
    attempt.engine = engine;
    attempt.firstFrameReported = true;
    logPlaybackTiming('first_frame');
    logPlaybackTiming('playing');
  }, [logPlaybackTiming]);

  const [paused, setPaused] = useState(true);
  const addonPlaybackSampleRef = useRef<{ path: string; position: number; at: number } | null>(null);
  useEffect(() => {
    const previous = addonPlaybackSampleRef.current;
    const at = performance.now();
    if (confirmedAddonPlaybackRef.current !== filePath) confirmedAddonPlaybackRef.current = null;
    // A loaded file or optimistic seek position is not proof it played.
    // Require the playback clock to advance while the engine is playing.
    if (addonTarget && !paused && playerState === 'ready' && previous?.path === filePath
      && at - previous.at >= 250 && position > previous.position
      && position - previous.position <= Math.max(1, (at - previous.at) / 1000 * 3)) {
      confirmedAddonPlaybackRef.current = filePath;
    }
    addonPlaybackSampleRef.current = !paused && playerState === 'ready' ? { path: filePath, position, at } : null;
  }, [addonTarget, filePath, paused, playerState, position]);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [volumeIndicatorVisible, setVolumeIndicatorVisible] = useState(false);
  const [volumeIndicatorPercent, setVolumeIndicatorPercent] = useState(100);
  const volumeCommandRef = useRef<number | null>(null);
  const muteCommandRef = useRef<{ muted: boolean; until: number } | null>(null);
  const lastAudibleVolumeRef = useRef(1);
  // The volume and mute the viewer chose. Whichever engine starts next reads
  // it, so a fallback, the next episode, or the HLS player never comes up
  // audible while the controls say muted.
  const audioIntentRef = useRef({ volume: 1, muted: false });
  useEffect(() => {
    audioIntentRef.current = { volume, muted };
  }, [volume, muted]);
  const volumeIndicatorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showVolumeIndicator = useCallback((value: number) => {
    if (volumeIndicatorTimerRef.current) clearTimeout(volumeIndicatorTimerRef.current);
    setVolumeIndicatorPercent(Math.round(Math.max(0, Math.min(1, value)) * 100));
    setVolumeIndicatorVisible(true);
    volumeIndicatorTimerRef.current = setTimeout(() => {
      volumeIndicatorTimerRef.current = null;
      volumeCommandRef.current = null;
      setVolumeIndicatorVisible(false);
    }, 1000);
  }, []);
  useEffect(() => {
    setVolumeIndicatorVisible(false);
    muteCommandRef.current = null;
    return () => {
      if (volumeIndicatorTimerRef.current) clearTimeout(volumeIndicatorTimerRef.current);
      volumeIndicatorTimerRef.current = null;
      volumeCommandRef.current = null;
    };
  }, [filePath]);
  const [originalFileName, setOriginalFileName] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setOriginalFileName(null);
    if (!filePath || isLiveStream) return undefined;
    desktopApi.getOriginalFileName(filePath)
      .then((original) => { if (!cancelled) setOriginalFileName(original); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [filePath, isLiveStream]);
  const [showSidebar, setShowSidebar] = useState(false);
  const [showMediaPanel, setShowMediaPanel] = useState(false);
  const [episodePanelWidth, setEpisodePanelWidth] = useState(DEFAULT_EPISODE_PANEL_WIDTH);
  const [mediaPanelWidth, setMediaPanelWidth] = useState(DEFAULT_MEDIA_PANEL_WIDTH);
  const [mediaPanelTab, setMediaPanelTab] = useState<ControlTab>('subtitles');
  const [mediaTracks, setMediaTracks] = useState<MediaTrack[]>([]);
  const [serverBase, setServerBase] = useState('');
  const [selectedVideoTrackIndex, setSelectedVideoTrackIndex] = useState(-1);
  const [selectedAudioTrackIndex, setSelectedAudioTrackIndex] = useState(-1);
  const [selectedSubtitleTrackIndex, setSelectedSubtitleTrackIndex] = useState(-1);
  const [selectedSecondarySubtitleTrackIndex, setSelectedSecondarySubtitleTrackIndex] = useState(-1);
  const [subtitlesDefaultEnabled, setSubtitlesDefaultEnabled] = useState(subtitlesDefaultEnabledRef.current);
  const [subtitleStyle, setSubtitleStyle] = useState<SubtitleStyleSettings>(() => subtitleStyleRef.current);
  const [subtitleCues, setSubtitleCues] = useState<SubtitleCue[]>([]);
  const onlinePlaybackKey = JSON.stringify([filePath, currentSeason, currentEpisode, playbackRequestId, activeProfile?.id]);
  const onlinePlaybackKeyRef = useRef(onlinePlaybackKey);
  onlinePlaybackKeyRef.current = onlinePlaybackKey;
  const [onlineCaption, setOnlineCaption] = useState<{ key: string; provider: 'opensubtitles' | 'addon'; subtitle: PanelSubtitle; cues: SubtitleCue[] } | null>(null);
  const [onlineSubtitleDelay, setOnlineSubtitleDelay] = useState(0);
  const [subtitleSelectionRevision, setSubtitleSelectionRevision] = useState(0);
  const subtitleSelectionRevisionRef = useRef(0);
  const activeOnlineCaption = onlineCaption?.key === onlinePlaybackKey ? onlineCaption : null;
  const lastSubtitleChoiceRef = useRef<{ key: string; trackIndex: number; caption: typeof onlineCaption } | null>(null);
  const [subtitleHint, setSubtitleHint] = useState<{ key: string; title: string; detail: string } | null>(null);
  const subtitleHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showSubtitleHint = useCallback((title: string, detail: string) => {
    if (subtitleHintTimerRef.current) clearTimeout(subtitleHintTimerRef.current);
    setSubtitleHint({ key: onlinePlaybackKey, title, detail });
    subtitleHintTimerRef.current = setTimeout(() => {
      subtitleHintTimerRef.current = null;
      setSubtitleHint(null);
    }, 2200);
  }, [onlinePlaybackKey]);
  useEffect(() => {
    lastSubtitleChoiceRef.current = null;
    setSubtitleHint(null);
    return () => {
      if (subtitleHintTimerRef.current) clearTimeout(subtitleHintTimerRef.current);
      subtitleHintTimerRef.current = null;
    };
  }, [onlinePlaybackKey]);
  useEffect(() => { setOnlineCaption(null); setOnlineSubtitleDelay(0); }, [onlinePlaybackKey]);
  const [aspectMode, setAspectMode] = useState<AspectMode>('default');
  const [cropMode, setCropMode] = useState<CropMode>('none');
  const [rotation, setRotation] = useState<RotationMode>(0);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [fitWindowToVideo, setFitWindowToVideo] = useState(false);
  const [displaySleepTimeoutMinutes, setDisplaySleepTimeoutMinutes] = useState(0);
  useEffect(() => window.desktopApi?.onPlaybackSleepTimerReset?.(() => {
    setDisplaySleepTimeoutMinutes(0);
  }), []);
  const [displaySleepTimerRemainingSeconds, setDisplaySleepTimerRemainingSeconds] = useState<number | null>(null);
  const [displaySleepTimeoutError, setDisplaySleepTimeoutError] = useState('');
  const [audioDelay, setAudioDelay] = useState(0);
  const [rewindOnResumeSeconds, setRewindOnResumeSeconds] = useState(DEFAULT_RESUME_REWIND_SECONDS);
  const browserResumeRewindPendingRef = useRef(false);
  const [skipBackSeconds, setSkipBackSeconds] = useState(DEFAULT_SKIP_BACK_SECONDS);
  const [skipForwardSeconds, setSkipForwardSeconds] = useState(DEFAULT_SKIP_FORWARD_SECONDS);
  const [skipPromptTypes, setSkipPromptTypes] = useState<Record<MediaSegmentType, boolean>>({ intro: true, recap: true, outro: true, credits: true, preview: true });
  const [tick, setTick] = useState(0); // force episode list re-render
  const [playbackLogoCandidates, setPlaybackLogoCandidates] = useState<string[]>([]);
  const [mediaSegments, setMediaSegments] = useState<MediaSegment[]>([]);
  const [showMarkerEditor, setShowMarkerEditor] = useState(false);
  const [markerType, setMarkerType] = useState<MediaSegmentType>('intro');
  const [markerStart, setMarkerStart] = useState('0');
  const [markerEnd, setMarkerEnd] = useState('90');
  const [markerSaving, setMarkerSaving] = useState(false);
  const [markerError, setMarkerError] = useState<string | null>(null);
  const [rejectedSegments, setRejectedSegments] = useState<ManagedMediaSegment[]>([]);
  const syncNativeViewport = useCallback(async () => {
    if (!libVlcSurfaceActive) return true;
    const element = videoViewportRef.current;
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    return desktopApi.libvlc.setViewport({
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
      subtitleBlur: nativeSubtitleBlurRef.current,
      controlBackdrops: nativeControlBackdropsRef.current,
    });
  }, [libVlcSurfaceActive]);
  const syncNativeSubtitleBlur = useCallback((region: SubtitleBlurRegion | null) => {
    const rect = videoViewportRef.current?.getBoundingClientRect();
    if (!rect) return;
    const next = region ? {
      ...region,
      lines: region.lines.map(line => ({ ...line, x: line.x - rect.left, y: line.y - rect.top })),
    } : null;
    const key = JSON.stringify(next);
    if (key === nativeSubtitleBlurKeyRef.current) return;
    nativeSubtitleBlurKeyRef.current = key;
    nativeSubtitleBlurRef.current = next;
    void syncNativeViewport().catch(() => undefined);
  }, [syncNativeViewport]);
  const playerStateRef = useRef<PlayerState>(playerState);
  const {
    fullscreen,
    handlePointerMove,
    showControls,
    showTopControls,
    toggleFullscreen: requestFullscreenToggle,
  } = usePlayerChrome(paused, containerRef, libVlcSurfaceActive, syncNativeViewport);
  const syncNativeControlBackdrops = useCallback((regions: PlaybackControlBackdrop[]) => {
    nativeControlBackdropsRef.current = regions;
    void syncNativeViewport().catch(() => undefined);
  }, [syncNativeViewport]);
  useNativeControlBackdrops({
    containerRef,
    enabled: libVlcSurfaceActive,
    showControls,
    showTopControls,
    onChange: syncNativeControlBackdrops,
  });
  const toggleFullscreen = useCallback(() => {
    resetSurfaceDoubleClickGuard();
    requestFullscreenToggle();
  }, [resetSurfaceDoubleClickGuard, requestFullscreenToggle]);
  const startSidePanelResize = useSidePanelResize();

  // Preserve the guard across fullscreen layout changes so a delayed dblclick
  // cannot toggle fullscreen a second time for the same gesture.
  useEffect(() => {
    resetSurfaceDoubleClickGuard(surfaceDoubleClickGuardUntilMsRef.current > Date.now());
  }, [resetSurfaceDoubleClickGuard, fullscreen]);

  // titleBarStyle is 'hiddenInset', so the macOS traffic lights float over
  // whatever sits beneath them — in the player, the video. Fade them with the
  // player's own chrome instead of leaving them permanently on the picture,
  // and always restore them when the player unmounts.
  const activeIframeUrl = externalIframeUrl;
  useEffect(() => {
    void desktopApi.setWindowChromeVisible(showTopControls);
  }, [showTopControls]);
  useEffect(() => () => { void desktopApi.setWindowChromeVisible(true); }, []);

  useEffect(() => {
    playerStateRef.current = playerState;
  }, [playerState]);

  useEffect(() => {
    if (playerState === 'error') errorRetryButtonRef.current?.focus();
  }, [playerState]);

  useEffect(() => {
    const key = playbackActivityKeyRef.current;
    void desktopApi.setPlaybackActivity(key, true, `desktop player: ${filePath}`);
    return () => {
      void desktopApi.setPlaybackActivity(key, false);
    };
  }, [filePath]);


  const trackPreferenceScopeKey = useMemo(() => trackPreferenceScope(mediaId, filePath), [filePath, mediaId]);
  const sharedTrackPreferencesRef = useRef<PlaybackTrackPreferences>({});
  const trackPreferencesLoadRef = useRef<Promise<PlaybackTrackPreferences>>(Promise.resolve({}));
  useEffect(() => {
    let cancelled = false;
    sharedTrackPreferencesRef.current = {};
    const loadPreferences = loadSharedTrackPreferences(trackPreferenceScopeKey).then((preferences) => {
      const currentPreferences = sharedTrackPreferencesRef.current;
      return {
        ...preferences,
        ...(currentPreferences.audio ? { audio: currentPreferences.audio } : {}),
        ...(currentPreferences.subtitle ? { subtitle: currentPreferences.subtitle } : {}),
      };
    });
    trackPreferencesLoadRef.current = loadPreferences;
    void loadPreferences.then((mergedPreferences) => {
      if (!cancelled) {
        // A quick user selection can happen while the saved preferences are
        // still loading. Keep that newer in-session choice when the request
        // completes instead of overwriting it with the older stored value.
        sharedTrackPreferencesRef.current = mergedPreferences;
        applyResolvedNativePreferencesRef.current(mergedPreferences);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [trackPreferenceScopeKey]);
  const pauseLogoSources = useMemo(() =>
    Array.from(new Set([
      artwork?.logo,
      ...(artwork?.logoCandidates || []),
      ...playbackLogoCandidates,
    ].filter((source): source is string => Boolean(source)))),
  [artwork?.logo, artwork?.logoCandidates, playbackLogoCandidates]);
  useEffect(() => {
    void hydrateProgressFromDatabase().then(() => setTick((value) => value + 1));
  }, []);

  useEffect(() => {
    setPlaybackLogoCandidates([]);
    if (!mediaId) return;
    let cancelled = false;
    void desktopApi.getPlaybackLogo(mediaId)
      .then((result) => {
        if (cancelled) return;
        setPlaybackLogoCandidates(
          Array.from(new Set([...(result.logoCandidates || []), result.logo].filter((source): source is string => Boolean(source)))),
        );
      })
      .catch((error) => {
        console.warn('[VideoPlayer] playback logo lookup failed', error);
      });
    return () => {
      cancelled = true;
    };
  }, [mediaId]);

  useEffect(() => {
    setMediaSegments([]);
    if (!mediaId) return;
    let cancelled = false;
    const isEpisodePlayback = episodes.length > 0 && episodeFiles.length > 0;
    const request = isEpisodePlayback
      ? { mediaId, season: currentSeason, episode: currentEpisode }
      : { mediaId };
    let refreshTimer: number | null = null;
    const retryDelays = [5000, 15000];
    const load = async (attempt = 0) => {
      try {
        const response = await desktopApi.getMediaSegments(request);
        if (cancelled) return;
        setMediaSegments(response.segments);
        if (response.segments.length === 0 && attempt < retryDelays.length) {
          refreshTimer = window.setTimeout(() => void load(attempt + 1), retryDelays[attempt]);
        }
      } catch (error) {
        if (!cancelled) console.warn('[VideoPlayer] skip marker lookup failed', error);
        if (!cancelled && attempt < retryDelays.length) {
          refreshTimer = window.setTimeout(() => void load(attempt + 1), retryDelays[attempt]);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
    };
  }, [currentEpisode, currentSeason, episodeFiles.length, episodes.length, filePath, mediaId]);

  // Re-runs local intro and credits detection for what's playing, waits for
  // that job to finish, then reloads the markers onto the timeline.
  const [skipRescan, setSkipRescan] = useState<SkipRescanState>({ state: 'idle' });
  const skipRescanTokenRef = useRef(0);
  useEffect(() => {
    skipRescanTokenRef.current += 1;
    setSkipRescan({ state: 'idle' });
  }, [currentEpisode, currentSeason, filePath, mediaId]);
  useEffect(() => () => { skipRescanTokenRef.current += 1; }, []);
  const rescanSkipMarkers = useCallback(async () => {
    if (!mediaId) return;
    const token = skipRescanTokenRef.current += 1;
    const current = () => skipRescanTokenRef.current === token;
    const request = episodes.length > 0 && episodeFiles.length > 0
      ? { mediaId, season: currentSeason, episode: currentEpisode }
      : { mediaId };
    setSkipRescan({ state: 'scanning' });
    try {
      const before = await desktopApi.getLocalSegmentAnalysisStatus();
      if (!before.enabled || !before.available) {
        if (current()) setSkipRescan({ state: 'error', message: before.message || 'Intro detection is turned off or unavailable.' });
        return;
      }
      const { queued } = await desktopApi.runLocalSegmentAnalysis({ ...request, mode: 'full' });
      if (queued === 0) {
        if (current()) setSkipRescan({ state: 'error', message: 'Nothing to scan for this file.' });
        return;
      }
      const deadline = Date.now() + SKIP_RESCAN_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await new Promise((resolve) => window.setTimeout(resolve, SKIP_RESCAN_POLL_MS));
        if (!current()) return;
        const status = await desktopApi.getLocalSegmentAnalysisStatus();
        if (!(status.manualPendingCount || status.manualRunningCount)) break;
      }
      const response = await desktopApi.getMediaSegments(request);
      if (!current()) return;
      setMediaSegments(response.segments);
      setSkipRescan({ state: 'done' });
    } catch (error) {
      if (current()) setSkipRescan({ state: 'error', message: error instanceof Error ? error.message : 'The rescan failed.' });
    }
  }, [currentEpisode, currentSeason, episodeFiles.length, episodes.length, mediaId]);

  useEffect(() => {
    const images = pauseLogoSources.slice(0, 3).map((source) => {
      const image = new Image();
      image.decoding = 'async';
      image.src = source;
      return image;
    });
    // Stop loads still in flight for a previous title or a closed player.
    return () => { for (const image of images) image.removeAttribute('src'); };
  }, [pauseLogoSources]);

  useEffect(() => {
    subtitleStyleRef.current = subtitleStyle;
    saveSubtitleStyle(subtitleStyle);
  }, [subtitleStyle]);

  useEffect(() => {
    setRejectedSegments([]);
    subtitleSelectionExplicitRef.current = false;
    pendingEpisodeTransitionRef.current = null;
    pendingCreditsCompletionRef.current = false;
    nativeSeekGuardRef.current = null;
    browserResumeRewindPendingRef.current = false;
  }, [filePath]);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([desktopApi.getSettings(), desktopApi.getProfilePreferences()])
      .then(([settings, preferences]) => {
        if (cancelled) return;
        setFitWindowToVideo(settings.playbackFitWindowToVideo === true);
        setRewindOnResumeSeconds(normalizeResumeRewind(preferences.playbackRewindOnResumeSeconds));
        setSkipBackSeconds(
          Number.isFinite(preferences.playbackSkipBackSeconds ?? settings.playbackSkipBackSeconds)
            ? Number(preferences.playbackSkipBackSeconds ?? settings.playbackSkipBackSeconds)
            : DEFAULT_SKIP_BACK_SECONDS,
        );
        setSkipForwardSeconds(
          Number.isFinite(preferences.playbackSkipForwardSeconds ?? settings.playbackSkipForwardSeconds)
            ? Number(preferences.playbackSkipForwardSeconds ?? settings.playbackSkipForwardSeconds)
            : DEFAULT_SKIP_FORWARD_SECONDS,
        );
        setDisplaySleepTimeoutMinutes(
          Number.isFinite(Number(settings.playbackDisplaySleepTimeoutMinutes))
            ? Math.max(0, Math.min(480, Math.round(Number(settings.playbackDisplaySleepTimeoutMinutes))))
            : 0,
        );
        if (settings.skipAnalysis?.promptTypes) setSkipPromptTypes(settings.skipAnalysis.promptTypes);
      })
      .catch(() => {
        if (cancelled) return;
        setRewindOnResumeSeconds(DEFAULT_RESUME_REWIND_SECONDS);
        setSkipBackSeconds(DEFAULT_SKIP_BACK_SECONDS);
        setSkipForwardSeconds(DEFAULT_SKIP_FORWARD_SECONDS);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const displaySleepSettingsAvailable = activeProfile?.type === 'owner' && !desktopApi.isRemoteLibraryMode();
  const updateDisplaySleepTimeout = useCallback(async (minutes: number) => {
    if (!displaySleepSettingsAvailable) {
      setDisplaySleepTimeoutError('Only the local library owner can change the display sleep timer.');
      return;
    }
    const normalized = Math.max(0, Math.min(480, Math.round(Number(minutes) || 0)));
    const previous = displaySleepTimeoutMinutes;
    setDisplaySleepTimeoutMinutes(normalized);
    setDisplaySleepTimeoutError('');
    try {
      const saved = await desktopApi.saveSettings({ playbackDisplaySleepTimeoutMinutes: normalized });
      if (!saved) throw new Error('The display sleep timer could not be saved.');
    } catch (error) {
      setDisplaySleepTimeoutMinutes(previous);
      setDisplaySleepTimeoutError(error instanceof Error ? error.message : 'The display sleep timer could not be saved.');
    }
  }, [displaySleepSettingsAvailable, displaySleepTimeoutMinutes]);

  useEffect(() => {
    if (displaySleepTimeoutMinutes <= 0) {
      setDisplaySleepTimerRemainingSeconds(null);
      return undefined;
    }
    const fullDurationSeconds = displaySleepTimeoutMinutes * 60;
    if (paused) {
      setDisplaySleepTimerRemainingSeconds(fullDurationSeconds);
      return undefined;
    }
    const deadline = Date.now() + fullDurationSeconds * 1_000;
    // Desktop timers run in main, including Chromium playback. The web client
    // has no main process, so enforce its deadline on media events as well.
    const browserVideo = !window.desktopApi?.publishMediaSession ? videoRef.current : null;
    const updateRemaining = () => {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1_000));
      setDisplaySleepTimerRemainingSeconds(remaining);
      if (remaining === 0 && browserVideo) {
        userPausedRef.current = true;
        browserVideo.autoplay = false;
        browserVideo.pause();
      }
    };
    updateRemaining();
    const timer = window.setInterval(updateRemaining, 1_000);
    browserVideo?.addEventListener('timeupdate', updateRemaining);
    browserVideo?.addEventListener('playing', updateRemaining);
    return () => {
      window.clearInterval(timer);
      browserVideo?.removeEventListener('timeupdate', updateRemaining);
      browserVideo?.removeEventListener('playing', updateRemaining);
    };
  }, [displaySleepTimeoutMinutes, paused, filePath]);

  const hasEpisodes = episodes.length > 0 && episodeFiles.length > 0;
  const videoTracks = useMemo(() => mediaTracks.filter((track) => track.type === 'video'), [mediaTracks]);
  const audioTracks = useMemo(() => mediaTracks.filter((track) => track.type === 'audio'), [mediaTracks]);
  const visibleSubtitles = subtitles;
  const visibleSubtitlesRef = useRef(visibleSubtitles);
  visibleSubtitlesRef.current = visibleSubtitles;
  const externalSubtitleTracks = useMemo<MediaTrack[]>(
    () => visibleSubtitles.map((subtitle, index) => ({
      index: -1000 - index,
      type: 'subtitle',
      codec: subtitle.format || 'external',
      language: subtitle.lang,
      title: subtitle.label,
      default: false,
      forced: false,
      source: subtitle.source || 'sidecar',
    })),
    [visibleSubtitles],
  );
  const subtitleTracks = useMemo(() => mediaTracks.filter((track) => track.type === 'subtitle'), [mediaTracks]);
  const selectedSubtitleCueDetails = useMemo(() => {
    if (selectedSubtitleTrackIndex <= -1000) {
      const external = visibleSubtitles[-1000 - selectedSubtitleTrackIndex];
      return {
        ordinal: -1,
        codec: external?.format || 'external',
        title: external?.label || '',
        externalUrl: external?.url || '',
      };
    }
    const embedded = selectedEmbeddedSubtitle(mediaTracks, selectedSubtitleTrackIndex);
    return {
      ordinal: embedded?.ordinal ?? -1,
      codec: embedded?.track.codec || '',
      title: embedded?.track.title || '',
      externalUrl: '',
    };
  }, [mediaTracks, selectedSubtitleTrackIndex, visibleSubtitles]);
  const selectedSubtitleCueOrdinal = selectedSubtitleCueDetails.ordinal;
  const selectedSubtitleCueCodec = selectedSubtitleCueDetails.codec;
  const selectedSubtitleCueExternalUrl = selectedSubtitleCueDetails.externalUrl;

  const [hydratedEpisodes, setHydratedEpisodes] = useState<typeof episodes>([]);
  useEffect(() => {
    if (!mediaId || episodes.length === 0) return;
    let cancelled = false;
    void desktopApi.getLibraryItem(mediaId)
      .then((result) => {
        if (!cancelled && result?.item.id === mediaId) setHydratedEpisodes(result.item.episodes || []);
      })
      .catch((error) => console.warn('Could not load episode names:', error));
    return () => { cancelled = true; };
  }, [episodes.length, mediaId]);

  const displayEpisodes = useMemo(() => {
    if (hydratedEpisodes.length === 0) return episodes;
    const names = new Map(hydratedEpisodes.map((episode) => [`${episode.season}-${episode.number}`, episode.title]));
    return episodes.map((episode) => {
      const savedTitle = names.get(`${episode.season}-${episode.number}`);
      return savedTitle && !looksLikeGenericEpisodeTitle(savedTitle, title, episode.number)
        ? { ...episode, title: savedTitle }
        : episode;
    });
  }, [episodes, hydratedEpisodes, title]);

  const groupedEpisodes = useMemo(() => groupEpisodesBySeason(displayEpisodes), [displayEpisodes]);

  const displayEpisodeTitle = useCallback((season: number, episode: number, rawTitle?: string, filePath?: string): string => {
    const metadataTitle = cleanEpisodeTitleForDisplay(rawTitle, title, season, episode);
    if (metadataTitle !== `Episode ${episode}`) return metadataTitle;
    if (!filePath) return metadataTitle;

    const fileTitle = cleanEpisodeTitle(filePath, season, episode);
    return fileTitle !== `Episode ${episode}` ? fileTitle : metadataTitle;
  }, [title]);

  const sortedSeasons = useMemo(() => sortedSeasonNumbers(groupedEpisodes), [groupedEpisodes]);

  const playableEpisodeFiles = useMemo(
    () => sortedPlayableEpisodeFiles(episodeFiles),
    [episodeFiles],
  );

  const nextEpisodeFile = useMemo(
    () => hasEpisodes
      ? nextPlayableEpisodeFile(playableEpisodeFiles, currentSeason, currentEpisode, filePath)
      : null,
    [currentEpisode, currentSeason, filePath, hasEpisodes, playableEpisodeFiles],
  );

  const stopTranscodeSession = useCallback(async () => {
    const sessionIds = new Set([
      transcodeSessionIdRef.current,
      pendingSourceSwapRef.current?.previousSessionId,
      pendingSourceSwapRef.current?.nextSessionId,
    ].filter((sessionId): sessionId is string => Boolean(sessionId)));
    transcodeSessionIdRef.current = null;
    pendingSourceSwapRef.current = null;
    for (const sessionId of sessionIds) {
      try {
        await desktopApi.media.stopTranscode(sessionId);
      } catch (_error) {
        // Non-fatal cleanup failure.
      }
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void desktopApi.getServerBase()
      .then((base) => {
        if (!cancelled) setServerBase(base);
      })
      .catch(() => {
        if (!cancelled) setServerBase('');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const index = selectedSubtitleTrackIndex;
    const embeddedOrdinal = selectedSubtitleCueOrdinal;
    const embeddedCodec = selectedSubtitleCueCodec;
    const assDialogue = index >= 0 && isAssDialogueTrack(embeddedCodec, selectedSubtitleCueDetails.title);
    const externalUrl = selectedSubtitleCueExternalUrl;
    const resolveSubtitleUrl = async (): Promise<string> => {
      // LibVLC reads live-stream subtitle tracks from the network manifest.
      // The local subtitle endpoint only accepts authorized library files.
      if (isIptvPlaybackReference(filePath)) return '';
      if (nativeEngineKind === 'libvlc' && shouldRenderSubtitleNativelyInLibVlc(embeddedCodec) && !assDialogue) return '';
      if (index <= -1000) {
        return externalUrl ? subtitleSource(externalUrl, serverBase) : '';
      }
      if (index >= 0 && embeddedOrdinal >= 0 && !isBitmapSubtitleCodec(embeddedCodec)) {
        const result = await desktopApi.getSubtitleUrl(filePath, embeddedOrdinal);
        if (!assDialogue) return result.url;
        const url = new URL(result.url);
        url.searchParams.set('format', 'ass');
        return url.toString();
      }
      return '';
    };

    setSubtitleCues([]);
    void (async () => {
      try {
        const url = await resolveSubtitleUrl();
        if (cancelled || !url) return;
        const response = await fetch(url, { signal: controller.signal });
        const text = response.ok ? await response.text() : '';
        if (!cancelled) setSubtitleCues(assDialogue ? parseAssDialogueCues(text) : parseVttCues(text));
      } catch {
        if (!cancelled) setSubtitleCues([]);
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    filePath,
    selectedSubtitleCueCodec,
    selectedSubtitleCueDetails.title,
    selectedSubtitleCueExternalUrl,
    selectedSubtitleCueOrdinal,
    selectedSubtitleTrackIndex,
    nativeEngineKind,
    serverBase,
  ]);

  const clearHls = useCallback(() => {
    const hls = hlsRef.current;
    if (!hls) return;
    hlsRef.current = null;
    hls.destroy();
  }, []);

  const clearVideoElement = useCallback((video: HTMLVideoElement) => {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }, []);

  const applyNativeTextTrackVisibility = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const selectedExternalOrdinal = externalSubtitleOrdinal(externalSubtitleTracks, selectedSubtitleTrackIndexRef.current);
    Array.from(video.textTracks).forEach((track, index) => {
      try {
        track.mode = nativeSubtitleFallbackRef.current && selectedExternalOrdinal >= 0 && index === selectedExternalOrdinal
          ? 'showing'
          : 'disabled';
      } catch (_error) {
        // Some browser track implementations reject mode changes.
      }
    });
  }, [externalSubtitleTracks]);

  const refreshNativeSubtitleTrackStyles = useCallback(() => {
    const video = videoRef.current;
    if (!video || !nativeSubtitleFallbackRef.current) return;
    const selectedExternalOrdinal = externalSubtitleOrdinal(externalSubtitleTracks, selectedSubtitleTrackIndexRef.current);
    if (selectedExternalOrdinal < 0) return;
    const track = video.textTracks[selectedExternalOrdinal];
    if (!track) return;

    if (nativeSubtitleStyleRefreshRafRef.current !== null) {
      cancelAnimationFrame(nativeSubtitleStyleRefreshRafRef.current);
      nativeSubtitleStyleRefreshRafRef.current = null;
    }

    try {
      track.mode = 'disabled';
    } catch (_error) {
      return;
    }

    nativeSubtitleStyleRefreshRafRef.current = requestAnimationFrame(() => {
      nativeSubtitleStyleRefreshRafRef.current = null;
      applyNativeTextTrackVisibilityRef.current();
    });
  }, [externalSubtitleTracks]);

  useEffect(() => {
    applyNativeTextTrackVisibilityRef.current = applyNativeTextTrackVisibility;
  }, [applyNativeTextTrackVisibility]);

  useEffect(() => {
    refreshNativeSubtitleTrackStyles();
  }, [refreshNativeSubtitleTrackStyles, subtitleStyle]);

  const applyProbeData = useCallback((
    data: unknown,
    preferencesOverride?: PlaybackTrackPreferences,
  ) => {
    const nextDuration = probeDurationSeconds(data);
    setProbedVideoSpecs(probeVideoSpecs(data));
    const probedTracks = [
      ...probeTracks(data).map((track) => ({ ...track, source: 'embedded' as const })),
      ...externalSubtitleTracks,
    ];
    // Keep native IDs if this probe arrives after native track discovery.
    const currentTracks = probeTracksRef.current;
    const nextTracks = probedTracks.map((track) => {
      const nativeTrack = currentTracks.find((candidate) =>
        candidate.type === track.type && candidate.index === track.index && Number.isFinite(candidate.nativeId),
      );
      return nativeTrack ? { ...track, nativeId: nativeTrack.nativeId } : track;
    });
    const preferences = preferencesOverride ?? sharedTrackPreferencesRef.current;
    const hasSubtitlePreference = preferences.subtitle !== undefined;
    const firstVideo = firstTrackIndex(nextTracks, 'video');
    const preferredAudio = preferredTrackIndex(nextTracks, 'audio', preferences.audio);
    const preferredSubtitle = preferredTrackIndex(nextTracks, 'subtitle', preferences.subtitle);
    const firstAudio = preferredAudio ?? firstTrackIndex(nextTracks, 'audio');
    const firstSubtitle = torrentSubtitlesOnlyRef.current ? -1 : preferredSubtitle ?? (subtitlesDefaultEnabledRef.current ? firstSubtitleTrackIndex(nextTracks) : -1);
    const subtitlesEnabled = !torrentSubtitlesOnlyRef.current && (hasSubtitlePreference
      ? firstSubtitle !== -1
      : subtitlesDefaultEnabledRef.current);

    probedDurationRef.current = nextDuration;
    probeTracksRef.current = nextTracks;
    selectedVideoTrackIndexRef.current = firstVideo >= 0 ? firstVideo : undefined;
    selectedAudioTrackIndexRef.current = firstAudio >= 0 ? firstAudio : undefined;
    // The probe resolves the saved language preference before playback starts.
    // Record it as the request so a native engine that opens on a different
    // track gets corrected rather than accepted.
    desiredAudioTrackIndexRef.current = firstAudio;
    audioReapplyAttemptsRef.current = 0;
    selectedSubtitleTrackIndexRef.current = firstSubtitle;
    subtitlesDefaultEnabledRef.current = subtitlesEnabled;

    if (nextDuration > 0) updatePlaybackSnapshot(playbackPositionRef.current, nextDuration, { forceReact: true });
    setMediaTracks(nextTracks);
    setSelectedVideoTrackIndex(firstVideo);
    setSelectedAudioTrackIndex(firstAudio);
    setSelectedSubtitleTrackIndex(firstSubtitle);
    setSubtitlesDefaultEnabled(subtitlesEnabled);
  }, [externalSubtitleTracks, updatePlaybackSnapshot]);

  const applyResolvedNativePreferences = useCallback((preferences: PlaybackTrackPreferences) => {
    const engine = playbackEngineRef.current;
    if (!engine || (!nativeInitialTracksAppliedRef.current && probeTracksRef.current.length === 0)) return;
    if (engine.kind === 'libvlc' && !nativeInitialTracksAppliedRef.current) return;

    const tracks = probeTracksRef.current;
    const preferredAudio = preferredTrackIndex(tracks, 'audio', preferences.audio);
    if (preferredAudio !== null && (engine.kind !== 'libvlc' || preferredAudio !== desiredAudioTrackIndexRef.current)) {
      desiredAudioTrackIndexRef.current = preferredAudio;
      audioReapplyAttemptsRef.current = 0;
      const nativeAudioId = engineTrackId(engine, tracks, 'audio', preferredAudio);
      const projection = lastNativeTrackProjectionRef.current;
      const confirmedNativeAudio = projection?.engine === engine
        ? projection.source.find((track) => track.type === 'audio' && track.selected)
        : undefined;
      const shouldSelectAudio = engine.kind === 'libvlc'
        ? nativeAudioId !== null && preferredAudio !== selectedAudioTrackIndexRef.current
        : nativeAudioId !== confirmedNativeAudio?.id;
      if (shouldSelectAudio) {
        void engine.selectAudio(nativeAudioId).catch(() => undefined);
      }
    }

    if (preferences.subtitle === undefined || (engine.kind === 'libvlc' && subtitleSelectionExplicitRef.current)) return;
    const preferredSubtitle = preferredTrackIndex(tracks, 'subtitle', preferences.subtitle);
    const selectedSubtitle = torrentSubtitlesOnlyRef.current ? -1 : preferredSubtitle
      ?? (preferences.subtitle.enabled ? firstSubtitleTrackIndex(tracks) : -1);
    const subtitlesEnabled = selectedSubtitle >= 0 || selectedSubtitle <= -1000;
    selectedSubtitleTrackIndexRef.current = selectedSubtitle;
    subtitlesDefaultEnabledRef.current = subtitlesEnabled;
    setSelectedSubtitleTrackIndex(selectedSubtitle);
    setSubtitlesDefaultEnabled(subtitlesEnabled);

    if (engine.kind !== 'libvlc') void engine.selectSubtitle(subtitlesEnabled ? selectedSubtitle : null).catch(() => undefined);
  }, []);

  useEffect(() => {
    applyResolvedNativePreferencesRef.current = applyResolvedNativePreferences;
    return () => {
      applyResolvedNativePreferencesRef.current = () => undefined;
    };
  }, [applyResolvedNativePreferences]);

  const { askingStillWatching, allowAutomaticNext, answerStillWatching } = useStillWatching();

  // Live channels: say plainly why one will not play (instead of a black
  // screen), and switch channels without leaving the player.
  const [liveProblem, setLiveProblem] = useState<string | null>(null);
  useEffect(() => {
    if (!isLiveStream) return undefined;
    noteLiveChannelPlaying(filePath);
    let cancelled = false;
    void desktopApi.explainIptvChannel(filePath).then((problem) => {
      if (!cancelled && problem) setLiveProblem(problem);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [filePath, isLiveStream]);
  const liveErrored = isLiveStream && playerState === 'error';
  useEffect(() => {
    if (!liveErrored) return undefined;
    let cancelled = false;
    void desktopApi.explainIptvChannel(filePath).then((problem) => {
      if (!cancelled) setLiveProblem(problem || "The channel stopped responding. Try again, or switch to another channel.");
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [filePath, liveErrored]);
  const switchLiveChannel = useCallback((channel: { reference: string; name: string; logoUrl?: string } | null) => {
    if (!channel || !onPlayLiveChannel || channel.reference === filePath) return;
    onPlayLiveChannel(channel.reference, channel.name, channel.logoUrl);
  }, [filePath, onPlayLiveChannel]);
  const liveControls = {
    step: (step: number) => switchLiveChannel(adjacentLiveChannel(filePath, step)),
    last: () => switchLiveChannel(lastLiveChannel(filePath)),
  };
  // Key and media-button handlers are long-lived; they read the latest controls here.
  const liveControlsRef = useRef(liveControls);
  liveControlsRef.current = liveControls;
  const liveLineupPosition = isLiveStream ? livePosition(filePath) : { index: 0, total: 0 };
  const [showLiveGuide, setShowLiveGuide] = useState(false);
  // The lineup changes only when a channel is opened from Live TV, which also changes filePath.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const liveLineupChannels = useMemo(() => (isLiveStream ? liveLineup() : []), [isLiveStream, filePath]);
  const liveReferences = useMemo(() => liveLineupChannels.map((channel) => channel.reference), [liveLineupChannels]);
  const { guide: liveGuide, now: liveGuideNow } = useLiveGuide(liveReferences, isLiveStream);
  const liveNow = isLiveStream ? nowAndNext(liveGuide[filePath], liveGuideNow) : { now: null, next: null };
  const toggleLiveGuide = useCallback(() => {
    setShowLiveGuide((open) => !open);
    setShowSidebar(false);
    setShowMediaPanel(false);
  }, []);
  const showLiveGuideRef = useRef(showLiveGuide);
  showLiveGuideRef.current = showLiveGuide;
  const {
    goToEpisode,
    handleNextEpisode,
    handlePrevEpisode,
    latestEpisodePlaybackRef,
    markCurrentEpisodeComplete,
    playNextEpisodeNow,
    scheduleNextEpisode,
  } = useEpisodeNavigation({
    saveProgress: savePlaybackProgress,
    allowAutomaticNext,
    currentEpisode,
    currentSeason,
    duration,
    episodeFiles,
    filePath,
    nextEpisode: nextEpisodeFile,
    onEpisodeChange,
    playableEpisodes: playableEpisodeFiles,
    position,
    playbackDurationRef,
    playbackEngineRef,
    probedDurationRef,
    pendingEpisodeTransitionRef,
    setPaused,
    setProgressRevision: setTick,
    suppressPauseIntentUntilMsRef,
    updatePlaybackSnapshot,
    userPausedRef,
    videoRef,
  });

  const startTranscodedFallback = useCallback(async (
    startSeconds = 0,
    options: {
      force?: boolean;
      allowNearEnd?: boolean;
      showSeekingStatus?: boolean;
      keepReadyDuringRestart?: boolean;
      deferStopCurrent?: boolean;
      seekGeneration?: number;
      trackChangeGeneration?: number;
    } = {},
  ) => {
    if (!playerActiveRef.current) return;
    if (didTryTranscodeRef.current && !options.force) return;
    streamUsesBrowserPipelineRef.current = false;
    didTryTranscodeRef.current = true;
    const token = loadTokenRef.current;
    const durationHint = probedDurationRef.current || getStoredDuration(filePath);
    const clampedStartSeconds = clampSeconds(startSeconds, durationHint || undefined);
    const safeStartSeconds = durationHint > 0
      && !options.allowNearEnd
      && (clampedStartSeconds / durationHint >= WATCHED_THRESHOLD
        || durationHint - clampedStartSeconds <= REPLAY_FROM_START_REMAINING_SECONDS)
      ? 0
      : Math.floor(clampedStartSeconds);
    hlsRecoveryAttemptsRef.current = 0;
    const keepReady = Boolean(options.keepReadyDuringRestart && hasPlayableDataRef.current);
    if (!keepReady) {
      transcodeStartSecondsRef.current = safeStartSeconds;
      updatePlaybackSnapshot(safeStartSeconds, durationHint || playbackDurationRef.current, { forceReact: true });
    }
    if (!keepReady) {
      setPlayerState('loading');
      setStatusMessage(
        safeStartSeconds > 0 && options.showSeekingStatus
          ? 'Seeking local stream...'
          : 'Loading local stream...',
      );
    }
    setErrorMessage(null);
    const previousSessionId = transcodeSessionIdRef.current;
    if (!options.deferStopCurrent) {
      clearHls();
      await stopTranscodeSession();
    }

    try {
      if (probeTracksRef.current.length === 0 && probedDurationRef.current === 0) {
        const probeResult = await desktopApi.media.probe(filePath);
        if (!playerActiveRef.current || token !== loadTokenRef.current) return;
        if (options.seekGeneration !== undefined && options.seekGeneration !== transcodeSeekGenerationRef.current) return;
        if (probeResult.ok) applyProbeData(probeResult.data);
      }

      const subtitleIndex = selectedSubtitleTrackIndexRef.current;
      const embeddedSubtitle = selectedEmbeddedSubtitle(probeTracksRef.current, subtitleIndex);
      const burnInSubtitle = embeddedSubtitle && isBitmapSubtitleCodec(embeddedSubtitle.track.codec)
        ? embeddedSubtitle
        : null;
      const transcodeResult = await desktopApi.media.startTranscode(filePath, {
        forceTranscode: true,
        startSeconds: safeStartSeconds,
        ...(typeof selectedVideoTrackIndexRef.current === 'number' ? { videoTrackIndex: selectedVideoTrackIndexRef.current } : {}),
        ...(typeof selectedAudioTrackIndexRef.current === 'number' ? { audioTrackIndex: selectedAudioTrackIndexRef.current } : {}),
        ...(burnInSubtitle ? {
          subtitleTrackIndex: subtitleIndex,
          subtitleStreamOrdinal: burnInSubtitle.ordinal,
          subtitleCodec: burnInSubtitle.track.codec,
          subtitleStyle: subtitleStyleRef.current,
        } : {}),
      });
      if (!playerActiveRef.current || token !== loadTokenRef.current) {
        if (transcodeResult.ok && transcodeResult.data?.sessionId) {
          void desktopApi.media.stopTranscode(transcodeResult.data.sessionId).catch(error => console.warn('[player] Could not stop obsolete transcode:', error));
        }
        return;
      }
      if (!transcodeResult.ok || !transcodeResult.data?.playlistUrl) {
        throw new Error(transcodeResult.error || 'Unable to start local stream.');
      }
      if (options.seekGeneration !== undefined && options.seekGeneration !== transcodeSeekGenerationRef.current) {
        void desktopApi.media.stopTranscode(transcodeResult.data.sessionId);
        return;
      }
      if (
        options.trackChangeGeneration !== undefined
        && options.trackChangeGeneration !== trackChangeGenerationRef.current
      ) {
        void desktopApi.media.stopTranscode(transcodeResult.data.sessionId);
        return;
      }

      // Seekable streams expose the whole timeline on an absolute VOD playlist,
      // so there is no per-window offset and seeking is native. The linear
      // fallback (unknown duration) keeps the window-relative offset.
      const nextSeekable = Boolean(transcodeResult.data.seekable);
      const nextTranscodeStartSeconds = nextSeekable
        ? 0
        : (transcodeResult.data.startSeconds ?? safeStartSeconds);
      if (options.deferStopCurrent) {
        const video = videoRef.current;
        const swapPosition = clampSeconds(playbackPositionRef.current, durationHint || undefined);
        pendingSourceSwapRef.current = {
          streamUrl: transcodeResult.data.playlistUrl,
          previousSessionId: previousSessionId && previousSessionId !== transcodeResult.data.sessionId
            ? previousSessionId
            : null,
          nextSessionId: transcodeResult.data.sessionId,
          position: swapPosition,
          wasPaused: video?.paused ?? userPausedRef.current,
          volume: video?.volume ?? 1,
          muted: video?.muted ?? false,
          playbackRate: video?.playbackRate ?? 1,
          seekable: nextSeekable,
          transcodeStartSeconds: nextTranscodeStartSeconds,
        };
        suppressPauseIntentUntilMsRef.current = performance.now() + 2000;
      } else {
        transcodeSessionIdRef.current = transcodeResult.data.sessionId;
        streamIsSeekableRef.current = nextSeekable;
        transcodeStartSecondsRef.current = nextTranscodeStartSeconds;
      }
      setStreamIsTranscoded(true);
      setStreamUrl(transcodeResult.data.playlistUrl);
      if (!keepReady) {
        setPlayerState('loading');
        setStatusMessage('Loading local stream...');
      }
    } catch (error) {
      if (!playerActiveRef.current || token !== loadTokenRef.current) return;
      if (options.deferStopCurrent) {
        setPlayerState('ready');
        setStatusMessage('');
        setErrorMessage(null);
        return;
      }
      setPlayerState('error');
      setStatusMessage('Unable to play media');
      setErrorMessage(transcodeErrorMessage(error));
      setStreamIsTranscoded(false);
    }
  }, [applyProbeData, clearHls, filePath, stopTranscodeSession, updatePlaybackSnapshot]);

  const startBrowserStreamAt = useCallback(async (
    startSeconds = 0,
    options: {
      showSeekingStatus?: boolean;
      seekGeneration?: number;
      trackChangeGeneration?: number;
    } = {},
  ) => {
    if (!playerActiveRef.current) return;
    const loadToken = loadTokenRef.current;
    const requestGeneration = ++browserStreamGenerationRef.current;
    const durationHint = probedDurationRef.current || getStoredDuration(filePath);
    const safeStartSeconds = Math.floor(clampSeconds(startSeconds, durationHint || undefined));
    const selectedSubtitle = selectedEmbeddedSubtitle(
      probeTracksRef.current,
      selectedSubtitleTrackIndexRef.current,
    );
    const bitmapSubtitle = selectedSubtitle && isBitmapSubtitleCodec(selectedSubtitle.track.codec)
      ? selectedSubtitle
      : null;
    const videoTrackCount = probeTracksRef.current.filter((track) => track.type === 'video').length;
    const audioTrackCount = probeTracksRef.current.filter((track) => track.type === 'audio').length;

    if (options.showSeekingStatus) {
      setPlayerState('loading');
      setStatusMessage('Seeking local stream...');
      setErrorMessage(null);
    }

    try {
      const stream = await desktopApi.getStreamUrl(filePath, {
        ...(safeStartSeconds > 0 ? { startSeconds: safeStartSeconds } : {}),
        ...(videoTrackCount > 1 && typeof selectedVideoTrackIndexRef.current === 'number'
          ? { videoTrackIndex: selectedVideoTrackIndexRef.current }
          : {}),
        ...(audioTrackCount > 1 && typeof selectedAudioTrackIndexRef.current === 'number'
          ? { audioTrackIndex: selectedAudioTrackIndexRef.current }
          : {}),
        ...(bitmapSubtitle ? {
          subtitleTrackIndex: selectedSubtitleTrackIndexRef.current,
          subtitleStreamOrdinal: bitmapSubtitle.ordinal,
          subtitleCodec: bitmapSubtitle.track.codec,
          subtitleStyle: subtitleStyleRef.current,
        } : {}),
      });
      if (
        !playerActiveRef.current
        || loadToken !== loadTokenRef.current
        || requestGeneration !== browserStreamGenerationRef.current
      ) return;
      if (options.seekGeneration !== undefined && options.seekGeneration !== transcodeSeekGenerationRef.current) return;
      if (
        options.trackChangeGeneration !== undefined
        && options.trackChangeGeneration !== trackChangeGenerationRef.current
      ) return;

      if (stream.playbackMode === 'transcode') {
        streamUsesBrowserPipelineRef.current = false;
        const isTrackChange = options.trackChangeGeneration !== undefined;
        await startTranscodedFallback(safeStartSeconds, {
          force: true,
          allowNearEnd: true,
          showSeekingStatus: options.showSeekingStatus,
          keepReadyDuringRestart: isTrackChange,
          deferStopCurrent: isTrackChange,
          seekGeneration: options.seekGeneration,
          trackChangeGeneration: options.trackChangeGeneration,
        });
        return;
      }

      clearHls();
      await stopTranscodeSession();
      if (
        !playerActiveRef.current
        || loadToken !== loadTokenRef.current
        || requestGeneration !== browserStreamGenerationRef.current
      ) return;

      const requiresSeekRestart = Boolean(stream.isTranscoded);
      const timingAttempt = playbackTimingAttemptRef.current;
      if (timingAttempt) {
        timingAttempt.engine = 'browser';
        timingAttempt.mode = stream.isTranscoded ? 'transcode' : 'direct';
      }
      logPlaybackTiming('playback_plan_ready');
      streamUsesBrowserPipelineRef.current = requiresSeekRestart;
      streamIsSeekableRef.current = false;
      transcodeStartSecondsRef.current = initialStreamOffset(safeStartSeconds, requiresSeekRestart);
      suppressPauseIntentUntilMsRef.current = performance.now() + 1500;
      setStreamIsTranscoded(requiresSeekRestart);
      setStreamUrl(stream.url);
    } catch (error) {
      if (!playerActiveRef.current || loadToken !== loadTokenRef.current) return;
      if (isProfileSelectionRequiredError(error)) {
        // Profile state can change between the AppShell preflight and this
        // stream request. Return to the picker instead of leaving a player
        // overlay stuck on an IPC error that Retry cannot repair.
        setStreamUrl('');
        setStreamIsTranscoded(false);
        setNativePlaybackActive(false);
        setNativeEngineKind(null);
        document.documentElement.classList.remove('loom-native-active');
        onClose();
        openGate();
        return;
      }
      setPlayerState('error');
      setStatusMessage('Failed to resolve stream');
      setErrorMessage(error instanceof Error ? error.message : 'Failed to resolve stream URL');
    }
  }, [clearHls, filePath, logPlaybackTiming, onClose, openGate, startTranscodedFallback, stopTranscodeSession]);

  const handleNativePlaybackState = useCallback((state: PlaybackEngineState) => {
    if (addonRevokedRef.current) return;
    if (!playerActiveRef.current) return;
    const engine = playbackEngineRef.current;
    const isLibVlc = engine?.kind === 'libvlc';
    if (state.videoWidth && state.videoHeight) {
      const width = state.videoWidth;
      const height = state.videoHeight;
      setPlayingVideoSize((previous) => previous?.width === width && previous.height === height ? previous : { width, height });
    }
    if (bufferSessionRef.current !== state.sessionId) {
      if (state.sessionId) setNativeSessionId(state.sessionId);
      bufferSessionRef.current = state.sessionId;
      nativeBufferingRef.current = false;
      setBufferedRanges([]);
      setBufferingPercent(null);
    }
    const ranges = state.diagnostics?.bufferedRanges;
    if (ranges) setBufferedRanges(previous => previous.length === ranges.length
      && previous.every((range, index) => range.start === ranges[index].start && range.end === ranges[index].end) ? previous : ranges);
    if (state.diagnostics) {
      nativeBufferingRef.current = state.diagnostics.buffering === true;
      const reportedPercent = state.diagnostics.bufferingPercent;
      setBufferingPercent(nativeBufferingRef.current && typeof reportedPercent === 'number' && Number.isFinite(reportedPercent)
        ? Math.max(0, Math.min(100, reportedPercent)) : null);
      const hardware = state.diagnostics.hardwareDecode;
      const name = state.diagnostics.hardwareDecoder;
      setNativeDecoder((previous) => previous?.sessionId === state.sessionId
        && previous.hardware === hardware && previous.name === name
        ? previous : { sessionId: state.sessionId, hardware, name });
    }

    const now = performance.now();
    const seekGuard = nativeSeekGuardRef.current;
    const reportedPosition = typeof state.position === 'number' ? state.position : null;
    let suppressSeekSnapshot = isScrubbingRef.current;
    if (!suppressSeekSnapshot && seekGuard) {
      // A previous jump can land within a frame of the new target. Only the
      // decoder acknowledgement for the latest command can release the clock.
      const acknowledged = state.seekId === seekGuard.id;
      if ((state.status === 'ready' && reportedPosition !== null && (acknowledged || now >= seekGuard.expiresAt))
        || (state.status === 'ended' && acknowledged)) {
        nativeSeekGuardRef.current = null;
      } else {
        suppressSeekSnapshot = true;
      }
    }

    if (typeof state.duration === 'number' || typeof state.position === 'number') {
      const nextDuration = state.duration ?? playbackDurationRef.current ?? probedDurationRef.current;
      const nextPosition = state.position ?? playbackPositionRef.current;
      if (!suppressSeekSnapshot) {
        updatePlaybackSnapshot(nextPosition, nextDuration, {
          forceReact: state.status === 'ended',
          animateProgress: state.status === 'ready' && reportedPosition !== null
            && !seekGuard && !nativeBufferingRef.current && state.paused !== true,
        });
      } else if (typeof state.duration === 'number' && state.duration !== playbackDurationRef.current) {
        updatePlaybackSnapshot(playbackPositionRef.current, nextDuration);
      }
      const wallClockNow = Date.now();
      if (!suppressSeekSnapshot && nextPosition > 10 && nextDuration > 0 && wallClockNow - lastProgressSaveRef.current >= PROGRESS_SAVE_INTERVAL_MS) {
        lastProgressSaveRef.current = wallClockNow;
        void savePlaybackProgress(filePath, nextPosition, nextDuration);
      }
    }

    if (typeof state.paused === 'boolean' && !suppressSeekSnapshot) {
      // Native state can briefly report the old playing flag after a user
      // pause. Keep the controls and pause artwork in sync with that intent.
      setPaused(state.paused || userPausedRef.current);
      // The opening player can report paused before its first ready state.
      if (state.paused && (userPausedRef.current || nativeAutoplayIssuedRef.current)
        && playbackPositionRef.current > 10 && playbackDurationRef.current > 0) {
        void savePlaybackProgress(filePath, playbackPositionRef.current, playbackDurationRef.current);
      }
    }
    if (typeof state.volume === 'number') {
      const nextVolume = Math.max(0, Math.min(1, state.volume));
      if (nextVolume > 0) lastAudibleVolumeRef.current = nextVolume;
      if (volumeCommandRef.current === null || Math.abs(nextVolume - volumeCommandRef.current) < 0.001) {
        setVolume(nextVolume);
      }
    }
    if (typeof state.muted === 'boolean') {
      const pending = muteCommandRef.current;
      if (!pending || state.muted === pending.muted || Date.now() >= pending.until) {
        muteCommandRef.current = null;
        setMuted(state.muted);
      }
    }
    if (typeof state.speed === 'number') setPlaybackRate(state.speed);

    if (state.probeData !== undefined) {
      setProbedVideoSpecs(probeVideoSpecs(state.probeData));
      const nextDuration = probeDurationSeconds(state.probeData);
      if (nextDuration > 0) {
        probedDurationRef.current = nextDuration;
        if (!playbackDurationRef.current) updatePlaybackSnapshot(playbackPositionRef.current, nextDuration, { forceReact: true });
      }
    }

    if (state.tracks && (!isLibVlc || state.tracks.length > 0 || nativeInitialTracksAppliedRef.current)) {
      const timingAttempt = playbackTimingAttemptRef.current;
      if (timingAttempt && !timingAttempt.metadataReported) {
        timingAttempt.metadataReported = true;
        logPlaybackTiming('metadata_loaded', { trackCount: state.tracks.length });
      }
      const previous = lastNativeTrackProjectionRef.current;
      let nextTracks = probeTracksRef.current;
      // Native selection changes can reuse the same displayed track metadata.
      if (!previous || previous.engine !== engine || previous.source !== state.tracks || previous.displayed !== nextTracks) {
        const reportedTracks: MediaTrack[] = state.tracks.map((track) => ({
          index: isLibVlc ? track.streamIndex ?? track.id : track.id,
          ...(isLibVlc && !track.metadataOnly ? { nativeId: track.id } : {}),
          type: track.type,
          codec: track.codec,
          language: track.language,
          title: track.title,
          channels: track.channels,
          width: track.probe?.width,
          height: track.probe?.height,
          profile: track.probe?.profile,
          pixelFormat: track.probe?.pixelFormat,
          default: track.default,
          forced: track.forced,
          source: track.source,
        }));
        const trackSignature = (tracks: MediaTrack[]) => JSON.stringify(tracks.map((track) => [
          track.index,
          track.nativeId,
          track.type,
          track.codec,
          track.language,
          track.title,
          track.channels,
          track.width,
          track.height,
          track.profile,
          track.pixelFormat,
          track.default,
          track.forced,
          track.source,
        ]));
        if (trackSignature(nextTracks) !== trackSignature(reportedTracks)) {
          if (isLibVlc && nativeInitialTracksAppliedRef.current) {
            // Once ffprobe supplies stream indexes, keep manual selections
            // tied to the same LibVLC track IDs.
            const remapTrack = (type: 'audio' | 'subtitle', index: number | undefined): number | undefined => {
              const nativeId = nextTracks.find((track) => track.type === type && track.index === index)?.nativeId;
              return nativeId === undefined ? index
                : reportedTracks.find((track) => track.type === type && track.nativeId === nativeId)?.index ?? index;
            };
            desiredAudioTrackIndexRef.current = remapTrack('audio', desiredAudioTrackIndexRef.current);
            const subtitle = remapTrack('subtitle', selectedSubtitleTrackIndexRef.current) ?? -1;
            if (subtitle !== selectedSubtitleTrackIndexRef.current) {
              selectedSubtitleTrackIndexRef.current = subtitle;
              setSelectedSubtitleTrackIndex(subtitle);
            }
          }
          nextTracks = reportedTracks;
          probeTracksRef.current = nextTracks;
          setMediaTracks(nextTracks);
        }
        lastNativeTrackProjectionRef.current = { engine, source: state.tracks, displayed: nextTracks };
      }

      if (!nativeInitialTracksAppliedRef.current) {
        nativeInitialTracksAppliedRef.current = true;
        const preferences = sharedTrackPreferencesRef.current;
        const selectedVideoTrack = state.tracks.find((track) => track.type === 'video' && track.selected);
        const selectedAudioTrack = state.tracks.find((track) => track.type === 'audio' && track.selected);
        const selectedSubtitleTrack = state.tracks.find((track) => track.type === 'subtitle' && track.selected);
        const selectedVideo = selectedVideoTrack
          ? selectedVideoTrack.streamIndex ?? selectedVideoTrack.id
          : firstTrackIndex(nextTracks, 'video');
        const engineSelectedAudio = selectedAudioTrack
          ? selectedAudioTrack.streamIndex ?? selectedAudioTrack.id
          : firstTrackIndex(nextTracks, 'audio');
        const preferredAudio = preferredTrackIndex(nextTracks, 'audio', preferences.audio);
        const requestedAudio = preferredAudio ?? engineSelectedAudio;
        const preferredSubtitle = preferredTrackIndex(nextTracks, 'subtitle', preferences.subtitle);
        const engineSelectedSubtitle = selectedSubtitleTrack
          ? selectedSubtitleTrack.streamIndex ?? selectedSubtitleTrack.id
          : firstSubtitleTrackIndex(nextTracks);
        const selectedSubtitle = torrentSubtitlesOnlyRef.current ? -1 : preferredSubtitle
          ?? (subtitlesDefaultEnabledRef.current ? engineSelectedSubtitle : -1);

        selectedVideoTrackIndexRef.current = selectedVideo >= 0 ? selectedVideo : undefined;
        // Keep the engine-confirmed selection separate from the saved request.
        // The first snapshot commonly arrives with the file's default audio
        // selected, even when a different saved language should be restored.
        // Showing the request as selected here made the panel say Japanese while
        // English was still playing and also hid the mismatch from retry logic.
        selectedAudioTrackIndexRef.current = engineSelectedAudio >= 0 ? engineSelectedAudio : undefined;
        desiredAudioTrackIndexRef.current = requestedAudio;
        audioReapplyAttemptsRef.current = requestedAudio !== engineSelectedAudio ? 1 : 0;
        selectedSubtitleTrackIndexRef.current = selectedSubtitle;
        setSelectedVideoTrackIndex(selectedVideo);
        setSelectedAudioTrackIndex(engineSelectedAudio);
        setSelectedSubtitleTrackIndex(selectedSubtitle);
        const activeEngine = playbackEngineRef.current;
        const nativeVideoId = engineTrackId(activeEngine, nextTracks, 'video', selectedVideo);
        if (!isLibVlc && nativeVideoId !== selectedVideoTrack?.id) {
          void activeEngine?.selectVideo(nativeVideoId).catch(() => undefined);
        }
        const initialAudioEngine = playbackEngineRef.current;
        const requestedNativeAudio = engineTrackId(initialAudioEngine, nextTracks, 'audio', requestedAudio);
        const shouldSelectAudio = isLibVlc
          ? requestedNativeAudio !== null && requestedAudio !== engineSelectedAudio
          : requestedNativeAudio !== selectedAudioTrack?.id;
        if (shouldSelectAudio) {
          void initialAudioEngine?.selectAudio(requestedNativeAudio).catch(() => undefined);
        }
        if (initialAudioEngine && requestedAudio >= 0 && requestedAudio !== engineSelectedAudio) {
          window.setTimeout(() => {
            if (
              !playerActiveRef.current
              || playbackEngineRef.current !== initialAudioEngine
              || desiredAudioTrackIndexRef.current !== requestedAudio
              || selectedAudioTrackIndexRef.current === requestedAudio
              || audioReapplyAttemptsRef.current >= MAX_AUDIO_REAPPLY_ATTEMPTS
            ) return;
            audioReapplyAttemptsRef.current += 1;
            const retryNativeAudio = engineTrackId(initialAudioEngine, probeTracksRef.current, 'audio', requestedAudio);
            if (initialAudioEngine.kind !== 'libvlc' || retryNativeAudio !== null) {
              void initialAudioEngine.selectAudio(retryNativeAudio).catch(() => undefined);
            }
          }, 350);
        }
        const initialSubtitleEngine = playbackEngineRef.current;
        if (!isLibVlc) {
          void initialSubtitleEngine?.selectSubtitle(selectedSubtitle >= 0 ? selectedSubtitle : null).catch(() => undefined);
        }
      } else {
        const selectedVideoTrack = state.tracks.find((track) => track.type === 'video' && track.selected);
        const selectedAudioTrack = state.tracks.find((track) => track.type === 'audio' && track.selected);
        const selectedVideo = selectedVideoTrack ? selectedVideoTrack.streamIndex ?? selectedVideoTrack.id : -1;
        const selectedAudio = selectedAudioTrack ? selectedAudioTrack.streamIndex ?? selectedAudioTrack.id : -1;
        selectedVideoTrackIndexRef.current = selectedVideo >= 0 ? selectedVideo : undefined;
        setSelectedVideoTrackIndex(selectedVideo);

        /* The engine re-evaluates its own audio track on reload, so a snapshot
           can report a different track than the one that was asked for. Adopting
           it blindly is what let the panel and the speakers disagree. Ask again
           instead, and only accept the engine's answer once it stops changing
           or the retries run out — an unhonoured request must not leave the
           panel pointing at a track that is not playing. */
        const desiredAudio = desiredAudioTrackIndexRef.current;
        const audioDrifted = typeof desiredAudio === 'number'
          && desiredAudio >= 0
          && selectedAudio >= 0
          && selectedAudio !== desiredAudio
          && probeTracksRef.current.some((track) => track.type === 'audio' && track.index === desiredAudio);

        if (audioDrifted && audioReapplyAttemptsRef.current < MAX_AUDIO_REAPPLY_ATTEMPTS) {
          audioReapplyAttemptsRef.current += 1;
          const activeEngine = playbackEngineRef.current;
          const desiredNativeAudio = engineTrackId(activeEngine, probeTracksRef.current, 'audio', desiredAudio);
          if (activeEngine?.kind !== 'libvlc' || desiredNativeAudio !== null) {
            void activeEngine?.selectAudio(desiredNativeAudio).catch(() => undefined);
          }
        } else {
          if (audioDrifted) desiredAudioTrackIndexRef.current = selectedAudio;
          selectedAudioTrackIndexRef.current = selectedAudio >= 0 ? selectedAudio : undefined;
          setSelectedAudioTrackIndex(selectedAudio);
        }
        // Loom owns parseable-text subtitle selection while LibVLC's native
        // SPU IDs live in a different namespace. Do not let recurring LibVLC
        // state snapshots overwrite the renderer-overlay selection with the
        // native fallback track (or "off").
        if (!torrentSubtitlesOnlyRef.current && playbackEngineRef.current?.kind !== 'libvlc' && !assDialogueSelectionRef.current) {
          const selectedSubtitleTrack = state.tracks.find((track) => track.type === 'subtitle' && track.selected);
          const selectedSubtitle = selectedSubtitleTrack
            ? selectedSubtitleTrack.streamIndex ?? selectedSubtitleTrack.id
            : -1;
          selectedSubtitleTrackIndexRef.current = selectedSubtitle;
          setSelectedSubtitleTrackIndex(selectedSubtitle);
        }
      }
      if (isLibVlc) {
        const preferences = sharedTrackPreferencesRef.current;
        if (!subtitleSelectionExplicitRef.current && !torrentSubtitlesOnlyRef.current
          && (preferences.subtitle?.enabled ?? subtitlesDefaultEnabledRef.current)
          && selectedSubtitleTrackIndexRef.current === -1) {
          const subtitle = preferredTrackIndex(nextTracks, 'subtitle', preferences.subtitle) ?? firstSubtitleTrackIndex(nextTracks);
          selectedSubtitleTrackIndexRef.current = subtitle;
          setSelectedSubtitleTrackIndex(subtitle);
        }
        if (state.probeData !== undefined) applyResolvedNativePreferencesRef.current(preferences);
      }
    }

    const pendingSeek = nativeSeekLoadingRef.current;
    if (!suppressSeekSnapshot && pendingSeek && state.status === 'ready' && reportedPosition !== null && !nativeBufferingRef.current) {
      if (!showStreamingLoadingProgress || userPausedRef.current
        || (pendingSeek.landedPosition !== undefined && reportedPosition > pendingSeek.landedPosition + 0.05)) {
        nativeSeekLoadingRef.current = null;
        setSeekLoading(false);
      } else if (pendingSeek.landedPosition === undefined) {
        // An engine can acknowledge the seek before a torrent has delivered its data.
        // Wait for its playback clock to advance before dismissing the loader.
        pendingSeek.landedPosition = reportedPosition;
      }
    }
    if ((!suppressSeekSnapshot && state.status === 'ended') || state.status === 'error' || state.status === 'closed') {
      nativeSeekGuardRef.current = null;
      nativeSeekLoadingRef.current = null;
      setSeekLoading(false);
    }
    const awaitingSeekData = showStreamingLoadingProgress && Boolean(nativeSeekLoadingRef.current);

    // A local seek is already sent directly to the decoder. Its transient
    // loading snapshots must not put the controls into the streaming wait state.
    const localSeekInFlight = !showStreamingLoadingProgress && Boolean(seekGuard);
    if ((awaitingSeekData && state.status === 'ready') || (!localSeekInFlight
      && (!suppressSeekSnapshot || Boolean(nativeSeekGuardRef.current))
      && (state.status === 'starting' || state.status === 'loading'))) {
      setPlayerState('loading');
      setStatusMessage(awaitingSeekData ? 'Seeking...' : nativeSeekGuardRef.current ? 'Buffering...' : 'Opening with native player...');
      if (!suppressSeekSnapshot && !awaitingSeekData) setPaused(true);
    } else if (!suppressSeekSnapshot && state.status === 'ready') {
      const attempt = playbackTimingAttemptRef.current;
      if (isLibVlc && attempt && !attempt.sourceOpenedReported) {
        attempt.sourceOpenedReported = true;
        logPlaybackTiming('source_opened');
      }
      reportFirstFrame(playbackEngineRef.current?.kind || 'libvlc');
      setPlayerState('ready');
      setStatusMessage('');
      setErrorMessage(null);
      // A transient pause property while the native engine opens is engine state, not user
      // intent. Every explicit Play/Resume action enters with this ref false,
      // so reaffirm autoplay once the native file is actually ready.
      if (!nativeAutoplayIssuedRef.current) {
        nativeAutoplayIssuedRef.current = true;
        if (!userPausedRef.current && state.paused === true) {
          void playbackEngineRef.current?.play().catch(() => undefined);
        }
      }
    } else if (!suppressSeekSnapshot && state.status === 'ended') {
      const totalDuration = state.duration || playbackDurationRef.current || probedDurationRef.current;
      if (totalDuration > 0) {
        updatePlaybackSnapshot(totalDuration, totalDuration, { forceReact: true });
        latestEpisodePlaybackRef.current.markCurrentEpisodeComplete();
      }
      nativePlaybackEndedRef.current = true;
      const endedEngine = playbackEngineRef.current;
      if (endedEngine?.kind === 'libvlc') libVlcEofReachedRef.current = true;
      userPausedRef.current = true;
      if (endedEngine?.kind !== 'libvlc') {
        playbackEngineRef.current = null;
        void endedEngine?.destroy();
        setNativePlaybackActive(false);
        setNativeEngineKind(null);
        document.documentElement.classList.remove('loom-native-active');
      }
      setPlayerState('ready');
      setStatusMessage('');
      setErrorMessage(null);
      setPaused(true);
      if (latestEpisodePlaybackRef.current.nextEpisodeFile) {
        latestEpisodePlaybackRef.current.autoAdvance();
      }
    } else if (state.status === 'closed') {
      // Native engines may report closed after EOF. Release the composited
      // surface and return the React player to its normal opaque state.
      const closedEngine = playbackEngineRef.current;
      playbackEngineRef.current = null;
      void closedEngine?.destroy();
      nativePlaybackEndedRef.current = true;
      setNativePlaybackActive(false);
      setNativeEngineKind(null);
      document.documentElement.classList.remove('loom-native-active');
      setPaused(true);
      setStatusMessage('');
    } else if (state.status === 'error') {
      const fallbackPosition = playbackPositionRef.current;
      const failedEngineKind = playbackEngineRef.current?.kind;
      playbackEngineRef.current = null;
      void engine?.destroy();
      setNativePlaybackActive(false);
      setNativeEngineKind(null);
      document.documentElement.classList.remove('loom-native-active');
      if (failedEngineKind === 'libvlc' && libVlcEofReachedRef.current) {
        setPlayerState('error');
        setPaused(true);
        setStatusMessage('');
        setErrorMessage(state.error || 'LibVLC could not resume this video. Retry playback.');
        return;
      }
      const loadToken = loadTokenRef.current;
      const isCurrentRequest = () => playerActiveRef.current && loadToken === loadTokenRef.current;
      void (async () => {
        // Whichever native engine fails, try the other one before the HLS
        // transcode path, which costs an FFmpeg process and loses instant
        // track switching. An engine this request already tried is skipped.
        const fallbackKind = failedEngineKind === 'libvlc' ? 'mpv' : failedEngineKind === 'mpv' ? 'libvlc' : null;
        const FallbackNativeEngine = fallbackKind === null || nativeEngineAttempted(fallbackKind)
          ? null
          : fallbackKind === 'mpv' ? MpvPlaybackEngine : LibVlcPlaybackEngine;
        if (FallbackNativeEngine && await FallbackNativeEngine.available().catch(() => false)) {
          nativeAutoplayIssuedRef.current = false;
          const fallbackEngine = new FallbackNativeEngine(handleNativePlaybackState);
          if (!playbackEngineRef.current && isCurrentRequest()) {
            playbackEngineRef.current = fallbackEngine;
            markNativeEngineAttempted(fallbackEngine.kind);
            try {
              const style = subtitleStyleRef.current;
              const loaded = await fallbackEngine.load(filePath, {
                startSeconds: fallbackPosition,
                audioDelay: audioDelayRef.current,
                subtitleDelay: 0,
                volume: audioIntentRef.current.volume,
                muted: audioIntentRef.current.muted,
                subtitleStyle: {
                  fontSize: Math.round(style.fontSize * style.scale),
                  color: style.fontColor,
                  borderColor: style.borderColor,
                  borderWidth: style.borderEnabled && !style.backgroundEnabled ? style.borderWidth : 0,
                  backgroundColor: subtitleBackgroundColor(style),
                  position: style.position,
                },
                subtitleFiles: visibleSubtitlesRef.current.flatMap((subtitle) => {
                  try {
                    const parsed = new URL(subtitle.url, 'http://127.0.0.1');
                    const subtitlePath = parsed.searchParams.get('path');
                    return subtitlePath ? [{ path: subtitlePath, source: subtitle.source || 'sidecar' as const }] : [];
                  } catch {
                    return [];
                  }
                }),
              });
              if (loaded && isCurrentRequest() && playbackEngineRef.current === fallbackEngine) {
                setNativePlaybackActive(true);
                setNativeEngineKind(fallbackEngine.kind);
                document.documentElement.classList.add('loom-native-active');
                if (fallbackEngine.kind === 'mpv') setStatusMessage('Opening with libmpv…');
                setErrorMessage(null);
                return;
              }
            } catch (error) {
              console.warn(`[player] ${fallbackEngine.kind} fallback after ${failedEngineKind} failure could not start.`, error);
            }
            if (playbackEngineRef.current === fallbackEngine) playbackEngineRef.current = null;
            await fallbackEngine.destroy();
          } else {
            await fallbackEngine.destroy();
          }
        }
        if (!isCurrentRequest()) return;
        setStatusMessage('Falling back to the compatible player...');
        setErrorMessage(state.error || null);
        void startBrowserStreamAt(fallbackPosition, { showSeekingStatus: true });
      })();
    }
  }, [filePath, isScrubbingRef, latestEpisodePlaybackRef, logPlaybackTiming, markNativeEngineAttempted, nativeEngineAttempted, reportFirstFrame, savePlaybackProgress, showStreamingLoadingProgress, startBrowserStreamAt, updatePlaybackSnapshot]);

  const handleRetry = useCallback(() => {
    didTryTranscodeRef.current = false;
    hlsRecoveryAttemptsRef.current = 0;
    hlsTranscodeRestartAttemptsRef.current = 0;
    setStreamIsTranscoded(false);
    setNativePlaybackActive(false);
    setNativeEngineKind(null);
    nativePlaybackEndedRef.current = false;
    libVlcEofReachedRef.current = false;
    nativeAutoplayIssuedRef.current = false;
    document.documentElement.classList.remove('loom-native-active');
    setSelectedSecondarySubtitleTrackIndex(-1);
    nativeInitialTracksAppliedRef.current = false;
    audioReapplyAttemptsRef.current = 0;
    setPlayerState('loading');
    setStatusMessage('Retrying playback...');
    setErrorMessage(null);
    void stopTranscodeSession();
    setReloadToken((value) => value + 1);
  }, [stopTranscodeSession]);

  useEffect(() => {
    probedDurationRef.current = libraryDurationHint;
    probeTracksRef.current = externalSubtitleTracks;
    setMediaTracks(externalSubtitleTracks);
    const preferences = sharedTrackPreferencesRef.current;
    const preferredExternalSubtitle = preferredTrackIndex(externalSubtitleTracks, 'subtitle', preferences.subtitle);
    const firstExternalSubtitle = torrentSubtitlesOnlyRef.current ? -1 : preferredExternalSubtitle ?? (subtitlesDefaultEnabledRef.current ? firstSubtitleTrackIndex(externalSubtitleTracks) : -1);
    const externalSubtitlesEnabled = !torrentSubtitlesOnlyRef.current && (preferences.subtitle !== undefined
      ? firstExternalSubtitle !== -1
      : subtitlesDefaultEnabledRef.current);
    subtitlesDefaultEnabledRef.current = externalSubtitlesEnabled;
    selectedSubtitleTrackIndexRef.current = firstExternalSubtitle;
    setSelectedSubtitleTrackIndex(firstExternalSubtitle);
    setSubtitlesDefaultEnabled(externalSubtitlesEnabled);
    updatePlaybackSnapshot(playbackPositionRef.current, libraryDurationHint, { forceReact: true });
  }, [externalSubtitleTracks, filePath, libraryDurationHint, updatePlaybackSnapshot]);

  // ─── Load media stream URL ────────────────────────────────────────────────
  useEffect(() => {
    if (!filePath) return;
    resetSurfaceDoubleClickGuard();
    const loadToken = ++loadTokenRef.current;
    const loadStartedAtMs = performance.now();
    const source = /^(?:https?|plexserver):/i.test(filePath) || isIptvPlaybackReference(filePath)
      ? 'remote'
      : 'local';
    const hasNewUserRequest = Boolean(playbackRequestId) && playbackRequestId !== lastPlaybackRequestIdRef.current;
    if (playbackRequestId) lastPlaybackRequestIdRef.current = playbackRequestId;
    playbackTimingAttemptRef.current = {
      requestId: hasNewUserRequest && playbackRequestId ? playbackRequestId : crypto.randomUUID(),
      requestedAtMs: hasNewUserRequest && Number.isFinite(playRequestedAtMs)
        ? Number(playRequestedAtMs)
        : loadStartedAtMs,
      loadStartedAtMs,
      source,
      mode: source === 'local' ? 'native-direct' : 'direct',
      engine: null,
      sourceOpenedReported: false,
      firstFrameReported: false,
      metadataReported: false,
    };
    if (source === 'local') logPlaybackTiming('playback_plan_ready');
    const savedStartPosition = playableStartPosition(filePath, probedDurationRef.current);
    const isReloadingSameFile = loadedFilePathRef.current === filePath;
    const requestedStartPosition = resolveInitialPlaybackPosition(
      isReloadingSameFile ? playbackPositionRef.current : startPosition,
      savedStartPosition,
    );
    loadedFilePathRef.current = filePath;
    if (!isReloadingSameFile) libVlcSubtitleFallbackRef.current = false;
    initialResumePositionRef.current = requestedStartPosition;
    playerActiveRef.current = true;
    addonRevokedRef.current = false;
    userPausedRef.current = false;
    didTryTranscodeRef.current = false;
    transcodeStartSecondsRef.current = 0;
    hlsRecoveryAttemptsRef.current = 0;
    hlsTranscodeRestartAttemptsRef.current = 0;
    if (transcodeSeekTimerRef.current) {
      clearTimeout(transcodeSeekTimerRef.current);
      transcodeSeekTimerRef.current = null;
    }
    if (transcodeSeekSafetyRef.current) {
      clearTimeout(transcodeSeekSafetyRef.current);
      transcodeSeekSafetyRef.current = null;
    }
    pendingTranscodeSeekRef.current = null;
    transcodeSeekActiveRef.current = false;
    transcodeSeekGenerationRef.current += 1;
    browserStreamGenerationRef.current += 1;
    streamIsSeekableRef.current = false;
    streamUsesBrowserPipelineRef.current = false;
    libVlcEofReachedRef.current = false;
    nativePlaybackEndedRef.current = false;
    setStreamIsTranscoded(false);
    setNativePlaybackActive(false);
    setNativeEngineKind(null);
    nativeAutoplayIssuedRef.current = false;
    nativeInitialTracksAppliedRef.current = false;
    lastNativeTrackProjectionRef.current = null;
    audioReapplyAttemptsRef.current = 0;
    document.documentElement.classList.remove('loom-native-active');
    updatePlaybackSnapshot(
      requestedStartPosition,
      probedDurationRef.current || getStoredDuration(filePath),
      { forceReact: true },
    );
    setPlayerState('loading');
    setStatusMessage('Preparing stream...');
    setErrorMessage(null);
    setStreamUrl('');

    const addonReference = parseAddonPlaybackReference(filePath);
    const externalRef = parseExternalPlaybackReference(filePath);
    if (externalRef) {
      // Only known video-site pages are framed, and only through their embed
      // player: watch pages refuse to be framed. Every other external reference
      // is a validated media URL; many have no file extension, so treat them as
      // media rather than loading an arbitrary provider page in a frame.
      if (isTrustedVideoPageUrl(externalRef.url)) {
        const embedUrl = videoPageEmbedUrl(externalRef.url);
        setNativePlaybackActive(false);
        setNativeEngineKind(null);
        setStreamUrl('');
        if (!embedUrl) {
          setExternalIframeUrl(null);
          setPlayerState('error');
          setStatusMessage('');
          setErrorMessage('This link is not a single YouTube or Vimeo video. Open a video page and try again.');
          void stopTranscodeSession();
          return;
        }
        setExternalIframeUrl(embedUrl);
        const timingAttempt = playbackTimingAttemptRef.current;
        if (timingAttempt) {
          timingAttempt.engine = null;
          timingAttempt.mode = 'direct';
          if (!timingAttempt.sourceOpenedReported) {
            timingAttempt.sourceOpenedReported = true;
            logPlaybackTiming('source_opened');
          }
          if (!timingAttempt.firstFrameReported) {
            timingAttempt.firstFrameReported = true;
            logPlaybackTiming('first_frame');
          }
        }
        setPlayerState('ready');
        setStatusMessage('');
        setErrorMessage(null);
        setPaused(false);
        void stopTranscodeSession();
        return;
      }
      setExternalIframeUrl(null);
    } else {
      setExternalIframeUrl(null);
    }

    void stopTranscodeSession();

    // The try/catch inside reports failures through setErrorMessage.
    void (async () => {
      try {
        const isIptvStream = isIptvPlaybackReference(filePath);
        const isLocalFile = !/^(?:https?|plexserver):/i.test(filePath)
          && !isMediaProtocolUrl(filePath)
          && !isIptvStream
          && !externalRef && !addonReference;
        // Give local startup a normal save interval before publishing progress.
        // A saved resume point can already qualify on the first native sample.
        if (isLocalFile && !isReloadingSameFile) lastProgressSaveRef.current = Date.now();
        const preferencesPromise = trackPreferencesLoadRef.current.then((loadedPreferences) => {
          if (!playerActiveRef.current || loadToken !== loadTokenRef.current) return loadedPreferences;
          // Preserve a selection made during this player session if the saved
          // preference request finishes after playback has already started.
          const currentPreferences = sharedTrackPreferencesRef.current;
          const preferences: PlaybackTrackPreferences = {
            ...loadedPreferences,
            ...(currentPreferences.audio ? { audio: currentPreferences.audio } : {}),
            ...(currentPreferences.subtitle ? { subtitle: currentPreferences.subtitle } : {}),
          };
          sharedTrackPreferencesRef.current = preferences;
          applyResolvedNativePreferencesRef.current(preferences);
          return preferences;
        });
        const allSubtitleFiles = visibleSubtitles.flatMap((subtitle) => {
          try {
            const parsed = new URL(subtitle.url, 'http://127.0.0.1');
            const subtitlePath = parsed.searchParams.get('path');
            return subtitlePath ? [{ path: subtitlePath, source: subtitle.source || 'sidecar' as const }] : [];
          } catch {
            return [];
          }
        });
        // Native players already inspect their own duration and tracks. Try
        // them directly. Availability checks and ffprobe only duplicated work
        // and delayed the first frame.
        const nativeEngineFactories: Array<new (listener: (state: PlaybackEngineState) => void) => PlaybackEngine> = isLocalFile
          // LibVLC first, libmpv as the native fallback, then HLS.
          ? [LibVlcPlaybackEngine, MpvPlaybackEngine]
          : isIptvStream
            ? [LibVlcPlaybackEngine]
            // An add-on's direct media (MKV, HEVC, …) needs the native engines;
            // the main process revalidates the URL before either opens it.
            : addonReference
              ? [LibVlcPlaybackEngine, MpvPlaybackEngine]
              : [];
        for (const NativePlaybackEngine of nativeEngineFactories) {
          const engine = new NativePlaybackEngine(handleNativePlaybackState);
          playbackEngineRef.current = engine;
          markNativeEngineAttempted(engine.kind);
          const timingAttempt = playbackTimingAttemptRef.current;
          if (timingAttempt) timingAttempt.engine = engine.kind;
          logPlaybackTiming('engine_start_requested');
          if (engine.kind === 'libvlc') setStatusMessage('Opening with LibVLC...');
          const initialSubtitleStyle = subtitleStyleRef.current;
          let loaded = false;
          try {
            loaded = await engine.load(filePath, {
              startSeconds: requestedStartPosition,
              audioDelay: audioDelayRef.current,
              subtitleDelay: 0,
              volume: audioIntentRef.current.volume,
              muted: audioIntentRef.current.muted,
              subtitleStyle: {
                fontSize: Math.round(initialSubtitleStyle.fontSize * initialSubtitleStyle.scale),
                color: initialSubtitleStyle.fontColor,
                borderColor: initialSubtitleStyle.borderColor,
                borderWidth: initialSubtitleStyle.borderEnabled && !initialSubtitleStyle.backgroundEnabled ? initialSubtitleStyle.borderWidth : 0,
                backgroundColor: subtitleBackgroundColor(initialSubtitleStyle),
                position: initialSubtitleStyle.position,
              },
              subtitleFiles: allSubtitleFiles,
              // Start with SPU support available. Once LibVLC reports native
              // track IDs, Loom keeps ASS, SSA, and bitmap tracks native while
              // SRT and WebVTT can use the styled Loom overlay.
              nativeSubtitles: !torrentSubtitlesOnlyRef.current && (engine.kind === 'libvlc'
                ? subtitlesDefaultEnabledRef.current
                : subtitlesDefaultEnabledRef.current && selectedSubtitleTrackIndexRef.current !== -1),
            });
          } catch (error) {
            logPlaybackTiming('fallback_started', {
              failedEngine: engine.kind,
              reason: error instanceof Error ? error.name : 'unknown',
            });
            console.warn(
              `[player] Native ${engine.kind} startup failed; trying the next fallback.`,
              error instanceof Error ? `${error.name}: ${error.message}` : error,
            );
          }
          if (!playerActiveRef.current || loadToken !== loadTokenRef.current) {
            await engine.destroy();
            return;
          }
          if (loaded) {
            // Native playback should not wait for ffprobe, but the track list
            // still powers Loom's audio and subtitle controls. Resolve it in
            // the background and apply saved preferences once it arrives.
            if (isLocalFile && engine.kind !== 'libvlc') {
              void (async () => {
                const preferences = await preferencesPromise;
                if (!playerActiveRef.current || loadToken !== loadTokenRef.current) return;
                const probeResult = await desktopApi.media.probe(filePath);
                if (!playerActiveRef.current || loadToken !== loadTokenRef.current || !probeResult.ok) return;
                applyProbeData(probeResult.data, preferences);
                applyResolvedNativePreferencesRef.current(preferences);
              })().catch((error) => {
                console.warn('[player] Background track metadata unavailable:', error);
              });
            }
            const openedAttempt = playbackTimingAttemptRef.current;
            if (openedAttempt && !openedAttempt.sourceOpenedReported) {
              openedAttempt.sourceOpenedReported = true;
              logPlaybackTiming('source_opened');
            }
            setNativePlaybackActive(true);
            setNativeEngineKind(engine.kind);
            setStreamUrl('');
            document.documentElement.classList.add('loom-native-active');
            if (engine.kind !== 'libvlc') setStatusMessage(`Opening with ${engine.kind}...`);
            return;
          }
          playbackEngineRef.current = null;
          await engine.destroy();
        }

        // The browser pipeline needs exact codec and stream information for
        // remux/transcode decisions. Pay that cost only after native playback
        // is unavailable.
        const preferences = await preferencesPromise;
        if (!playerActiveRef.current || loadToken !== loadTokenRef.current) return;
        if (isLocalFile) {
          const probeResult = await desktopApi.media.probe(filePath);
          if (!playerActiveRef.current || loadToken !== loadTokenRef.current) return;
          if (probeResult.ok) applyProbeData(probeResult.data, preferences);
        }
        setNativePlaybackActive(false);
        setNativeEngineKind(null);
        document.documentElement.classList.remove('loom-native-active');
        const browserTimingAttempt = playbackTimingAttemptRef.current;
        if (browserTimingAttempt) {
          browserTimingAttempt.engine = 'browser';
        }
        logPlaybackTiming('fallback_started', { nextEngine: 'browser' });
        logPlaybackTiming('engine_start_requested');
        await startBrowserStreamAt(requestedStartPosition);
      } catch (error) {
        if (!playerActiveRef.current || loadToken !== loadTokenRef.current) return;
        setPlayerState('error');
        setStatusMessage('Failed to resolve stream');
        setErrorMessage(error instanceof Error ? error.message : 'Failed to resolve stream URL');
      }
    })();

    return () => {
      loadTokenRef.current += 1;
      sourceLoadTokenRef.current += 1;
      browserStreamGenerationRef.current += 1;
      const engine = playbackEngineRef.current;
      playbackEngineRef.current = null;
      void engine?.destroy();
      document.documentElement.classList.remove('loom-native-active');
      void stopTranscodeSession();
    };
  }, [
    applyProbeData,
    resetSurfaceDoubleClickGuard,
    filePath,
    handleNativePlaybackState,
    logPlaybackTiming,
    markNativeEngineAttempted,
    playableStartPosition,
    playbackRequestId,
    playRequestedAtMs,
    reloadToken,
    startBrowserStreamAt,
    startPosition,
    stopTranscodeSession,
    updatePlaybackSnapshot,
    visibleSubtitles,
  ]);

  useEffect(() => desktopApi.onStremioPlaybackRevoked(reference => {
    if (reference !== filePath) return;
    addonRevokedRef.current = true;
    loadTokenRef.current += 1;
    browserStreamGenerationRef.current += 1;
    hlsRef.current?.destroy();
    hlsRef.current = null;
    const video = videoRef.current;
    if (video) { video.pause(); video.removeAttribute('src'); video.load(); }
    const engine = playbackEngineRef.current;
    playbackEngineRef.current = null;
    void engine?.destroy();
    setStreamUrl('');
    setNativePlaybackActive(false);
    setNativeEngineKind(null);
    setPlayerState('error');
    setStatusMessage('');
    setErrorMessage('Addon playback access changed. Close the player and choose a source again.');
    document.documentElement.classList.remove('loom-native-active');
  }), [filePath]);

  // ─── Player binding, events, and fallback ────────────────────────────────
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !streamUrl) return;

    const sourceToken = ++sourceLoadTokenRef.current;
    const pendingSwap = pendingSourceSwapRef.current?.streamUrl === streamUrl
      ? pendingSourceSwapRef.current
      : null;
    if (pendingSwap) {
      transcodeSessionIdRef.current = pendingSwap.nextSessionId;
      streamIsSeekableRef.current = pendingSwap.seekable;
      transcodeStartSecondsRef.current = pendingSwap.transcodeStartSeconds;
    }
    const isHlsSource = /\.m3u8(\?|$)/i.test(streamUrl);
    const resumeSeconds = pendingSwap?.position ?? initialResumePositionRef.current;
    // For a seekable VOD transcode, begin loading at the intended absolute
    // position (resume or the spot a track-change restart was issued from).
    const hlsStartPosition = pendingSwap
      ? Math.max(0, pendingSwap.seekable
        ? pendingSwap.position
        : pendingSwap.position - pendingSwap.transcodeStartSeconds)
      : initialHlsStartPosition({
        resumePosition: resumeSeconds,
        streamIsTranscoded,
        streamIsSeekable: streamIsSeekableRef.current,
      });

    clearHls();
    hlsRecoveryAttemptsRef.current = 0;
    hasPlayableDataRef.current = false;
    if (!pendingSwap) {
      setPlayerState('loading');
      setStatusMessage(streamIsTranscoded ? 'Loading local stream...' : 'Loading stream...');
      setPaused(true);
    }
    setErrorMessage(null);
    userPausedRef.current = pendingSwap?.wasPaused ?? userPausedRef.current;
    // While a native engine played, mute changes never reached this element.
    video.volume = pendingSwap?.volume ?? audioIntentRef.current.volume;
    video.muted = pendingSwap?.muted ?? audioIntentRef.current.muted;
    video.playbackRate = pendingSwap?.playbackRate ?? video.playbackRate;

    const completePendingSwap = () => {
      const pending = pendingSourceSwapRef.current;
      if (!pending || pending.streamUrl !== streamUrl) return;
      pendingSourceSwapRef.current = null;
      if (pending.previousSessionId && pending.previousSessionId !== transcodeSessionIdRef.current) {
        void desktopApi.media.stopTranscode(pending.previousSessionId);
      }
    };

    const playIfAllowed = () => {
      if (!playerActiveRef.current || userPausedRef.current) {
        setPaused(true);
        return;
      }
      void video.play().catch(() => setPaused(true));
    };

    let initialResumeApplied = Boolean(pendingSwap)
      || hasReachedInitialResumePosition(video.currentTime, resumeSeconds)
      || (streamIsTranscoded && !streamIsSeekableRef.current);
    const applyInitialResume = () => {
      if (initialResumeApplied || sourceToken !== sourceLoadTokenRef.current) return;
      const currentTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      if (hasReachedInitialResumePosition(currentTime, resumeSeconds)) {
        initialResumeApplied = true;
        return;
      }
      try {
        const mediaDuration = Number.isFinite(video.duration) ? video.duration : 0;
        const targetPosition = mediaDuration > 0
          ? Math.min(resumeSeconds, Math.max(0, mediaDuration - 0.1))
          : resumeSeconds;
        video.currentTime = targetPosition;
        // Chromium can accept an early currentTime assignment but clamp it to
        // zero until metadata or a seekable range is ready. Keep retrying until
        // the media element confirms that the requested resume seek landed.
        initialResumeApplied = hasReachedInitialResumePosition(video.currentTime, targetPosition);
      } catch {
        // Some HLS engines reject a seek until a later readiness event.
      }
    };

    if (isHlsSource) {
      void import('hls.js').then(({ default: Hls, ErrorTypes, Events }) => {
        if (sourceToken !== sourceLoadTokenRef.current) return;

        if (!Hls.isSupported()) {
          if (video.canPlayType('application/vnd.apple.mpegurl') || video.canPlayType('application/x-mpegURL')) {
            video.src = streamUrl;
            video.load();
            playIfAllowed();
          } else {
            setPlayerState('error');
            setErrorMessage('HLS streams are not supported in this build.');
          }
          return;
        }

        const remoteBufferProfile = desktopApi.isRemoteLibraryMode();
        const deviceMemory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
        const lowMemory = typeof deviceMemory === 'number' && deviceMemory <= 4;
        const hls = new Hls({
          autoStartLoad: false,
          startPosition: hlsStartPosition,
          maxBufferLength: remoteBufferProfile ? 45 : 20,
          maxMaxBufferLength: remoteBufferProfile ? 90 : 45,
          backBufferLength: lowMemory ? 10 : remoteBufferProfile ? 30 : 15,
          ...(lowMemory ? { maxBufferSize: 32_000_000 } : {}),
          manifestLoadingMaxRetry: 20,
          manifestLoadingRetryDelay: 500,
          fragLoadingMaxRetry: 20,
          fragLoadingRetryDelay: 500,
        });
        hlsRef.current = hls;
        const markHlsPlayable = () => {
          if (sourceToken !== sourceLoadTokenRef.current) return;
          hlsRecoveryAttemptsRef.current = 0;
          hasPlayableDataRef.current = true;
          transcodeSeekActiveRef.current = false;
          setPlayerState('ready');
          setStatusMessage('');
          applyInitialResume();
          playIfAllowed();
        };
        hls.on(Events.MEDIA_ATTACHED, () => {
          if (sourceToken !== sourceLoadTokenRef.current) return;
          hls.loadSource(streamUrl);
        });
        hls.on(Events.MANIFEST_PARSED, () => {
          if (sourceToken !== sourceLoadTokenRef.current) return;
          hls.startLoad(hlsStartPosition);
        });
        hls.on(Events.FRAG_BUFFERED, markHlsPlayable);
        hls.attachMedia(video);
        hls.on(Events.ERROR, (_event, data: ErrorData) => {
          if (sourceToken !== sourceLoadTokenRef.current) return;
          console.warn(`[player] HLS error ${hlsErrorSummary(data)}`);
          const restartLocalHls = () => {
            if (!streamIsTranscoded || hlsTranscodeRestartAttemptsRef.current >= HLS_TRANSCODE_RESTART_ATTEMPTS) {
              return false;
            }

            hlsTranscodeRestartAttemptsRef.current += 1;
            hlsRecoveryAttemptsRef.current = 0;
            const currentTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
            const restartAt = transcodeStartSecondsRef.current + currentTime;
            setPlayerState('loading');
            setStatusMessage('Restarting local stream...');
            setErrorMessage(null);
            void startTranscodedFallback(restartAt, { force: true, allowNearEnd: true });
            return true;
          };

          if (!data.fatal) return;
          if (shouldRestartMissingLocalHls(data) && !hasPlayableDataRef.current && restartLocalHls()) return;

          if (data.type === ErrorTypes.NETWORK_ERROR && hlsRecoveryAttemptsRef.current < HLS_RECOVERY_ATTEMPTS) {
            hlsRecoveryAttemptsRef.current += 1;
            setPlayerState('loading');
            setStatusMessage('Reconnecting stream...');
            setErrorMessage(null);
            const currentTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
            hls.startLoad(Math.max(0, currentTime - 1));
            return;
          }

          if (data.type === ErrorTypes.MEDIA_ERROR && hlsRecoveryAttemptsRef.current < HLS_RECOVERY_ATTEMPTS) {
            hlsRecoveryAttemptsRef.current += 1;
            setPlayerState('loading');
            setStatusMessage('Recovering playback...');
            setErrorMessage(null);
            hls.recoverMediaError();
            return;
          }

          if (restartLocalHls()) return;

          if (!didTryTranscodeRef.current && !streamIsTranscoded) {
            setStatusMessage('Trying local compatible stream...');
            void startTranscodedFallback(playableStartPosition(filePath, probedDurationRef.current), { force: true });
          } else {
            setPlayerState('error');
            setErrorMessage(data.details ? `HLS playback error: ${data.details}` : 'Unable to play HLS stream.');
          }
        });
      }).catch((error: unknown) => {
        if (sourceToken !== sourceLoadTokenRef.current) return;
        console.error('[player] Failed to load HLS runtime', error);
        setPlayerState('error');
        setErrorMessage('Unable to load HLS playback support.');
      });
    } else {
      video.src = streamUrl;
    }

    const onLoadStart = () => {
      if (sourceToken !== sourceLoadTokenRef.current) return;
      if (pendingSwap) return;
      if (hasPlayableDataRef.current || video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) return;
      setPlayerState('loading');
      setStatusMessage(streamIsTranscoded ? 'Loading local stream...' : 'Buffering...');
      setErrorMessage(null);
    };

    const onWaiting = () => {
      if (sourceToken !== sourceLoadTokenRef.current) return;
      if (pendingSwap) return;
      // Having played earlier does not mean the new seek position is buffered.
      if (!video.seeking && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return;
      setPlayerState('loading');
      setStatusMessage('Buffering...');
    };

    const onPlay = () => {
      userPausedRef.current = false;
      setPaused(false);
    };

    const onPause = () => {
      if (performance.now() > suppressPauseIntentUntilMsRef.current) {
        userPausedRef.current = true;
      }
      setPaused(true);
    };

    const onDuration = () => {
      const mediaDuration = Number.isFinite(video.duration) ? video.duration : 0;
      updatePlaybackSnapshot(playbackPositionRef.current, probedDurationRef.current || mediaDuration, { forceReact: true });
      applyInitialResume();
    };

    const onTime = () => {
      if (sourceToken !== sourceLoadTokenRef.current) return;
      if (!initialResumeApplied) {
        applyInitialResume();
        if (!initialResumeApplied) return;
      }
      const currentTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      const totalDuration = probedDurationRef.current || (Number.isFinite(video.duration) ? video.duration : 0);
      const absolutePosition = absoluteMediaSeconds(currentTime, {
        mode: streamIsTranscoded && !streamIsSeekableRef.current ? 'offset' : 'absolute',
        offsetSeconds: transcodeStartSecondsRef.current,
      });
      const nextPosition = clampSeconds(absolutePosition, totalDuration || undefined);
      const now = Date.now();
      // While scrubbing, or while a transcoded seek is restarting, the on-screen
      // position is driven by the user's target — don't let the old/outgoing
      // stream's timeupdates pull it back.
      if (!isScrubbingRef.current && !transcodeSeekActiveRef.current) {
        updatePlaybackSnapshot(nextPosition, totalDuration, {
          forceReact: totalDuration > 0 && totalDuration - nextPosition <= END_COMPLETION_TOLERANCE_SECONDS,
        });
      }
      if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && playerStateRef.current === 'error') {
        hasPlayableDataRef.current = true;
        playerStateRef.current = 'ready';
        setPlayerState('ready');
        setErrorMessage(null);
      }
      if (nextPosition > 10 && totalDuration > 0 && now - lastProgressSaveRef.current >= PROGRESS_SAVE_INTERVAL_MS) {
        lastProgressSaveRef.current = now;
        void savePlaybackProgress(filePath, nextPosition, totalDuration);
      }
    };

    const onVolumeChange = () => {
      setVolume(video.volume);
      if (video.volume > 0) lastAudibleVolumeRef.current = video.volume;
      muteCommandRef.current = null;
      setMuted(video.muted);
    };

    const onLoadedMetadata = () => {
      if (sourceToken !== sourceLoadTokenRef.current) return;
      const timingAttempt = playbackTimingAttemptRef.current;
      if (timingAttempt && !timingAttempt.metadataReported) {
        timingAttempt.metadataReported = true;
        logPlaybackTiming('metadata_loaded');
      }
      const mediaDuration = Number.isFinite(video.duration) ? video.duration : 0;
      if (video.videoWidth && video.videoHeight) setPlayingVideoSize({ width: video.videoWidth, height: video.videoHeight });
      updatePlaybackSnapshot(playbackPositionRef.current, probedDurationRef.current || mediaDuration, { forceReact: true });
      applyNativeTextTrackVisibilityRef.current();
      if (pendingSwap && resumeSeconds > 0 && mediaDuration) {
        const streamPosition = pendingSwap.seekable
          ? resumeSeconds
          : Math.max(0, resumeSeconds - pendingSwap.transcodeStartSeconds);
        video.currentTime = Math.min(streamPosition, Math.max(0, video.duration - 0.1));
      } else {
        applyInitialResume();
      }
    };

    const onSeeking = () => {
      if (sourceToken !== sourceLoadTokenRef.current) return;
      setSeekLoading(true);
      setPlayerState('loading');
      setStatusMessage('Seeking...');
    };
    const onSeeked = () => {
      if (sourceToken !== sourceLoadTokenRef.current || video.seeking) return;
      const required = video.paused ? HTMLMediaElement.HAVE_CURRENT_DATA : HTMLMediaElement.HAVE_FUTURE_DATA;
      if (video.readyState >= required) onPlayable();
    };
    const onPlayable = () => {
      if (sourceToken !== sourceLoadTokenRef.current || video.seeking) return;
      const required = video.paused ? HTMLMediaElement.HAVE_CURRENT_DATA : HTMLMediaElement.HAVE_FUTURE_DATA;
      if (video.readyState < required) return;
      setSeekLoading(false);
      const timingAttempt = playbackTimingAttemptRef.current;
      if (timingAttempt && !timingAttempt.sourceOpenedReported) {
        timingAttempt.sourceOpenedReported = true;
        logPlaybackTiming('source_opened');
      }
      hlsRecoveryAttemptsRef.current = 0;
      hasPlayableDataRef.current = true;
      transcodeSeekActiveRef.current = false;
      setPlayerState('ready');
      setStatusMessage('');
      completePendingSwap();
      applyInitialResume();
      playIfAllowed();
    };

    const onPlaying = () => {
      if (sourceToken !== sourceLoadTokenRef.current || video.seeking) return;
      setSeekLoading(false);
      hlsRecoveryAttemptsRef.current = 0;
      hasPlayableDataRef.current = true;
      transcodeSeekActiveRef.current = false;
      setPlayerState('ready');
      setStatusMessage('');
      applyInitialResume();
      userPausedRef.current = false;
      setPaused(false);
      completePendingSwap();
      reportFirstFrame('browser');
    };

    const onEnded = () => {
      // The old source can still deliver an `ended` event after the parent has
      // requested another episode. Never let that stale event restart playback.
      if (sourceToken !== sourceLoadTokenRef.current || pendingEpisodeTransitionRef.current) return;
      const creditsCompletionRequested = pendingCreditsCompletionRef.current;
      pendingCreditsCompletionRef.current = false;
      const currentTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      const totalDuration = probedDurationRef.current || (Number.isFinite(video.duration) ? video.duration : 0);
      const eventPosition = clampSeconds(absoluteMediaSeconds(currentTime, {
        mode: streamIsTranscoded && !streamIsSeekableRef.current ? 'offset' : 'absolute',
        offsetSeconds: transcodeStartSecondsRef.current,
      }), totalDuration || undefined);
      // Chromium/HLS can briefly report a reset or stale currentTime while
      // dispatching `ended`. Keep the furthest confirmed playback snapshot so
      // a true media ending is not mistaken for an early transcode cutoff and
      // restarted from the beginning.
      const endedPosition = clampSeconds(
        Math.max(eventPosition, playbackPositionRef.current),
        totalDuration || undefined,
      );
      if (creditsCompletionRequested) {
        latestEpisodePlaybackRef.current.markCurrentEpisodeComplete();
        setPaused(true);
        // Skip Credits explicitly requests the next episode, bypassing the
        // still-watching prompt used for natural endings.
        if (latestEpisodePlaybackRef.current.nextEpisodeFile) {
          latestEpisodePlaybackRef.current.scheduleNextEpisode();
        }
        return;
      }
      const nearEnoughToComplete = totalDuration > 0
        && totalDuration - endedPosition <= Math.max(END_COMPLETION_TOLERANCE_SECONDS, REPLAY_FROM_START_REMAINING_SECONDS);
      if (nearEnoughToComplete) {
        latestEpisodePlaybackRef.current.markCurrentEpisodeComplete();
        setPaused(true);
        if (latestEpisodePlaybackRef.current.nextEpisodeFile) {
          latestEpisodePlaybackRef.current.autoAdvance();
        }
        return;
      }
      if (totalDuration > 0 && endedPosition < totalDuration - END_COMPLETION_TOLERANCE_SECONDS) {
        hlsTranscodeRestartAttemptsRef.current = 0;
        void startTranscodedFallback(endedPosition, { force: true, allowNearEnd: true });
        return;
      }
      if (totalDuration > 0) {
        latestEpisodePlaybackRef.current.markCurrentEpisodeComplete();
      }
      setPaused(true);
      if (latestEpisodePlaybackRef.current.nextEpisodeFile) {
        latestEpisodePlaybackRef.current.autoAdvance();
      }
    };

    const onError = () => {
      if (sourceToken !== sourceLoadTokenRef.current) return;
      transcodeSeekActiveRef.current = false;
      setPaused(true);
      if (!isHlsSource && !didTryTranscodeRef.current) {
        setStatusMessage('Trying local compatible stream...');
        const fallbackStart = video.currentTime > 0
          ? video.currentTime
          : playableStartPosition(filePath, probedDurationRef.current);
        void startTranscodedFallback(fallbackStart, { force: true, allowNearEnd: true });
        return;
      }
      setPlayerState('error');
      setErrorMessage(mediaErrorMessage(video.error));
    };

    const onBufferProgress = () => {
      if (sourceToken !== sourceLoadTokenRef.current) return;
      const offset = streamIsTranscoded && !streamIsSeekableRef.current ? transcodeStartSecondsRef.current : 0;
      const ranges = Array.from({ length: video.buffered.length }, (_, index) => ({
        start: video.buffered.start(index) + offset, end: video.buffered.end(index) + offset,
      }));
      setBufferedRanges(previous => previous.length === ranges.length
        && previous.every((range, index) => range.start === ranges[index].start && range.end === ranges[index].end) ? previous : ranges);
    };
    setBufferedRanges([]);
    onBufferProgress();
    video.addEventListener('progress', onBufferProgress);
    video.addEventListener('timeupdate', onBufferProgress);
    video.addEventListener('emptied', onBufferProgress);
    video.addEventListener('loadstart', onLoadStart);
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('seeking', onSeeking);
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('loadeddata', onPlayable);
    video.addEventListener('canplay', onPlayable);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('durationchange', onDuration);
    video.addEventListener('loadedmetadata', onLoadedMetadata);
    video.addEventListener('timeupdate', onTime);
    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onPause);
    video.addEventListener('volumechange', onVolumeChange);
    video.addEventListener('ended', onEnded);
    video.addEventListener('error', onError);
    video.preload = 'auto';
    video.autoplay = !(pendingSwap?.wasPaused ?? userPausedRef.current);
    if (!isHlsSource) {
      video.load();
      playIfAllowed();
    }

    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      onPlayable();
    }

    return () => {
      sourceLoadTokenRef.current += 1;
      video.autoplay = false;
      video.removeEventListener('progress', onBufferProgress);
      video.removeEventListener('timeupdate', onBufferProgress);
      video.removeEventListener('emptied', onBufferProgress);
      video.removeEventListener('loadstart', onLoadStart);
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('seeking', onSeeking);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('loadeddata', onPlayable);
      video.removeEventListener('canplay', onPlayable);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('durationchange', onDuration);
      video.removeEventListener('loadedmetadata', onLoadedMetadata);
      video.removeEventListener('timeupdate', onTime);
      video.removeEventListener('play', onPlay);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('volumechange', onVolumeChange);
      video.removeEventListener('ended', onEnded);
      video.removeEventListener('error', onError);
      clearHls();
      clearVideoElement(video);
    };
  }, [
    filePath,
    streamUrl,
    streamIsTranscoded,
    clearHls,
    clearVideoElement,
    isScrubbingRef,
    latestEpisodePlaybackRef,
    logPlaybackTiming,
    playableStartPosition,
    reportFirstFrame,
    savePlaybackProgress,
    startTranscodedFallback,
    updatePlaybackSnapshot,
  ]);

  useEffect(() => () => {
    resetSurfaceDoubleClickGuard();
    if (subtitleStyleApplyTimerRef.current) {
      clearTimeout(subtitleStyleApplyTimerRef.current);
      subtitleStyleApplyTimerRef.current = null;
    }
    if (nativeSubtitleStyleRefreshRafRef.current !== null) {
      cancelAnimationFrame(nativeSubtitleStyleRefreshRafRef.current);
      nativeSubtitleStyleRefreshRafRef.current = null;
    }
    nativeSeekGuardRef.current = null;
    if (transcodeSeekTimerRef.current) {
      clearTimeout(transcodeSeekTimerRef.current);
      transcodeSeekTimerRef.current = null;
    }
    if (transcodeSeekSafetyRef.current) {
      clearTimeout(transcodeSeekSafetyRef.current);
      transcodeSeekSafetyRef.current = null;
    }
  }, [resetSurfaceDoubleClickGuard]);

  // Stop transcode session when component closes.
  useEffect(() => () => {
    playerActiveRef.current = false;
    userPausedRef.current = true;
    loadTokenRef.current += 1;
    sourceLoadTokenRef.current += 1;
    void stopTranscodeSession();
  }, [stopTranscodeSession]);

  // ─── Controls ──────────────────────────────────────────────────────────────

  const togglePlayback = useCallback((resumeRewindSeconds: number) => {
    if (playerState === 'loading') return;
    if (nativePlaybackEndedRef.current && playbackEngineRef.current?.kind !== 'libvlc') {
      nativePlaybackEndedRef.current = false;
      setPlayerState('loading');
      setStatusMessage('Preparing stream...');
      setReloadToken((value) => value + 1);
      return;
    }
    if (playbackEngineRef.current) {
      const engine = playbackEngineRef.current;
      nativePlaybackEndedRef.current = false;
      const wasPaused = userPausedRef.current;
      const nextPaused = !wasPaused;
      userPausedRef.current = nextPaused;
      setPaused(nextPaused);
      void (nextPaused ? engine.pause() : engine.play(isLiveStream ? 0 : resumeRewindSeconds)).catch((error) => {
        if (playbackEngineRef.current !== engine || userPausedRef.current !== nextPaused) return;
        userPausedRef.current = wasPaused;
        setPaused(wasPaused);
        console.warn('[player] play/pause command failed:', error);
      });
      return;
    }
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      if (browserResumeRewindPendingRef.current && !isLiveStream && !video.ended && resumeRewindSeconds > 0) {
        // Seek within this source's timeline, including an offset transcode.
        // A discarded earlier segment must not restart the entire stream.
        const position = video.currentTime;
        for (let index = 0; index < video.seekable.length; index += 1) {
          if (position < video.seekable.start(index) || position > video.seekable.end(index)) continue;
          try { video.currentTime = resumeRewindTarget(position, resumeRewindSeconds, video.seekable.start(index)); }
          catch (error) { console.warn('[player] Resume rewind unavailable:', error); }
          break;
        }
      }
      browserResumeRewindPendingRef.current = false;
      userPausedRef.current = false;
      video.autoplay = true;
      void video.play().catch(() => { userPausedRef.current = true; setPaused(true); });
      return;
    }
    browserResumeRewindPendingRef.current = true;
    userPausedRef.current = true;
    video.autoplay = false;
    video.pause();
  }, [isLiveStream, playerState]);

  const togglePlay = useCallback(() => togglePlayback(rewindOnResumeSeconds), [rewindOnResumeSeconds, togglePlayback]);

  const persistFinalPlaybackProgress = useCallback(async () => {
    if (playbackEngineRef.current) {
      const snapshotPosition = playbackPositionRef.current;
      const snapshotDuration = playbackDurationRef.current || probedDurationRef.current;
      if (snapshotPosition > (addonTarget ? 0 : 10) && snapshotDuration > 0) {
        await savePlaybackProgress(filePath, snapshotPosition, snapshotDuration);
      }
      return;
    }
    const video = videoRef.current;
    const snapshot = playbackProgressForExit({
      videoPosition: video?.currentTime ?? 0,
      snapshotPosition: playbackPositionRef.current,
      transcodeStartSeconds: transcodeStartSecondsRef.current,
      streamIsTranscoded,
      probedDuration: probedDurationRef.current,
      snapshotDuration: playbackDurationRef.current,
      videoDuration: video?.duration ?? 0,
    });
    if (snapshot.position <= (addonTarget ? 0 : 10) || snapshot.duration <= 0) return;
    updatePlaybackSnapshot(snapshot.position, snapshot.duration, { forceReact: true });
    await savePlaybackProgress(filePath, snapshot.position, snapshot.duration);
  }, [addonTarget, filePath, savePlaybackProgress, streamIsTranscoded, updatePlaybackSnapshot]);

  const shutdownPlayback = useCallback((): Promise<void> => {
    if (shutdownPromiseRef.current) return shutdownPromiseRef.current;

    const request = (async () => {
      resetSurfaceDoubleClickGuard();
      playerActiveRef.current = false;
      userPausedRef.current = true;
      loadTokenRef.current += 1;
      sourceLoadTokenRef.current += 1;

      const progressSave = persistFinalPlaybackProgress().catch(error => {
        console.warn('[player] Could not persist final playback progress:', error);
      });

      clearHls();
      const engine = playbackEngineRef.current;
      playbackEngineRef.current = null;
      const engineShutdown = (async () => { await engine?.destroy(); })().catch(error => {
        console.warn('[player] Could not destroy the playback engine cleanly:', error);
      });
      setNativePlaybackActive(false);
      setNativeEngineKind(null);
      nativePlaybackEndedRef.current = false;
      document.documentElement.classList.remove('loom-native-active');
      const video = videoRef.current;
      if (video) {
        video.autoplay = false;
        clearVideoElement(video);
      }
      try {
        await stopTranscodeSession();
      } catch (error) {
        console.warn('[player] Could not stop the transcode session cleanly:', error);
      }
      await Promise.all([progressSave, engineShutdown]);
    })();

    shutdownPromiseRef.current = request;
    return request;
  }, [resetSurfaceDoubleClickGuard, clearHls, clearVideoElement, persistFinalPlaybackProgress, stopTranscodeSession]);

  useEffect(() => registerPlaybackShutdown(() => {
    const shutdown = shutdownPlayback();
    onClose();
    return shutdown;
  }), [onClose, shutdownPlayback]);

  const handleClose = useCallback((event?: React.SyntheticEvent) => {
    event?.preventDefault();
    void shutdownPlayback();
    onClose();
  }, [onClose, shutdownPlayback]);

  const handleBack = useCallback((event?: React.SyntheticEvent) => {
    event?.preventDefault();
    void shutdownPlayback();
    onClose();
  }, [onClose, shutdownPlayback]);

  const handlePlayerEscape = useCallback(() => {
    if (showLiveGuide) {
      setShowLiveGuide(false);
      return;
    }
    if (showMarkerEditor) {
      setShowMarkerEditor(false);
      return;
    }
    if (showMediaPanel) {
      setShowMediaPanel(false);
      return;
    }
    if (showSidebar) {
      setShowSidebar(false);
      return;
    }
    if (fullscreen) {
      toggleFullscreen();
      return;
    }
    void handleBack();
  }, [fullscreen, handleBack, showLiveGuide, showMarkerEditor, showMediaPanel, showSidebar, toggleFullscreen]);

  useModalLayer({ contentRef: containerRef, onEscape: handlePlayerEscape, priority: -1 });
  useModalLayer({
    open: playerState === 'error',
    contentRef: errorDialogRef,
    onEscape: () => { void handleClose(); },
    initialFocusRef: errorRetryButtonRef,
  });
  useModalLayer({
    open: showMediaPanel,
    contentRef: mediaPanelDialogRef,
    onEscape: () => setShowMediaPanel(false),
  });
  useModalLayer({
    open: hasEpisodes && showSidebar,
    contentRef: episodePanelDialogRef,
    onEscape: () => setShowSidebar(false),
  });
  useModalLayer({
    open: showMarkerEditor,
    contentRef: markerDialogRef,
    onEscape: () => setShowMarkerEditor(false),
  });

  // Subtitles have their own tray; this one holds Audio and Video.
  const openMediaPanel = useCallback(() => {
    if (showMediaPanel && mediaPanelTab !== 'subtitles') {
      setShowMediaPanel(false);
      return;
    }

    setShowSidebar(false);
    setShowLiveGuide(false);
    setMediaPanelTab('audio');
    setShowMediaPanel(true);
  }, [showMediaPanel, mediaPanelTab]);

  const openEpisodePanel = useCallback(() => {
    if (showSidebar) {
      setShowSidebar(false);
      return;
    }

    setShowMediaPanel(false);
    setShowLiveGuide(false);
    setShowSidebar(true);
  }, [showSidebar]);

  const handleIframeLoad = useCallback(() => {
    if (!activeIframeUrl) return;
    const timingAttempt = playbackTimingAttemptRef.current;
    if (timingAttempt) {
      timingAttempt.engine = null;
      timingAttempt.mode = 'direct';
      if (!timingAttempt.sourceOpenedReported) {
        timingAttempt.sourceOpenedReported = true;
        logPlaybackTiming('source_opened');
      }
      if (!timingAttempt.firstFrameReported) {
        timingAttempt.firstFrameReported = true;
        logPlaybackTiming('first_frame');
      }
    }
    setPlayerState('ready');
    setStatusMessage('');
    setPaused(false);
  }, [logPlaybackTiming, activeIframeUrl]);

  useEffect(() => {
    if (!activeIframeUrl || playerState !== 'loading') return;
    const timeout = window.setTimeout(() => {
      if (playerStateRef.current !== 'loading') return;
      setErrorMessage('The stream player did not load. Try another source.');
      setPlayerState('error');
    }, 20_000);
    return () => window.clearTimeout(timeout);
  }, [playerState, activeIframeUrl]);

  const showSubtitlesPanel = useCallback(() => {
    setShowSidebar(false);
    setMediaPanelTab('subtitles');
    setShowMediaPanel(true);
  }, []);

  const openSubtitlesPanel = useCallback(() => {
    if (showMediaPanel && mediaPanelTab === 'subtitles') {
      setShowMediaPanel(false);
      return;
    }

    showSubtitlesPanel();
  }, [showMediaPanel, mediaPanelTab, showSubtitlesPanel]);

  useEffect(() => {
    if (playbackEngineRef.current) {
      void playbackEngineRef.current.setSpeed(playbackRate);
      return;
    }
    const video = videoRef.current;
    if (video) {
      video.playbackRate = playbackRate;
    }
  }, [nativePlaybackActive, playbackRate, streamUrl]);

  useEffect(() => {
    if (!nativePlaybackActive || !playbackEngineRef.current) return;
    const normalizeRatio = (value: string) => value.replace(/\s*\/\s*/, ':');
    const engine = playbackEngineRef.current;
    void engine.setVideoAspect(aspectMode === 'default' ? null : normalizeRatio(aspectMode)).catch((error) => {
      setErrorMessage(error instanceof Error ? error.message : 'The video aspect ratio could not be changed.');
    });
  }, [aspectMode, nativePlaybackActive]);

  useEffect(() => {
    if (!nativePlaybackActive || !playbackEngineRef.current) return;
    const crop = cropMode === 'none' || cropMode === 'custom' ? null : cropMode.replace(/\s*\/\s*/, ':');
    const engine = playbackEngineRef.current;
    // A null crop clears the native crop. Skipping it leaves the previous
    // ratio active even though the controls now show None.
    void engine.setVideoCrop(crop).catch((error) => {
      setErrorMessage(error instanceof Error ? error.message : 'The video crop could not be changed.');
    });
  }, [cropMode, nativePlaybackActive]);

  useEffect(() => {
    const engine = playbackEngineRef.current;
    if (!nativePlaybackActive || !engine || engine.kind === 'libvlc') return;
    void engine.setVideoRotation(rotation).catch((error) => {
      setErrorMessage(error instanceof Error ? error.message : 'The video rotation could not be changed.');
    });
  }, [nativeEngineKind, nativePlaybackActive, rotation]);

  useEffect(() => {
    if (!nativePlaybackActive || !playbackEngineRef.current) return;
    const style = subtitleStyleRef.current;
    void playbackEngineRef.current.setSubtitleDelay(0);
    void playbackEngineRef.current.setAudioDelay(audioDelay);
    if (playbackEngineRef.current.kind !== 'libvlc') {
      void playbackEngineRef.current.setSubtitleStyle({
        fontSize: Math.round(style.fontSize * style.scale),
        color: style.fontColor,
        borderColor: style.borderColor,
        borderWidth: style.borderEnabled && !style.backgroundEnabled ? style.borderWidth : 0,
        backgroundColor: subtitleBackgroundColor(style),
        position: style.position,
      });
    }
  }, [audioDelay, nativePlaybackActive]);

  useEffect(() => {
    applyNativeTextTrackVisibility();
  }, [applyNativeTextTrackVisibility, subtitleStyle]);

  const seekTo = useCallback((targetSeconds: number, options: { restartTranscoded?: boolean; updateSnapshot?: boolean } = {}) => {
    if (isLiveStream) return;
    const previousPosition = playbackPositionRef.current;
    const nextPosition = clampSeconds(targetSeconds, duration || playbackDurationRef.current || undefined);
    if (options.updateSnapshot !== false) {
      updatePlaybackSnapshot(nextPosition, duration || playbackDurationRef.current, { forceReact: true });
    }

    if (playbackEngineRef.current) {
      nativePlaybackEndedRef.current = false;
      const seekGuard = {
        id: ++nextSeekIdRef.current,
        expiresAt: performance.now() + NATIVE_SEEK_GUARD_TIMEOUT_MS,
      };
      nativeSeekGuardRef.current = seekGuard;
      nativeSeekLoadingRef.current = {};
      setBufferingPercent(null);
      setSeekLoading(true);
      if (showStreamingLoadingProgress) {
        setPlayerState('loading');
        setStatusMessage('Buffering...');
      }
      const engine = playbackEngineRef.current;
      void engine.seek(nextPosition, { seekId: seekGuard.id }).catch(() => {
        if (playbackEngineRef.current === engine && nativeSeekGuardRef.current === seekGuard) {
          updatePlaybackSnapshot(previousPosition, playbackDurationRef.current, { forceReact: true });
          nativeSeekGuardRef.current = null;
          nativeSeekLoadingRef.current = null;
          setSeekLoading(false);
          setPlayerState('ready');
          setStatusMessage('');
        }
      });
      return;
    }

    nativeSeekGuardRef.current = null;

    const video = videoRef.current;
    if (!video) return;
    setSeekLoading(true);
    if (showStreamingLoadingProgress) {
      setPlayerState('loading');
      setStatusMessage('Seeking...');
    }
    const shouldResumeAfterSeek = !video.paused && !userPausedRef.current;
    suppressPauseIntentUntilMsRef.current = performance.now() + 1500;
    const seekGeneration = ++transcodeSeekGenerationRef.current;
    const currentStreamPosition = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const directDuration = Number.isFinite(video.duration) ? video.duration : duration;
    const restartTranscodeAt = (target: number, forceRestart = false, generation = seekGeneration) => {
      transcodeSeekActiveRef.current = true;
      if (transcodeSeekSafetyRef.current) clearTimeout(transcodeSeekSafetyRef.current);
      transcodeSeekSafetyRef.current = setTimeout(() => {
        transcodeSeekSafetyRef.current = null;
        transcodeSeekActiveRef.current = false;
      }, TRANSCODE_SEEK_HOLD_TIMEOUT_MS);
      hlsTranscodeRestartAttemptsRef.current = 0;
      if (streamUsesBrowserPipelineRef.current) {
        void startBrowserStreamAt(target, {
          showSeekingStatus: true,
          seekGeneration: generation,
        });
        return;
      }
      void startTranscodedFallback(target, {
        ...transcodeSeekRestartOptions({ forceRestart }),
        seekGeneration: generation,
      });
    };

    const scheduleTranscodedSeekRestart = (target: number, forceRestart = false) => {
      // A new seek supersedes any restart still waiting in the debounce window.
      if (transcodeSeekTimerRef.current) {
        clearTimeout(transcodeSeekTimerRef.current);
        transcodeSeekTimerRef.current = null;
      }

      transcodeSeekActiveRef.current = true;
      pendingTranscodeSeekRef.current = target;

      // Deliberate restarts (track changes) bypass the debounce.
      if (forceRestart) {
        pendingTranscodeSeekRef.current = null;
        restartTranscodeAt(target, true, seekGeneration);
        return;
      }

      transcodeSeekTimerRef.current = setTimeout(() => {
        transcodeSeekTimerRef.current = null;
        const pendingTarget = pendingTranscodeSeekRef.current;
        pendingTranscodeSeekRef.current = null;
        if (pendingTarget !== null && seekGeneration === transcodeSeekGenerationRef.current) {
          restartTranscodeAt(pendingTarget, false, seekGeneration);
        }
      }, TRANSCODE_SEEK_DEBOUNCE_MS);
    };

    // Seekable transcoded streams expose a full-duration HLS VOD playlist. Let
    // hls.js request the target segment; the local server materializes it on
    // demand. Restarting the whole HLS session for each scrub makes late-episode
    // seeks fragile and can leave the UI pinned to the previous stream.
    if (streamIsTranscoded && streamIsSeekableRef.current) {
      if (options.restartTranscoded) {
        scheduleTranscodedSeekRestart(nextPosition, true);
        return;
      }

      const targetPosition = clampSeconds(nextPosition, directDuration || undefined);
      const canSeekInstantly = isTimeBuffered(video.buffered, targetPosition)
        || Math.abs(targetPosition - currentStreamPosition) < 0.5;
      pendingTranscodeSeekRef.current = null;
      transcodeSeekActiveRef.current = !canSeekInstantly;
      if (!canSeekInstantly) {
        if (transcodeSeekSafetyRef.current) clearTimeout(transcodeSeekSafetyRef.current);
        transcodeSeekSafetyRef.current = setTimeout(() => {
          transcodeSeekSafetyRef.current = null;
          transcodeSeekActiveRef.current = false;
        }, TRANSCODE_SEEK_HOLD_TIMEOUT_MS);
        hlsTranscodeRestartAttemptsRef.current = 0;
        setPlayerState('loading');
        setStatusMessage('Seeking local stream...');
        setErrorMessage(null);
      }
      video.currentTime = targetPosition;
      hlsRef.current?.startLoad(targetPosition);
      if (shouldResumeAfterSeek) {
        void video.play().catch(() => setPaused(true));
      }
      return;
    }

    // Only the linear fallback (unknown duration) needs an encoder restart.
    if (streamIsTranscoded && !streamIsSeekableRef.current) {
      const streamOffset = transcodeStartSecondsRef.current;
      const streamPosition = playerSecondsForAbsolute(nextPosition, {
        mode: 'offset',
        offsetSeconds: streamOffset,
      });
      const streamDuration = directDuration || undefined;
      // playerSecondsForAbsolute clamps positions before the current window to
      // zero. Treating that zero as seekable is what made a backward scrub snap
      // straight back to the original resume point instead of reloading there.
      const targetIsInsideCurrentWindow = nextPosition >= streamOffset;
      const canSeekInCurrentStream = targetIsInsideCurrentWindow
        && !options.restartTranscoded
        && isTimeBuffered(video.buffered, streamPosition);

      if (canSeekInCurrentStream) {
        // Target is already encoded and buffered — native seek, instant.
        pendingTranscodeSeekRef.current = null;
        transcodeSeekActiveRef.current = false;
        video.currentTime = clampSeconds(streamPosition, streamDuration);
        if (shouldResumeAfterSeek) {
          void video.play().catch(() => setPaused(true));
        }
        return;
      }

      // Target is outside the encoded region, so a re-encode from this point is
      // unavoidable. Hold the scrubber at the requested spot and coalesce a
      // burst of seeks so FFmpeg restarts once for the final target.
      scheduleTranscodedSeekRestart(nextPosition, Boolean(options.restartTranscoded));
      return;
    }

    if (shouldRestartUnseekableDirectStream({
      streamIsTranscoded,
      seekable: video.seekable,
      targetSeconds: nextPosition,
    })) {
      transcodeSeekActiveRef.current = true;
      hlsTranscodeRestartAttemptsRef.current = 0;
      void startTranscodedFallback(nextPosition, {
        force: true,
        allowNearEnd: true,
        showSeekingStatus: true,
      });
      return;
    }

    video.currentTime = clampSeconds(nextPosition, directDuration || undefined);
    if (shouldResumeAfterSeek) {
      void video.play().catch(() => setPaused(true));
    }
  }, [duration, isLiveStream, showStreamingLoadingProgress, startBrowserStreamAt, startTranscodedFallback, streamIsTranscoded, updatePlaybackSnapshot]);

  const seekWithFeedback = useCallback((targetSeconds: number) => {
    if (isLiveStream || !Number.isFinite(targetSeconds)
      || (!playbackEngineRef.current && !videoRef.current)) return;
    const currentPosition = playbackPositionRef.current;
    const nextPosition = clampSeconds(targetSeconds, duration || playbackDurationRef.current || undefined);
    seekTo(nextPosition);
    setVolumeIndicatorVisible(false);
    showSeekFeedback(nextPosition - currentPosition);
  }, [duration, isLiveStream, seekTo, showSeekFeedback]);

  const { handleProgressKeyDown, handleProgressPointerDown, isScrubbing } = usePlayerScrubbing({
    duration,
    isScrubbingRef,
    refineKeyframes: nativeEngineKind === 'mpv',
    getScrubPreview: () => {
      const engine = playbackEngineRef.current;
      if (!engine || showStreamingLoadingProgress || isMediaProtocolUrl(filePath)
        || isNetworkLikePath(filePath) || filePath.startsWith('/private/var/automount/')) return;
      // Keep previews away from EOF. Only a release at the end should complete
      // an episode or advance the queue.
      const lastPreview = Math.max(0, duration - 0.5);
      return async (target, precise) => {
        if (playbackEngineRef.current === engine) await engine.seek(Math.min(target, lastPreview), { preview: !precise });
      };
    },
    playbackPositionRef,
    scopeKey: filePath,
    seekTo,
    previewPlaybackPosition,
  });

  useLayoutEffect(() => {
    setPlaybackProgressAnimation(
      nativePlaybackActive && !paused && !seekLoading && !isScrubbing && playerState === 'ready' && showControls,
      playbackRate,
    );
  }, [isScrubbing, nativePlaybackActive, paused, playbackRate, playerState, seekLoading, setPlaybackProgressAnimation, showControls]);

  const handleVolume = useCallback((v: number) => {
    volumeCommandRef.current = v;
    muteCommandRef.current = { muted: v === 0, until: Date.now() + 1500 };
    if (v > 0) lastAudibleVolumeRef.current = v;
    showVolumeIndicator(v);
    setVolume(v);
    setMuted(v === 0);
    if (playbackEngineRef.current) {
      void playbackEngineRef.current.setVolume(v);
      void playbackEngineRef.current.setMuted(v === 0);
      return;
    }
    const video = videoRef.current;
    if (!video) return;
    video.volume = v;
    video.muted = v === 0;
  }, [showVolumeIndicator]);

  const toggleMute = useCallback(() => {
    const nextMuted = !(muteCommandRef.current?.muted ?? (muted || volume === 0));
    const restoredVolume = !nextMuted && volume === 0 ? lastAudibleVolumeRef.current : volume;
    muteCommandRef.current = { muted: nextMuted, until: Date.now() + 1500 };
    setMuted(nextMuted);
    if (restoredVolume !== volume) {
      volumeCommandRef.current = restoredVolume;
      setVolume(restoredVolume);
    }
    showVolumeIndicator(nextMuted ? 0 : restoredVolume);
    const engine = playbackEngineRef.current;
    if (engine) {
      if (restoredVolume !== volume) void engine.setVolume(restoredVolume);
      void engine.setMuted(nextMuted).catch(() => {
        if (muteCommandRef.current?.muted !== nextMuted) return;
        muteCommandRef.current = null;
        setMuted(!nextMuted);
        showVolumeIndicator(nextMuted ? restoredVolume : 0);
      });
      return;
    }
    const video = videoRef.current;
    if (!video) return;
    if (restoredVolume !== volume) video.volume = restoredVolume;
    video.muted = nextMuted;
  }, [muted, volume, showVolumeIndicator]);

  const restartForTrackChange = useCallback(() => {
    if (playbackEngineRef.current) return;
    if (!streamUrl) return;
    applyNativeTextTrackVisibility();
    didTryTranscodeRef.current = false;
    hlsTranscodeRestartAttemptsRef.current = 0;
    const generation = ++trackChangeGenerationRef.current;
    void startBrowserStreamAt(playbackPositionRef.current, {
      trackChangeGeneration: generation,
    });
  }, [applyNativeTextTrackVisibility, startBrowserStreamAt, streamUrl]);

  const selectedSubtitleIsBurnedIn = useCallback(() => {
    const selected = selectedEmbeddedSubtitle(probeTracksRef.current, selectedSubtitleTrackIndexRef.current);
    return streamIsTranscoded && Boolean(selected && isBitmapSubtitleCodec(selected.track.codec));
  }, [streamIsTranscoded]);

  const applySubtitleStyleToStream = useCallback(() => {
    if (subtitleStyleApplyTimerRef.current) {
      clearTimeout(subtitleStyleApplyTimerRef.current);
      subtitleStyleApplyTimerRef.current = null;
    }
    if (playbackEngineRef.current) {
      const style = subtitleStyleRef.current;
      void playbackEngineRef.current.setSubtitleDelay(0);
      if (playbackEngineRef.current.kind !== 'libvlc') {
        void playbackEngineRef.current.setSubtitleStyle({
          fontSize: Math.round(style.fontSize * style.scale),
          color: style.fontColor,
          borderColor: style.borderColor,
          borderWidth: style.borderEnabled && !style.backgroundEnabled ? style.borderWidth : 0,
          backgroundColor: subtitleBackgroundColor(style),
          position: style.position,
        });
      }
      return;
    }
    applyNativeTextTrackVisibility();
    if (shouldRestartTranscodedSubtitleStyle({
      subtitleIsBurnedIn: selectedSubtitleIsBurnedIn(),
    })) {
      hlsTranscodeRestartAttemptsRef.current = 0;
      void startTranscodedFallback(playbackPositionRef.current, {
        force: true,
        allowNearEnd: true,
        keepReadyDuringRestart: true,
        deferStopCurrent: true,
      });
    }
  }, [applyNativeTextTrackVisibility, selectedSubtitleIsBurnedIn, startTranscodedFallback]);

  const scheduleSubtitleStyleToStream = useCallback(() => {
    if (playbackEngineRef.current) {
      applySubtitleStyleToStream();
      return;
    }
    applyNativeTextTrackVisibility();
    if (!shouldRestartTranscodedSubtitleStyle({
      subtitleIsBurnedIn: selectedSubtitleIsBurnedIn(),
    })) {
      return;
    }
    if (subtitleStyleApplyTimerRef.current) clearTimeout(subtitleStyleApplyTimerRef.current);
    subtitleStyleApplyTimerRef.current = setTimeout(() => {
      subtitleStyleApplyTimerRef.current = null;
      applySubtitleStyleToStream();
    }, 180);
  }, [applyNativeTextTrackVisibility, applySubtitleStyleToStream, selectedSubtitleIsBurnedIn]);

  const setLiveSubtitleStyle = useCallback((updater: (current: SubtitleStyleSettings) => SubtitleStyleSettings) => {
    // Keep subtitle timing locked to the playback clock. Visual style changes
    // are live, but an offset must not be carried into native or overlay
    // playback.
    const next = {
      ...updater(subtitleStyleRef.current),
      delaySeconds: 0,
    };
    subtitleStyleRef.current = next;
    setSubtitleStyle(next);
    scheduleSubtitleStyleToStream();
  }, [scheduleSubtitleStyleToStream]);

  const updateSubtitleStyle = useCallback((key: keyof SubtitleStyleSettings, value: number | string | boolean) => {
    setLiveSubtitleStyle((current) => ({
      ...current,
      [key]: value,
      ...(key === 'backgroundOpacity' && selectedSubtitleStylePreset(current) === 'soft'
        ? { backgroundOpacity: Math.max(MIN_SOFT_BOX_OPACITY, Math.min(MAX_SOFT_BOX_OPACITY, Number(value))) } : {}),
      ...(key === 'borderWidth' ? { borderEnabled: Number(value) > 0 } : {}),
      ...(key === 'backgroundEnabled' && value === true && current.backgroundColor === 'transparent'
        ? { backgroundColor: '#000000' } : {}),
    }));
  }, [setLiveSubtitleStyle]);

  const applySubtitlePreset = useCallback((preset: SubtitleStylePreset) => {
    setLiveSubtitleStyle(current => applySubtitleStylePreset(current, preset));
  }, [setLiveSubtitleStyle]);

  const updateAudioDelay = useCallback((seconds: number) => {
    const nextDelay = Math.max(-60, Math.min(60, seconds));
    audioDelayRef.current = nextDelay;
    setAudioDelay(nextDelay);
    void playbackEngineRef.current?.setAudioDelay(nextDelay);
  }, []);

  const selectVideoTrack = useCallback((trackIndex: number) => {
    if (selectedVideoTrackIndexRef.current === trackIndex) return;
    const previousTrackIndex = selectedVideoTrackIndexRef.current;
    selectedVideoTrackIndexRef.current = trackIndex;
    setSelectedVideoTrackIndex(trackIndex);
    const engine = playbackEngineRef.current;
    if (engine) {
      const revision = ++libVlcTrackSelectionRevisionRef.current.video;
      const isCurrent = () => engine.kind !== 'libvlc'
        || (playbackEngineRef.current === engine && revision === libVlcTrackSelectionRevisionRef.current.video);
      const requestedTrackId = engineTrackId(engine, probeTracksRef.current, 'video', trackIndex);
      if (engine.kind === 'libvlc' && trackIndex >= 0 && requestedTrackId === null) {
        selectedVideoTrackIndexRef.current = previousTrackIndex;
        setSelectedVideoTrackIndex(previousTrackIndex ?? -1);
        setErrorMessage('LibVLC has not exposed that video track yet. Playback was left unchanged.');
        return;
      }
      void engine.selectVideo(requestedTrackId).then(() => {
        if (isCurrent()) setErrorMessage(null);
      }).catch((error) => {
        if (!isCurrent()) return;
        selectedVideoTrackIndexRef.current = previousTrackIndex;
        setSelectedVideoTrackIndex(previousTrackIndex ?? -1);
        setErrorMessage(error instanceof Error ? error.message : 'LibVLC could not change the video track.');
      });
      return;
    }
    restartForTrackChange();
  }, [restartForTrackChange]);

  /* No early return when the requested track is already the selected one. That
     guard compared the request against itself, so once the engine drifted off
     the requested track there was no way to ask for it again — picking it did
     nothing, and only selecting a different track and coming back worked. */
  const selectAudioTrack = useCallback((trackIndex: number) => {
    const previousTrackIndex = selectedAudioTrackIndexRef.current;
    desiredAudioTrackIndexRef.current = trackIndex;
    audioReapplyAttemptsRef.current = 0;
    const selectedTrack = probeTracksRef.current.find((track) => track.index === trackIndex && track.type === 'audio');
    const preference = saveTrackPreference(trackPreferenceScopeKey, 'audio', selectedTrack, trackIndex >= 0);
    const nextPreferences = { ...sharedTrackPreferencesRef.current, audio: preference };
    sharedTrackPreferencesRef.current = nextPreferences;
    selectedAudioTrackIndexRef.current = trackIndex;
    setSelectedAudioTrackIndex(trackIndex);
    const engine = playbackEngineRef.current;
    if (engine) {
      const revision = ++libVlcTrackSelectionRevisionRef.current.audio;
      const isCurrent = () => engine.kind !== 'libvlc'
        || (playbackEngineRef.current === engine && revision === libVlcTrackSelectionRevisionRef.current.audio);
      const requestedTrackId = engineTrackId(engine, probeTracksRef.current, 'audio', trackIndex);
      if (engine.kind === 'libvlc' && trackIndex >= 0 && requestedTrackId === null) {
        desiredAudioTrackIndexRef.current = previousTrackIndex;
        selectedAudioTrackIndexRef.current = previousTrackIndex;
        setSelectedAudioTrackIndex(previousTrackIndex ?? -1);
        setErrorMessage('LibVLC has not exposed that audio track yet. Playback was left unchanged.');
        return;
      }
      void engine.selectAudio(requestedTrackId).then(() => {
        if (isCurrent()) setErrorMessage(null);
      }).catch((error) => {
        if (!isCurrent()) return;
        desiredAudioTrackIndexRef.current = previousTrackIndex;
        selectedAudioTrackIndexRef.current = previousTrackIndex;
        setSelectedAudioTrackIndex(previousTrackIndex ?? -1);
        setErrorMessage(error instanceof Error ? error.message : 'LibVLC could not change the audio track.');
      });
      return;
    }
    restartForTrackChange();
  }, [restartForTrackChange, trackPreferenceScopeKey]);

  const selectSubtitleTrack = useCallback((trackIndex: number, temporary = false, onFailure?: () => void) => {
    if (torrentSubtitlesOnlyRef.current && trackIndex !== -1) return;
    const revision = ++subtitleSelectionRevisionRef.current;
    setSubtitleSelectionRevision(revision);
    setOnlineCaption(null);
    if (selectedSubtitleTrackIndexRef.current === trackIndex
      && subtitlesDefaultEnabledRef.current === (trackIndex >= 0 || trackIndex <= -1000)) return;
    const previousTrackIndex = selectedSubtitleTrackIndexRef.current;
    subtitleSelectionExplicitRef.current = true;
    const enabled = trackIndex >= 0 || trackIndex <= -1000;
    const selectedTrack = probeTracksRef.current.find((track) => track.index === trackIndex && track.type === 'subtitle');
    const playbackAction = subtitleTrackPlaybackAction({
      selectedTrackIndex: trackIndex,
      selectedSubtitleIsBitmap: Boolean(selectedTrack && isBitmapSubtitleCodec(selectedTrack.codec)),
      activeSubtitleIsBurnedIn: selectedSubtitleIsBurnedIn(),
    });
    const preference = temporary ? sharedTrackPreferencesRef.current.subtitle
      : saveTrackPreference(trackPreferenceScopeKey, 'subtitle', selectedTrack, enabled);
    const nextPreferences = { ...sharedTrackPreferencesRef.current, subtitle: preference };
    sharedTrackPreferencesRef.current = nextPreferences;
    subtitlesDefaultEnabledRef.current = enabled;
    libVlcSubtitleFallbackRef.current = false;
    setSubtitlesDefaultEnabled(enabled);
    if (!temporary) saveSubtitlesDefaultEnabled(enabled);
    selectedSubtitleTrackIndexRef.current = trackIndex;
    setSelectedSubtitleTrackIndex(trackIndex);
    const engine = playbackEngineRef.current;
    if (engine?.kind === 'libvlc') {
      const isCurrent = () => playbackEngineRef.current === engine && subtitleSelectionRevisionRef.current === revision;
      const nativeSubtitleRequired = trackIndex <= -1000
        || Boolean(selectedTrack && shouldRenderSubtitleNativelyInLibVlc(selectedTrack.codec));
      const requestedTrackId = nativeSubtitleRequired
        ? engineTrackId(engine, probeTracksRef.current, 'subtitle', trackIndex)
        : null;
      if (nativeSubtitleRequired && requestedTrackId === null) {
        selectedSubtitleTrackIndexRef.current = previousTrackIndex;
        setSelectedSubtitleTrackIndex(previousTrackIndex);
        setErrorMessage('LibVLC has not exposed that subtitle track yet. Playback was left unchanged.');
        onFailure?.();
        return;
      }
      libVlcSubtitleFallbackRef.current = nativeSubtitleRequired;
      void engine.selectSubtitle(requestedTrackId).then(() => {
        if (isCurrent()) setErrorMessage(null);
      }).catch((error) => {
        if (!isCurrent()) return;
        selectedSubtitleTrackIndexRef.current = previousTrackIndex;
        setSelectedSubtitleTrackIndex(previousTrackIndex);
        setErrorMessage(error instanceof Error ? error.message : 'LibVLC could not change the subtitle track.');
        onFailure?.();
      });
      return;
    }
    if (engine) {
      void engine.selectSubtitle(enabled ? trackIndex : null).catch(() => onFailure?.());
      return;
    }
    if (playbackAction === 'burn-in') {
      restartForTrackChange();
      return;
    }
    if (playbackAction === 'reload-source') {
      restartForTrackChange();
      return;
    }
    if (trackIndex <= -1000 || trackIndex < 0 || selectedTrack) {
      applyNativeTextTrackVisibility();
      return;
    }
    applyNativeTextTrackVisibility();
  }, [
    applyNativeTextTrackVisibility,
    restartForTrackChange,
    selectedSubtitleIsBurnedIn,
    trackPreferenceScopeKey,
  ]);

  const selectSecondarySubtitleTrack = useCallback((trackIndex: number) => {
    if (!playbackEngineRef.current) return;
    setSelectedSecondarySubtitleTrackIndex(trackIndex);
    void playbackEngineRef.current.selectSecondarySubtitle(trackIndex >= 0 ? trackIndex : null);
  }, []);

  const changeVolume = useCallback((delta: number) => {
    // Repeated keys build on the last requested value, not a delayed native
    // snapshot. Keep each step exact in percentage points.
    const currentVolume = volumeCommandRef.current
      ?? (playbackEngineRef.current ? volume : videoRef.current?.volume ?? volume);
    const nextVolume = Math.min(100, Math.max(0, Math.round(currentVolume * 100) + Math.round(delta * 100))) / 100;
    volumeCommandRef.current = nextVolume;
    muteCommandRef.current = { muted: nextVolume === 0, until: Date.now() + 1500 };
    if (nextVolume > 0) lastAudibleVolumeRef.current = nextVolume;
    showVolumeIndicator(nextVolume);
    setVolume(nextVolume);
    setMuted(nextVolume === 0);

    if (playbackEngineRef.current) {
      void playbackEngineRef.current.setVolume(nextVolume);
      void playbackEngineRef.current.setMuted(nextVolume === 0);
      return;
    }

    const video = videoRef.current;
    if (!video) return;
    video.volume = nextVolume;
    video.muted = nextVolume === 0;
  }, [volume, showVolumeIndicator]);

  const changePlaybackRate = useCallback((delta: number) => {
    setPlaybackRate((value) => Math.min(3, Math.max(0.25, value + delta)));
  }, []);

  const resetPlaybackRate = useCallback(() => {
    setPlaybackRate(1);
  }, []);

  const handleSurfaceDoubleClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (isPlayerControlTarget(event.target) || playerState === 'error') {
      resetSurfaceDoubleClickGuard();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    // Electron can deliver both click(detail=2) and dblclick, or just one.
    if (event.type === 'dblclick' && surfaceDoubleClickGuardUntilMsRef.current > Date.now()) {
      surfaceDoubleClickGuardUntilMsRef.current = 0;
      return;
    }
    const first = surfaceClickRef.current;
    if (first && first.paused !== userPausedRef.current) {
      // Undo the first click without applying the normal resume rewind.
      togglePlayback(0);
      if (first.paused && !isLiveStream) seekTo(first.position);
    }
    toggleFullscreen();
    if (event.type === 'click') {
      surfaceDoubleClickGuardUntilMsRef.current = Date.now() + SURFACE_DOUBLE_CLICK_WINDOW_MS;
    }
  }, [isLiveStream, playerState, resetSurfaceDoubleClickGuard, seekTo, toggleFullscreen, togglePlayback]);

  const handleSurfaceClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (isPlayerControlTarget(event.target) || playerState === 'error' || dismissedPanelRef.current) {
      resetSurfaceDoubleClickGuard();
      return;
    }
    if (showMediaPanel || showSidebar) {
      resetSurfaceDoubleClickGuard();
      setShowMediaPanel(false);
      setShowSidebar(false);
      return;
    }
    if (event.detail > 1) {
      if (event.detail === 2) handleSurfaceDoubleClick(event);
      return;
    }
    resetSurfaceDoubleClickGuard();
    if (playerState !== 'ready') return;
    surfaceClickRef.current = { paused: userPausedRef.current, position: playbackPositionRef.current };
    togglePlay();
  }, [handleSurfaceDoubleClick, playerState, resetSurfaceDoubleClickGuard, showMediaPanel, showSidebar, togglePlay]);

  const handleRootFocusCapture = useCallback((event: React.FocusEvent<HTMLDivElement>) => {
    // Buttons and other plain controls give focus back so every keypress stays
    // on the window shortcut path. Text fields, dropdowns, sliders, and color
    // pickers keep focus, or the user could never type into or adjust them.
    const target = event.target as HTMLElement | null;
    if (
      target
      && target !== event.currentTarget
      && typeof target.blur === 'function'
      && !keepsPlayerFocus(target)
    ) {
      target.blur();
    }
  }, []);

  // Dismissing an open side panel must work from anywhere outside it, not only
  // from the video surface. The surface's own click handler never sees a press
  // on the macOS title drag strip, the letterboxed margins, or the control bar,
  // so anything opened from the control bar could not be closed by clicking
  // "next to" it. Watch the whole player root in the capture phase instead, and
  // ignore presses that land inside a panel or on the control that toggles one.
  const handleRootPointerDownCapture = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    const isControl = isPlayerControlTarget(event.target);
    const isPanel = Boolean(target?.closest?.('.player-side-panel, [data-player-panel-toggle="true"]'));
    // The pointerdown closes the panel before click runs. Consume that click
    // so dismissing a panel does not pause the film underneath it.
    dismissedPanelRef.current = (showMediaPanel || showSidebar) && !isPanel;
    if (isControl || isPanel || dismissedPanelRef.current) resetSurfaceDoubleClickGuard();
    if (!showMediaPanel && !showSidebar) return;
    if (isPanel) return;
    setShowMediaPanel(false);
    setShowSidebar(false);
  }, [resetSurfaceDoubleClickGuard, showMediaPanel, showSidebar]);

  // ─── Keyboard shortcuts ────────────────────────────────────────────────────

  const runMediaSessionCommand = usePlayerMediaCommands({
    playbackEngineRef,
    videoRef,
    onManualPause: () => { if (videoRef.current && !videoRef.current.paused) browserResumeRewindPendingRef.current = true; },
    paused,
    setPaused,
    userPausedRef,
    isLiveStreamRef,
    liveControlsRef,
    playbackPositionRef,
    togglePlay,
    seekTo,
    seekWithFeedback,
    setPlaybackRate,
    setMediaSessionStopped,
    handleNextEpisode,
    handlePrevEpisode,
  });

  useEffect(() => {
    if (!paused) setMediaSessionStopped(false);
  }, [paused]);

  const currentEpisodeIndex = useMemo(() => playableEpisodeFiles.findIndex((item) => (
    item.season === currentSeason && item.episode === currentEpisode
  )), [currentEpisode, currentSeason, playableEpisodeFiles]);

  // Artwork comes from LoomTV's own cache. System integration never calls a
  // metadata provider.
  const mediaSessionArtworkUrl = artwork?.poster
    || artwork?.backdrop
    || artwork?.posterCandidates?.[0]
    || artwork?.backdropCandidates?.[0];

  useMediaControlSession({
    sessionId: filePath,
    state: playerState === 'error' || mediaSessionStopped
      ? 'stopped'
      : paused ? 'paused' : 'playing',
    positionSeconds: position,
    durationSeconds: duration,
    rate: playbackRate,
    title: title || 'Loom playback',
    ...(hasEpisodes ? { seriesTitle: title } : {}),
    ...(currentSeason > 0 ? { season: currentSeason } : {}),
    ...(currentEpisode > 0 ? { episode: currentEpisode } : {}),
    queueIndex: currentEpisodeIndex >= 0 ? currentEpisodeIndex + 1 : 0,
    queueCount: playableEpisodeFiles.length,
    canPreviousItem: currentEpisodeIndex > 0,
    canNextItem: Boolean(nextEpisodeFile),
    skipForwardSeconds,
    skipBackSeconds,
    rewindOnResumeSeconds: isLiveStream ? 0 : rewindOnResumeSeconds,
    engine: nativePlaybackActive && (nativeEngineKind === 'libvlc' || nativeEngineKind === 'mpv')
      ? nativeEngineKind
      : 'chromium',
    ...(nativeSessionId ? { engineSessionId: nativeSessionId } : {}),
    ...(mediaSessionArtworkUrl ? { artworkUrl: mediaSessionArtworkUrl } : {}),
  }, runMediaSessionCommand);

  const toggleSubtitles = useCallback(() => {
    const selected = selectedSubtitleTrackIndexRef.current;
    const isOn = Boolean(activeOnlineCaption) || (selected !== -1 && subtitlesDefaultEnabledRef.current);
    const expectedRevision = subtitleSelectionRevisionRef.current + 1;
    const reportFailure = () => {
      if (onlinePlaybackKeyRef.current !== onlinePlaybackKey
        || subtitleSelectionRevisionRef.current !== expectedRevision) return;
      showSubtitleHint('Subtitles could not be changed', 'Choose a track in Subtitles');
      showSubtitlesPanel();
    };
    if (isOn) {
      lastSubtitleChoiceRef.current = { key: onlinePlaybackKey, trackIndex: selected, caption: activeOnlineCaption };
      showSubtitleHint('Subtitles off', 'Press C to turn on');
      selectSubtitleTrack(-1, false, reportFailure);
      return;
    }
    const remembered = lastSubtitleChoiceRef.current?.key === onlinePlaybackKey ? lastSubtitleChoiceRef.current : null;
    if (remembered?.caption) {
      // Keep downloaded captions and their timing offset when toggling them.
      selectSubtitleTrack(-1, true);
      setOnlineCaption(remembered.caption);
      showSubtitleHint('Subtitles on', 'Press C to turn off');
      return;
    }
    const rememberedTrack = remembered?.trackIndex;
    const trackIndex = torrentSubtitlesOnlyRef.current ? -1
      : selected !== -1 ? selected
        : rememberedTrack !== undefined && probeTracksRef.current.some(track => track.type === 'subtitle' && track.index === rememberedTrack)
          ? rememberedTrack : firstSubtitleTrackIndex(probeTracksRef.current);
    if (trackIndex === -1) {
      showSubtitleHint('Choose subtitles', 'No subtitle track is currently available');
      showSubtitlesPanel();
      return;
    }
    showSubtitleHint('Subtitles on', 'Press C to turn off');
    selectSubtitleTrack(trackIndex, false, reportFailure);
  }, [activeOnlineCaption, onlinePlaybackKey, selectSubtitleTrack, showSubtitleHint, showSubtitlesPanel]);

  usePlayerKeyboardShortcuts({
    containerRef,
    playerStateRef,
    playbackPositionRef,
    isLiveStreamRef,
    liveControlsRef,
    showLiveGuideRef,
    setShowLiveGuide,
    resetSurfaceDoubleClickGuard,
    toggleLiveGuide,
    changePlaybackRate,
    changeVolume,
    duration,
    fullscreen,
    handleBack,
    handleClose,
    handleNextEpisode,
    handlePrevEpisode,
    paused,
    resetPlaybackRate,
    runMediaSessionCommand,
    toggleSubtitles,
    skipBackSeconds,
    skipForwardSeconds,
    seekTo,
    seekWithFeedback,
    toggleMute,
    toggleFullscreen,
    togglePlay,
  });

  // There is no `navigator.mediaSession` path inside the desktop app. The main
  // process owns the system media session for LibVLC, mpv, and Chromium alike,
  // so one owner publishes state and one owner receives commands. The browser
  // client keeps the Web Media Session API because it has no other option.


  // ─── Derived ───────────────────────────────────────────────────────────────

  const activePlaybackEngine = nativePlaybackActive ? nativeEngineKind : 'browser';
  const playbackInformation = {
    originalFile: originalFileName || undefined,
    engine: activePlaybackEngine === 'libvlc'
      ? 'LibVLC'
      : activePlaybackEngine === 'mpv'
        ? 'libmpv'
        : 'Chromium',
    mode: nativePlaybackActive
      ? isLiveStream ? 'Native live stream' : 'Native local playback'
      : streamIsTranscoded
        ? 'HLS transcode'
        : streamUrl
          ? 'Direct stream'
          : 'Preparing',
    hardwareDecode: !nativePlaybackActive ? 'Chromium managed'
      : nativeDecoder?.sessionId !== nativeSessionId || nativeDecoder.hardware === undefined
        ? 'Decoder status unavailable'
        : nativeDecoder.hardware ? `${nativeDecoder.name || 'Hardware'} decoding`
          : 'Software decoding',
    encodeBackend: streamIsTranscoded ? 'Host transcoder' : 'Not used',
    videoSpecs: videoSpecRows(
      mergeVideoSpecs(probedVideoSpecs, factsVideoSpecs(cachedMediaFacts)),
      playingVideoSize ?? undefined,
    ),
    note: streamIsTranscoded ? 'HLS backend details are reported by the host transcoder.' : undefined,
  };
  const progressPct = duration > 0 ? Math.min(100, (position / duration) * 100) : 0;
  const selectedSubtitleForOverlay = selectedSubtitleTrackIndex >= 0
    ? selectedEmbeddedSubtitle(mediaTracks, selectedSubtitleTrackIndex)
    : null;
  const selectedSubtitleTrackForSettings = mediaTracks.find((track) =>
    track.type === 'subtitle' && track.index === selectedSubtitleTrackIndex,
  );
  const assDialogueSelected = selectedSubtitleTrackIndex >= 0
    && isAssDialogueTrack(selectedSubtitleTrackForSettings?.codec, selectedSubtitleTrackForSettings?.title);
  const assSignsTrack = assDialogueSelected ? mediaTracks.find((track) =>
    track.type === 'subtitle' && isAssSignsTrack(track.codec, track.title),
  ) : undefined;
  const subtitleUsesNativeLibVlc = Boolean(nativeEngineKind === 'libvlc'
    && selectedSubtitleTrackForSettings
    && shouldRenderSubtitleNativelyInLibVlc(selectedSubtitleTrackForSettings.codec)
    && !(assDialogueSelected && subtitleCues.length > 0));
  const subtitleStyleCompatibilityMessage = subtitleUsesNativeLibVlc
    ? 'This formatted subtitle is rendered by LibVLC and cannot use Loom\'s live subtitle styling. Choose an SRT or WebVTT track to use Loom\'s position, size, outline, and color controls.'
    : undefined;
  const subtitleIsBurnedIn = streamIsTranscoded
    && Boolean(selectedSubtitleForOverlay && isBitmapSubtitleCodec(selectedSubtitleForOverlay.track.codec));
  const showSubtitleOverlay = !subtitleUsesNativeLibVlc && shouldShowSubtitleOverlay({
    subtitlesEnabled: subtitlesDefaultEnabled,
    selectedSubtitleTrackIndex,
    cueCount: subtitleCues.length,
    subtitleIsBurnedIn,
  });
  assDialogueSelectionRef.current = assDialogueSelected;

  // Keep formatted, bitmap, and cue-less external subtitles on LibVLC's live
  // native track. Plain text files move to Loom's overlay once cues are ready.
  useEffect(() => {
    const engine = playbackEngineRef.current;
    if (!nativePlaybackActive || nativeEngineKind !== 'libvlc' || engine?.kind !== 'libvlc') return;
    const selectedTrack = mediaTracks.find((track) =>
      track.type === 'subtitle' && track.index === selectedSubtitleTrackIndex,
    );
    if (!nativeInitialTracksAppliedRef.current) return;
    const nativeFallbackAllowed = selectedSubtitleTrackIndex <= -1000
      || Boolean(selectedTrack && (!selectedTrack.codec || shouldRenderSubtitleNativelyInLibVlc(selectedTrack.codec)));
    const nativeTrackId = assDialogueSelected && showSubtitleOverlay
      ? assSignsTrack ? engineTrackId(engine, mediaTracks, 'subtitle', assSignsTrack.index) : null
      : nativeFallbackAllowed
        ? engineTrackId(engine, mediaTracks, 'subtitle', selectedSubtitleTrackIndex)
        : null;
    const shouldUseNativeTrack = subtitlesDefaultEnabled
      && selectedSubtitleTrackIndex !== -1
      && (!showSubtitleOverlay || assDialogueSelected)
      && nativeTrackId !== null;
    libVlcSubtitleFallbackRef.current = shouldUseNativeTrack;
    void engine.selectSubtitle(shouldUseNativeTrack ? nativeTrackId : null).catch(() => undefined);
  }, [assDialogueSelected, assSignsTrack, mediaTracks, nativeEngineKind, nativePlaybackActive, selectedSubtitleTrackIndex, showSubtitleOverlay, subtitlesDefaultEnabled]);

  useEffect(() => {
    const engine = playbackEngineRef.current;
    if (!nativePlaybackActive || engine?.kind !== 'mpv' || !assDialogueSelected || !showSubtitleOverlay) return;
    void engine.selectSubtitle(assSignsTrack?.index ?? null).catch(() => undefined);
  }, [assDialogueSelected, assSignsTrack, nativePlaybackActive, showSubtitleOverlay]);

  const useNativeSubtitleTracks = shouldUseNativeSubtitleTracks({
    subtitlesEnabled: subtitlesDefaultEnabled,
    selectedSubtitleTrackIndex,
    overlayVisible: showSubtitleOverlay,
    subtitleIsBurnedIn,
  });
  nativeSubtitleFallbackRef.current = useNativeSubtitleTracks;
  useEffect(() => {
    applyNativeTextTrackVisibility();
  }, [applyNativeTextTrackVisibility, useNativeSubtitleTracks, selectedSubtitleTrackIndex, subtitleCues.length]);

  const subtitleCueFontSize = Math.round(subtitleStyle.fontSize * subtitleStyle.scale);
  const subtitleCueShadow = subtitleStyle.borderEnabled && !subtitleStyle.backgroundEnabled && subtitleStyle.borderWidth > 0
    ? `-${subtitleStyle.borderWidth}px -${subtitleStyle.borderWidth}px 0 ${subtitleStyle.borderColor}, ${subtitleStyle.borderWidth}px -${subtitleStyle.borderWidth}px 0 ${subtitleStyle.borderColor}, -${subtitleStyle.borderWidth}px ${subtitleStyle.borderWidth}px 0 ${subtitleStyle.borderColor}, ${subtitleStyle.borderWidth}px ${subtitleStyle.borderWidth}px 0 ${subtitleStyle.borderColor}`
    : 'none';
  const aspectRatio = aspectMode === 'default' ? undefined : aspectMode;
  const cropRatio = cropMode !== 'none' && cropMode !== 'custom' ? cropMode : undefined;
  const videoFrameRatio = cropRatio || aspectRatio;
  const windowVideoSpecs = mergeVideoSpecs(probedVideoSpecs, factsVideoSpecs(cachedMediaFacts));
  const sourceVideoWidth = playingVideoSize?.width || windowVideoSpecs.width;
  const sourceVideoHeight = playingVideoSize?.height || windowVideoSpecs.height;
  const [forcedWidth, forcedHeight] = videoFrameRatio ? videoFrameRatio.split('/').map(Number) : [];
  const naturalWindowRatio = sourceVideoWidth && sourceVideoHeight ? sourceVideoWidth / sourceVideoHeight : null;
  const unrotatedWindowRatio = forcedWidth && forcedHeight ? forcedWidth / forcedHeight : naturalWindowRatio;
  const playbackWindowRatio = unrotatedWindowRatio && (rotation === 90 || rotation === 270)
    ? 1 / unrotatedWindowRatio : unrotatedWindowRatio;
  useEffect(() => {
    if (!fitWindowToVideo || activeIframeUrl) {
      void desktopApi.setPlaybackWindowAspect(playbackWindowSessionId, null).catch(() => undefined);
    } else if (playbackWindowRatio && Number.isFinite(playbackWindowRatio)) {
      void desktopApi.setPlaybackWindowAspect(playbackWindowSessionId, playbackWindowRatio).catch(error => {
        console.warn('[player] Could not fit the window to the video.', error);
      });
    }
  }, [activeIframeUrl, fitWindowToVideo, playbackWindowRatio, playbackWindowSessionId]);
  useEffect(() => () => {
    void desktopApi.setPlaybackWindowAspect(playbackWindowSessionId, null).catch(() => undefined);
  }, [playbackWindowSessionId]);
  const videoFrameStyle: React.CSSProperties = videoFrameRatio
    ? { aspectRatio: videoFrameRatio, maxHeight: '100%', width: '100%' }
    : { height: '100%', width: '100%' };
  const videoStyle: React.CSSProperties = {
    objectFit: cropMode === 'none' ? 'contain' : 'cover',
    transform: rotation === 0 ? undefined : `rotate(${rotation}deg)`,
  };

  useEffect(() => {
    if (!libVlcSurfaceActive) return;
    let raf: number | null = null;
    let disposed = false;
    const syncViewport = () => {
      if (raf !== null) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        raf = null;
        if (disposed) return;
        void syncNativeViewport();
      });
    };
    syncViewport();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncViewport) : null;
    if (observer && videoViewportRef.current) observer.observe(videoViewportRef.current);
    window.addEventListener('resize', syncViewport);
    return () => {
      disposed = true;
      if (raf !== null) cancelAnimationFrame(raf);
      observer?.disconnect();
      window.removeEventListener('resize', syncViewport);
    };
  }, [aspectMode, cropMode, fullscreen, libVlcSurfaceActive, rotation, syncNativeViewport, videoFrameRatio]);

  const currentEpLabel = useMemo(() => {
    if (!hasEpisodes) return null;
    const ep = displayEpisodes.find((item) => item.season === currentSeason && item.number === currentEpisode);
    const file = episodeFiles.find((item) => item.season === currentSeason && item.episode === currentEpisode);
    const label = displayEpisodeTitle(currentSeason, currentEpisode, ep?.title, file?.filePath);
    return label !== `Episode ${currentEpisode}`
      ? `${epCode(currentSeason, currentEpisode)} – ${label}`
      : epCode(currentSeason, currentEpisode);
  }, [currentEpisode, currentSeason, displayEpisodeTitle, displayEpisodes, episodeFiles, hasEpisodes]);

  const currentEpisodeMeta = useMemo(() =>
    displayEpisodes.find((item) => item.season === currentSeason && item.number === currentEpisode),
  [currentEpisode, currentSeason, displayEpisodes]);

  const pauseEpisodeTitle = useMemo(() => {
    if (!hasEpisodes) return '';
    const file = episodeFiles.find((item) => item.season === currentSeason && item.episode === currentEpisode);
    const label = displayEpisodeTitle(currentSeason, currentEpisode, currentEpisodeMeta?.title, file?.filePath);
    return label !== `Episode ${currentEpisode}` ? label : '';
  }, [currentEpisode, currentSeason, currentEpisodeMeta?.title, displayEpisodeTitle, episodeFiles, hasEpisodes]);
  const pauseRating = useMemo(() => {
    const value = hasEpisodes ? currentEpisodeMeta?.rating : artwork?.rating;
    return Number.isFinite(value) && (value || 0) > 0 ? Number(value) : 0;
  }, [artwork?.rating, currentEpisodeMeta?.rating, hasEpisodes]);

  const nextEpisodePromptProgress = duration > 0
    ? Math.min(100, Math.max(0, (
      (NEXT_EPISODE_PROMPT_REMAINING_SECONDS - Math.max(0, duration - position))
      / NEXT_EPISODE_PROMPT_REMAINING_SECONDS
    ) * 100))
    : 0;
  const showNextEpisodePrompt = Boolean(
    nextEpisodeFile
    && duration > 0
    && duration - position <= NEXT_EPISODE_PROMPT_REMAINING_SECONDS
    && !isScrubbing,
  );
  const upcomingPath = showNextEpisodePrompt && !paused && !seekLoading && !askingStillWatching
    && !isLiveStream && onEpisodeChange && !parseExternalPlaybackReference(filePath) && !parseAddonPlaybackReference(filePath)
    ? nextEpisodeFile?.filePath : undefined;
  const preparedEpisode = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!upcomingPath || upcomingPath === filePath || preparedEpisode.current === upcomingPath
      || desktopApi.isRemoteLibraryMode() || document.hidden || !window.desktopApi?.media?.prepareNextEpisode) return;
    preparedEpisode.current = upcomingPath;
    // A speculative probe can fail if the next file moves or is offline.
    // Normal playback performs its own checks and presents any errors.
    void window.desktopApi.media.prepareNextEpisode(upcomingPath).catch(() => undefined);
  }, [filePath, upcomingPath]);

  const skipPinnedTargetRef = useRef<{ id: string | null; targetMs: number | null }>({ id: null, targetMs: null });
  const activeMediaSegment = useMemo(
    () => activeSkipSegmentAt(mediaSegments.filter((segment) => skipPromptTypes[segment.type] !== false), position),
    [mediaSegments, position, skipPromptTypes],
  );
  const timelineSegments = useMemo(
    () => (isLiveStream ? [] : timelineSegmentBands(mediaSegments, duration)),
    [mediaSegments, duration, isLiveStream],
  );
  if (activeMediaSegment == null && skipPinnedTargetRef.current.id !== null) {
    skipPinnedTargetRef.current = { id: null, targetMs: null };
  }
  const selectMarkerType = (type: MediaSegmentType) => {
    setMarkerType(type);
    const existing = mediaSegments.find((segment) => segment.type === type);
    setMarkerStart(String(((existing?.startMs ?? Math.round(playbackPositionRef.current * 1000)) / 1000).toFixed(1)));
    setMarkerEnd(existing?.endMs === null ? '' : String((((existing?.endMs) ?? Math.round((playbackPositionRef.current + 90) * 1000)) / 1000).toFixed(1)));
    setMarkerError(null);
  };
  const openMarkerEditor = () => {
    selectMarkerType(activeMediaSegment?.type || 'intro');
    setShowMarkerEditor(true);
    if (mediaId) {
      void desktopApi.getManagedMediaSegments({ mediaId, season: currentSeason, episode: currentEpisode })
        .then((candidates) => setRejectedSegments(candidates.filter((candidate) => candidate.status === 'rejected')));
    }
  };
  const saveMarker = async () => {
    if (!mediaId) return;
    const startSeconds = Number(markerStart);
    const endSeconds = markerEnd.trim() ? Number(markerEnd) : null;
    if (!Number.isFinite(startSeconds) || (endSeconds !== null && !Number.isFinite(endSeconds))) {
      setMarkerError('Enter valid start and end times in seconds.');
      return;
    }
    setMarkerSaving(true);
    setMarkerError(null);
    try {
      const response = await desktopApi.saveManualMediaSegment({
        mediaId,
        season: currentSeason,
        episode: currentEpisode,
        type: markerType,
        startMs: Math.round(startSeconds * 1000),
        endMs: endSeconds === null ? null : Math.round(endSeconds * 1000),
      });
      setMediaSegments(response.segments);
      setShowMarkerEditor(false);
    } catch (error) {
      setMarkerError(error instanceof Error ? error.message : 'Could not save that marker.');
    } finally {
      setMarkerSaving(false);
    }
  };
  const resetMarker = async () => {
    if (!mediaId) return;
    setMarkerSaving(true);
    setMarkerError(null);
    try {
      const response = await desktopApi.deleteManualMediaSegment({
        mediaId,
        season: currentSeason,
        episode: currentEpisode,
        type: markerType,
      });
      setMediaSegments(response.segments);
      selectMarkerType(markerType);
    } catch (error) {
      setMarkerError(error instanceof Error ? error.message : 'Could not reset that marker.');
    } finally {
      setMarkerSaving(false);
    }
  };
  const undoMarker = async () => {
    if (!mediaId) return;
    setMarkerSaving(true);
    setMarkerError(null);
    try {
      const response = await desktopApi.undoManualMediaSegment({
        mediaId,
        season: currentSeason,
        episode: currentEpisode,
        type: markerType,
      });
      setMediaSegments(response.segments);
      const restored = response.segments.find((segment) => segment.type === markerType);
      if (restored) {
        setMarkerStart((restored.startMs / 1000).toFixed(1));
        setMarkerEnd(restored.endMs === null ? '' : (restored.endMs / 1000).toFixed(1));
      }
    } catch (error) {
      setMarkerError(error instanceof Error ? error.message : 'Could not undo that change.');
    } finally {
      setMarkerSaving(false);
    }
  };
  const editorSegment = mediaSegments.find((segment) => segment.type === markerType);
  const rejectMarker = async () => {
    if (!mediaId || !editorSegment || editorSegment.source === 'manual') return;
    setMarkerSaving(true);
    setMarkerError(null);
    try {
      await desktopApi.updateManagedMediaSegment(editorSegment.id, { status: 'rejected' });
      const candidates = await desktopApi.getManagedMediaSegments({ mediaId, season: currentSeason, episode: currentEpisode });
      setRejectedSegments(candidates.filter((candidate) => candidate.status === 'rejected'));
      const response = await desktopApi.getMediaSegments({ mediaId, season: currentSeason, episode: currentEpisode });
      setMediaSegments(response.segments);
    } catch (error) {
      setMarkerError(error instanceof Error ? error.message : 'Could not reject that marker.');
    } finally {
      setMarkerSaving(false);
    }
  };
  const restorableSegment = rejectedSegments.find((segment) => segment.type === markerType);
  const restoreMarker = async () => {
    if (!mediaId || !restorableSegment) return;
    setMarkerSaving(true);
    try {
      await desktopApi.updateManagedMediaSegment(restorableSegment.id, { status: 'active' });
      const response = await desktopApi.getMediaSegments({ mediaId, season: currentSeason, episode: currentEpisode });
      setMediaSegments(response.segments);
      setRejectedSegments((current) => current.filter((segment) => segment.id !== restorableSegment.id));
    } finally {
      setMarkerSaving(false);
    }
  };
  // One online caption shows at a time, from OpenSubtitles or an add-on.
  const applyOnlineCaption = async (provider: 'opensubtitles' | 'addon', subtitle: PanelSubtitle, text: string, signal: AbortSignal) => {
    const cues = parseVttCues(text);
    if (!cues.length) throw new Error('This subtitle has no readable timed captions. Choose another result.');
    if (signal.aborted || onlinePlaybackKeyRef.current !== onlinePlaybackKey || subtitleSelectionRevisionRef.current !== subtitleSelectionRevision) return;
    const engine = playbackEngineRef.current;
    // Only turn off a built-in track that is showing; LibVLC treats
    // turning off subtitles that are already off as an error.
    if (engine && selectedSubtitleTrackIndexRef.current !== -1) await engine.selectSubtitle(null);
    if (signal.aborted || onlinePlaybackKeyRef.current !== onlinePlaybackKey || subtitleSelectionRevisionRef.current !== subtitleSelectionRevision) return;
    selectSubtitleTrack(-1, true);
    setOnlineSubtitleDelay(0);
    setOnlineCaption({ key: onlinePlaybackKey, provider, subtitle, cues });
  };
  const applyOnlineCaptionRef = useRef(applyOnlineCaption);
  useEffect(() => { applyOnlineCaptionRef.current = applyOnlineCaption; });
  const automaticSubtitleAttemptRef = useRef<string | null>(null);
  const [automaticSubtitleError, setAutomaticSubtitleError] = useState('');
  useEffect(() => { setAutomaticSubtitleError(''); }, [onlinePlaybackKey]);
  useEffect(() => {
    if (!torrentSubtitlesOnly || playerState !== 'ready' || !onlineSubtitleVideo
      || activeOnlineCaption || automaticSubtitleAttemptRef.current === onlinePlaybackKey) return;
    const controller = new AbortController();
    const revision = subtitleSelectionRevisionRef.current;
    automaticSubtitleAttemptRef.current = onlinePlaybackKey;
    let finished = false;
    void (async () => {
      try {
        const results = await findOnlineSubtitles(onlineSubtitleVideo, controller.signal);
        const english = results.filter(subtitle => /^English(?: \(|$)/.test(subtitleLanguageLabel(subtitle.language)));
        if (!english.length) throw new Error('No English subtitles are available. Choose another language below.');
        for (const [index, subtitle] of english.slice(0, 3).entries()) {
          controller.signal.throwIfAborted();
          if (subtitleSelectionRevisionRef.current !== revision) return;
          try {
            const text = await downloadOnlineSubtitle(subtitle, controller.signal);
            if (controller.signal.aborted || subtitleSelectionRevisionRef.current !== revision) return;
            await applyOnlineCaptionRef.current('opensubtitles', subtitle, text, controller.signal);
            return;
          } catch (error) {
            if (controller.signal.aborted || index === Math.min(english.length, 3) - 1) throw error;
          }
        }
      } catch {
        if (!controller.signal.aborted && subtitleSelectionRevisionRef.current === revision) {
          setAutomaticSubtitleError('English subtitles could not be loaded. Choose a subtitle below or refresh the list.');
        }
      } finally { finished = true; }
    })();
    return () => {
      controller.abort();
      if (!finished && automaticSubtitleAttemptRef.current === onlinePlaybackKey) automaticSubtitleAttemptRef.current = null;
    };
  }, [torrentSubtitlesOnly, onlinePlaybackKey, onlineSubtitleVideo, playerState, activeOnlineCaption]);
  return (
    <div
      className={`loom-player-root fixed inset-0 z-[90] flex ${nativePlaybackActive ? 'loom-player-native bg-transparent' : 'bg-black'} ${fullscreen ? 'loom-player-is-fullscreen' : ''} ${isModern ? 'loom-player-modern' : ''} ${theme.playerControlStyle === 'pill' ? 'loom-player-pill' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby="loom-player-title"
      aria-describedby="loom-player-description"
      tabIndex={-1}
      data-modal-layer="video-player"
      onPointerDownCapture={handleRootPointerDownCapture}
      onClick={handleSurfaceClick}
      onDoubleClickCapture={handleSurfaceDoubleClick}
      onFocusCapture={handleRootFocusCapture}
      // Reveal the chrome from anywhere in the player, not just the video
      // surface. The surface excludes the letterboxed margins and sits under
      // the macOS drag band, so a pointer crossing those areas produced no
      // pointermove and the controls stayed hidden with no way to bring
      // them back.
      onPointerMove={handlePointerMove}
      ref={containerRef}
      >
      <h1 id="loom-player-title" className="sr-only">Playing {title}{currentEpLabel ? `, ${currentEpLabel}` : ''}</h1>
      <p id="loom-player-description" className="sr-only">Playback controls, episode selection, subtitle settings, and close controls.</p>
      <style>
        {`video::cue {
          color: ${subtitleStyle.fontColor};
          font-size: ${subtitleCueFontSize}px;
          background-color: ${subtitleBackgroundColor(subtitleStyle)};
          font-weight: ${subtitleStyle.backgroundEnabled ? 700 : 600};
          text-shadow: ${subtitleCueShadow};
        }
        .loom-player-root *:focus:not(input):not(select):not(textarea):not([contenteditable]):not([role="slider"]),
        .loom-player-root *:focus-visible:not(input):not(select):not(textarea):not([contenteditable]):not([role="slider"]) {
          outline: none !important;
          box-shadow: none !important;
        }`}
      </style>
      <div
        className={`relative z-0 flex min-w-0 flex-1 items-center justify-center overflow-hidden ${nativePlaybackActive ? 'bg-transparent' : 'bg-black'} ${!showControls && !showTopControls ? 'cursor-none' : ''}`}
        onPointerMove={handlePointerMove}
      >
        <div className="loom-player-drag-region" aria-hidden="true" />

        {subtitleHint?.key === onlinePlaybackKey && (
          <div role="status" aria-live="polite" aria-atomic="true"
            className="pointer-events-none absolute left-6 top-20 z-40 flex max-w-[calc(100%-3rem)] items-center gap-3 rounded-2xl bg-black/65 px-4 py-3 text-white backdrop-blur-xl">
            <Subtitles size={22} aria-hidden="true" className="shrink-0" />
            <div>
              <p className="text-sm font-medium">{subtitleHint.title}</p>
              <p className="text-xs text-white/70">{subtitleHint.detail}</p>
            </div>
          </div>
        )}

        {seekFeedback && !volumeIndicatorVisible && !activeIframeUrl && playerState !== 'error' && (
          <div
            className={`pointer-events-none absolute top-1/2 z-40 -translate-y-1/2 text-white ${seekFeedback.direction < 0 ? 'left-6' : 'right-6'}`}
          >
            <div
              className={`flex h-8 items-center gap-2.5 text-2xl font-semibold leading-none tabular-nums drop-shadow-md transition-opacity duration-150 motion-reduce:transition-none ${seekFeedback.direction > 0 ? 'flex-row-reverse' : ''} ${seekFeedback.visible ? 'opacity-100' : 'opacity-0'}`}
              aria-hidden="true"
            >
              <span className="relative block h-8 w-8 shrink-0">
                {!reduceSeekMotion && (
                  <motion.span
                    key={seekFeedback.sequence}
                    className="absolute inset-0 grid place-items-center"
                    initial={{ opacity: 0.15, x: -seekFeedback.direction * 22 }}
                    animate={{ opacity: [0.15, 0.55, 0.4, 0], x: [-seekFeedback.direction * 22, -seekFeedback.direction * 12, -seekFeedback.direction * 3, 0] }}
                    transition={{ duration: 0.52, times: [0, 0.36, 0.78, 1], ease: [0.2, 0.65, 0.3, 1] }}
                  >
                    {seekFeedback.direction < 0
                      ? <ChevronLeft size={32} strokeWidth={2.5} />
                      : <ChevronRight size={32} strokeWidth={2.5} />}
                  </motion.span>
                )}
                <span className="absolute inset-0 grid place-items-center">
                  {seekFeedback.direction < 0
                    ? <ChevronLeft size={32} strokeWidth={2.5} />
                    : <ChevronRight size={32} strokeWidth={2.5} />}
                </span>
              </span>
              <span className={`flex h-8 w-[5ch] items-center ${seekFeedback.direction > 0 ? 'justify-end' : 'justify-start'}`}>
                <span className="block -translate-y-px whitespace-nowrap leading-none">
                  {seekFeedback.direction < 0 ? '−' : '+'}{seekFeedback.seconds}
                </span>
              </span>
            </div>
          </div>
        )}
        <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {seekFeedback ? `${seekFeedback.direction < 0 ? 'Back' : 'Forward'} ${seekFeedback.seconds} seconds` : ''}
        </span>

        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          aria-hidden={!volumeIndicatorVisible}
          className={`pointer-events-none absolute right-6 top-1/2 z-40 w-20 -translate-y-1/2 px-3 py-4 text-white transition-opacity duration-150 motion-reduce:transition-none ${volumeIndicatorVisible ? 'opacity-100' : 'opacity-0'}`}
        >
          <div
            aria-hidden="true"
            className="absolute -inset-5"
            style={{ background: 'radial-gradient(ellipse closest-side, rgba(0,0,0,0.55), rgba(0,0,0,0.28) 45%, transparent 100%)' }}
          />
          <div className="relative flex flex-col items-center gap-2 text-base drop-shadow-md">
            {volumeIndicatorPercent === 0 ? <VolumeX size={20} aria-hidden="true" /> : <Volume2 size={20} aria-hidden="true" />}
            <span className="sr-only">Volume </span>
            <span className="font-medium tabular-nums">{volumeIndicatorPercent}%</span>
          </div>
        </div>

        <TopPlayerControls
          visible={!filePath || (showTopControls && (playerState !== 'error' || Boolean(addonTarget)))}
          label={activeIframeUrl ? title : (currentEpLabel ?? title)}
          live={isLiveStream}
          actionLabel={addonTarget && onAddonSourceChange ? 'Sources' : activeIframeUrl && hasEpisodes ? 'Sources' : undefined}
          onAction={addonTarget && onAddonSourceChange ? () => {
            userPausedRef.current = true;
            if (playbackEngineRef.current) void playbackEngineRef.current.pause().catch(() => undefined);
            videoRef.current?.pause();
            setPaused(true);
            setShowSidebar(false);
            setShowMediaPanel(false);
            setShowAddonSources(true);
          } : activeIframeUrl && hasEpisodes ? openEpisodePanel : undefined}
          fullscreen={fullscreen}
          onToggleFullscreen={activeIframeUrl ? toggleFullscreen : undefined}
          onBack={handleBack}
          onClose={handleClose}
        />

        {activeIframeUrl && !showTopControls ? (
          <div
            className="absolute inset-0 z-[35] cursor-none"
            aria-hidden="true"
            onPointerMove={handlePointerMove}
          />
        ) : null}

        <div
          ref={videoViewportRef}
          className={`loom-player-viewport relative flex min-h-0 min-w-0 items-center justify-center overflow-hidden bg-transparent ${videoFrameRatio ? 'max-h-full max-w-full' : 'h-full w-full'}`}
          style={videoFrameStyle}
        >
          {activeIframeUrl ? (
            <iframe
              src={activeIframeUrl}
              title={title}
              className="h-full w-full border-0 bg-black"
              allow="autoplay; fullscreen; picture-in-picture; encrypted-media; web-share"
              allowFullScreen
              referrerPolicy="strict-origin-when-cross-origin"
              onLoad={handleIframeLoad}
              onError={() => {
                setErrorMessage('The stream player could not be loaded. Try another source.');
                setPlayerState('error');
              }}
            />
          ) : !nativePlaybackActive && (
            <video
              ref={videoRef}
              className="h-full w-full"
              style={videoStyle}
              preload="auto"
            >
              {visibleSubtitles.map((subtitle, index) => {
                const trackIndex = -1000 - index;
                return (
                  <track
                    key={`${subtitle.url}-${index}`}
                    kind="subtitles"
                    src={subtitleSource(subtitle.url, serverBase)}
                    srcLang={subtitle.lang || 'en'}
                    label={subtitle.label || subtitle.lang || `Subtitle ${index + 1}`}
                    default={subtitlesDefaultEnabled && selectedSubtitleTrackIndex === trackIndex}
                  />
                );
              })}
            </video>
          )}

          <SubtitleOverlay
            clockEvents={clockEvents}
            controlsVisible={showControls && playerState !== 'error'}
            cues={activeOnlineCaption?.cues ?? subtitleCues}
            delaySeconds={activeOnlineCaption ? onlineSubtitleDelay : 0}
            videoRef={videoRef}
            currentTimeRef={nativePlaybackActive ? playbackPositionRef : undefined}
            timelineOffsetRef={streamIsTranscoded ? transcodeStartSecondsRef : undefined}
            seekableTimelineRef={streamIsSeekableRef}
            style={subtitleStyle}
            visible={Boolean(activeOnlineCaption) || showSubtitleOverlay}
            onBlurLayout={nativePlaybackActive && nativeEngineKind === 'mpv' ? syncNativeSubtitleBlur : undefined}
          />
        </div>

        <PauseOverlay
          centered={Boolean(addonTarget)}
          visible={paused && !seekLoading && playerState === 'ready'}
          title={title}
          logoSources={pauseLogoSources}
          hasEpisodes={hasEpisodes}
          currentSeason={currentSeason}
          currentEpisode={currentEpisode}
          episodeTitle={pauseEpisodeTitle}
          rating={pauseRating}
          isLiveStream={isLiveStream}
        />

        {/* Local seeks use the edge feedback without covering the video. */}
        {(preparingAddonSource || (playerState === 'loading' && Boolean(filePath)))
          && (!seekLoading || showStreamingLoadingProgress) && (
          <div
            className="absolute inset-0 z-20 bg-black/55 flex flex-col items-center justify-center gap-2 text-center"
          >
            {addonTarget && position === 0 && artwork?.backdrop ? <img src={artwork.backdrop} alt="" className="absolute inset-0 -z-10 h-full w-full object-cover brightness-[.3]" /> : null}
            {showStreamingLoadingProgress ? (
              <PlaybackLoadingProgress
                title={title}
                logoSources={addonTarget || seekLoading ? pauseLogoSources : undefined}
                progressPercent={preparingAddonSource ? null : bufferingPercent}
                status={preparingAddonSource ? 'Finding a playback source...' : statusMessage || 'Buffering video...'}
              />
            ) : (
              <div role="status" aria-atomic="true" aria-busy="true" aria-live="polite" className="flex flex-col items-center gap-2">
                <span aria-hidden="true">
                  <LoomLoader
                    style={theme.loaderStyle}
                    className="text-white/85"
                    markClassName={theme.loaderStyle === 'horizontal-logo' ? 'h-6 w-auto' : 'h-10 w-10'}
                    color="currentColor"
                  />
                </span>
                <p className="text-sm text-white/80">{statusMessage || 'Loading...'}</p>
              </div>
            )}
          </div>
        )}

        {playerState === 'error' && !(isLiveStream && liveProblem) && (
          <div
            ref={errorDialogRef}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="loom-player-error-title"
            aria-describedby="loom-player-error-description"
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                handleClose();
                return;
              }
              if (event.key !== 'Tab') return;
              const firstButton = errorRetryButtonRef.current;
              const lastButton = errorCloseButtonRef.current;
              if (event.shiftKey && document.activeElement === firstButton) {
                event.preventDefault();
                lastButton?.focus();
              } else if (!event.shiftKey && document.activeElement === lastButton) {
                event.preventDefault();
                firstButton?.focus();
              }
            }}
            className="loom-modal-surface absolute inset-0 z-20 bg-black flex flex-col items-center justify-center gap-3 px-6 text-center"
          >
            <p id="loom-player-error-title" className="text-sm text-white/90">Playback failed</p>
            <p id="loom-player-error-description" className="text-xs text-white/70 max-w-xl">{expiredAddonSource ? 'This source is no longer available. Refresh the sources to continue.' : errorMessage?.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') || 'Unable to play this file.'}</p>
            <div className="flex gap-3">
              <button
                ref={errorRetryButtonRef}
                type="button"
                onClick={expiredAddonSource && onRefreshAddonSources ? onRefreshAddonSources : handleRetry}
                className="px-3 py-1.5 rounded bg-[var(--loom-accent)] text-[var(--loom-accent-foreground)] text-sm hover:bg-[var(--loom-accent-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                {expiredAddonSource && onRefreshAddonSources ? 'Refresh sources' : 'Retry'}
              </button>
              <button
                ref={errorCloseButtonRef}
                type="button"
                onClick={handleClose}
                className="px-3 py-1.5 rounded border border-white/30 text-white text-sm hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                Close
              </button>
            </div>
          </div>
        )}

        {isLiveStream && liveProblem && (
          <LiveProblemPanel
            problem={liveProblem}
            canStep={Boolean(onPlayLiveChannel) && liveLineupPosition.total > 1}
            onStep={(step) => liveControlsRef.current.step(step)}
            onClose={handleClose}
          />
        )}

        {askingStillWatching && (
          <StillWatchingPrompt
            title={title}
            onContinue={() => {
              answerStillWatching();
              scheduleNextEpisode();
            }}
            onStop={() => {
              answerStillWatching();
              onClose();
            }}
          />
        )}

        {showNextEpisodePrompt && !askingStillWatching && (
          <NextEpisodePrompt
            controlsVisible={showControls && playerState !== 'error'}
            progress={nextEpisodePromptProgress}
            playNextEpisodeNow={playNextEpisodeNow}
          />
        )}

        {!showNextEpisodePrompt && shouldShowSkipPrompt(activeMediaSegment, showMarkerEditor) && activeMediaSegment && (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              const markerDuration = activeMediaSegment.mediaDurationMs / 1000;
              const mediaDuration = Math.max(markerDuration, duration, playbackDurationRef.current);
              const positionMs = Math.round(playbackPositionRef.current * 1000);
              const mediaDurationMs = Math.round(mediaDuration * 1000);
              const freshTargetMs = buildSkipAction(
                { startMs: activeMediaSegment.startMs, endMs: activeMediaSegment.endMs, mediaDurationMs },
                positionMs,
              );
              if (freshTargetMs === null) return;
              const pinnedTargetMs = pinVisibleTarget(
                skipPinnedTargetRef.current.id,
                skipPinnedTargetRef.current.targetMs,
                activeMediaSegment.id,
                freshTargetMs,
              );
              if (pinnedTargetMs === null) return;
              skipPinnedTargetRef.current = { id: activeMediaSegment.id, targetMs: pinnedTargetMs };
              const pinnedTargetSeconds = pinnedTargetMs / 1000;
              const markerEnd = activeMediaSegment.endMs === null
                ? mediaDuration
                : activeMediaSegment.endMs / 1000;
              const terminalSegment = activeMediaSegment.endMs === null
                || (mediaDuration > 0 && mediaDuration - markerEnd <= END_COMPLETION_TOLERANCE_SECONDS);

              if (terminalSegment && mediaDuration > 0) {
                // An end marker means "finish this episode". Move only
                // forward, mark it complete, and continue to the next episode.
                pendingCreditsCompletionRef.current = false;
                seekTo(mediaDuration);
                markCurrentEpisodeComplete();
                if (nextEpisodeFile) scheduleNextEpisode();
                return;
              }

              // Never let a stale or overlapping marker turn a Skip action
              // into an accidental rewind. The visible target stays pinned to
              // the first validated seek while the segment id is stable.
              const targetSeconds = Math.max(playbackPositionRef.current, pinnedTargetSeconds);
              seekTo(targetSeconds);
            }}
            className="loom-player-skip-prompt absolute bottom-32 right-8 z-40 rounded-md border border-white/25 bg-black/75 px-5 py-2.5 text-sm font-semibold text-white shadow-xl backdrop-blur-md transition hover:bg-white hover:text-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--loom-accent)]"
          >
            Skip {skipPromptLabel(activeMediaSegment.type, hasEpisodes)}
          </button>
        )}

        {showMarkerEditor && (
          <PlayerMarkerEditor
            dialogRef={markerDialogRef}
            editorSegment={editorSegment}
            error={markerError}
            markerEnd={markerEnd}
            markerStart={markerStart}
            markerType={markerType}
            saving={markerSaving}
            onClose={() => setShowMarkerEditor(false)}
            onMarkerEndChange={setMarkerEnd}
            onMarkerStartChange={setMarkerStart}
            onMarkerTypeChange={selectMarkerType}
            onPreview={() => seekTo(Number(markerEnd))}
            onReject={() => void rejectMarker()}
            onRestore={() => void restoreMarker()}
            canRestore={Boolean(restorableSegment)}
            onReset={() => void resetMarker()}
            onSave={() => void saveMarker()}
            onUndo={() => void undoMarker()}
            onUseCurrentAsEnd={() => setMarkerEnd(playbackPositionRef.current.toFixed(1))}
            onUseCurrentAsStart={() => setMarkerStart(playbackPositionRef.current.toFixed(1))}
          />
        )}

        {/* Controls overlay */}
        <PlayerControlBar
          controlStyle={theme.playerControlStyle}
          filePath={filePath}
          showControls={(showControls || !filePath) && (playerState !== 'error' || Boolean(addonTarget)) && !activeIframeUrl}
          seekSliderRef={seekSliderRef}
          progressFillRef={progressFillRef}
          progressThumbRef={progressThumbRef}
          currentTimeTextRef={currentTimeTextRef}
          durationTimeTextRef={durationTimeTextRef}
          playbackPositionRef={playbackPositionRef}
          duration={duration}
          position={position}
          isLiveStream={isLiveStream}
          showRemainingTime={showRemainingTime}
          progressPct={progressPct}
          timelineSegments={timelineSegments}
          bufferedRanges={bufferedRanges}
          downloadVideo={addonTarget && !isLiveStream && parseAddonPlaybackReference(filePath) ? () => void downloadCurrentVideo() : undefined}
          downloadBusy={downloadBusy}
          paused={paused}
          muted={muted}
          volume={volume}
          skipBackSeconds={skipBackSeconds}
          skipForwardSeconds={skipForwardSeconds}
          hasEpisodes={hasEpisodes}
          showSidebar={showSidebar}
          showMediaPanel={showMediaPanel}
          mediaPanelTab={mediaPanelTab}
          fullscreen={fullscreen}
          handleProgressPointerDown={handleProgressPointerDown}
          handleProgressKeyDown={handleProgressKeyDown}
          togglePlay={togglePlay}
          toggleTimeDisplay={toggleTimeDisplay}
          seekTo={seekWithFeedback}
          toggleMute={toggleMute}
          handleVolume={handleVolume}
          handlePrevEpisode={handlePrevEpisode}
          handleNextEpisode={handleNextEpisode}
          handlePreviousLiveChannel={isLiveStream && onPlayLiveChannel && liveLineupPosition.total > 1
            ? () => liveControlsRef.current.step(-1)
            : undefined}
          handleNextLiveChannel={isLiveStream && onPlayLiveChannel && liveLineupPosition.total > 1
            ? () => liveControlsRef.current.step(1)
            : undefined}
          openEpisodePanel={openEpisodePanel}
          liveNowPlaying={isLiveStream ? <LiveNowPlaying now={liveNow.now} next={liveNow.next} at={liveGuideNow} /> : undefined}
          openChannelList={isLiveStream && onPlayLiveChannel && liveLineupPosition.total > 1 ? openEpisodePanel : undefined}
          showChannelList={isLiveStream && showSidebar}
          openGuide={isLiveStream && onPlayLiveChannel && liveLineupPosition.total > 1 ? toggleLiveGuide : undefined}
          showGuide={isLiveStream && showLiveGuide}
          openSubtitlesPanel={openSubtitlesPanel}
          openMediaPanel={openMediaPanel}
          toggleFullscreen={toggleFullscreen}
        />
      </div>

      {showAddonSources && addonSourcePickerTarget && onAddonSourceChange ? <AddonSourcePicker
        target={addonSourcePickerTarget} compactRows
        onClose={() => setShowAddonSources(false)}
        onPlay={selection => {
          const position = playbackPositionRef.current;
          setShowAddonSources(false);
          void persistFinalPlaybackProgress().then(
            () => onAddonSourceChange(selection, position),
            () => onAddonSourceChange(selection, position),
          );
        }} /> : null}

      {showMediaPanel && (
        <div
          ref={mediaPanelDialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={mediaPanelTab === 'subtitles' ? torrentSubtitlesOnly ? 'Open Subtitles' : 'Subtitles' : 'Playback settings'}
          tabIndex={-1}
          data-modal-layer="playback-settings"
          className="contents"
        >
          <PlayerSettingsPanel
            onlineSubtitlesOnly={torrentSubtitlesOnly}
            videoOnly={isLiveStream}
            mediaPanelWidth={mediaPanelWidth}
            setMediaPanelWidth={setMediaPanelWidth}
            startSidePanelResize={startSidePanelResize}
            onClose={() => setShowMediaPanel(false)}
            mediaPanelTab={mediaPanelTab}
            setMediaPanelTab={setMediaPanelTab}
            videoTracks={videoTracks}
            selectedVideoTrackIndex={selectedVideoTrackIndex}
            selectVideoTrack={selectVideoTrack}
            aspectMode={aspectMode}
            setAspectMode={setAspectMode}
            cropMode={cropMode}
            setCropMode={setCropMode}
            rotation={rotation}
            setRotation={setRotation}
            rotationAvailable={nativeEngineKind !== 'libvlc'}
            playbackRate={playbackRate}
            setPlaybackRate={setPlaybackRate}
            displaySleepSettingsAvailable={displaySleepSettingsAvailable}
            displaySleepTimeoutMinutes={displaySleepTimeoutMinutes}
            displaySleepTimerRemainingSeconds={displaySleepTimerRemainingSeconds}
            playbackPaused={paused}
            displaySleepTimeoutError={displaySleepTimeoutError}
            setDisplaySleepTimeoutMinutes={(minutes) => { void updateDisplaySleepTimeout(minutes); }}
            playbackInformation={playbackInformation}
            audioTracks={audioTracks}
            selectedAudioTrackIndex={selectedAudioTrackIndex}
            selectAudioTrack={selectAudioTrack}
            audioDelay={audioDelay}
            updateAudioDelay={updateAudioDelay}
            audioDelayAvailable={nativePlaybackActive}
            subtitlesDefaultEnabled={subtitlesDefaultEnabled}
            subtitleTracks={subtitleTracks}
            selectedSubtitleTrackIndex={selectedSubtitleTrackIndex}
            selectSubtitleTrack={selectSubtitleTrack}
            onlineSubtitleTiming={activeOnlineCaption ? { delay: onlineSubtitleDelay, setDelay: setOnlineSubtitleDelay } : undefined}
            onlineSubtitles={isLiveStream ? undefined : (onlineTabActive) => (
              <div className="space-y-2">
                {torrentSubtitlesOnly && automaticSubtitleError && !activeOnlineCaption && <p role="status" className="text-xs text-white/70">{automaticSubtitleError}</p>}
                {addonSubtitles && !torrentSubtitlesOnly && (
                  <OpenSubtitlesV3Panel<AddonSubtitleOption>
                    key={`addon:${onlinePlaybackKey}`}
                    autoSearch={onlineTabActive}
                    provider={{
                      title: 'Add-on subtitles',
                      label: 'Your add-ons',
                      intro: 'Lists subtitles from this stream and your subtitle add-ons. Only the one you pick is downloaded.',
                      find: async (signal) => {
                        const { subtitles, errors } = await findAddonSubtitles(addonSubtitles);
                        signal.throwIfAborted();
                        if (!subtitles.length && errors.length) throw new Error(errors.join(' '));
                        return subtitles;
                      },
                      // The host downloads by token, rechecking profile access and the add-on's revision.
                      download: async (subtitle, signal) => {
                        const text = await desktopApi.downloadStremioSubtitle(subtitle.token);
                        signal.throwIfAborted();
                        return text;
                      },
                    }}
                    selectedId={activeOnlineCaption?.provider === 'addon' ? activeOnlineCaption.subtitle.id : undefined}
                    onSelect={(subtitle, text, signal) => applyOnlineCaption('addon', subtitle, text, signal)}
                  />
                )}
                <OpenSubtitlesV3Panel
                  key={onlinePlaybackKey}
                  onOff={torrentSubtitlesOnly ? () => selectSubtitleTrack(-1, true) : undefined}
                  offSelected={!activeOnlineCaption}
                  autoSearch={onlineTabActive}
                  selectedId={activeOnlineCaption?.provider === 'opensubtitles' ? activeOnlineCaption.subtitle.id : undefined}
                  resolveVideo={async (signal): Promise<SubtitleVideo> => {
                    if (onlineSubtitleVideo) return onlineSubtitleVideo;
                    const items = [...libraryState.movies, ...libraryState.tvShows, ...libraryState.animeShows];
                    let item = items.find(candidate => candidate.id === mediaId)
                      || items.find(candidate => candidate.filePath === filePath || candidate.episodeFiles?.some(episode => episode.filePath === filePath));
                    const lookupId = mediaId || item?.id;
                    if (!hasSubtitleImdbId(item?.providerIds?.imdbId) && lookupId) {
                      item = (await desktopApi.getLibraryItem(lookupId))?.item || item;
                    }
                    signal.throwIfAborted();
                    if (!item) throw new Error('This video needs a library match before searching for subtitles.');
                    const identity = { title: item.title, year: item.year, type: item.type, providerIds: item.providerIds };
                    const resolved = await cachedDesktopRead('subtitle-identity', [identity], async () => {
                      const video = await resolveOnlineSubtitleVideo(identity, { season: currentSeason, episode: currentEpisode }, desktopApi.requestMetadataProvider);
                      // Share the title lookup across episodes, never their coordinates.
                      return { imdbId: video.imdbId, type: video.type };
                    }, 60 * 60 * 1000);
                    signal.throwIfAborted();
                    return { ...resolved, season: currentSeason, episode: currentEpisode };
                  }}
                  onSelect={(subtitle, text, signal) => applyOnlineCaption('opensubtitles', subtitle, text, signal)}
                />
              </div>
            )}
            secondarySubtitlesAvailable={nativePlaybackActive && nativeEngineKind === 'mpv'}
            selectedSecondarySubtitleTrackIndex={selectedSecondarySubtitleTrackIndex}
            selectSecondarySubtitleTrack={selectSecondarySubtitleTrack}
            subtitleStyle={subtitleStyle}
            subtitlePreviewImage={currentEpisodeMeta?.still || artwork?.backdrop || artwork?.backdropCandidates?.[0]}
            subtitleStyleCompatibilityMessage={subtitleStyleCompatibilityMessage}
            updateSubtitleStyle={updateSubtitleStyle}
            applySubtitlePreset={applySubtitlePreset}
            onCorrectSkipTiming={() => {
              setShowMediaPanel(false);
              openMarkerEditor();
            }}
            skipRescan={mediaId && !isLiveStream ? skipRescan : undefined}
            onRescanSkipMarkers={() => void rescanSkipMarkers()}
          />
        </div>
      )}

      {isLiveStream && showSidebar && (
        <PlayerChannelPanel
          channels={liveLineupChannels}
          current={filePath}
          guide={liveGuide}
          now={liveGuideNow}
          onSelect={(channel) => {
            setShowSidebar(false);
            switchLiveChannel(channel);
          }}
          onClose={() => setShowSidebar(false)}
        />
      )}

      {isLiveStream && showLiveGuide && (
        <PlayerGuide
          channels={liveLineupChannels}
          guide={liveGuide}
          now={liveGuideNow}
          current={filePath}
          onWatch={(channel) => {
            setShowLiveGuide(false);
            switchLiveChannel(channel);
          }}
          onClose={() => setShowLiveGuide(false)}
        />
      )}

      {hasEpisodes && showSidebar && (
        <div
          ref={episodePanelDialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={activeIframeUrl ? 'Sources' : 'Episodes'}
          tabIndex={-1}
          data-modal-layer="episode-list"
          className="contents"
        >
          <PlayerEpisodePanel
            sourceMode={Boolean(activeIframeUrl)}
            episodePanelWidth={episodePanelWidth}
            setEpisodePanelWidth={setEpisodePanelWidth}
            startSidePanelResize={startSidePanelResize}
            title={title}
            onClose={() => setShowSidebar(false)}
            tick={tick}
            sortedSeasons={sortedSeasons}
            groupedEpisodes={groupedEpisodes}
            episodeFiles={episodeFiles}
            currentSeason={currentSeason}
            currentEpisode={currentEpisode}
            duration={duration}
            position={position}
            displayEpisodeTitle={displayEpisodeTitle}
            goToEpisode={goToEpisode}
          />
        </div>
      )}
    </div>
  );
}
