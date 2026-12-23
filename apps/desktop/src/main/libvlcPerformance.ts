import path from 'node:path';
import type { KoffiRuntime } from './libvlcPlayback.ts';
import { libVlcFallbackReasons, type LibVlcOutputMetrics } from '../shared/libvlcDiagnostics.ts';

// The event bits match native/libvlc/player-events.c. Native callbacks only
// touch atomics. All LibVLC interaction stays on the existing JS thread.
export const TRACKS_CHANGED = 1;
export const LENGTH_CHANGED = 2;
export const BUFFERING = 4;
type Handle = number | bigint;
type Runtime = { libraryPath: string; source: string; version?: string };
export type PlayerEvents = {
  open: (player: Handle) => Handle | null;
  read: (handle: Handle) => number;
  close: (handle: Handle) => void;
};

function hasBundledProbes(runtime: Runtime) {
  return (
    process.platform === 'darwin' &&
    runtime.source === 'bundled' &&
    runtime.version?.startsWith('3.') &&
    !process.env.LOOMTV_LIBVLC_PLUGIN_PATH
  );
}

export function loadPlayerEvents(koffi: KoffiRuntime, runtime: Runtime): PlayerEvents | undefined {
  if (!hasBundledProbes(runtime)) return;
  try {
    const library = koffi.load(path.join(path.dirname(runtime.libraryPath), 'loom_vlc_events.dylib'));
    const open = library.func('loom_events_open', 'void *', ['void *']);
    const read = library.func('loom_events_read', 'unsigned int', ['void *']);
    const close = library.func('loom_events_close', 'void', ['void *']);
    return {
      open: (player) => open(player) as Handle | null,
      read: (handle) => Number(read(handle)),
      close: (handle) => {
        close(handle);
      },
    };
  } catch {
    // Older runtimes keep the slower track discovery fallback.
    return;
  }
}

// Loading a plugin solely for diagnostics must not delay playback. Resolve
// these optional symbols only when the user opens the performance panel.
export function createOutputProbe(koffi: KoffiRuntime, runtime: Runtime) {
  if (!hasBundledProbes(runtime)) return;
  const directory = path.resolve(path.dirname(runtime.libraryPath), '..', 'plugins');
  const plugins = new Map<string, ReturnType<KoffiRuntime['load']> | null>();
  function counter(plugin: string, name: string, type = 'uint64_t', args: string[] = []) {
    try {
      // Resolve each library once even if an older build lacks some symbols.
      if (!plugins.has(plugin)) {
        plugins.set(plugin, null);
        plugins.set(plugin, koffi.load(path.join(directory, plugin)));
      }
      const read = plugins.get(plugin)?.func(name, type, args);
      if (!read) return undefined;
      return (...values: number[]) => Number(read(...values));
    } catch {
      return undefined;
    }
  }
  const decoder = counter('libvideotoolbox_plugin.dylib', 'loom_vlc_vt_decoder', 'unsigned int');
  const renderer = 'libcaopengllayer_plugin.dylib';
  const render = (name: string) => counter(renderer, name);
  const frames = render('loom_vlc_presented_frames');
  const direct = render('loom_vlc_direct_frames');
  const metal = render('loom_vlc_metal_frames');
  const metalLate = render('loom_vlc_metal_late');
  const fallback = counter(renderer, 'loom_vlc_fallback_count', 'uint64_t', ['unsigned int']);
  const elapsed = render('loom_vlc_total_render_us');
  const prepared = render('loom_vlc_total_prepare_us');
  const late = render('loom_vlc_late_frames');
  const surfaces = render('loom_vlc_surface_bytes');
  const deviceGpu = counter(renderer, 'loom_vlc_device_gpu_percent', 'int');
  const interval = render('loom_vlc_last_present_interval_us');
  const missed = render('loom_vlc_missed_surfaces');
  let baseline: { frames: number; elapsed: number; prepared?: number } | undefined;
  return (): LibVlcOutputMetrics => {
    const metrics: LibVlcOutputMetrics = {};
    const acceleration = decoder?.();
    if (acceleration) {
      metrics.decoder = 'VideoToolbox';
      if (acceleration !== 3) metrics.hardware = acceleration === 1;
    }
    const count = frames?.();
    // Other decoders can be used when VideoToolbox declines this format.
    // An inactive VT session alone is not evidence of software decoding.
    if (acceleration === 0 && count) metrics.decoder = 'VideoToolbox inactive';
    const total = elapsed?.();
    if (surfaces) metrics.surfaceBytes = surfaces();
    if (late) metrics.lateFrames = late();
    const utilization = deviceGpu?.();
    if (utilization !== undefined && utilization >= 0 && utilization <= 100) {
      metrics.deviceGpuPercent = utilization;
    }
    if (!count) baseline = undefined;
    if (count && total !== undefined) {
      const preparation = prepared?.();
      const prior = baseline && baseline.frames <= count && baseline.elapsed <= total &&
        (baseline.prepared ?? 0) <= (preparation ?? 0) ? baseline : undefined;
      const submitted = count - (prior?.frames ?? 0);
      if (submitted) {
        metrics.renderMs = (total - (prior?.elapsed ?? 0)) / (1000 * submitted);
        if (preparation !== undefined) {
          metrics.prepareMs = (preparation - (prior?.prepared ?? 0)) / (1000 * submitted);
        }
        const us = interval?.();
        if (us) metrics.frameIntervalMs = us / 1000;
      }
      baseline = { frames: count, elapsed: total, prepared: preparation };
    }
    if (count) {
      const directCount = direct?.();
      if (metal) metrics.metalFrames = metal();
      if (metalLate) metrics.metalLate = metalLate();
      let submitted = count;
      if (fallback) {
        let composed = 0;
        metrics.fallbacks = [];
        for (const [index, reason] of libVlcFallbackReasons.entries()) {
          const frames = fallback(index);
          if (frames > 0) {
            composed += frames;
            metrics.fallbacks.push({ reason, frames });
          }
        }
        // Direct and composited submissions are disjoint. Using their sum
        // prevents an intervening direct frame from hiding a lone fallback.
        if (directCount !== undefined) submitted = directCount + composed;
      }
      if (directCount !== undefined && submitted) metrics.directPercent = Math.min(100, 100 * directCount / submitted);
      metrics.missedFrames = missed?.();
    }
    return metrics;
  };
}

// Read-ahead is an input option, so only adapt on the next open. Do not
// restart a playing decoder to change its cache. Forget old stalls and never
// keep full media URLs, filenames or credentials in the process history.
const recentStalls = new Map<string, { expires: number; level: number }>();
export function playbackCache(file: string, remote: boolean, mounted: boolean, platform: NodeJS.Platform) {
  let key: string;
  if (remote) {
    try {
      key = new URL(file).origin;
    } catch {
      key = 'stream';
    }
  } else {
    const parts = file.replace(/\\/g, '/').split('/');
    key = mounted ? parts.slice(0, 3).join('/') : path.parse(file).root;
  }
  const recent = recentStalls.get(key);
  const level = recent && recent.expires > Date.now() ? recent.level : 0;
  const normal = !mounted && !remote && platform === 'darwin' && path.isAbsolute(file);
  // A second affected playback can use more read-ahead. Keep the cap low
  // for live streams and never raise it for repeated samples of one stall.
  const recovery = remote ? 2000 : mounted ? 1200 : 500;
  const milliseconds = level ? recovery * (level === 2 ? 1.5 : 1) : normal ? 150 : 0;
  return {
    option: milliseconds ? ':' + (remote ? 'network' : 'file') + '-caching=' + milliseconds : undefined,
    // Frame threading can queue more frames than the short local cache
    // covers. Limit only the software fallback on tested Apple Silicon.
    softwareThreads: normal && !level && process.arch === 'arm64' ? 4 : undefined,
    noteStall() {
      recentStalls.delete(key);
      if (recentStalls.size >= 32) {
        const oldest = recentStalls.keys().next();
        if (!oldest.done) recentStalls.delete(oldest.value);
      }
      recentStalls.set(key, { expires: Date.now() + 15 * 60_000, level: Math.min(2, level + 1) });
    },
  };
}

export function pollCadence(paused: boolean, eventDriven: boolean, remainingMs: number, speed: number, pausedMs = 0) {
  if (paused && pausedMs >= 5_000) return eventDriven ? 1500 : 500;
  if (paused) return eventDriven ? 750 : 250;
  if (remainingMs >= 0 && remainingMs < 1000 * speed) return 16;
  return speed > 1.5 ? 48 : 96;
}
