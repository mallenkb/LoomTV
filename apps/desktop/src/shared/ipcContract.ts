import type { PhotoLibraryApi, PhotoBrowseRequest } from './photoLibrary.ts';
import type { StremioServiceStatus, StremioTorrentPreparation } from './stremioService.ts';
import type { LibVlcAvailability, LibVlcPlaybackState, LibVlcStartResult } from '../lib/desktopApi';
import type { PlaybackCommand, PlaybackStartOptions, PlaybackViewport } from './playbackProtocol';
import type {
  MediaSessionCommand,
  MediaSessionDiagnostics,
  MediaSessionSnapshot,
} from './mediaControlProtocol.ts';
import type {
  ApiResult,
  LibraryFolderKind,
  LibraryIndexPayload,
  LibraryIndexUpdate,
  LibraryItemDetailsPayload,
  LibraryPayload,
  LibraryScanMode,
  LocalNetworkPairedDevice,
  LocalNetworkPeer,
  LocalNetworkStatus,
  LocalSegmentAnalysisStatus,
  IptvChannelPage,
  IptvGuide,
  IptvChannelRequest,
  IptvSourceInput,
  IptvSourcePatch,
  IptvSourceSummary,
  MpvAvailability,
  MpvCommand,
  MpvPlaybackState,
  MpvStartOptions,
  ManualMediaSegmentInput,
  ManagedMediaSegment,
  MediaSegmentRequest,
  MediaSegmentResponse,
  MediaSegmentType,
  MediaRenameApplyResult,
  MediaRenameBatch,
  MediaRenameRecord,
  LibraryCleanupBatch,
  LibraryImportSummary,
  LibraryOriginalPreview,
  LibraryOriginalResult,
  MediaRenamePreview,
  MediaRenameStatus,
  LibraryEpisodeUpdates,
  LibraryHealthReport,
  MetadataApiKeys,
  MetadataKeyTestResult,
  MetadataProviderRequest,
  OfficialArtworkResult,
  OfficialArtworkRefreshTarget,
  OfficialMetadataApplyTarget,
  OfficialMetadataCandidate,
  ActiveProfileState,
  PlaybackLogoResult,
  PlaybackTrackPreferences,
  ProfileListEntry,
  ProfileListKind,
  ProfilePreferences,
  ProfileRestrictions,
  ProfileCreateInput,
  ProfileSummary,
  ProfileTransferResult,
  ProfileUpdateInput,
  RemoteLibraryConnection,
  RemoteLibraryRequest,
  RemoteLibraryResponse,
  RemoteLibrarySessionState,
  StreamingProvider,
  RendererSession,
  SettingsPayload,
  SkipAnalysisRunScope,
  StoredProgress,
  StremioPluginCatalogRequest,
  StremioPluginCatalogResult,
  StremioPluginConfigurationState,
  StremioPluginAuditEntry,
  StremioPluginIpcResult,
  StremioPluginMetaRequest,
  StremioPluginMetaResult,
  StremioPluginReview,
  StremioPluginSummary,
  OfficialStremioAddon,
  StreamUrlOptions,
  StreamUrlResult,
  StremioStreamRequest,
  StremioStreamResult,
  StremioSubtitleListResult,
  TranscodeOptions,
  TranscodeSession,
  UnifiedDesktopServerState,
  UpdateState,
} from './desktopProtocol.ts';

type ImportedProgress = Record<string, number | { position?: number; duration?: number; updatedAt?: number }>;

export interface IpcContract {
  'media-libraries:roots': { args: [kind: import('./mediaLibraries.ts').MediaLibraryKind]; result: import('./mediaLibraries.ts').MediaLibraryRoot[] };
  'media-libraries:add': { args: [kind: import('./mediaLibraries.ts').MediaLibraryKind, folderPath?: string]; result: import('./mediaLibraries.ts').MediaLibraryRoot | null };
  'media-libraries:remove': { args: [kind: import('./mediaLibraries.ts').MediaLibraryKind, rootId: string]; result: void };
  'media-libraries:scan': { args: [kind: import('./mediaLibraries.ts').MediaLibraryKind, rootId: string]; result: void };
  'media-libraries:cancel': { args: [kind: import('./mediaLibraries.ts').MediaLibraryKind, rootId: string]; result: void };
  'media-libraries:browse': { args: [kind: import('./mediaLibraries.ts').MediaLibraryKind, request: { query?: string; offset?: number; rootId?: string; inProgress?: boolean }]; result: import('./mediaLibraries.ts').MediaLibraryPage };
  'media-libraries:open': { args: [kind: import('./mediaLibraries.ts').MediaLibraryKind, id: string]; result: string };
  'media-libraries:publication': { args: [kind: import('./mediaLibraries.ts').MediaLibraryKind, id: string]; result: { entries: Array<{ name: string; url: string }> } };
  'media-libraries:progress': { args: [kind: import('./mediaLibraries.ts').MediaLibraryKind, id: string, position: number, completed: boolean]; result: void };
  'photos:roots': { args: []; result: Awaited<ReturnType<PhotoLibraryApi['roots']>> };
  'photos:add': { args: [folderPath?: string]; result: Awaited<ReturnType<PhotoLibraryApi['add']>> };
  'photos:remove': { args: [rootId: string]; result: void };
  'photos:scan': { args: [rootId: string]; result: void };
  'photos:cancel': { args: [rootId: string]; result: void };
  'photos:browse': { args: [request: PhotoBrowseRequest]; result: Awaited<ReturnType<PhotoLibraryApi['browse']>> };
  'photos:read': { args: [photoId: string]; result: string };
  'libvlc:diagnostics': { args: [sessionId: string]; result: import('./libvlcDiagnostics').LibVlcMetrics | null };
  'libvlc:availability': { args: []; result: LibVlcAvailability };
  'libvlc:refresh-availability': { args: []; result: LibVlcAvailability };
  'libvlc:start': { args: [filePath: string, options?: PlaybackStartOptions]; result: LibVlcStartResult };
  'libvlc:command': { args: [sessionId: string, command: PlaybackCommand]; result: boolean };
  'libvlc:stop': { args: [sessionId: string]; result: boolean };
  'libvlc:sync-surface': { args: []; result: boolean };
  'libvlc:set-fullscreen-transition': { args: [transitioning: boolean, waitForFinalViewport?: boolean]; result: boolean };
  'libvlc:set-viewport': { args: [viewport: PlaybackViewport]; result: boolean };
  'window:set-chrome-visible': { args: [visible: boolean]; result: boolean };
  'window:set-playback-aspect': { args: [sessionId: string, ratio: number | null]; result: boolean };
  'artwork:apply-official': { args: [mediaId: string, candidate: OfficialMetadataCandidate, target?: OfficialMetadataApplyTarget]; result: OfficialArtworkResult };
  'artwork:get': { args: [mediaId: string]; result: Record<string, string> };
  'artwork:import': { args: [entries: Record<string, Record<string, string>>]; result: boolean };
  'artwork:official-candidates': { args: [mediaId: string]; result: OfficialMetadataCandidate[] };
  'artwork:playback-logo': { args: [mediaId: string]; result: PlaybackLogoResult };
  'artwork:refresh-official': { args: [mediaId: string, target?: OfficialArtworkRefreshTarget]; result: OfficialArtworkResult };
  'artwork:save': { args: [mediaId: string, target: string, dataUrl: string]; result: Record<string, string> };
  'database:backup': { args: []; result: { ok: boolean; path?: string; error?: string } };
  'database:clear': { args: []; result: LibraryIndexPayload };
  'library:add-folder': { args: [kind?: LibraryFolderKind]; result: LibraryIndexPayload | null };
  'library:add-folder-path': { args: [kind: LibraryFolderKind, folderPath: string, mode?: 'register-only']; result: LibraryIndexPayload };
  'library:get': { args: []; result: LibraryPayload };
  'diagnostics:performance': {
    args: [action: import('./desktopPerformance').PerformanceAction];
    result: import('./desktopPerformance').DesktopPerformance;
  };
  'library:get-index': { args: []; result: LibraryIndexPayload };
  'library:get-index-if-changed': { args: [knownFingerprint?: string]; result: LibraryIndexUpdate };
  'library:get-item': { args: [mediaId: string]; result: LibraryItemDetailsPayload | null };
  'startup:library-render': { args: [timestamp: number]; result: boolean };
  'startup:painted': { args: []; result: void };
  'startup:begin-reveal': { args: []; result: boolean };
  'startup:complete-reveal': { args: []; result: void };
  'library:pick-folder': { args: [currentPath?: string]; result: string | null };
  'library:remove-folder': { args: [folderPath: string]; result: LibraryIndexPayload };
  'library:update-folder': { args: [folderPath: string, nextFolderPath: string, kind: LibraryFolderKind]; result: LibraryIndexPayload };
  'library:request-sync': { args: []; result: void };
  'library:scan': { args: [options?: { force?: boolean; mode?: LibraryScanMode }]; result: LibraryIndexPayload };
  'library:imports': { args: [offset?: number]; result: LibraryImportSummary[] };
  'library:original-preview': { args: [importId: string]; result: LibraryOriginalPreview };
  'library:original-restore': { args: [importId: string]; result: LibraryOriginalResult };
  'library:rename-preview': { args: [importId?: string]; result: MediaRenamePreview };
  'library:rename-apply': { args: [entryIds: string[], importId?: string]; result: MediaRenameApplyResult };
  'library:rename-history': { args: [offset?: number]; result: MediaRenameBatch[] };
  'library:rename-record': { args: [batchId: string]; result: MediaRenameRecord | null };
  'library:original-file-name': { args: [filePath: string]; result: string | null };
  'library:maintenance': { args: [request: import('./maintenance').MaintenanceRequest]; result: import('./maintenance').MaintenanceReport };
  'library:cleanup-history': { args: [offset?:number,search?:string]; result: LibraryCleanupBatch[] };
  'library:cleanup-restore': { args: [batchId: string, index?: number]; result: { restored: number; skipped: number } };
  'library:rename-undo': { args: [batchId: string]; result: MediaRenameBatch[] };
  'library:rename-status': { args: []; result: MediaRenameStatus };
  'library:episode-updates': { args: []; result: LibraryEpisodeUpdates };
  'library:health': { args: []; result: LibraryHealthReport };
  'iptv:list-sources': { args: []; result: IptvSourceSummary[] };
  'iptv:add-source': { args: [input: IptvSourceInput]; result: IptvSourceSummary[] };
  'iptv:update-source': { args: [sourceId: string, patch: IptvSourcePatch]; result: IptvSourceSummary[] };
  'iptv:remove-source': { args: [sourceId: string]; result: IptvSourceSummary[] };
  'iptv:refresh-source': { args: [sourceId: string]; result: IptvSourceSummary[] };
  'iptv:set-page-active': { args: [active: boolean]; result: void };
  'iptv:list-channels': { args: [request: IptvChannelRequest]; result: IptvChannelPage };
  'iptv:guide': { args: [references: string[], fromMs: number, toMs: number]; result: IptvGuide };
  'iptv:explain-channel': { args: [reference: string]; result: string | null };
  'iptv:set-favorite': { args: [sourceId: string, channelId: string, favorite: boolean]; result: void };
  'media:ffmpeg-available': { args: []; result: { available: boolean; path: string | null } };
  'media:get-server-port': { args: []; result: number };
  'media:get-stream-url': { args: [filePath: string, options?: StreamUrlOptions]; result: StreamUrlResult };
  'media:get-subtitle-url': { args: [filePath: string, streamOrdinal?: number]; result: { url: string } };
  'media:get-thumbnail': { args: [filePath: string, time?: string, seekPreview?: boolean]; result: { url: string } };
  'media:prepare-next': { args: [filePath: string]; result: void };
  'media:probe': { args: [filePath: string]; result: ApiResult<unknown> };
  'media:start-transcode': { args: [filePath: string, options?: TranscodeOptions]; result: ApiResult<TranscodeSession> };
  'media:stop-transcode': { args: [sessionId: string]; result: ApiResult<boolean> };
  'metadata:test-keys': { args: [keys: MetadataApiKeys]; result: MetadataKeyTestResult[] };
  'metadata:refresh-incomplete': { args: [mediaId: string]; result: boolean };
  'metadata:provider-request': { args: [request: MetadataProviderRequest]; result: unknown };
  'metadata:streaming-providers': { args: [mediaId: string]; result: StreamingProvider[] };
  'mpv:availability': { args: []; result: MpvAvailability };
  'mpv:refresh-availability': { args: []; result: MpvAvailability };
  'mpv:start': { args: [filePath: string, options?: MpvStartOptions]; result: { ok: boolean; sessionId?: string; surface?: 'composited-window' | 'external-window'; error?: string } };
  'mpv:command': { args: [sessionId: string, command: MpvCommand]; result: boolean };
  'mpv:stop': { args: [sessionId: string]; result: boolean };
  'network:discover-peers': { args: [timeoutMs?: number]; result: LocalNetworkPeer[] };
  'network:remote-connect': { args: [baseUrl: string, code: string, certFingerprint?: string]; result: RemoteLibraryConnection };
  'network:remote-disconnect': { args: [revoke?: boolean]; result: boolean };
  'network:remote-request': { args: [pathname: string, request?: RemoteLibraryRequest]; result: RemoteLibraryResponse };
  'network:remote-session': { args: []; result: RemoteLibrarySessionState };
  'network:revoke-paired-device': { args: [deviceId: string]; result: LocalNetworkPairedDevice[] };
  'network:status': { args: []; result: LocalNetworkStatus };
  'playback-track-preferences:get': { args: [scope?: string]; result: PlaybackTrackPreferences | Record<string, PlaybackTrackPreferences> };
  'playback-track-preferences:save': { args: [scope: string, preferences: PlaybackTrackPreferences, expectedProfileId?: string]; result: PlaybackTrackPreferences };
  'media-control:publish': { args: [snapshot: MediaSessionSnapshot]; result: MediaSessionDiagnostics };
  'media-control:release': { args: []; result: boolean };
  'playback:activity': { args: [key: string, active: boolean, label?: string]; result: boolean };
  'playback:analysis:season': { args: [mediaId: string, season: number]; result: MediaSegmentResponse };
  'playback:analysis:status': { args: []; result: LocalSegmentAnalysisStatus };
  'playback:analysis:run': { args: [scope?: SkipAnalysisRunScope]; result: { queued: number } };
  'playback:analysis:cancel': { args: [request?: { jobKey?: string; kind?: 'manual' }]; result: { cancelled: number } };
  'playback:analysis:pause': { args: []; result: boolean };
  'playback:analysis:resume': { args: []; result: boolean };
  'playback:analysis:cleanup': { args: []; result: { queued: number } };
  'playback:analysis:rebuild': { args: []; result: { removed: number; queued: number } };
  'playback:segments:delete-manual': { args: [input: MediaSegmentRequest & { candidateId?: string; type: MediaSegmentType }]; result: MediaSegmentResponse };
  'playback:segments:get': { args: [request: MediaSegmentRequest]; result: MediaSegmentResponse };
  'playback:segments:save-manual': { args: [input: ManualMediaSegmentInput]; result: MediaSegmentResponse };
  'playback:segments:undo-manual': { args: [input: MediaSegmentRequest & { candidateId?: string; type: MediaSegmentType }]; result: MediaSegmentResponse };
  'playback:segments:manage-list': { args: [request?: Partial<MediaSegmentRequest>]; result: ManagedMediaSegment[] };
  'playback:segments:manage-update': { args: [candidateId: string, patch: { status?: 'active' | 'review' | 'rejected'; type?: MediaSegmentType }]; result: boolean };
  'playback:segments:manage-erase': { args: [request: MediaSegmentRequest]; result: { removed: number } };
  'profiles:create': { args: [input: ProfileCreateInput]; result: ProfileSummary[] };
  'profiles:delete': { args: [profileId: string]; result: ProfileSummary[] };
  'profiles:export': { args: [profileId: string]; result: ProfileTransferResult };
  'profiles:get-active': { args: []; result: ActiveProfileState };
  'profiles:lock': { args: []; result: ActiveProfileState };
  'profiles:list': { args: []; result: ProfileSummary[] };
  'profiles:choose-avatar': { args: []; result: string | null };
  'profiles:import': { args: []; result: ProfileTransferResult };
  'profiles:pin': { args: [profileId: string, pin: string | null]; result: ProfileSummary };
  'profiles:reorder': { args: [profileIds: string[]]; result: ProfileSummary[] };
  'profiles:reset-owner': { args: [confirmation: string]; result: ProfileSummary };
  'profiles:select': { args: [profileId: string, pin?: string]; result: ProfileSummary };
  'profiles:select-guest': { args: []; result: ProfileSummary };
  'profiles:set-auto-sign-in': { args: [enabled: boolean]; result: ActiveProfileState };
  'profiles:update': { args: [profileId: string, patch: ProfileUpdateInput]; result: ProfileSummary[] };
  'profile-preferences:get': { args: []; result: ProfilePreferences };
  'profile-preferences:save': { args: [patch: ProfilePreferences, expectedProfileId?: string]; result: ProfilePreferences };
  'profile-restrictions:get': { args: [profileId: string]; result: ProfileRestrictions };
  'profile-restrictions:save': { args: [profileId: string, restrictions: Omit<ProfileRestrictions, 'revision'>]; result: ProfileRestrictions };
  'profile-lists:get': { args: [kind?: ProfileListKind]; result: ProfileListEntry[] };
  'profile-lists:set': { args: [mediaId: string, kind: ProfileListKind, present: boolean, expectedProfileId?: string]; result: ProfileListEntry[] };
  'progress:get': { args: [filePath?: string]; result: Record<string, StoredProgress> | StoredProgress | null };
  'progress:import': { args: [progress: ImportedProgress, expectedProfileId?: string]; result: boolean };
  'progress:save': { args: [filePath: string, position: number, duration: number, expectedProfileId?: string]; result: StoredProgress };
  'renderer:session': { args: []; result: RendererSession };
  'plugins:stremio:list': { args: []; result: StremioPluginIpcResult<StremioPluginSummary[]> };
  'plugins:stremio:available': { args: []; result: StremioPluginIpcResult<StremioPluginSummary[]> };
  'plugins:stremio:official': { args: []; result: StremioPluginIpcResult<OfficialStremioAddon[]> };
  'plugins:stremio:review-official': { args: [officialId: OfficialStremioAddon['id']]; result: StremioPluginIpcResult<StremioPluginReview> };
  'plugins:stremio:review-url': { args: [manifestUrl: string, expectedAddonId?: string]; result: StremioPluginIpcResult<StremioPluginReview> };
  'plugins:stremio:configure': { args: [addonId: string, revision: string]; result: StremioPluginIpcResult<boolean> };
  'plugins:stremio:edit-url': { args: [addonId: string, revision: string]; result: StremioPluginIpcResult<string> };
  'plugins:stremio:cancel-streams': { args: [requestId: string]; result: StremioPluginIpcResult<boolean> };
  'plugins:stremio:source-action': { args: [reference: string, action: 'copy-stream' | 'copy-magnet' | 'download', title: string]; result: StremioPluginIpcResult<boolean> };
  'plugins:stremio:validate-playback': { args: [reference: string]; result: StremioPluginIpcResult<boolean> };
  'plugins:stremio:service-status': { args: []; result: StremioPluginIpcResult<StremioServiceStatus> };
  'plugins:stremio:prepare-torrent': { args: [reference: string, requestId: string]; result: StremioPluginIpcResult<StremioTorrentPreparation> };
  'plugins:stremio:select-torrent': { args: [reference: string, index: number]; result: StremioPluginIpcResult<string> };
  'plugins:stremio:review-installed': { args: [addonId: string]; result: StremioPluginIpcResult<StremioPluginReview> };
  'plugins:stremio:approve': { args: [addonId: string, reviewToken: string]; result: StremioPluginIpcResult<StremioPluginSummary> };
  'plugins:stremio:disable': { args: [addonId: string]; result: StremioPluginIpcResult<StremioPluginSummary> };
  'plugins:stremio:remove': { args: [addonId: string]; result: StremioPluginIpcResult<boolean> };
  'plugins:stremio:profile-access': { args: [profileId: string]; result: StremioPluginIpcResult<string[]> };
  'plugins:stremio:set-profile-access': { args: [profileId: string, addonId: string, enabled: boolean]; result: StremioPluginIpcResult<boolean> };
  'plugins:stremio:catalog': { args: [addonId: string, request: StremioPluginCatalogRequest]; result: StremioPluginIpcResult<StremioPluginCatalogResult> };
  'plugins:stremio:meta': { args: [addonId: string, request: StremioPluginMetaRequest]; result: StremioPluginIpcResult<StremioPluginMetaResult> };
  'plugins:stremio:meta-item': { args: [request: StremioPluginMetaRequest]; result: StremioPluginIpcResult<StremioPluginMetaResult> };
  'plugins:stremio:stop-playback': { args: [reference: string]; result: boolean };
  'plugins:stremio:streams': { args: [addonId: string, request: StremioStreamRequest, requestId?: string]; result: StremioPluginIpcResult<StremioStreamResult> };
  'plugins:stremio:subtitles': { args: [addonId: string, request: StremioStreamRequest]; result: StremioPluginIpcResult<StremioSubtitleListResult> };
  'plugins:stremio:subtitle-download': { args: [token: string]; result: StremioPluginIpcResult<{ text: string }> };
  'plugins:stremio:item-key': { args: [type: 'movie' | 'series', providerId: string]; result: StremioPluginIpcResult<string> };
  'plugins:stremio:configuration': { args: [addonId: string]; result: StremioPluginIpcResult<StremioPluginConfigurationState> };
  'plugins:stremio:save-configuration': { args: [addonId: string, values: Record<string, unknown>]; result: StremioPluginIpcResult<StremioPluginConfigurationState> };
  'plugins:stremio:audit': { args: [addonId: string, limit?: number]; result: StremioPluginIpcResult<readonly StremioPluginAuditEntry[]> };
  'settings:get': { args: []; result: SettingsPayload };
  'settings:save': { args: [settings: SettingsPayload]; result: boolean };
  'server:unified-state': { args: []; result: UnifiedDesktopServerState };
  'server:configure-owner': { args: [input: { name: string; password: string }]; result: UnifiedDesktopServerState };
  'server:open-admin': { args: []; result: boolean };
  'shell:open-external': { args: [url: string]; result: void };
  'shell:open-folder-path': { args: [filePath: string]; result: boolean };
  'updates:check': { args: []; result: UpdateState };
  'updates:get-state': { args: []; result: UpdateState };
  'updates:install': { args: []; result: UpdateState };
}

export type IpcInvokeChannel = keyof IpcContract;

export interface IpcEventContract {
  'plugins:stremio:playback-revoked': { args: [reference: string] };
  'libvlc:state': { args: [state: LibVlcPlaybackState] };
  'playback:sleep-timer-reset': { args: [] };
  'media-control:command': { args: [command: MediaSessionCommand, handledInMain: boolean] };
  'library:scan-progress': { args: [progress: import('./desktopProtocol.ts').LibraryScanProgress] };
  'profile:active-changed': { args: [state: ActiveProfileState] };
  'profiles:changed': { args: [event: import('./desktopProtocol.ts').ProfilesChangedEvent] };
  'updates:state': { args: [state: UpdateState] };
  'mpv:state': { args: [state: MpvPlaybackState] };
  /** Main requests unused UI cache cleanup after playback starts or during inactivity. */
  'app:trim-memory': { args: [reason: import('../main/idleMemoryTrim.ts').IdleTrimReason] };
  'library:catalog-changed': {args:[]};
  'library:files-organized': { args: [result: { renamed: number }] };
  'library:episode-updates-changed': { args: [] };
}

export type IpcEventChannel = keyof IpcEventContract;
