// Indices are part of the macOS renderer ABI (loom_vlc_fallback_count).
export const libVlcFallbackReasons = [
  'format', 'color', 'geometry', 'subtitle', 'backpressure', 'display', 'interlaced',
] as const;
export type LibVlcFallbackReason = (typeof libVlcFallbackReasons)[number];

// All native timing values are milliseconds. The output probe measures
// submission to the compositor. It cannot measure physical display latency.
export interface LibVlcOutputMetrics {
  decoder?: string;
  hardware?: boolean;
  prepareMs?: number;
  renderMs?: number;
  frameIntervalMs?: number;
  lateFrames?: number;
  surfaceBytes?: number;
  deviceGpuPercent?: number;
  missedFrames?: number;
  directPercent?: number;
  // Metal frames are a subset of the fallback reasons, not extra submissions.
  metalFrames?: number;
  metalLate?: number;
  fallbacks?: { reason: LibVlcFallbackReason; frames: number }[];
}

export interface LibVlcMetrics extends LibVlcOutputMetrics {
  version?: string;
  width?: number;
  height?: number;
  displayed?: number;
  lost?: number;
  decoded?: number;
  outputFps?: number;
  startupMs?: number;
  seekMs?: number;
  stalls: number;
  bufferingMs: number;
  mainCpuPercent?: number;
  mainRssBytes: number;
  gpuProcessRssBytes?: number;
}
