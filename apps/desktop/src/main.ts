import { createLibraryMonitor } from './main/libraryMonitor.ts';
import { desktopWork } from './main/desktopWorker.ts';
import { editMetadata, editHistory, maintenanceStore } from './main/metadataEdits.ts';
import { LibraryJobs } from './main/libraryJobs.ts';
import type { MaintenanceRequest, MaintenanceReport } from './shared/maintenance.ts';
import { scanMetrics, startScanMetrics, measureScanWork } from './main/scanning/scanMetrics.ts';
import { measureStorage } from './main/storageUsage.ts';
import type { DesktopPerformance, PerformanceAction } from './shared/desktopPerformance.ts';
import { startMemoryMetrics } from './main/memoryMetrics.ts';
import { discoverLibraryRoot, inspectLibraryRoot, scannerBinaryPath, type DiscoveryEngine } from './main/scanning/discover.ts';
import { collectArtworkSourcesForCache } from './main/artworkCache';
import { canCheckUnchangedRoot, reusableChildFolders } from './main/scanning/quickScanCache';
import { scanInventory, type DiscoveryInventory } from './main/scanning/inventory.ts';
import { isCurrentScanCommit, planScanDelta, scanCommits } from './main/scanning/scanPersistence.ts';
import { hasScannerProcesses, stopScannerProcesses } from './main/scanning/rustScannerClient.ts';
import { createPhotoLibraryService } from './main/photoLibraryService.ts';
import { createMediaLibrariesService } from './main/mediaLibrariesService.ts';
import {
  app,
  BrowserWindow,
  dialog,
  nativeImage,
  powerMonitor,
  protocol,
  net,
  session,
  shell,
} from 'electron';
import type { OpenDialogOptions } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import squirrelStartup from 'electron-squirrel-startup';
import { recordPlaybackDiagnostic } from './main/playbackDiagnostics.ts';
import { startMainThreadWatchdog } from './main/mainThreadWatchdog.ts';
import { startProviderHealthStore } from './main/providerHealthStore.ts';
import { initializeStartupTimings, recordStartupMark, flushStartupTimings, waitForFirstLibraryRender } from './main/startupTiming.ts';

import {
  LOCAL_ACCESS_HEADER,
  LOCAL_ACCESS_QUERY_PARAM,
  allowedCorsOrigin,
  createLocalAccessToken,
  describeErrorForLog,
} from './main/serverSecurity';
import { isTrustedIpcSender } from './main/trustedIpcSender.ts';
import { initializePlaybackPowerMonitoring, isMediaSessionPlaying, releaseAllMediaSessions } from './main/systemMediaKeys.ts';
import { createIdleMemoryTrimmer, lowMemory, IDLE_POLL_INTERVAL_MS, IDLE_TRIM_AFTER_SECONDS } from './main/idleMemoryTrim.ts';
import { probeCacheStats, trimSharedProbeCache } from './main/sharedProbeCache';
import {
  destroyLanDiscovery,
  discoverLanPeers,
} from './main/lanDiscovery';
import { findFFmpeg, findFFprobe, getTranscodeCapabilities } from './main/mediaBinaries';
import {
  assertLocalMediaPath,
  probeMedia,
} from './main/mediaProbe';
import type { ApiResult } from './main/mediaTypes';
import {
  cleanupOldTranscodes,
  startTranscode,
  stopAllTranscodes,
  stopTranscodesForScope,
  stopTranscode,
} from './main/transcodeManager';
import { cachedProbeMediaFile, probeMediaFileAsync, warmProbeMediaFile } from './main/mediaProbeFile';
import { decodeDataUrl, readJsonBody, safeEndResponse, writeJson } from './main/httpResponses';
import { parseRequiredJson, profileExportSchema } from './main/runtimeValidation.ts';
import { browserPlaybackPlan, needsBrowserTranscoding } from './main/transcodeDecision';
import { createLanSecurity, type LanPairingApprovalPrompt } from './main/lanSecurity';
import { isIpcOnlyHttpRoute } from './main/lanRoutePolicy';
import { isTrustedRendererHttpOrigin } from './main/rendererHttpAccess';
import { rendererConnectSources } from './main/rendererSecurityPolicy.ts';
import { MEDIA_PROTOCOL_SCHEMES, mediaSchemePrivileges } from './main/loomtvProtocol.ts';
import { PACKAGED_RENDERER_ORIGIN, isPackagedRendererUrl, packagedRendererAssetPath } from './main/rendererProtocol.ts';
import { migrateRendererStorage } from './main/rendererStorageMigration.ts';
import { getMetadataApiKey, loadSettings, saveSettings } from './main/settings';
import { hasNativePlaybackSession, refreshNativePlaybackDisplaySleepTimeout } from './main/nativePlaybackPower';
import { createArtworkUrls } from './main/artworkUrls';
import { clearOversizedHttpCacheOnce, httpDiskCacheSwitch } from './main/httpCacheBudget.ts';
import { pruneObsoleteData } from './main/dataRetention.ts';
import {
  CLEANUP_REASON_LABELS,
  createCleanupStore,
  discoverCleanup,
  withoutRemovedSubtitles,
  type CleanupCandidate,
  type EmbeddedTrack,
  type SubtitleTools,
} from './main/libraryCleanup.ts';
import { createDesktopIndexReader } from './main/libraryIndexFingerprint.ts';
import {
  registerResource,
  setResourceRegistryCatalogGeneration,
  resourceEvictionCount,
  registeredResourceCount,
} from './main/resourceRegistry';
import { isImageFileName, isMacSidecarFile, isSubtitleFileName, isVideoFileName } from './main/fileClassification';
import { createArtworkFinders } from './main/artworkFinders';
import {
  flattenLibraryFolders,
  getLibraryFolderStatus,
  isNetworkLikePath,
  refreshFolderStatuses,
  libraryFolderStatusesFor,
  normalizeLibraryFolderGroups,
} from './main/libraryFolders';
import {
  fetchJikanEpisodesForLocalAnimeSeasons,
} from './main/scanClassification';
import { registerIpcHandlers } from './main/ipcHandlers';
import { createIptvService } from './main/iptv/iptvService.ts';
import { detectExternalMoves } from './main/scanning/externalMoves.ts';
import { buildIptvPlaybackReference, parseIptvPlaybackReference } from './shared/iptvPlayback.ts';
import { createRenameExecutor, followScannedMoves, type LoggedOperation, type RenameBatchRecord } from './main/fileRename/renameExecutor.ts';
import { organizationPreview } from './main/fileRename/organizationPreview.ts';
import { createFileSettling } from './main/fileRename/fileSettling.ts';
import { createOriginalNameStore } from './main/fileRename/originalNames.ts';
import { assertLibraryPath, createImportInventory, inventoryIdentity, within } from './main/fileRename/importInventory.ts';
import {
  confirmationIsFresh,
  createMatchConfirmationStore,
  evaluateConfirmation,
  gatherConfirmation,
  searchTermsFor,
  type ConfirmationSources,
} from './main/fileRename/matchConfirmation.ts';
import { computeEpisodeUpdates, computeLibraryHealth } from './main/libraryInsights.ts';
import { recordFirstSeen } from './main/libraryFirstSeen.ts';
import { fetchCinemetaMeta, fetchCinemetaMetadataCandidates } from './main/metadata/cinemeta.ts';
import { createScheduleFetchers, readShowSchedules, refreshShowSchedules } from './main/showSchedule.ts';
import { registerDefaultSessionRequestHeaderRule } from './main/requestHeaderPolicy.ts';
import {
  createWindow,
  getMainWindow,
  getMainWindowIpcIdentity,
  getRendererDevServerUrl,
  getTrayIconPath,
  getWindowIconPath,
  isAllowedEmbeddedFrameUrl,
  isRendererAppUrl,
  packagedRendererRoot,
} from './main/windowManager';
import { installPermissionPolicy } from './main/permissionPolicy.ts';
import { VIDEO_EMBED_ORIGINS } from './shared/externalPlayback.ts';
import { libMpvRuntimeSummary as mpvRuntimeSummary, stopAllLibMpvPlayback as stopAllMpvPlayback } from './main/libmpvPlayback';
import { trimIdleLibVlcRuntime } from './main/libvlcWarmup.ts';
import { libVlcRuntimeSummary, stopAllLibVlcPlayback } from './main/libvlcPlayback';
import { createServerTray, destroyServerTray, isServerTrayMenuWindow } from './main/serverTray';
import { startDesktopPresentation } from './main/desktopStartup.ts';
import {
  configureUnifiedDesktopOwner,
  getUnifiedDesktopLanAdvertisement,
  getUnifiedDesktopServerState,
  waitForUnifiedDesktopServerState,
  openUnifiedDesktopAdmin,
  openUnifiedDesktopSetup,
  requiresUnifiedDesktopSetup,
  startUnifiedDesktopServer,
  stopUnifiedDesktopServer,
  type UnifiedDesktopSetupHooks,
} from './main/unifiedDesktopServer.ts';
import { createRemoteLibraryClient } from './main/remoteLibraryClient';
import {
  settingsForRenderer,
  settingsPreferencesForRenderer,
} from './main/rendererSettings';
import {
  getLanMediaServer,
  getLanMediaServerSockets,
  getMediaServer,
  getMediaServerPort,
  getMediaServerSockets,
  setLanMediaServer,
  setMediaServer,
  startMediaServer,
  type MediaServerDependencies,
} from './main/mediaServer';
import { loadOrCreateLanTlsIdentity } from './main/lanTlsIdentity';
import {
  buildUpdateMenu,
  checkForUpdates,
  clearUpdateQuitFallback,
  getUpdateState,
  initAutoUpdater,
  installDownloadedUpdate,
  isUpdateInstalling,
  startUpdateAdapter,
  stopUpdateCheckTimer,
} from './main/autoUpdater';
import { testMetadataKeys } from './main/metadataKeys';
import {
  createLibraryDeliveryProjections,
  stripInlineArtworkFromLibrary,
} from './main/libraryProjections';
import {
  cachedItemsAreComplete,
  createMediaItemId,
} from './main/libraryItemHelpers';
import {
  preserveExistingItemDuringScan,
  repairSeasonFolderItems,
} from './main/libraryScanReconciliation';
import {
  getLocalNetworkAddresses,
  getLocalNetworkNameFast,
  getPrimaryLocalNetworkAddress,
} from './main/networkInfo';
import { closeServerForUpdateInstall } from './main/updateInstall';
import {
  backupDatabase,
  snapshotBeforeChange,
  snapshotDirectory,
  cacheLibraryArtwork,
  cacheArtworkSource,
  removePluginArtworkForAddon,
  clearDatabase,
  clearAllGuestProfiles,
  cancelSegmentAnalysisJobs,
  cleanupOrphanedAnalysisData,
  enqueueSegmentAnalysisJob,
  fingerprintCacheBytes,
  fingerprintCount,
  getSegmentAnalysisInventory,
  getSegmentAnalysisJobCounts,
  getSegmentAnalysisJobs,
  createProfile,
  deleteProfile,
  exportProfileData,
  getAllProgress,
  getManagedSegmentCandidates,
  getMetadataRefreshState,
  getPlaybackTrackPreferences,
  getProgress,
  getProfileLists,
  getProfilePreferences,
  getProfileRestrictions,
  getIptvDatabase,
  getMediaRenameDatabase,
  getStremioAddonConfigurationState,
  importCustomArtwork,
  importProfileData,
  importProgress,
  reorderProfiles,
  updateProfile,
  eraseAutomaticSegmentCandidates,
  loadLibraryFromDatabase,
  loadLibraryItemFromDatabase,
  getVideoDatabaseRevision,
  desktopCatalogWriteStamp,
  resolveCanonicalVideoId,
  remapLibraryMediaReferences,
  recordMetadataRefresh,
  saveCustomArtwork,
  saveLibraryItemToDatabase,
  saveLibraryScanDeltaToDatabase,
  saveLibraryToDatabase,
  savePlaybackTrackPreferences,
  saveProfilePreferences,
  saveProfileRestrictions,
  saveProgress,
  selectDeviceProfile,
  setProfileListEntry,
  saveSegmentAnalysisInventory,
  updateSegmentAnalysisJob,
  updateSegmentCandidate,
  recoverRunningSegmentAnalysisJobs,
  requeueWaitingSegmentAnalysisJobs,
  resetAutomaticAnalysisData,
  loadMetadataOfflineModeFromDatabase,
  migrateLegacyCredentialStorage,
  isProfilesMigrationComplete,
  readCommittedCanonicalMigrationId,
  takeUnreadableSecureSettingsWarning,
  checkpointDatabaseForQuit,
} from './main/database';
import {
  broadcastProfilesChanged,
  broadcastActiveProfileChanged,
  canConfigureInitialOwnerProfile,
  changeProfilePin,
  createAndSelectGuest,
  DESKTOP_DEVICE_ID,
  getDesktopActiveProfileId,
  getDesktopActiveProfileState,
  getActiveProfileState,
  lockProfile,
  prepareDesktopProfileStartup,
  profileSummaries,
  requireDesktopProfileId,
  requireOwner,
  revokeDeviceProfileAccess,
  resolveLanProfileId,
  resetOwnerProfile,
  setDesktopAutomaticSignIn,
  selectDesktopProfile,
} from './main/profileService';
import {
  createDesktopStremioPluginService,
} from './main/stremioPluginServiceDesktop.ts';
import { StremioPluginServiceError } from './main/stremioPluginService.ts';
import { createStremioSubtitleTokens } from './main/stremioSubtitleTokens.ts';
import { createStremioPlayback } from './main/stremioPlayback.ts';
import { createTorrentEngine } from './main/torrentEngine.ts';
import { onDesktopProfileChange } from './main/profileService.ts';
import { resolveArchivePlaybackSource } from './main/archivePlayback.ts';
import type { StremioWireOptions } from './main/stremioPluginWire.ts';
import {
  EMBEDDED_STREMIO_ADDON_IDS,
  OFFICIAL_STREMIO_ADDONS,
  officialStremioAddonId,
  officialStremioManifestUrl,
  parseStremioItemId,
  normalizeStremioManifestLink,
  stremioItemId,
  stremioSourceRevision,
  stremioCatalogResult,
  stremioMetaResult,
  stremioPluginReview,
  stremioPluginSummary,
  stremioStreamResult,
} from './main/stremioPluginWire.ts';
import {
  assertProfileCanAccessPath,
  assertSubtitleCanAccessMediaPath,
  createProgressPathCheck,
  filterLibraryForProfile,
  filterLibraryItemForProfile,
  findProfileLibraryItem,
  profileRestrictionIdentity,
} from './main/contentPolicy.ts';
import {
  cleanMediaTitle,
  isGenericGroupingFolderTitle,
} from './main/metadata/helpers';
import type {
  MediaItem as MetadataMediaItem,
} from './main/metadata/types';
import { fetchOMDbMetadata, fetchOMDbMetadataById, fetchOMDbSeasonEpisodes } from './main/metadata/omdb';
import { fetchTVMetadata, fetchTVMetadataCandidates, fetchTVMetadataById } from './main/metadata/tvmaze';
import { fetchTVDBMetadata, fetchTVDBMetadataById, fetchTVDBMetadataCandidates, searchTVDBIdentity } from './main/metadata/tvdb';
import {
  fetchTMDBMovieMetadata,
  fetchTMDBMovieMetadataById,
  fetchTMDBMovieMetadataCandidates,
  fetchTMDBStreamingProvidersById,
  fetchTMDBTVMetadata,
  fetchTMDBTVMetadataById,
  fetchTMDBTVMetadataCandidates,
} from './main/metadata/tmdb';
import {
  fetchJikanMetadata,
  fetchJikanMetadataCandidates,
} from './main/metadata/jikan';
import { fetchAniListAnimeMetadata } from './main/metadata/anilist';
import {
  fetchFanartMovieArtwork,
  fetchFanartTVArtwork,
} from './main/metadata/fanart';
import { createSkipSegmentService } from './main/skipSegments/service';
import { createLocalSegmentAnalysis } from './main/skipSegments/localAnalysis';
import { createAnalysisCoordinator } from './main/skipSegments/analysisCoordinator';
import { acquireFfmpegToolSlot, isPlaybackActivityActive, managedFfmpegCounts, setPlaybackActivityLease } from './main/ffmpegGovernor';
import {
  createLibraryScanFilesAsync,
} from './main/libraryScanFiles';
import {
  createLibraryScanner,
  type ScanContext,
} from './main/libraryScanner';
import { createMetadataItemBuilders } from './main/metadataItemBuilders.ts';
import { fetchVideoProviderRatings } from './main/metadata/providerRatings.ts';
import {
  createOfficialMetadataService,
} from './main/officialMetadataService.ts';
import { recoverLibraryAtStartup } from './main/recoverLibraryAtStartup.ts';
import { createMetadataProviderGateway } from './main/metadataProviderGateway.ts';
import type {
  AppSettings,
  LibraryData,
  LibraryFolderKind,
  LibraryFolderStatus,
  LibraryScanCache,
  LibraryScanMode,
  LibraryScanProgress,
  ScanCacheFolderKind,
} from './main/appContracts.ts';
export type {
  AppSettings,
  LibraryData,
  LibraryFolderKind,
} from './main/appContracts.ts';

type MediaItem = MetadataMediaItem;

const { extractSeasons, scanEpisodeFiles } = createLibraryScanFilesAsync(probeMediaFileAsync);

const BROKEN_CONSOLE_STREAM_ERRORS = new Set([
  'EPIPE',
  'EIO',
  'EBADF',
  'ECONNRESET',
  'ERR_STREAM_DESTROYED',
]);

function ignoreBrokenConsolePipe(stream: NodeJS.WriteStream): void {
  stream.on('error', (error: NodeJS.ErrnoException) => {
    // Electron can inherit a closed or unavailable stdout/stderr when it is
    // launched from Finder. Logging must never turn that broken descriptor
    // into an uncaught main-process exception.
    if (!error.code || !BROKEN_CONSOLE_STREAM_ERRORS.has(error.code)) throw error;
  });
}

ignoreBrokenConsolePipe(process.stdout);
ignoreBrokenConsolePipe(process.stderr);

if (squirrelStartup) app.quit();

// Enable hardware HEVC (H.265) decoding — allows MKV/HEVC files to be
// remuxed instead of re-encoded, giving near-instant local playback.
// HardwareMediaKeyHandling is deliberately absent: LoomTV's own media session
// lives in the main process, and letting Chromium claim the media keys as well
// would give one app two owners, with the winner decided by whichever
// registered last.
app.commandLine.appendSwitch('enable-features', 'PlatformHEVCDecoderSupport,MediaFoundationH264Encoding');

// Keep Chromium's zero-copy path enabled for normal playback. It avoids an
// unnecessary GPU-to-CPU round trip in the browser fallback. Affected drivers
// retain an explicit compatibility escape hatch for support runs.
const disableZeroCopy = ['1', 'true', 'yes'].includes(
  String(process.env.LOOMTV_DISABLE_ZERO_COPY || '').trim().toLowerCase(),
);
if (disableZeroCopy) app.commandLine.appendSwitch('disable-zero-copy');

app.commandLine.appendSwitch(...httpDiskCacheSwitch());

// Every session, including the tray menu's partition, gets a default-deny
// permission policy before any window can use it. session-created also fires
// for the default session.
app.on('session-created', (createdSession) => {
  installPermissionPolicy(createdSession, { isAppUrl: isRendererAppUrl, isEmbeddedVideoUrl: isAllowedEmbeddedFrameUrl });
});

// Register privileged scheme BEFORE app ready — required for video streaming
protocol.registerSchemesAsPrivileged([
  ...MEDIA_PROTOCOL_SCHEMES.map((scheme) => ({ scheme, privileges: { ...mediaSchemePrivileges, codeCache: scheme === 'loomtv' } })),
]);

const USER_DATA_DIR = app.getPath('userData');
let libraryServiceOnly = process.argv.includes('--library-service');

const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  // Do not merely schedule app.quit() here. Electron keeps executing the
  // current main-process turn until the quit event loop runs, which allowed a
  // losing dev/installer launch to continue into app.whenReady() and create a
  // second server/window. A secondary instance has no resources to clean up;
  // exit immediately before registering any startup handlers.
  app.exit(0);
}

let isAppShuttingDown = false;
initializeStartupTimings(USER_DATA_DIR);
app.on('before-quit', () => { void flushStartupTimings(); });
let primaryWindowStartupReady = false;
let unifiedServerStartup: Promise<void> | null = null;

function showOpenFolderDialog(options: OpenDialogOptions) {
  const win = getMainWindow();
  return win
    ? dialog.showOpenDialog(win, options)
    : dialog.showOpenDialog(options);
}

async function requestLanPairingApproval(request: LanPairingApprovalPrompt): Promise<boolean> {
  // Immediate connection is the default once local-network sharing is enabled.
  // Owners can opt into a confirmation prompt for each new device in Settings.
  if (!loadSettings().localNetworkRequireApproval) return true;

  let win = getMainWindow();
  if (!win || win.isDestroyed()) {
    createWindow();
    win = getMainWindow();
  }
  if (!win || win.isDestroyed()) return false;

  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  const secondsRemaining = Math.max(1, Math.ceil((request.expiresAt - Date.now()) / 1000));
  // Keep the opt-in prompt independent of the transparent video window. A
  // parented macOS sheet can sit above the native player while its buttons are
  // intercepted by the video surface beneath it.
  const result = await dialog.showMessageBox({
    type: 'question',
    title: 'Loom device request',
    message: `${request.deviceName} wants to connect`,
    detail: `Network address: ${request.address}\n\nAllow this device to browse and stream your Loom Media Server library? This request expires in ${secondsRemaining} seconds.`,
    buttons: ['Allow', 'Deny'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  return result.response === 0;
}
const SETTINGS_FILE = path.join(app.getPath('userData'), 'settings.json');
// 20: refresh show years using series providers and reject movie-only OMDb matches.
// 21: re-read episode numbers from filenames instead of embedded track tags.
const SCAN_CACHE_VERSION = 22;
let libraryMutationVersion = 0;
const activeScans = new Set<AbortController>();
const backgroundScans = new Set<AbortController>();
const libraryJobs = new LibraryJobs();
let monitorReady = false;
let automaticSync = true;
let automaticCleanup = true;
function deferBackgroundWork() {
  return (
    isAppShuttingDown ||
    isUpdateInstalling() ||
    isPlaybackActivityActive() ||
    hasNativePlaybackSession() ||
    isMediaSessionPlaying() ||
    isThermallyConstrained() ||
    lowMemory(process.getSystemMemoryInfo()) ||
    (powerMonitor.isOnBatteryPower() && powerMonitor.getSystemIdleTime() < 60)
  );
}
function notifyCatalogChanged() {
  const win = getMainWindow();
  if (win && !win.isDestroyed()) win.webContents.send('library:catalog-changed');
}
const monitor = createLibraryMonitor(async (roots, sweep) => {
  if (!automaticSync || isAppShuttingDown) return true;
  if (libraryJobs.busy || libraryJobs.paused || activeScans.size || deferBackgroundWork()) return false;
  try {
    requireOwner();
  } catch {
    return false;
  }
  const current = loadLibrary();
  const configured = new Set(flattenLibraryFolders(normalizeLibraryFolderGroups(current)));
  const changed = roots.filter((root) => configured.has(root));
  if (!changed.length) return true;
  const version = libraryMutationVersion;
  return libraryJobs.run(sweep ? 'Automatic library sync' : 'Update changed folders', async (signal) => {
    const data = await scanLibrary(current, {
      onlyRoots: new Set(changed),
      mode: 'quick',
      backgroundMetadataRefresh: sweep,
    });
    await libraryJobs.checkpoint(signal);
    if (!automaticSync || deferBackgroundWork()) return false;
    requireOwner();
    if (!saveLibraryFromScan(data, version)) return false;
    notifyCatalogChanged();
    if (sweep) {
      void cacheArtworkNow(data).catch((error) => console.warn('[library] Artwork caching after sync failed:', error));
      return true;
    }
    return changed.every((root) => scanCommits.get(data)?.roots.includes(root));
  });
}, deferBackgroundWork);
function updateMonitoredRoots(data: LibraryData) {
  if (monitorReady && !isAppShuttingDown)
    monitor.update(flattenLibraryFolders(normalizeLibraryFolderGroups(data)), automaticSync);
}

let rulesLoaded = false;
const manualRoots = new Set<string>();
function manualOnly(file: string) {
  if (!rulesLoaded) return true;
  for (const root of manualRoots) if (within(file, root) || within(root, file)) return true;
  return false;
}

let cachedLibrary: LibraryData | null = null;
let libraryLastReadAt = 0;
// Scan error messages live on the snapshot. Keep them across an idle eviction.
let trimmedFolderStatuses: LibraryFolderStatus[] | undefined;
const desktopPlaybackLeases = new Set<string>();

function advanceLibraryMutationVersion(): void {
  libraryMutationVersion++;
  for (const scan of activeScans) scan.abort();
  setResourceRegistryCatalogGeneration(libraryMutationVersion);
}

function saveCustomArtworkAndRefreshCatalog(mediaId: string, target: string, dataUrl: string): void {
  saveCustomArtwork(mediaId, target, dataUrl);
  cachedLibrary = null;
  advanceLibraryMutationVersion();
}

const LOCAL_ACCESS_TOKEN = createLocalAccessToken();
const MAIN_WINDOW_DEV_SERVER_URL = getRendererDevServerUrl();

function getLanRendererUrl(): string | null {
  const address = getPrimaryLocalNetworkAddress();
  if (!address || !MAIN_WINDOW_DEV_SERVER_URL) return null;

  const rendererUrl = new URL(MAIN_WINDOW_DEV_SERVER_URL);
  rendererUrl.hostname = address;
  return rendererUrl.toString();
}

const LAN_RENDERER_URL = getLanRendererUrl();
const ALLOWED_CORS_ORIGINS = new Set<string>(
  [
    PACKAGED_RENDERER_ORIGIN,
    MAIN_WINDOW_DEV_SERVER_URL ? new URL(MAIN_WINDOW_DEV_SERVER_URL).origin : '',
    LAN_RENDERER_URL ? new URL(LAN_RENDERER_URL).origin : '',
  ].filter(Boolean),
);
const remoteLibraryClient = createRemoteLibraryClient();
const RESOURCE_REGISTRY_BOOT_ID = randomUUID();

const {
  isLoopbackRequest,
  getLanServerBase,
  getLanHmacSecret,
  isLanSharingEnabled,
  getLanShareToken,
  buildSignedLanUrl,
  isSignedLanRequestValid,
  authorizeLanRequest,
  authorizeLocalRequest,
  requireLocalOrLanAccess,
  requireStreamAccess,
  flushPairedDeviceTouches,
  handleLanPairRequest,
  handleLanPairStatusRequest,
  handleLanRefreshRequest,
  libraryEtagFor,
  syncLanAdvertisement,
} = createLanSecurity({
  loadSettings,
  saveSettings,
  localAccessToken: LOCAL_ACCESS_TOKEN,
  authorizeLocalBrowserRequest: (reqUrl, req) => {
    // A browser opened at the local /app/ route is another renderer of the
    // desktop host. Keep this fallback loopback-only and exclude routes that
    // are intentionally reserved for validated Electron IPC.
    if (isIpcOnlyHttpRoute(reqUrl.pathname)) return false;
    return isTrustedRendererHttpOrigin({
      headers: req.headers,
      // Direct browser access must be the exact loopback media-server origin;
      // do not widen this local authorization through LAN/dev CORS origins.
      allowedOrigins: new Set<string>(),
      loopbackServerPort: getMediaServerPort(),
    });
  },
  requestPairingApproval: requestLanPairingApproval,
  getLanAdvertisementOverride: getUnifiedDesktopLanAdvertisement,
});

const {
  getLocalImageUrl,
  getLocalThumbnailUrl,
  getRemoteThumbnailUrl,
  getEmbeddedThumbnailUrl,
  isExternalArtworkUrl,
  artworkDeliveryUrl,
  pluginArtworkDeliveryUrl,
  remoteArtworkDeliveryUrl,
  artworkDeliveryUrls,
  customArtworkForRenderer,
  subtitleRecordsForRenderer,
  subtitleRecordsForLocalNetwork,
  orderedArtworkCandidates,
} = createArtworkUrls({
  localAccessToken: LOCAL_ACCESS_TOKEN,
  buildSignedLanUrl,
  registerRemoteResource: (kind, value, scopePath, ownerId) => registerResource(
    getLanHmacSecret(),
    kind,
    value,
    scopePath,
    ownerId,
  ),
});

const {
  getLocalFolderArtworkUrl,
  getLocalMovieArtworkUrl,
  getEmbeddedArtworkUrl,
} = createArtworkFinders({
  getLocalImageUrl,
  getEmbeddedThumbnailUrl,
});

const {
  libraryIndexForLocalNetwork: projectLibraryIndexForLocalNetwork,
  libraryIndexForRenderer: projectLibraryIndexForRenderer,
  libraryItemForLocalNetwork: projectLibraryItemForLocalNetwork,
  libraryItemForRenderer: projectLibraryItemForRenderer,
  libraryForLocalNetwork: projectLibraryForLocalNetwork,
  libraryForRenderer: projectLibraryForRenderer,
} = createLibraryDeliveryProjections({
  artworkDeliveryUrl,
  artworkDeliveryUrls,
  flattenLibraryFolders,
  getRemoteThumbnailUrl,
  libraryFolderStatusesFor,
  localMetadataWithTracks,
  normalizeLibraryFolderGroups,
  progressKeyFor: (filePath) => registerResource(getLanHmacSecret(), 'media', filePath),
  remoteArtworkDeliveryUrl,
  signedStreamUrlForRemote,
  subtitleRecordsForLocalNetwork,
  subtitleRecordsForRenderer,
});

async function safeResult<T>(fn: () => T | Promise<T>): Promise<ApiResult<T>> {
  try {
    const data = await fn();
    return { ok: true, data };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function clearAppData(): Promise<LibraryData> {
  if(libraryJobs.busy||libraryCleanupRunning)throw new Error('Finish or cancel maintenance before clearing app data.');
  monitor.update([],false);
  advanceLibraryMutationVersion();
  await Promise.all([
    stopUnifiedDesktopServer(),
    stopScannerProcesses(),
    stopAllMpvPlayback(),
    stopAllLibVlcPlayback(),
  ]);
  stopAllTranscodes();
  for (const socket of getLanMediaServerSockets()) socket.destroy();
  for (const socket of getMediaServerSockets()) socket.destroy();
  const owner = clearDatabase();
  manualRoots.clear();
  rulesLoaded = true;
  cleanupReview.clear();
  reviewRevision = randomUUID();
  maintenanceMessage = '';
  stremioPluginService.discardCachedState();
  selectDeviceProfile(DESKTOP_DEVICE_ID, owner.id);
  broadcastProfilesChanged();
  broadcastActiveProfileChanged(DESKTOP_DEVICE_ID);
  for (const filePath of [path.join(USER_DATA_DIR, 'library.json'), SETTINGS_FILE]) {
    try {
      fs.rmSync(filePath, { force: true });
    } catch (error) {
      console.warn(`[data] Failed to remove legacy file ${filePath}:`, error);
    }
  }
  cachedLibrary = null;
  advanceLibraryMutationVersion();
  const library = loadLibrary();
  await startUnifiedDesktopServer(unifiedDesktopSetupHooks);
  syncLanAdvertisement();
  return library;
}

async function shouldSplitContainerFolder(folderPath: string, folderName: string, subDirs: fs.Dirent[]): Promise<boolean> {
  const episodeBearingDirs: fs.Dirent[] = [];
  for (const dir of subDirs) {
    if ((await scanEpisodeFiles(path.join(folderPath, dir.name))).length > 0) {
      episodeBearingDirs.push(dir);
    }
  }

  if (episodeBearingDirs.length === 0) return false;

  const showLikeDirs = episodeBearingDirs.filter((dir) => !isGenericGroupingFolderTitle(dir.name));
  return showLikeDirs.length > 0 || (episodeBearingDirs.length > 1 && isGenericGroupingFolderTitle(folderName));
}


function libraryFolderKindForScanKind(folderKind: ScanCacheFolderKind): LibraryFolderKind {
  if (folderKind === 'tv') return 'tvShows';
  if (folderKind === 'anime') return 'anime';
  if (folderKind === 'auto') return 'others';
  return 'movies';
}

// ─── HTTP Media Server ────────────────────────────────────────────────────────


// ─── Library scanning ─────────────────────────────────────────────────────────

function metadataRequestWhenOnline<TArgs extends unknown[], TResult>(
  request: (...args: TArgs) => Promise<TResult>,
  offlineResult: () => TResult,
): (...args: TArgs) => Promise<TResult> {
  return async (...args) => loadSettings().metadataOfflineMode
    ? offlineResult()
    : measureScanWork('provider', () => request(...args));
}

const { buildMovieItemFromFile, buildTVItemFromFolder } = createMetadataItemBuilders({
  enrichProviderRatings: async (item) => {
    const settings = loadSettings();
    if (settings.metadataOfflineMode) return item;
    const providerRatings = await fetchVideoProviderRatings(item.providerIds?.imdbId,
      item.type === 'movie' || item.format?.toLowerCase() === 'movie' ? 'movie' : 'series', {
        omdbApiKey: getMetadataApiKey(settings, 'omdb'),
        mdblistApiKey: getMetadataApiKey(settings, 'mdblist'),
        existing: item.providerRatings,
      });
    return { ...item, providerRatings };
  },
  getExistingItem: (() => {
    let indexedLibrary: LibraryData | undefined;
    let byPath = new Map<string, MediaItem>();
    return (filePath: string) => {
      const library = loadLibrary();
      if (library !== indexedLibrary) {
        byPath = new Map(libraryItemsFor(library).flatMap((item) => (
          item.filePath ? [[path.resolve(item.filePath), item] as const] : []
        )));
        indexedLibrary = library;
      }
      return byPath.get(path.resolve(filePath));
    };
  })(),
  fetchTVMetadataById: metadataRequestWhenOnline(fetchTVMetadataById, () => null),
  fetchCinemetaMetadataCandidates: metadataRequestWhenOnline(fetchCinemetaMetadataCandidates, () => []),
  extractSeasons,
  fetchFanartMovieArtwork: metadataRequestWhenOnline(fetchFanartMovieArtwork, () => ({ posterCandidates: [], backdropCandidates: [], logoCandidates: [] })),
  fetchFanartTVArtwork: metadataRequestWhenOnline(fetchFanartTVArtwork, () => ({ posterCandidates: [], backdropCandidates: [], logoCandidates: [] })),
  fetchCinemetaMeta: metadataRequestWhenOnline(fetchCinemetaMeta, () => null),
  fetchAniListAnimeMetadata: metadataRequestWhenOnline(fetchAniListAnimeMetadata, () => null),
  fetchJikanEpisodesForLocalAnimeSeasons: metadataRequestWhenOnline(
    fetchJikanEpisodesForLocalAnimeSeasons,
    () => ({ episodes: [], malIdBySeason: {} }),
  ),
  fetchJikanMetadata: metadataRequestWhenOnline(fetchJikanMetadata, () => null),
  fetchOMDbMetadata: metadataRequestWhenOnline(fetchOMDbMetadata, () => null),
  fetchOMDbMetadataById: metadataRequestWhenOnline(fetchOMDbMetadataById, () => null),
  fetchOMDbSeasonEpisodes: metadataRequestWhenOnline(fetchOMDbSeasonEpisodes, () => []),
  fetchTMDBMovieMetadata: metadataRequestWhenOnline(fetchTMDBMovieMetadata, () => null),
  fetchTMDBMovieMetadataById: metadataRequestWhenOnline(fetchTMDBMovieMetadataById, () => null),
  fetchTMDBTVMetadata: metadataRequestWhenOnline(fetchTMDBTVMetadata, () => null),
  fetchTMDBTVMetadataById: metadataRequestWhenOnline(fetchTMDBTVMetadataById, () => null),
  fetchTVDBMetadata: metadataRequestWhenOnline(fetchTVDBMetadata, () => null),
  fetchTVDBMetadataById: metadataRequestWhenOnline(fetchTVDBMetadataById, () => null),
  fetchTVMetadata: metadataRequestWhenOnline(fetchTVMetadata, () => null),
  getEmbeddedArtworkUrl,
  getLocalFolderArtworkUrl,
  getLocalMovieArtworkUrl,
  getLocalThumbnailUrl,
  orderedArtworkCandidates,
  probeMediaFile: probeMediaFileAsync,
  scanEpisodeFiles,
});
const { scanDirectoryAsItem, scanFolder } = createLibraryScanner({
  buildMovieItemFromFile,
  buildTVItemFromFolder,
  probeMediaFile: probeMediaFileAsync,
  scanEpisodeFiles,
  shouldSplitContainerFolder,
});

async function scanLibrary(
  data: LibraryData,
  options: {
    onlyRoots?: ReadonlySet<string>;
    force?: boolean;
    mode?: LibraryScanMode;
    backgroundMetadataRefresh?: boolean;
    onProgress?: (snapshot: LibraryScanProgress) => void | Promise<void>;
    onCheckpoint?: (snapshot: LibraryScanProgress) => void | Promise<void>;
  } = {},
): Promise<LibraryData> {
  if (isAppShuttingDown || isUpdateInstalling()) throw new Error('The app is closing.');
  if(transferActive) throw new Error('Wait for the current file transfer to finish.');
  // A foreground scan takes precedence over monitor work. The monitor
  // retries an interrupted pass and never publishes a partial snapshot.
  if (!options.onlyRoots) for (const scan of backgroundScans) scan.abort();
  const scanGeneration = libraryMutationVersion;
  const scanProfileId = getDesktopActiveProfileId();
  const cancellation = new AbortController();
  const stopMetrics = startScanMetrics();
  let peakChildRssBytes = 0;
  activeScans.add(cancellation);
  if (options.onlyRoots) backgroundScans.add(cancellation);
  try {
  const completedRoots = new Set<string>();
  const metadataRefreshIntervalMs = 7 * 24 * 60 * 60 * 1000;
  const missingMetadataRetryIntervalMs = 24 * 60 * 60 * 1000;
  const mode: LibraryScanMode = options.force ? 'full' : options.mode || 'quick';
  const settings = loadSettings();
  const ctx: ScanContext = {
    omdbApiKey: getMetadataApiKey(settings, 'omdb'),
    tmdbApiKey: getMetadataApiKey(settings, 'tmdb'),
    tvdbApiKey: getMetadataApiKey(settings, 'tvdb'),
    fanartApiKey: getMetadataApiKey(settings, 'fanart'),
  };
  // A quick scan may reuse a folder only while the metadata-provider setup is
  // unchanged. Store a one-way fingerprint rather than any provider secret.
  // The existing subtitleProfile field is retained for database compatibility.
  const metadataProviderProfile = createHash('sha256')
    .update(JSON.stringify({
      tmdb: ctx.tmdbApiKey || '',
      tvdb: ctx.tvdbApiKey || '',
      omdb: ctx.omdbApiKey || '',
      fanart: ctx.fanartApiKey || '',
    }))
    .digest('hex');
  const folderGroups = normalizeLibraryFolderGroups(data);
  const movies: MediaItem[] = [];
  const tvShows: MediaItem[] = [];
  const animeShows: MediaItem[] = [];
  const scannedItemIds = new Set<string>();
  // Reuse the same lookup for stable IDs and metadata reconciliation.
  const existingItemsByPath = new Map<string, MediaItem>();
  const collections = [data.movies, data.tvShows, data.animeShows];
  for (const collection of collections) {
    for (const item of collection) if (item.filePath) existingItemsByPath.set(path.resolve(item.filePath), item);
  }
  let existingItemsById: Map<string, MediaItem> | undefined;
  const existingItemFor = (item: MediaItem) => {
    if (!existingItemsById) {
      existingItemsById = new Map();
      for (const collection of collections) for (const previous of collection) existingItemsById.set(previous.id, previous);
    }
    return existingItemsById.get(item.id) || (item.filePath ? existingItemsByPath.get(path.resolve(item.filePath)) : undefined);
  };
  const previousScanCache = data.scanCache || {};
  const nextScanCache: LibraryScanCache = {};
  const foldersToScan = flattenLibraryFolders(folderGroups);
  const totalFolders = foldersToScan.length;
  const rootSelection = options.onlyRoots;
  const completeCatalog = !rootSelection || foldersToScan.every(folder => rootSelection.has(folder));
  const processedFolders = new Set<string>();
  const folderStatusesByPath = new Map<string, LibraryFolderStatus>();
  const selected = (folders:string[])=>options.onlyRoots ? folders.filter(folder=>options.onlyRoots?.has(folder)) : folders;
  for(const status of data.libraryFolderStatuses??[])folderStatusesByPath.set(status.path,status);
  const probeGroups={movies:selected(folderGroups.movies),tvShows:selected(folderGroups.tvShows),
    anime:selected(folderGroups.anime),others:selected(folderGroups.others)};
  for (const status of await refreshFolderStatuses(probeGroups)) folderStatusesByPath.set(status.path, status);
  cancellation.signal.throwIfAborted();
  let scannedFolders = 0;
  let checkpointedFolders = 0;

  const appendItem = (item: MediaItem, folderKind: ScanCacheFolderKind = 'auto') => {
    const type: MediaItem['type'] = folderKind === 'movies'
      ? 'movie'
      : folderKind === 'anime'
        ? 'anime'
        : folderKind === 'tv'
          ? 'tv'
          : item.type;
    const storedId = item.filePath ? existingItemsByPath.get(path.resolve(item.filePath))?.id : undefined;
    const next = item.type === type && (!storedId || item.id === storedId) ? item : { ...item, type, id: storedId || item.id };
    const identity = next.id || (next.filePath ? createMediaItemId(next.filePath) : '');
    if (identity && scannedItemIds.has(identity)) return;
    if (identity) scannedItemIds.add(identity);
    if (type === 'anime') animeShows.push(next);
    else if (type === 'tv') tvShows.push(next);
    else movies.push(next);
  };

  const appendItems = (items: MediaItem[], folderKind: ScanCacheFolderKind) => {
    for (const item of items) appendItem(item, folderKind);
  };

  const folderStatusFor = (folder: string, folderKind: ScanCacheFolderKind): LibraryFolderStatus => {
    const existing = folderStatusesByPath.get(folder);
    if (existing) return existing;
    const status = getLibraryFolderStatus(folder, libraryFolderKindForScanKind(folderKind));
    folderStatusesByPath.set(folder, status);
    return status;
  };

  const folderStatusSnapshot = (): LibraryFolderStatus[] => [
    ...folderGroups.movies.map((folder) => folderStatusFor(folder, 'movies')),
    ...folderGroups.tvShows.map((folder) => folderStatusFor(folder, 'tv')),
    ...folderGroups.anime.map((folder) => folderStatusFor(folder, 'anime')),
    ...folderGroups.others.map((folder) => folderStatusFor(folder, 'auto')),
  ];

  // A checkpoint needs to know if any processed root owns a cached title.
  // Classify each root once, including cross-kind and multi-root series.
  const coveredItems = new WeakSet<MediaItem>();
  const cachedItemsForFolder = (folder: string, kind: ScanCacheFolderKind): MediaItem[] => {
    const selected = kind === 'movies' ? data.movies : kind === 'anime' ? data.animeShows : data.tvShows;
    const result: MediaItem[] = [];
    for (const collection of collections) {
      for (const item of collection) {
        if (!itemBelongsToFolder(item, folder)) continue;
        if (!options.onlyRoots || !completeCatalog) coveredItems.add(item);
        if (kind === 'auto' || collection === selected) result.push(item);
      }
    }
    return result;
  };

  const mergeFreshWithCached = (freshItems: MediaItem[], cachedItems: MediaItem[], isComplete: boolean) => {
    if (isComplete) return freshItems;
    const freshIds = new Set<string>();
    for (const item of freshItems) freshIds.add(item.id);
    const merged = freshItems.slice();
    for (const item of cachedItems) {
      if (!freshIds.has(item.id) && !coveredItems.has(item)) merged.push(item);
    }
    return merged;
  };

  const currentLibrarySnapshot = (isComplete: boolean): LibraryScanProgress => ({
    movies: mergeFreshWithCached(movies, data.movies || [], isComplete),
    tvShows: mergeFreshWithCached(tvShows, data.tvShows || [], isComplete),
    animeShows: mergeFreshWithCached(animeShows, data.animeShows || [], isComplete),
    libraryFolders: flattenLibraryFolders(folderGroups),
    libraryFolderGroups: folderGroups,
    libraryFolderStatuses: folderStatusSnapshot(),
    scanCache: isComplete ? nextScanCache : {
      ...Object.fromEntries(
        Object.entries(previousScanCache).filter(([folder]) => !processedFolders.has(folder)),
      ),
      ...nextScanCache,
    },
    isComplete,
    scannedFolders,
    totalFolders,
  });

  const publishProgress = async (isComplete = false) => {
    if (scanGeneration !== libraryMutationVersion || scanProfileId !== getDesktopActiveProfileId()) throw new Error('Library or profile changed during scanning.');
    const snapshot = currentLibrarySnapshot(isComplete);
    scanCommits.set(snapshot, { generation: scanGeneration, roots: [...completedRoots], profileId: scanProfileId });
    if (!options.onlyRoots && !isComplete && scannedFolders > checkpointedFolders) {
      if (options.onCheckpoint) await options.onCheckpoint(snapshot);
      else if (!saveLibraryScanCheckpoint(snapshot, scanGeneration)) throw new Error('Library changed during scanning.');
      checkpointedFolders = scannedFolders;
    }
    await options.onProgress?.(snapshot);
  };

  const scanGroup = async (
    folders: string[],
    folderKind: ScanCacheFolderKind,
  ) => {
    for (const folder of folders) {
      await libraryJobs.checkpoint(cancellation.signal);
      if(options.onlyRoots && !options.onlyRoots.has(folder)){
        if(previousScanCache[folder])nextScanCache[folder]=previousScanCache[folder];
        processedFolders.add(folder);
        scannedFolders++;
        continue;
      }
      if(options.onlyRoots && (!automaticSync||deferBackgroundWork()))throw new Error('Folder update deferred.');
      const beforeRoot = [movies.length, tvShows.length, animeShows.length];
      const originalItems = cachedItemsForFolder(folder, folderKind);
      let cachedItems = originalItems;
      let refreshProviderRatings = false;
      const preserveItems = (items: MediaItem[]) => {
        const started = performance.now();
        const result = items.map((item) => preserveExistingItemDuringScan(
          item,
          existingItemFor(item),
          { refreshRatings: refreshProviderRatings },
        ));
        const metrics = scanMetrics.getStore();
        if (metrics) metrics.reconciliationMs += performance.now() - started;
        return result;
      };
      const folderStatus = folderStatusFor(folder, folderKind);
      // An unmounted share can leave a readable, empty directory behind.
      if (originalItems.length && folderStatus.state !== 'unavailable') {
        const readable = await fs.promises.opendir(folder).catch(() => null);
        let hasEntries = false;
        if (readable) {
          try {
            for await (const entry of readable) {
              if (!entry.name.startsWith('.')) { hasEntries = true; break; }
            }
          } catch { /* An interrupted directory read cannot confirm removal. */ }
        }
        if (!hasEntries) {
          folderStatus.state = 'unavailable';
          folderStatus.message = 'The previously populated folder is empty. Reconnect the drive or remove the folder in Settings.';
        }
      }
      if (folderStatus.state === 'unavailable') {
        appendItems(originalItems, folderKind);
        if (previousScanCache[folder]) nextScanCache[folder] = previousScanCache[folder];
        processedFolders.add(folder);
        scannedFolders++;
        if(!options.onlyRoots)await publishProgress(false);
        continue;
      }

      let rootMode = mode;
      // A failed quick path must not require a separate manual full scan.
      // Retry only this root, and publish nothing from the failed attempt.
      for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const selected = process.env.LOOM_SCANNER_ENGINE || 'auto';
        if (!['typescript', 'rust', 'auto'].includes(selected)) throw new Error('Invalid scanner engine.');
        const binary = scannerBinaryPath(app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources'));
        const cachedEntry = previousScanCache[folder];
        let reusedRoot = false;
        let inspected: Awaited<ReturnType<typeof inspectLibraryRoot>>;
        if (canCheckUnchangedRoot({ mode: rootMode, root: folder, folderKind, items: cachedItems, entry: cachedEntry,
          cacheVersion: SCAN_CACHE_VERSION, providerProfile: metadataProviderProfile, now: Date.now(),
          metadataRefreshIntervalMs, missingMetadataRetryIntervalMs })) {
          inspected = await inspectLibraryRoot(folder, cachedEntry.signature, {
            engine: (process.env.LOOM_SCANNER_ENGINE || 'auto') as DiscoveryEngine,
            binary, signal: cancellation.signal,
          });
          const fingerprint = inspected?.metrics;
          if (inspected?.unchanged && fingerprint && fingerprint.fileCount === cachedEntry.fileCount) {
            cancellation.signal.throwIfAborted();
            appendItems(cachedItems, folderKind);
            nextScanCache[folder] = cachedEntry;
            completedRoots.add(folder);
            peakChildRssBytes = Math.max(peakChildRssBytes, Number(fingerprint.peakRssBytes || 0));
            console.info('[scanner]', JSON.stringify({ ...fingerprint, reusedItems: cachedItems.length }));
            reusedRoot = true;
          }
        }
        if (!reusedRoot) {
        const { inventory, metrics } = inspected?.inventory ? { inventory: inspected.inventory, metrics: inspected.metrics } : await discoverLibraryRoot(folder, {
          engine: selected as DiscoveryEngine,
          signal: cancellation.signal,
          binary,
        });
        try {
        cancellation.signal.throwIfAborted();
        const workMetrics = { probes: 0, probeExecutions: 0, probeCacheHits: 0, probeMs: 0, providers: 0, requestAttempts: 0, rechecks: 0, providerMs: 0, reconciliationMs: 0 };
        await scanMetrics.run(workMetrics, () => scanInventory.run(inventory, async () => {
        cachedItems = cachedItems.map((item) => sanitizeStoredItem(item, inventory)).filter((item): item is MediaItem => Boolean(item));
        const folderSignature = await inventory.signatureAsync();
        const cachedEntry = previousScanCache[folder];
        const ratingsAreFresh = Boolean(
          cachedEntry
          && Date.now() - (cachedEntry.ratingsRefreshedAt || cachedEntry.scannedAt || 0) < metadataRefreshIntervalMs,
        );
        const cachedMetadataIsComplete = cachedItemsAreComplete(cachedItems);
        const missingMetadataRetryIsDue = Boolean(
          !cachedMetadataIsComplete
          && (!cachedEntry || Date.now() - (cachedEntry.scannedAt || 0) >= missingMetadataRetryIntervalMs),
        );
        // The automatic sync uses quick scans. Once the persisted metadata is
        // a week old, let that normal scan query providers again; the merge
        // below retains every populated/manual value and only refreshes ratings.
        const providerOrScannerChanged = !cachedEntry
          || cachedEntry.version !== SCAN_CACHE_VERSION
          || (cachedEntry.subtitleProfile || '') !== metadataProviderProfile;
        refreshProviderRatings = !ratingsAreFresh || providerOrScannerChanged;

        if (
          rootMode !== 'full'
          && folderSignature
          && cachedEntry?.version === SCAN_CACHE_VERSION
          && cachedEntry?.folderKind === folderKind
          && cachedEntry.signature === folderSignature.signature
          && (cachedEntry.subtitleProfile || '') === metadataProviderProfile
        ) {
          const canUseCachedMetadata = ratingsAreFresh
            && rootMode !== 'metadata'
            && (!missingMetadataRetryIsDue || cachedMetadataIsComplete);
          if (canUseCachedMetadata && cachedItems.length === cachedEntry.itemCount) {
            appendItems(cachedItems, folderKind);
            nextScanCache[folder] = cachedEntry;
            completedRoots.add(folder);
            return;
          }
        }

        // A changed root is usually one new episode. Rebuild only the
        // top-level folders whose files changed and keep the rest as saved,
        // when nothing else (version, providers, ratings age, a forced or
        // metadata scan) asks for the whole root to be refreshed.
        const childSignatures = await inventory.childSignaturesAsync();
        const canReuseChildren = rootMode === 'quick'
          && cachedEntry?.version === SCAN_CACHE_VERSION
          && cachedEntry.folderKind === folderKind
          && (cachedEntry.subtitleProfile || '') === metadataProviderProfile
          && ratingsAreFresh
          && Boolean(cachedEntry.childSignatures);
        const reusableChildren = canReuseChildren
          ? reusableChildFolders(folder, cachedItems, cachedEntry?.childSignatures || {}, childSignatures,
            missingMetadataRetryIsDue)
          : new Map<string, MediaItem[]>();
        const folderCtx: ScanContext = {
          ...ctx,
          ...(folderKind === 'auto' ? {} : { folderKind }),
          reuseDirectory: (fullPath) => reusableChildren.get(path.resolve(fullPath)),
        };
        const directItem = await scanDirectoryAsItem(folder, folderCtx);
        if (directItem) inventory.stageItems(preserveItems([directItem]));
        else await scanFolder(folder, folderCtx, (partialItems) => { inventory.stageItems(preserveItems(partialItems)); }, false);
        const itemCount = inventory.stagedItemCount();
        for (const item of inventory.stagedItems()) appendItem(item, folderKind);
        if (folderSignature) {
          nextScanCache[folder] = {
            version: SCAN_CACHE_VERSION,
            folderKind,
            signature: folderSignature.signature,
            subtitleProfile: metadataProviderProfile,
            fileCount: folderSignature.fileCount,
            itemCount,
            scannedAt: Date.now(),
            ratingsRefreshedAt: refreshProviderRatings
              ? Date.now()
              : cachedEntry?.ratingsRefreshedAt || cachedEntry?.scannedAt || Date.now(),
            childSignatures,
          };
          if (reusableChildren.size) {
            console.info('[scanner] reused unchanged folders', JSON.stringify({ root: path.basename(folder), reused: reusableChildren.size, total: Object.keys(childSignatures).length }));
          }
        }
        if (!(await fs.promises.stat(folder)).isDirectory()) throw new Error('Library root disappeared during scanning.');
        completedRoots.add(folder);
        }));
        peakChildRssBytes = Math.max(peakChildRssBytes, Number('peakRssBytes' in metrics ? metrics.peakRssBytes || 0 : 0));
        console.info('[scanner]', JSON.stringify({ ...metrics, ...workMetrics }));
        } finally { inventory.close(); }
        }
      } catch (error) {
        movies.length = beforeRoot[0]; tvShows.length = beforeRoot[1]; animeShows.length = beforeRoot[2];
        scannedItemIds.clear();
        for (const item of [...movies, ...tvShows, ...animeShows]) scannedItemIds.add(item.id);
        completedRoots.delete(folder);
        const currentStatus = getLibraryFolderStatus(folder, libraryFolderKindForScanKind(folderKind));
        cancellation.signal.throwIfAborted();
        if (rootMode === 'quick' && currentStatus.state !== 'unavailable') {
          console.warn(`[library] Quick scan failed for ${folder}; retrying with a full scan:`, error);
          rootMode = 'full';
          cachedItems = originalItems;
          delete nextScanCache[folder];
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        folderStatusesByPath.set(folder, {
          ...currentStatus,
          state: currentStatus.state === 'unavailable' ? 'unavailable' : 'degraded',
          message: currentStatus.state === 'unavailable'
            ? `The folder disconnected during scanning. Saved items were preserved. ${message}`
            : `The folder remained available, but its scan could not finish. Saved items were preserved. ${message}`,
        });
        appendItems(originalItems, folderKind);
        if (previousScanCache[folder]) nextScanCache[folder] = previousScanCache[folder];
        console.warn(`[library] Preserved ${folder} after an incomplete scan:`, error);
      }
      break;
      }
      processedFolders.add(folder);
      scannedFolders++;
      if(!options.onlyRoots)await publishProgress(false);
    }
  };

  await scanGroup(folderGroups.movies, 'movies');
  await scanGroup(folderGroups.tvShows, 'tv');
  await scanGroup(folderGroups.anime, 'anime');
  await scanGroup(folderGroups.others, 'auto');
  cancellation.signal.throwIfAborted();

  const nextLibrary: LibraryData = {
    movies: mergeFreshWithCached(movies, data.movies, completeCatalog),
    tvShows: mergeFreshWithCached(tvShows, data.tvShows, completeCatalog),
    animeShows: mergeFreshWithCached(animeShows, data.animeShows, completeCatalog),
    libraryFolders: flattenLibraryFolders(folderGroups),
    libraryFolderGroups: folderGroups,
    libraryFolderStatuses: folderStatusSnapshot(),
    scanCache: nextScanCache,
  };
  const repaired = repairSeasonFolderItems(nextLibrary);
  scanCommits.set(repaired.data, { generation: scanGeneration, roots: [...completedRoots], profileId: scanProfileId,
    aliases: repaired.mediaIdAliases, backgroundMetadataRefresh: options.backgroundMetadataRefresh !== false });
  return repaired.data;
  } finally {
    activeScans.delete(cancellation);
    backgroundScans.delete(cancellation);
    const metrics = stopMetrics();
    console.info('[scanner] scan', JSON.stringify({ ...metrics, peakChildRssBytes,
      combinedPeakUpperBoundBytes: metrics.peakParentRssBytes + peakChildRssBytes }));
  }
}

// ─── Library persistence ──────────────────────────────────────────────────────

function localTitleFromPath(filePath?: string): string | null {
  if (!filePath) return null;
  const baseTitle = cleanMediaTitle(path.basename(filePath)).title;
  if (baseTitle && !isGenericGroupingFolderTitle(baseTitle)) return baseTitle;

  const parentTitle = cleanMediaTitle(path.basename(path.dirname(filePath))).title;
  if (parentTitle && !isGenericGroupingFolderTitle(parentTitle)) return parentTitle;
  return null;
}

function pathExists(candidatePath?: string): boolean {
  if (!candidatePath) return false;
  try {
    return fs.existsSync(candidatePath);
  } catch {
    return false;
  }
}

function isExistingMediaFile(candidatePath?: string): boolean {
  if (!candidatePath) return false;
  try {
    return fs.statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

function sanitizeStoredItem(item: MediaItem, inventory?: DiscoveryInventory): MediaItem | null {
  const exists = (filePath?: string) => inventory ? Boolean(filePath && (path.resolve(filePath) === inventory.root || inventory.facts(filePath))) : pathExists(filePath);
  const isFile = (filePath?: string) => inventory ? Boolean(filePath && inventory.facts(filePath)?.kind === 'file') : isExistingMediaFile(filePath);
  if (item.filePath && isMacSidecarFile(path.basename(item.filePath))) return null;
  if (item.filePath && !exists(item.filePath)) return null;

  const episodeFiles = item.episodeFiles?.filter((episodeFile) =>
    !isMacSidecarFile(path.basename(episodeFile.filePath))
    && isFile(episodeFile.filePath),
  );

  const withStableIdentity = (next: MediaItem): MediaItem => {
    const localTitle = localTitleFromPath(next.filePath);
    return next.filePath
      ? { ...next, id: next.id || createMediaItemId(next.filePath), title: next.title || localTitle || '' }
      : next;
  };

  if (item.episodeFiles && (!episodeFiles || episodeFiles.length === 0)) return null;
  if (!episodeFiles && item.filePath && !isFile(item.filePath)) return null;
  if (!episodeFiles) return withStableIdentity(item);

  const episodeKeys = new Set(episodeFiles.map((episodeFile) => `${episodeFile.season}-${episodeFile.episode}`));
  const episodes = item.episodes?.filter((episode) => episodeKeys.has(`${episode.season}-${episode.number}`));
  const seasonCounts = new Map<number, number>();
  episodeFiles.forEach((episodeFile) => {
    seasonCounts.set(episodeFile.season, (seasonCounts.get(episodeFile.season) || 0) + 1);
  });

  const seasons = (item.seasons || [])
    .filter((season) => seasonCounts.has(season.number))
    .map((season) => ({ ...season, episodeCount: seasonCounts.get(season.number) || season.episodeCount }));

  return withStableIdentity({ ...item, episodeFiles, episodes, seasons });
}

function persistSeasonFolderRepair(data: LibraryData, forcePersist = false): LibraryData {
  const repaired = repairSeasonFolderItems(data);
  if (repaired.mediaIdAliases.size > 0) {
    remapLibraryMediaReferences(repaired.mediaIdAliases);
  }
  if (!repaired.changed && !forcePersist) return data;

  saveLibraryToDatabase(repaired.data);
  return loadLibraryFromDatabase() || repaired.data;
}

function loadLibraryUncached(): LibraryData {
  const library = loadLibraryFromDatabase();
  if (!library) throw new Error('The canonical video library is unavailable.');
  return persistSeasonFolderRepair(library);
}

let cachedVideoRevision = '';
function loadLibrary(): LibraryData {
  const revision = getVideoDatabaseRevision();
  if (revision !== cachedVideoRevision) {
    // A released snapshot can still have live renderer cards and details.
    if (cachedVideoRevision) advanceLibraryMutationVersion();
    cachedLibrary = null;
    trimmedFolderStatuses = undefined;
    cachedVideoRevision = revision;
  }
  libraryLastReadAt = Date.now();
  if (!cachedLibrary) {
    cachedLibrary = loadLibraryUncached();
    if (trimmedFolderStatuses) cachedLibrary.libraryFolderStatuses = trimmedFolderStatuses;
    trimmedFolderStatuses = undefined;
    updateMonitoredRoots(cachedLibrary);
  }
  return cachedLibrary;
}

function libraryForRenderer(data: LibraryData = loadLibrary()): LibraryData {
  const profileId = getDesktopActiveProfileId();
  const scoped = profileId
    ? filterLibraryForProfile(data, profileId)
    : { ...data, movies: [], tvShows: [], animeShows: [] };
  return projectLibraryForRenderer(scoped);
}

function findLibraryItem(profileId: string, mediaId: string): MediaItem | null {
  return findProfileLibraryItem(loadLibrary(), profileId, mediaId, resolveCanonicalVideoId(mediaId));
}

function scopedDesktopLibrary(profileId: string | null) {
  const data = loadLibrary();
  return profileId
    ? filterLibraryForProfile(data, profileId)
    : { ...data, movies: [], tvShows: [], animeShows: [] };
}

function compactLibraryIndexForRenderer(revision?: number) {
  const scoped = scopedDesktopLibrary(getDesktopActiveProfileId());
  return projectLibraryIndexForRenderer(scoped, revision ?? libraryMutationVersion);
}

const compactLibraryIndexIfChanged = createDesktopIndexReader(() => {
  const { profileId, selectionRevision } = getDesktopActiveProfileState();
  return {
    scope: JSON.stringify([profileId, selectionRevision]),
    stamp: JSON.stringify([libraryMutationVersion, getVideoDatabaseRevision(), desktopCatalogWriteStamp(),
      resourceEvictionCount(), getMediaServerPort(), LOCAL_ACCESS_TOKEN, getLanHmacSecret()]),
    prepare() {
      const scoped = scopedDesktopLibrary(profileId);
      return {
        groups: normalizeLibraryFolderGroups(scoped),
        project: (live, imageExists) => projectLibraryIndexForRenderer(scoped, libraryMutationVersion, live, imageExists),
      };
    },
  };
});

function findLibraryDetail(profileId: string, mediaId: string): MediaItem | null {
  // Honor published scan results in memory and let loadLibrary handle revision changes.
  if (cachedLibrary || !cachedVideoRevision || getVideoDatabaseRevision() !== cachedVideoRevision) {
    return findLibraryItem(profileId, mediaId);
  }
  // After an idle trim, read just the requested title without rebuilding the catalog.
  const aliasTarget = resolveCanonicalVideoId(mediaId);
  const exact = loadLibraryItemFromDatabase(mediaId);
  const alias = aliasTarget && aliasTarget !== mediaId ? loadLibraryItemFromDatabase(aliasTarget) : null;
  // Overlapping aliases need the full snapshot's original collection order.
  if (exact && alias) return findLibraryItem(profileId, mediaId);
  const item = exact ?? alias;
  return item && filterLibraryItemForProfile(item, profileId);
}

function compactLibraryItemForRenderer(mediaId: string, revision?: number) {
  const profileId = getDesktopActiveProfileId();
  if (!profileId) return null;
  const item = findLibraryDetail(profileId, mediaId);
  return item ? projectLibraryItemForRenderer(item, revision ?? libraryMutationVersion) : null;
}

function getRendererCatalogIdentity(): string {
  const state = getDesktopActiveProfileState();
  const profileIdentity = state.profileId
    ? `${profileRestrictionIdentity(state.profileId)}:${state.selectionRevision}`
    : `profile:none:${state.selectionRevision}`;
  const deliveryIdentity = libraryEtagFor({
    localAccessToken: LOCAL_ACCESS_TOKEN,
    serverPort: getMediaServerPort(),
    resourceRegistryBootId: RESOURCE_REGISTRY_BOOT_ID,
  });
  return `${profileIdentity}:${deliveryIdentity}:${RESOURCE_REGISTRY_BOOT_ID}`;
}

function signedStreamUrlForRemote(
  base: string,
  filePath: string,
  identity?: { deviceId: string; profileId: string; selectionRevision: number },
): string {
  const resourceId = registerResource(getLanHmacSecret(), 'media', filePath);
  return buildSignedLanUrl(base, '/stream', new URLSearchParams({
    resourceId,
    ...(identity ? {
      deviceId: identity.deviceId,
      profileId: identity.profileId,
      selectionRevision: String(identity.selectionRevision),
    } : {}),
  }));
}

function localMetadataWithTracks(filePath: string, metadata: MediaItem['localMetadata']): MediaItem['localMetadata'] {
  if (metadata?.tracks?.length) return metadata;
  if (!metadata?.audioTracks && !metadata?.subtitleTracks) return metadata;
  if (!fs.existsSync(filePath) || !isVideoFileName(filePath)) return metadata;

  // Projections are synchronous. Use a cached probe, and fill the cache in the
  // background so the next projection has the tracks without FFprobe on main.
  const cached = cachedProbeMediaFile(filePath);
  if (cached) return cached.localMetadata || metadata;
  void warmProbeMediaFile(filePath).catch(() => undefined);
  return metadata;
}

function libraryForLocalNetwork(profileId?: string, deviceId?: string): LibraryData {
  const base = getLanServerBase() || `http://127.0.0.1:${getMediaServerPort()}`;
  const data = loadLibrary();
  const resolvedProfileId = profileId || resolveLanProfileId(deviceId || null);
  const state = deviceId ? getActiveProfileState(deviceId) : null;
  return projectLibraryForLocalNetwork(
    filterLibraryForProfile(data, resolvedProfileId),
    base,
    deviceId ? {
      deviceId,
      profileId: resolvedProfileId,
      selectionRevision: state?.selectionRevision ?? 0,
    } : undefined,
  );
}

function compactLibraryIndexForLocalNetwork(
  profileId: string,
  deviceId: string | undefined,
  revision = libraryMutationVersion,
) {
  const base = getLanServerBase() || `http://127.0.0.1:${getMediaServerPort()}`;
  const state = deviceId ? getActiveProfileState(deviceId) : null;
  return projectLibraryIndexForLocalNetwork(
    filterLibraryForProfile(loadLibrary(), profileId),
    base,
    revision,
    deviceId ? {
      deviceId,
      profileId,
      selectionRevision: state?.selectionRevision ?? 0,
    } : undefined,
  );
}

function compactLibraryItemForLocalNetwork(
  mediaId: string,
  profileId: string,
  deviceId: string | undefined,
  revision = libraryMutationVersion,
) {
  const item = findLibraryItem(profileId, mediaId);
  if (!item) return null;
  const base = getLanServerBase() || `http://127.0.0.1:${getMediaServerPort()}`;
  const state = deviceId ? getActiveProfileState(deviceId) : null;
  return projectLibraryItemForLocalNetwork(
    item,
    base,
    revision,
    deviceId ? {
      deviceId,
      profileId,
      selectionRevision: state?.selectionRevision ?? 0,
    } : undefined,
  );
}

let artworkCacheQueue: Promise<void> | null = null;
let pendingArtworkSources: string[] | null = null;

async function cacheArtworkNow(data: LibraryData, changedItem?: MediaItem): Promise<void> {
  if (changedItem) {
    // An item refresh must not prune or rescan the entire library cache.
    const sources = collectArtworkSourcesForCache({ movies: [changedItem] });
    for (const source of sources) await cacheArtworkSource(source);
    return;
  }
  // Keep only the latest full-library snapshot while a pass is in flight.
  pendingArtworkSources = collectArtworkSourcesForCache(data);
  if (!artworkCacheQueue) {
    artworkCacheQueue = Promise.resolve().then(async () => {
      try {
        let failure: unknown;
        let failed = false;
        while (pendingArtworkSources) {
          const sources = pendingArtworkSources;
          pendingArtworkSources = null;
          try { await cacheLibraryArtwork(sources); }
          catch (error) { failure = error; failed = true; }
        }
        if (failed) throw failure;
      } finally { artworkCacheQueue = null; }
    });
  }
  await artworkCacheQueue;
}

function saveLibrary(data: LibraryData): boolean {
  try {
    const durableData = stripInlineArtworkFromLibrary(data);
    const libraryFolderGroups = normalizeLibraryFolderGroups(data);
    const activeFolders = new Set(flattenLibraryFolders(libraryFolderGroups));
    const scanCache = Object.fromEntries(
      Object.entries(durableData.scanCache || {}).filter(([folder]) => activeFolders.has(folder)),
    );
    const nextLibrary = {
      ...durableData,
      libraryFolderGroups,
      libraryFolders: flattenLibraryFolders(libraryFolderGroups),
      scanCache,
    };
    saveLibraryToDatabase(nextLibrary);
    cachedLibrary = nextLibrary;
    trimmedFolderStatuses = undefined;
    cachedVideoRevision = getVideoDatabaseRevision();
    updateMonitoredRoots(nextLibrary);
    return true;
  } catch (e) {
    console.error('saveLibrary error:', e);
    return false;
  }
}

function saveLibraryMutation(data: LibraryData): void {
  const previous = loadLibrary();
  advanceLibraryMutationVersion();
  if (!saveLibrary(data)) throw new Error('The library change could not be saved. Check disk space and permissions, then retry.');
  // Persistence has committed. A background analysis error must not cause a
  // caller to roll back the server while retaining the saved local change.
  try {
    reconcileSkipAnalysisAfterScan(previous, data);
  } catch (error) {
    console.warn('Library saved, but skip analysis reconciliation failed:', error);
  }
}

function saveLibraryItemMutation(item: MediaItem): void {
  advanceLibraryMutationVersion();
  saveLibraryItemToDatabase(item);
  cachedVideoRevision = getVideoDatabaseRevision();
  if (cachedLibrary) {
    let replaced = false;
    const replaceItem = (candidate: MediaItem): MediaItem => {
      if (candidate.id !== item.id) return candidate;
      replaced = true;
      return item;
    };
    cachedLibrary = {
      ...cachedLibrary,
      movies: (cachedLibrary.movies || []).map(replaceItem),
      tvShows: (cachedLibrary.tvShows || []).map(replaceItem),
      animeShows: (cachedLibrary.animeShows || []).map(replaceItem),
    };
    if (!replaced) cachedLibrary = null;
  }
}

function preserveLockedMetadata(previous: LibraryData, next: LibraryData, aliases?: ReadonlyMap<string, string>): void {
  const locks = new Map<string, Set<string>>();
  const rows = getMediaRenameDatabase().prepare(
    'SELECT media_id, category FROM media_metadata_refresh_state WHERE locked=1',
  ).all() as {media_id: string; category: string}[];
  if (!rows.length) return;
  for (const {media_id, category} of rows) {
    const locked = locks.get(media_id) ?? new Set<string>();
    locked.add(category);
    locks.set(media_id, locked);
  }
  const previousItems = new Map<string, MediaItem>();
  for (const collection of [previous.movies, previous.tvShows, previous.animeShows]) {
    for (const item of collection || []) previousItems.set(item.id, item);
  }

  for (const [source, target] of aliases ?? []) {
    const original = previousItems.get(source);
    const locked = locks.get(source);
    if (original && locked && !previousItems.has(target)) {
      previousItems.set(target, original);
      locks.set(target, locked);
    }
  }
  for (const collection of [next.movies, next.tvShows, next.animeShows]) {
    for (const item of collection || []) {
      const existing = previousItems.get(item.id);
      if (!existing || existing === item) continue;
      const locked = locks.get(item.id);
      if (!locked) continue;
      if (locked.has('core')) {
        item.title = existing.title;
        item.summary = existing.summary;
        item.year = existing.year;
        item.format = existing.format;
        item.contentRating = existing.contentRating;
        item.trailerUrl = existing.trailerUrl;
        item.runtime = existing.runtime;
        item.seasonCount = existing.seasonCount;
        item.episodeCount = existing.episodeCount;
        item.genres = existing.genres;
        item.providerIds = existing.providerIds;
      }
      if (locked.has('cast')) item.cast = existing.cast;
      if (locked.has('artwork')) {
        item.poster = existing.poster;
        item.backdrop = existing.backdrop;
        item.logo = existing.logo;
        item.posterCandidates = existing.posterCandidates;
        item.backdropCandidates = existing.backdropCandidates;
        item.logoCandidates = existing.logoCandidates;
      }
      if (locked.has('ratings')) {
        item.rating = existing.rating;
        item.providerRatings = existing.providerRatings;
        item.contentRatings = existing.contentRatings;
      }
      if (locked.has('episodes')) {
        const existingSeasons = new Map((existing.seasons || []).map((season) => [season.number, season]));
        const scannedSeasons = item.seasons?.length ? item.seasons : existing.seasons || [];
        item.seasons = scannedSeasons.map((season) => {
          const selected = existingSeasons.get(season.number);
          return selected ? { ...season, title: selected.title || season.title } : season;
        });
        const existingEpisodes = new Map((existing.episodes || []).map((episode) => (
          [`${episode.season}-${episode.number}`, episode]
        )));
        const scannedEpisodes = item.episodes?.length ? item.episodes : existing.episodes || [];
        item.episodes = scannedEpisodes.map((episode) => (
          existingEpisodes.get(`${episode.season}-${episode.number}`) || episode
        ));
      }
      if (locked.has('streaming-providers')) {
        item.streamingProviders = existing.streamingProviders;
        item.originPlatform = existing.originPlatform;
      }
    }
  }
}

function stremioTypesMatch(requestedType: unknown, itemType: string): boolean {
  if (requestedType === itemType) return true;
  return (requestedType === 'series' || requestedType === 'tv')
    && (itemType === 'series' || itemType === 'tv');
}

let warmSkipSegmentsAfterScan: (data: LibraryData) => void = () => undefined;
let reconcileSkipAnalysisAfterScan: (previous: LibraryData, next: LibraryData) => void = () => undefined;

function saveLibraryFromScan(data: LibraryData, scanVersion: number): boolean {
  if (scanVersion !== libraryMutationVersion) return false;
  const previous = loadLibrary();
  if (!saveLibraryScanCheckpoint(data, scanVersion)) return false;
  advanceLibraryMutationVersion();
  warmSkipSegmentsAfterScan(data);
  reconcileSkipAnalysisAfterScan(previous, data);
  firstSeenDates(true);
  scheduleAutomaticOrganize();
  scheduleLibraryCleanup();
  if (scanCommits.get(data)?.backgroundMetadataRefresh) {
    void refreshIncompleteMetadataQueue(loadLibrary()).then(() => refreshDisplayMetadataQueue(loadLibrary()))
      .catch((error) => console.warn('[metadata] Background refresh after scan failed:', error));
  }
  return true;
}

function saveLibraryScanCheckpoint(data: LibraryData, scanVersion: number): boolean {
  if (scanVersion !== libraryMutationVersion) return false;
  const commit = scanCommits.get(data);
  if (!commit || !isCurrentScanCommit(data, scanVersion, getDesktopActiveProfileId())) return false;
  const previous = loadLibrary();
  if (scanVersion !== libraryMutationVersion) return false;
  preserveLockedMetadata(previous, data);
  const addedAtById = new Map(libraryItemsFor(previous).map((item) => [item.id, item.addedAt ?? 0]));
  for (const [sourceId, targetId] of commit.aliases || []) {
    const sourceAddedAt = addedAtById.get(sourceId);
    if (sourceAddedAt === undefined) continue;
    const targetAddedAt = addedAtById.get(targetId);
    addedAtById.set(targetId, targetAddedAt === undefined ? sourceAddedAt : Math.min(sourceAddedAt, targetAddedAt));
  }
  const addedAtNow = Date.now();
  // A title absent from the saved library is a new addition, even if scan cache
  // metadata still carries the date from an earlier copy. Rename aliases above
  // preserve the date for titles that stayed in the library.
  for (const item of libraryItemsFor(data)) item.addedAt = addedAtById.get(item.id) ?? addedAtNow;
  const durablePrevious = stripInlineArtworkFromLibrary(previous, true);
  const durableNext = stripInlineArtworkFromLibrary(data);
  const persistenceStarted = performance.now();
  const delta = planScanDelta(durablePrevious, durableNext, commit.roots);
  const detected = delta.removedFilePaths.length && delta.changed.length
    ? detectExternalMoves(importInventory.all(), libraryItemsFor(previous), delta.changed, delta.removedFilePaths, delta.removed, commit.roots)
    : null;
  const aliases = new Map(commit.aliases);
  if (detected?.aliases.size) {
    const updates = new Map(delta.changed.map(item => [item.id, item]));
    for (const [source, target] of detected.aliases) {
      aliases.set(source, target);
      const item = updates.get(target);
      if (item) item.addedAt = addedAtById.get(source) ?? item.addedAt;
    }
    preserveLockedMetadata(durablePrevious, delta.published, detected.aliases);
  }
  const cache = Object.fromEntries(commit.roots.filter((root) => durableNext.scanCache?.[root]
    && JSON.stringify(durableNext.scanCache[root]) !== JSON.stringify(previous.scanCache?.[root]))
    .flatMap((root) => { const entry = durableNext.scanCache?.[root]; return entry ? [[root, entry] as const] : []; }));
  try {
    const persist = () => saveLibraryScanDeltaToDatabase(delta.changed, delta.removed, cache, aliases,
      delta.removedFilePaths.filter(file => !detected?.moves.has(file)), data.libraryFolderStatuses);
    const rowsChanged = detected?.moves.size ? getMediaRenameDatabase().transaction(() => {
      followScannedMoves(getMediaRenameDatabase(), previous, detected.moves, detected.aliases);
      importInventory.moved([...detected.moves].map(([from, to]) => ({ from, to, role: 'video' as const })));
      return persist();
    })() : persist();
    cachedLibrary = delta.published;
    trimmedFolderStatuses = undefined;
    cachedVideoRevision = getVideoDatabaseRevision();
    try {
      importInventory.reconcile(commit.roots);
      importInventory.captureLibrary(libraryItemsFor(delta.published), commit.roots);
    } catch (error) { console.warn('[library] Original inventory will retry before organization:', describeErrorForLog(error)); }
    console.info('[scanner] persistence', JSON.stringify({ durationMs: performance.now() - persistenceStarted, rowsChanged, changedItems: delta.changed.length, removedItems: delta.removed.length, cacheWrites: Object.keys(cache).length }));
    return true;
  } catch (error) {
    console.error('Scan checkpoint could not be saved:', error);
    throw error;
  }
}

const {
  applyOfficialMetadataCandidate,
  getOfficialMetadataCandidates,
  getPlaybackLogo,
  getStreamingProviders,
  refreshDisplayMetadataQueue,
  refreshIncompleteMetadata,
  refreshIncompleteMetadataQueue,
  refreshOfficialArtwork,
} = createOfficialMetadataService({
  artworkDeliveryUrl,
  artworkDeliveryUrls,
  cacheArtworkNow,
  fetchAniListAnimeMetadata,
  fetchCinemetaMetadataCandidates,
  fetchFanartMovieArtwork,
  fetchFanartTVArtwork,
  fetchCinemetaMeta: metadataRequestWhenOnline(fetchCinemetaMeta, () => null),
  fetchJikanMetadata,
  fetchJikanMetadataCandidates,
  fetchOMDbMetadata,
  fetchOMDbMetadataById,
  fetchOMDbSeasonEpisodes,
  fetchTMDBMovieMetadata,
  fetchTMDBMovieMetadataById,
  fetchTMDBMovieMetadataCandidates,
  fetchTMDBStreamingProvidersById,
  fetchTMDBTVMetadata,
  fetchTMDBTVMetadataById,
  fetchTMDBTVMetadataCandidates,
  fetchTVDBMetadata,
  fetchTVDBMetadataById,
  fetchTVDBMetadataCandidates,
  fetchTVMetadata,
  fetchTVMetadataCandidates,
  fetchTVMetadataById,
  getMetadataApiKey,
  getMetadataRefreshState,
  loadLibrary,
  loadSettings,
  localTitleFromPath,
  orderedArtworkCandidates,
  probeMediaFile: probeMediaFileAsync,
  recordMetadataRefresh,
  saveLibraryItem: saveLibraryItemMutation,
});

function isPathInsideFolder(folderPath: string, candidatePath?: string): boolean {
  if (!candidatePath) return false;
  const relative = path.relative(path.resolve(folderPath), path.resolve(candidatePath));
  return relative === '' || (Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative));
}

function itemBelongsToFolder(item: MediaItem, folderPath: string): boolean {
  return isPathInsideFolder(folderPath, item.filePath)
    || Boolean(item.episodeFiles?.some((episodeFile) => isPathInsideFolder(folderPath, episodeFile.filePath)));
}

function addFolderToLibrary(data: LibraryData, folderPath: string, kind: LibraryFolderKind): LibraryData {
  const libraryFolderGroups = normalizeLibraryFolderGroups(data);
  libraryFolderGroups.movies = libraryFolderGroups.movies.filter((folder) => folder !== folderPath);
  libraryFolderGroups.tvShows = libraryFolderGroups.tvShows.filter((folder) => folder !== folderPath);
  libraryFolderGroups.anime = libraryFolderGroups.anime.filter((folder) => folder !== folderPath);
  libraryFolderGroups.others = libraryFolderGroups.others.filter((folder) => folder !== folderPath);
  libraryFolderGroups[kind].push(folderPath);
  const scanCache = { ...(data.scanCache || {}) };
  delete scanCache[folderPath];
  return { ...data, libraryFolderGroups, libraryFolders: flattenLibraryFolders(libraryFolderGroups), scanCache };
}

function removeFolderFromLibrary(data: LibraryData, folderPath: string): LibraryData {
  const libraryFolderGroups = normalizeLibraryFolderGroups(data);
  libraryFolderGroups.movies = libraryFolderGroups.movies.filter((folder) => folder !== folderPath);
  libraryFolderGroups.tvShows = libraryFolderGroups.tvShows.filter((folder) => folder !== folderPath);
  libraryFolderGroups.anime = libraryFolderGroups.anime.filter((folder) => folder !== folderPath);
  libraryFolderGroups.others = libraryFolderGroups.others.filter((folder) => folder !== folderPath);
  const scanCache = { ...(data.scanCache || {}) };
  delete scanCache[folderPath];
  return {
    ...data,
    movies: (data.movies || []).filter((item) => !itemBelongsToFolder(item, folderPath)),
    tvShows: (data.tvShows || []).filter((item) => !itemBelongsToFolder(item, folderPath)),
    animeShows: (data.animeShows || []).filter((item) => !itemBelongsToFolder(item, folderPath)),
    libraryFolderGroups,
    libraryFolders: flattenLibraryFolders(libraryFolderGroups),
    scanCache,
  };
}

const unifiedDesktopSetupHooks: UnifiedDesktopSetupHooks = {
  desktopActiveProfileId: getDesktopActiveProfileId,
  desktopSkipMarkers({ id, kind, path, seriesId, seasonNumber, episodeNumber }) {
    if (kind === 'movie') return skipSegmentService.readManualMarkers({ mediaId: id }, path);
    if (kind === 'episode' && seriesId && seasonNumber !== undefined && episodeNumber !== undefined) {
      return skipSegmentService.readManualMarkers({ mediaId: seriesId, season: seasonNumber, episode: episodeNumber }, path);
    }
    return Promise.resolve([]);
  },
  desktopMediaSources: {
    summary(profileId) {
      requireSharedDesktopProfile(profileId);
      const settings = loadSettings();
      const preferences = getProfilePreferences(profileId);
      return {
        appearance: {
          mode: preferences.appThemeMode ?? settings.appThemeMode,
          color: preferences.appThemeColor ?? settings.appThemeColor,
          homeStyle: preferences.appHomeStyle,
          sidebarOrder: preferences.sidebarNavOrder ?? settings.sidebarNavOrder,
          hiddenSidebarItems: preferences.hiddenSidebarItems,
        },
        addons: stremioPluginService.listForProfile(profileId).slice(0, 100).map(({ addonId, manifest }) => ({
          id: addonId,
          label: manifest.name,
          version: manifest.version,
          capabilities: [...manifest.supportedLoomCapabilities],
          catalogs: manifest.catalogs.slice(0, 100).map(({ id, type, name }) => ({ id, kind: type, label: name || id })),
        })),
        liveSources: iptvService.listSources().map(({ id, name, channelCount }) => ({ id, name, channelCount })),
      };
    },
    channels(profileId, sourceId, offset) {
      requireSharedDesktopProfile(profileId);
      if (!iptvService.listSources().some((source) => source.id === sourceId)) {
        throw Object.assign(new Error('That live TV source no longer exists.'), { status: 404, code: 'not_found' });
      }
      const page = iptvService.listChannels({ sourceId, offset, limit: 100 });
      const refs = new Map(page.channels.map(({ channelId }) => [buildIptvPlaybackReference(sourceId, channelId), channelId]));
      const now = Date.now();
      const guide = iptvService.guide([...refs.keys()], now - 60 * 60 * 1000, now + 24 * 60 * 60 * 1000);
      return {
        sourceId,
        total: page.total,
        offset: page.offset,
        channels: page.channels.map(({ channelId, name, groupTitle, favorite }) => ({ id: channelId, name, group: groupTitle, favorite })),
        programmes: Object.fromEntries(Object.entries(guide).flatMap(([reference, entries]) => {
          const id = refs.get(reference);
          return id ? [[id, entries.slice(0, 48).map(({ title, startMs: start, endMs: end }) => ({ title, start, end }))]] : [];
        })),
      };
    },
  },
  fileOrganization: organizationPreview({
    ownerProfileId: () => profileSummaries().find((profile) => profile.type === 'owner')?.id ?? '',
    roots: () => flattenLibraryFolders(normalizeLibraryFolderGroups(loadLibrary())),
    plan: () => mediaRenameExecutor.plan(),
    inventory: () => importInventory,
    history: (limit, offset) => mediaRenameExecutor.history(limit, offset),
    batch: (id) => mediaRenameExecutor.record(id),
    apply: (ids) => mediaRenameHandlers.applyMediaRenames(ids),
    undo: (id) => mediaRenameExecutor.undo(id),
    restore: (id, approved) => mediaRenameHandlers.restoreLibraryOriginal(id, approved),
  }),
  async testMetadata({ provider, apiKey }) {
    const [result] = await testMetadataKeys({ [provider]: apiKey });
    return result || { ok: false, code: 'provider_error', message: `${provider} did not return a test result.` };
  },
  saveMetadata({ keys, skipped }) {
    if (skipped) return;
    const current = loadSettings();
    const metadataApiKeys = { ...(current.metadataApiKeys || {}), ...keys };
    saveSettings({
      ...current,
      tmdbApiKey: metadataApiKeys.tmdb || current.tmdbApiKey || '',
      omdbApiKey: metadataApiKeys.omdb || current.omdbApiKey || '',
      metadataApiKeys,
      metadataOfflineMode: false,
    });
  },
  async complete({ roots, ownerName }) {
    const owner = profileSummaries().find((profile) => profile.type === 'owner');
    if (owner) {
      if (ownerName && owner.name !== ownerName) updateProfile(owner.id, { name: ownerName });
      broadcastProfilesChanged();
      await selectDesktopProfile(owner.id);
    }

    let nextLibrary = loadLibrary();
    for (const root of roots) {
      nextLibrary = addFolderToLibrary(nextLibrary, path.resolve(root.path), root.kind);
    }
    if (roots.length) saveLibraryMutation(nextLibrary);

    const scanVersion = libraryMutationVersion;
    const scanned = await scanLibrary(loadLibrary(), {
      mode: 'quick',
      backgroundMetadataRefresh: false,
    });
    if (!saveLibraryFromScan(scanned, scanVersion)) {
      throw new Error('The library changed while setup was scanning. Retry to finish setup with the latest folders.');
    }

    // Setup must not open Home while the follow-up metadata passes or artwork
    // cache are still running. These passes fill missing episode titles, choose
    // the preferred artwork candidates, and make the selected images available
    // to the existing desktop UI before setup is marked complete.
    await refreshIncompleteMetadataQueue(loadLibrary());
    await refreshDisplayMetadataQueue(loadLibrary());
    await cacheArtworkNow(loadLibrary());
  },
};

function requireSharedDesktopProfile(profileId: string): void {
  if (getDesktopActiveProfileState().profileId !== profileId) {
    throw Object.assign(new Error('Select the same profile in LoomTV and this client to view saved sources.'), { status: 409, code: 'conflict' });
  }
}

// ─── Window ───────────────────────────────────────────────────────────────────

function presentPrimaryWindow(): void {
  if (!app.isReady() || isAppShuttingDown || !primaryWindowStartupReady) return;
  if (openUnifiedDesktopSetup(() => createWindow())) return;
  createWindow();
}

function applyAppIcon() {
  const iconPath = getWindowIconPath();
  if (!iconPath) return;

  app.setName('LoomTV');

  // Packaged builds show the bundle's icon.icns. Setting a dock icon from the
  // 1024px PNG kept a 32 MB bitmap resident in the main process, so only dev
  // launches (which would otherwise show Electron's icon) set one, at 512px:
  // still sharp with Dock magnification, a quarter of the memory.
  if (process.platform === 'darwin' && app.dock && !app.isPackaged) {
    const icon = nativeImage.createFromPath(iconPath);
    if (!icon.isEmpty()) {
      app.dock.setIcon(icon.resize({ width: 512, quality: 'best' }));
    }
  }
}

let rendererSecurityPolicyConfigured = false;
const YOUTUBE_EMBED_REFERER = 'https://github.com/mallenkb/LoomTV/';

function configureRendererSecurityPolicy(): void {
  if (rendererSecurityPolicyConfigured) return;
  rendererSecurityPolicyConfigured = true;

  const scriptSrc = ["'self'", 'file:'];
  if (MAIN_WINDOW_DEV_SERVER_URL) {
    scriptSrc.push("'unsafe-inline'", "'unsafe-eval'");
  }

  const connectSrc = rendererConnectSources(Boolean(MAIN_WINDOW_DEV_SERVER_URL));

  const csp = [
    "default-src 'self' file: data: blob:",
    `script-src ${scriptSrc.join(' ')}`,
    "style-src 'self' file: 'unsafe-inline'",
    "img-src 'self' file: data: blob: http: https: http://127.0.0.1:* http://localhost:* loomtv: plexserver:",
    "media-src 'self' file: blob: http://127.0.0.1:* http://localhost:* https: loomtv: plexserver:",
    `connect-src ${connectSrc.join(' ')}`,
    "font-src 'self' file: data:",
    "object-src 'none'",
    "base-uri 'none'",
    `frame-src 'self' loomtv://media-libraries ${VIDEO_EMBED_ORIGINS.join(' ')}`,
    "frame-ancestors 'none'",
    "form-action 'none'",
  ].join('; ');

  const youtubeEmbedHosts = new Set(['www.youtube-nocookie.com', 'www.youtube.com']);

  registerDefaultSessionRequestHeaderRule((details, headers) => {
    let url: URL;
    try { url = new URL(details.url); } catch { return; }

    // Packaged renderer pages use file://, which does not provide YouTube with
    // the HTTPS client identity required by its embedded player (error 153).
    if (details.resourceType === 'subFrame'
      && youtubeEmbedHosts.has(url.hostname)
      && url.pathname.startsWith('/embed/')) {
      headers.Referer = YOUTUBE_EMBED_REFERER;
      return;
    }

  });

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const isRendererDocument = details.resourceType === 'mainFrame'
      && (details.url.startsWith('file://')
        || isPackagedRendererUrl(details.url)
        || Boolean(MAIN_WINDOW_DEV_SERVER_URL && details.url.startsWith(MAIN_WINDOW_DEV_SERVER_URL)));
    if (!isRendererDocument) {
      callback({ responseHeaders: details.responseHeaders || {} });
      return;
    }

    const responseHeaders = { ...(details.responseHeaders || {}) };
    responseHeaders['Content-Security-Policy'] = [csp];
    callback({ responseHeaders });
  });
}

// ─── IPC handlers ─────────────────────────────────────────────────────────────

const skipSegmentService = createSkipSegmentService({ loadLibrary, loadSettings, probeMediaFile: probeMediaFileAsync });
const localSegmentAnalysis = createLocalSegmentAnalysis({ loadLibrary, loadSettings, probeMediaFile: probeMediaFileAsync });
function isThermallyConstrained() {
  if (process.platform !== 'darwin') return false;
  const state = powerMonitor.getCurrentThermalState();
  return state === 'serious' || state === 'critical';
}

const analysisCoordinator = createAnalysisCoordinator({
  loadLibrary,
  loadSettings,
  detector: localSegmentAnalysis,
  repository: {
    cancelSegmentAnalysisJobs,
    cleanupOrphanedAnalysisData,
    enqueueSegmentAnalysisJob,
    fingerprintCacheBytes,
    fingerprintCount,
    getSegmentAnalysisInventory,
    getSegmentAnalysisJobCounts,
    getSegmentAnalysisJobs,
    recoverRunningSegmentAnalysisJobs,
    requeueWaitingSegmentAnalysisJobs,
    resetAutomaticAnalysisData,
    saveSegmentAnalysisInventory,
    updateSegmentAnalysisJob,
  },
  runtime: {
    isReady: () => app.isReady(),
    isOnBatteryPower: () => powerMonitor.isOnBatteryPower(),
    idleSeconds: () => powerMonitor.getSystemIdleTime(),
    isThermallyConstrained,
    onThermalChange: (listener) => {
      if (process.platform !== 'darwin') return;
      const onChange = ({ state }: { state: string }) => listener(state === 'serious' || state === 'critical');
      powerMonitor.on('thermal-state-change', onChange);
      return () => { powerMonitor.removeListener('thermal-state-change', onChange); };
    },
    onAc: (listener) => {
      powerMonitor.on('on-ac', listener);
      return () => { powerMonitor.removeListener('on-ac', listener); };
    },
    onBattery: (listener) => {
      powerMonitor.on('on-battery', listener);
      return () => { powerMonitor.removeListener('on-battery', listener); };
    },
  },
});
warmSkipSegmentsAfterScan = (library) => skipSegmentService.warmLibrary(library);
reconcileSkipAnalysisAfterScan = analysisCoordinator.onLibrarySaved;
let revalidateAddonPlayback = () => { /* Assigned after playback dependencies initialize. */ };
const stremioPluginService = createDesktopStremioPluginService({ onStateChanged: () => revalidateAddonPlayback() });
const requestMetadataProvider = createMetadataProviderGateway({
  loadSettings,
  getMetadataApiKey,
  loadMetadataOfflineMode: () => loadMetadataOfflineModeFromDatabase() ?? Boolean(loadSettings().metadataOfflineMode),
});

const stremioPluginSummaryForRenderer = (record: Parameters<typeof stremioPluginSummary>[0]) => (
  stremioPluginSummary(record, getStremioAddonConfigurationState(record.addonId))
);

const stremioSubtitleTokens = createStremioSubtitleTokens();
/** Namespace for host keys that name a shared public ID rather than an add-on's own item. */
const DISCOVER_ITEM_NAMESPACE = 'loomtv.discover';

function currentStremioSourceRevision(profileId: string, addonId: string): string {
  const record = stremioPluginService.listForProfile(profileId).find((candidate) => candidate.addonId === addonId);
  if (!record) {
    throw new StremioPluginServiceError('STREMIO_PLUGIN_ACCESS_DENIED', 'This add-on is not enabled for the active profile.');
  }
  return stremioSourceRevision(record, getStremioAddonConfigurationState(record.addonId));
}

const torrentEngine = createTorrentEngine();
const stremioPlayback = createStremioPlayback({
  prepareManagedTorrent: torrentEngine.prepare,
  identity: () => ({ profileId: requireDesktopProfileId(), selectionRevision: getDesktopActiveProfileState().selectionRevision }),
  revision: currentStremioSourceRevision,
  port: getMediaServerPort,
  onRevoked: reference => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('plugins:stremio:playback-revoked', reference);
    }
  },
});
revalidateAddonPlayback = stremioPlayback.revalidate;
onDesktopProfileChange(stremioPlayback.revalidate);

/** Stamp results at request start; provider media and subtitle URLs stay in main. */
function stremioWireOptions(profileId: string, addonId: string): StremioWireOptions & { sourceRevision: string; subtitleToken: NonNullable<StremioWireOptions['subtitleToken']> } {
  const sourceRevision = currentStremioSourceRevision(profileId, addonId);
  const selectionRevision = getDesktopActiveProfileState().selectionRevision;
  return {
    sourceRevision,
    playbackReference: source => {
      const url = source.url || (source.torrent ? `torrent:${source.torrent.infoHash}` : undefined);
      if (!url) throw new Error('The addon source has no media URL.');
      return stremioPlayback.issue({
        profileId, selectionRevision, addonId,
        revision: sourceRevision, url, sourceKind: source.sourceKind,
        requestHeaders: source.requestHeaders,
        torrent: source.torrent,
        target: { type: source.source.type, videoId: source.source.itemId },
      });
    },
    subtitleToken: (subtitleAddonId: string, subtitle: { url: string; language: string }) => stremioSubtitleTokens.issue({
      profileId,
      addonId: subtitleAddonId,
      revision: subtitleAddonId === addonId ? sourceRevision : currentStremioSourceRevision(profileId, subtitleAddonId),
      url: subtitle.url,
      language: subtitle.language,
    }),
  };
}

const stremioPluginReviewForRenderer = (review: Parameters<typeof stremioPluginReview>[0]) => (
  stremioPluginReview(review, getStremioAddonConfigurationState(review.addonId))
);

// Live TV sources are provider state, not library state: they are refreshed on
// demand from the provider's own playlist rather than by the folder scanner.
const iptvService = createIptvService({ getDatabase: getIptvDatabase, findFFmpeg });

// Renaming files to their matched names. The executor moves every path-,
// ID-, and revision-keyed record with the files and refuses to run while a
// scan could be writing the same library.
const originalNames = createOriginalNameStore(getMediaRenameDatabase);
let originalNamesReady = false;

// Early reads or file moves need the historical identities immediately.
// The normal launch path yields until the first catalog render instead.
function prepareOriginalNames() {
  if (originalNamesReady) return;
  originalNames.backfillIfNeeded();
  originalNamesReady = true;
  recordStartupMark('originalNamesReady');
}

async function scheduleOriginalNamesBackfill() {
  await waitForFirstLibraryRender();
  const shouldStop = () => originalNamesReady || isAppShuttingDown || deferBackgroundWork();
  while (!originalNamesReady && !isAppShuttingDown) {
    if (!shouldStop()) {
      const count = await originalNames.backfillInBackground(shouldStop);
      if (count !== null) {
        originalNamesReady = true;
        recordStartupMark('originalNamesReady');
        return;
      }
    }
    await new Promise<void>(resolve => setTimeout(resolve, 30_000).unref());
  }
}

const importInventory = createImportInventory(getMediaRenameDatabase);
const matchConfirmations = createMatchConfirmationStore(getMediaRenameDatabase);

function confirmationSources(): ConfirmationSources {
  const settings = loadSettings();
  const tmdb = getMetadataApiKey(settings, 'tmdb');
  const omdb = getMetadataApiKey(settings, 'omdb');
  const tvdb = getMetadataApiKey(settings, 'tvdb');
  const online = <T>(request: () => Promise<T | null>) => async (): Promise<T | null> => (
    (loadMetadataOfflineModeFromDatabase() ?? Boolean(settings.metadataOfflineMode)) ? null : request()
  );
  return {
    cinemeta: (title, year, type) => online(() => fetchCinemetaMetadataCandidates(title, type, year))(),
    tmdbMovie: (title, year) => online(() => fetchTMDBMovieMetadata(title, year, tmdb))(),
    tmdbShow: (title, year) => online(() => fetchTMDBTVMetadata(title, year, tmdb))(),
    omdb: (title, year, type) => online(() => fetchOMDbMetadata(title, year, omdb, type))(),
    tvdb: (title, year, type) => online(() => searchTVDBIdentity(title, year, tvdb, type))(),
    tvmaze: (title, year) => online(() => fetchTVMetadata(title, year))(),
    anilist: (title) => online(() => fetchAniListAnimeMetadata(undefined, title))(),
    mal: (title) => online(() => fetchJikanMetadata(title))(),
  };
}

let matchConfirmationRefresh: Promise<void> | null = null;

/**
 * Ask the metadata sources about every item the organizer would change and
 * has not checked recently. Sources are asked one item at a time to stay
 * within their rate limits; a confirmed item is never asked again unless
 * its match changes.
 */
async function refreshMatchConfirmations(importId?: string): Promise<void> {
  if (importId && matchConfirmationRefresh) await matchConfirmationRefresh;
  matchConfirmationRefresh ||= (async () => {
    const data = loadLibrary();
    const groups = normalizeLibraryFolderGroups(data);
    const roots = flattenLibraryFolders(groups);
    const animeRoots = (groups.anime || []).map((root) => path.resolve(root));
    const plan = mediaRenameExecutor.plan({ importId });
    const wanted = new Set([
      ...plan.entries.map((entry) => entry.mediaId),
      // A title check failure may only need the sources' other titles.
      ...plan.skipped.filter((skip) => skip.reason.includes('which does not match')).map((skip) => skip.mediaId),
    ]);
    const now = Date.now();
    const sources = confirmationSources();
    for (const item of [...data.movies, ...data.tvShows, ...data.animeShows]) {
      if (!wanted.has(item.id)) continue;
      const stored = matchConfirmations.get(item.id);
      if (stored && confirmationIsFresh(stored, item, now)) continue;
      const likelyAnime = item.type === 'anime' || animeRoots.some((root) => path.resolve(item.filePath).startsWith(root + path.sep));
      const search = searchTermsFor(item, roots);
      const probe = item.type === 'movie' ? await probeMediaFileAsync(item.filePath) : undefined;
      const fileName = cleanMediaTitle(path.basename(item.filePath));
      matchConfirmations.set(item.id, await gatherConfirmation(item, search, sources, {
        likelyAnime,
        ...(probe ? { localEvidence: {
          fileTitle: fileName.title,
          fileYear: fileName.year || undefined,
          embeddedTitle: probe.embeddedTitle,
          embeddedYear: probe.year,
          providerIds: probe.providerIds,
        } } : {}),
      }));
    }
  })().finally(() => { matchConfirmationRefresh = null; });
  return matchConfirmationRefresh;
}

const mediaRenameExecutor = createRenameExecutor({
  manualOnly,
  prepareOriginalNames,
  getDatabase: getMediaRenameDatabase,
  verifyMatch: (item) => {
    const stored = matchConfirmations.get(item.id);
    return stored && confirmationIsFresh(stored, item, Date.now()) ? evaluateConfirmation(item, stored) : null;
  },
  recordOriginalNames: (moves) => originalNames.recordMoves(moves),
  inventory: importInventory,
  loadLibrary,
  saveLibraryMutation,
  remapMediaIds: remapLibraryMediaReferences,
  isScanRunning: () => transferActive || activeScans.size > 0 || isPlaybackActivityActive() || libraryCleanupRunning || libraryCleanup.hasPending(),
  libraryRoots: (data) => flattenLibraryFolders(normalizeLibraryFolderGroups(data)),
});

function mediaRenameBatchForRenderer(batch: RenameBatchRecord) {
  const videos = batch.operations.filter((operation) => operation.role === 'video');
  return {
    id: batch.id,
    createdAt: batch.createdAt,
    undoneAt: batch.undoneAt,
    videoCount: videos.length,
    folderCount: batch.operations.filter((operation) => operation.role === 'folder').length,
    examples: videos.slice(0, 3).map((operation) => ({
      fromName: path.basename(operation.from),
      toName: path.basename(operation.to),
    })),
  };
}

const mediaRenameHandlers = {
  listLibraryImports: (offset = 0) => importInventory.page(offset).map(({ entries, createdDirectories: _createdDirectories, root: _root, ...record }) => ({ ...record, entryCount: entries.length })),
  previewLibraryOriginal: (id: string) => {
    const record = importInventory.get(id);
    if (!record) throw new Error('That import could not be found.');
    const plan = importInventory.preview(id);
    return {
      importId: id, title: record.title, removedAt: record.removedAt, originalQuality: record.originalQuality,
      entries: record.entries.map((entry) => {
        let available = false;
        try { available = inventoryIdentity(entry.current) === entry.identity; } catch { /* Unavailable. */ }
        return { original: entry.original, current: entry.current, kind: entry.kind,
          status: !available ? 'Missing or unavailable' : entry.held ? 'In cleanup storage' : entry.current === entry.original ? 'Original location' : 'Ready to restore' };
      }),
      issues: plan.issues,
    };
  },
  restoreLibraryOriginal: async (id: string, approved?: readonly LoggedOperation[]) => {
    if (transferActive || cleanupShouldWait() || libraryCleanupRunning) throw new Error('Wait for playback, scanning, and cleanup to finish before restoring.');
    if (!approved) libraryCleanup.recoverInterrupted();
    if (libraryCleanup.hasPending()) throw new Error('A cleanup transfer needs recovery. Review cleanup history before restoring this import.');
    const record = importInventory.get(id);
    if (!record || record.removedAt) throw new Error('This import is no longer available. History cannot restore a deleted video.');
    const roots = flattenLibraryFolders(normalizeLibraryFolderGroups(loadLibrary()));
    if (!roots.some((root) => path.resolve(root) === record.root)) throw new Error("Reconnect this import's library before restoring it.");
    if (approved) {
      if (mediaRenameExecutor.hasPending()) throw new Error('An unfinished rename needs recovery in Electron.');
      if (record.entries.some((entry) => entry.held)) throw new Error('Restore files held in cleanup storage from Electron.');
    }
    const result = await libraryJobs.run('Restore original paths', async signal => {
      requireOwner();
      if (!approved) {
      importInventory.requestRestore(id);
      const complete = await withTransfers(signal, false, checkpoint =>
        libraryCleanup.restoreImportAsync(record, checkpoint));
      signal.throwIfAborted();
      requireOwner();
      if (!complete || cleanupShouldWait()) throw new Error('Restore interrupted. Review the files already restored before retrying.');
      }
      return mediaRenameExecutor.restoreOriginal(id, approved);
    });
    for (const entry of importInventory.get(id)?.entries || []) {
      if (entry.held) result.issues.push({ path: entry.original, reason: 'The held file could not be restored. Check cleanup history for its recovery status.' });
    }
    const restored = importInventory.get(id);
    if (!restored) throw new Error('The restoration record could not be read.');
    // A rescan also restores sidecar choices and regroups episodes moved out of a show.
    try {
      const scanVersion = libraryMutationVersion;
      const scanned = await scanLibrary(loadLibrary(), { mode: 'quick', backgroundMetadataRefresh: false });
      const saved = saveLibraryFromScan(scanned, scanVersion);
      if (approved && !saved) result.issues.push({ path: record.root, reason: 'Files were restored. Run a library scan to refresh the catalog.' });
    } catch (error) {
      result.issues.push({ path: record.root, reason: `Files were restored, but library refresh needs retrying: ${describeErrorForLog(error)}` });
    }
    return { ...result, complete: Boolean(restored.restoredAt) && result.issues.length === 0 };
  },
  previewMediaRenames: async (importId?: string) => {
    await refreshMatchConfirmations(importId).catch((error) => {
      console.warn('[rename] Could not check matches with the metadata sources:', describeErrorForLog(error));
    });
    const plan = mediaRenameExecutor.plan({ importId });
    return {
      entries: plan.entries.map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        mediaType: entry.mediaType,
        mediaTitle: entry.mediaTitle,
        label: entry.label,
        fromName: path.basename(entry.from),
        toName: path.basename(entry.to),
        folder: path.dirname(entry.from),
        ...(entry.kind === 'file' && path.dirname(entry.to) !== path.dirname(entry.from)
          ? { moveToFolder: path.basename(path.dirname(entry.to)), createsFolder: Boolean(entry.createFolder) }
          : {}),
        sidecars: entry.sidecars.map((sidecar) => ({ fromName: path.basename(sidecar.from), toName: path.basename(sidecar.to) })),
        ...(entry.verification ? { verification: entry.verification } : {}),
      })),
      skipped: plan.skipped.map((skip) => ({ mediaTitle: skip.mediaTitle, fileName: path.basename(skip.filePath), reason: skip.reason })),
    };
  },
  applyMediaRenames: (entryIds: string[], importId?: string) => libraryJobs.run('Organize files', async signal => {
    await snapshotForJob(signal);
    requireOwner();
    return mediaRenameExecutor.apply(entryIds, false, importId);
  }),
  listMediaRenames: (offset = 0) => mediaRenameExecutor.history(20, offset).map(mediaRenameBatchForRenderer),
  originalFileName: (filePath: string) => {
    const original = importInventory.originalPath(filePath);
    if (original) return original;
    prepareOriginalNames();
    return originalNames.originalPath(filePath);
  },
  libraryCleanupHistory: (offset=0, search="") => libraryCleanup.history(20,offset,search).map((batch) => ({
    id: batch.id,
    createdAt: batch.createdAt,
    restoredAt: batch.restoredAt,
    expiresAt: null,
    items: batch.items.map((item) => ({ name: path.basename(item.from), folder: path.dirname(item.from), reason: CLEANUP_REASON_LABELS[item.reason], state: item.state, error: item.error })),
  })),
  restoreLibraryCleanup: async (batchId: string, index?: number) => {
    if (cleanupShouldWait() || libraryCleanupRunning) throw new Error('Wait for playback, scanning, and cleanup before restoring.');
    const result = await libraryJobs.run('Restore archived files',signal=>withTransfers(
      signal,false,checkpoint=>libraryCleanup.restoreAsync(batchId,index,checkpoint)
    ));
    maintenanceMessage='Restored '+result.restored+' files. '+result.skipped.length+' still need attention.';
    if (!result.restored) return { restored:0, skipped:result.skipped.length };
    // Restored subtitles return to the player's lists with a quick scan.
    void (async () => {
      const scanVersion = libraryMutationVersion;
      const scanned = await scanLibrary(loadLibrary(), { mode: 'quick', backgroundMetadataRefresh: false });
      if (saveLibraryFromScan(scanned, scanVersion)) notifyCatalogChanged();
    })().catch((error) => console.warn('[cleanup] Rescan after restore failed:', describeErrorForLog(error)));
    return { restored: result.restored, skipped: result.skipped.length };
  },
  getMediaRenameRecord: (batchId: string) => {
    const batch = mediaRenameExecutor.record(batchId);
    if (!batch) return null;
    return {
      ...mediaRenameBatchForRenderer(batch),
      changes: batch.operations.flatMap((operation) => (
        operation.role === 'video' || operation.role === 'sidecar' || operation.role === 'folder'
          ? [{ kind: operation.role, fromPath: operation.from, toPath: operation.to }]
          : []
      )),
    };
  },
  undoMediaRename: (batchId: string) => {
    mediaRenameExecutor.undo(batchId);
    return mediaRenameExecutor.history().map(mediaRenameBatchForRenderer);
  },
  libraryEpisodeUpdates: async () => {
    const profileId = getDesktopActiveProfileId();
    if (!profileId) return { shows: [], newlyAdded: [] };
    const items = libraryItemsFor(filterLibraryForProfile(loadLibrary(), profileId));
    return computeEpisodeUpdates(items, {
      progress: getAllProgress(profileId),
      now: Date.now(),
      seen: firstSeenDates(),
      schedules: showSchedulesFor(items),
    });
  },
  libraryHealth: async () => {
    const items = libraryItemsFor(loadLibrary());
    const profileId = getDesktopActiveProfileId();
    const updates = computeEpisodeUpdates(items, {
      progress: profileId ? getAllProgress(profileId) : {},
      now: Date.now(),
      seen: firstSeenDates(),
      schedules: showSchedulesFor(items),
    });
    const skipped = mediaRenameExecutor.plan().skipped
      .map((skip) => ({ title: skip.mediaTitle, fileName: path.basename(skip.filePath), reason: skip.reason }));
    return computeLibraryHealth(items, updates, skipped);
  },
  mediaRenameStatus: () => {
    const lastBatch = mediaRenameExecutor.history(1)[0];
    const mode = loadSettings().organizeFilesAfterSync || 'auto';
    const plan = mediaRenameExecutor.plan({ automatic: mode === 'auto' });
    return {
      mode,
      pendingFiles: plan.entries.filter((entry) => entry.kind === 'file').length,
      waitingFiles: plan.waitingFiles,
      skippedFiles: plan.skipped.length,
      lastBatch: lastBatch ? mediaRenameBatchForRenderer(lastBatch) : null,
      lastAutomaticError,
    };
  },
};

let scheduleRefresh: Promise<void> | null = null;
const scheduleFetchers = createScheduleFetchers({
  tvdb: () => getMetadataApiKey(loadSettings(), 'tvdb') || '',
  tmdb: () => getMetadataApiKey(loadSettings(), 'tmdb') || '',
});

/**
 * Cached full episode lists, returned at once so the next episode and missing
 * episodes show without waiting on TVmaze or AniList. Stale lists refresh in
 * the background (one refresh at a time), and windows are told to re-read
 * when anything changed.
 */
function showSchedulesFor(items: MediaItem[]) {
  const offline = loadMetadataOfflineModeFromDatabase() ?? Boolean(loadSettings().metadataOfflineMode);
  const database = getMediaRenameDatabase();
  const { schedules, stale } = readShowSchedules(database, items, { offline });
  if (stale.length && !scheduleRefresh) {
    scheduleRefresh = refreshShowSchedules(database, stale, { fetchers: scheduleFetchers })
      .then((changed) => {
        if (!changed) return;
        const window = getMainWindow();
        if (window && !window.isDestroyed()) window.webContents.send('library:episode-updates-changed');
      })
      .catch((error) => console.warn('[schedule] Background refresh failed:', describeErrorForLog(error)))
      .finally(() => { scheduleRefresh = null; });
  }
  return schedules;
}

/** Records newly seen titles and episodes (whole library, every profile) and returns all dates. */
function firstSeenDates(reconcilePresence = false) {
  try {
    return recordFirstSeen(getMediaRenameDatabase(), libraryItemsFor(loadLibrary()), { now: Date.now(), fileTime: fileAddedAt, reconcilePresence });
  } catch (error) {
    console.warn('[library] Could not record first-seen dates:', error instanceof Error ? error.message : error);
    return new Map();
  }
}

function libraryItemsFor(data: LibraryData): MediaItem[] {
  return [...(data.movies || []), ...(data.tvShows || []), ...(data.animeShows || [])];
}

/** A file's creation time on disk; only used to date a library that predates first-seen records. */
function fileAddedAt(filePath: string): number | null {
  try {
    const stat = fs.statSync(filePath);
    return stat.birthtimeMs || stat.mtimeMs || null;
  } catch {
    return null;
  }
}

// "Organize files after sync" set to automatic: once a scan has saved, apply
// every change that passes all checks. It never runs during playback or a
// scan, waiting until both are idle; a failure is reported in the Library
// sync card and leaves the library as it was.
const AUTO_ORGANIZE_DELAY_MS = 5000;
const AUTO_ORGANIZE_RETRY_MS = 60_000;
let autoOrganizeTimer: ReturnType<typeof setTimeout> | null = null;
let lastAutomaticError = '';

const libraryCleanup = createCleanupStore(getMediaRenameDatabase, path.join(USER_DATA_DIR, 'library-cleanup'), {
  beforeHold: (paths) => {
    const data = loadLibrary();
    const roots = flattenLibraryFolders(normalizeLibraryFolderGroups(data));
    importInventory.capturePaths(paths, roots);
  },
  moved: (from, to, held) => importInventory.moved([{ from, to, role: 'sidecar' }], held),
  validatePath: (file) => {
    const roots = flattenLibraryFolders(normalizeLibraryFolderGroups(loadLibrary()));
    const root = roots.find((value) => within(file, value));
    if (!root) throw new Error('The cleanup path is outside the configured libraries.');
    assertLibraryPath(file, root);
  },
});
const cleanupSettling = createFileSettling();
let libraryCleanupTimer: NodeJS.Timeout | null = null;
let libraryCleanupRunning = false;
let transferActive = false;
const LIBRARY_CLEANUP_DELAY_MS = 15_000;
const LIBRARY_CLEANUP_RETRY_MS = 60_000;
const execFileAsync = promisify(execFile);

/** Wait while anything plays or scans: subtitle checks read whole videos. */
const cleanupShouldWait = () => isPlaybackActivityActive() || activeScans.size > 0;

function subtitleTools(): SubtitleTools | null {
  const ffmpeg = findFFmpeg();
  const ffprobe = findFFprobe();
  if (!ffmpeg || !ffprobe) return null;
  const withSlot = async <T>(work: () => Promise<T>): Promise<T> => {
    const release = await acquireFfmpegToolSlot('subtitle check');
    try { return await work(); } finally { release(); }
  };
  const toSrt = (args: string[]) => withSlot(async () => (await execFileAsync(ffmpeg, ['-nostdin', '-v', 'error', ...args, '-f', 'srt', '-'], { maxBuffer: 64 * 1024 * 1024, timeout: 120_000 })).stdout);
  return {
    probe: (video) => withSlot(async () => {
      try {
        const { stdout } = await execFileAsync(ffprobe, ['-v', 'error', '-select_streams', 's', '-show_entries', 'stream=index,codec_name:stream_tags=language,title:stream_disposition=forced,hearing_impaired', '-of', 'json', video], { timeout: 30_000 });
        const streams = (JSON.parse(stdout) as { streams?: Array<{ index: number; codec_name?: string; tags?: { language?: string; title?: string }; disposition?: { forced?: number; hearing_impaired?: number } }> }).streams || [];
        return streams.map((stream): EmbeddedTrack => ({
          index: stream.index,
          codec: stream.codec_name || '',
          language: stream.tags?.language || '',
          title: `${stream.tags?.title || ''}${stream.disposition?.hearing_impaired ? ' SDH' : ''}`,
          forced: Boolean(stream.disposition?.forced),
        }));
      } catch {
        return null;
      }
    }),
    extract: (video, trackIndex) => toSrt(['-i', video, '-map', `0:${trackIndex}`]),
    convert: (sidecar) => toSrt(['-i', sidecar]),
    shouldStop: cleanupShouldWait,
  };
}

function scheduleLibraryCleanup(delayMs = LIBRARY_CLEANUP_DELAY_MS): void {
  if (loadSettings().cleanUpLibraryFiles === 'off') return;
  if (libraryCleanupTimer) clearTimeout(libraryCleanupTimer);
  libraryCleanupTimer = setTimeout(() => { void runLibraryCleanup(); }, delayMs);
  libraryCleanupTimer.unref?.();
}

let cleanupReview = new Map<string, CleanupCandidate>();
let reviewRevision = randomUUID();
let maintenanceMessage = '';
let lastSnapshot = 0;

async function snapshotForJob(signal: AbortSignal, compress = true) {
  if (cleanupShouldWait()) throw new Error('Finish playback and scanning first.');
  const version = libraryMutationVersion;
  await snapshotBeforeChange(compress);
  lastSnapshot = Date.now();
  await libraryJobs.checkpoint(signal);
  if (version !== libraryMutationVersion || cleanupShouldWait())
    throw new Error('The library changed. Review before continuing.');
}

async function reviewCleanup(signal: AbortSignal, automatic: boolean) {
  const roots = flattenLibraryFolders(normalizeLibraryFolderGroups(loadLibrary()));
  const found = await discoverCleanup(
    roots.filter((root) => !automatic || !manualOnly(root)),
    automatic ? null : subtitleTools(),
    libraryCleanup.subtitleCache,
    async () => {
      await libraryJobs.checkpoint(signal);
      if (cleanupShouldWait()) throw new Error('Library review stopped for playback or a scan.');
    },
    automatic,
  );
  signal.throwIfAborted();
  if (!found.length) return [];
  const keep = libraryCleanup.restoredPaths(found.map((item) => item.path));
  const protectedFile = importInventory.protection();
  return found.filter((item) => !keep.has(path.resolve(item.path)) && !protectedFile(item.path));
}

async function withTransfers<T>(
  signal: AbortSignal,
  automatic: boolean,
  run: (checkpoint: () => Promise<boolean>) => Promise<T>,
) {
  if (transferActive || cleanupShouldWait()) throw new Error('Wait for the current library activity to finish.');
  transferActive = true;
  const version = libraryMutationVersion;
  try {
    return await run(async () => {
      try {
        await libraryJobs.checkpoint(signal);
        if (!automatic) requireOwner();
        return (
          version === libraryMutationVersion &&
          !isAppShuttingDown &&
          !cleanupShouldWait() &&
          (!automatic || (automaticCleanup && !deferBackgroundWork()))
        );
      } catch {
        return false;
      }
    });
  } finally {
    transferActive = false;
  }
}

async function archiveFiles(files: CleanupCandidate[], signal: AbortSignal, automatic = false) {
  if (cleanupShouldWait() || libraryCleanup.hasPending())
    throw new Error('Finish playback, scans and pending transfers first.');
  const batch = await withTransfers(signal, automatic, (checkpoint) =>
    libraryCleanup.holdAsync(files, checkpoint),
  );
  if (!batch) {
    maintenanceMessage = 'No unchanged files were eligible.';
    return;
  }
  const removed = new Set(
    batch.items.filter((item) => item.state === 'held').map((item) => path.resolve(item.from)),
  );
  const data = loadLibrary();
  const movies = withoutRemovedSubtitles(data.movies, removed);
  const tvShows = withoutRemovedSubtitles(data.tvShows, removed);
  const animeShows = withoutRemovedSubtitles(data.animeShows, removed);
  if (movies.changed || tvShows.changed || animeShows.changed) {
    saveLibraryMutation({ ...data, movies: movies.items, tvShows: tvShows.items, animeShows: animeShows.items });
  }
  maintenanceMessage =
    'Archived ' + removed.size + ' of ' + files.length + ' files. See cleanup history for details.';
  const window = getMainWindow();
  if (window && !window.isDestroyed()) window.webContents.send('library:cleaned', { removed: removed.size });
  return batch.id;
}

async function runLibraryCleanup(): Promise<void> {
  libraryCleanupTimer = null;
  if (libraryCleanupRunning || loadSettings().cleanUpLibraryFiles === 'off') return;
  if (deferBackgroundWork() || cleanupShouldWait() || libraryJobs.busy || libraryJobs.paused) {
    scheduleLibraryCleanup(LIBRARY_CLEANUP_RETRY_MS);
    return;
  }
  libraryCleanupRunning = true;
  try {
    await libraryJobs.run('Automatic cleanup', async (signal) => {
      libraryCleanup.recoverInterrupted();
      if (libraryCleanup.hasPending()) return;
      // All subtitles, links and user-authored files need explicit review.
      const files = (await reviewCleanup(signal, true)).filter(
        (file) =>
          ['thumbs.db', 'desktop.ini'].includes(path.basename(file.path).toLowerCase()) && !manualOnly(file.path),
      );
      const ready = files.filter((item) => cleanupSettling.waitMs(item.path) === 0);
      if (ready.length !== files.length) scheduleLibraryCleanup(LIBRARY_CLEANUP_RETRY_MS);
      await libraryJobs.checkpoint(signal);
      if (!ready.length || cleanupShouldWait() || loadSettings().cleanUpLibraryFiles === 'off') return;
      await snapshotForJob(signal);
      if (loadSettings().cleanUpLibraryFiles === 'off') return;
      const allowed = ready.filter((item) => !manualOnly(item.path));
      if (allowed.length) await archiveFiles(allowed, signal, true);
    });
  } catch (error) {
    if (cleanupShouldWait()) scheduleLibraryCleanup(LIBRARY_CLEANUP_RETRY_MS);
    else console.warn('[cleanup] Review stopped:', describeErrorForLog(error));
  } finally {
    libraryCleanupRunning = false;
  }
}

async function maintainLibrary(request: MaintenanceRequest): Promise<MaintenanceReport> {
  let archivedBatch: string | undefined;
  let editId: number | undefined;
  let snapshots: MaintenanceReport['snapshots'];
  let copies: MaintenanceReport['copies'];
  const db = maintenanceStore();
  if (request.action === 'pause') libraryJobs.pause();
  if (request.action === 'resume') libraryJobs.resume();
  if (request.action === 'cancel') {
    libraryJobs.cancel();
    for (const scan of activeScans) scan.abort();
    maintenanceMessage = 'Cancellation requested. Completed changes remain in history.';
  }
  if (request.action === 'folder') {
    if (libraryJobs.busy) throw new Error('Wait for library work to finish before changing folder rules.');
    if (!flattenLibraryFolders(normalizeLibraryFolderGroups(loadLibrary())).includes(request.folder))
      throw new Error('Choose an existing library folder.');
    if (request.manual) {
      db.prepare('INSERT OR IGNORE INTO desktop_manual_roots VALUES (?)').run(request.folder);
      manualRoots.add(request.folder);
    } else {
      db.prepare('DELETE FROM desktop_manual_roots WHERE folder=?').run(request.folder);
      manualRoots.delete(request.folder);
    }
  }
  if (request.action === 'preview') {
    await libraryJobs.run('Review files', async (signal) => {
      const candidates = await reviewCleanup(signal, false);
      requireOwner();
      reviewRevision = randomUUID();
      cleanupReview = new Map(candidates.map((item) => [randomUUID(), item]));
      maintenanceMessage = candidates.length
        ? 'Select only files you want to archive.'
        : 'No eligible files found.';
    });
  }
  if (request.action === 'snaplist') {
    const folder = snapshotDirectory();
    await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
    const names = (await fs.promises.readdir(folder))
      .filter((name) => /^loom-[0-9]{13}-[a-f0-9-]{36}\.snapshot\.json$/.test(name))
      .sort()
      .reverse()
      .slice(request.offset, request.offset + 20);
    snapshots = await Promise.all(
      names.map(async (name) => {
        const manifest = JSON.parse(await fs.promises.readFile(path.join(folder, name), 'utf8')) as {
          bytes: number;
        };
        return { name, created: Number(name.split('-')[1]), bytes: manifest.bytes };
      }),
    );
  }
  if (request.action === 'export') {
    await libraryJobs.run('Export snapshot', async (signal) => {
      const file = path.join(snapshotDirectory(), request.name);
      const destination = path.join(
        snapshotDirectory(),
        'recovered-' + Date.now() + '-' + randomUUID() + '.sqlite',
      );
      await libraryJobs.checkpoint(signal);
      requireOwner();
      await desktopWork({ kind: 'export', file, destination });
      maintenanceMessage =
        'Verified database exported to ' + path.basename(destination) + '. The live library is unchanged.';
    });
  }
  if (request.action === 'compare') {
    copies = await libraryJobs.run('Compare movie files', async (signal) => {
      const library = loadLibrary();
      const roots = flattenLibraryFolders(normalizeLibraryFolderGroups(library));
      const byId = new Map(library.movies.map((item) => [item.id, item]));
      const movies = [...new Set(request.ids)].map((id) => {
        const item = byId.get(id);
        const root = item && roots.find((root) => within(item.filePath, root));
        if (!item || !root) throw new Error('Choose local movies in this library.');
        assertLibraryPath(item.filePath, root);
        const stat = fs.lstatSync(item.filePath);
        if (!stat.isFile()) throw new Error('Choose regular movie files.');
        return {
          id,
          path: item.filePath,
          identity: inventoryIdentity(item.filePath),
          bytes: stat.size,
          uniqueFile: stat.nlink === 1,
        };
      });
      if (movies.length < 2) throw new Error('Select at least two different files.');
      if (cleanupShouldWait()) throw new Error('Finish playback and scanning before comparing files.');
      const result = [];
      for (const movie of movies) {
        await libraryJobs.checkpoint(signal);
        requireOwner();
        if (cleanupShouldWait()) throw new Error('Comparison interrupted by playback or scanning.');
        const [hash] = await desktopWork({ kind: 'hash', files: [movie.path] }, signal);
        result.push({ id: movie.id, bytes: movie.bytes, hash, uniqueFile: movie.uniqueFile });
      }
      if (movies.some((item) => inventoryIdentity(item.path) !== item.identity))
        throw new Error('A movie changed while comparing. Try again.');
      return result;
    });
  }
  if (request.action === 'snapshots') {
    await fs.promises.mkdir(snapshotDirectory(), { recursive: true, mode: 0o700 });
    requireOwner();
    const error = await shell.openPath(snapshotDirectory());
    if (error) throw new Error(error);
  }
  if (
    request.action === 'snapshot' ||
    request.action === 'edit' ||
    request.action === 'undo' ||
    request.action === 'archive'
  ) {
    await libraryJobs.run('Database snapshot', async (signal) => {
      await snapshotForJob(signal, request.action !== 'snapshot');
      requireOwner();
      if (request.action === 'archive') {
        if (request.revision !== reviewRevision) throw new Error('Review the latest file list first.');
        const files = [...new Set(request.ids)].map((id) => cleanupReview.get(id));
        if (files.some((item) => !item)) throw new Error('Refresh the list before archiving.');
        archivedBatch = await archiveFiles(files as CleanupCandidate[], signal);
        cleanupReview.clear();
        reviewRevision = randomUUID();
      } else if (request.action === 'edit' || request.action === 'undo') {
        editId = editMetadata(request, libraryItemsFor(loadLibrary()));
        if (editId !== undefined) {
          cachedLibrary = null;
          advanceLibraryMutationVersion();
          maintenanceMessage = request.action === 'undo' ? 'Restored the selected edit.' : 'Metadata saved.';
        } else maintenanceMessage = 'No fields changed.';
      } else maintenanceMessage = 'Database snapshot saved and verified.';
    });
  }
  requireOwner();
  return {
    archivedBatch,
    copies,
    snapshots,
    paused: libraryJobs.paused,
    running: [...libraryJobs.names, ...(activeScans.size ? ['Library scan'] : [])],
    manualFolders: [...manualRoots],
    revision: reviewRevision,
    message: maintenanceMessage,
    lastSnapshot,
    archiveCount: (
      db.prepare('SELECT COUNT(*) AS count FROM library_cleanup_batches WHERE restored_at=0').get() as {
        count: number;
      }
    ).count,
    editId,
    changes: request.action === 'edits' ? editHistory(request.offset) : undefined,
    sameCandidates: request.action === 'status' && request.revision === reviewRevision,
    candidates:
      request.action === 'status' && request.revision === reviewRevision
        ? []
        : [...cleanupReview].map(([id, item]) => ({
            id,
            name: item.path,
            reason: CLEANUP_REASON_LABELS[item.reason],
          })),
  };
}

function scheduleAutomaticOrganize(delayMs = AUTO_ORGANIZE_DELAY_MS): void {
  if ((loadSettings().organizeFilesAfterSync || 'auto') !== 'auto') return;
  if (autoOrganizeTimer) clearTimeout(autoOrganizeTimer);
  autoOrganizeTimer = setTimeout(() => { void runAutomaticOrganize(); }, delayMs);
  autoOrganizeTimer.unref?.();
}

async function runAutomaticOrganize(): Promise<void> {
  autoOrganizeTimer = null;
  if ((loadSettings().organizeFilesAfterSync || 'auto') !== 'auto') return;
  if (libraryJobs.busy || libraryJobs.paused || deferBackgroundWork() || activeScans.size > 0) {
    scheduleAutomaticOrganize(AUTO_ORGANIZE_RETRY_MS);
    return;
  }
  try {
    await refreshMatchConfirmations();
    // A scan or playback may have started while the sources were asked.
    if (deferBackgroundWork() || activeScans.size > 0) {
      scheduleAutomaticOrganize(AUTO_ORGANIZE_RETRY_MS);
      return;
    }
    if(libraryJobs.busy||libraryJobs.paused){scheduleAutomaticOrganize(AUTO_ORGANIZE_RETRY_MS);return;}
    if((loadSettings().organizeFilesAfterSync || 'auto') !== 'auto')return;
    const { ids, retryAfterMs } = mediaRenameExecutor.automaticPlan();
    if (retryAfterMs !== undefined) scheduleAutomaticOrganize(retryAfterMs);
    if (!ids.length) return;
    const result = await libraryJobs.run('Automatic organization', async signal => {
      await snapshotForJob(signal);
      if ((loadSettings().organizeFilesAfterSync || 'auto') !== 'auto') return null;
      return mediaRenameExecutor.apply(ids, true);
    });
    lastAutomaticError = '';
    if (!result) return;
    if (result.renamed === 0) return;
    console.info(`[rename] Organized ${result.renamed} file(s) after sync.`);
    const window = getMainWindow();
    if (window && !window.isDestroyed()) window.webContents.send('library:files-organized', { renamed: result.renamed });
  } catch (error) {
    lastAutomaticError = error instanceof Error ? error.message : String(error);
    console.warn('[rename] Automatic organize after sync failed:', describeErrorForLog(error));
  }
}

const photoLibraryService = createPhotoLibraryService(async () => {
  const result = await showOpenFolderDialog({
    properties: ['openDirectory'],
    buttonLabel: 'Add Photos Folder',
    message: 'Choose a folder containing photos for Loom.',
  });
  return result.canceled ? null : result.filePaths[0] || null;
});

const mediaLibrariesService = createMediaLibrariesService(async () => {
  const result = await showOpenFolderDialog({ properties: ['openDirectory'], buttonLabel: 'Add library folder' });
  return result.canceled ? null : result.filePaths[0] || null;
});

registerIpcHandlers<LibraryData, AppSettings>({
  ...mediaRenameHandlers,
  maintainLibrary,
  mediaLibraries: mediaLibrariesService,
  photos: photoLibraryService,
  getMediaServerPort: () => getMediaServerPort(),
  localAccessToken: LOCAL_ACCESS_TOKEN,
  openAddonPlayback: stremioPlayback.open,
  openAddonBrowserPlayback: stremioPlayback.openBrowser,
  closeAddonPlayback: stremioPlayback.close,
  showOpenFolderDialog,
  loadLibrary,
  libraryForRenderer,
  desktopPerformance,
  libraryIndexForRenderer: compactLibraryIndexForRenderer,
  libraryIndexIfChanged: compactLibraryIndexIfChanged,
  // Detail reads must return the persisted library snapshot. Provider refreshes
  // belong to explicit metadata-refresh actions, not opening a local title.
  libraryItemForRenderer: compactLibraryItemForRenderer,
  scanLibrary,
  saveLibraryFromScan,
  saveLibraryScanCheckpoint,
  getLibraryMutationVersion: () => libraryMutationVersion,
  cacheArtworkNow,
  addFolderToLibrary,
  removeFolderFromLibrary,
  saveLibraryMutation,
  assertLocalMediaPath,
  authorizeMediaPath: (filePath) => assertProfileCanAccessPath(loadLibrary(), requireDesktopProfileId(), filePath),
  assertSubtitleCanAccessMediaPath: (mediaFilePath, subtitleFilePath) =>
    assertSubtitleCanAccessMediaPath(loadLibrary(), requireDesktopProfileId(), mediaFilePath, subtitleFilePath),
  registerSubtitleResource: (mediaFilePath, subtitleFilePath) => {
    assertLocalMediaPath(subtitleFilePath);
    if (!isSubtitleFileName(subtitleFilePath)) throw new Error('Unsupported subtitle file.');
    assertSubtitleCanAccessMediaPath(
      loadLibrary(),
      requireDesktopProfileId(),
      mediaFilePath,
      subtitleFilePath,
    );
    return registerResource(
      getLanHmacSecret(),
      'subtitle',
      subtitleFilePath,
      mediaFilePath,
    );
  },
  needsBrowserTranscoding,
  browserPlaybackPlan,
  listIptvSources: () => iptvService.listSources(),
  addIptvSource: (input) => iptvService.addSource(input),
  updateIptvSource: (sourceId, patch) => iptvService.updateSource(sourceId, patch),
  removeIptvSource: (sourceId) => iptvService.removeSource(sourceId),
  refreshIptvSource: async (sourceId) => {
    await iptvService.refreshSource(sourceId);
    return iptvService.listSources();
  },
  setIptvPageActive: (active: boolean) => {
    if (active) iptvService.startHealthChecks();
    else iptvService.stopHealthChecks();
  },
  listIptvChannels: (request) => iptvService.listChannels(request),
  resolveIptvStreamUrl: (sourceId, channelId) => iptvService.getChannelStreamUrl(sourceId, channelId),
  setIptvFavorite: (sourceId: string, channelId: string, favorite: boolean) => iptvService.setFavorite(sourceId, channelId, favorite),
  iptvGuide: (references: string[], fromMs: number, toMs: number) => iptvService.guide(references, fromMs, toMs),
  explainIptvChannel: async (reference: string) => {
    const parsed = parseIptvPlaybackReference(reference);
    return parsed ? iptvService.explainChannel(parsed.sourceId, parsed.channelId) : null;
  },
  loadSettings,
  settingsForRenderer: () => {
    const settings = loadSettings();
    try {
      requireOwner();
      return settingsForRenderer(settings);
    } catch {
      return settingsPreferencesForRenderer(settings);
    }
  },
  authorizeSettingsWrite: () => { requireOwner(); },
  requestLibrarySync: () => {
    if (automaticSync) monitor.requestSweep();
  },
  saveSettings,
  onSettingsSaved: (previousSettings, nextSettings) => {
    automaticCleanup = nextSettings.cleanUpLibraryFiles !== 'off';
    if(previousSettings.autoSyncIntervalHours!==nextSettings.autoSyncIntervalHours){
      automaticSync=nextSettings.autoSyncIntervalHours!==0;
      updateMonitoredRoots(loadLibrary());
    }
    const previousOrganizeMode = previousSettings.organizeFilesAfterSync || 'auto';
    const nextOrganizeMode = nextSettings.organizeFilesAfterSync || 'auto';
    if (previousOrganizeMode !== 'auto' && nextOrganizeMode === 'auto') scheduleAutomaticOrganize();
    analysisCoordinator.settingsChanged();
    refreshNativePlaybackDisplaySleepTimeout();
    if (!loadSettings().localNetworkSharingEnabled) stopTranscodesForScope('lan:');
  },
  getUnifiedDesktopServerState: waitForUnifiedDesktopServerState,
  configureUnifiedDesktopOwner,
  openUnifiedDesktopAdmin,
  syncLanAdvertisement,
  testMetadataKeys,
  getLanShareToken,
  getLanServerBase,
  isLanSharingEnabled,
  getLocalNetworkNameFast,
  getLocalNetworkAddresses,
  discoverLanPeers,
  connectRemoteLibrary: remoteLibraryClient.connect,
  requestRemoteLibrary: remoteLibraryClient.request,
  getRemoteLibrarySession: remoteLibraryClient.getSession,
  disconnectRemoteLibrary: remoteLibraryClient.disconnect,
  revokeDeviceProfileAccess,
  // Viewer state resolves the active desktop profile in the main process; the
  // renderer never chooses a profile ID for progress calls.
  getProgress: (filePath) => {
    const profileId = getDesktopActiveProfileId();
    return profileId ? getProgress(profileId, filePath) : null;
  },
  getAllProgress: () => {
    const profileId = getDesktopActiveProfileId();
    return profileId ? getAllProgress(profileId) : {};
  },
  saveProgress: (filePath, position, duration, expectedProfileId) =>
    saveProgress(requireDesktopProfileId(expectedProfileId), filePath, position, duration),
  importProgress: (progress, expectedProfileId) => importProgress(requireDesktopProfileId(expectedProfileId), progress),
  listProfiles: profileSummaries,
  chooseProfileAvatar: async () => {
    requireOwner();
    const result = await dialog.showOpenDialog({
      title: 'Choose profile image',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    });
    const filePath = result.filePaths[0];
    if (result.canceled || !filePath) return null;
    if ((await fs.promises.stat(filePath)).size > 10 * 1024 * 1024) {
      throw new Error('Choose an image smaller than 10 MB.');
    }
    const source = nativeImage.createFromPath(filePath);
    if (source.isEmpty()) throw new Error('That image could not be opened.');
    const size = source.getSize();
    const side = Math.min(size.width, size.height);
    const square = source.crop({
      x: Math.floor((size.width - side) / 2),
      y: Math.floor((size.height - side) / 2),
      width: side,
      height: side,
    }).resize({ width: 256, height: 256, quality: 'best' });
    const avatar = `data:image/png;base64,${square.toPNG().toString('base64')}`;
    if (avatar.length > 512 * 1024) throw new Error('That image is too complex. Try a smaller image.');
    return avatar;
  },
  getActiveProfileState: getDesktopActiveProfileState,
  createProfile: (input) => {
    requireOwner();
    createProfile(input);
    broadcastProfilesChanged();
    return profileSummaries();
  },
  updateProfile: (profileId, patch) => {
    if (!canConfigureInitialOwnerProfile(profileId)) requireOwner();
    updateProfile(profileId, patch);
    broadcastProfilesChanged();
    return profileSummaries();
  },
  deleteProfile: (profileId) => {
    requireOwner();
    deleteProfile(profileId);
    broadcastProfilesChanged();
    return profileSummaries();
  },
  exportProfile: async (profileId) => {
    requireOwner();
    try {
      const bundle = exportProfileData(profileId);
      const result = await dialog.showSaveDialog({
        title: 'Export Loom profile',
        defaultPath: `${bundle.profile.name.replace(/[^a-z0-9_-]+/gi, '-') || 'profile'}.loomprofile.json`,
        filters: [{ name: 'Loom Profile', extensions: ['loomprofile.json', 'json'] }],
      });
      if (result.canceled || !result.filePath) return { ok: false };
      await fs.promises.writeFile(result.filePath, JSON.stringify(bundle), { encoding: 'utf8', flag: 'wx' }).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
        await fs.promises.writeFile(result.filePath as string, JSON.stringify(bundle), 'utf8');
      });
      return { ok: true, path: result.filePath };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Profile export failed.' };
    }
  },
  importProfile: async () => {
    requireOwner();
    try {
      const result = await dialog.showOpenDialog({
        title: 'Import Loom profile',
        properties: ['openFile'],
        filters: [{ name: 'Loom Profile', extensions: ['json'] }],
      });
      const filePath = result.filePaths[0];
      if (result.canceled || !filePath) return { ok: false };
      if ((await fs.promises.stat(filePath)).size > 25 * 1024 * 1024) throw new Error('The profile file is larger than 25 MB.');
      const bundle = parseRequiredJson(
        await fs.promises.readFile(filePath, 'utf8'),
        profileExportSchema,
        'Profile import',
      );
      const imported = importProfileData(bundle);
      broadcastProfilesChanged();
      return {
        ok: true,
        profile: profileSummaries().find((profile) => profile.id === imported.profile.id),
        importedProgress: imported.importedProgress,
        skippedProgress: imported.skippedProgress,
        importedLists: imported.importedLists,
        skippedLists: imported.skippedLists,
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Profile import failed.' };
    }
  },
  selectProfile: (profileId, pin) => selectDesktopProfile(profileId, pin),
  selectGuestProfile: () => createAndSelectGuest(DESKTOP_DEVICE_ID),
  lockProfile: () => lockProfile(DESKTOP_DEVICE_ID),
  reorderProfiles: (profileIds) => {
    requireOwner();
    const profiles = reorderProfiles(profileIds);
    broadcastProfilesChanged();
    return profiles.map((profile) => ({
      id: profile.id,
      name: profile.name,
      avatarKey: profile.avatarKey,
      colorKey: profile.colorKey,
      type: profile.type,
      hasPin: profile.hasPin,
      isGuest: profile.isGuest,
      sortOrder: profile.sortOrder,
      ...(profile.lastUsedAt ? { lastUsedAt: profile.lastUsedAt } : {}),
    }));
  },
  changeProfilePin,
  resetOwnerProfile,
  setAutomaticSignIn: setDesktopAutomaticSignIn,
  getProfilePreferences: () => getProfilePreferences(requireDesktopProfileId()),
  saveProfilePreferences: (patch, expectedProfileId) => saveProfilePreferences(requireDesktopProfileId(expectedProfileId), patch),
  getProfileRestrictions: (profileId) => {
    requireOwner();
    return getProfileRestrictions(profileId);
  },
  saveProfileRestrictions: (profileId, input) => {
    requireOwner();
    return saveProfileRestrictions(profileId, input);
  },
  getProfileLists: (kind) => getProfileLists(requireDesktopProfileId(), kind),
  setProfileListEntry: (mediaId, kind, present, expectedProfileId) => setProfileListEntry(requireDesktopProfileId(expectedProfileId), mediaId, kind, present),
  getPlaybackTrackPreferences: (scope) => {
    const profileId = getDesktopActiveProfileId();
    return profileId ? getPlaybackTrackPreferences(profileId, scope) : {};
  },
  savePlaybackTrackPreferences: (scope, preferences, expectedProfileId) => savePlaybackTrackPreferences(requireDesktopProfileId(expectedProfileId), scope, preferences as Parameters<typeof savePlaybackTrackPreferences>[2]),
  listStremioPlugins: () => stremioPluginService.listManaged().map(stremioPluginSummaryForRenderer),
  listAvailableStremioPlugins: () => stremioPluginService
    .listForProfile(requireDesktopProfileId())
    .map(stremioPluginSummaryForRenderer),
  listOfficialStremioAddons: () => [...OFFICIAL_STREMIO_ADDONS],
  reviewOfficialStremioAddon: async (officialId) => stremioPluginReviewForRenderer(
    await stremioPluginService.reviewManifestUrl(
      officialStremioManifestUrl(officialId),
      officialStremioAddonId(officialId),
    ),
  ),
  reviewStremioManifestUrl: async (manifestUrl, expectedAddonId) => {
    if (expectedAddonId) {
      if (EMBEDDED_STREMIO_ADDON_IDS.has(expectedAddonId)) throw new Error('Built-in addons cannot be replaced.');
      // A configured-link return must belong to an owner-managed provider.
      stremioPluginService.configurationUrl(expectedAddonId);
    }
    return stremioPluginReviewForRenderer(
      await stremioPluginService.reviewManifestUrl(normalizeStremioManifestLink(manifestUrl), expectedAddonId),
    );
  },
  reviewInstalledStremioAddon: async (addonId) => stremioPluginReviewForRenderer(
    await stremioPluginService.reviewInstalled(addonId),
  ),
  approveStremioAddon: async (addonId, reviewToken) => stremioPluginSummaryForRenderer(
    await stremioPluginService.approve(addonId, reviewToken),
  ),
  disableStremioAddon: async (addonId) => stremioPluginSummaryForRenderer(
    await stremioPluginService.disable(addonId),
  ),
  removeStremioAddon: async (addonId) => {
    const removed = await stremioPluginService.remove(addonId);
    if (removed) removePluginArtworkForAddon(addonId);
    return removed;
  },
  listStremioProfileAccess: (profileId) => [...stremioPluginService.listManagedProfileAccess(profileId)],
  setStremioProfileAccess: (profileId, addonId, enabled) => stremioPluginService.setProfileAccess(
    profileId,
    addonId,
    enabled,
  ),
  getStremioAddonConfiguration: (addonId) => stremioPluginService.getConfigurationState(addonId),
  saveStremioAddonConfiguration: (addonId, values) => stremioPluginService.saveConfiguration(addonId, values),
  listStremioPluginAudit: (addonId, limit) => stremioPluginService.listAudit(addonId, limit),
  fetchStremioCatalog: async (addonId, request) => {
    const profileId = requireDesktopProfileId();
    const options = stremioWireOptions(profileId, addonId);
    return stremioCatalogResult(
      addonId,
      request,
      await stremioPluginService.fetchCatalogComplete(profileId, addonId, request),
      (source) => pluginArtworkDeliveryUrl(addonId, source),
      options,
    );
  },
  fetchStremioMeta: async (addonId, request) => {
    // The host-issued key names the provider ID. Metadata may come from any
    // add-on this profile can use that declares `meta` for that ID, as in
    // Stremio, so a catalog-only add-on's titles still open with details.
    const itemIdentity = parseStremioItemId(request?.id);
    if (!itemIdentity || !stremioTypesMatch(request?.type, itemIdentity.type)) {
      throw new StremioPluginServiceError(
        'STREMIO_PLUGIN_INVALID_ITEM_ID',
        'The requested Discover item is not a valid host-issued item key.',
      );
    }
    const profileId = requireDesktopProfileId();
    const options = stremioWireOptions(profileId, addonId);
    return stremioMetaResult(
      addonId,
      await stremioPluginService.fetchMeta(profileId, addonId, {
        ...request,
        type: itemIdentity.type,
        id: itemIdentity.providerId,
      }),
      (source) => pluginArtworkDeliveryUrl(addonId, source),
      options,
    );
  },
  fetchStremioMetaByItem: async (request) => {
    const itemIdentity = parseStremioItemId(request?.id);
    if (!itemIdentity || !stremioTypesMatch(request?.type, itemIdentity.type)) {
      throw new StremioPluginServiceError(
        'STREMIO_PLUGIN_INVALID_ITEM_ID',
        'The requested Discover item is not a valid host-issued item key.',
      );
    }
    const profileId = requireDesktopProfileId();
    const options = stremioWireOptions(profileId, itemIdentity.addonId);
    return stremioMetaResult(
      itemIdentity.addonId,
      await stremioPluginService.fetchMeta(profileId, itemIdentity.addonId, {
        ...request,
        type: itemIdentity.type,
        id: itemIdentity.providerId,
      }),
      (source) => pluginArtworkDeliveryUrl(itemIdentity.addonId, source),
      options,
    );
  },
  getStremioManifestUrl: (addonId, revision) => {
    const record = stremioPluginService.listManaged().find(candidate => candidate.addonId === addonId);
    if (!record || stremioPluginSummaryForRenderer(record).revision !== revision) throw new Error('This add-on changed. Reopen Manage before editing its URL.');
    return stremioPluginService.manifestUrlForEditing(addonId);
  },
  openStremioConfiguration: async (addonId, revision) => {
    const record = stremioPluginService.listManaged().find(candidate => candidate.addonId === addonId);
    if (!record || stremioPluginSummaryForRenderer(record).revision !== revision) throw new Error('This addon changed. Review it again before configuring it.');
    const url = stremioPluginService.configurationUrl(addonId);
    try { await shell.openExternal(url); } catch { throw new Error('The provider configuration page could not be opened.'); }
    return true;
  },
  stremioMagnetLink: stremioPlayback.magnetLink,
  openStremioExport: stremioPlayback.exportSource,
  validateStremioPlayback: stremioPlayback.validate,
  stremioServiceStatus: torrentEngine.status,
  prepareStremioTorrent: stremioPlayback.prepareTorrent,
  selectStremioTorrent: stremioPlayback.selectTorrent,
  fetchStremioStreams: async (addonId, request, signal) => {
    signal?.throwIfAborted();
    const profileId = requireDesktopProfileId();
    const selectionRevision = getDesktopActiveProfileState().selectionRevision;
    const options = stremioWireOptions(profileId, addonId);
    if (addonId === 'org.archive.clean' && request.type === 'movie' && request.id.startsWith('archive:')) {
      const source = await resolveArchivePlaybackSource(request.id.slice('archive:'.length), signal);
      signal?.throwIfAborted();
      const reference = stremioPlayback.issue({
        profileId, addonId, revision: options.sourceRevision,
        selectionRevision,
        url: source, sourceKind: 'https-media',
      });
      return { addonId, sourceRevision: options.sourceRevision, streams: [{ id: request.id, transport: 'media', playbackReference: reference }], playableCount: 1, unsupportedPeerToPeerCount: 0, rejectedCount: 0 };
    }
    return stremioStreamResult(
      await stremioPluginService.fetchStreams(profileId, addonId, {
        type: request.type,
        videoId: request.id,
        ...(request.extra ? { extra: request.extra } : {}),
      }, signal),
      options,
    );
  },
  fetchStremioSubtitles: async (addonId, request) => {
    const profileId = requireDesktopProfileId();
    const options = stremioWireOptions(profileId, addonId);
    const result = await stremioPluginService.fetchSubtitles(profileId, addonId, {
      type: request.type,
      videoId: request.id,
      ...(request.extra ? { extra: request.extra } : {}),
    });
    return {
      addonId,
      sourceRevision: options.sourceRevision,
      subtitles: result.subtitles.map(({ language, url }) => ({ language, token: options.subtitleToken(addonId, { url, language }) })),
    };
  },
  downloadStremioSubtitle: async (token) => {
    const profileId = requireDesktopProfileId();
    const grant = stremioSubtitleTokens.resolve(token, profileId);
    if (!grant) {
      throw new StremioPluginServiceError('STREMIO_PLUGIN_SUBTITLE_EXPIRED', 'This subtitle listing has expired. Search again.', true);
    }
    // A replaced manifest or new configuration may no longer offer this file.
    if (currentStremioSourceRevision(profileId, grant.addonId) !== grant.revision) {
      throw new StremioPluginServiceError('STREMIO_PLUGIN_RESULT_STALE', 'This add-on changed after the subtitle was listed. Search again.', true);
    }
    const text = await stremioPluginService.fetchSubtitleFile(profileId, grant.addonId, grant.url);
    // A save or re-review during the download makes the file obsolete for this grant.
    if (currentStremioSourceRevision(profileId, grant.addonId) !== grant.revision) {
      throw new StremioPluginServiceError('STREMIO_PLUGIN_RESULT_STALE', 'This add-on changed while the subtitle downloaded. Search again.', true);
    }
    return { text };
  },
  issueStremioItemKey: (type, providerId) => {
    requireDesktopProfileId();
    // Only shared public identities (IMDb) can be named by the renderer.
    // Add-on catalog keys are still issued only from provider responses.
    if ((type !== 'movie' && type !== 'series') || !/^tt\d{5,12}$/.test(providerId)) {
      throw new StremioPluginServiceError('STREMIO_PLUGIN_INVALID_ITEM_ID', 'Only IMDb movie and series IDs can be looked up this way.');
    }
    return stremioItemId(DISCOVER_ITEM_NAMESPACE, type, providerId);
  },
  getMediaSegments: skipSegmentService.getSegments,
  saveManualMediaSegment: skipSegmentService.saveManualSegment,
  deleteManualMediaSegment: skipSegmentService.deleteManualSegment,
  undoManualMediaSegment: skipSegmentService.undoManualSegment,
  getManagedMediaSegments: (request) => getManagedSegmentCandidates(request?.mediaId, request?.season, request?.episode).map((candidate) => ({
    id: candidate.id,
    mediaId: candidate.mediaId,
    season: candidate.season,
    episode: candidate.episode,
    type: candidate.type,
    startMs: candidate.startMs,
    endMs: candidate.endMs,
    confidence: candidate.confidence,
    source: candidate.source,
    status: candidate.status,
    mediaDurationMs: candidate.mediaDurationMs,
    updatedAt: candidate.updatedAt,
    analysisMetadata: candidate.analysisMetadata,
  })),
  updateManagedMediaSegment: updateSegmentCandidate,
  eraseManagedMediaSegments: (request) => ({ removed: eraseAutomaticSegmentCandidates(request.mediaId, request.season, request.episode) }),
  setPlaybackActivityLease: (key, active, label) => {
    setPlaybackActivityLease(key, active, label);
    if (active) for (const scan of backgroundScans) scan.abort();
    if (active) desktopPlaybackLeases.add(key);
    else desktopPlaybackLeases.delete(key);
    idleMemoryTrimmer.playbackChanged();
    if (!active) void analysisCoordinator.tick();
  },
  getLocalSegmentAnalysisStatus: analysisCoordinator.status,
  analyzeLocalSegmentSeason: async (mediaId, season) => {
    analysisCoordinator.enqueueScope({ mediaId, season });
    return skipSegmentService.getSegments({ mediaId, season });
  },
  runLocalSegmentAnalysis: (scope) => ({ queued: analysisCoordinator.enqueueScope(scope) }),
  cancelLocalSegmentAnalysis: (request) => ({
    cancelled: request?.kind === 'manual'
      ? analysisCoordinator.cancelManual()
      : analysisCoordinator.cancel(request?.jobKey),
  }),
  pauseLocalSegmentAnalysis: () => { analysisCoordinator.pause(); return true; },
  resumeLocalSegmentAnalysis: () => { analysisCoordinator.resume(); return true; },
  cleanupLocalSegmentAnalysis: () => ({ queued: analysisCoordinator.cleanup() }),
  rebuildLocalSegmentAnalysis: analysisCoordinator.rebuild,
  customArtworkForRenderer,
  saveCustomArtwork: saveCustomArtworkAndRefreshCatalog,
  getOfficialMetadataCandidates,
  applyOfficialMetadataCandidate,
  refreshOfficialArtwork,
  getPlaybackLogo,
  getStreamingProviders,
  refreshIncompleteMetadata,
  requestMetadataProvider,
  importCustomArtwork,
  backupDatabase,
  clearAppData,
  getUpdateState,
  checkForUpdates,
  installDownloadedUpdate,
  findFFmpeg,
  getTranscodeCapabilities,
  safeResult,
  probeMedia,
  canPrepareNextEpisode: (filePath) => {
    if (!cachedLibrary || activeScans.size || !path.isAbsolute(filePath) || isNetworkLikePath(filePath)) return false;
    const work = managedFfmpegCounts();
    return !work.tools && !work.queuedTools && !work.playback && !work.analysis
      && !powerMonitor.isOnBatteryPower() && !isThermallyConstrained() && !lowMemory(process.getSystemMemoryInfo());
  },
  startTranscode,
  stopTranscode,
  isTrustedSender: (event) => {
    const window = getMainWindow();
    const activeWindow = window && !window.isDestroyed() ? window : null;
    const windowIdentity = getMainWindowIpcIdentity();
    const identityMatchesWindow = Boolean(
      activeWindow
      && windowIdentity
      && activeWindow.webContents.id === windowIdentity.webContentsId,
    );
    const readBoolean = (read: () => boolean | null | undefined): boolean => {
      try {
        return read() === true;
      } catch {
        return false;
      }
    };
    return isTrustedIpcSender({
      senderWebContentsId: event.sender.id,
      senderFrameIsMainFrame: readBoolean(() => (
        event.senderFrame?.frameTreeNodeId === event.sender.mainFrame.frameTreeNodeId
      )),
      senderFrameUrl: (() => {
        try {
          return event.senderFrame?.url ?? null;
        } catch {
          return null;
        }
      })(),
      mainWindowWebContentsId: identityMatchesWindow && windowIdentity ? windowIdentity.webContentsId : null,
      expectedAppUrl: identityMatchesWindow && windowIdentity ? windowIdentity.expectedAppUrl : null,
      mainWindowDestroyed: !identityMatchesWindow,
    });
  },
});

// VideoPlayer keeps Chromium/HLS as its compatibility backend. Local desktop
// playback can additionally use the trusted native-engine handlers registered above.

// ─── App lifecycle ────────────────────────────────────────────────────────────

export const mediaServerDeps = {
  ALLOWED_CORS_ORIGINS,
  serveAddonPlayback: stremioPlayback.serve,
  LOCAL_ACCESS_HEADER,
  // LOCAL_ACCESS_TOKEN is intentionally not passed. The media server authorizes
  // through the closures below and never holds a credential it could serialize
  // into an HTTP response (audit A.2).
  allowedCorsOrigin,
  authorizeLanRequest,
  authorizeLocalRequest,
  assertProfileCanAccessPath: (profileId: string, filePath: string) => assertProfileCanAccessPath(loadLibrary(), profileId, filePath),
  createProgressPathCheck: (profileId: string) => createProgressPathCheck(loadLibrary(), profileId),
  assertSubtitleCanAccessMediaPath: (profileId: string, mediaFilePath: string, subtitleFilePath: string) =>
    assertSubtitleCanAccessMediaPath(loadLibrary(), profileId, mediaFilePath, subtitleFilePath),
  decodeDataUrl,
  getLanServerBase,
  getLanHmacSecret,
  getLibraryRevision: () => libraryMutationVersion,
  getMediaSegments: skipSegmentService.getSegments,
  getOfficialMetadataCandidates,
  customArtworkForRenderer,
  saveCustomArtwork: saveCustomArtworkAndRefreshCatalog,
  refreshIncompleteMetadata,
  requestMetadataProvider,
  applyOfficialMetadataCandidate,
  getWebRendererDevServerUrl: () => MAIN_WINDOW_DEV_SERVER_URL || null,
  getWebRendererRoot: () => path.join(__dirname, '../renderer/main_window'),
  handleLanPairRequest,
  handleLanPairStatusRequest,
  handleLanRefreshRequest,
  isExternalArtworkUrl,
  isImageFileName,
  isLanSharingEnabled,
  isLoopbackRequest,
  isSignedLanRequestValid,
  // Load only when the server actually starts. A losing second-instance
  // process exits before this getter is read, so it cannot rotate the first
  // installation identity during a simultaneous launch.
  get lanTlsIdentity() {
    return loadOrCreateLanTlsIdentity(app.getPath('userData'), getLocalNetworkAddresses());
  },
  libraryEtagFor,
  compactLibraryIndexForLocalNetwork,
  compactLibraryItemForLocalNetwork,
  canProfileAccessMediaId: (profileId: string, mediaId: string) => (
    findLibraryItem(profileId, mediaId) !== null
  ),
  compactLibraryIndexForRenderer,
  compactLibraryItemForRenderer,
  getRendererCatalogIdentity,
  libraryForLocalNetwork,
  libraryForRenderer,
  photoRootsForRenderer: () => photoLibraryService.roots(),
  mediaRootsForRenderer: (kind: import('./shared/mediaLibraries').MediaLibraryKind) => mediaLibrariesService.roots(kind),
  loadLibrary,
  resourceRegistryEpoch: RESOURCE_REGISTRY_BOOT_ID,
  loadSettings,
  listIptvSources: () => iptvService.listSources(),
  addIptvSource: (input) => iptvService.addSource(input),
  updateIptvSource: (sourceId, patch) => iptvService.updateSource(sourceId, patch),
  removeIptvSource: (sourceId) => iptvService.removeSource(sourceId),
  refreshIptvSource: async (sourceId) => {
    await iptvService.refreshSource(sourceId);
    return iptvService.listSources();
  },
  listIptvChannels: (request) => iptvService.listChannels(request),
  libraryEpisodeUpdates: mediaRenameHandlers.libraryEpisodeUpdates,
  libraryHealth: mediaRenameHandlers.libraryHealth,
  iptvGuide: (references: string[], fromMs: number, toMs: number) => iptvService.guide(references, fromMs, toMs),
  explainIptvChannel: async (reference: string) => {
    const parsed = parseIptvPlaybackReference(reference);
    return parsed ? iptvService.explainChannel(parsed.sourceId, parsed.channelId) : null;
  },
  setIptvFavorite: (sourceId: string, channelId: string, favorite: boolean) => iptvService.setFavorite(sourceId, channelId, favorite),
  // The stream proxy opens channels through here, which also records them
  // as recently watched.
  resolveIptvStreamUrl: (sourceId, channelId) => iptvService.resolveForPlayback(sourceId, channelId),
  profileRestrictionIdentity,
  readJsonBody,
  requireLocalOrLanAccess,
  requireStreamAccess,
  safeEndResponse,
  saveSettings,
  writeJson,
} satisfies MediaServerDependencies;

/**
 * Everything the first paint does not depend on. Kicked off without awaiting so
 * the window is already on screen while the library warms, the stale transcode
 * cache is swept, and the LAN advertisement goes out.
 */
function warnAboutUnreadableCredentials(): void {
  try { loadSettings(); } catch { /* the startup path reports its own errors */ }
  if (!takeUnreadableSecureSettingsWarning()) return;
  const window = getMainWindow();
  const options = {
    type: 'warning' as const,
    message: 'Loom could not read its saved credentials',
    detail: 'Metadata API keys and the OpenSubtitles sign-in need to be entered again in Settings, '
      + 'and paired phones and TVs may need to pair again. This usually means the file '
      + 'loomtv-local-secrets.key was lost or replaced. The unreadable copy is kept, so restoring '
      + 'that file recovers it.',
  };
  void (window && !window.isDestroyed() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
}

function scheduleObsoleteDataCleanup(): void {
  // Well after startup: removing a few hundred MB must not compete with the
  // first window paint or a library scan.
  const timer = setTimeout(() => {
    try {
      const removed = pruneObsoleteData({
        userDataDir: USER_DATA_DIR,
        now: Date.now(),
        committedMigrationId: readCommittedCanonicalMigrationId(),
        profilesMigrationComplete: isProfilesMigrationComplete(),
      });
      for (const entry of removed) {
        console.info(`[retention] Removed ${path.basename(entry.path)} (${Math.round(entry.bytes / 1048576)} MB, ${entry.reason}).`);
      }
    } catch (error) {
      console.warn('[retention] Obsolete data cleanup failed:', describeErrorForLog(error));
    }
  }, 2 * 60 * 1000);
  timer.unref();
}

async function startBackgroundServices(): Promise<void> {
  scheduleObsoleteDataCleanup();
  void clearOversizedHttpCacheOnce(USER_DATA_DIR, () => session.defaultSession.clearCache())
    .then((cleared) => { if (cleared) console.info('[cache] Cleared the pre-cap Chromium HTTP cache.'); })
    .catch((error) => console.warn('[cache] Could not clear the Chromium HTTP cache:', describeErrorForLog(error)));
  let configuredAdminUrl: string | null = null;
  if (process.env.LOOMTV_ADMIN_URL?.trim()) {
    try {
      const url = new URL(process.env.LOOMTV_ADMIN_URL.trim());
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('Expected an HTTP(S) URL without embedded credentials.');
      }
      configuredAdminUrl = url.href;
    } catch {
      console.warn('[tray] LOOMTV_ADMIN_URL must be a valid HTTP(S) admin URL without embedded credentials.');
    }
  }
  const getWebUrl = () => `http://127.0.0.1:${getMediaServerPort()}/app/`;
  const getWebLaunchUrl = () => {
    const url = new URL(getWebUrl());
    url.searchParams.set(LOCAL_ACCESS_QUERY_PARAM, LOCAL_ACCESS_TOKEN);
    return url.toString();
  };
  const getAdminUrl = () => {
    const state = getUnifiedDesktopServerState();
    return state.ready && state.adminUrl ? state.adminUrl : configuredAdminUrl;
  };
  // The tray comes first: closing the window enters host mode rather than
  // quitting, so until the tray exists there is no way back into the app.
  const trayGlyphPath = getTrayIconPath();
  const trayIconPath = trayGlyphPath || getWindowIconPath();
  if (trayIconPath) {
    createServerTray({
      iconPath: trayIconPath,
      iconIsTemplate: Boolean(trayGlyphPath),
      onOpen: () => {
        if (isUpdateInstalling() || isAppShuttingDown) return;
        presentPrimaryWindow();
      },
      onOpenWeb: () => {
        if (isUpdateInstalling() || isAppShuttingDown) return;
        void shell.openExternal(getWebLaunchUrl()).catch((error) => {
          console.warn('[tray] Could not open Loom in the default browser:', error);
        });
      },
      getWebCopyUrl: getWebLaunchUrl,
      onOpenAdmin: async () => {
        if (isUpdateInstalling() || isAppShuttingDown) return;
        await unifiedServerStartup?.catch(() => undefined);
        if (isUpdateInstalling() || isAppShuttingDown) return;
        const adminUrl = getAdminUrl();
        if (!adminUrl) {
          void dialog.showMessageBox({
            type: 'info',
            title: 'Loom admin is unavailable',
            message: 'Loom admin could not start.',
            detail: getUnifiedDesktopServerState().error
              || 'No existing admin installation was found, or admin startup was explicitly disabled. Your saved data has not been changed.',
          });
          return;
        }
        void shell.openExternal(adminUrl).catch((error) => {
          console.warn('[tray] Could not open server administration:', error);
        });
      },
      getServerInfo: () => {
        const state = getUnifiedDesktopServerState();
        return {
          port: state.ready && state.adminUrl ? Number(new URL(state.adminUrl).port) : getMediaServerPort(),
          webUrl: getWebUrl(),
          adminUrl: getAdminUrl(),
        };
      },
      onQuit: () => app.quit(),
      port: getMediaServerPort(),
    });
  }
  console.log(libVlcRuntimeSummary());
  console.log(mpvRuntimeSummary());
  initAutoUpdater({
    getMainWindow,
    stopNativePlayback: async () => {
      await Promise.all([stopAllMpvPlayback(), stopAllLibVlcPlayback()]);
    },
    closeMediaServer: async () => {
      for (const scan of activeScans) scan.abort();
      const localServerToClose = getMediaServer();
      const lanServerToClose = getLanMediaServer();
      setMediaServer(null);
      setLanMediaServer(null);
      await Promise.all([
        stopScannerProcesses(),
        closeServerForUpdateInstall(localServerToClose, getMediaServerSockets()),
        closeServerForUpdateInstall(lanServerToClose, getLanMediaServerSockets()),
        stopUnifiedDesktopServer(),
      ]);
    },
  });
  buildUpdateMenu();
  startUpdateAdapter();
  syncLanAdvertisement();
  // This compares every episode with its saved analysis. Run at once, it held up
  // the page's first library request.
  void waitForFirstLibraryRender().then(() => {
    if (!isAppShuttingDown && !isUpdateInstalling()) analysisCoordinator.start();
  });
  // Artwork is already persisted as it is discovered. Rewalking the complete
  // library here competes with the first renderer interaction and a mobile
  // reconnect, so startup leaves uncached artwork to the normal on-demand path.
  await cleanupOldTranscodes();
}

async function startDesktop(): Promise<void> {
  recordStartupMark('appReady');
  app.once('will-quit', startMainThreadWatchdog(app.getPath('userData'), powerMonitor));
  void startProviderHealthStore(app.getPath('userData'));
  startMemoryMetrics(() => ({
    catalogResident: Boolean(cachedLibrary),
    catalogItems: cachedLibrary ? cachedLibrary.movies.length + cachedLibrary.tvShows.length + cachedLibrary.animeShows.length : 0,
    scans: activeScans.size, playback: isPlaybackActivityActive() || hasNativePlaybackSession(),
    visible: getMainWindow()?.isVisible() ?? false, resources: registeredResourceCount(),
    probeCache: probeCacheStats(), ffmpeg: managedFfmpegCounts(),
  }));
  initializePlaybackPowerMonitoring();
  recordPlaybackDiagnostic('desktop.ready');
  applyAppIcon();
  try {
    prepareDesktopProfileStartup();
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'video_canonical_damaged') throw error;
    if (!await recoverLibraryAtStartup(app.getPath('userData'))) {
      app.exit(1);
      return;
    }
    prepareDesktopProfileStartup();
  }
  recordStartupMark('profileReady');
  try {
    migrateLegacyCredentialStorage();
  } catch (error) {
    console.warn('Saved settings migration will retry on the next launch:', describeErrorForLog(error));
  }
  try {
    remoteLibraryClient.migrateLegacyCredentialStorage();
  } catch (error) {
    console.warn('Saved pairing migration will retry on the next launch:', describeErrorForLog(error));
  }
  recordStartupMark('credentialsReady');
  // A rename batch the app was killed in the middle of is put back before
  // anything reads the library, so files and records agree again.
  try {
    const recovered = mediaRenameExecutor.recoverInterrupted();
    if (recovered) console.warn(`[rename] Reversed ${recovered} rename batch(es) that were interrupted before finishing.`);
  } catch (error) {
    console.warn('Interrupted rename recovery will retry on the next launch:', describeErrorForLog(error));
  }
  recordStartupMark('renameRecoveryDone');
  try {
    const rows = maintenanceStore().prepare('SELECT folder FROM desktop_manual_roots').all() as { folder: string }[];
    for (const row of rows) manualRoots.add(row.folder);
    rulesLoaded = true;
  } catch (error) {
    console.warn('[library] Automatic file changes disabled until folder rules can be read', describeErrorForLog(error));
  }
  try { libraryCleanup.recoverInterrupted(); } catch (error) { console.warn('[cleanup] Recovery remains pending:', describeErrorForLog(error)); }

  recordStartupMark('cleanupRecoveryDone');

  // ── loomtv:// media protocol handlers ───────────────────────────────────────
  // Translates loomtv://localhost/<path>?<query> → http://127.0.0.1:<port>/<path>?<query>
  // This bypasses Electron's URL safety check that blocks http:// sources in
  // <video> / <audio> elements while still streaming from our local HTTP server.
  const handleMediaProtocol = async (request: Request) => {
    try {
      const parsed = new URL(request.url);
      if (parsed.protocol === 'loomtv:' && parsed.hostname === 'app') {
        const assetPath = packagedRendererAssetPath(request.url, packagedRendererRoot());
        if (!assetPath || !['GET', 'HEAD'].includes(request.method)) return new Response('Forbidden', { status: 403 });
        try {
          return await net.fetch(pathToFileURL(assetPath).toString(), { method: request.method });
        } catch { return new Response('Not Found', { status: 404 }); }
      }
      if (parsed.hostname === 'photos') return photoLibraryService.imageResponse(request);
      if (parsed.hostname === 'media-libraries') {
        const response = await mediaLibrariesService.response(request);
        const origin = request.headers.get('Origin');
        const rendererOrigin = MAIN_WINDOW_DEV_SERVER_URL ? new URL(MAIN_WINDOW_DEV_SERVER_URL).origin : PACKAGED_RENDERER_ORIGIN;
        if (origin === rendererOrigin) response.headers.set('Access-Control-Allow-Origin', origin);
        return response;
      }
      // Forward Range header so video seeking works correctly
      const headers: Record<string, string> = {};
      const range = request.headers.get('Range');
      if (range) headers['Range'] = range;
      if (parsed.hostname === 'remote') {
        return remoteLibraryClient.fetchMedia(`${parsed.pathname}${parsed.search}`, headers);
      }
      parsed.searchParams.set(LOCAL_ACCESS_QUERY_PARAM, LOCAL_ACCESS_TOKEN);
      const targetUrl = `http://127.0.0.1:${getMediaServerPort()}${parsed.pathname}${parsed.search}`;
      // The token makes every launch's URL new, so a cached copy is never
      // reused; the media is already on local disk.
      return net.fetch(targetUrl, { headers, redirect: 'error', cache: 'no-store' });
    } catch (err) {
      // The forwarded URL carries the local access token as a query parameter,
      // and fetch failures embed that URL in their message.
      console.error('[loomtv protocol] fetch error:', describeErrorForLog(err));
      return new Response('Internal Server Error', { status: 500 });
    }
  };
  protocol.handle('loomtv', handleMediaProtocol);
  // Keep the old scheme readable for cached URLs created by older releases.
  protocol.handle('plexserver', handleMediaProtocol);

  configureRendererSecurityPolicy();
  // Only the media server has to be listening before the window opens: the
  // renderer builds its artwork and stream URLs from the bound port. It is just
  // a listen() call, so everything genuinely slow is deferred below instead.
  await startMediaServer(mediaServerDeps);
  recordPlaybackDiagnostic('desktop.media-server.ready');
  recordStartupMark('mediaServerReady');
  if (!MAIN_WINDOW_DEV_SERVER_URL) {
    await migrateRendererStorage(path.join(packagedRendererRoot(), 'index.html'), USER_DATA_DIR);
  }
  recordStartupMark('rendererStorageReady');
  // Unified onboarding needs the setup response to choose the setup window.
  // Restored administration can start after the native renderer opens.
  const waitForSetup = !getUnifiedDesktopServerState().ready && await requiresUnifiedDesktopSetup();
  unifiedServerStartup = startDesktopPresentation({
    waitForSetup,
    waitForRenderer: waitForFirstLibraryRender,
    presentWindow: () => {
      primaryWindowStartupReady = true;
      presentPrimaryWindow();
      recordPlaybackDiagnostic('desktop.window.requested');
    },
    startServer: () => isAppShuttingDown || isUpdateInstalling()
      ? Promise.resolve(getUnifiedDesktopServerState())
      : startUnifiedDesktopServer(unifiedDesktopSetupHooks),
    serverSettled: (state) => {
      if (state.error && !state.ready) {
        console.error('[unified desktop] Canonical server startup failed:', state.error);
      }
      if (!isAppShuttingDown && !isUpdateInstalling()) syncLanAdvertisement();

    },
  });
  if (waitForSetup) await unifiedServerStartup;
  else void unifiedServerStartup.catch((error) => {
    console.error('[unified desktop] Canonical server startup failed:', error);
  });
  warnAboutUnreadableCredentials();
  void scheduleOriginalNamesBackfill().catch(error => {
    console.warn('Original file names will be recorded on the next launch:', describeErrorForLog(error));
  });
  const monitorSettings = loadSettings();
  automaticSync = monitorSettings.autoSyncIntervalHours !== 0;
  automaticCleanup = monitorSettings.cleanUpLibraryFiles !== 'off';
  monitorReady=true;
  if(cachedLibrary)updateMonitoredRoots(cachedLibrary);
  app.once('before-quit',()=>{ monitor.stop();libraryJobs.cancel(); });
  // Resume eligible renames if Loom closed during the file-settling delay.
  scheduleAutomaticOrganize();
  // Clear leftovers on every launch as well as after each sync.
  scheduleLibraryCleanup();

  if (!(loadMetadataOfflineModeFromDatabase() ?? Boolean(loadSettings().metadataOfflineMode))) {
    void stremioPluginService.installDefaultCinemeta().catch((error) => {
      console.warn('Default Cinemeta installation will retry on next startup:', describeErrorForLog(error));
    });
    void stremioPluginService.installDefaultWatchHub().catch((error) => {
      console.warn('Default WatchHub installation will retry on next startup:', describeErrorForLog(error));
    });
  }

  void startBackgroundServices().catch((error) => {
    console.error('Loom background startup failed:', error);
  });
}

function startupFailed(error: unknown): void {
  console.error('Failed to start Loom Media Server:', error);
  // Without this the app bounces in the Dock and disappears with no reason.
  if (!libraryServiceOnly) dialog.showErrorBox(
    'Loom could not start',
    `${describeErrorForLog(error)}\n\nDetails are in the log. Quit any other copy of Loom and try again.`,
  );
  // A failed startup must not remain as a headless process holding the single
  // instance lock. This is especially important when a native dependency
  // (such as better-sqlite3) has not been rebuilt for the current Electron ABI.
  app.exit(1);
}

let desktopStartup: Promise<void> | undefined;
function startDesktopOnce(): Promise<void> {
  return desktopStartup ??= startDesktop();
}

app.whenReady().then(async () => {
  if (!libraryServiceOnly) return startDesktopOnce();
  const state = await startUnifiedDesktopServer(unifiedDesktopSetupHooks);
  if (!state.ready) throw new Error(state.error || 'The existing desktop library could not start.');
}).catch(startupFailed);

app.on('second-instance', (_, argv) => {
  if (argv.includes('--library-service') || isUpdateInstalling() || isAppShuttingDown) return;
  if (libraryServiceOnly) {
    libraryServiceOnly = false;
    if (process.platform === 'darwin') app.setActivationPolicy('regular');
    void app.whenReady().then(startDesktopOnce).catch(startupFailed);
    return;
  }
  if (app.isReady()) presentPrimaryWindow();
});

app.on('window-all-closed', () => {
  // Closing the UI enters lightweight host mode. The renderer is destroyed,
  // while the media server, LAN advertisement, sync, and mobile playback stay
  // active until the user explicitly quits from the tray/application menu.
  if (isUpdateInstalling()) return;
  if (isAppShuttingDown) return;
  if (process.platform === 'darwin') app.dock?.hide();
});

app.on('activate', () => {
  if (isUpdateInstalling()) return;
  if (isAppShuttingDown) return;
  presentPrimaryWindow();
});

let scannerQuitPending = false;
let nativePlaybackQuitPending = false;
let nativePlaybackQuitReady = false;
app.on('before-quit', (event) => {
  stremioPlayback.dispose();
  torrentEngine.dispose();
  for (const scan of activeScans) scan.abort();
  if (!nativePlaybackQuitReady) {
    event.preventDefault();
    isAppShuttingDown = true;
    if (!nativePlaybackQuitPending) {
      nativePlaybackQuitPending = true;
      void Promise.all([stopAllMpvPlayback(), stopAllLibVlcPlayback()]).finally(() => {
        nativePlaybackQuitReady = true;
        app.quit();
      });
    }
    return;
  }
  if (hasScannerProcesses()) {
    event.preventDefault();
    isAppShuttingDown = true;
    if (!scannerQuitPending) {
      scannerQuitPending = true;
      void stopScannerProcesses().finally(() => app.quit());
    }
    return;
  }
  releaseAllMediaSessions();
  isAppShuttingDown = true;
  flushPairedDeviceTouches();
  clearAllGuestProfiles();
  clearUpdateQuitFallback();
  destroyServerTray();
  destroyLanDiscovery();
  void stopUnifiedDesktopServer().catch((error) => {
    console.error('[unified desktop] Canonical server shutdown failed:', error);
  });
  // Skip if quitAndInstall already drained these — re-running close() on a
  // null server can throw and abort the install path.
  if (!isUpdateInstalling()) {
    stopAllTranscodes();
  }
  stopUpdateCheckTimer();
  const serversToClose = [
    { server: getMediaServer(), clear: () => setMediaServer(null) },
    { server: getLanMediaServer(), clear: () => setLanMediaServer(null) },
  ];
  for (const { server, clear } of serversToClose) {
    if (!server) continue;
    try {
      server.close();
    } catch {
      // Ignore close errors during quit.
    }
    clear();
  }
});

// Trim cold data at lifecycle transitions. Keep the catalog during playback:
// authorization and seek previews must not rehydrate it on the seek path.
function releaseInactiveLibrarySnapshot(pressure = false): void {
  if (cachedLibrary && activeScans.size === 0
    && !isPlaybackActivityActive() && !hasNativePlaybackSession() && !isMediaSessionPlaying()
    && (pressure || Date.now() - libraryLastReadAt >= IDLE_TRIM_AFTER_SECONDS * 1_000)) {
    trimmedFolderStatuses = cachedLibrary.libraryFolderStatuses;
    cachedLibrary = null;
  }
}

const idleMemoryTrimmer = createIdleMemoryTrimmer({
  lowMemory: () => lowMemory(process.getSystemMemoryInfo()),
  idleSeconds: () => powerMonitor.getSystemIdleTime(),
  isPlaybackActive: () => isPlaybackActivityActive() || hasNativePlaybackSession() || isMediaSessionPlaying(),
  isPlayerOpen: () => desktopPlaybackLeases.size > 0,
  isWindowActive: () => {
    const window = getMainWindow();
    return Boolean(window && !window.isDestroyed() && window.isVisible() && !window.isMinimized());
  },
  trim: trimDesktopCaches,
});

function trimDesktopCaches(reason: import('./main/idleMemoryTrim.ts').IdleTrimReason) {
  if (reason === 'pressure') trimIdleLibVlcRuntime();
  if (activeScans.size === 0) {
    trimSharedProbeCache(reason === 'pressure' ? 0 : undefined);
    if (reason !== 'playback') releaseInactiveLibrarySnapshot(reason === 'pressure');
  }
  const window = getMainWindow();
  if (window && !window.isDestroyed()) window.webContents.send('app:trim-memory', reason);
}

let storageRead: ReturnType<typeof measureStorage> | undefined;
async function desktopPerformance(action: PerformanceAction): Promise<DesktopPerformance> {
  if (action === 'trim') trimDesktopCaches('pressure');
  if (action === 'storage') {
    storageRead ??= measureStorage(USER_DATA_DIR).finally(() => { storageRead = undefined; });
  }
  const storage = action === 'storage' ? await storageRead : undefined;
  const ffmpeg = managedFfmpegCounts();
  return {
    processes: app.getAppMetrics().map(({ type, memory, cpu }) => ({
      type, workingSetBytes: memory.workingSetSize * 1024, cpuPercent: cpu.percentCPUUsage,
    })),
    catalogItems: cachedLibrary ? cachedLibrary.movies.length + cachedLibrary.tvShows.length + cachedLibrary.animeShows.length : null,
    scans: activeScans.size, playback: isPlaybackActivityActive() || hasNativePlaybackSession(),
    encoders: ffmpeg.playback, queuedTools: ffmpeg.queuedTools, probeBytes: probeCacheStats().estimatedBytes, storage,
  };
}

app.on('browser-window-created', (_event, window) => {
  if (isServerTrayMenuWindow(window)) return;
  window.on('hide', idleMemoryTrimmer.windowInactive);
  window.on('minimize', idleMemoryTrimmer.windowInactive);
  window.on('show', idleMemoryTrimmer.windowActive);
  window.on('restore', idleMemoryTrimmer.windowActive);
});
app.whenReady().then(() => {
  const timer = setInterval(() => {
    idleMemoryTrimmer.poll();
    // App inactivity is independent of typing in another application. The
    // renderer keeps its compact catalog, selected details and scroll state.
    releaseInactiveLibrarySnapshot();
  }, IDLE_POLL_INTERVAL_MS);
  timer.unref();
  app.once('will-quit', () => {
    clearInterval(timer);
    idleMemoryTrimmer.dispose();
  });
}).catch(() => undefined);

// before-quit may be cancelled (scanner shutdown, update install). will-quit
// runs only once quitting is certain, so fold the WAL in here.
app.on('will-quit', () => {
  checkpointDatabaseForQuit();
});
