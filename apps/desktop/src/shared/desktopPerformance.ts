export type PerformanceAction = 'sample' | 'storage' | 'trim';
export type StorageGroup = 'artwork' | 'previews' | 'browser' | 'backups' | 'snapshots' | 'archives' | 'database';
export type StorageUsage = Record<StorageGroup, number | null>;
export type DesktopPerformance = {
  processes: { type: string; workingSetBytes: number; cpuPercent: number }[];
  catalogItems: number | null;
  probeBytes: number;
  scans: number;
  playback: boolean;
  encoders: number;
  queuedTools: number;
  storage?: StorageUsage;
};
