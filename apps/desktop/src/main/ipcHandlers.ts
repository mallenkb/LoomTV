import { maintenanceRequest } from '../shared/maintenance.ts';
import type { PhotoLibraryApi } from '../shared/photoLibrary.ts';
import { parseAddonPlaybackReference } from '../shared/addonPlaybackReference.ts';
import type { AddonPlaybackLease } from './stremioPlayback.ts';
import type { StremioServiceStatus, StremioTorrentPreparation } from '../shared/stremioService.ts';
import { BrowserWindow, clipboard, ipcMain, shell } from 'electron';
import { setPlaybackWindowAspect } from './playbackWindow';
import type { DownloadItem, IpcMainInvokeEvent, OpenDialogOptions, OpenDialogReturnValue, WebContents } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLibraryFolderMutations } from './libraryFolderMutations';
import { addLocalAccessToken } from './serverSecurity';
import { publishMediaSessionSnapshot, releaseMediaSession } from './systemMediaKeys.ts';
import { appendStreamOptionParams } from './transcodeFilters.ts';
import { getMimeType } from './mimeTypes';
import type { ApiResult, ProbeResult, TranscodeOptions, TranscodeSession } from './mediaTypes';
import type { MetadataKeyTestResult } from './metadataKeys';
import type { BrowserPlaybackPlan } from './transcodeDecision';
import type { ManualMediaSegmentInput, MediaSegmentRequest, MediaSegmentResponse } from './skipSegments/types';
import type { IpcInvokeChannel } from '../shared/ipcChannels';
import type { IpcContract } from '../shared/ipcContract';
import type {
  OfficialStremioAddon,
  MetadataProviderRequest,
  StremioPluginCatalogRequest,
  StremioPluginCatalogResult,
  StremioPluginConfigurationState,
  StremioPluginAuditEntry,
  StremioPluginIpcResult,
  StremioPluginMetaRequest,
  StremioPluginMetaResult,
  StremioPluginReview,
  StremioPluginSummary,
  StremioStreamRequest,
  StremioStreamResult,
  StremioSubtitleListResult,
  StoredProgress,
} from '../shared/desktopProtocol.ts';
import type { TranscodeCapabilities } from '@loom-media-server/transcode-capabilities';
import { buildNetworkStatus, ffmpegAvailability } from './ipcHandlerPolicy.ts';
import { rendererSettingsPatchSchema, sanitizeRendererSettingsPatch } from './rendererSettings.ts';
import { serializeStremioPluginError } from './stremioPluginWire.ts';
import {
  commandLibMpvPlayback,
  libMpvAvailability,
  setLibMpvPlaybackFullscreenTransition,
  setLibMpvPlaybackViewport,
  startLibMpvPlayback,
  stopLibMpvPlayback,
  syncLibMpvPlaybackSurface,
} from './libmpvPlayback.ts';
import {
  commandLibVlcPlayback,
  libVlcAvailability,
  refreshLibVlcAvailability,
  startLibVlcPlayback,
  setLibVlcPlaybackFullscreenTransition,
  stopLibVlcPlayback,
  setLibVlcPlaybackViewport,
  syncLibVlcPlaybackSurface,
} from './libvlcPlayback.ts';
import { readLibVlcDiagnostics } from './libvlcDiagnostics.ts';
import { z } from 'zod';
import { lanProviderRatingsSchema } from '@loom-media-server/lan-protocol';
import { playbackStartOptionsSchema, playbackCommandSchema, playbackTimeSchema, externalBrowserUrl, authorizeFolderReveal, boundedIpcRecord } from './ipcPlaybackValidation.ts';
import { parseIpcArguments, startupLibraryRenderArgsSchema } from './ipcValidation.ts';
import { recordFirstLibraryRender } from './startupTiming.ts';
import { beginStartupReveal, completeStartupReveal, markStartupPainted } from './startupReveal.ts';
import { metadataProviderRequestSchema } from './metadataProviderGateway.ts';
import { parseIptvPlaybackReference } from '../shared/iptvPlayback.ts';
import { isTrustedVideoPageUrl, parseExternalPlaybackReference } from '../shared/externalPlayback.ts';

const finiteNumber = z.number().finite();
const nonEmptyString = z.string().max(8192).trim().min(1).max(8192);
const MAX_RENDERER_PLAYBACK_LEASES_PER_OWNER = 16;
const playbackActivityKeySchema = z.string().trim().min(1).max(200);
const mediaSessionSnapshotSchema = z.object({
  sessionId: z.string().max(200),
  state: z.enum(['playing', 'paused', 'stopped']),
  positionSeconds: playbackTimeSchema,
  durationSeconds: playbackTimeSchema,
  rate: finiteNumber.min(0.25).max(3),
  supportedCommands: z.array(z.enum([
    'play',
    'pause',
    'toggle',
    'stop',
    'seekRelative',
    'seekAbsolute',
    'previousItem',
    'nextItem',
    'setRate',
  ])).max(16),
  skipForwardSeconds: finiteNumber.positive(),
  skipBackSeconds: finiteNumber.positive(),
  rewindOnResumeSeconds: finiteNumber.int().min(0).max(30).optional(),
  title: z.string().max(400),
  seriesTitle: z.string().max(400).optional(),
  season: finiteNumber.nonnegative().optional(),
  episode: finiteNumber.nonnegative().optional(),
  queueIndex: finiteNumber.nonnegative(),
  queueCount: finiteNumber.nonnegative(),
  engine: z.enum(['libvlc', 'mpv', 'chromium']),
  engineSessionId: z.string().max(200).optional(),
  artworkUrl: z.string().max(2048).optional(),
});
const playbackViewportSchema = z.object({
  x: finiteNumber.min(-10_000).max(100_000),
  y: finiteNumber.min(-10_000).max(100_000),
  width: finiteNumber.positive().max(100_000),
  height: finiteNumber.positive().max(100_000),
  controlBackdrops: z.array(z.object({
    x: finiteNumber.min(-10_000).max(100_000),
    y: finiteNumber.min(-10_000).max(100_000),
    width: finiteNumber.positive().max(100_000),
    height: finiteNumber.positive().max(100_000),
    cornerRadius: finiteNumber.min(0).max(1000),
  })).max(64).optional(),
  subtitleBlur: z.object({
    radius: finiteNumber.min(0).max(24),
    cornerRadius: finiteNumber.min(0).max(12),
    lines: z.array(z.object({
      x: finiteNumber.min(-100_000).max(100_000),
      y: finiteNumber.min(-100_000).max(100_000),
      width: finiteNumber.positive().max(100_000),
      height: finiteNumber.positive().max(100_000),
    })).min(1).max(32),
  }).nullable().optional(),
});
const mpvStartOptionsSchema = playbackStartOptionsSchema.omit({ nativeSubtitles: true });
const libraryScanOptionsSchema = z.object({
  force: z.boolean().optional(),
  mode: z.enum(['quick', 'metadata', 'full']).optional(),
});
const libraryFolderKindSchema = z.enum(['movies', 'tvShows', 'anime', 'others']);
const metadataKeysSchema = boundedIpcRecord(z.string().max(8192), 64, 65_536);
const remoteLibraryRequestSchema = z.object({
  method: z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']).optional(),
  headers: boundedIpcRecord(z.string().max(8192), 128, 65_536).optional(),
  body: z.string().max(2_000_000).optional(),
});
const profileCreateSchema = z.object({
  name: z.string().max(8192),
  avatarKey: z.string().max(8192).optional(),
  colorKey: z.string().max(8192).optional(),
  type: z.enum(['standard', 'kid']).optional(),
});
const profileUpdateSchema = profileCreateSchema.partial();
const profilePreferencesSchema = z.object({
  appThemeMode: z.enum(['dark', 'light']).optional(),
  appThemeColor: z.enum(['orange', 'yellow', 'red', 'blue', 'twitch']).optional(),
  appDarkTheme: z.literal('black').optional(),
  appLoaderStyle: z.enum(['play-mark', 'logo-mark', 'horizontal-logo']).optional(),
  appHomeStyle: z.enum(['default', 'modern']).optional(),
  appPlayerControlStyle: z.enum(['default', 'pill']).optional(),
  appModernHeroMode: z.enum(['continue-watching', 'featured']).optional(),
  showProviderRatingBadges: z.boolean().optional(),
  sidebarNavOrder: z.array(z.string().max(8192)).max(1024).optional(),
  hiddenSidebarItems: z.array(z.string().max(8192)).max(256).optional(),
  autoplayNextEnabled: z.boolean().optional(),
  playbackSkipBackSeconds: finiteNumber.optional(),
  playbackRewindOnResumeSeconds: finiteNumber.int().min(0).max(30).optional(),
  playbackSkipForwardSeconds: finiteNumber.optional(),
});
const profileRestrictionsInputSchema = z.object({
  country: z.enum(['US', 'GB', 'CA', 'AU']),
  maximumAge: finiteNumber.nullable(),
  allowUnrated: z.boolean(),
  allowedFolders: z.array(z.string().max(8192)).max(1024),
  denyAll: z.boolean().optional(),
});
const profileListKindSchema = z.enum(['watchlist', 'favorite', 'watched']);
const progressImportValueSchema = z.union([
  finiteNumber,
  z.object({
    position: finiteNumber.optional(),
    duration: finiteNumber.optional(),
    updatedAt: finiteNumber.optional(),
  }),
]);
const trackPreferenceSchema = z.object({
  enabled: z.boolean(),
  index: finiteNumber.optional(),
  language: z.string().max(8192).optional(),
  title: z.string().max(8192).optional(),
  codec: z.string().max(8192).optional(),
  forced: z.boolean().optional(),
});
const playbackTrackPreferencesSchema = z.object({
  audio: trackPreferenceSchema.optional(),
  subtitle: trackPreferenceSchema.optional(),
});
const mediaSegmentTypeSchema = z.enum(['intro', 'recap', 'outro', 'credits', 'preview']);
const mediaSegmentRequestSchema = z.object({
  mediaId: nonEmptyString.max(240),
  season: finiteNumber.nonnegative().optional(),
  episode: finiteNumber.nonnegative().optional(),
});
const manualMediaSegmentSchema = mediaSegmentRequestSchema.extend({
  candidateId: z.string().max(240).optional(),
  type: mediaSegmentTypeSchema,
  startMs: finiteNumber.nonnegative(),
  endMs: finiteNumber.nonnegative().nullable(),
});
const artworkCandidateSchema = z.object({
  id: nonEmptyString,
  source: z.enum(['TMDB', 'OMDb', 'TVmaze', 'TVDB', 'Jikan', 'AniList', 'Fanart.tv', 'Cinemeta']),
  title: z.string(),
  year: finiteNumber.optional(),
  genres: z.array(z.string()).optional(),
  episodeCount: finiteNumber.nonnegative().optional(),
  episodePreview: z.array(z.string()).optional(),
  format: z.string().optional(),
  thumbnail: z.string().optional(),
  cover: z.string().optional(),
  summary: z.string().optional(),
  rating: finiteNumber.optional(),
  providerRatings: lanProviderRatingsSchema.optional(),
  posterCandidates: z.array(z.string()).optional(),
  backdropCandidates: z.array(z.string()).optional(),
  logoCandidates: z.array(z.string()).optional(),
  logo: z.string().optional(),
}).passthrough();
const transcodeOptionsSchema = z.object({
  preset: z.enum(['auto', 'software', 'videotoolbox', 'nvenc', 'qsv', 'vaapi', 'amf', 'rkmpp']).optional(),
  targetVideoCodec: z.enum(['h264', 'hevc', 'av1']).optional(),
  softwareVideoEncoder: z.enum(['libx264', 'libx265', 'libsvtav1', 'libaom-av1']).optional(),
  maxWidth: finiteNumber.positive().optional(),
  maxHeight: finiteNumber.positive().optional(),
  videoBitrateKbps: finiteNumber.positive().optional(),
  audioBitrateKbps: finiteNumber.positive().optional(),
  toneMap: z.boolean().optional(),
  startSeconds: playbackTimeSchema.optional(),
  videoTrackIndex: finiteNumber.nonnegative().optional(),
  audioTrackIndex: finiteNumber.nonnegative().optional(),
  subtitleTrackIndex: finiteNumber.nonnegative().optional(),
  subtitleStreamOrdinal: finiteNumber.nonnegative().optional(),
  subtitleCodec: z.string().max(8192).optional(),
  subtitleFilePath: z.string().max(8192).optional(),
  secondarySubtitleTrackIndex: finiteNumber.nonnegative().optional(),
  secondarySubtitleStreamOrdinal: finiteNumber.nonnegative().optional(),
  secondarySubtitleCodec: z.string().max(8192).optional(),
  secondarySubtitleFilePath: z.string().max(8192).optional(),
  subtitleStyle: z.object({
    delaySeconds: finiteNumber.min(-60).max(60).optional(),
    position: finiteNumber.min(0).max(100).optional(),
    scale: finiteNumber.min(0.5).max(2).optional(),
    fontSize: finiteNumber.min(24).max(96).optional(),
    fontColor: z.string().max(8192).optional(),
    borderColor: z.string().max(8192).optional(),
    borderWidth: finiteNumber.min(0).max(10).optional(),
    borderEnabled: z.boolean().optional(),
    backgroundColor: z.string().max(8192).optional(),
    backgroundEnabled: z.boolean().optional(),
    backgroundOpacity: finiteNumber.min(0).max(1).optional(),
  }).optional(),
  forceTranscode: z.boolean().optional(),
});
const iptvSourceIdSchema = nonEmptyString.max(120);
const iptvSourceIconSchema = z.enum([
  'general',
  'entertainment',
  'news',
  'sports',
  'movies',
  'series',
  'music',
  'kids',
  'documentary',
  'education',
  'lifestyle',
  'travel',
  'cooking',
  'science',
  'religious',
  'weather',
]);
const iptvSourceInputSchema = z.object({
  playlistUrl: nonEmptyString.max(2048),
  epgUrl: z.string().max(2048).optional(),
  name: nonEmptyString.max(120),
  iconId: iptvSourceIconSchema.optional(),
});
const iptvSourcePatchSchema = z.object({
  name: z.string().max(120).optional(),
  playlistUrl: z.string().max(2048).optional(),
  epgUrl: z.string().max(2048).optional(),
  iconId: iptvSourceIconSchema.optional(),
});
const iptvChannelRequestSchema = z.object({
  sourceId: iptvSourceIdSchema,
  query: z.string().max(200).optional(),
  group: z.string().max(400).optional(),
  subcategory: z.string().max(400).optional(),
  geoFilter: z.enum(['all', 'exclude', 'only']).optional(),
  sort: z.enum(['name-asc', 'name-desc', 'category']).optional(),
  limit: finiteNumber.positive().max(200).optional(),
  offset: finiteNumber.nonnegative().max(1_000_000).optional(),
  verify: z.boolean().optional(),
  collection: z.enum(['all', 'favorites', 'recent']).optional(),
});

const stremioExtraSchema = z.record(
  z.string().max(128),
  z.union([z.string().max(8192), finiteNumber, z.boolean()]),
).refine((values) => Object.keys(values).length <= 64);
const stremioCatalogRequestSchema = z.object({
  type: nonEmptyString,
  catalogId: nonEmptyString,
  filters: z.object({
    query: z.string().max(8192).optional(),
    genre: z.string().max(8192).optional(),
    year: z.string().max(8192).optional(),
  }).optional(),
  extra: stremioExtraSchema.optional(),
});
const stremioMetaRequestSchema = z.object({
  type: nonEmptyString,
  id: nonEmptyString,
  extra: stremioExtraSchema.optional(),
});
const stremioStreamRequestSchema = z.object({
  type: nonEmptyString,
  id: nonEmptyString,
  extra: stremioExtraSchema.optional(),
});

type IpcLibraryFolderKind = 'movies' | 'tvShows' | 'anime' | 'others';
type IpcLibraryScanMode = 'quick' | 'metadata' | 'full';

type LibraryScanProgress<TLibraryData> = TLibraryData & {
  isComplete: boolean;
  scannedFolders: number;
  totalFolders: number;
};

type LanPairedDevice = {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  lastAddress?: string;
};

type NetworkSettings = {
  localNetworkDeviceId?: string;
  localNetworkDeviceName?: string;
  localNetworkPairedDevices?: LanPairedDevice[];
};

type OpenExternalResult = ReturnType<typeof shell.openExternal>;
type IpcResult<C extends IpcInvokeChannel> = IpcContract[C]['result'];
type OfficialMetadataCandidate = IpcContract['artwork:apply-official']['args'][1];
type OfficialMetadataApplyTarget = IpcContract['artwork:apply-official']['args'][2];
type OfficialArtworkRefreshTarget = IpcContract['artwork:refresh-official']['args'][1];
export interface IpcHandlerDependencies<
  TLibraryData,
  TSettings extends NetworkSettings & IpcResult<'settings:get'>,
> {
  photos?: PhotoLibraryApi;
  mediaLibraries?: import('../shared/mediaLibraries.ts').MediaLibrariesApi;
  getMediaServerPort: () => number;
  localAccessToken: string;
  showOpenFolderDialog: (options: OpenDialogOptions) => Promise<OpenDialogReturnValue>;
  loadLibrary: () => TLibraryData;
  libraryForRenderer: (library?: TLibraryData) => IpcResult<'library:get'>;
  desktopPerformance: (action: import('../shared/desktopPerformance.ts').PerformanceAction) => Promise<IpcResult<'diagnostics:performance'>>;
  libraryIndexForRenderer: () => IpcResult<'library:get-index'>;
  libraryIndexIfChanged: (knownFingerprint?: string) => IpcResult<'library:get-index-if-changed'> | Promise<IpcResult<'library:get-index-if-changed'>>;
  libraryItemForRenderer: (mediaId: string) => IpcResult<'library:get-item'> | Promise<IpcResult<'library:get-item'>>;
  requestLibrarySync: () => void;
  scanLibrary: (
    library: TLibraryData,
    options: {
      mode: IpcLibraryScanMode;
      onProgress?: (snapshot: LibraryScanProgress<TLibraryData>) => void;
      onCheckpoint?: (snapshot: LibraryScanProgress<TLibraryData>) => void | Promise<void>;
    },
  ) => Promise<TLibraryData>;
  saveLibraryFromScan: (library: TLibraryData, scanVersion: number) => boolean;
  saveLibraryScanCheckpoint: (library: TLibraryData, scanVersion: number) => boolean;
  getLibraryMutationVersion: () => number;
  cacheArtworkNow: (library: TLibraryData) => Promise<void>;
  addFolderToLibrary: (library: TLibraryData, folderPath: string, kind: IpcLibraryFolderKind) => TLibraryData;
  removeFolderFromLibrary: (library: TLibraryData, folderPath: string) => TLibraryData;
  saveLibraryMutation: (library: TLibraryData) => void;
  assertLocalMediaPath: (filePath: string) => void;
  authorizeMediaPath: (filePath: string) => void;
  assertSubtitleCanAccessMediaPath?: (mediaFilePath: string, subtitleFilePath: string) => void;
  registerSubtitleResource: (mediaFilePath: string, subtitleFilePath: string) => string;
  needsBrowserTranscoding: (filePath: string) => Promise<boolean>;
  browserPlaybackPlan: (filePath: string, options?: TranscodeOptions) => Promise<BrowserPlaybackPlan>;
  listIptvSources: () => IpcResult<'iptv:list-sources'>;
  addIptvSource: (input: IpcContract['iptv:add-source']['args'][0]) => Promise<IpcResult<'iptv:add-source'>>;
  updateIptvSource: (sourceId: string, patch: IpcContract['iptv:update-source']['args'][1]) => IpcResult<'iptv:update-source'>;
  removeIptvSource: (sourceId: string) => IpcResult<'iptv:remove-source'>;
  refreshIptvSource: (sourceId: string) => Promise<IpcResult<'iptv:refresh-source'>>;
  setIptvPageActive: (active: boolean) => IpcResult<'iptv:set-page-active'>;
  explainIptvChannel: (reference: string) => Promise<IpcResult<'iptv:explain-channel'>>;
  iptvGuide: (references: string[], fromMs: number, toMs: number) => IpcResult<'iptv:guide'>;
  setIptvFavorite: (sourceId: string, channelId: string, favorite: boolean) => IpcResult<'iptv:set-favorite'>;
  listLibraryImports: (offset?: number) => IpcResult<'library:imports'>;
  previewLibraryOriginal: (id: string) => IpcResult<'library:original-preview'>;
  restoreLibraryOriginal: (id: string) => Promise<IpcResult<'library:original-restore'>>;
  previewMediaRenames: (importId?: string) => IpcResult<'library:rename-preview'> | Promise<IpcResult<'library:rename-preview'>>;
  applyMediaRenames: (entryIds: string[], importId?: string) => IpcResult<'library:rename-apply'> | Promise<IpcResult<'library:rename-apply'>>;
  listMediaRenames: (offset?: number) => IpcResult<'library:rename-history'>;
  getMediaRenameRecord: (batchId: string) => IpcResult<'library:rename-record'>;
  originalFileName: (filePath: string) => IpcResult<'library:original-file-name'>;
  maintainLibrary: (request: IpcContract['library:maintenance']['args'][0]) => Promise<IpcResult<'library:maintenance'>>;
  libraryCleanupHistory: (offset?:number,search?:string) => IpcResult<'library:cleanup-history'>;
  restoreLibraryCleanup: (batchId: string, index?: number) => Promise<IpcResult<'library:cleanup-restore'>>;
  undoMediaRename: (batchId: string) => IpcResult<'library:rename-undo'>;
  mediaRenameStatus: () => IpcResult<'library:rename-status'>;
  libraryEpisodeUpdates: () => Promise<IpcResult<'library:episode-updates'>>;
  libraryHealth: () => Promise<IpcResult<'library:health'>>;
  listIptvChannels: (request: IpcContract['iptv:list-channels']['args'][0]) => IpcResult<'iptv:list-channels'>;
  resolveIptvStreamUrl: (sourceId: string, channelId: string) => string | null;
  openAddonBrowserPlayback?: (reference: string) => Promise<AddonPlaybackLease>;
  openAddonPlayback?: (reference: string, consumer?: 'native' | 'browser') => AddonPlaybackLease;
  closeAddonPlayback?: (reference: string) => void;
  loadSettings: () => TSettings;
  settingsForRenderer: () => TSettings;
  authorizeSettingsWrite: () => void;
  saveSettings: (settings: TSettings) => void;
  onSettingsSaved?: (previousSettings: TSettings, nextSettings: TSettings) => void;
  getUnifiedDesktopServerState: () => IpcResult<'server:unified-state'> | Promise<IpcResult<'server:unified-state'>>;
  configureUnifiedDesktopOwner: (input: IpcContract['server:configure-owner']['args'][0]) => Promise<IpcResult<'server:configure-owner'>>;
  openUnifiedDesktopAdmin: () => Promise<IpcResult<'server:open-admin'>>;
  syncLanAdvertisement: () => void;
  testMetadataKeys: (keys: Record<string, string>) => Promise<MetadataKeyTestResult[]>;
  getLanShareToken: () => string;
  getLanServerBase: () => string | null;
  isLanSharingEnabled: () => boolean;
  getLocalNetworkNameFast: () => string;
  getLocalNetworkAddresses: () => string[];
  discoverLanPeers: (timeoutMs: number, ownDeviceId?: string) => Promise<IpcResult<'network:discover-peers'>>;
  connectRemoteLibrary: (
    baseUrl: string,
    code: string,
    device: { name: string },
    certFingerprint?: string,
  ) => Promise<IpcResult<'network:remote-connect'>>;
  requestRemoteLibrary: (
    pathname: string,
    request?: IpcContract['network:remote-request']['args'][1],
  ) => Promise<IpcResult<'network:remote-request'>>;
  getRemoteLibrarySession: () => IpcResult<'network:remote-session'>;
  disconnectRemoteLibrary: (revoke?: boolean) => Promise<boolean>;
  revokeDeviceProfileAccess: (deviceId: string) => void;
  getProgress: (filePath: string) => StoredProgress | null;
  getAllProgress: () => Record<string, StoredProgress>;
  saveProgress: (filePath: string, position: number, duration: number, expectedProfileId?: string) => IpcResult<'progress:save'>;
  importProgress: (progress: Record<string, number | { position?: number; duration?: number; updatedAt?: number }>, expectedProfileId?: string) => void;
  listProfiles: () => IpcResult<'profiles:list'>;
  chooseProfileAvatar: () => Promise<IpcResult<'profiles:choose-avatar'>>;
  getActiveProfileState: () => IpcResult<'profiles:get-active'>;
  createProfile: (input: IpcContract['profiles:create']['args'][0]) => IpcResult<'profiles:create'>;
  updateProfile: (profileId: string, patch: IpcContract['profiles:update']['args'][1]) => IpcResult<'profiles:update'>;
  deleteProfile: (profileId: string) => IpcResult<'profiles:delete'>;
  exportProfile: (profileId: string) => Promise<IpcResult<'profiles:export'>>;
  importProfile: () => Promise<IpcResult<'profiles:import'>>;
  selectProfile: (profileId: string, pin?: string) => IpcResult<'profiles:select'> | Promise<IpcResult<'profiles:select'>>;
  selectGuestProfile: () => IpcResult<'profiles:select-guest'>;
  lockProfile: () => IpcResult<'profiles:lock'>;
  reorderProfiles: (profileIds: string[]) => IpcResult<'profiles:reorder'>;
  changeProfilePin: (profileId: string, pin: string | null) => Promise<IpcResult<'profiles:pin'>>;
  resetOwnerProfile: (confirmation: string) => IpcResult<'profiles:reset-owner'>;
  setAutomaticSignIn: (enabled: boolean) => IpcResult<'profiles:set-auto-sign-in'>;
  getProfilePreferences: () => IpcResult<'profile-preferences:get'>;
  saveProfilePreferences: (patch: IpcContract['profile-preferences:save']['args'][0], expectedProfileId?: string) => IpcResult<'profile-preferences:save'>;
  getProfileRestrictions: (profileId: string) => IpcResult<'profile-restrictions:get'>;
  saveProfileRestrictions: (profileId: string, input: IpcContract['profile-restrictions:save']['args'][1]) => IpcResult<'profile-restrictions:save'>;
  getProfileLists: (kind?: IpcContract['profile-lists:get']['args'][0]) => IpcResult<'profile-lists:get'>;
  setProfileListEntry: (mediaId: string, kind: IpcContract['profile-lists:set']['args'][1], present: boolean, expectedProfileId?: string) => IpcResult<'profile-lists:set'>;
  getPlaybackTrackPreferences: (scope?: string) => IpcResult<'playback-track-preferences:get'>;
  savePlaybackTrackPreferences: (
    scope: string,
    preferences: IpcContract['playback-track-preferences:save']['args'][1],
    expectedProfileId?: string,
  ) => IpcResult<'playback-track-preferences:save'>;
  getMediaSegments: (request: MediaSegmentRequest) => Promise<MediaSegmentResponse>;
  saveManualMediaSegment: (input: ManualMediaSegmentInput) => Promise<MediaSegmentResponse>;
  deleteManualMediaSegment: (input: MediaSegmentRequest & { candidateId?: string; type: ManualMediaSegmentInput['type'] }) => Promise<MediaSegmentResponse>;
  undoManualMediaSegment: (input: MediaSegmentRequest & { candidateId?: string; type: ManualMediaSegmentInput['type'] }) => Promise<MediaSegmentResponse>;
  getManagedMediaSegments: (request?: Partial<MediaSegmentRequest>) => IpcResult<'playback:segments:manage-list'>;
  updateManagedMediaSegment: (candidateId: string, patch: IpcContract['playback:segments:manage-update']['args'][1]) => boolean;
  eraseManagedMediaSegments: (request: MediaSegmentRequest) => IpcResult<'playback:segments:manage-erase'>;
  setPlaybackActivityLease: (key: string, active: boolean, label?: string) => void;
  listStremioPlugins: () => StremioPluginSummary[];
  listAvailableStremioPlugins: () => StremioPluginSummary[];
  listOfficialStremioAddons: () => OfficialStremioAddon[];
  reviewOfficialStremioAddon: (officialId: IpcContract['plugins:stremio:review-official']['args'][0]) => Promise<StremioPluginReview>;
  reviewStremioManifestUrl: (manifestUrl: string, expectedAddonId?: string) => Promise<StremioPluginReview>;
  reviewInstalledStremioAddon: (addonId: string) => Promise<StremioPluginReview>;
  approveStremioAddon: (addonId: string, reviewToken: string) => Promise<StremioPluginSummary>;
  disableStremioAddon: (addonId: string) => Promise<StremioPluginSummary>;
  removeStremioAddon: (addonId: string) => Promise<boolean>;
  listStremioProfileAccess: (profileId: string) => string[];
  setStremioProfileAccess: (profileId: string, addonId: string, enabled: boolean) => Promise<boolean>;
  fetchStremioCatalog: (addonId: string, request: StremioPluginCatalogRequest) => Promise<StremioPluginCatalogResult>;
  fetchStremioMeta: (addonId: string, request: StremioPluginMetaRequest) => Promise<StremioPluginMetaResult>;
  fetchStremioMetaByItem: (request: StremioPluginMetaRequest) => Promise<StremioPluginMetaResult>;
  openStremioConfiguration: (addonId: string, revision: string) => Promise<boolean>;
  stremioMagnetLink: (reference: string, required?: boolean) => string;
  openStremioExport: (reference: string, title: string, download: boolean) => Promise<{ lease: AddonPlaybackLease; filename: string }>;
  validateStremioPlayback: (reference: string) => boolean;
  stremioServiceStatus: () => Promise<StremioServiceStatus>;
  prepareStremioTorrent: (reference: string, signal: AbortSignal) => Promise<StremioTorrentPreparation>;
  selectStremioTorrent: (reference: string, index: number) => string;
  fetchStremioStreams: (addonId: string, request: StremioStreamRequest, signal?: AbortSignal) => Promise<StremioStreamResult>;
  fetchStremioSubtitles: (addonId: string, request: StremioStreamRequest) => Promise<StremioSubtitleListResult>;
  downloadStremioSubtitle: (token: string) => Promise<{ text: string }>;
  issueStremioItemKey: (type: string, providerId: string) => string;
  getStremioAddonConfiguration: (addonId: string) => StremioPluginConfigurationState;
  getStremioManifestUrl: (addonId: string, revision: string) => string;
  saveStremioAddonConfiguration: (addonId: string, values: Record<string, unknown>) => Promise<StremioPluginConfigurationState>;
  listStremioPluginAudit: (addonId: string, limit?: number) => readonly StremioPluginAuditEntry[];
  getLocalSegmentAnalysisStatus: () => IpcResult<'playback:analysis:status'>;
  analyzeLocalSegmentSeason: (mediaId: string, season: number) => Promise<MediaSegmentResponse>;
  runLocalSegmentAnalysis: (scope?: IpcContract['playback:analysis:run']['args'][0]) => IpcResult<'playback:analysis:run'>;
  cancelLocalSegmentAnalysis: (request?: { jobKey?: string; kind?: 'manual' }) => IpcResult<'playback:analysis:cancel'>;
  pauseLocalSegmentAnalysis: () => boolean;
  resumeLocalSegmentAnalysis: () => boolean;
  cleanupLocalSegmentAnalysis: () => IpcResult<'playback:analysis:cleanup'>;
  rebuildLocalSegmentAnalysis: () => IpcResult<'playback:analysis:rebuild'>;
  customArtworkForRenderer: (mediaId: string) => IpcResult<'artwork:get'>;
  saveCustomArtwork: (mediaId: string, target: string, dataUrl: string) => void;
  getOfficialMetadataCandidates: (mediaId: string) => IpcResult<'artwork:official-candidates'> | Promise<IpcResult<'artwork:official-candidates'>>;
  applyOfficialMetadataCandidate: (mediaId: string, candidate: OfficialMetadataCandidate, target?: OfficialMetadataApplyTarget) => IpcResult<'artwork:apply-official'> | Promise<IpcResult<'artwork:apply-official'>>;
  refreshOfficialArtwork: (mediaId: string, target?: OfficialArtworkRefreshTarget) => IpcResult<'artwork:refresh-official'> | Promise<IpcResult<'artwork:refresh-official'>>;
  getPlaybackLogo: (mediaId: string) => IpcResult<'artwork:playback-logo'> | Promise<IpcResult<'artwork:playback-logo'>>;
  getStreamingProviders: (mediaId: string) => IpcResult<'metadata:streaming-providers'> | Promise<IpcResult<'metadata:streaming-providers'>>;
  refreshIncompleteMetadata: (mediaId: string) => IpcResult<'metadata:refresh-incomplete'> | Promise<IpcResult<'metadata:refresh-incomplete'>>;
  requestMetadataProvider: (request: MetadataProviderRequest) => unknown | Promise<unknown>;
  importCustomArtwork: (entries: Record<string, Record<string, string>>) => void;
  backupDatabase: () => IpcResult<'database:backup'> | Promise<IpcResult<'database:backup'>>;
  clearAppData: () => TLibraryData | Promise<TLibraryData>;
  getUpdateState: () => IpcResult<'updates:get-state'>;
  checkForUpdates: () => IpcResult<'updates:check'> | Promise<IpcResult<'updates:check'>>;
  installDownloadedUpdate: () => IpcResult<'updates:install'> | Promise<IpcResult<'updates:install'>>;
  findFFmpeg: () => string | null;
  getTranscodeCapabilities: (path: string | null) => TranscodeCapabilities;
  safeResult: <T>(fn: () => T | Promise<T>) => Promise<ApiResult<T>>;
  canPrepareNextEpisode: (filePath: string) => boolean;
  probeMedia: (filePath: string) => Promise<ProbeResult>;
  startTranscode: (filePath: string, options: TranscodeOptions, serverBase: string) => Promise<TranscodeSession>;
  stopTranscode: (sessionId: string) => boolean;
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
}

function safeLibraryFolderKind(kind: string | undefined): IpcLibraryFolderKind {
  return kind === 'tvShows' || kind === 'anime' || kind === 'movies' || kind === 'others' ? kind : 'movies';
}

function scanProgressPayload<TLibraryData>(snapshot: LibraryScanProgress<TLibraryData>) {
  return {
    isComplete: snapshot.isComplete,
    scannedFolders: snapshot.scannedFolders,
    totalFolders: snapshot.totalFolders,
  };
}

const LIBRARY_SCAN_PROGRESS_INTERVAL_MS = 200;

function createScanProgressPublisher(
  sendSnapshot: (snapshot: LibraryScanProgress<unknown>) => void,
) {
  let pendingSnapshot: LibraryScanProgress<unknown> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastSentAt = 0;
  let lastSnapshot: LibraryScanProgress<unknown> | null = null;

  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  const flush = () => {
    clearTimer();
    const snapshot = pendingSnapshot;
    pendingSnapshot = null;
    if (!snapshot) return;

    lastSentAt = Date.now();
    try {
      sendSnapshot(snapshot);
    } catch (error) {
      console.warn('Failed to publish library scan progress:', error);
    }
  };

  const publish = (snapshot: LibraryScanProgress<unknown>) => {
    // Checkpoint snapshots also own the catalog arrays. Retain only their counters.
    lastSnapshot = scanProgressPayload(snapshot);
    pendingSnapshot = lastSnapshot;
    if (snapshot.isComplete) {
      flush();
      return;
    }

    if (timer) return;
    const elapsed = Date.now() - lastSentAt;
    const delay = Math.max(0, LIBRARY_SCAN_PROGRESS_INTERVAL_MS - elapsed);
    if (delay === 0) {
      flush();
    } else {
      timer = setTimeout(flush, delay);
    }
  };

  const cancel = () => {
    clearTimer();
    pendingSnapshot = null;
  };

  return { publish, flush, cancel, complete: () => { if (lastSnapshot) publish({ ...lastSnapshot, isComplete: true }); flush(); } };
}

export function registerIpcHandlers<
  TLibraryData,
  TSettings extends NetworkSettings & IpcResult<'settings:get'>,
>(deps: IpcHandlerDependencies<TLibraryData, TSettings>): void {
  const folderMutations = createLibraryFolderMutations(deps);
  const rendererPlaybackLeases = new Map<number, Set<string>>();
  const scopedPlaybackLeaseKey = (ownerId: number, key: string) => `renderer:${ownerId}:${key}`;
  const releaseRendererPlaybackLeases = (ownerId: number, destroyed = false): void => {
    const keys = rendererPlaybackLeases.get(ownerId);
    if (!keys) return;
    for (const key of keys) deps.setPlaybackActivityLease(scopedPlaybackLeaseKey(ownerId, key), false);
    keys.clear();
    if (destroyed) rendererPlaybackLeases.delete(ownerId);
  };
  const watchPlaybackLeaseOwner = (owner: WebContents): Set<string> => {
    const existing = rendererPlaybackLeases.get(owner.id);
    if (existing) return existing;
    const keys = new Set<string>();
    rendererPlaybackLeases.set(owner.id, keys);
    owner.on('did-navigate', () => releaseRendererPlaybackLeases(owner.id));
    owner.on('render-process-gone', () => releaseRendererPlaybackLeases(owner.id));
    owner.once('destroyed', () => releaseRendererPlaybackLeases(owner.id, true));
    return keys;
  };
  const handle = <C extends IpcInvokeChannel>(
    channel: C,
    listener: (
      event: IpcMainInvokeEvent,
      ...args: IpcContract[C]['args']
    ) => IpcContract[C]['result'] | Promise<IpcContract[C]['result']>,
    argsSchema: z.ZodType<IpcContract[C]['args']>,
  ) => {
    ipcMain.handle(channel, (event, ...args) => {
      if (!deps.isTrustedSender(event)) throw new Error('Untrusted IPC sender.');
      const validatedArgs = parseIpcArguments(channel, args, argsSchema);
      return listener(event, ...validatedArgs);
    });
  };

  type NoArgChannel = {
    [C in IpcInvokeChannel]: IpcContract[C]['args'] extends [] ? C : never;
  }[IpcInvokeChannel];
  const handleNoArgs = <C extends NoArgChannel>(
    channel: C,
    listener: (
      event: IpcMainInvokeEvent,
    ) => IpcContract[C]['result'] | Promise<IpcContract[C]['result']>,
  ) => {
    ipcMain.handle(channel, (event, ...args) => {
      if (!deps.isTrustedSender(event)) throw new Error('Untrusted IPC sender.');
      parseIpcArguments(channel, args, z.tuple([]));
      return listener(event);
    });
  };

  type StremioPluginChannel = Extract<IpcInvokeChannel, `plugins:stremio:${string}`>;
  type StremioPluginData<C extends StremioPluginChannel> = IpcContract[C]['result'] extends StremioPluginIpcResult<infer T> ? T : never;
  const handleStremio = <C extends StremioPluginChannel>(
    channel: C,
    listener: (
      event: IpcMainInvokeEvent,
      ...args: IpcContract[C]['args']
    ) => StremioPluginData<C> | Promise<StremioPluginData<C>>,
    argsSchema: z.ZodType<IpcContract[C]['args']>,
  ) => {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!deps.isTrustedSender(event)) {
        return {
          ok: false,
          error: serializeStremioPluginError({
            code: 'STREMIO_PLUGIN_IPC_UNTRUSTED_SENDER',
            message: 'Untrusted IPC sender.',
          }),
        } satisfies IpcContract[C]['result'];
      }
      try {
        const validatedArgs = parseIpcArguments(channel, args, argsSchema);
        const data = await listener(event, ...validatedArgs);
        return { ok: true, data };
      } catch (error) {
        return { ok: false, error: serializeStremioPluginError(error) } satisfies IpcContract[C]['result'];
      }
    });
  };

  let libraryScanQueue: Promise<void> = Promise.resolve();
  const enqueueLibraryScan = <T>(run: () => Promise<T>): Promise<T> => {
    const queued = libraryScanQueue.then(() => run(), () => run());
    libraryScanQueue = queued.then(() => undefined, () => undefined);
    return queued;
  };

  if (deps.mediaLibraries) {
    const media = deps.mediaLibraries;
    const kind = z.enum(['music','audiobooks','books','comics']);
    const id = z.string().min(1).max(128);
    handle('media-libraries:roots', (_event,k) => { deps.authorizeSettingsWrite(); return media.roots(k); },z.tuple([kind]));
    handle('media-libraries:add', (_event,k,folderPath) => { deps.authorizeSettingsWrite(); return media.add(k,folderPath); },z.tuple([kind,z.string().min(1).max(8192).optional()]));
    handle('media-libraries:remove', (_event,k,r) => { deps.authorizeSettingsWrite(); return media.remove(k,r); },z.tuple([kind,z.string().uuid()]));
    handle('media-libraries:scan', (_event,k,r) => { deps.authorizeSettingsWrite(); return media.scan(k,r); },z.tuple([kind,z.string().uuid()]));
    handle('media-libraries:cancel', (_event,k,r) => { deps.authorizeSettingsWrite(); return media.cancel(k,r); },z.tuple([kind,z.string().uuid()]));
    handle('media-libraries:browse', (_event,k,r) => { deps.authorizeSettingsWrite(); return media.browse(k,r); },z.tuple([kind,z.object({ query:z.string().max(500).optional(),offset:z.number().int().min(0).max(1_000_000).optional(),rootId:z.string().uuid().optional(),inProgress:z.boolean().optional() }).strict()]));
    handle('media-libraries:open', (_event,k,i) => { deps.authorizeSettingsWrite(); return media.open(k,i); },z.tuple([kind,id]));
    handle('media-libraries:publication', (_event,k,i) => { deps.authorizeSettingsWrite(); return media.publication(k,i); },z.tuple([kind,id]));
    handle('media-libraries:progress', (_event,k,i,p,c) => { deps.authorizeSettingsWrite(); return media.progress(k,i,p,c); },z.tuple([kind,id,z.number().finite().min(0).max(1_000_000_000),z.boolean()]));
  }
  if (deps.photos) {
    const photos = deps.photos;
    handleNoArgs('photos:roots', () => { deps.authorizeSettingsWrite(); return photos.roots(); });
    handle('photos:add', (_event, folderPath) => { deps.authorizeSettingsWrite(); return photos.add(folderPath); }, z.tuple([z.string().min(1).max(8192).optional()]));
    handle('photos:remove', (_event, id) => { deps.authorizeSettingsWrite(); return photos.remove(id); }, z.tuple([z.string().uuid()]));
    handle('photos:scan', (_event, id) => { deps.authorizeSettingsWrite(); return photos.scan(id); }, z.tuple([z.string().uuid()]));
    handle('photos:cancel', (_event, id) => { deps.authorizeSettingsWrite(); return photos.cancel(id); }, z.tuple([z.string().uuid()]));
    handle('photos:browse', (_event, request) => { deps.authorizeSettingsWrite(); return photos.browse(request); }, z.tuple([z.object({
      rootId: z.string().uuid().optional(),
      folder: z.string().max(8192).nullable(),
      offset: z.number().int().min(0).max(1_000_000).optional(),
    }).strict()]));
    handle('photos:read', (_event, id) => { deps.authorizeSettingsWrite(); return photos.read(id); }, z.tuple([z.string().max(128).trim().min(1)]));
  }

  handleNoArgs('library:get', () => deps.libraryForRenderer());
  handle('startup:library-render', (_event, timestamp) => recordFirstLibraryRender(timestamp), startupLibraryRenderArgsSchema);
  handleNoArgs('startup:painted', () => markStartupPainted());
  handleNoArgs('startup:begin-reveal', () => beginStartupReveal());
  handleNoArgs('startup:complete-reveal', () => completeStartupReveal());
  handle('diagnostics:performance', async (_event, action) => {
    deps.authorizeSettingsWrite();
    const sample = await deps.desktopPerformance(action);
    deps.authorizeSettingsWrite();
    return sample;
  }, z.tuple([z.enum(['sample', 'storage', 'trim'])]));
  handleNoArgs('library:get-index', () => deps.libraryIndexForRenderer());
  handle('library:get-index-if-changed', (_event, knownFingerprint?: string) => deps.libraryIndexIfChanged(knownFingerprint),
    z.tuple([z.string().regex(/^[0-9a-f]{32}$/).optional()]));
  handle('library:get-item', (_event, mediaId) => deps.libraryItemForRenderer(mediaId), z.tuple([nonEmptyString]));

  handleNoArgs('library:request-sync', () => {
    deps.authorizeSettingsWrite();
    deps.requestLibrarySync();
  });
  handle('library:scan', async (event, options?: { force?: boolean; mode?: IpcLibraryScanMode }) => {
    deps.authorizeSettingsWrite();
    return enqueueLibraryScan(async () => {
      const data = deps.loadLibrary();
      const scanVersion = deps.getLibraryMutationVersion();
      const mode: IpcLibraryScanMode = options?.force
        ? 'full'
        : options?.mode === 'metadata' || options?.mode === 'full'
          ? options.mode
          : 'quick';
      const progressPublisher = createScanProgressPublisher((snapshot) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('library:scan-progress', snapshot);
        }
      });
      try {
        const scanned = await deps.scanLibrary(data, {
          mode,
          onProgress: progressPublisher.publish,
          onCheckpoint: (snapshot) => {
            if (!deps.saveLibraryScanCheckpoint(snapshot, scanVersion)) throw new Error('Library changed during scanning.');
          },
        });
        progressPublisher.flush();
        if (deps.saveLibraryFromScan(scanned, scanVersion)) {
          progressPublisher.complete();
          // Publish the committed catalog without waiting for artwork downloads.
          void deps.cacheArtworkNow(scanned).catch((error) => {
            console.warn('[library] Artwork caching after scan failed:', error);
          });
        } else {
          throw new Error('The library changed during scanning. Retry the scan.');
        }
        return deps.libraryIndexForRenderer();
      } finally {
        progressPublisher.cancel();
      }
    });
  }, z.tuple([libraryScanOptionsSchema.optional()]));

  handle('library:add-folder', async (_event, kind: string = 'movies') => {
    deps.authorizeSettingsWrite();
    const result = await deps.showOpenFolderDialog({
      properties: ['openDirectory'],
      buttonLabel: 'Add Folder',
      message: 'Select a folder to add to your LoomTV library.',
    });
    if (!result.canceled && result.filePaths.length > 0) {
      const newFolder = result.filePaths[0];
      await folderMutations.add(newFolder, safeLibraryFolderKind(kind));
      return enqueueLibraryScan(async () => {
        const scanData = deps.loadLibrary();
        const scanVersion = deps.getLibraryMutationVersion();
        const progressPublisher = createScanProgressPublisher((snapshot) => {
          BrowserWindow.getAllWindows().forEach((window) => {
            if (!window.webContents.isDestroyed()) {
              window.webContents.send('library:scan-progress', snapshot);
            }
          });
        });
        try {
          const scanned = await deps.scanLibrary(scanData, {
            mode: 'quick',
            onProgress: progressPublisher.publish,
            onCheckpoint: (snapshot) => {
              if (!deps.saveLibraryScanCheckpoint(snapshot, scanVersion)) throw new Error('Library changed during scanning.');
            },
          });
          progressPublisher.flush();
          if (deps.saveLibraryFromScan(scanned, scanVersion)) {
          progressPublisher.complete();
            await deps.cacheArtworkNow(scanned);
          }
          return deps.libraryIndexForRenderer();
        } finally {
          progressPublisher.cancel();
        }
      });
    }
    return null;
  }, z.tuple([libraryFolderKindSchema.optional()]));

  handle('library:add-folder-path', async (_event, kind: string, folderPath: string, mode?: 'register-only') => {
    deps.authorizeSettingsWrite();
    const normalizedFolderPath = folderPath.trim();
    if (!path.isAbsolute(normalizedFolderPath)) throw new Error('Folder path must be an absolute path.');
    await folderMutations.add(normalizedFolderPath, safeLibraryFolderKind(kind));
    if (mode === 'register-only') return deps.libraryIndexForRenderer();
    return enqueueLibraryScan(async () => {
      const scanData = deps.loadLibrary();
      const scanVersion = deps.getLibraryMutationVersion();
      const progressPublisher = createScanProgressPublisher((snapshot) => {
        BrowserWindow.getAllWindows().forEach((window) => {
          if (!window.webContents.isDestroyed()) window.webContents.send('library:scan-progress', snapshot);
        });
      });
      try {
        const scanned = await deps.scanLibrary(scanData, {
          mode: 'quick',
          onProgress: progressPublisher.publish,
          onCheckpoint: (snapshot) => { if (!deps.saveLibraryScanCheckpoint(snapshot, scanVersion)) throw new Error('Library changed during scanning.'); },
        });
        progressPublisher.flush();
        if (deps.saveLibraryFromScan(scanned, scanVersion)) { progressPublisher.complete(); await deps.cacheArtworkNow(scanned); }
        return deps.libraryIndexForRenderer();
      } finally {
        progressPublisher.cancel();
      }
    });
  }, z.tuple([libraryFolderKindSchema, nonEmptyString, z.literal('register-only').optional()]));

  handle('library:remove-folder', async (_event, folderPath: string) => {
    deps.authorizeSettingsWrite();
    await folderMutations.remove(folderPath);
    return deps.libraryIndexForRenderer();
  }, z.tuple([nonEmptyString]));

  handle('library:pick-folder', async (_event, currentPath?: string) => {
    deps.authorizeSettingsWrite();
    const result = await deps.showOpenFolderDialog({
      properties: ['openDirectory'],
      buttonLabel: 'Choose Folder',
      message: 'Choose a folder for this LoomTV library entry.',
      ...(currentPath?.trim() ? { defaultPath: currentPath.trim() } : {}),
    });
    return result.canceled ? null : result.filePaths[0] || null;
  }, z.tuple([z.string().max(8192).optional()]));

  handle('library:update-folder', async (_event, folderPath: string, nextFolderPath: string, kind: string) => {
    deps.authorizeSettingsWrite();
    const normalizedNextFolderPath = nextFolderPath.trim();
    if (!path.isAbsolute(normalizedNextFolderPath)) {
      throw new Error('Folder path must be an absolute path.');
    }
    if (path.resolve(folderPath) === path.resolve(normalizedNextFolderPath)) {
      return deps.libraryIndexForRenderer();
    }

    await folderMutations.update(folderPath, normalizedNextFolderPath, safeLibraryFolderKind(kind));

    return enqueueLibraryScan(async () => {
      const scanData = deps.loadLibrary();
      const scanVersion = deps.getLibraryMutationVersion();
      const progressPublisher = createScanProgressPublisher((snapshot) => {
        BrowserWindow.getAllWindows().forEach((window) => {
          if (!window.webContents.isDestroyed()) {
            window.webContents.send('library:scan-progress', snapshot);
          }
        });
      });
      try {
        const scanned = await deps.scanLibrary(scanData, {
          mode: 'quick',
          onProgress: progressPublisher.publish,
          onCheckpoint: (snapshot) => {
            if (!deps.saveLibraryScanCheckpoint(snapshot, scanVersion)) throw new Error('Library changed during scanning.');
          },
        });
        progressPublisher.flush();
        if (deps.saveLibraryFromScan(scanned, scanVersion)) {
          progressPublisher.complete();
          await deps.cacheArtworkNow(scanned);
        }
        return deps.libraryIndexForRenderer();
      } finally {
        progressPublisher.cancel();
      }
    });
  }, z.tuple([nonEmptyString, nonEmptyString, libraryFolderKindSchema]));

  // ─── Live TV (IPTV) ────────────────────────────────────────────────────────
  // Reading channels is open to any signed-in profile; adding, editing, and
  // removing a provider is an owner action, like linking a library folder.
  handleNoArgs('iptv:list-sources', () => deps.listIptvSources());

  handle('iptv:add-source', (_event, input) => {
    deps.authorizeSettingsWrite();
    return deps.addIptvSource(input);
  }, z.tuple([iptvSourceInputSchema]));

  handle('iptv:update-source', (_event, sourceId, patch) => {
    deps.authorizeSettingsWrite();
    return deps.updateIptvSource(sourceId, patch);
  }, z.tuple([iptvSourceIdSchema, iptvSourcePatchSchema]));

  handle('iptv:remove-source', (_event, sourceId) => {
    deps.authorizeSettingsWrite();
    return deps.removeIptvSource(sourceId);
  }, z.tuple([iptvSourceIdSchema]));

  handle('iptv:refresh-source', (_event, sourceId) => {
    deps.authorizeSettingsWrite();
    return deps.refreshIptvSource(sourceId);
  }, z.tuple([iptvSourceIdSchema]));

  handle('iptv:set-page-active', (_event, active) => deps.setIptvPageActive(active), z.tuple([z.boolean()]));

  // Renaming touches files on disk, so every step is an owner-only settings write.
  handle('library:imports', (_event, offset) => {
    deps.authorizeSettingsWrite();
    return deps.listLibraryImports(offset);
  }, z.tuple([z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()]));
  handle('library:original-preview', (_event, id) => {
    deps.authorizeSettingsWrite();
    return deps.previewLibraryOriginal(id);
  }, z.tuple([z.string().uuid()]));
  handle('library:original-restore', (_event, id) => {
    deps.authorizeSettingsWrite();
    return deps.restoreLibraryOriginal(id);
  }, z.tuple([z.string().uuid()]));
  handle('library:rename-preview', (_event, importId) => {
    deps.authorizeSettingsWrite();
    return deps.previewMediaRenames(importId);
  }, z.tuple([z.string().uuid().optional()]));
  handle('library:rename-apply', (_event, entryIds, importId) => {
    deps.authorizeSettingsWrite();
    return deps.applyMediaRenames(entryIds, importId);
  }, z.tuple([z.array(z.string().regex(/^[a-f0-9]{20}$/)).max(20_000), z.string().uuid().optional()]));
  handle('library:rename-history', (_event, offset) => {
    deps.authorizeSettingsWrite();
    return deps.listMediaRenames(offset);
  }, z.tuple([z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()]));
  handle('library:rename-record', (_event, batchId) => {
    deps.authorizeSettingsWrite();
    return deps.getMediaRenameRecord(batchId);
  }, z.tuple([z.string().uuid()]));
  handle('library:original-file-name', (_event, filePath) => {
    // Only library media; the answer reveals a name the file once had.
    deps.authorizeMediaPath(filePath);
    return deps.originalFileName(filePath);
  }, z.tuple([nonEmptyString.max(4096)]));
  handle('library:maintenance', (_event, request) => {
    deps.authorizeSettingsWrite();
    return deps.maintainLibrary(request);
  }, z.tuple([maintenanceRequest]));
  handle('library:cleanup-history', (_event,offset,search) => {
    deps.authorizeSettingsWrite();
    return deps.libraryCleanupHistory(offset,search);
  }, z.tuple([z.number().int().nonnegative().optional(),z.string().max(256).optional()]));
  handle('library:cleanup-restore', (_event, batchId, index) => {
    deps.authorizeSettingsWrite();
    return deps.restoreLibraryCleanup(batchId, index);
  }, z.tuple([z.string().uuid(), z.number().int().nonnegative().optional()]));
  handleNoArgs('library:episode-updates', () => deps.libraryEpisodeUpdates());
  handleNoArgs('library:health', () => {
    deps.authorizeSettingsWrite();
    return deps.libraryHealth();
  });
  handleNoArgs('library:rename-status', () => {
    deps.authorizeSettingsWrite();
    return deps.mediaRenameStatus();
  });
  handle('library:rename-undo', (_event, batchId) => {
    deps.authorizeSettingsWrite();
    return deps.undoMediaRename(batchId);
  }, z.tuple([z.string().uuid()]));

  handle('iptv:list-channels', (_event, request) => deps.listIptvChannels(request), z.tuple([iptvChannelRequestSchema]));
  handle('iptv:set-favorite', (_event, sourceId, channelId, favorite) => deps.setIptvFavorite(sourceId, channelId, favorite), z.tuple([iptvSourceIdSchema, z.string().min(1).max(500), z.boolean()]));
  handle('iptv:guide', (_event, references, fromMs, toMs) => deps.iptvGuide(references, fromMs, toMs), z.tuple([z.array(z.string().max(2000)).max(1000), z.number().int().nonnegative(), z.number().int().nonnegative()]).refine(([, from, to]) => to > from && to - from <= 24 * 60 * 60 * 1000));
  handle('iptv:explain-channel', (_event, reference) => deps.explainIptvChannel(reference), z.tuple([z.string().max(2000)]));

  handleNoArgs('media:get-server-port', () => deps.getMediaServerPort());

  // The renderer's loopback credential. It is delivered here, behind the same
  // sender and frame validation as every other channel, because an HTTP route
  // could only authenticate the caller by a header the caller writes — and any
  // local process can write it (audit A.2).
  handleNoArgs('renderer:session', () => ({
    port: deps.getMediaServerPort(),
    localAccessToken: deps.localAccessToken,
  }));

  handle('plugins:stremio:stop-playback', (_event, reference) => {
    if (!parseAddonPlaybackReference(reference)) throw new Error('Invalid addon playback reference.');
    deps.closeAddonPlayback?.(reference);
    return true;
  }, z.tuple([nonEmptyString]));

  handle('media:get-stream-url', async (_event, filePath: string, options?: TranscodeOptions) => {
    if (parseAddonPlaybackReference(filePath)) {
      if (!deps.openAddonBrowserPlayback) throw new Error('Addon playback is unavailable.');
      const lease = await deps.openAddonBrowserPlayback(filePath);
      return { url: lease.url, contentType: lease.contentType, fileName: 'Addon stream',
        isTranscoded: false, isRemuxed: false, playbackMode: 'direct' as const,
        decisionReason: 'Host-authorized addon playback session.' };
    }
    const iptvReference = parseIptvPlaybackReference(filePath);
    if (iptvReference) {
      const streamUrl = deps.resolveIptvStreamUrl(iptvReference.sourceId, iptvReference.channelId);
      if (!streamUrl) throw new Error('That live TV channel is no longer available.');
      let parsedStreamUrl: URL;
      try {
        parsedStreamUrl = new URL(streamUrl);
      } catch {
        throw new Error('That live TV channel has an invalid stream address.');
      }
      if (parsedStreamUrl.protocol !== 'https:') {
        throw new Error('That live TV channel does not use a secure stream.');
      }
      const isHls = /\.m3u8?(?:$|\?)/i.test(streamUrl);
      return {
        url: streamUrl,
        contentType: isHls ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
        fileName: 'Live TV stream',
        isTranscoded: false,
        isRemuxed: false,
        playbackMode: 'direct' as const,
        decisionReason: 'Validated IPTV stream from the selected Live TV source.',
      };
    }
    const externalReference = parseExternalPlaybackReference(filePath);
    if (externalReference) {
      const streamUrl = externalReference.url;
      if (!isTrustedVideoPageUrl(streamUrl)) throw new Error('Remote media requires an addon playback session.');
      let parsed: URL;
      try {
        parsed = new URL(streamUrl);
      } catch {
        throw new Error('That external stream has an invalid address.');
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('External streams must use http or https.');
      const isHls = /\.m3u8?(?:$|\?)/i.test(streamUrl);
      // Same exact-host rule as the player's frame gate; anything else is media.
      const isYoutube = isTrustedVideoPageUrl(streamUrl);
      return {
        url: streamUrl,
        contentType: isHls ? 'application/vnd.apple.mpegurl' : isYoutube ? 'text/html' : 'video/mp4',
        fileName: isYoutube ? 'Trailer' : 'External stream',
        isTranscoded: false,
        isRemuxed: false,
        playbackMode: 'direct' as const,
        decisionReason: isYoutube ? 'Validated YouTube trailer.' : 'Validated external lawful stream.',
      };
    }
    deps.authorizeMediaPath(filePath);
    deps.assertLocalMediaPath(filePath);
    const params = addLocalAccessToken(new URLSearchParams({ path: filePath }), deps.localAccessToken);
    const subtitleResources = {
      ...(options?.subtitleFilePath
        ? { subtitleResourceId: deps.registerSubtitleResource(filePath, options.subtitleFilePath) }
        : {}),
      ...(options?.secondarySubtitleFilePath
        ? { secondarySubtitleResourceId: deps.registerSubtitleResource(filePath, options.secondarySubtitleFilePath) }
        : {}),
    };
    appendStreamOptionParams(params, options, subtitleResources);
    const playbackPlan = await deps.browserPlaybackPlan(filePath, options || {});
    const url = `http://127.0.0.1:${deps.getMediaServerPort()}/stream?${params.toString()}`;
    return {
      url,
      contentType: playbackPlan.mode === 'direct' ? getMimeType(filePath) : playbackPlan.contentType,
      fileName: path.basename(filePath),
      isTranscoded: playbackPlan.requiresSeekRestart,
      isRemuxed: playbackPlan.mode === 'remux',
      playbackMode: playbackPlan.mode,
      decisionReason: playbackPlan.reason,
    };
  }, z.tuple([nonEmptyString, transcodeOptionsSchema.optional()]));

  handle('media:get-subtitle-url', (_event, filePath: string, streamOrdinal?: number) => {
    deps.authorizeMediaPath(filePath);
    deps.assertLocalMediaPath(filePath);
    const params = addLocalAccessToken(new URLSearchParams({ path: filePath }), deps.localAccessToken);
    if (typeof streamOrdinal === 'number' && streamOrdinal >= 0) params.set('streamOrdinal', String(Math.floor(streamOrdinal)));
    return { url: `http://127.0.0.1:${deps.getMediaServerPort()}/subtitle?${params.toString()}` };
  }, z.tuple([nonEmptyString, finiteNumber.int().nonnegative().optional()]));

  handle('media:get-thumbnail', (_event, filePath: string, time?: string, seekPreview?: boolean) => {
    deps.authorizeMediaPath(filePath);
    deps.assertLocalMediaPath(filePath);
    const params = addLocalAccessToken(new URLSearchParams({ path: filePath }), deps.localAccessToken);
    if (time) params.set('t', time);
    if (seekPreview) params.set('preview', '1');
    return { url: `http://127.0.0.1:${deps.getMediaServerPort()}/api/thumbnail?${params.toString()}` };
  }, z.tuple([nonEmptyString, z.string().max(8192).optional(), z.boolean().optional()]));

  handleNoArgs('settings:get', () => deps.settingsForRenderer());

  handleStremio('plugins:stremio:list', () => deps.listStremioPlugins(), z.tuple([]));
  handleStremio('plugins:stremio:available', () => deps.listAvailableStremioPlugins(), z.tuple([]));
  handleStremio('plugins:stremio:official', () => deps.listOfficialStremioAddons(), z.tuple([]));
  handleStremio('plugins:stremio:review-official', (_event, officialId) => deps.reviewOfficialStremioAddon(officialId), z.tuple([z.enum(['cinemeta', 'opensubtitles-v3'])]));
  // The host normalizes and validates the link so an invalid paste gets a specific message.
  handleStremio('plugins:stremio:review-url', (_event, manifestUrl, expectedAddonId) => deps.reviewStremioManifestUrl(String(manifestUrl || ''), expectedAddonId), z.tuple([z.string().trim().min(1).max(8192), nonEmptyString.optional()]));
  handleStremio('plugins:stremio:review-installed', (_event, addonId) => deps.reviewInstalledStremioAddon(String(addonId || '')), z.tuple([nonEmptyString]));
  handleStremio('plugins:stremio:approve', (_event, addonId, reviewToken) => deps.approveStremioAddon(String(addonId || ''), String(reviewToken || '')), z.tuple([nonEmptyString, nonEmptyString]));
  handleStremio('plugins:stremio:disable', (_event, addonId) => deps.disableStremioAddon(String(addonId || '')), z.tuple([nonEmptyString]));
  handleStremio('plugins:stremio:remove', (_event, addonId) => deps.removeStremioAddon(String(addonId || '')), z.tuple([nonEmptyString]));
  handleStremio('plugins:stremio:profile-access', (_event, profileId) => deps.listStremioProfileAccess(String(profileId || '')), z.tuple([nonEmptyString]));
  handleStremio('plugins:stremio:set-profile-access', (_event, profileId, addonId, enabled) => deps.setStremioProfileAccess(
    String(profileId || ''),
    String(addonId || ''),
    enabled === true,
  ), z.tuple([nonEmptyString, nonEmptyString, z.boolean()]));
  handleStremio('plugins:stremio:catalog', (_event, addonId, request) => deps.fetchStremioCatalog(String(addonId || ''), request), z.tuple([nonEmptyString, stremioCatalogRequestSchema]));
  handleStremio('plugins:stremio:meta', (_event, addonId, request) => deps.fetchStremioMeta(String(addonId || ''), request), z.tuple([nonEmptyString, stremioMetaRequestSchema]));
  handleStremio('plugins:stremio:meta-item', (_event, request) => deps.fetchStremioMetaByItem(request), z.tuple([stremioMetaRequestSchema]));
  handleStremio('plugins:stremio:configure', (_event, addonId, revision) => deps.openStremioConfiguration(addonId, revision), z.tuple([nonEmptyString, nonEmptyString]));
  handleStremio('plugins:stremio:source-action', async (event, reference, action, title) => {
    if (action === 'copy-magnet') {
      await clipboard.writeText(deps.stremioMagnetLink(reference));
      return true;
    }
    if (action === 'download') {
      const magnet = deps.stremioMagnetLink(reference, false);
      if (magnet) {
        await shell.openExternal(magnet);
        return true;
      }
    }
    const { lease, filename } = await deps.openStremioExport(reference, title, action === 'download');
    if (action === 'copy-stream') {
      try { await clipboard.writeText(lease.url); }
      catch (error) { lease.release(); throw error; }
      // The copied loopback capability stays available until its normal idle expiry.
      return true;
    }
    const sender = event.sender;
    if (sender.isDestroyed()) { lease.release(); throw new Error('The source window closed.'); }
    return new Promise<boolean>((resolve, reject) => {
      let item: DownloadItem | undefined;
      let finished = false;
      const cleanup = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        sender.session.removeListener('will-download', onDownload);
        sender.removeListener('destroyed', onClosed);
        lease.release();
      };
      const onClosed = () => { item?.cancel(); cleanup(); reject(new Error('The source window closed.')); };
      const onDownload = (_event: Electron.Event, candidate: DownloadItem, contents: WebContents) => {
        if (contents !== sender || candidate.getURL() !== lease.url || candidate.getInitiatorOrigin()) return;
        item = candidate;
        clearTimeout(timer);
        sender.session.removeListener('will-download', onDownload);
        candidate.setSaveDialogOptions({ title: 'Download video', defaultPath: filename });
        candidate.once('done', cleanup);
        resolve(true);
      };
      const timer = setTimeout(() => { item?.cancel(); cleanup(); reject(new Error('The download could not start. Try another source.')); }, 120_000);
      timer.unref();
      sender.once('destroyed', onClosed);
      sender.session.on('will-download', onDownload);
      lease.onRevoke(() => { item?.cancel(); cleanup(); reject(new Error('Source access changed. Choose a source again.')); });
      if (!finished) {
        try { sender.downloadURL(lease.url); }
        catch (error) { cleanup(); reject(error); }
      }
    });
  }, z.tuple([nonEmptyString, z.enum(['copy-stream', 'copy-magnet', 'download']), z.string().trim().min(1).max(256)]));
  handleStremio('plugins:stremio:validate-playback', (_event, reference) => deps.validateStremioPlayback(reference), z.tuple([nonEmptyString]));
  const streamRequests = new Map<string, AbortController>();
  handleStremio('plugins:stremio:service-status', () => deps.stremioServiceStatus(), z.tuple([]));
  handleStremio('plugins:stremio:select-torrent', (_event, reference, index) => deps.selectStremioTorrent(reference, index), z.tuple([nonEmptyString, finiteNumber.int().min(0).max(65535)]));
  handleStremio('plugins:stremio:prepare-torrent', async (event, reference, requestId) => {
    const key = `${event.sender.id}:${requestId}`;
    if (streamRequests.has(key) || streamRequests.size >= 64) throw new Error('Too many pending source requests.');
    const controller = new AbortController();
    const abort = () => controller.abort();
    streamRequests.set(key, controller);
    event.sender.once('destroyed', abort);
    try { return await deps.prepareStremioTorrent(reference, controller.signal); }
    finally { streamRequests.delete(key); event.sender.removeListener('destroyed', abort); }
  }, z.tuple([nonEmptyString, z.string().uuid()]));
  handleStremio('plugins:stremio:cancel-streams', (event, requestId) => {
    streamRequests.get(`${event.sender.id}:${requestId}`)?.abort();
    return true;
  }, z.tuple([z.string().uuid()]));
  handleStremio('plugins:stremio:streams', async (event, addonId, request, requestId) => {
    if (!requestId) return deps.fetchStremioStreams(addonId, request);
    const key = `${event.sender.id}:${requestId}`;
    if (streamRequests.has(key) || streamRequests.size >= 64) throw new Error('Too many pending source requests.');
    const controller = new AbortController();
    const abort = () => controller.abort();
    streamRequests.set(key, controller);
    event.sender.once('destroyed', abort);
    try { return await deps.fetchStremioStreams(addonId, request, controller.signal); }
    finally { streamRequests.delete(key); event.sender.removeListener('destroyed', abort); }
  }, z.tuple([nonEmptyString, stremioStreamRequestSchema, z.string().uuid().optional()]));
  handleStremio('plugins:stremio:subtitles', (_event, addonId, request) => deps.fetchStremioSubtitles(String(addonId || ''), request), z.tuple([nonEmptyString, stremioStreamRequestSchema]));
  handleStremio('plugins:stremio:subtitle-download', (_event, token) => deps.downloadStremioSubtitle(String(token || '')), z.tuple([z.string().uuid()]));
  handleStremio('plugins:stremio:item-key', (_event, type, providerId) => deps.issueStremioItemKey(String(type || ''), String(providerId || '')), z.tuple([z.enum(['movie', 'series']), z.string().max(32)]));
  handleStremio('plugins:stremio:configuration', (_event, addonId) => deps.getStremioAddonConfiguration(String(addonId || '')), z.tuple([nonEmptyString]));
  handleStremio('plugins:stremio:edit-url', (_event, addonId, revision) => deps.getStremioManifestUrl(addonId, revision), z.tuple([nonEmptyString, nonEmptyString]));
  handleStremio('plugins:stremio:save-configuration', (_event, addonId, values) => deps.saveStremioAddonConfiguration(String(addonId || ''), values), z.tuple([nonEmptyString, boundedIpcRecord(z.unknown(), 128, 262_144)]));
  handleStremio('plugins:stremio:audit', (_event, addonId, limit) => deps.listStremioPluginAudit(String(addonId || ''), limit), z.tuple([nonEmptyString, finiteNumber.int().positive().max(1_000).optional()]));

  handle('settings:save', (_event, settings) => {
    deps.authorizeSettingsWrite();
    const previousSettings = deps.loadSettings();
    deps.saveSettings({
      ...previousSettings,
      ...sanitizeRendererSettingsPatch(settings),
    });
    deps.onSettingsSaved?.(previousSettings, deps.loadSettings());
    deps.syncLanAdvertisement();
    return true;
  }, z.tuple([rendererSettingsPatchSchema]));

  handleNoArgs('server:unified-state', () => deps.getUnifiedDesktopServerState());
  handle('server:configure-owner', (_event, input) => deps.configureUnifiedDesktopOwner(input), z.tuple([
    z.object({
      name: z.string().max(8192).trim().min(1).max(80),
      password: z.string().max(8192).min(8).max(256),
    }),
  ]));
  handleNoArgs('server:open-admin', () => deps.openUnifiedDesktopAdmin());

  handle('metadata:test-keys', (_event, keys: Record<string, string>) => {
    deps.authorizeSettingsWrite();
    return deps.testMetadataKeys(keys || {});
  }, z.tuple([metadataKeysSchema]));
  handle('metadata:refresh-incomplete', (_event, mediaId: string) => {
    deps.authorizeSettingsWrite();
    return deps.refreshIncompleteMetadata(String(mediaId || ''));
  }, z.tuple([nonEmptyString]));
  handle('metadata:provider-request', (_event, request) => deps.requestMetadataProvider(request), z.tuple([metadataProviderRequestSchema]));
  handle('metadata:streaming-providers', (_event, mediaId: string) => deps.getStreamingProviders(mediaId), z.tuple([nonEmptyString]));
  handleNoArgs('mpv:availability', () => libMpvAvailability());

  handleNoArgs('mpv:refresh-availability', () => libMpvAvailability(true));

  handle('mpv:start', async (event, filePath, options) => {
    const requestedPath = String(filePath || '');
    const addon = parseAddonPlaybackReference(requestedPath);
    if (parseExternalPlaybackReference(requestedPath)) throw new Error('Remote media requires an addon playback session.');
    if (addon && !deps.openAddonPlayback) throw new Error('Addon playback is unavailable.');
    const lease = addon ? deps.openAddonPlayback?.(requestedPath) : undefined;
    try {
      const mediaPath = lease?.url || requestedPath;
      if (!lease) { deps.authorizeMediaPath(mediaPath); deps.assertLocalMediaPath(mediaPath); }
      for (const subtitleFile of options?.subtitleFiles || []) {
        deps.authorizeMediaPath(subtitleFile.path);
        deps.assertLocalMediaPath(subtitleFile.path);
        deps.assertSubtitleCanAccessMediaPath?.(requestedPath, subtitleFile.path);
      }
      const result = await startLibMpvPlayback(event.sender, mediaPath, options, { onDispose: lease?.release });
      if (lease) {
        if (result.ok && result.sessionId) lease.onRevoke(() => { stopLibMpvPlayback(result.sessionId); });
        else lease.release();
      }
      return result;
    } catch (error) { lease?.release(); throw error; }
  }, z.tuple([nonEmptyString, mpvStartOptionsSchema.optional()]));

  handle(
    'mpv:command',
    (_event, sessionId, command) => commandLibMpvPlayback(sessionId, command),
    z.tuple([nonEmptyString, playbackCommandSchema]),
  );

  handle('mpv:stop', (_event, sessionId) => stopLibMpvPlayback(sessionId), z.tuple([nonEmptyString]));

  handle('libvlc:diagnostics', (event, sessionId) =>
    readLibVlcDiagnostics(event.sender, sessionId), z.tuple([nonEmptyString]));

  handle('libvlc:availability', () => libVlcAvailability(), z.tuple([]));

  handle('libvlc:refresh-availability', () => refreshLibVlcAvailability(), z.tuple([]));

  handle('libvlc:start', (event, filePath, rawOptions) => {
    const requestedPath = String(filePath || '');
    const addon = parseAddonPlaybackReference(requestedPath);
    const iptvReference = parseIptvPlaybackReference(requestedPath);
    if (parseExternalPlaybackReference(requestedPath)) throw new Error('Remote media requires an addon playback session.');
    if (addon && !deps.openAddonPlayback) throw new Error('Addon playback is unavailable.');
    const lease = addon ? deps.openAddonPlayback?.(requestedPath) : undefined;
    try {
      const mediaPath = lease?.url || (iptvReference
        ? deps.resolveIptvStreamUrl(iptvReference.sourceId, iptvReference.channelId) : requestedPath);
      if (!mediaPath) throw new Error('That live TV channel is no longer available.');
      if (iptvReference) {
        if (new URL(mediaPath).protocol !== 'https:') throw new Error('Remote LibVLC streams must use https.');
      } else if (!lease) {
        deps.authorizeMediaPath(mediaPath);
        deps.assertLocalMediaPath(mediaPath);
      }
      const options = rawOptions ?? {};
      for (const subtitleFile of options.subtitleFiles || []) {
        deps.authorizeMediaPath(subtitleFile.path);
        deps.assertLocalMediaPath(subtitleFile.path);
        deps.assertSubtitleCanAccessMediaPath?.(requestedPath, subtitleFile.path);
      }
      const result = startLibVlcPlayback(event.sender, mediaPath, options, {
        allowRemoteHttps: Boolean(iptvReference), addonRelay: Boolean(lease), onDispose: lease?.release,
      });
      if (lease) {
        if (result.ok && result.sessionId) lease.onRevoke(() => { stopLibVlcPlayback(result.sessionId); });
        else lease.release();
      }
      return result;
    } catch (error) { lease?.release(); throw error; }
  }, z.tuple([nonEmptyString, playbackStartOptionsSchema.optional()]));

  handle('libvlc:command', (_event, sessionId, command) =>
    commandLibVlcPlayback(sessionId, command),
  z.tuple([nonEmptyString, playbackCommandSchema]));

  handle('libvlc:stop', (_event, sessionId) =>
    stopLibVlcPlayback(sessionId), z.tuple([nonEmptyString]));

  handle('libvlc:sync-surface', (event) =>
    syncLibVlcPlaybackSurface(event.sender) || syncLibMpvPlaybackSurface(event.sender), z.tuple([]));

  handle('libvlc:set-fullscreen-transition', (event, transitioning, waitForFinalViewport) =>
    setLibVlcPlaybackFullscreenTransition(
      event.sender,
      Boolean(transitioning),
      waitForFinalViewport === undefined ? true : Boolean(waitForFinalViewport),
    ) || setLibMpvPlaybackFullscreenTransition(event.sender, Boolean(transitioning)),
  z.tuple([z.boolean(), z.boolean().optional()]));

  handle('libvlc:set-viewport', (event, viewport) => {
    return setLibVlcPlaybackViewport(event.sender, viewport)
      || setLibMpvPlaybackViewport(event.sender, viewport);
  }, z.tuple([playbackViewportSchema]));

  // The window uses titleBarStyle 'hiddenInset', so the macOS traffic lights
  // float over whatever is beneath them — in the player that is the video.
  // Tie them to the player's own chrome so they fade out with the controls
  // instead of sitting permanently on top of the picture.
  handle('window:set-chrome-visible', (event, visible) => {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    if (!ownerWindow || ownerWindow.isDestroyed()) return false;
    if (process.platform !== 'darwin') return false;
    ownerWindow.setWindowButtonVisibility(Boolean(visible));
    return true;
  }, z.tuple([z.boolean()]));

  handle('window:set-playback-aspect', (event, sessionId, ratio) => {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    if (!ownerWindow || ownerWindow.isDestroyed()) return false;
    return setPlaybackWindowAspect(ownerWindow, sessionId, ratio);
  }, z.tuple([z.string().min(1).max(200), finiteNumber.min(0.1).max(10).nullable()]));

  handleNoArgs('network:status', () => {
    const status = buildNetworkStatus(deps);
    return { ...status, deviceName: status.deviceName || os.hostname() };
  });

  handle('network:discover-peers', async (_event, timeoutMs?: number) => {
    const settings = deps.loadSettings();
    try {
      return await deps.discoverLanPeers(Number(timeoutMs) || 2500, settings.localNetworkDeviceId);
    } catch (error) {
      console.warn('[mdns] discover failed:', error);
      return [];
    }
  }, z.tuple([finiteNumber.positive().max(30_000).optional()]));

  handle('network:remote-connect', (_event, baseUrl, code, certFingerprint) => {
    const settings = deps.loadSettings();
    return deps.connectRemoteLibrary(String(baseUrl || ''), String(code || ''), {
      name: settings.localNetworkDeviceName || os.hostname(),
    }, String(certFingerprint || ''));
  }, z.tuple([nonEmptyString, z.string().max(8192), z.string().max(8192).optional()]));

  handle('network:remote-request', (_event, pathname, request) =>
    deps.requestRemoteLibrary(String(pathname || ''), request),
  z.tuple([nonEmptyString, remoteLibraryRequestSchema.optional()]));

  handleNoArgs('network:remote-session', () => deps.getRemoteLibrarySession());

  handle('network:remote-disconnect', (_event, revoke) =>
    deps.disconnectRemoteLibrary(Boolean(revoke)), z.tuple([z.boolean().optional()]));

  handle('network:revoke-paired-device', (_event, deviceId: string) => {
    deps.authorizeSettingsWrite();
    const settings = deps.loadSettings();
    const pairedDevices = settings.localNetworkPairedDevices || [];
    const revoked = pairedDevices.find((device) => device.id === deviceId);
    if (!revoked) return pairedDevices;
    const remaining = pairedDevices.filter((device) => device.id !== revoked.id);
    deps.revokeDeviceProfileAccess(revoked.id);
    deps.saveSettings({ ...settings, localNetworkPairedDevices: remaining });
    return remaining;
  }, z.tuple([nonEmptyString]));

  handleNoArgs('profiles:list', () => deps.listProfiles());
  handleNoArgs('profiles:choose-avatar', () => deps.chooseProfileAvatar());
  handleNoArgs('profiles:get-active', () => deps.getActiveProfileState());
  handleNoArgs('profiles:lock', () => deps.lockProfile());
  handle('profiles:create', (_event, input) => deps.createProfile(input || { name: '' }), z.tuple([profileCreateSchema]));
  handle('profiles:update', (_event, profileId: string, patch) => deps.updateProfile(String(profileId || ''), patch || {}), z.tuple([nonEmptyString, profileUpdateSchema]));
  handle('profiles:delete', (_event, profileId: string) => deps.deleteProfile(profileId), z.tuple([nonEmptyString]));
  handle('profiles:export', (_event, profileId: string) => deps.exportProfile(profileId), z.tuple([nonEmptyString]));
  handleNoArgs('profiles:import', () => deps.importProfile());
  handle('profiles:select', (_event, profileId: string, pin?: string) => deps.selectProfile(profileId, pin), z.tuple([nonEmptyString, z.string().max(8192).optional()]));
  handleNoArgs('profiles:select-guest', () => deps.selectGuestProfile());
  handle('profiles:reorder', (_event, profileIds) => deps.reorderProfiles(profileIds), z.tuple([z.array(nonEmptyString).max(1024)]));
  handle('profiles:pin', (_event, profileId, pin) => deps.changeProfilePin(profileId, pin), z.tuple([nonEmptyString, z.string().max(8192).nullable()]));
  handle('profiles:reset-owner', (_event, confirmation) => deps.resetOwnerProfile(confirmation), z.tuple([z.string().max(8192)]));
  handle('profiles:set-auto-sign-in', (_event, enabled) => deps.setAutomaticSignIn(enabled), z.tuple([z.boolean()]));
  handleNoArgs('profile-preferences:get', () => deps.getProfilePreferences());
  handle('profile-preferences:save', (_event, patch, expectedProfileId) => deps.saveProfilePreferences(patch || {}, expectedProfileId), z.tuple([profilePreferencesSchema, z.string().max(8192).optional()]));
  handle('profile-restrictions:get', (_event, profileId) => deps.getProfileRestrictions(String(profileId || '')), z.tuple([nonEmptyString]));
  handle('profile-restrictions:save', (_event, profileId, input) => deps.saveProfileRestrictions(String(profileId || ''), input), z.tuple([nonEmptyString, profileRestrictionsInputSchema]));
  handle('profile-lists:get', (_event, kind) => deps.getProfileLists(kind), z.tuple([profileListKindSchema.optional()]));
  handle('profile-lists:set', (_event, mediaId, kind, present, expectedProfileId) => deps.setProfileListEntry(String(mediaId || ''), kind, Boolean(present), expectedProfileId), z.tuple([nonEmptyString, profileListKindSchema, z.boolean(), z.string().max(8192).optional()]));
  handle('progress:get', (_event, filePath?: string) => filePath ? deps.getProgress(filePath) : deps.getAllProgress(), z.tuple([z.string().max(8192).optional()]));
  handle('progress:save', (_event, filePath: string, position: number, duration: number, expectedProfileId?: string) =>
    deps.saveProgress(filePath, position, duration, expectedProfileId), z.tuple([
    nonEmptyString,
    finiteNumber.nonnegative(),
    finiteNumber.nonnegative(),
    z.string().max(8192).optional(),
  ]));
  handle('progress:import', (_event, progress: Record<string, number | { position?: number; duration?: number; updatedAt?: number }>, expectedProfileId?: string) => {
    deps.importProgress(progress || {}, expectedProfileId);
    return true;
  }, z.tuple([boundedIpcRecord(progressImportValueSchema, 100_000, 16_000_000), z.string().max(8192).optional()]));
  handle('playback-track-preferences:get', (_event, scope?: string) => deps.getPlaybackTrackPreferences(scope), z.tuple([z.string().max(8192).optional()]));
  handle('playback-track-preferences:save', (_event, scope: string, preferences, expectedProfileId) =>
    deps.savePlaybackTrackPreferences(scope, preferences || {}, expectedProfileId), z.tuple([nonEmptyString, playbackTrackPreferencesSchema, z.string().max(8192).optional()]));
  handle('playback:segments:get', (_event, request: MediaSegmentRequest) =>
    deps.getMediaSegments(request || { mediaId: '' }), z.tuple([mediaSegmentRequestSchema]));
  handle('playback:segments:save-manual', (_event, input: ManualMediaSegmentInput) => {
    deps.authorizeSettingsWrite();
    return deps.saveManualMediaSegment(input);
  }, z.tuple([manualMediaSegmentSchema]));
  handle('playback:segments:delete-manual', (_event, input: MediaSegmentRequest & { candidateId?: string; type: ManualMediaSegmentInput['type'] }) => {
    deps.authorizeSettingsWrite();
    return deps.deleteManualMediaSegment(input);
  }, z.tuple([mediaSegmentRequestSchema.extend({ candidateId: z.string().max(8192).optional(), type: mediaSegmentTypeSchema })]));
  handle('playback:segments:undo-manual', (_event, input: MediaSegmentRequest & { candidateId?: string; type: ManualMediaSegmentInput['type'] }) => {
    deps.authorizeSettingsWrite();
    return deps.undoManualMediaSegment(input);
  }, z.tuple([mediaSegmentRequestSchema.extend({ candidateId: z.string().max(8192).optional(), type: mediaSegmentTypeSchema })]));
  handle('playback:segments:manage-list', (_event, request) => {
    deps.authorizeSettingsWrite();
    return deps.getManagedMediaSegments(request ? {
      mediaId: request.mediaId ? String(request.mediaId).slice(0, 240) : undefined,
      season: request.season === undefined ? undefined : Math.max(0, Math.floor(Number(request.season) || 0)),
      episode: request.episode === undefined ? undefined : Math.max(0, Math.floor(Number(request.episode) || 0)),
    } : undefined);
  }, z.tuple([mediaSegmentRequestSchema.partial().optional()]));
  handle('playback:segments:manage-update', (_event, candidateId, patch) => {
    deps.authorizeSettingsWrite();
    const status = patch?.status === 'active' || patch?.status === 'review' || patch?.status === 'rejected' ? patch.status : undefined;
    const type = patch?.type === 'intro' || patch?.type === 'recap' || patch?.type === 'outro' || patch?.type === 'credits' || patch?.type === 'preview' ? patch.type : undefined;
    return deps.updateManagedMediaSegment(String(candidateId || '').slice(0, 240), { status, type });
  }, z.tuple([nonEmptyString.max(240), z.object({
    status: z.enum(['active', 'review', 'rejected']).optional(),
    type: mediaSegmentTypeSchema.optional(),
  })]));
  handle('playback:segments:manage-erase', (_event, request) => {
    deps.authorizeSettingsWrite();
    return deps.eraseManagedMediaSegments({
      mediaId: String(request?.mediaId || '').slice(0, 240),
      season: request?.season === undefined ? undefined : Math.max(0, Math.floor(Number(request.season) || 0)),
      episode: request?.episode === undefined ? undefined : Math.max(0, Math.floor(Number(request.episode) || 0)),
    });
  }, z.tuple([mediaSegmentRequestSchema]));
  // The FFmpeg activity lease governs transcoder scheduling only. System media
  // ownership is published separately on `media-control:publish` so neither can
  // silently move the other.
  handle('playback:activity', (event, key: string, active: boolean, label?: string) => {
    const owner = event.sender;
    if (owner.isDestroyed()) return false;
    const keys = rendererPlaybackLeases.get(owner.id);
    const scopedKey = scopedPlaybackLeaseKey(owner.id, key);
    if (active) {
      if (!keys?.has(key) && (keys?.size ?? 0) >= MAX_RENDERER_PLAYBACK_LEASES_PER_OWNER) return false;
      const ownedKeys = watchPlaybackLeaseOwner(owner);
      deps.setPlaybackActivityLease(scopedKey, true, label);
      ownedKeys.add(key);
    } else if (keys?.delete(key)) {
      deps.setPlaybackActivityLease(scopedKey, false);
    }
    return true;
  }, z.tuple([playbackActivityKeySchema, z.boolean(), z.string().max(8192).optional()]));

  handle('media-control:publish', (event, snapshot) =>
    publishMediaSessionSnapshot(event.sender, snapshot), z.tuple([mediaSessionSnapshotSchema]));

  handleNoArgs('media-control:release', (event) => releaseMediaSession(event.sender));
  handleNoArgs('playback:analysis:status', () => {
    deps.authorizeSettingsWrite();
    return deps.getLocalSegmentAnalysisStatus();
  });
  handle('playback:analysis:season', (_event, mediaId: string, season: number) => {
    deps.authorizeSettingsWrite();
    return deps.analyzeLocalSegmentSeason(
      String(mediaId || '').slice(0, 240),
      Number.isFinite(Number(season)) ? Math.max(0, Math.floor(Number(season))) : 1,
    );
  }, z.tuple([nonEmptyString.max(240), finiteNumber.nonnegative()]));
  handle('playback:analysis:run', (_event, scope) => {
    deps.authorizeSettingsWrite();
    return deps.runLocalSegmentAnalysis(scope ? {
      mediaId: scope.mediaId ? String(scope.mediaId).slice(0, 240) : undefined,
      season: scope.season === undefined || !Number.isFinite(Number(scope.season)) ? undefined : Math.max(0, Math.floor(Number(scope.season))),
      episode: scope.episode === undefined || !Number.isFinite(Number(scope.episode)) ? undefined : Math.max(0, Math.floor(Number(scope.episode))),
      mode: scope.mode === 'quick' ? 'quick' : scope.mode === 'full' ? 'full' : undefined,
    } : undefined);
  }, z.tuple([z.object({
    mediaId: z.string().max(240).optional(),
    season: finiteNumber.nonnegative().optional(),
    episode: finiteNumber.nonnegative().optional(),
    mode: z.enum(['quick', 'full']).optional(),
  }).optional()]));
  handle('playback:analysis:cancel', (_event, request) => {
    deps.authorizeSettingsWrite();
    return deps.cancelLocalSegmentAnalysis(request ? {
      jobKey: request.jobKey ? String(request.jobKey).slice(0, 128) : undefined,
      kind: request.kind === 'manual' ? 'manual' : undefined,
    } : undefined);
  }, z.tuple([z.object({
    jobKey: z.string().max(128).optional(),
    kind: z.literal('manual').optional(),
  }).optional()]));
  handleNoArgs('playback:analysis:pause', () => {
    deps.authorizeSettingsWrite();
    return deps.pauseLocalSegmentAnalysis();
  });
  handleNoArgs('playback:analysis:resume', () => {
    deps.authorizeSettingsWrite();
    return deps.resumeLocalSegmentAnalysis();
  });
  handleNoArgs('playback:analysis:cleanup', () => {
    deps.authorizeSettingsWrite();
    return deps.cleanupLocalSegmentAnalysis();
  });
  handleNoArgs('playback:analysis:rebuild', () => {
    deps.authorizeSettingsWrite();
    return deps.rebuildLocalSegmentAnalysis();
  });
  handle('artwork:get', (_event, mediaId: string) => deps.customArtworkForRenderer(mediaId), z.tuple([nonEmptyString]));
  handle('artwork:save', (_event, mediaId: string, target: string, dataUrl: string) => {
    deps.authorizeSettingsWrite();
    deps.saveCustomArtwork(mediaId, target, dataUrl);
    return deps.customArtworkForRenderer(mediaId);
  }, z.tuple([nonEmptyString, nonEmptyString, z.string().max(25 * 1024 * 1024)]));
  handle('artwork:official-candidates', (_event, mediaId: string) => {
    deps.authorizeSettingsWrite();
    return deps.getOfficialMetadataCandidates(mediaId);
  }, z.tuple([nonEmptyString]));
  handle('artwork:apply-official', (_event, mediaId: string, candidate: OfficialMetadataCandidate, target?: OfficialMetadataApplyTarget) => {
    deps.authorizeSettingsWrite();
    return deps.applyOfficialMetadataCandidate(mediaId, candidate, target);
  }, z.tuple([nonEmptyString, artworkCandidateSchema, z.enum(['all', 'poster', 'cover', 'logo', 'summary', 'episodes']).optional()]));
  handle('artwork:refresh-official', (_event, mediaId: string, target?: OfficialArtworkRefreshTarget) => {
    deps.authorizeSettingsWrite();
    return deps.refreshOfficialArtwork(mediaId, target);
  }, z.tuple([nonEmptyString, z.enum(['all', 'poster', 'cover', 'logo']).optional()]));
  handle('artwork:playback-logo', (_event, mediaId: string) => deps.getPlaybackLogo(mediaId), z.tuple([nonEmptyString]));
  handle('artwork:import', (_event, entries: Record<string, Record<string, string>>) => {
    deps.authorizeSettingsWrite();
    deps.importCustomArtwork(entries || {});
    return true;
  }, z.tuple([z.record(z.string(), z.record(z.string(), z.string()))]));
  handleNoArgs('database:backup', () => { deps.authorizeSettingsWrite(); return deps.backupDatabase(); });
  handleNoArgs('database:clear', async () => {
    deps.authorizeSettingsWrite();
    await deps.clearAppData();
    return deps.libraryIndexForRenderer();
  });
  handle('shell:open-external', (_event, url: string): OpenExternalResult => {
    return shell.openExternal(externalBrowserUrl(url));
  }, z.tuple([nonEmptyString]));
  const openFolderPath = async (filePath: string) => {
    const target = String(filePath || '').trim();
    if (!target) throw new Error('A local path is required.');
    if (/^[a-z]+:\/\//i.test(target)) throw new Error('Only local paths can be opened in the file manager.');
    const resolvedTarget = path.resolve(target);
    authorizeFolderReveal(resolvedTarget, deps.authorizeMediaPath, deps.authorizeSettingsWrite);
    let existingTarget = resolvedTarget;
    const root = path.parse(resolvedTarget).root;
    while (!fs.existsSync(existingTarget)) {
      const parent = path.dirname(existingTarget);
      if (parent === existingTarget || parent === root) {
        throw new Error('That file or folder is no longer available.');
      }
      authorizeFolderReveal(parent, deps.authorizeMediaPath, deps.authorizeSettingsWrite);
      existingTarget = parent;
    }

    if (existingTarget !== resolvedTarget || fs.statSync(existingTarget).isDirectory()) {
      const error = await shell.openPath(existingTarget);
      if (error) throw new Error(error);
    } else {
      shell.showItemInFolder(existingTarget);
    }
    return true;
  };
  handle('shell:open-folder-path', (_event, filePath: string) => openFolderPath(filePath), z.tuple([nonEmptyString]));
  handleNoArgs('updates:get-state', () => deps.getUpdateState());
  handleNoArgs('updates:check', () => deps.checkForUpdates());
  handleNoArgs('updates:install', () => {
    const updateState = deps.getUpdateState();
    if (updateState.status !== 'downloaded') return updateState;
    return deps.installDownloadedUpdate();
  });

  handleNoArgs('media:ffmpeg-available', () => ffmpegAvailability(deps.findFFmpeg, deps.getTranscodeCapabilities));

  // Use the same permission check and shared probe as normal playback. A
  // foreground request can join a probe already in flight. Never queue a
  // backlog of speculative work or transfer its track metadata to the window.
  let preparingEpisode = false;
  handle('media:prepare-next', async (_event, filePath: string) => {
    if (preparingEpisode || !deps.canPrepareNextEpisode(filePath)) return;
    deps.authorizeMediaPath(filePath);
    preparingEpisode = true;
    try {
      await deps.probeMedia(filePath);
      if (!deps.canPrepareNextEpisode(filePath)) return;
      deps.authorizeMediaPath(filePath);
      const handle = await fs.promises.open(filePath, 'r');
      try {
        // Warm only the container header in the OS cache. Never open a second decoder.
        if ((await handle.stat()).isFile()) await handle.read(Buffer.allocUnsafe(512 * 1024), 0, 512 * 1024, 0);
      } finally { await handle.close(); }
    } finally {
      preparingEpisode = false;
    }
  }, z.tuple([nonEmptyString]));

  handle('media:probe', (_event, filePath: string) => deps.safeResult(() => {
    deps.authorizeMediaPath(filePath);
    return deps.probeMedia(filePath);
  }), z.tuple([nonEmptyString]));

  handle('media:start-transcode', (_event, filePath: string, options?: TranscodeOptions) =>
    deps.safeResult(async () => {
      deps.authorizeMediaPath(filePath);
      return deps.startTranscode(filePath, options || {}, `http://127.0.0.1:${deps.getMediaServerPort()}`);
    }), z.tuple([nonEmptyString, transcodeOptionsSchema.optional()]),
  );
  handle('media:stop-transcode', (_event, sessionId: string) => deps.safeResult(() => deps.stopTranscode(sessionId)), z.tuple([nonEmptyString]));
}
