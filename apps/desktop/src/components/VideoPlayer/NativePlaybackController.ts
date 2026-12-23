import type { RefObject } from 'react';
import { subtitleBackgroundColor } from '../../shared/subtitleBackground.ts';
import LibVlcPlaybackEngine from './engines/LibVlcPlaybackEngine';
import MpvPlaybackEngine from './engines/MpvPlaybackEngine';
import type { PlaybackEngine, PlaybackEngineState, PlaybackEngineStateListener } from './engines/PlaybackEngine';
import type { SubtitleStyleSettings, VideoPlayerProps } from './types';
import { recordLocalTiming } from './usePlaybackTiming';

const engines = { libvlc: LibVlcPlaybackEngine, mpv: MpvPlaybackEngine };
type NativeKind = keyof typeof engines;
type SeekGuard = { id: number; startedAt: number; expiresAt: number };

// The library preloads the player while idle. Availability never gates the first load.
export function warmNativeRuntimes() {
  for (const Engine of Object.values(engines)) void Engine.available().catch(() => false);
}

export function nativeOrder(local: boolean, live: boolean, addon: boolean): NativeKind[] {
  if (live) return ['libvlc'];
  return local || addon ? ['libvlc', 'mpv'] : [];
}

export function nativeSubtitleFiles(subtitles: NonNullable<VideoPlayerProps['subtitles']>) {
  return subtitles.flatMap((subtitle) => {
    try {
      const file = new URL(subtitle.url, 'http://127.0.0.1').searchParams.get('path');
      return file ? [{ path: file, source: subtitle.source || ('sidecar' as const) }] : [];
    } catch {
      return [];
    }
  });
}

export function nativeSubtitleStyle(style: SubtitleStyleSettings) {
  return {
    fontSize: Math.round(style.fontSize * style.scale),
    color: style.fontColor,
    borderColor: style.borderColor,
    borderWidth: style.borderEnabled && !style.backgroundEnabled ? style.borderWidth : 0,
    backgroundColor: subtitleBackgroundColor(style),
    position: style.position,
  };
}

export class NativePlaybackController {
  private attempted = new Set<NativeKind>();
  private nextSeekId = 0;
  private token = -1;
  seek: SeekGuard | null = null;

  constructor(
    private readonly current: RefObject<PlaybackEngine | null>,
    private readonly generation: RefObject<number>,
  ) {}

  begin(token: number) {
    this.token = token;
    this.attempted.clear();
    this.seek = null;
  }

  create(kind: NativeKind, listen: PlaybackEngineStateListener): PlaybackEngine {
    this.attempted.add(kind);
    this.seek = null;
    const token = this.token;
    // Retired engines can deliver a final asynchronous state after a fallback
    // has opened the same source. A file path alone cannot identify a session.
    const engine: PlaybackEngine = new engines[kind]((state) => {
      if (token === this.generation.current && engine === this.current.current) listen(state);
    });
    return engine;
  }

  async fallback(failed: PlaybackEngine['kind'] | undefined): Promise<NativeKind | null> {
    const kind = failed === 'libvlc' ? 'mpv' : failed === 'mpv' ? 'libvlc' : null;
    if (!kind || this.attempted.has(kind)) return null;
    return (await engines[kind].available().catch(() => false)) ? kind : null;
  }

  resetSeek() {
    this.seek = null;
  }

  beginSeek(): SeekGuard {
    const startedAt = performance.now();
    this.seek = { id: ++this.nextSeekId, startedAt, expiresAt: startedAt + 5500 };
    return this.seek;
  }

  suppressSnapshot(state: PlaybackEngineState, local: boolean): boolean {
    if (!this.seek) return false;
    const now = performance.now();
    const acknowledged = state.seekId === this.seek.id;
    const ready = state.status === 'ready' && typeof state.position === 'number';
    if (!(ready && (acknowledged || now >= this.seek.expiresAt)) && !(state.status === 'ended' && acknowledged)) {
      return true;
    }
    if (local && acknowledged) recordLocalTiming('seek', now - this.seek.startedAt);
    this.seek = null;
    return false;
  }

  async step(direction: -1 | 1, approximate: () => void) {
    const engine = this.current.current;
    if (!engine) return approximate();
    const token = this.generation.current;
    const current = () => this.current.current === engine && this.generation.current === token;
    try {
      await engine.pause();
      if (!current()) return;
      if (!engine.stepFrame || (engine.kind === 'libvlc' && direction < 0)) return approximate();
      await engine.stepFrame(direction);
    } catch {
      if (current()) approximate();
    }
  }
}
