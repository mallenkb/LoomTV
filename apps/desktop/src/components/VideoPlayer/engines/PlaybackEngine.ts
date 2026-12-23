import type { PlaybackCommand, PlaybackStartOptions, PlaybackState, PlaybackTrack } from '@/shared/playbackProtocol';
import type { MediaTrack } from '../types';

export type PlaybackEngineKind = 'browser' | 'mpv' | 'libvlc';
export type PlaybackEngineTrack = PlaybackTrack & { metadataOnly?: true; probe?: MediaTrack };
export type PlaybackEngineState = Omit<PlaybackState, 'tracks'> & {
  tracks?: PlaybackEngineTrack[];
  probeData?: unknown;
};
export type PlaybackEngineSurface = 'composited-window' | 'external-window';
export type PlaybackSeekOptions = { preview?: boolean; seekId?: number };
export type { PlaybackCommand, PlaybackStartOptions };

export interface PlaybackEngine {
  readonly kind: PlaybackEngineKind;
  readonly surface: PlaybackEngineSurface;
  load(filePath: string, options?: PlaybackStartOptions): Promise<boolean>;
  play(rewindSeconds?: number): Promise<void>;
  pause(): Promise<void>;
  seek(seconds: number, options?: PlaybackSeekOptions): Promise<void>;
  setVolume(volume: number): Promise<void>;
  setMuted(muted: boolean): Promise<void>;
  stepFrame?(direction: -1 | 1): Promise<void>;
  shapeAudio?(enabled: boolean, normalize: boolean): Promise<void>;
  setSpeed(speed: number): Promise<void>;
  selectVideo(trackId: number | null): Promise<void>;
  selectAudio(trackId: number | null): Promise<void>;
  selectSubtitle(trackId: number | null): Promise<void>;
  selectSecondarySubtitle(trackId: number | null): Promise<void>;
  setSubtitleDelay(seconds: number): Promise<void>;
  setAudioDelay(seconds: number): Promise<void>;
  setSubtitleStyle(style: { fontSize: number; color: string; borderColor: string; borderWidth: number; backgroundColor: string; position: number }): Promise<void>;
  setVideoAspect(aspect: string | null): Promise<void>;
  setVideoCrop(crop: string | null): Promise<void>;
  setVideoRotation(degrees: number): Promise<void>;
  destroy(): Promise<void>;
}

export type PlaybackEngineStateListener = (state: PlaybackEngineState) => void;
