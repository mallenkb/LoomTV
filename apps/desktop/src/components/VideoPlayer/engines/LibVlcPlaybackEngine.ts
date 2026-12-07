import {
  desktopApi,
  type LibVlcCommand,
  type LibVlcPlaybackState,
} from '@/lib/desktopApi';
import type { PlaybackTrack } from '@/shared/playbackProtocol';
import type { MediaTrack } from '../types';
import { probeTracks } from '../helpers';
import type {
  PlaybackEngine,
  PlaybackEngineStateListener,
  PlaybackEngineTrack,
  PlaybackStartOptions,
} from './PlaybackEngine';
import PlaybackVolumeController from './PlaybackVolumeController';
import { NativeSessionLease } from './NativeSessionLease';

const SEEK_COALESCE_MS = 16;
const METADATA_PROBE_AFTER_READY_MS = 250;

type PendingSeek = {
  position: number;
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
};

export default class LibVlcPlaybackEngine implements PlaybackEngine {
  readonly kind = 'libvlc' as const;
  readonly surface = 'composited-window' as const;
  private readonly lease: NativeSessionLease<PlaybackStartOptions, LibVlcPlaybackState>;
  private readonly volumeController = new PlaybackVolumeController(async (volume, muted, changes) => {
    const sessionId = this.sessionId;
    if (muted && changes.muted) await this.command({ type: 'set-muted', muted }, sessionId);
    if (changes.volume) await this.command({ type: 'set-volume', volume }, sessionId);
    if (!muted && changes.muted) await this.command({ type: 'set-muted', muted }, sessionId);
  });
  private lastState: LibVlcPlaybackState | null = null;
  private nativeTracks: PlaybackTrack[] = [];
  private probedTracks: MediaTrack[] = [];
  private externalSubtitleTracks: MediaTrack[] = [];
  private mergedTracks: PlaybackEngineTrack[] | null = null;
  private publishedTracks: PlaybackEngineTrack[] | null = null;
  private pendingMetadataFilePath: string | null = null;
  private metadataProbeTimer: ReturnType<typeof setTimeout> | null = null;
  private metadataProbeGeneration = 0;
  private seekTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSeek: PendingSeek | null = null;
  private seekInFlight: Promise<void> | null = null;
  private lastSeekSentAt = -Infinity;
  private lastPauseCommand: boolean | null = null;
  private pauseRevision = 0;
  private startingGeneration = 0;
  private loadGeneration = 0;
  private pendingSubtitle: { sessionId: string; trackId: number | null; command: Promise<void> } | null = null;
  private destroyed = false;

  constructor(private listener: PlaybackEngineStateListener | undefined) {
    this.lease = new NativeSessionLease<PlaybackStartOptions, LibVlcPlaybackState>(
      {
        start: async (source, options) => {
          const result = await desktopApi.libvlc.start(source, options);
          if (result.ok && result.surface !== 'composited-window') {
            // Preserve a partial session ID so the lease can reclaim it.
            return { ...result, ok: false, error: 'LibVLC playback is unavailable because its native surface is not composited.' };
          }
          return result;
        },
        stop: (sessionId) => desktopApi.libvlc.stop(sessionId),
        onState: (callback) => desktopApi.libvlc.onState(callback),
      },
      (state) => this.emitState(state),
      (error) => console.error('[playback] LibVLC session lifecycle failed.', error),
    );
  }

  private get sessionId(): string | null { return this.lease.sessionId; }

  static async available(): Promise<boolean> {
    const availability = await desktopApi.libvlc.availability();
    return availability.available
      && availability.enabled !== false
      && availability.surface === 'composited-window';
  }

  async load(filePath: string, options?: PlaybackStartOptions): Promise<boolean> {
    if (this.destroyed) throw new Error('The native playback engine has been disposed.');
    const generation = ++this.loadGeneration;
    this.startingGeneration = generation;
    this.cancelMetadataProbe();
    this.cancelSeek();
    this.lastState = null;
    this.nativeTracks = [];
    this.probedTracks = [];
    this.lastPauseCommand = null;
    this.pendingSubtitle = null;
    this.volumeController.reset(options?.volume, options?.muted);
    this.externalSubtitleTracks = (options?.subtitleFiles || []).map((subtitle, index) => ({
      index: -1000 - index,
      type: 'subtitle',
      title: subtitle.path.split(/[\\/]/).pop() || `Subtitle ${index + 1}`,
      source: subtitle.source,
    }));
    this.mergedTracks = null;
    this.publishedTracks = null;
    if (!await this.lease.load(filePath, options)) return false;
    if (this.destroyed || generation !== this.loadGeneration) return false;
    this.startingGeneration = 0;
    const state = this.getLastState();
    if (state?.status === 'error' || state?.status === 'closed') {
      throw new Error(state.error || 'LibVLC closed while opening this source.');
    }
    // media:probe only accepts local files. Keep remote playback on its native metadata.
    if (!/^(?![a-z]:[\\/])[a-z][a-z\d+.-]*:/i.test(filePath)) {
      this.pendingMetadataFilePath = filePath;
      if (state?.status === 'ready') this.beginMetadataProbe();
    }
    this.publishState();
    return !this.destroyed && generation === this.loadGeneration;
  }

  // An early state can arrive through the lease while load is suspended.
  private getLastState(): LibVlcPlaybackState | null { return this.lastState; }

  private emitState(state: LibVlcPlaybackState): void {
    if (this.destroyed || !this.sessionId) return;
    this.lastState = state.tracks ? { ...state, tracks: undefined } : state;
    if (state.tracks && state.tracks !== this.nativeTracks) {
      this.nativeTracks = state.tracks;
      this.mergedTracks = null;
    }
    if (this.startingGeneration) return;
    if (state.status === 'ready') this.beginMetadataProbe();
    this.publishState();
  }

  private publishState(probeData?: unknown): void {
    const state = this.lastState;
    const sessionId = this.sessionId;
    if (!state || !sessionId || !this.listener) return;
    const tracks = this.effectiveTracks();
    const trackUpdate = tracks !== this.publishedTracks && (tracks.length > 0 || Boolean(this.publishedTracks?.length));
    this.publishedTracks = tracks;
    if (!trackUpdate && probeData === undefined && state.sessionId === sessionId) {
      this.listener(state as LibVlcPlaybackState & { sessionId: string });
    } else {
      this.listener({ ...state, sessionId, tracks: trackUpdate ? tracks : undefined, probeData });
    }
  }

  private effectiveTracks(): PlaybackEngineTrack[] {
    return this.mergedTracks ??= this.buildEffectiveTracks();
  }

  private buildEffectiveTracks(): PlaybackEngineTrack[] {
    if (this.nativeTracks.length > 0) return this.mergeTrackMetadata(this.nativeTracks);
    const metadataTracks = [...this.probedTracks, ...this.externalSubtitleTracks];
    if (metadataTracks.length === 0) return [];
    const firstSelected = {
      video: metadataTracks.find((track) => track.type === 'video' && track.default)
        || metadataTracks.find((track) => track.type === 'video'),
      audio: metadataTracks.find((track) => track.type === 'audio' && track.default)
        || metadataTracks.find((track) => track.type === 'audio'),
      subtitle: metadataTracks.find((track) => track.type === 'subtitle' && track.default),
    };
    return metadataTracks.flatMap((track): PlaybackEngineTrack[] => {
      if (track.type !== 'video' && track.type !== 'audio' && track.type !== 'subtitle') return [];
      return [{
        id: track.index,
        streamIndex: track.index,
        metadataOnly: true,
        probe: track,
        type: track.type,
        codec: track.codec,
        language: track.language,
        title: track.title,
        channels: track.channels,
        default: track.default,
        forced: track.forced,
        selected: firstSelected[track.type]?.index === track.index,
        external: track.source ? track.source !== 'embedded' : false,
        source: track.source || 'embedded',
      }];
    });
  }

  private mergeTrackMetadata(nativeTracks: PlaybackTrack[]): PlaybackTrack[] {
    const metadataTracks = [...this.probedTracks, ...this.externalSubtitleTracks];
    if (nativeTracks.length === 0 || metadataTracks.length === 0) return nativeTracks;
    const ordinals: Record<PlaybackTrack['type'], number> = { video: 0, audio: 0, subtitle: 0 };
    const byType = {
      video: metadataTracks.filter((track) => track.type === 'video'),
      audio: metadataTracks.filter((track) => track.type === 'audio'),
      subtitle: metadataTracks.filter((track) => track.type === 'subtitle'),
    };
    return nativeTracks.map((track) => {
      const ordinal = ordinals[track.type]++;
      const probe = byType[track.type][ordinal];
      if (!probe) return track;
      return {
        ...track,
        streamIndex: probe.index,
        probe,
        codec: probe.codec || track.codec,
        language: probe.language || track.language,
        title: probe.title || track.title,
        channels: probe.channels || track.channels,
        default: probe.default ?? track.default,
        forced: probe.forced ?? track.forced,
        external: probe.source ? probe.source !== 'embedded' : track.external,
        source: probe.source || track.source,
      };
    });
  }

  private cancelMetadataProbe(): void {
    this.metadataProbeGeneration += 1;
    this.pendingMetadataFilePath = null;
    if (this.metadataProbeTimer) clearTimeout(this.metadataProbeTimer);
    this.metadataProbeTimer = null;
  }

  private beginMetadataProbe(): void {
    if (this.destroyed || !this.pendingMetadataFilePath) return;
    const filePath = this.pendingMetadataFilePath;
    this.pendingMetadataFilePath = null;
    const generation = ++this.metadataProbeGeneration;
    this.metadataProbeTimer = setTimeout(() => {
      this.metadataProbeTimer = null;
      void desktopApi.media.probe(filePath)
        .then((result) => {
          if (this.destroyed || generation !== this.metadataProbeGeneration || !this.sessionId || !result.ok) return;
          this.probedTracks = probeTracks(result.data);
          this.mergedTracks = null;
          this.publishState(result.data);
        })
        .catch(() => undefined);
    }, METADATA_PROBE_AFTER_READY_MS);
  }

  private async command(command: LibVlcCommand, sessionId = this.sessionId): Promise<void> {
    if (sessionId && sessionId === this.sessionId) await desktopApi.libvlc.command(sessionId, command);
  }

  private async requiredCommand(command: LibVlcCommand, failureMessage: string, sessionId = this.sessionId): Promise<void> {
    if (!sessionId || sessionId !== this.sessionId || !await desktopApi.libvlc.command(sessionId, command)) {
      throw new Error(failureMessage);
    }
  }

  private async setPaused(paused: boolean, rewindSeconds = 0): Promise<void> {
    const sessionId = this.sessionId;
    const revision = ++this.pauseRevision;
    try {
      if (!paused && this.pendingSeek) {
        await this.flushSeek().catch(() => undefined);
        if (revision !== this.pauseRevision || sessionId !== this.sessionId) return;
      }
      if (this.lastPauseCommand === paused && this.lastState?.paused === paused && this.lastState.status !== 'ended') return;
      this.lastPauseCommand = paused;
      await this.requiredCommand({ type: 'set-paused', paused, ...(rewindSeconds > 0 ? { rewindSeconds } : {}) }, 'Could not change playback state.', sessionId);
    } catch (error) {
      if (revision === this.pauseRevision && sessionId === this.sessionId) this.lastPauseCommand = null;
      throw error;
    }
  }

  private sendSeek(position: number): Promise<void> {
    this.lastSeekSentAt = performance.now();
    const command = this.requiredCommand({ type: 'seek', position }, 'LibVLC could not seek in this source.');
    this.seekInFlight = command;
    const settle = () => {
      if (this.seekInFlight !== command) return;
      this.seekInFlight = null;
      this.scheduleSeek();
    };
    void command.then(settle, settle);
    return command;
  }

  private takePendingSeek(): PendingSeek | null {
    if (this.seekTimer) clearTimeout(this.seekTimer);
    this.seekTimer = null;
    const pending = this.pendingSeek;
    this.pendingSeek = null;
    return pending;
  }

  private flushSeek(): Promise<void> {
    const pending = this.takePendingSeek();
    if (!pending) return Promise.resolve();
    void this.sendSeek(pending.position).then(pending.resolve, pending.reject);
    return pending.promise;
  }

  private scheduleSeek(): void {
    if (!this.pendingSeek || this.seekInFlight || this.seekTimer) return;
    const delay = Math.max(0, SEEK_COALESCE_MS - (performance.now() - this.lastSeekSentAt));
    this.seekTimer = setTimeout(() => {
      // The caller handles a rejected seek through the promise returned by seek().
      void this.flushSeek();
    }, delay);
  }

  private cancelSeek(): void {
    this.takePendingSeek()?.resolve();
    this.seekInFlight = null;
    this.lastSeekSentAt = -Infinity;
  }

  play(rewindSeconds = 0): Promise<void> { return this.setPaused(false, rewindSeconds); }
  pause(): Promise<void> { return this.setPaused(true); }
  seek(position: number): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    const target = Math.max(0, Number.isFinite(position) ? position : 0);
    const elapsed = performance.now() - this.lastSeekSentAt;
    if (this.pendingSeek) {
      this.pendingSeek.position = target;
      return this.pendingSeek.promise;
    }
    if (!this.seekInFlight && elapsed >= SEEK_COALESCE_MS) return this.sendSeek(target);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.pendingSeek = { position: target, promise, resolve, reject };
    this.scheduleSeek();
    return promise;
  }
  setVolume(volume: number): Promise<void> { return this.volumeController.setVolume(volume); }
  setMuted(muted: boolean): Promise<void> { return this.volumeController.setMuted(muted); }
  setSpeed(speed: number): Promise<void> { return this.command({ type: 'set-speed', speed }); }
  selectVideo(trackId: number | null): Promise<void> {
    return this.requiredCommand({ type: 'set-video-track', trackId }, 'LibVLC could not change the video track. Playback was left unchanged.');
  }
  selectAudio(trackId: number | null): Promise<void> {
    return this.requiredCommand({ type: 'set-audio-track', trackId }, 'LibVLC could not change the audio track. Playback was left unchanged.');
  }
  selectSubtitle(trackId: number | null): Promise<void> {
    const sessionId = this.sessionId;
    const pending = this.pendingSubtitle;
    if (pending && pending.sessionId === sessionId && pending.trackId === trackId) return pending.command;
    if (!pending && this.nativeTracks.length > 0
      && (this.nativeTracks.find((track) => track.type === 'subtitle' && track.selected)?.id ?? null) === trackId) {
      return Promise.resolve();
    }
    const command = this.requiredCommand({ type: 'set-subtitle-track', trackId }, 'LibVLC could not change the subtitle track. Playback was left unchanged.', sessionId)
      .finally(() => { if (this.pendingSubtitle?.command === command) this.pendingSubtitle = null; });
    if (sessionId) this.pendingSubtitle = { sessionId, trackId, command };
    return command;
  }
  selectSecondarySubtitle(trackId: number | null): Promise<void> { return this.command({ type: 'set-secondary-subtitle-track', trackId }); }
  setSubtitleDelay(seconds: number): Promise<void> { return this.command({ type: 'set-subtitle-delay', seconds }); }
  setAudioDelay(seconds: number): Promise<void> { return this.command({ type: 'set-audio-delay', seconds }); }
  setSubtitleStyle(style: { fontSize: number; color: string; borderColor: string; borderWidth: number; backgroundColor: string; position: number }): Promise<void> {
    return this.command({ type: 'set-subtitle-style', ...style });
  }
  setVideoAspect(aspect: string | null): Promise<void> {
    return this.requiredCommand({ type: 'set-video-aspect', aspect }, 'This LibVLC runtime cannot change the aspect ratio live.');
  }
  setVideoCrop(crop: string | null): Promise<void> {
    return this.requiredCommand({ type: 'set-video-crop', crop }, 'This LibVLC runtime cannot crop video live.');
  }
  setVideoRotation(degrees: number): Promise<void> {
    return this.requiredCommand({ type: 'set-video-rotation', degrees }, 'LibVLC does not support live video rotation in Loom.');
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    this.listener = undefined;
    this.cancelMetadataProbe();
    this.cancelSeek();
    this.lastPauseCommand = null;
    this.pendingSubtitle = null;
    this.lastState = null;
    this.nativeTracks = [];
    this.probedTracks = [];
    this.externalSubtitleTracks = [];
    this.mergedTracks = null;
    this.publishedTracks = null;
    await this.lease.dispose();
  }
}
