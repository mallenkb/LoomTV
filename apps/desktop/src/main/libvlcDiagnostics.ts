import type { WebContents } from 'electron';
import type { LibVlcMetrics, LibVlcOutputMetrics } from '../shared/libvlcDiagnostics.ts';

type Handle = number | bigint | null;
type NativeCounters = {
  mediaGetStats?: (media: Handle, output: Buffer) => unknown;
  videoGetSize?: (player: Handle, video: number, width: Buffer, height: Buffer) => unknown;
};
type Reader = (owner: WebContents, sessionId: string) => LibVlcMetrics | null;
let currentReader: Reader | undefined;

export function readLibVlcDiagnostics(owner: WebContents, sessionId: string): LibVlcMetrics | null {
  return currentReader?.(owner, sessionId) ?? null;
}

// Only one reader is active. No callback from a VLC thread into JavaScript,
// and no background timer. The panel pulls counters while it is visible.
export class LibVlcDiagnostics {
  private readonly now: () => number;
  private readonly startedAt: number;
  private readyAt?: number;
  private seekingAt?: number;
  private seekMs?: number;
  private stallAt?: number;
  private stalls = 0;
  private stalledMs = 0;
  private lastState?: number;
  private player: Handle = null;
  private reader?: Reader;
  private output?: () => LibVlcOutputMetrics | undefined;
  private previous?: { at: number; cpu: NodeJS.CpuUsage; value: LibVlcMetrics };

  constructor(now: () => number = () => performance.now()) {
    this.now = now;
    this.startedAt = now();
  }

  start(
    owner: WebContents,
    id: string,
    version: string | undefined,
    media: Handle,
    player: Handle,
    api: NativeCounters,
    gpuProcessRss?: () => number | undefined,
  ) {
    this.setPlayer(player);
    this.reader = (caller, session) => {
      if (caller !== owner || id !== session || !this.player) return null;
      const now = this.now();
      const last = this.previous;
      // Coalesce extra reads from rapid panel changes. Discard old baselines
      // after a hidden window or a long gap between panel visits.
      if (last && now - last.at < 500) return last.value;
      const cpu = process.cpuUsage();
      const activeStall = this.buffering && this.stallAt !== undefined ? now - this.stallAt : 0;
      const value: LibVlcMetrics = {
        version,
        startupMs: this.readyAt === undefined ? undefined : this.readyAt - this.startedAt,
        seekMs: this.seekMs,
        stalls: this.stalls + Number(activeStall > 0),
        bufferingMs: this.stalledMs + activeStall,
        mainRssBytes: process.memoryUsage.rss(),
      };
      // The shared Electron GPU process can restart independently of VLC.
      // Sample only while this session's panel is visible.
      if (gpuProcessRss) {
        try {
          value.gpuProcessRssBytes = gpuProcessRss();
        } catch {
          /* App metrics can be unavailable during shutdown. */
        }
      }
      // These sizes and offsets match the public VLC 3 libvlc_media.h on
      // little-endian arm64 and x64. Do not assume the ABI for other versions.
      if (/^3\./.test(version ?? '') && (process.arch === 'arm64' || process.arch === 'x64')) {
        try {
          if (media && api.mediaGetStats) {
            const stats = Buffer.alloc(15 * 4);
            if (api.mediaGetStats(media, stats)) {
              value.decoded = stats.readUInt32LE(6 * 4);
              value.displayed = stats.readUInt32LE(8 * 4);
              value.lost = stats.readUInt32LE(9 * 4);
            }
          }
          if (api.videoGetSize) {
            const width = Buffer.alloc(4);
            const height = Buffer.alloc(4);
            if (api.videoGetSize(this.player, 0, width, height) === 0) {
              value.width = width.readUInt32LE();
              value.height = height.readUInt32LE();
            }
          }
        } catch {
          /* Optional counters can disappear during a track change. */
        }
      }
      try {
        const output = this.output?.();
        if (output) Object.assign(value, output);
      } catch {
        /* Some runtimes do not expose compositor counters. */
      }
      if (last && now - last.at < 3000) {
        const elapsedMs = now - last.at;
        const micros = cpu.user - last.cpu.user + (cpu.system - last.cpu.system);
        value.mainCpuPercent = micros / (10 * elapsedMs);
        if (
          value.displayed !== undefined &&
          last.value.displayed !== undefined &&
          value.displayed >= last.value.displayed
        ) {
          value.outputFps = ((value.displayed - last.value.displayed) * 1000) / elapsedMs;
        }
      }
      this.previous = { at: now, cpu, value };
      return value;
    };
    currentReader = this.reader;
  }

  setPlayer(player: Handle) {
    if (this.player !== player) {
      this.endStall(this.now());
      this.lastState = undefined;
    }
    this.player = player;
    this.previous = undefined;
  }

  setOutputProbe(probe: () => LibVlcOutputMetrics | undefined) {
    this.output = probe;
  }

  get buffering() {
    return this.stallAt !== undefined && this.now() - this.stallAt >= 400;
  }

  private endStall(now: number) {
    if (this.stallAt !== undefined && now - this.stallAt >= 400) {
      this.stalls++;
      this.stalledMs += now - this.stallAt;
    }
    this.stallAt = undefined;
  }

  // Ignore initial loading, normal seek flushes and transient state changes.
  // Stable playback takes this fast path without sampling any counters.
  state(nativeState: number) {
    if (
      nativeState === this.lastState &&
      (nativeState !== 2 || this.stallAt !== undefined || this.readyAt === undefined)
    )
      return;
    this.lastState = nativeState;
    const now = this.now();
    if (nativeState === 2) {
      if (this.readyAt !== undefined && (this.seekingAt === undefined || now - this.seekingAt >= 750)) {
        this.stallAt ??= now;
      }
      return;
    }
    this.endStall(now);
    if (nativeState === 3 || nativeState === 4) this.readyAt ??= now;
  }

  seek() {
    this.seekingAt = this.now();
    this.endStall(this.seekingAt);
  }

  acknowledgeSeek() {
    if (this.seekingAt !== undefined) this.seekMs = this.now() - this.seekingAt;
    this.seekingAt = undefined;
  }

  stop() {
    if (this.reader === currentReader) currentReader = undefined;
    this.reader = undefined;
    this.output = undefined;
    this.setPlayer(null);
  }
}
