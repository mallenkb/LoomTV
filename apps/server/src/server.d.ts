import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RuntimePaths } from '@loom-media-server/runtime-paths';

export type CanonicalDeploymentMode = 'standalone' | 'desktop-hosted';

export interface CanonicalCompatibilityContext {
  adminService: unknown;
  clientState: unknown;
  mediaService: unknown;
  pairingService: unknown;
  remotePolicy: unknown;
  persistence: unknown;
  deploymentMode: CanonicalDeploymentMode;
}

export type CanonicalCompatibilityHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  context: CanonicalCompatibilityContext,
) => boolean | Promise<boolean>;

export type OpenCanonicalDatabase = (filename: string, readOnly?: boolean) => import('node:sqlite').DatabaseSync;
export interface FileOrganizationPreview {
  mayRemoveEmptyFolders?: boolean;
  entries: { id: string; title: string; label: string; kind?: 'file' | 'folder'; from: string; to: string; sidecarCount: number; sidecars: { from: string; to: string }[]; verification?: string; verificationNote?: string }[];
  skipped: { title: string; file: string; reason: string }[];
  imports: { id: string; title: string; removed: boolean }[];
  batches: { id: string; title: string; undone: boolean; operations: number }[];
  moreBatches?: boolean;
  moreImports?: boolean;
  totalEntries: number;
  totalSkipped: number;
}

export interface OriginalImportPreview {
  id: string;
  revision: string;
  canApply: boolean;
  title: string;
  entries: { from: string; to: string; role: string }[];
  recordedFiles?: { current: string; original: string; role: string }[];
  issues: { file: string; reason: string }[];
  alreadyOriginal: number;
  heldEntries: number;
  totalEntries: number;
}

export interface FileOrganizationHooks {
  canPreview(profileId: string): boolean;
  preview(reviewScope: string): FileOrganizationPreview;
  history?(kind: 'imports' | 'batches', offset: number): Partial<Pick<FileOrganizationPreview, 'imports' | 'moreImports' | 'batches' | 'moreBatches'>>;
  original(id: string, reviewScope: string): OriginalImportPreview | null;
  batch(id: string, reviewScope: string): OriginalImportPreview | null;
  execute(profileId: string, command: FileOrganizationCommand, reviewScope: string): Promise<{ message: string }>;
}

export type FileOrganizationCommand = { operation: 'apply'; ids: string[] }
  | { operation: 'restore' | 'undo'; id: string; revision: string };

export interface DesktopMediaSourcesHooks {
  summary(profileId: string): {
    appearance: { mode?: string; color?: string; homeStyle?: string; sidebarOrder?: string[]; hiddenSidebarItems?: string[] };
    addons: Array<{ id: string; label: string; version: string; capabilities: string[]; catalogs: Array<{ id: string; kind: string; label: string }> }>;
    liveSources: Array<{ id: string; name: string; channelCount: number }>;
  };
  channels(profileId: string, sourceId: string, offset: number): {
    sourceId: string;
    total: number;
    offset: number;
    channels: Array<{ id: string; name: string; group: string; favorite: boolean }>;
    programmes: Record<string, Array<{ title: string; start: number; end: number }>>;
  };
}

export interface CanonicalRuntimeOptions {
  openDatabase?: OpenCanonicalDatabase;
  host: string;
  port: number;
  paths: RuntimePaths;
  version: string;
  deploymentMode?: CanonicalDeploymentMode;
  ffmpegPath?: string;
  ffprobePath?: string;
  requireSecureTransport?: boolean;
  /** Ask headless first-run clients for a generated claim secret. */
  requireBootstrapSecret?: boolean;
  developmentAllowInsecureNonLoopback?: boolean;
  trustedProxies?: string | string[];
  tls?: { cert: string; key: string };
  /** SHA-256 leaf-certificate fingerprint advertised when TLS terminates at a trusted proxy. */
  certificateFingerprint?: string;
  adminHtmlPath?: string;
  adminIconsPath?: string;
  webAppHtmlPath?: string;
  setupHtmlPath?: string;
  /** Per-run secret that authorizes first-owner creation from the desktop's own window. */
  desktopSetupToken?: string;
  /**
   * Per-run secret a desktop-hosted server accepts from loopback in exchange
   * for an expiring owner session, so another local app of the same OS user
   * can open the library without the account password.
   */
  desktopHandoffToken?: string;
  /** The profile the desktop app has open. A handoff session starts on it when it has no PIN. */
  desktopActiveProfileId?: () => string | null;
  /** Native folder picker, offered only to a trusted desktop setup request. */
  pickFolder?: () => Promise<string | null> | string | null;
  fileOrganization?: FileOrganizationHooks;
  desktopMediaSources?: DesktopMediaSourcesHooks;
  desktopSkipMarkers?: (item: { id: string; kind: string; path: string; seriesId?: string; seasonNumber?: number; episodeNumber?: number }) => Promise<import('./server-admin-types.js').SkipMarker[]>;
  /** Optional bridge used by the desktop host to keep its existing renderer data in sync. */
  setupHooks?: {
    ownerCreated?: (input: { name: string; adminToken: string; expiresAt: number }) => Promise<void> | void;
    testMetadata?: (input: { provider: string; apiKey: string }) => Promise<{ ok: boolean; code?: string; message?: string }> | { ok: boolean; code?: string; message?: string };
    saveMetadata?: (input: { keys: Record<string, string>; skipped: boolean }) => Promise<void> | void;
    complete?: (input: {
      roots: Array<{ id: string; path: string; kind: 'movies' | 'tvShows' | 'anime' | 'others'; state?: string }>;
      ownerName: string;
      serverName: string;
      language: string;
    }) => Promise<void> | void;
  };
  compatibilityHandler?: CanonicalCompatibilityHandler;
  authorizeLegacyPairing?: (request: {
    code: string;
    deviceName: string;
    address: string;
    requestId: string;
  }) => boolean | { accountId?: string; permissions?: string[] } | Promise<boolean | { accountId?: string; permissions?: string[] }>;
  transcoder?: ReturnType<typeof import('./transcoder.js').createHeadlessTranscoder>;
  bootstrapSecurity?: ReturnType<typeof import('./secure-bootstrap.js').createBootstrapSecurity>;
  bootstrapSecret?: string;
  bootstrapSecretFile?: string;
  onBootstrapSecretGenerated?: (input: { secret: string; file: string }) => void;
  onBootstrapWarning?: (message: string, error: unknown) => void;
  clock?: (() => number) | {
    now?: () => number;
    setTimeout?: typeof setTimeout;
    clearTimeout?: typeof clearTimeout;
    setInterval?: typeof setInterval;
    clearInterval?: typeof clearInterval;
  };
  playbackSessionRegistry?: ReturnType<typeof import('./playback-session-registry.js').createPlaybackSessionRegistry>;
  playbackSessionOptions?: Parameters<typeof import('./playback-session-registry.js').createPlaybackSessionRegistry>[0];
  transcodeAdmission?: ReturnType<typeof import('./transcode-admission.js').createTranscodeAdmission>;
  transcodeAdmissionOptions?: Parameters<typeof import('./transcode-admission.js').createTranscodeAdmission>[0];
  cacheQuotaOptions?: Parameters<typeof import('./transcode-cache-quota.js').createTranscodeCacheQuota>[0];
  transcodeQuotaOptions?: Parameters<typeof import('./transcode-cache-quota.js').createTranscodeCacheQuota>[0];
  cacheFileSystem?: NonNullable<Parameters<typeof import('./transcode-cache-quota.js').createTranscodeCacheQuota>[0]>['fileSystem'];
  spawnProcess?: typeof import('node:child_process').spawn;
  shutdownTimeoutMs?: number;
  termGraceMs?: number;
}

export interface CanonicalVideoServer {
  address(): { host: string; port: number };
  start(): Promise<{ host: string; port: number }>;
  /** In-process native access only; unavailable to standalone hosts or HTTP callers. */
  createDesktopOwnerSession(): Promise<{ adminToken: string; expiresAt: number }>;
  nativeOwnerPasswordPending(): boolean;
  configureNativeOwner(input: {name: string; password: string}): Promise<void>;
  stop(): Promise<void>;
}

export function createCanonicalVideoServer(options: CanonicalRuntimeOptions): CanonicalVideoServer;
export function readServerVersion(packageRoot: string): Promise<string>;
export function isCanonicalSetupRequired(dataDir: string, openDatabase?: OpenCanonicalDatabase): Promise<boolean>;
