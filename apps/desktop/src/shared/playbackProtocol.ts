/**
 * Playback-engine-neutral data shared by native desktop adapters.
 *
 * MPV and LibVLC each translate these values to their own native API. Keeping
 * this contract separate prevents a new engine from having to pretend it is
 * an MPV implementation merely to participate in the player lifecycle.
 */
export type PlaybackTrack = {
  /** Track identifier used by the active native playback engine. */
  id: number;
  /** Stable ffprobe stream index used by LoomTV's UI and browser pipeline. */
  streamIndex?: number;
  type: 'video' | 'audio' | 'subtitle';
  codec?: string;
  language?: string;
  title?: string;
  channels?: number;
  default?: boolean;
  forced?: boolean;
  selected?: boolean;
  external?: boolean;
  source: 'embedded' | 'sidecar' | 'opensubtitles';
};

type PlaybackDiagnostics = {
  hardwareDecoder?: string;
  hardwareDecode?: boolean;
  frameDrops?: number;
  decoderFrameDrops?: number;
  bufferSeconds?: number;
  /** Percent of the engine's startup/resume cache target, not the whole video. */
  bufferingPercent?: number;
  bufferedRanges?: Array<{ start: number; end: number }>;
  buffering?: boolean;
  videoCodec?: string;
  estimatedFps?: number;
};

export type PlaybackState = {
  sessionId: string;
  /** Last seek whose position the decoder has confirmed. */
  seekId?: number;
  status: 'starting' | 'loading' | 'ready' | 'ended' | 'error' | 'closed';
  position?: number;
  duration?: number;
  paused?: boolean;
  volume?: number;
  muted?: boolean;
  speed?: number;
  tracks?: PlaybackTrack[];
  videoWidth?: number;
  videoHeight?: number;
  diagnostics?: PlaybackDiagnostics;
  error?: string;
};

/**
 * The renderer's video viewport in WebContents/CSS pixels, measured from the
 * top-left of the Electron content view. The macOS native host converts this
 * to AppKit's bottom-left coordinate system before framing its NSView.
 */
export type PlaybackViewport = {
  x: number;
  y: number;
  width: number;
  height: number;
  /** Measured subtitle shape in viewport-local CSS pixels, for native GPU blur. */
  subtitleBlur?: SubtitleBlurRegion | null;
  /** Control backgrounds in window CSS pixels, composited above native video. */
  controlBackdrops?: PlaybackControlBackdrop[];
};

export type PlaybackControlBackdrop = {
  x: number;
  y: number;
  width: number;
  height: number;
  cornerRadius: number;
};

export type SubtitleBlurRegion = {
  radius: number;
  cornerRadius: number;
  lines: Array<{ x: number; y: number; width: number; height: number }>;
};

export type PlaybackStartOptions = {
  startSeconds?: number;
  volume?: number;
  muted?: boolean;
  speed?: number;
  /** Preferred embedded audio track resolved from the saved per-profile preference. */
  audioTrackId?: number;
  /** Semantic fallback used when a native engine's runtime IDs differ from probe stream indexes. */
  audioLanguage?: string;
  normalizeAudio?: boolean;
  audioDelay?: number;
  subtitleDelay?: number;
  subtitleStyle?: {
    fontSize: number;
    color: string;
    borderColor: string;
    borderWidth: number;
    backgroundColor: string;
    position: number;
  };
  subtitleFiles?: Array<{ path: string; source: 'sidecar' | 'opensubtitles' }>;
  /** Keep native subtitles available as a fallback when the Loom overlay has no usable cues. */
  nativeSubtitles?: boolean;
};

export type PlaybackCommand =
  | { type: 'set-paused'; paused: boolean; rewindSeconds?: number }
  | { type: 'seek'; position: number; preview?: boolean; seekId?: number }
  | { type: 'set-volume'; volume: number }
  | { type: 'set-muted'; muted: boolean }
  | { type: 'step-frame'; direction: -1 | 1 }
  | { type: 'voice'; enabled: boolean; normalize: boolean }
  | { type: 'set-speed'; speed: number }
  | { type: 'set-video-track'; trackId: number | null }
  | { type: 'set-audio-track'; trackId: number | null }
  | { type: 'set-subtitle-track'; trackId: number | null }
  | { type: 'set-secondary-subtitle-track'; trackId: number | null }
  | { type: 'set-subtitle-delay'; seconds: number }
  | { type: 'set-audio-delay'; seconds: number }
  | { type: 'set-subtitle-style'; fontSize: number; color: string; borderColor: string; borderWidth: number; backgroundColor: string; position: number }
  | { type: 'set-video-aspect'; aspect: string | null }
  | { type: 'set-video-crop'; crop: string | null }
  | { type: 'set-video-rotation'; degrees: number };
