import { desktopApi, type MpvCommand, type MpvStartOptions } from '@/lib/desktopApi';
import type {
  PlaybackCommand,
  PlaybackEngine,
  PlaybackEngineState,
  PlaybackEngineStateListener,
  PlaybackEngineSurface,
  PlaybackSeekOptions,
  PlaybackStartOptions,
} from './PlaybackEngine';
import PlaybackSeekController from './PlaybackSeekController';
import PlaybackVolumeController from './PlaybackVolumeController';
import { NativeSessionLease } from './NativeSessionLease';

export default class MpvPlaybackEngine implements PlaybackEngine {
  readonly kind = 'mpv' as const;
  // Do not claim in-window composition until the native host confirms it.
  surface: PlaybackEngineSurface = 'external-window';
  private readonly lease: NativeSessionLease<MpvStartOptions, PlaybackEngineState>;
  private readonly seeks = new PlaybackSeekController((command) => this.command(command));
  private readonly volumeController = new PlaybackVolumeController(async (volume, muted, changes) => {
    if (muted && changes.muted) await this.command({ type: 'set-muted', muted });
    if (changes.volume) await this.command({ type: 'set-volume', volume });
    if (!muted && changes.muted) await this.command({ type: 'set-muted', muted });
  });
  private lastState: PlaybackEngineState | null = null;
  private lastPauseCommand: boolean | null = null;
  private pauseRevision = 0;
  private destroyed = false;

  constructor(private listener: PlaybackEngineStateListener | undefined) {
    this.lease = new NativeSessionLease<MpvStartOptions, PlaybackEngineState>(
      {
        start: (source, options) => desktopApi.mpv.start(source, options),
        stop: (sessionId) => desktopApi.mpv.stop(sessionId),
        onState: (callback) => desktopApi.mpv.onState(callback),
      },
      (state) => {
        this.surface = this.lease.surface === 'composited-window' ? 'composited-window' : 'external-window';
        this.emitState(state);
      },
      (error) => console.error('[playback] Native session lifecycle failed.', error),
    );
  }

  private get sessionId(): string | null { return this.lease.sessionId; }

  static async available(): Promise<boolean> {
    return (await desktopApi.mpv.availability()).available;
  }

  async load(filePath: string, options?: PlaybackStartOptions): Promise<boolean> {
    if (this.destroyed) throw new Error('The native playback engine has been disposed.');
    this.seeks.reset();
    this.pauseRevision++;
    this.lastState = null;
    this.lastPauseCommand = null;
    this.volumeController.reset(options?.volume, options?.muted);
    const loaded = await this.lease.load(filePath, options as MpvStartOptions | undefined);
    if (!loaded) return false;
    this.surface = this.lease.surface === 'composited-window' ? 'composited-window' : 'external-window';
    return true;
  }

  private emitState(state: PlaybackEngineState): void {
    if (this.destroyed || !this.sessionId) return;
    this.lastState = state;
    this.listener?.(state);
  }

  private async command(command: PlaybackCommand, sessionId = this.sessionId): Promise<void> {
    if (!sessionId || sessionId !== this.sessionId || this.destroyed) return;
    if (!await desktopApi.mpv.command(sessionId, command as MpvCommand)) {
      throw new Error(`The native player rejected ${command.type}.`);
    }
  }

  private async setPaused(paused: boolean, rewindSeconds = 0): Promise<void> {
    const sessionId = this.sessionId;
    const revision = ++this.pauseRevision;
    const seek = paused ? null : this.seeks.flush();
    if (seek) {
      await seek.catch(() => undefined);
      if (revision !== this.pauseRevision || sessionId !== this.sessionId) return;
    }
    if (this.lastPauseCommand === paused && this.lastState?.paused === paused) return;
    this.lastPauseCommand = paused;
    try {
      await this.command({ type: 'set-paused', paused, ...(rewindSeconds > 0 ? { rewindSeconds } : {}) }, sessionId);
    } catch (error) {
      if (revision === this.pauseRevision && sessionId === this.sessionId) this.lastPauseCommand = null;
      throw error;
    }
  }

  play(rewindSeconds = 0): Promise<void> { return this.setPaused(false, rewindSeconds); }
  pause(): Promise<void> { return this.setPaused(true); }
  seek(position: number, options?: PlaybackSeekOptions): Promise<void> {
    return this.destroyed ? Promise.resolve() : this.seeks.seek(position, options);
  }
  setVolume(volume: number): Promise<void> { return this.volumeController.setVolume(volume); }
  setMuted(muted: boolean): Promise<void> { return this.volumeController.setMuted(muted); }
  stepFrame(direction: -1 | 1): Promise<void> { return this.command({ type: 'step-frame', direction }); }
  shapeAudio(enabled: boolean, normalize: boolean): Promise<void> { return this.command({ type: 'voice', enabled, normalize }); }
  setSpeed(speed: number): Promise<void> { return this.command({ type: 'set-speed', speed }); }
  selectVideo(trackId: number | null): Promise<void> { return this.command({ type: 'set-video-track', trackId }); }
  selectAudio(trackId: number | null): Promise<void> { return this.command({ type: 'set-audio-track', trackId }); }
  selectSubtitle(trackId: number | null): Promise<void> { return this.command({ type: 'set-subtitle-track', trackId }); }
  selectSecondarySubtitle(trackId: number | null): Promise<void> {
    return this.command({ type: 'set-secondary-subtitle-track', trackId });
  }
  setSubtitleDelay(seconds: number): Promise<void> { return this.command({ type: 'set-subtitle-delay', seconds }); }
  setAudioDelay(seconds: number): Promise<void> { return this.command({ type: 'set-audio-delay', seconds }); }
  setSubtitleStyle(style: { fontSize: number; color: string; borderColor: string; borderWidth: number; backgroundColor: string; position: number }): Promise<void> {
    return this.command({ type: 'set-subtitle-style', ...style });
  }
  setVideoAspect(aspect: string | null): Promise<void> { return this.command({ type: 'set-video-aspect', aspect }); }
  setVideoCrop(crop: string | null): Promise<void> { return this.command({ type: 'set-video-crop', crop }); }
  setVideoRotation(degrees: number): Promise<void> { return this.command({ type: 'set-video-rotation', degrees }); }

  async destroy(): Promise<void> {
    this.destroyed = true;
    this.listener = undefined;
    this.seeks.reset();
    this.lastPauseCommand = null;
    this.lastState = null;
    await this.lease.dispose();
  }
}
