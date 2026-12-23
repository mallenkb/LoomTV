import { LibVlcDiagnostics } from './libvlcDiagnostics.ts';
import {
  BUFFERING, LENGTH_CHANGED, TRACKS_CHANGED, createOutputProbe, loadPlayerEvents,
  playbackCache, pollCadence, type PlayerEvents,
} from './libvlcPerformance.ts';
import { isAddonRelayUrl } from '../shared/addonPlaybackReference.ts';
import { normalizeResumeRewind, resumeRewindTarget } from '../shared/resumeRewind.ts';
import { restoreOffscreenTrack } from './offscreenVideoRestore.ts';
import { app, BrowserWindow, type WebContents } from 'electron';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isNetworkLikePath } from './libraryFolders.ts';
import type { PlaybackCommand, PlaybackStartOptions, PlaybackState, PlaybackTrack, PlaybackViewport } from '../shared/playbackProtocol';
import {
  releaseNativePlaybackDisplaySleep,
  syncNativePlaybackDisplaySleep,
} from './nativePlaybackPower';
import {
  libVlcPlatformBinding,
  libVlcPlatformVariants,
  orderWindowsLibVlcChildren,
} from './libvlcPlatform.ts';
import { cancelLibVlcStartupWarmup, getWarmLibVlcInstance, releaseWarmLibVlcRuntime, returnWarmLibVlcInstance } from './libvlcWarmup.ts';
import { callLibVlcAsync, trackLibVlcTeardown, waitForLibVlcTeardowns } from './libvlcTeardown.ts';
import { LIBVLC_INSTANCE_ARGUMENTS } from './libvlcRuntimeConfig.ts';
import { playbackDiagnostics, recordPlaybackDiagnostic } from './playbackDiagnostics.ts';
import { isScreenLocked } from './screenLock.ts';
import {
  captureLibVlcTrackSelection,
  restoreLibVlcTrackSelection,
  type LibVlcTrackSelection,
} from './libvlcSessionState.ts';

/**
 * A koffi type descriptor. `koffi.struct(...)` returns one of these opaque
 * objects, and it may appear anywhere a primitive type name like `'void *'` is
 * accepted — including a function's return type.
 */
type KoffiType = object;
type KoffiTypeSpec = string | KoffiType;

/**
 * Values that cross the FFI boundary. koffi marshals a `void *` as a BigInt
 * address (or `null` for NULL), primitives as themselves, and a struct as a
 * plain object matching its descriptor.
 */
type NativeValue = string | number | bigint | boolean | null | undefined
  | Buffer
  | Record<string, unknown>
  | readonly (string | null)[];
type DynamicFunction = {
  (...args: NativeValue[]): NativeValue;
  async: (...args: [...NativeValue[], (error: Error | null, result: NativeValue) => void]) => void;
};

export type KoffiLibrary = {
  func: (name: string, returnType: KoffiTypeSpec, argumentTypes: readonly KoffiTypeSpec[]) => DynamicFunction;
};
export type KoffiRuntime = {
  load: (libraryPath: string) => KoffiLibrary;
  struct: (fields: Record<string, KoffiTypeSpec>) => KoffiType;
  decode: (value: NativeValue, type: KoffiTypeSpec) => Record<string, NativeValue>;
};
type NativeDrawable = bigint | number;
/** A native pointer result: an address, or null when the call returned NULL. */
type NativeHandle = NativeDrawable | null;

export type LibVlcSurface = 'composited-window' | 'unavailable';

export type LibVlcAvailability = {
  available: boolean;
  enabled?: boolean;
  surface?: LibVlcSurface;
  libraryPath?: string;
  version?: string;
  runtimeSource?: 'environment' | 'bundled' | 'system';
  warning?: string;
  reason?: string;
};

export type LibVlcStartOptions = PlaybackStartOptions;
type LibVlcPlaybackState = PlaybackState;
export type LibVlcCommand = PlaybackCommand;

type LibVlcApi = {
  newInstance: DynamicFunction;
  releaseInstance: DynamicFunction;
  getVersion: DynamicFunction;
  mediaNewPath: DynamicFunction;
  mediaNewLocation: DynamicFunction;
  mediaAddOption: DynamicFunction;
  mediaRelease: DynamicFunction;
  mediaGetStats?: DynamicFunction;
  videoGetSize?: DynamicFunction;
  playerNewFromMedia: DynamicFunction;
  playerRelease: DynamicFunction;
  playerPlay: DynamicFunction;
  playerStop: DynamicFunction;
  playerSetPause: DynamicFunction;
  playerGetState: DynamicFunction;
  playerGetTime: DynamicFunction;
  playerGetLength: DynamicFunction;
  playerSetTime: DynamicFunction;
  audioSetVolume: DynamicFunction;
  audioSetMute: DynamicFunction;
  audioGetTrack?: DynamicFunction;
  nextFrame?: DynamicFunction;
  createEqualizer?: DynamicFunction;
  equalizerBand?: DynamicFunction;
  applyEqualizer?: DynamicFunction;
  releaseEqualizer?: DynamicFunction;
  playerSetRate: DynamicFunction;
  setDrawable: DynamicFunction;
  videoSetMouseInput?: DynamicFunction;
  videoSetKeyInput?: DynamicFunction;
  videoSetTrack?: DynamicFunction;
  videoGetTrack?: DynamicFunction;
  videoGetTrackDescription?: DynamicFunction;
  videoSetAspectRatio?: DynamicFunction;
  videoSetCropGeometry?: DynamicFunction;
  audioSetTrack?: DynamicFunction;
  audioGetTrackDescription?: DynamicFunction;
  subtitleSetTrack?: DynamicFunction;
  subtitleGetTrack?: DynamicFunction;
  subtitleGetTrackDescription?: DynamicFunction;
  trackDescriptionListRelease?: DynamicFunction;
  subtitleSetDelay?: DynamicFunction;
  audioSetDelay?: DynamicFunction;
};

type LibVlcRuntime = {
  events?: PlayerEvents;
  api: LibVlcApi;
  loadedLibraries: KoffiLibrary[];
  libraryPath: string;
  version?: string;
  source: 'environment' | 'bundled' | 'system';
  decode: KoffiRuntime['decode'];
  trackDescriptionType: KoffiType;
};

type RuntimeCache = {
  key: string;
  runtime: LibVlcRuntime | null;
  warning?: string;
  resolvedAt: number;
};

const require = createRequire(__filename);
const MISSING_RUNTIME_CACHE_MS = 5_000;
let runtimeCache: RuntimeCache | null = null;
let currentSession: LibVlcPlaybackSession | null = null;
let shutdown: Promise<void> | null = null;

/**
 * Narrow an FFI result to a pointer. koffi returns a BigInt address for a
 * `void *` and `null` for NULL, so anything else means the binding's declared
 * signature and the C symbol disagree; treat that as a null pointer rather
 * than letting an unexpected value reach another native call.
 */
function nativeHandle(value: NativeValue): NativeHandle {
  return typeof value === 'bigint' || typeof value === 'number' ? value : null;
}

/** Narrow an FFI result to an `int`-style status code. */
function nativeInt(value: NativeValue): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  return 0;
}

function explicitBoolean(value: unknown): boolean | undefined {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized) return undefined;
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return undefined;
}

function libVlcConfiguredEnabled(): boolean {
  const configured = explicitBoolean(process.env.LOOMTV_EXPERIMENTAL_LIBVLC);
  const legacyConfigured = explicitBoolean(process.env.LOOMTV_ENABLE_LIBVLC);
  return configured ?? legacyConfigured ?? true;
}

function libVlcKillSwitchEnabled(): boolean {
  return explicitBoolean(process.env.LOOMTV_DISABLE_EXPERIMENTAL_LIBVLC) === true
    || explicitBoolean(process.env.LOOMTV_DISABLE_LIBVLC) === true;
}

// A raw BrowserWindow native drawable is not composited with WebContents, so
// the gate below is only open on platforms with a real child-surface host.
// LOOMTV_LIBVLC_COMPOSITED_SURFACE=0 still forces the fallback-only behavior.
function libVlcCompositionGateEnabled(): boolean {
  const configured = explicitBoolean(process.env.LOOMTV_LIBVLC_COMPOSITED_SURFACE);
  if (configured !== undefined) return configured;
  return libVlcPlatformBinding(process.platform) !== null;
}

function disabledReason(): string {
  if (libVlcKillSwitchEnabled()) {
    return 'Native LibVLC playback is disabled by the LoomTV kill switch. LoomTV is using compatible fallback playback.';
  }
  if (!libVlcConfiguredEnabled()) {
    return 'Native LibVLC playback was disabled by configuration. LoomTV is using libmpv or Chromium/HLS fallback playback.';
  }
  if (!libVlcCompositionGateEnabled()) {
    return 'Native LibVLC playback has no in-window composition host on this platform. LoomTV is using libmpv or Chromium/HLS fallback playback.';
  }
  return 'Native LibVLC playback is unavailable. LoomTV is using libmpv or Chromium/HLS fallback playback.';
}

function runtimeCacheKey(): string {
  return [
    process.platform,
    process.arch,
    process.env.LOOMTV_EXPERIMENTAL_LIBVLC || '',
    process.env.LOOMTV_ENABLE_LIBVLC || '',
    process.env.LOOMTV_LIBVLC_COMPOSITED_SURFACE || '',
    process.env.LOOMTV_DISABLE_EXPERIMENTAL_LIBVLC || '',
    process.env.LOOMTV_DISABLE_LIBVLC || '',
    process.env.LOOMTV_LIBVLC_PATH || '',
    process.env.LOOMTV_LIBVLC_PLUGIN_PATH || '',
  ].join('\0');
}

function libraryFileName(): string {
  return process.platform === 'win32' ? 'libvlc.dll' : process.platform === 'darwin' ? 'libvlc.dylib' : 'libvlc.so';
}

function architectureVariants(): string[] {
  if (process.arch === 'arm64') return ['arm64', 'aarch64'];
  if (process.arch === 'x64') return ['x64', 'amd64'];
  if (process.arch === 'ia32') return ['ia32', 'x86'];
  if (process.arch === 'arm') return ['arm', 'armv7'];
  return [process.arch];
}

function bundledResourceRoots(): string[] {
  const roots: string[] = [];
  if (typeof process.resourcesPath === 'string' && process.resourcesPath.trim()) {
    roots.push(path.join(process.resourcesPath, 'libvlc'));
  }
  // Electron's development resources directory does not contain extraResources;
  // only inspect the repository resource folder when running the unpackaged app.
  if ((process as NodeJS.Process & { defaultApp?: boolean }).defaultApp) {
    roots.push(path.resolve(__dirname, '../../resources/libvlc'));
  }
  return [...new Set(roots)];
}

function bundledLibraryPaths(): string[] {
  const name = libraryFileName();
  const layoutRoots: string[] = [];
  for (const root of bundledResourceRoots()) {
    for (const platform of libVlcPlatformVariants(process.platform)) {
      for (const architecture of architectureVariants()) {
        layoutRoots.push(path.join(root, platform, architecture));
      }
      layoutRoots.push(path.join(root, platform));
    }
    for (const architecture of architectureVariants()) layoutRoots.push(path.join(root, architecture));
    layoutRoots.push(root);
  }

  const candidates: string[] = [];
  for (const root of layoutRoots) {
    candidates.push(
      path.join(root, name),
      path.join(root, 'lib', name),
      path.join(root, 'Frameworks', name),
      path.join(root, 'MacOS', name),
      path.join(root, 'MacOS', 'lib', name),
      path.join(root, 'Contents', 'Frameworks', name),
      path.join(root, 'Contents', 'MacOS', name),
      path.join(root, 'Contents', 'MacOS', 'lib', name),
      path.join(root, 'VLC.app', 'Contents', 'Frameworks', name),
      path.join(root, 'VLC.app', 'Contents', 'MacOS', name),
      path.join(root, 'VLC.app', 'Contents', 'MacOS', 'lib', name),
    );
  }
  return candidates;
}

function candidateLibraryPaths(): Array<{ path: string; source: 'environment' | 'bundled' | 'system' }> {
  const configured = process.env.LOOMTV_LIBVLC_PATH?.trim();
  let configuredPath = configured;
  try {
    if (configured && fs.statSync(configured).isDirectory()) configuredPath = path.join(configured, libraryFileName());
  } catch {
    // Let the normal candidate-loading path report an unavailable override.
  }
  const candidates: Array<{ path: string; source: 'environment' | 'bundled' | 'system' }> = [];
  if (configuredPath) candidates.push({ path: configuredPath, source: 'environment' });
  candidates.push(...bundledLibraryPaths().map((libraryPath) => ({ path: libraryPath, source: 'bundled' as const })));

  if (process.platform === 'darwin') {
    candidates.push(
      { path: '/Applications/VLC.app/Contents/MacOS/lib/libvlc.dylib', source: 'system' },
      { path: '/Applications/VLC.app/Contents/Frameworks/libvlc.dylib', source: 'system' },
      { path: '/opt/homebrew/lib/libvlc.dylib', source: 'system' },
      { path: '/usr/local/lib/libvlc.dylib', source: 'system' },
      { path: 'libvlc.dylib', source: 'system' },
    );
  } else if (process.platform === 'win32') {
    const programFiles = process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = process.env.LOCALAPPDATA || '';
    candidates.push(
      { path: path.join(programFiles, 'VideoLAN', 'VLC', 'libvlc.dll'), source: 'system' },
      { path: path.join(programFilesX86, 'VideoLAN', 'VLC', 'libvlc.dll'), source: 'system' },
      ...(localAppData ? [{ path: path.join(localAppData, 'Programs', 'VideoLAN', 'VLC', 'libvlc.dll'), source: 'system' as const }] : []),
      { path: 'libvlc.dll', source: 'system' },
    );
  }
  return [...new Map(candidates.map((candidate) => [candidate.path, candidate])).values()];
}

/**
 * Inspect the configured/bundled library locations without loading anything.
 *
 * Startup diagnostics use this lightweight probe so that reporting the
 * configured LibVLC state does not require loading koffi or dlopening a
 * native library. The real runtime probe remains in loadRuntime(), which is
 * reached only by explicit availability refreshes or local playback startup.
 */
function configuredLibraryCandidate(): { path: string; source: 'environment' | 'bundled' | 'system' } | undefined {
  for (const candidate of candidateLibraryPaths()) {
    try {
      if (fs.statSync(candidate.path).isFile()) return candidate;
    } catch {
      // A missing candidate is expected while checking optional runtimes.
    }
  }
  return undefined;
}

export function loadKoffi(): KoffiRuntime {
  return require('koffi') as KoffiRuntime;
}

function bind(library: KoffiLibrary, name: string, returnType: KoffiTypeSpec, argumentTypes: KoffiTypeSpec[]): DynamicFunction {
  return library.func(name, returnType, argumentTypes);
}

function optionalBind(library: KoffiLibrary, name: string, returnType: KoffiTypeSpec, argumentTypes: KoffiTypeSpec[]): DynamicFunction | undefined {
  try {
    return bind(library, name, returnType, argumentTypes);
  } catch {
    return undefined;
  }
}

function pluginPathForLibrary(libraryPath: string): string | undefined {
  const configured = process.env.LOOMTV_LIBVLC_PLUGIN_PATH?.trim();
  if (configured) return configured;
  const libraryDirectory = path.dirname(libraryPath);
  const candidates = [
    path.join(libraryDirectory, 'plugins'),
    path.join(libraryDirectory, 'Plugins'),
    path.resolve(libraryDirectory, '..', 'plugins'),
    path.resolve(libraryDirectory, '..', 'Plugins'),
    path.resolve(libraryDirectory, '..', '..', 'plugins'),
    path.resolve(libraryDirectory, '..', '..', 'Plugins'),
    // VLC.app layouts have used both Contents/MacOS/plugins and
    // Contents/Frameworks/plugins across macOS releases.
    path.resolve(libraryDirectory, '..', '..', 'Frameworks', 'plugins'),
    path.resolve(libraryDirectory, '..', '..', 'Frameworks', 'Plugins'),
    path.resolve(libraryDirectory, '..', 'MacOS', 'plugins'),
    path.resolve(libraryDirectory, '..', 'MacOS', 'Plugins'),
  ];
  return candidates.find((candidate) => {
    try {
      return fs.statSync(candidate).isDirectory();
    } catch {
      return false;
    }
  });
}

function createLibVlcInstance(runtime: LibVlcRuntime): NativeHandle {
  // This is the fallback path when the process-lifetime instance could not be
  // warmed or the active runtime resolves a different libvlc image.
  const previousPluginPath = process.env.VLC_PLUGIN_PATH;
  const pluginPath = pluginPathForLibrary(runtime.libraryPath);
  if (pluginPath) process.env.VLC_PLUGIN_PATH = pluginPath;
  try {
    return nativeHandle(runtime.api.newInstance(
      LIBVLC_INSTANCE_ARGUMENTS.length,
      LIBVLC_INSTANCE_ARGUMENTS,
    ));
  } finally {
    if (previousPluginPath === undefined) delete process.env.VLC_PLUGIN_PATH;
    else process.env.VLC_PLUGIN_PATH = previousPluginPath;
  }
}

function loadRuntime(): { runtime: LibVlcRuntime | null; warning?: string } {
  if (!libVlcConfiguredEnabled() || libVlcKillSwitchEnabled() || !libVlcCompositionGateEnabled()) return { runtime: null };
  const platformBinding = libVlcPlatformBinding(process.platform);
  if (!platformBinding) return { runtime: null, warning: 'No LibVLC child-surface host is implemented for this platform.' };

  let koffi: KoffiRuntime;
  try {
    koffi = loadKoffi();
  } catch {
    return { runtime: null, warning: 'The optional koffi native binding is unavailable.' };
  }

  const rejected: string[] = [];
  for (const candidate of candidateLibraryPaths()) {
    try {
      const loadedLibraries: KoffiLibrary[] = [];
      // VLC's bundled libraries are normally loaded by the VLC executable,
      // which supplies the sibling core library and plugin path. Electron/
      // Koffi does not inherit that executable loader setup, so load the
      // sibling core first on both supported native platforms.
      if (process.platform === 'darwin' || process.platform === 'win32') {
        const corePath = path.join(
          path.dirname(candidate.path),
          process.platform === 'win32' ? 'libvlccore.dll' : 'libvlccore.dylib',
        );
        try {
          if (fs.statSync(corePath).isFile()) loadedLibraries.push(koffi.load(corePath));
        } catch {
          // Some system installations provide their own loader/rpath setup;
          // let the main library load attempt decide whether this candidate
          // is usable.
        }
      }
      const library = koffi.load(candidate.path);
      loadedLibraries.push(library);
      const trackDescriptionType = koffi.struct({
        i_id: 'int',
        psz_name: 'str',
        p_next: 'void *',
      });
      // Koffi void .async callbacks crash Electron 43. Teardown uses int and
      // ignores the unused return register, which is ABI-safe on arm64/x64.
      const api: LibVlcApi = {
        newInstance: bind(library, 'libvlc_new', 'void *', ['int', 'const char **']),
        releaseInstance: bind(library, 'libvlc_release', 'int', ['void *']),
        getVersion: bind(library, 'libvlc_get_version', 'str', []),
        mediaNewPath: bind(library, 'libvlc_media_new_path', 'void *', ['void *', 'str']),
        mediaNewLocation: bind(library, 'libvlc_media_new_location', 'void *', ['void *', 'str']),
        mediaAddOption: bind(library, 'libvlc_media_add_option', 'void', ['void *', 'str']),
        mediaRelease: bind(library, 'libvlc_media_release', 'int', ['void *']),
        mediaGetStats: optionalBind(library, 'libvlc_media_get_stats', 'int', ['void *', 'void *']),
        videoGetSize: optionalBind(library, 'libvlc_video_get_size', 'int', ['void *', 'unsigned int', 'void *', 'void *']),
        playerNewFromMedia: bind(library, 'libvlc_media_player_new_from_media', 'void *', ['void *']),
        playerRelease: bind(library, 'libvlc_media_player_release', 'int', ['void *']),
        playerPlay: bind(library, 'libvlc_media_player_play', 'int', ['void *']),
        playerStop: bind(library, 'libvlc_media_player_stop', 'int', ['void *']),
        playerSetPause: bind(library, 'libvlc_media_player_set_pause', 'void', ['void *', 'int']),
        playerGetState: bind(library, 'libvlc_media_player_get_state', 'int', ['void *']),
        playerGetTime: bind(library, 'libvlc_media_player_get_time', 'int64', ['void *']),
        playerGetLength: bind(library, 'libvlc_media_player_get_length', 'int64', ['void *']),
        playerSetTime: bind(library, 'libvlc_media_player_set_time', 'void', ['void *', 'int64']),
        audioSetVolume: bind(library, 'libvlc_audio_set_volume', 'int', ['void *', 'int']),
        audioSetMute: bind(library, 'libvlc_audio_set_mute', 'void', ['void *', 'int']),
        audioGetTrack: optionalBind(library, 'libvlc_audio_get_track', 'int', ['void *']),
        nextFrame: optionalBind(library, 'libvlc_media_player_next_frame', 'void', ['void *']),
        createEqualizer: optionalBind(library, 'libvlc_audio_equalizer_new', 'void *', []),
        equalizerBand: optionalBind(library, 'libvlc_audio_equalizer_set_amp_at_index', 'int', ['void *', 'float', 'unsigned int']),
        applyEqualizer: optionalBind(library, 'libvlc_media_player_set_equalizer', 'int', ['void *', 'void *']),
        releaseEqualizer: optionalBind(library, 'libvlc_audio_equalizer_release', 'void', ['void *']),
        playerSetRate: bind(library, 'libvlc_media_player_set_rate', 'int', ['void *', 'float']),
        setDrawable: bind(library, platformBinding.drawableSymbol, 'void', ['void *', 'void *']),
        videoSetMouseInput: optionalBind(library, 'libvlc_video_set_mouse_input', 'void', ['void *', 'int']),
        videoSetKeyInput: optionalBind(library, 'libvlc_video_set_key_input', 'void', ['void *', 'int']),
        videoSetTrack: optionalBind(library, 'libvlc_video_set_track', 'int', ['void *', 'int']),
        videoGetTrack: optionalBind(library, 'libvlc_video_get_track', 'int', ['void *']),
        videoGetTrackDescription: optionalBind(library, 'libvlc_video_get_track_description', 'void *', ['void *']),
        videoSetAspectRatio: optionalBind(library, 'libvlc_video_set_aspect_ratio', 'void', ['void *', 'str']),
        videoSetCropGeometry: optionalBind(library, 'libvlc_video_set_crop_geometry', 'void', ['void *', 'str']),
        audioSetTrack: optionalBind(library, 'libvlc_audio_set_track', 'int', ['void *', 'int']),
        audioGetTrackDescription: optionalBind(library, 'libvlc_audio_get_track_description', 'void *', ['void *']),
        subtitleSetTrack: optionalBind(library, 'libvlc_video_set_spu', 'int', ['void *', 'int']),
        subtitleGetTrack: optionalBind(library, 'libvlc_video_get_spu', 'int', ['void *']),
        subtitleGetTrackDescription: optionalBind(library, 'libvlc_video_get_spu_description', 'void *', ['void *']),
        trackDescriptionListRelease: optionalBind(library, 'libvlc_track_description_list_release', 'void', ['void *']),
        subtitleSetDelay: optionalBind(library, 'libvlc_video_set_spu_delay', 'int', ['void *', 'int64']),
        audioSetDelay: optionalBind(library, 'libvlc_audio_set_delay', 'int', ['void *', 'int64']),
      };
      const version = String(api.getVersion() || '').trim() || undefined;
      return { runtime: {
        api,
        events: loadPlayerEvents(koffi, { libraryPath: candidate.path, version, source: candidate.source }),
        loadedLibraries,
        libraryPath: candidate.path,
        version,
        source: candidate.source,
        decode: koffi.decode,
        trackDescriptionType,
      } };
    } catch (error) {
      rejected.push(`${candidate.path}: ${error instanceof Error ? error.message : 'could not load'}`);
    }
  }
  return { warning: rejected.length ? `LibVLC candidates could not be loaded: ${rejected.slice(0, 3).join('; ')}` : 'No LibVLC library candidate was found.', runtime: null };
}

function cachedRuntime(): RuntimeCache {
  const key = runtimeCacheKey();
  if (runtimeCache && runtimeCache.key === key && (runtimeCache.runtime || Date.now() - runtimeCache.resolvedAt < MISSING_RUNTIME_CACHE_MS)) {
    return runtimeCache;
  }
  const resolved = loadRuntime();
  runtimeCache = { key, runtime: resolved.runtime, warning: resolved.warning, resolvedAt: Date.now() };
  return runtimeCache;
}

function invalidateLibVlcRuntimeCache(): void {
  runtimeCache = null;
}

export function libVlcAvailability(): LibVlcAvailability {
  if (!libVlcConfiguredEnabled() || libVlcKillSwitchEnabled() || !libVlcCompositionGateEnabled()) {
    return { available: false, enabled: false, surface: 'unavailable', reason: disabledReason() };
  }
  const cached = cachedRuntime();
  return cached.runtime
    ? { available: true, enabled: true, surface: 'composited-window', libraryPath: cached.runtime.libraryPath, version: cached.runtime.version, runtimeSource: cached.runtime.source, warning: cached.warning }
    : { available: false, enabled: true, surface: 'unavailable', warning: cached.warning, reason: 'The bundled or installed LibVLC runtime is unavailable. LoomTV will use libmpv or Chromium/HLS fallback playback.' };
}

export function refreshLibVlcAvailability(): LibVlcAvailability {
  invalidateLibVlcRuntimeCache();
  return libVlcAvailability();
}

export function libVlcRuntimeSummary(): string {
  if (!libVlcConfiguredEnabled() || libVlcKillSwitchEnabled() || !libVlcCompositionGateEnabled()) {
    return `[playback] experimental LibVLC surface unavailable — ${disabledReason()}`;
  }

  const candidate = configuredLibraryCandidate();
  if (candidate) {
    return `[playback] LibVLC default (${candidate.source} runtime at ${candidate.path})`;
  }

  return '[playback] LibVLC default. Compatibility playback is available if LibVLC cannot start.';
}

function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function nativeHandleForWindow(window: BrowserWindow): NativeDrawable {
  const handle = window.getNativeWindowHandle();
  if (!handle.length) throw new Error('The native LibVLC surface handle is unavailable.');
  const pointer = handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0));
  if (pointer === 0n) throw new Error('The native LibVLC surface handle is null.');
  return pointer;
}

export type NativeViewHost = {
  drawable: NativeDrawable;
  setVisible: (visible: boolean) => void;
  syncBounds: (viewport?: PlaybackViewport | null, contentSize?: number[]) => void;
  /** Hand frame sizing to AppKit so the view tracks an animated window resize. */
  setAutoresize: (enabled: boolean) => void;
  syncHierarchy: (forceRebind?: boolean) => boolean;
  /** True when no part of the owner window is on screen (macOS only). */
  isOccluded?: () => boolean;
  destroy: () => void;
};

/**
 * Attach a LibVLC child surface to Electron's existing content view hierarchy.
 *
 * BrowserWindow/native-window drawables are not composited with WebContents:
 * LibVLC takes over that view and hides the renderer. The only supported
 * single-window route here is a real platform child surface, inserted at the
 * bottom of Electron's native view so the renderer remains the interactive
 * layer above it. Koffi is used only for the narrow platform calls; no second
 * BrowserWindow or owned window is created.
 */
function createMacOsNativeViewHost(koffi: KoffiRuntime, ownerWindow: BrowserWindow): NativeViewHost {
  if (process.platform !== 'darwin') throw new Error('The LibVLC NSView host is only available on macOS.');
  const objc = koffi.load('/usr/lib/libobjc.A.dylib');
  // objc_getClass only resolves classes registered by an image already loaded
  // into this process. libobjc alone does not register AppKit, so NSView and
  // NSColor look up as NULL unless AppKit is resident. Electron normally links
  // it, but relying on that makes the host fail with a null class instead of a
  // real error whenever the host process differs. Load it explicitly.
  try {
    koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit');
  } catch {
    // Already resident, or unavailable — the class lookups below report it.
  }
  const objcGetClass = objc.func('objc_getClass', 'void *', ['str']);
  const selRegisterName = objc.func('sel_registerName', 'void *', ['str']);
  const msgSend0 = objc.func('objc_msgSend', 'void *', ['void *', 'void *']);
  const msgSendBool0 = objc.func('objc_msgSend', 'bool', ['void *', 'void *']);
  const msgSendVoid0 = objc.func('objc_msgSend', 'void', ['void *', 'void *']);
  const msgSendVoid1Bool = objc.func('objc_msgSend', 'void', ['void *', 'void *', 'bool']);
  const msgSendVoid1Pointer = objc.func('objc_msgSend', 'void', ['void *', 'void *', 'void *']);
  const msgSendVoid1UnsignedLong = objc.func('objc_msgSend', 'void', ['void *', 'void *', 'ulong']);
  const msgSendUnsignedLong0 = objc.func('objc_msgSend', 'ulong', ['void *', 'void *']);
  const msgSendVoid3PointerIntPointer = objc.func('objc_msgSend', 'void', ['void *', 'void *', 'void *', 'int', 'void *']);
  const nsPoint = koffi.struct({ x: 'double', y: 'double' });
  const nsSize = koffi.struct({ width: 'double', height: 'double' });
  const nsRect = koffi.struct({ origin: nsPoint, size: nsSize });
  const msgSendVoid1Rect = objc.func('objc_msgSend', 'void', ['void *', 'void *', nsRect]);
  const msgSendVoid1Double = objc.func('objc_msgSend', 'void', ['void *', 'void *', 'double']);

  // AppKit selectors are stable. Avoid an extra FFI call for every bounds,
  // clipping and visibility update while resizing.
  const selectors = new Map<string, NativeHandle>();
  const selector = (name: string): NativeHandle => {
    const known = selectors.get(name);
    if (known !== undefined) return known;
    const handle = nativeHandle(selRegisterName(name));
    selectors.set(name, handle);
    return handle;
  };
  const nsViewClass = objcGetClass('NSView');
  const visualEffectViewClass = objcGetClass('NSVisualEffectView');
  if (!nsViewClass) throw new Error('The macOS NSView class is unavailable.');
  const nsColorClass = objcGetClass('NSColor');
  const clearColor = nsColorClass ? msgSend0(nsColorClass, selector('clearColor')) as NativeDrawable : null;
  const blackColor = nsColorClass ? msgSend0(nsColorClass, selector('blackColor')) as NativeDrawable : null;
  const blackCgColor = blackColor ? msgSend0(blackColor, selector('CGColor')) as NativeDrawable : null;

  // Electron's macOS native handle is commonly the WebContents view rather
  // than the window's root content view. Adding the LibVLC NSView as a child
  // of that handle puts it above Chromium even when NSWindowBelow is used;
  // the renderer then becomes a non-interactive-looking surface with its
  // controls painted underneath. When the handle has a superview, use that
  // superview as the native host and order LibVLC explicitly below the
  // renderer view. Older Electron layouts expose the root content view
  // directly, so retain the root as the safe fallback.
  let ownerWindowObject: NativeDrawable | null = null;
  const syncCompositingTransparency = (): void => {
    // The BrowserWindow must stay transparent for the MPV fallback and for
    // the LibVLC sibling view. A dedicated AppKit backing view below both
    // native surfaces hides whatever app is behind Loom without changing the
    // renderer's composition.
    try { ownerWindow.setBackgroundColor('#00000000'); } catch { /* best effort */ }
    if (!ownerWindowObject) return;
    try { msgSendVoid1Bool(ownerWindowObject, selector('setOpaque:'), false); } catch { /* best effort */ }
    try {
      if (clearColor) msgSendVoid1Pointer(ownerWindowObject, selector('setBackgroundColor:'), clearColor);
    } catch { /* best effort */ }
  };
  let nativeView: NativeDrawable | null = null;
  let backdropView: NativeDrawable | null = null;
  const appliedFrames = new Map<NativeDrawable, { x: number; y: number; width: number; height: number }>();
  const controlBackdropViews: NativeDrawable[] = [];
  // Views past this count are kept hidden for reuse.
  let activeControlBackdrops = 0;
  let controlBackdropKey = '';
  let hostVisible = true;
  const releaseControlBackdrops = () => {
    for (const view of controlBackdropViews.splice(0)) {
      try { msgSendVoid0(view, selector('removeFromSuperview')); } catch { /* best effort */ }
      try { msgSendVoid0(view, selector('release')); } catch { /* best effort */ }
    }
    activeControlBackdrops = 0;
    controlBackdropKey = '';
  };
  // Leave these unset until the first attach. The initial call uses the same
  // synchronizer as fullscreen reattachment, so it must perform a real insert
  // even when the first discovered hierarchy matches the preferred one.
  let parentView: NativeDrawable | null = null;
  let rendererView: NativeDrawable | null = null;
  let parentFlipped = false;
  try {
    backdropView = msgSend0(nsViewClass, selector('alloc')) as NativeDrawable;
    backdropView = msgSend0(backdropView, selector('init')) as NativeDrawable;
    if (!backdropView) throw new Error('The macOS LibVLC backdrop view could not be created.');
    msgSendVoid1Bool(backdropView, selector('setWantsLayer:'), true);
    const backdropLayer = msgSend0(backdropView, selector('layer')) as NativeDrawable;
    if (backdropLayer) {
      msgSendVoid1Bool(backdropLayer, selector('setOpaque:'), true);
      if (blackCgColor) msgSendVoid1Pointer(backdropLayer, selector('setBackgroundColor:'), blackCgColor);
    }

    nativeView = msgSend0(nsViewClass, selector('alloc')) as NativeDrawable;
    nativeView = msgSend0(nativeView, selector('init')) as NativeDrawable;
    if (!nativeView) throw new Error('The macOS LibVLC NSView could not be created.');

    const setFrame = (view: NativeDrawable, x: number, y: number, width: number, height: number) => {
      const nextFrame = { x, y, width: Math.max(1, width), height: Math.max(1, height) };
      const previousFrame = appliedFrames.get(view);
      if (previousFrame && previousFrame.x === x && previousFrame.y === y
        && previousFrame.width === nextFrame.width && previousFrame.height === nextFrame.height) return;
      const rect = {
        origin: { x, y },
        size: { width: nextFrame.width, height: nextFrame.height },
      };
      msgSendVoid1Rect(view, selector('setFrame:'), rect);
      appliedFrames.set(view, nextFrame);
      // Autoresizing children follow setFrame: immediately, and AppKit lays
      // out and redraws the subtree in the same run-loop commit. Do not force
      // layoutSubtreeIfNeeded/displayIfNeeded here: on the video view they
      // make the main thread draw the engine's OpenGL layer synchronously
      // (LibVLC's CAOpenGLLayer or the libmpv NSOpenGLView), which waits on
      // the lock the engine's render thread holds for a whole frame. That
      // froze the UI for 100 ms to 2 s on open, resize and fullscreen.
      try { msgSendVoid1Bool(view, selector('setNeedsLayout:'), true); } catch { /* best effort */ }
    };
    const setHidden = (hidden: boolean) => {
      hostVisible = !hidden;
      msgSendVoid1Bool(nativeView, selector('setHidden:'), hidden);
      for (const view of controlBackdropViews.slice(0, activeControlBackdrops)) msgSendVoid1Bool(view, selector('setHidden:'), hidden);
    };
    const setBackdropHidden = (hidden: boolean) => msgSendVoid1Bool(backdropView, selector('setHidden:'), hidden);
    let viewport: PlaybackViewport | null = null;
    const syncControlBackdrops = (width: number, height: number) => {
      if (!parentView || !nativeView || !visualEffectViewClass) return;
      const regions = viewport?.controlBackdrops || [];
      if (!regions.length && !activeControlBackdrops) return;
      const key = JSON.stringify([width, height, regions]);
      if (key === controlBackdropKey) return;
      // NSVisualEffectView samples the native video below it in this window.
      // It stays below WebContents, so all input still goes to the HTML controls.
      // The controls show and hide on every pause, resume and pointer move.
      // Hide spare views instead of releasing and recreating them each time:
      // inserting and removing siblings of the video view rebuilds the layer
      // tree around the engine's OpenGL layer on the main thread.
      for (const view of controlBackdropViews.slice(regions.length)) {
        msgSendVoid1Bool(view, selector('setHidden:'), true);
      }
      activeControlBackdrops = regions.length;
      regions.forEach((region, index) => {
        let view = controlBackdropViews[index];
        if (!view) {
          const allocated = msgSend0(visualEffectViewClass, selector('alloc')) as NativeDrawable;
          view = msgSend0(allocated, selector('init')) as NativeDrawable;
          if (!view) throw new Error('The native player control backdrop could not be created.');
          controlBackdropViews.push(view);
          msgSendVoid1Bool(view, selector('setWantsLayer:'), true);
          // NSVisualEffectMaterialHUDWindow, NSVisualEffectBlendingModeWithinWindow.
          msgSendVoid1UnsignedLong(view, selector('setMaterial:'), 13);
          msgSendVoid1UnsignedLong(view, selector('setBlendingMode:'), 1);
          // Follow window activity and the system's accessibility appearance.
          msgSendVoid1UnsignedLong(view, selector('setState:'), 0);
          msgSendVoid1UnsignedLong(view, selector('setAutoresizingMask:'), 0);
          msgSendVoid1Bool(view, selector('setAccessibilityElement:'), false);
        }
        if (msgSend0(view, selector('superview')) !== parentView) {
          msgSendVoid0(view, selector('removeFromSuperview'));
          msgSendVoid3PointerIntPointer(parentView, selector('addSubview:positioned:relativeTo:'), view, 1, nativeView);
        }
        const left = clamp(region.x, 0, width);
        const top = clamp(region.y, 0, height);
        const right = clamp(region.x + region.width, left, width);
        const bottom = clamp(region.y + region.height, top, height);
        setFrame(view, left, parentFlipped ? top : height - bottom, right - left, bottom - top);
        const layer = msgSend0(view, selector('layer')) as NativeDrawable;
        if (layer) {
          msgSendVoid1Double(layer, selector('setCornerRadius:'), Math.min(region.cornerRadius, (right - left) / 2, (bottom - top) / 2));
          msgSendVoid1Bool(layer, selector('setMasksToBounds:'), true);
        }
        msgSendVoid1Bool(view, selector('setHidden:'), !hostVisible || right <= left || bottom <= top);
      });
      controlBackdropKey = key;
    };
    const syncBounds = (nextViewport?: PlaybackViewport | null, contentSize?: number[]) => {
      if (!nativeView || !backdropView || ownerWindow.isDestroyed()) return;
      if (nextViewport !== undefined) viewport = nextViewport;
      const [contentWidth, contentHeight] = contentSize ?? ownerWindow.getContentSize();
      const width = Math.max(1, contentWidth);
      const height = Math.max(1, contentHeight);
      if (!viewport) {
        setFrame(backdropView, 0, 0, width, height);
        setFrame(nativeView, 0, 0, width, height);
        syncControlBackdrops(width, height);
        return;
      }

      // The renderer uses a top-left origin. Match the parent NSView's
      // coordinate system when placing the native video and control backdrops.
      const left = clamp(viewport.x, 0, Math.max(0, width - 1));
      const top = clamp(viewport.y, 0, Math.max(0, height - 1));
      const frameWidth = clamp(viewport.width, 1, width - left);
      const frameHeight = clamp(viewport.height, 1, height - top);
      setFrame(backdropView, 0, 0, width, height);
      setFrame(nativeView, left, parentFlipped ? top : height - top - frameHeight, frameWidth, frameHeight);
      syncControlBackdrops(width, height);
    };

    const attachToContentView = (forceRebind = false): boolean => {
      if (!nativeView || ownerWindow.isDestroyed()) throw new Error('The LoomTV native video view is unavailable.');
      const currentHandle = nativeHandleForWindow(ownerWindow);
      const currentWindowObject = nativeHandle(msgSend0(currentHandle, selector('window')));
      if (ownerWindowObject && !currentWindowObject) throw new Error('The macOS Electron content view is temporarily detached.');
      const currentContentView = currentWindowObject
        ? msgSend0(currentWindowObject, selector('contentView')) as NativeDrawable
        : currentHandle;
      if (!currentContentView) throw new Error('The macOS Electron content view is unavailable.');
      const currentHandleSuperview = msgSend0(currentHandle, selector('superview')) as NativeDrawable;
      const nextParentView = currentHandleSuperview || currentContentView;
      const nextRendererView = currentHandleSuperview ? currentHandle : null;
      const superview = selector('superview');
      const parentChanged = parentView !== nextParentView;
      const rendererChanged = rendererView !== nextRendererView;
      const reattached = msgSend0(nativeView, superview) !== nextParentView;
      const backdropDetached = msgSend0(backdropView, superview) !== nextParentView;
      if (!parentView || currentWindowObject !== ownerWindowObject) {
        ownerWindowObject = currentWindowObject;
        syncCompositingTransparency();
      }
      if (!reattached && !backdropDetached && !parentChanged && !rendererChanged) {
        if (forceRebind) syncBounds();
        return false;
      }

      // A new renderer sibling can change the ordering without changing the
      // video view's parent. Keep its existing attachment in that case.
      if (reattached) msgSendVoid0(nativeView, selector('removeFromSuperview'));
      if (backdropDetached) msgSendVoid0(backdropView, selector('removeFromSuperview'));
      if (reattached || parentChanged || rendererChanged) {
        for (const view of controlBackdropViews) msgSendVoid0(view, selector('removeFromSuperview'));
        controlBackdropKey = '';
        msgSendVoid3PointerIntPointer(nextParentView, selector('addSubview:positioned:relativeTo:'), nativeView, -1, nextRendererView);
      }
      msgSendVoid3PointerIntPointer(nextParentView, selector('addSubview:positioned:relativeTo:'), backdropView, -1, nativeView);
      if (reattached || backdropDetached || parentChanged) appliedFrames.clear();
      parentView = nextParentView;
      rendererView = nextRendererView;
      parentFlipped = Boolean(msgSendBool0(parentView, selector('isFlipped')));
      syncBounds();
      return reattached || parentChanged;
    };

    // The renderer owns the viewport geometry. AppKit autoresizing would
    // stretch a letterboxed/cropped frame over Loom's controls between IPC
    // updates, so keep the child frame explicit and sync it from the renderer.
    //
    // The one exception is a native fullscreen transition: AppKit animates the
    // window over ~0.5s and the renderer cannot report a viewport until it
    // finishes, so an explicit frame would sit still and then snap. During
    // that window only, hand sizing to AppKit (see setAutoresize) so the view
    // scales in lockstep with the animation on the compositor.
    // NSViewMinXMargin|WidthSizable|MaxXMargin|MinYMargin|HeightSizable|MaxYMargin
    // makes both the size and all four margins flexible, so the frame grows
    // proportionally instead of pinning to a corner.
    const AUTORESIZE_PROPORTIONAL = 1 | 2 | 4 | 8 | 16 | 32;
    let autoresize = false;
    const setAutoresize = (enabled: boolean): void => {
      if (!nativeView || !backdropView || autoresize === enabled) return;
      const mask = enabled ? AUTORESIZE_PROPORTIONAL : 0;
      msgSendVoid1UnsignedLong(nativeView, selector('setAutoresizingMask:'), mask);
      msgSendVoid1UnsignedLong(backdropView, selector('setAutoresizingMask:'), mask);
      appliedFrames.delete(nativeView);
      appliedFrames.delete(backdropView);
      autoresize = enabled;
    };
    msgSendVoid1UnsignedLong(nativeView, selector('setAutoresizingMask:'), 0);
    msgSendVoid1UnsignedLong(backdropView, selector('setAutoresizingMask:'), 0);
    setBackdropHidden(true);
    setHidden(true);
    // Insert LibVLC below the renderer sibling, then place the black backing
    // below LibVLC so it cannot obscure the native video. Going through the
    // same hierarchy synchronizer here also avoids a first-frame ordering
    // difference between initial playback and fullscreen rebinds.
    attachToContentView();
    setBackdropHidden(false);
    setHidden(false);

    let destroyed = false;
    return {
      drawable: nativeView,
      setVisible: (visible) => {
        if (!destroyed && nativeView && backdropView && visible !== hostVisible) {
          setBackdropHidden(!visible);
          setHidden(!visible);
        }
      },
      syncBounds,
      setAutoresize,
      syncHierarchy: attachToContentView,
      isOccluded: () => {
        if (destroyed || ownerWindow.isDestroyed()) return false;
        // NSWindowOcclusionStateVisible is bit 1.
        try {
          const window = nativeHandle(msgSend0(nativeHandleForWindow(ownerWindow), selector('window')));
          return window !== null && (Number(msgSendUnsignedLong0(window, selector('occlusionState'))) & 2) === 0;
        } catch { return false; }
      },
      destroy: () => {
        if (destroyed || !nativeView) return;
        destroyed = true;
        releaseControlBackdrops();
        try { msgSendVoid0(nativeView, selector('removeFromSuperview')); } catch { /* best effort */ }
        try { msgSendVoid0(backdropView, selector('removeFromSuperview')); } catch { /* best effort */ }
        try { msgSendVoid0(nativeView, selector('release')); } catch { /* best effort */ }
        try { msgSendVoid0(backdropView, selector('release')); } catch { /* best effort */ }
        nativeView = null;
        backdropView = null;
      },
    };
  } catch (error) {
    releaseControlBackdrops();
    if (nativeView) {
      try { msgSendVoid0(nativeView, selector('removeFromSuperview')); } catch { /* best effort */ }
      try { msgSendVoid0(nativeView, selector('release')); } catch { /* best effort */ }
    }
    if (backdropView) {
      try { msgSendVoid0(backdropView, selector('removeFromSuperview')); } catch { /* best effort */ }
      try { msgSendVoid0(backdropView, selector('release')); } catch { /* best effort */ }
    }
    throw error;
  }
}

/**
 * Attach a LibVLC HWND below Chromium on Windows.
 *
 * `libvlc_media_player_set_hwnd` renders into a child HWND, not into a
 * BrowserWindow's compositor surface. Creating two ordinary child controls
 * keeps the black backdrop below the video and keeps both below Electron's
 * Chromium child window, so Loom's controls remain clickable and visible.
 */
function createWindowsNativeViewHost(koffi: KoffiRuntime, ownerWindow: BrowserWindow): NativeViewHost {
  if (process.platform !== 'win32') throw new Error('The LibVLC HWND host is only available on Windows.');
  const ownerHandle = nativeHandleForWindow(ownerWindow);
  const user32 = koffi.load('user32.dll');
  const createWindowEx = user32.func('CreateWindowExA', 'void *', [
    'uint32', 'str', 'str', 'uint32', 'int', 'int', 'int', 'int',
    'void *', 'void *', 'void *', 'void *',
  ]);
  const destroyWindow = user32.func('DestroyWindow', 'bool', ['void *']);
  const showWindow = user32.func('ShowWindow', 'bool', ['void *', 'int']);
  const setWindowPos = user32.func('SetWindowPos', 'bool', [
    'void *', 'void *', 'int', 'int', 'int', 'int', 'uint32',
  ]);

  const WS_CHILD = 0x40000000;
  const WS_VISIBLE = 0x10000000;
  const WS_CLIPSIBLINGS = 0x04000000;
  const WS_CLIPCHILDREN = 0x02000000;
  const WS_EX_NOACTIVATE = 0x08000000;
  const SS_BLACKRECT = 0x00000004;
  const SW_HIDE = 0;
  const SW_SHOW = 5;
  const SWP_NOSIZE = 0x0001;
  const SWP_NOMOVE = 0x0002;
  const SWP_NOZORDER = 0x0004;
  const SWP_NOACTIVATE = 0x0010;
  const SWP_SHOWWINDOW = 0x0040;
  const SWP_NOOWNERZORDER = 0x0200;
  const HWND_BOTTOM = 1n;

  const positionFlags = SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_SHOWWINDOW;
  const moveToBottom = (windowHandle: NativeDrawable): void => {
    setWindowPos(windowHandle, HWND_BOTTOM, 0, 0, 0, 0, positionFlags | SWP_NOSIZE | SWP_NOMOVE);
  };

  let backdrop: NativeDrawable | null = null;
  let nativeView: NativeDrawable | null = null;
  let destroyed = false;
  let attached = false;

  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    if (nativeView) {
      try { showWindow(nativeView, SW_HIDE); } catch { /* best effort */ }
      try { destroyWindow(nativeView); } catch { /* best effort */ }
    }
    if (backdrop) {
      try { showWindow(backdrop, SW_HIDE); } catch { /* best effort */ }
      try { destroyWindow(backdrop); } catch { /* best effort */ }
    }
    nativeView = null;
    backdrop = null;
  };

  try {
    const childStyle = WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS | WS_CLIPCHILDREN;
    backdrop = nativeHandle(createWindowEx(
      WS_EX_NOACTIVATE,
      'STATIC',
      '',
      childStyle | SS_BLACKRECT,
      0,
      0,
      1,
      1,
      ownerHandle,
      null,
      null,
      null,
    ));
    if (!backdrop) throw new Error('The Windows LibVLC backdrop child could not be created.');

    nativeView = nativeHandle(createWindowEx(
      WS_EX_NOACTIVATE,
      'STATIC',
      '',
      childStyle | SS_BLACKRECT,
      0,
      0,
      1,
      1,
      ownerHandle,
      null,
      null,
      null,
    ));
    if (!nativeView) throw new Error('The Windows LibVLC video child could not be created.');

    const setFrame = (windowHandle: NativeDrawable, x: number, y: number, width: number, height: number): void => {
      setWindowPos(
        windowHandle,
        null,
        Math.round(x),
        Math.round(y),
        Math.max(1, Math.round(width)),
        Math.max(1, Math.round(height)),
        positionFlags | SWP_NOZORDER,
      );
    };

    let viewport: PlaybackViewport | null = null;
    const syncBounds = (nextViewport?: PlaybackViewport | null): void => {
      if (destroyed || !nativeView || !backdrop || ownerWindow.isDestroyed()) return;
      if (nextViewport !== undefined) viewport = nextViewport;
      const [contentWidth, contentHeight] = ownerWindow.getContentSize();
      const width = Math.max(1, contentWidth);
      const height = Math.max(1, contentHeight);
      setFrame(backdrop, 0, 0, width, height);
      if (!viewport) {
        setFrame(nativeView, 0, 0, width, height);
        return;
      }
      const left = clamp(viewport.x, 0, Math.max(0, width - 1));
      const top = clamp(viewport.y, 0, Math.max(0, height - 1));
      const frameWidth = clamp(viewport.width, 1, width - left);
      const frameHeight = clamp(viewport.height, 1, height - top);
      setFrame(nativeView, left, top, frameWidth, frameHeight);
    };

    const syncHierarchy = (_forceRebind = false): boolean => {
      if (destroyed || !nativeView || !backdrop) return false;
      // Child z-order is relative to the top-level Electron client area.
      // Keep the black backdrop at the bottom and the LibVLC child directly
      // above it; Chromium's existing child window remains above both.
      orderWindowsLibVlcChildren(nativeView, backdrop, moveToBottom);
      const changed = !attached;
      attached = true;
      return changed;
    };

    syncBounds();
    syncHierarchy(true);
    showWindow(backdrop, SW_SHOW);
    showWindow(nativeView, SW_SHOW);

    return {
      drawable: nativeView,
      setVisible: (visible) => {
        if (destroyed || !nativeView || !backdrop) return;
        showWindow(backdrop, visible ? SW_SHOW : SW_HIDE);
        showWindow(nativeView, visible ? SW_SHOW : SW_HIDE);
      },
      syncBounds,
      setAutoresize: () => { /* Windows child bounds are synchronized explicitly. */ },
      syncHierarchy,
      destroy,
    };
  } catch (error) {
    destroy();
    throw error;
  }
}

export function createNativeViewHost(koffi: KoffiRuntime, ownerWindow: BrowserWindow & {
  createLoomPlaybackView?: () => NativeViewHost;
}): NativeViewHost {
  if (ownerWindow.createLoomPlaybackView) return ownerWindow.createLoomPlaybackView();
  const platformBinding = libVlcPlatformBinding(process.platform);
  if (platformBinding?.host === 'macos-child') return createMacOsNativeViewHost(koffi, ownerWindow);
  if (platformBinding?.host === 'windows-child') return createWindowsNativeViewHost(koffi, ownerWindow);
  throw new Error('No LibVLC native child-surface host is available for this platform.');
}

// Long enough for the renderer to repaint over an outgoing video, and too
// short to notice.
const SURFACE_HOLD_AFTER_STOP_MS = 200;
const VLC_SEEK_TIMEOUT_MS = 750;
const VLC_SEEK_POLL_MS = 3;
const VLC_SEEK_POLL_WINDOW_MS = 12;

function nativeStateStatus(state: number): LibVlcPlaybackState['status'] {
  if (state === 3 || state === 4) return 'ready';
  if (state === 6) return 'ended';
  if (state === 7) return 'error';
  if (state === 5) return 'closed';
  return 'loading';
}

class LibVlcPlaybackSession {
  readonly id = crypto.randomUUID();
  private readonly instance: NativeHandle;
  private readonly ownsInstance: boolean;
  private readonly media: NativeHandle;
  private player: NativeHandle;
  private playerOperation: Promise<void> | null = null;
  // Set when LibVLC's own stop or release fails. The player may still render
  // into the drawable, so teardown must then keep the view and media alive.
  private nativePlayerTeardownFailed = false;
  private timer: NodeJS.Timeout | null = null;
  private pollIntervalMs = 0;
  private fastPollUntil = 0;
  private pausedSince?: number;
  private loadingSince?: number;
  private readonly nativeTrackDiscoveryDeadline = Date.now() + 5_000;
  private readonly diagnostics = new LibVlcDiagnostics();
  private readonly cache: ReturnType<typeof playbackCache>;
  private cacheAdjusted = false;
  private eventHandle: NativeHandle = null;
  private tracksDirty = false;
  private durationMs = -1;
  private nextDurationRead = 0;
  private boundsTimer: NodeJS.Timeout | null = null;
  private nativeSyncTimer: NodeJS.Timeout | null = null;
  private nativeSyncRetryCount = 0;
  private nativeSyncForceRebind = false;
  private nativeViewHost: NativeViewHost | null = null;
  private surfaceHeldUntil = 0;
  private viewport: PlaybackViewport | null = null;
  private nativeFullscreenTransition = false;
  private stopped = false;
  private ended = false;
  private queuedSeek: number | null = null;
  private openingResume: { seconds: number; deadline?: number } | null = null;
  private pendingSeek: { targetMs: number; startedAt: number; retried: boolean } | null = null;
  private inputSettingsPending = true;
  private nextTrackRetryAt = 0;
  private requestedPaused = false;
  private resumeRewindPending = false;
  // While a newer target is queued the poll never publishes the old one.
  // Carry its ID through input creation, replay and output recreation too.
  private requestedSeekId?: number;
  private previewing = false;
  private lastPauseCommand: boolean | null = null;
  private pauseAcknowledgementDeadline = 0;
  private preferredAudioTrackId: number | null;
  private initialAudioSelectionApplied = false;
  private initialAudioSelectionAttempts = 0;
  private pendingRearmTrackSelection: LibVlcTrackSelection | null = null;
  private rearmTrackSelectionAttempts = 0;
  private videoAspect: string | null = null;
  private videoCrop: string | null = null;
  private subtitleDelaySeconds: number;
  private audioDelaySeconds: number;
  private nativeRearmUntil = 0;
  private lastNativeTrackRefreshAt = 0;
  private lastOcclusionCheckAt = 0;
  private occludedSince = 0;
  private suspendedVideoTrackId: number | null = null;
  private state: LibVlcPlaybackState;
  private lastSentState: LibVlcPlaybackState | null = null;
  private lastSentBuffering = false;
  private lastDisplaySleepState: Pick<LibVlcPlaybackState, 'status' | 'paused'> | null = null;
  private readonly windowListeners: Array<() => void> = [];

  constructor(
    private readonly runtime: LibVlcRuntime,
    private readonly owner: WebContents,
    private readonly ownerWindow: BrowserWindow,
    filePath: string,
    options: LibVlcStartOptions,
    private readonly onTerminated: (session: LibVlcPlaybackSession) => void,
  ) {
    const resume = Math.max(0, finite(options.startSeconds, 0));
    if (resume > 0) this.queuedSeek = resume;
    this.preferredAudioTrackId = Number.isFinite(options.audioTrackId)
      ? Number(options.audioTrackId)
      : null;
    this.initialAudioSelectionApplied = this.preferredAudioTrackId === null;
    this.subtitleDelaySeconds = finite(options.subtitleDelay, 0);
    this.audioDelaySeconds = finite(options.audioDelay, 0);
    this.state = {
      sessionId: this.id,
      status: 'starting',
      paused: false,
      volume: clamp(finite(options.volume, 1), 0, 1),
      muted: options.muted === true,
      speed: clamp(finite(options.speed, 1), 0.25, 3),
    };

    const api = runtime.api;
    const sharedInstance = getWarmLibVlcInstance(runtime.libraryPath);
    this.instance = sharedInstance ?? createLibVlcInstance(runtime);
    this.ownsInstance = sharedInstance === null;
    if (!this.instance) throw new Error('LibVLC could not create a media instance.');
    const isRemoteLocation = /^https?:\/\//i.test(filePath);
    this.cache = playbackCache(filePath, isRemoteLocation,
      isNetworkLikePath(filePath) || filePath.startsWith('/private/var/automount/'), process.platform);
    let media: NativeHandle;
    try {
      media = nativeHandle(isRemoteLocation
        ? api.mediaNewLocation(this.instance, filePath)
        : api.mediaNewPath(this.instance, filePath));
    } catch (error) {
      void trackLibVlcTeardown(() => this.releaseInstance());
      throw error;
    }
    if (!media) {
      void trackLibVlcTeardown(() => this.releaseInstance());
      throw new Error(isRemoteLocation
        ? 'LibVLC could not open the live TV stream.'
        : 'LibVLC could not open the authorized local media path.');
    }
    try {
      const platformBinding = libVlcPlatformBinding(process.platform);
      if (!platformBinding) throw new Error('LibVLC playback is not supported on this platform.');
      api.mediaAddOption(media, platformBinding.mediaVoutOption);
      if (options.normalizeAudio) api.mediaAddOption(media, ':audio-filter=normvol');
      // Seeking only after play can briefly display the beginning of the film.
      // Let the demuxer start at the saved time and keep queuedSeek as fallback.
      if (!isRemoteLocation && resume > 0) {
        api.mediaAddOption(media, `:start-time=${resume.toFixed(3)}`);
        this.openingResume = { seconds: resume };
      }
      // Read-ahead is an input option. Never restart an active decoder to change it.
      if (this.cache.option) api.mediaAddOption(media, this.cache.option);
      if (this.cache.softwareThreads) {
        api.mediaAddOption(media, `:avcodec-threads=${this.cache.softwareThreads}`);
      }
      if (options.audioLanguage && /^[a-z0-9_-]+$/i.test(options.audioLanguage)) {
        api.mediaAddOption(media, `:audio-language=${options.audioLanguage}`);
      }
      if (this.preferredAudioTrackId !== null) {
        api.mediaAddOption(media, `:audio-track=${this.preferredAudioTrackId}`);
      }
      for (const subtitle of options.subtitleFiles || []) api.mediaAddOption(media, `:sub-file=${subtitle.path}`);
      if (options.nativeSubtitles === false) api.mediaAddOption(media, ':no-spu');
      this.media = media;
      this.player = nativeHandle(api.playerNewFromMedia(media));
    } catch (error) {
      void trackLibVlcTeardown(async () => {
        await callLibVlcAsync(api.mediaRelease, media);
        await this.releaseInstance();
      });
      throw error;
    }
    if (!this.player) {
      void trackLibVlcTeardown(async () => {
        await callLibVlcAsync(api.mediaRelease, media);
        await this.releaseInstance();
      });
      throw new Error('LibVLC could not create a media player.');
    }

    try {
      // Attach LibVLC to a real platform child view inside the existing
      // Electron window. Directly attaching to the owner WebContents view
      // replaces the renderer layer, while a sibling child ordered below it
      // preserves all Loom controls, subtitles, and panels in the same OS
      // window.
      this.nativeViewHost = createNativeViewHost(loadKoffi(), ownerWindow);
      this.configureNativePlayer(this.player);
      this.diagnostics.start(owner, this.id, runtime.version, this.media, this.player, api, () => {
        const gpu = app.getAppMetrics().find((process) => process.type === 'GPU');
        return gpu && gpu.memory.workingSetSize * 1024;
      });
      this.observePlayer(this.player);
      if (nativeInt(api.playerPlay(this.player)) < 0) throw new Error('LibVLC rejected the authorized local media source.');
      this.attachNativeViewListeners();
      const stopForDestroyedOwner = () => this.stop();
      owner.once('destroyed', stopForDestroyedOwner);
      this.windowListeners.push(() => owner.removeListener('destroyed', stopForDestroyedOwner));
      const stopForClosedOwner = () => this.stop();
      this.ownerWindow.once('closed', stopForClosedOwner);
      this.windowListeners.push(() => this.ownerWindow.removeListener('closed', stopForClosedOwner));
      this.emit({ status: 'loading' });
      // Detect initial readiness and apply resume seeks at the playback cadence.
      this.setPollInterval(16);
    } catch (error) {
      this.finish('error', error instanceof Error ? error.message : 'LibVLC could not start local playback.');
      throw error;
    }
  }

  private observePlayer(player: NativeHandle): void {
    const events = this.runtime.events;
    if (this.eventHandle && events) events.close(this.eventHandle);
    this.eventHandle = player && events ? events.open(player) : null;
    this.diagnostics.setPlayer(player);
    this.pausedSince = undefined;
    this.loadingSince = undefined;
    if (player) {
      // A recreated player owns a new set of frame counters. Resolve them
      // lazily, once, even when the runtime has no optional output plugin.
      let output: ReturnType<typeof createOutputProbe> | null = null;
      this.diagnostics.setOutputProbe(() => {
        if (output === null) output = createOutputProbe(loadKoffi(), this.runtime);
        return output?.();
      });
    }
    this.nextDurationRead = 0;
    this.tracksDirty = Boolean(player);
  }

  private configureNativePlayer(player: NativeHandle): void {
    const api = this.runtime.api;
    if (!this.nativeViewHost) throw new Error('The LoomTV native video view is unavailable.');
    api.setDrawable(player, this.nativeViewHost.drawable);
    // LibVLC must not handle input; the native view is below WebContents and
    // all user interaction remains in Loom's renderer controls.
    api.videoSetMouseInput?.(player, 0);
    api.videoSetKeyInput?.(player, 0);
    // `volume` is optional on the shared playback state; fall back to full
    // volume rather than asserting, so a state without it cannot send NaN.
    api.audioSetVolume(player, Math.round((this.state.volume ?? 1) * 100));
    api.audioSetMute(player, this.state.muted ? 1 : 0);
    api.playerSetRate(player, this.state.speed);
    if (api.videoSetAspectRatio) api.videoSetAspectRatio(player, this.videoAspect);
    if (api.videoSetCropGeometry) api.videoSetCropGeometry(player, this.videoCrop);
    this.inputSettingsPending = true;
  }

  private attachNativeViewListeners(): void {
    // Prefer the next renderer viewport. Collapse a burst of window events
    // into one fallback if the renderer does not submit geometry this frame.
    const syncBounds = () => {
      if (this.boundsTimer || this.nativeFullscreenTransition || this.stopped) return;
      this.boundsTimer = setTimeout(() => {
        this.boundsTimer = null;
        if (!this.syncNativeViewBounds()) this.scheduleNativeViewSync(false, 32);
      }, 16);
      this.boundsTimer.unref();
    };
    // A fullscreen transition resizes the existing NSView hierarchy. Rebinding
    // the LibVLC drawable on every AppKit event can tear down VLC's vout and
    // leave a black surface, especially when the player is paused. The host
    // still rebinds when AppKit actually gives us a different content view;
    // otherwise only the final frame is committed.
    // Chromium may replace the fullscreen backing surface without changing
    // either the NSWindow contentView or its immediate child pointers. The
    // hierarchy can therefore compare equal while LibVLC remains bound to the
    // retired surface (audio/subtitles continue, picture turns black). The
    // final renderer handshake rebinds that drawable once after layout commits.
    // The renderer handshake owns the final drawable rebind. Native and HTML
    // events can both fire for the same transition, so only check geometry here.
    const syncHierarchy = () => this.scheduleNativeViewSync(false, 32);
    const syncVisibility = () => this.syncNativeViewVisibility();
    const restoreNativeSurface = () => {
      // Recheck occlusion on the next poll so suspended video returns promptly.
      this.lastOcclusionCheckAt = 0;
      if (!this.ended) this.resumeFastPolling();
      this.syncNativeViewVisibility();
      // A long idle, display sleep, minimize, or app switch can retire the
      // backing surface without changing the NSView pointers. Refresh the
      // existing drawable when the window becomes usable again so playback
      // cannot return as audio/subtitles over a black picture.
      this.scheduleNativeViewSync(true, 32);
    };
    if (process.platform !== 'darwin') this.ownerWindow.on('move', syncBounds);
    this.ownerWindow.on('resize', syncBounds);
    this.ownerWindow.on('maximize', syncBounds);
    this.ownerWindow.on('unmaximize', syncBounds);
    this.ownerWindow.on('enter-full-screen', syncHierarchy);
    this.ownerWindow.on('leave-full-screen', syncHierarchy);
    this.ownerWindow.on('enter-html-full-screen', syncHierarchy);
    this.ownerWindow.on('leave-html-full-screen', syncHierarchy);
    this.ownerWindow.on('minimize', syncVisibility);
    this.ownerWindow.on('restore', restoreNativeSurface);
    this.ownerWindow.on('hide', syncVisibility);
    this.ownerWindow.on('show', restoreNativeSurface);
    this.ownerWindow.on('focus', restoreNativeSurface);
    this.windowListeners.push(() => {
      this.ownerWindow.removeListener('move', syncBounds);
      this.ownerWindow.removeListener('resize', syncBounds);
      this.ownerWindow.removeListener('maximize', syncBounds);
      this.ownerWindow.removeListener('unmaximize', syncBounds);
      this.ownerWindow.removeListener('enter-full-screen', syncHierarchy);
      this.ownerWindow.removeListener('leave-full-screen', syncHierarchy);
      this.ownerWindow.removeListener('enter-html-full-screen', syncHierarchy);
      this.ownerWindow.removeListener('leave-html-full-screen', syncHierarchy);
      this.ownerWindow.removeListener('minimize', syncVisibility);
      this.ownerWindow.removeListener('restore', restoreNativeSurface);
      this.ownerWindow.removeListener('hide', syncVisibility);
      this.ownerWindow.removeListener('show', restoreNativeSurface);
      this.ownerWindow.removeListener('focus', restoreNativeSurface);
    });
    this.syncNativeViewVisibility();
  }

  private syncNativeViewVisibility(): void {
    if (!this.nativeViewHost || this.ownerWindow.isDestroyed()) return;
    if (this.ownerWindow.isMinimized() || !this.ownerWindow.isVisible()) {
      this.nativeViewHost.setVisible(false);
      return;
    }
    if (this.nativeFullscreenTransition) {
      // Stay visible: AppKit is autoresizing the view in lockstep with the
      // animated window, so the video scales with it. Hiding here is what made
      // the transition read as a blackout followed by a snap.
      this.nativeViewHost.setVisible(true);
      return;
    }
    if (!this.syncNativeViewHost(false)) {
      this.nativeViewHost.setVisible(false);
      this.scheduleNativeViewSync(true, 32);
      return;
    }
    this.nativeViewHost.setVisible(true);
  }

  private cancelPendingBounds(): void {
    if (this.boundsTimer) clearTimeout(this.boundsTimer);
    this.boundsTimer = null;
  }

  private syncNativeViewBounds(contentSize?: number[]): boolean {
    if (!this.nativeViewHost || this.ownerWindow.isDestroyed()) return false;
    if (this.nativeFullscreenTransition) return true;
    try {
      this.nativeViewHost.syncBounds(this.viewport, contentSize);
      return true;
    } catch (error) {
      console.warn('[libvlc] native viewport sync failed:', error instanceof Error ? error.message : error);
      return false;
    }
  }

  private syncNativeViewHost(forceRebind = false, viewportOverride?: PlaybackViewport | null): boolean {
    if (!this.nativeViewHost || this.ownerWindow.isDestroyed()) return false;
    if (this.nativeFullscreenTransition) {
      return true;
    }
    try {
      // Bounds received during fullscreen are held until AppKit finishes.
      const nextViewport = viewportOverride === undefined ? this.viewport : viewportOverride;
      if (process.env.LOOMTV_DEBUG_LIBVLC === '1') {
        console.log('[libvlc] native surface sync', {
          forceRebind,
          fullscreen: this.ownerWindow.isFullScreen(),
          contentSize: this.ownerWindow.getContentSize(),
          viewport: nextViewport,
        });
      }
      this.nativeViewHost.syncBounds(nextViewport);
      const hierarchyChanged = this.nativeViewHost.syncHierarchy(forceRebind);
      if ((forceRebind || hierarchyChanged) && this.player) {
        if (hierarchyChanged && process.platform === 'darwin' && !this.ended) {
          // An actual reparent can strand LibVLC's old layer. Initialize its
          // replacement against the attached view after showing it.
          if (!this.ownerWindow.isMinimized() && this.ownerWindow.isVisible()) {
            this.nativeViewHost.setVisible(true);
          }
          this.rearmNativeVideoOutput();
        } else {
          this.runtime.api.setDrawable(this.player, this.nativeViewHost.drawable);
        }
      }
      return true;
    } catch (error) {
      console.warn('[libvlc] native surface sync failed:', error instanceof Error ? error.message : error);
      return false;
    }
  }

  /**
   * Turn video decoding off while the window is fully hidden.
   *
   * The vout draws through a Core Animation OpenGL layer. While the window is
   * occluded (another app in front, another Space, minimized) or the screen
   * is locked, the window server stops consuming its buffers, and the layer's
   * pool grows from 2 to 16 window-sized IOSurfaces: about 650 MB at
   * 4112x2580, held until the window is visible again, including while
   * paused. Hiding the NSView does not stop it. A locked screen still reports
   * the window as visible, so it is checked separately. Deselecting the video track destroys the vout and frees the
   * pool; audio keeps playing.
   */
  private syncOffscreenVideo(now: number): void {
    if (now - this.lastOcclusionCheckAt < 500) return;
    this.lastOcclusionCheckAt = now;
    const api = this.runtime.api;
    if (!api.videoGetTrack || !api.videoSetTrack || !this.player) return;
    const occluded = (this.nativeViewHost?.isOccluded?.() ?? false) || isScreenLocked();
    if (!occluded) {
      this.occludedSince = 0;
      this.resumeOffscreenVideo();
      return;
    }
    if (this.occludedSince === 0) this.occludedSince = now;
    if (now - this.occludedSince < 3_000 || this.nativeFullscreenTransition) return;
    const currentTrackId = Number(api.videoGetTrack(this.player));
    // A replay opens a new input, which selects video again on its own.
    if (this.suspendedVideoTrackId !== null && currentTrackId >= 0) this.suspendedVideoTrackId = null;
    if (this.suspendedVideoTrackId !== null || !(currentTrackId >= 0)) return;
    if (Number(api.videoSetTrack(this.player, -1)) < 0) return;
    this.suspendedVideoTrackId = currentTrackId;
    recordPlaybackDiagnostic('vlc.offscreen', 'video-suspended');
  }

  private resumeOffscreenVideo(): void {
    if (!this.player || this.stopped) return;
    const trackId = this.suspendedVideoTrackId;
    if (trackId === null) return;
    const api = this.runtime.api;
    try {
      this.suspendedVideoTrackId = restoreOffscreenTrack(trackId,
        (id) => Boolean(this.player && api.videoSetTrack && Number(api.videoSetTrack(this.player, id)) >= 0),
        () => {
          // A frame refresh must not replace an outstanding seek with the
          // pre-seek clock when the window and decoder return together.
          const positionMs = this.pendingSeek?.targetMs ?? Number(api.playerGetTime(this.player));
          if (positionMs < 0 || !Number.isFinite(positionMs)) return false;
          api.playerSetTime(this.player, Math.round(positionMs));
          return true;
        });
      if (this.suspendedVideoTrackId !== null) return;
    } catch (error) {
      console.warn('[libvlc] could not restore video after the window returned:', error instanceof Error ? error.message : error);
      return;
    }
    recordPlaybackDiagnostic('vlc.offscreen', 'video-restored');
  }

  private clearOpeningResume(): void {
    if (!this.openingResume) return;
    // The same media descriptor is reused for replay and surface recreation.
    this.runtime.api.mediaAddOption(this.media, ':start-time=0');
    this.openingResume = null;
  }

  private rearmNativeVideoOutput(): void {
    if (!this.player || this.stopped || this.ended) return;
    this.resumeOffscreenVideo();
    const api = this.runtime.api;
    const positionMs = Number(api.playerGetTime(this.player));
    this.clearOpeningResume();
    const previousPlayer = this.player;
    const previousState = Number(api.playerGetState(previousPlayer));
    // Keep the latest user intent while the worker releases the old player.
    // Restore on the new input's first ready event, never on a fixed timer.
    this.queuedSeek ??= this.pendingSeek ? this.pendingSeek.targetMs / 1_000
      : Math.max(0, finite(positionMs, 0) / 1_000);
    this.pendingSeek = null;
    if (this.pauseAcknowledgementDeadline === 0) this.requestedPaused = previousState === 4;
    this.pendingRearmTrackSelection = captureLibVlcTrackSelection({
      video: {
        get: api.videoGetTrack ? () => api.videoGetTrack?.(previousPlayer) : undefined,
      },
      audio: {
        get: api.audioGetTrack ? () => api.audioGetTrack?.(previousPlayer) : undefined,
      },
      subtitle: {
        get: api.subtitleGetTrack ? () => api.subtitleGetTrack?.(previousPlayer) : undefined,
      },
    });
    this.rearmTrackSelectionAttempts = 0;
    // LibVLC's macOS vout can keep its old CALayer after an NSView is moved
    // through Electron's fullscreen hierarchy. Rebinding the drawable and
    // calling stop/play is not sufficient: the decoder runs, but the old vout
    // remains black. Create a fresh media player from the same authorized
    // descriptor so the vout is constructed against the final NSView.
    // A macOS vout can report `closed` briefly while the new decoder and
    // surface are being constructed. Keep the session alive long enough for
    // that legitimate re-arm state instead of tearing the Loom player down.
    this.stopPolling();
    this.observePlayer(null);
    this.player = null;
    this.beginPlayerOperation(async () => {
      await this.stopAndReleasePlayer(previousPlayer);
      if (this.stopped) return;
      this.nativeRearmUntil = Date.now() + 5_000;
      const nextPlayer = nativeHandle(api.playerNewFromMedia(this.media));
      if (!nextPlayer) throw new Error('LibVLC could not recreate the native video output.');
      this.player = nextPlayer;
      this.lastPauseCommand = null;
      this.configureNativePlayer(nextPlayer);
      this.observePlayer(nextPlayer);
      this.initialAudioSelectionApplied = this.preferredAudioTrackId === null;
      this.initialAudioSelectionAttempts = 0;
      if (Number(api.playerPlay(nextPlayer)) < 0) throw new Error('LibVLC could not re-arm the native video output.');
      this.resumeFastPolling();
    });
  }

  private beginPlayerOperation(operation: () => Promise<void>): void {
    const pending = trackLibVlcTeardown(async () => {
      try {
        await operation();
      } catch (error) {
        this.finish('error', error instanceof Error ? error.message : 'LibVLC playback failed.');
        throw error;
      }
    });
    this.playerOperation = pending;
    const clearOperation = () => {
      if (this.playerOperation === pending) this.playerOperation = null;
    };
    void pending.then(clearOperation, clearOperation);
  }

  private async stopAndReleasePlayer(player: number | bigint): Promise<void> {
    await this.nativePlayerTeardown(this.runtime.api.playerStop, player);
    await this.nativePlayerTeardown(this.runtime.api.playerRelease, player);
  }

  private async nativePlayerTeardown(binding: Parameters<typeof callLibVlcAsync>[0], player: number | bigint): Promise<void> {
    try {
      await callLibVlcAsync(binding, player);
    } catch (error) {
      this.nativePlayerTeardownFailed = true;
      throw error;
    }
  }

  private scheduleNativeViewSync(forceRebind: boolean, delayMs: number): void {
    if (this.stopped || !this.nativeViewHost || this.ownerWindow.isDestroyed()) return;
    this.nativeSyncForceRebind = this.nativeSyncForceRebind || forceRebind;
    if (this.nativeSyncTimer) return;
    this.nativeSyncTimer = setTimeout(() => {
      this.nativeSyncTimer = null;
      const shouldRebind = this.nativeSyncForceRebind;
      this.nativeSyncForceRebind = false;
      if (this.syncNativeViewHost(shouldRebind)) {
        this.nativeSyncRetryCount = 0;
        if (!this.nativeFullscreenTransition) {
          this.nativeViewHost?.setVisible(!this.ownerWindow.isMinimized() && this.ownerWindow.isVisible());
        }
        return;
      }
      if (this.nativeSyncRetryCount < 4) {
        const retryDelay = [32, 96, 240, 500][this.nativeSyncRetryCount] || 500;
        this.nativeSyncRetryCount += 1;
        this.scheduleNativeViewSync(shouldRebind, retryDelay);
        return;
      }
      console.warn('[libvlc] native surface sync did not succeed after retries.');
      this.nativeSyncRetryCount = 0;
    }, Math.max(0, delayMs));
    this.nativeSyncTimer.unref();
  }

  syncSurface(sender: WebContents): boolean {
    if (this.stopped || this.owner !== sender) return false;
    if (this.nativeFullscreenTransition) return false;
    // This handshake is called only after the renderer has committed a
    // fullscreen layout. Force LibVLC to acknowledge the current drawable even
    // when AppKit reused the same NSView pointers around the transition.
    const synced = this.syncNativeViewHost(true);
    return synced;
  }

  isOwnedBy(sender: WebContents): boolean {
    return !this.stopped && this.owner === sender;
  }

  setFullscreenTransition(sender: WebContents, transitioning: boolean, waitForFinalViewport = true): boolean {
    if (this.stopped || this.owner !== sender) return false;
    this.nativeFullscreenTransition = transitioning;
    this.cancelPendingBounds();
    // A pending window notification must not issue another rebind after
    // the renderer has supplied its final fullscreen geometry.
    if (this.nativeSyncTimer) clearTimeout(this.nativeSyncTimer);
    this.nativeSyncTimer = null;
    this.nativeSyncRetryCount = 0;
    this.nativeSyncForceRebind = false;
    if (transitioning) {
      // Let AppKit resize the already-attached native view with the same
      // transaction as the Electron window. This avoids holding the old
      // viewport during a macOS fullscreen animation and then snapping it to
      // the final size after the event. No drawable rebind occurs here; the
      // one exact viewport/drawable sync happens after the confirmed event.
      this.nativeViewHost?.setAutoresize(true);
      return true;
    }

    // LibVLC's OpenGL layer can go black during a Core Animation frame tween.
    // Apply the renderer frame immediately after AppKit returns control.
    this.nativeViewHost?.setAutoresize(false);
    const synced = this.syncNativeViewHost(waitForFinalViewport);
    if (synced) {
      this.nativeViewHost?.setVisible(!this.ownerWindow.isMinimized() && this.ownerWindow.isVisible());
    } else {
      this.scheduleNativeViewSync(true, 32);
    }
    return synced;
  }

  setViewport(sender: WebContents, viewport: PlaybackViewport): boolean {
    if (this.stopped || this.owner !== sender || !this.nativeViewHost || this.ownerWindow.isDestroyed()) return false;
    const contentSize = this.ownerWindow.getContentSize();
    const [contentWidth, contentHeight] = contentSize;
    // ResizeObserver callbacks from the old fullscreen layout can arrive
    // after AppKit has already restored the window. Do not let that stale
    // rectangle stretch the native view back over the new content bounds.
    if (contentWidth > 0 && contentHeight > 0
      && (viewport.width > contentWidth * 1.25 + 8 || viewport.height > contentHeight * 1.25 + 8)) {
      return false;
    }
    this.cancelPendingBounds();
    this.viewport = viewport;
    if (this.nativeFullscreenTransition) return true;
    if (this.syncNativeViewBounds(contentSize)) return true;
    this.scheduleNativeViewSync(false, 32);
    return false;
  }

  private emit(patch: Partial<LibVlcPlaybackState>, nativeState?: number, force = false): void {
    if (patch.status && patch.status !== this.state.status) {
      recordPlaybackDiagnostic('vlc.status', patch.status);
      if (patch.status === 'error') console.error('[playback] Recent state transitions', playbackDiagnostics());
    }
    // State is immutable. Track discovery already deduplicates the one array
    // field, so a stable poll needs neither a deep walk nor a copied object.
    for (const key in patch) {
      const field = key as keyof LibVlcPlaybackState;
      if (Object.is(this.state[field], patch[field])) continue;
      this.state = { ...this.state, ...patch };
      break;
    }
    const buffering = this.diagnostics.buffering;
    const bufferChanged = buffering !== this.lastSentBuffering;
    const changed = force || bufferChanged || this.state !== this.lastSentState;
    if (!changed && nativeState === undefined) return;
    const displaySleepState = {
      status: this.state.status,
      // The renderer gets optimistic state, but sleep waits for LibVLC to pause.
      paused: this.state.paused === true && (!this.player || (nativeState ?? Number(this.runtime.api.playerGetState(this.player))) === 4),
    };
    if (this.lastDisplaySleepState?.status !== displaySleepState.status
      || this.lastDisplaySleepState.paused !== displaySleepState.paused) {
      this.lastDisplaySleepState = displaySleepState;
      syncNativePlaybackDisplaySleep(this.id, displaySleepState, () => {
        if (!this.owner.isDestroyed()) {
          this.owner.send('media-control:command', { type: 'pause' }, true);
        }
        this.command({ type: 'set-paused', paused: true });
      });
    }
    if (!changed) return;
    // Track metadata only changes on discovery or selection. Do not clone it
    // across IPC with every position update; the renderer keeps the last list.
    if (!this.owner.isDestroyed()) {
      const tracksChanged = this.state.tracks !== this.lastSentState?.tracks;
      this.owner.send('libvlc:state', {
        ...this.state,
        tracks: tracksChanged ? this.state.tracks : undefined,
        // Stop timeline interpolation while VLC reports Playing but its
        // network cache is empty. Keep ordinary clock ticks lightweight.
        ...(bufferChanged ? { diagnostics: { buffering } } : {}),
      });
      this.lastSentState = this.state;
      this.lastSentBuffering = buffering;
    }
  }

  private applyPendingRearmTrackSelection(): void {
    if (!this.pendingRearmTrackSelection || !this.player) return;
    const api = this.runtime.api;
    this.rearmTrackSelectionAttempts += 1;
    const restored = restoreLibVlcTrackSelection(this.pendingRearmTrackSelection, {
      video: {
        get: api.videoGetTrack ? () => api.videoGetTrack?.(this.player) : undefined,
        set: api.videoSetTrack ? (trackId) => api.videoSetTrack?.(this.player, trackId) : undefined,
      },
      audio: {
        get: api.audioGetTrack ? () => api.audioGetTrack?.(this.player) : undefined,
        set: api.audioSetTrack ? (trackId) => api.audioSetTrack?.(this.player, trackId) : undefined,
      },
      subtitle: {
        get: api.subtitleGetTrack ? () => api.subtitleGetTrack?.(this.player) : undefined,
        set: api.subtitleSetTrack ? (trackId) => api.subtitleSetTrack?.(this.player, trackId) : undefined,
      },
    });
    if (!restored && this.rearmTrackSelectionAttempts < 8) return;
    if (!restored) console.warn('[libvlc] native track selection could not be fully restored after fullscreen re-arm.');
    this.pendingRearmTrackSelection = null;
    this.rearmTrackSelectionAttempts = 0;
    this.refreshNativeTracks(true);
  }

  private applyInitialAudioSelection(): void {
    if (this.initialAudioSelectionApplied || this.preferredAudioTrackId === null || !this.player) return;
    const api = this.runtime.api;
    if (api.audioGetTrack) {
      try {
        if (Number(api.audioGetTrack(this.player)) === this.preferredAudioTrackId) {
          this.initialAudioSelectionApplied = true;
          return;
        }
      } catch {
        // Retry through the setter while the decoder is becoming ready.
      }
    }
    if (!api.audioSetTrack || this.initialAudioSelectionAttempts >= 8) {
      this.initialAudioSelectionApplied = true;
      return;
    }
    this.initialAudioSelectionAttempts += 1;
    try {
      const accepted = Number(api.audioSetTrack(this.player, this.preferredAudioTrackId)) >= 0;
      if (accepted && !api.audioGetTrack) this.initialAudioSelectionApplied = true;
    } catch {
      // LibVLC can reject track changes during its opening state. The 250 ms
      // poll retries after the decoder exposes its elementary streams.
    }
  }

  private readNativeTrackDescriptions(
    type: PlaybackTrack['type'],
    getDescriptions: DynamicFunction | undefined,
    getSelected: DynamicFunction | undefined,
  ): PlaybackTrack[] {
    const release = this.runtime.api.trackDescriptionListRelease;
    if (!getDescriptions || !release || !this.player) return [];
    const head = nativeHandle(getDescriptions(this.player));
    if (!head) return [];
    // Report the suspended video track as still selected; turning it off
    // offscreen is not a user choice.
    const tracks: PlaybackTrack[] = [];
    let cursor: NativeHandle = head;
    try {
      const selectedId = type === 'video' && this.suspendedVideoTrackId !== null
        ? this.suspendedVideoTrackId
        : getSelected ? Number(getSelected(this.player)) : Number.NaN;
      for (let count = 0; cursor && count < 256; count += 1) {
        const description = this.runtime.decode(cursor, this.runtime.trackDescriptionType);
        const id = Number(description.i_id);
        if (Number.isFinite(id) && id >= 0) {
          tracks.push({
            id,
            type,
            title: typeof description.psz_name === 'string' ? description.psz_name : undefined,
            selected: id === selectedId,
            source: 'embedded',
          });
        }
        cursor = nativeHandle(description.p_next);
      }
    } finally {
      release(head);
    }
    return tracks;
  }

  private refreshNativeTracks(force = false): void {
    const now = Date.now();
    // Read changes collected by native event handlers after track discovery.
    const discovering = now < Math.max(this.nativeTrackDiscoveryDeadline, this.nativeRearmUntil);
    const interval = discovering ? 500 : this.eventHandle ? 15_000 : 1_000;
    if (!force && !this.tracksDirty && now - this.lastNativeTrackRefreshAt < interval) return;
    this.tracksDirty = false;
    this.lastNativeTrackRefreshAt = now;
    const api = this.runtime.api;
    const tracks = [
      ...this.readNativeTrackDescriptions('video', api.videoGetTrackDescription, api.videoGetTrack),
      ...this.readNativeTrackDescriptions('audio', api.audioGetTrackDescription, api.audioGetTrack),
      ...this.readNativeTrackDescriptions('subtitle', api.subtitleGetTrackDescription, api.subtitleGetTrack),
    ];
    if (tracks.length === 0 && !this.state.tracks) return;
    const previous = this.state.tracks;
    if (previous?.length === tracks.length && tracks.every((track, index) => {
      const other = previous[index];
      return track.type === other.type && track.id === other.id
        && track.title === other.title && track.selected === other.selected;
    })) return;
    this.emit({ tracks });
  }

  private replayFrom(position: number, paused: boolean): boolean {
    const player = this.player;
    if (!player || this.stopped) return false;
    const api = this.runtime.api;
    this.stopPolling();
    this.observePlayer(null);
    this.player = null;
    this.clearOpeningResume();
    this.queuedSeek = position;
    this.pendingSeek = null;
    this.requestedPaused = paused;
    this.lastPauseCommand = null;
    this.inputSettingsPending = true;
    this.beginPlayerOperation(async () => {
      await this.nativePlayerTeardown(api.playerStop, player);
      if (this.stopped) {
        await this.nativePlayerTeardown(api.playerRelease, player);
        return;
      }
      this.player = player;
      this.observePlayer(player);
      this.nativeRearmUntil = Date.now() + 5_000;
      if (Number(api.playerPlay(player)) < 0) throw new Error('LibVLC could not resume this video.');
      this.ended = false;
      this.resumeFastPolling();
    });
    this.emit({ status: 'loading', paused, position });
    return true;
  }

  private setPollInterval(intervalMs: number): void {
    if (this.stopped || (this.timer && this.pollIntervalMs === intervalMs)) return;
    this.stopPolling();
    this.pollIntervalMs = intervalMs;
    this.timer = setInterval(() => this.poll(), intervalMs);
    this.timer.unref();
  }

  private stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private resumeFastPolling(intervalMs = 16): void {
    if (!this.player) return;
    this.fastPollUntil = Date.now() + 750;
    this.setPollInterval(intervalMs);
  }

  private seekTo(seconds: number): void {
    const targetMs = Math.round(seconds * 1_000);
    this.runtime.api.playerSetTime(this.player, targetMs);
    // set_time queues a seek. A poll can still see the old clock for a few
    // frames, especially on long GOPs. Do not acknowledge that old timestamp.
    this.pendingSeek = { targetMs, startedAt: Date.now(), retried: false };
    // A paused jump often settles before one normal tick. Look for the
    // acknowledgement early, keeping previews at the usual playback cadence.
    this.resumeFastPolling(this.previewing ? 16 : VLC_SEEK_POLL_MS);
  }

  private poll(): void {
    if (this.stopped || this.ended || !this.player) return;
    const startedAt = Date.now();
    try {
      const api = this.runtime.api;
      const nativeState = Number(api.playerGetState(this.player));
      const status = nativeStateStatus(nativeState);
      this.pausedSince = nativeState === 4 ? this.pausedSince ?? startedAt : undefined;
      this.loadingSince = status === 'loading' ? this.loadingSince ?? startedAt : undefined;
      const prolongedLoad = this.loadingSince !== undefined && startedAt - this.loadingSince >= VLC_SEEK_TIMEOUT_MS;
      const flags = this.eventHandle ? this.runtime.events?.read(this.eventHandle) ?? 0 : 0;
      if (flags & TRACKS_CHANGED) this.tracksDirty = true;
      if ((flags & LENGTH_CHANGED) || (status === 'ready' && this.state.status !== 'ready')) this.nextDurationRead = 0;
      // VLC 3 can report Playing while the input is rebuffering.
      const fillingCache = nativeState === 3 && Boolean(flags & BUFFERING);
      this.diagnostics.state(fillingCache ? 2 : nativeState);
      if (!this.cacheAdjusted && this.diagnostics.buffering) {
        this.cache.noteStall();
        this.cacheAdjusted = true;
      }
      if (status === 'closed' && startedAt < this.nativeRearmUntil) {
        // Do not spin at the 3 ms seek cadence while a decoder is reopening.
        this.setPollInterval(48);
        return;
      }
      if (status === 'ended') {
        if (this.queuedSeek !== null) {
          this.replayFrom(this.queuedSeek, this.requestedPaused);
          return;
        }
        this.diagnostics.acknowledgeSeek();
        this.ended = true;
        if (!this.previewing) this.requestedPaused = true;
        this.lastPauseCommand = true;
        this.pauseAcknowledgementDeadline = 0;
        // EOF is a reusable player state, not session termination.
        this.emit({
          status: 'ended', paused: true, position: this.state.duration || this.state.position,
          seekId: this.requestedSeekId,
        });
        this.stopPolling();
        return;
      }
      const now = Date.now();
      if (this.pollIntervalMs === VLC_SEEK_POLL_MS && (status !== 'ready'
        || this.requestedPaused !== (nativeState === 4)
        || (this.pendingSeek && now - this.pendingSeek.startedAt >= VLC_SEEK_POLL_WINDOW_MS))) {
        this.setPollInterval(16);
      }
      if (status === 'ready' && this.inputSettingsPending) {
        // VLC resets both delays on input creation. Set them after opening,
        // including replay and output recreation, when there is a live input.
        this.inputSettingsPending = false;
        if (this.audioDelaySeconds) api.audioSetDelay?.(this.player, Math.round(this.audioDelaySeconds * 1_000_000));
        if (this.subtitleDelaySeconds) api.subtitleSetDelay?.(this.player, Math.round(this.subtitleDelaySeconds * 1_000_000));
      }
      if (status === 'ready' && this.openingResume) {
        const resume = this.openingResume;
        if (this.queuedSeek === resume.seconds && !this.requestedPaused && this.requestedSeekId === undefined) {
          // VLC 3 can output the right frames while get_time still returns 0
          // until its first clock sample (~250 ms). Don't flush it or publish 0.
          const clock = Number(api.playerGetTime(this.player));
          resume.deadline ??= now + 500;
          if (clock <= 0 && now < resume.deadline) {
            this.emit({ status, paused: false }, nativeState);
            return;
          }
          const offset = clock - resume.seconds * 1_000;
          if (clock > 0 && offset >= -60 && offset <= 500 * (this.state.speed ?? 1) + 90) this.queuedSeek = null;
        }
        this.clearOpeningResume();
      }
      if (status === 'ready' && this.queuedSeek !== null) {
        // Pausing immediately after set_time can discard the seek in VLC 3.
        // Settle the pause on the new input first, then decode the target.
        if (this.requestedPaused !== (nativeState === 4)) {
          if (!this.pauseAcknowledgementDeadline || this.lastPauseCommand !== this.requestedPaused) {
            api.playerSetPause(this.player, this.requestedPaused ? 1 : 0);
            this.lastPauseCommand = this.requestedPaused;
            this.pauseAcknowledgementDeadline = now + 750;
            return;
          }
          if (now < this.pauseAcknowledgementDeadline) return;
        }
        this.seekTo(this.queuedSeek);
        this.queuedSeek = null;
        return;
      }
      if (now >= this.nextDurationRead) {
        this.durationMs = Number(api.playerGetLength(this.player));
        // An event-equipped player can invalidate a known length immediately.
        // Other runtimes need extra samples while discovering a new input.
        const discoveryMs = Math.max(this.nativeTrackDiscoveryDeadline, this.nativeRearmUntil) - now;
        const refreshMs = this.durationMs <= 0 ? 1000 : this.eventHandle ? 30_000 : 5_000;
        // A loading input with no metadata should not cause a duration
        // query every 16 ms. The ready transition invalidates this deadline.
        const discovering = !this.eventHandle && discoveryMs > 0 && status === 'ready';
        this.nextDurationRead = now + (discovering ? (discoveryMs > 4_000 ? 0 : 500) : refreshMs);
      }
      const durationMs = this.durationMs;
      const positionMs = Number(api.playerGetTime(this.player));
      if (status === 'ready') {
        if (now >= this.nextTrackRetryAt && (this.pendingRearmTrackSelection || !this.initialAudioSelectionApplied)) {
          this.nextTrackRetryAt = now + 250;
          this.applyPendingRearmTrackSelection();
          this.applyInitialAudioSelection();
        }
        this.syncOffscreenVideo(now);
        this.refreshNativeTracks();
      }
      const seek = this.pendingSeek;
      if (seek && status === 'loading') {
        // Expose a sustained buffer wait without acknowledging the old clock.
        if (now - seek.startedAt >= VLC_SEEK_TIMEOUT_MS) this.emit({ status }, nativeState);
        if (prolongedLoad) this.setPollInterval(96);
        return;
      }
      // Allow for playback since set_time without accepting a stale clock
      // hundreds of milliseconds behind a small forward jump.
      if (seek && status === 'ready') {
        const elapsed = now - seek.startedAt;
        const aheadMs = nativeState === 4 ? 60 : 90 + elapsed * (this.state.speed ?? 1);
        const delta = positionMs - seek.targetMs;
        const staleClock = positionMs < 0 || delta < -60 || delta > aheadMs;
        if (staleClock && fillingCache && elapsed >= VLC_SEEK_TIMEOUT_MS && elapsed < 3_000) {
          // Avoid confirming a stale pre-seek timestamp during a network
          // refill. Limit the wait for servers that never report a full cache.
          this.emit({ status: 'loading' }, nativeState);
          this.setPollInterval(96);
          return;
        }
        if (elapsed < VLC_SEEK_TIMEOUT_MS && staleClock) {
          // VLC can drop a paused seek while flushing. Retry the final target
          // once, and never spin on an imprecise or unseekable source.
          if (!this.previewing && nativeState === 4 && !seek.retried && elapsed >= 64) {
            seek.retried = true;
            api.playerSetTime(this.player, seek.targetMs);
          }
          return;
        }
      }
      const nativePaused = nativeState === 4;
      if (seek && status === 'ready') this.diagnostics.acknowledgeSeek();
      if (nativePaused === this.requestedPaused || now >= this.pauseAcknowledgementDeadline) {
        this.pauseAcknowledgementDeadline = 0;
      }
      this.emit({
        status,
        duration: durationMs > 0 ? durationMs / 1_000 : undefined,
        position: !this.openingResume && positionMs >= 0 ? positionMs / 1_000 : undefined,
        ...(seek && this.requestedSeekId !== undefined ? { seekId: this.requestedSeekId } : {}),
        // set_pause is asynchronous inside VLC. Do not undo the acknowledged
        // button state with a poll from before the decoder applied the command.
        paused: Date.now() < this.pauseAcknowledgementDeadline ? this.requestedPaused : nativePaused,
      }, nativeState, seek !== null);
      this.pendingSeek = null;
      // The renderer handles subtitle boundaries between clock samples.
      const settled = status === 'ready' && !this.openingResume && this.pauseAcknowledgementDeadline === 0
        && nativePaused === this.state.paused && now >= this.fastPollUntil;
      const remaining = durationMs > 0 && positionMs >= 0 ? durationMs - positionMs : -1;
      this.setPollInterval(settled
        ? pollCadence(nativePaused, Boolean(this.eventHandle), remaining, this.state.speed ?? 1, now - (this.pausedSince ?? now))
        : prolongedLoad ? 96 : 16);
      if (status === 'closed') {
        this.finish('closed');
      } else if (status === 'error') {
        this.finish('error', 'LibVLC reported a playback error.');
      }
    } catch (error) {
      this.finish('error', error instanceof Error ? error.message : 'LibVLC playback failed.');
    } finally {
      const elapsed = Date.now() - startedAt;
      if (elapsed >= 100) recordPlaybackDiagnostic('vlc.slow.poll', elapsed);
    }
  }

  command(command: LibVlcCommand): boolean {
    if (this.stopped) return false;
    if (command.type === 'seek') {
      this.previewing = command.preview === true;
      this.diagnostics.seek();
      this.requestedSeekId = command.seekId;
      // Resume rewind only applies to an ordinary pause. A manual seek is
      // already an explicit choice of where playback should continue.
      this.resumeRewindPending = false;
    }
    if (!this.player) {
      if (this.queuedSeek === null) return false;
      if (command.type === 'seek') {
        this.queuedSeek = Math.max(0, finite(command.position, 0));
      } else if (command.type === 'set-paused') {
        this.requestedPaused = command.paused;
        this.emit({ paused: command.paused });
      } else return false;
      if (command.type === 'seek' || (command.type === 'set-paused' && !command.paused)) this.resumeFastPolling();
      return true;
    }
    const startedAt = Date.now();
    recordPlaybackDiagnostic('vlc.command', command.type);
    try {
      const api = this.runtime.api;
      switch (command.type) {
        case 'set-paused': {
          const rewind = this.resumeRewindPending ? normalizeResumeRewind(command.rewindSeconds, 0) : 0;
          if (!command.paused) this.resumeRewindPending = false;
          if (!command.paused && (this.ended || Number(api.playerGetState(this.player)) === 6)) {
            return this.replayFrom(0, false);
          }
          if (this.queuedSeek !== null) {
            this.requestedPaused = command.paused;
            if (!command.paused) this.resumeFastPolling();
            this.emit({ paused: command.paused });
            return true;
          }
          if (this.lastPauseCommand === command.paused
            && (Date.now() < this.pauseAcknowledgementDeadline
              || (Number(api.playerGetState(this.player)) === 4) === command.paused)) return true;
          if (!command.paused && this.requestedPaused && rewind > 0
            && Number(api.playerGetLength(this.player)) > 0) {
            const position = Number(api.playerGetTime(this.player)) / 1000;
            if (Number.isFinite(position) && position > 0) {
              try { this.seekTo(resumeRewindTarget(position, rewind)); }
              catch (error) { console.warn('[playback] Resume rewind unavailable:', error); }
            }
          }
          api.playerSetPause(this.player, command.paused ? 1 : 0);
          if (command.paused) this.resumeRewindPending = this.pendingSeek === null;
          this.lastPauseCommand = command.paused;
          this.requestedPaused = command.paused;
          this.pauseAcknowledgementDeadline = Date.now() + 750;
          if (!command.paused) this.resumeFastPolling();
          else this.setPollInterval(16);
          this.emit({ paused: command.paused });
          return true;
        }
        case 'seek': {
          const position = Math.max(0, finite(command.position, 0));
          const nativeState = Number(api.playerGetState(this.player));
          if (this.ended || nativeState === 6) return this.replayFrom(position, this.requestedPaused);
          // Coalesce a burst of slider updates to the latest target. Back-to-back
          // set_time calls can leave a paused input on the first position.
          if (this.pendingSeek || this.queuedSeek !== null || (this.inputSettingsPending && nativeState < 3)) {
            this.queuedSeek = position;
            // A final jump replaces the preview on the next tick. Don't wait
            // a full playback interval once the input and pause state agree.
            const settled = (nativeState === 3 || nativeState === 4) && this.requestedPaused === (nativeState === 4);
            this.resumeFastPolling(!this.previewing && settled ? VLC_SEEK_POLL_MS : 16);
            return true;
          }
          this.seekTo(position);
          return true;
        }
        case 'set-volume': {
          const volume = clamp(finite(command.volume, 1), 0, 1);
          const applied = Number(api.audioSetVolume(this.player, Math.round(volume * 100))) >= 0;
          if (applied) this.emit({ volume });
          return applied;
        }
        case 'set-muted':
          api.audioSetMute(this.player, command.muted ? 1 : 0);
          this.emit({ muted: command.muted });
          return true;
        case 'step-frame': {
          if (command.direction < 0 || !api.nextFrame) return false;
          this.requestedPaused = true;
          this.lastPauseCommand = true;
          this.resumeRewindPending = false;
          api.playerSetPause(this.player, 1);
          api.nextFrame(this.player);
          this.emit({ paused: true });
          this.resumeFastPolling();
          return true;
        }
        case 'voice': {
          if (!api.applyEqualizer) return false;
          if (!command.enabled) return Number(api.applyEqualizer(this.player, null)) === 0;
          if (!api.createEqualizer || !api.releaseEqualizer || !api.equalizerBand) return false;
          const eq = api.createEqualizer();
          if (!eq) return false;
          try {
            // Reduce competing bass and treble instead of adding gain to the mix.
            const gains = [-5, -4, -3, -2, 0, 0, -1, -2, -3, -4];
            for (const [index, gain] of gains.entries()) {
              if (Number(api.equalizerBand(eq, gain, index)) !== 0) return false;
            }
            return Number(api.applyEqualizer(this.player, eq)) === 0;
          } finally { api.releaseEqualizer(eq); }
        }
        case 'set-speed': {
          const speed = clamp(finite(command.speed, 1), 0.25, 3);
          const applied = Number(api.playerSetRate(this.player, speed)) >= 0;
          if (applied && speed !== this.state.speed) {
            this.resumeFastPolling();
            this.emit({ speed });
          }
          return applied;
        }
        case 'set-video-track': {
          this.suspendedVideoTrackId = null;
          const applied = api.videoSetTrack ? Number(api.videoSetTrack(this.player, command.trackId ?? -1)) >= 0 : false;
          if (applied) this.refreshNativeTracks(true);
          return applied;
        }
        case 'set-audio-track': {
          if (!api.audioSetTrack) return false;
          const applied = Number(api.audioSetTrack(this.player, command.trackId ?? -1)) >= 0;
          if (applied) {
            this.preferredAudioTrackId = command.trackId;
            this.initialAudioSelectionApplied = true;
            this.initialAudioSelectionAttempts = 0;
            this.refreshNativeTracks(true);
          }
          return applied;
        }
        case 'set-subtitle-track': {
          const trackId = command.trackId ?? -1;
          // LibVLC refuses to turn subtitles off when none are showing, for
          // example on a file with no embedded tracks. Off is already true then.
          if (trackId === -1 && api.subtitleGetTrack && Number(api.subtitleGetTrack(this.player)) === -1) return true;
          const applied = api.subtitleSetTrack ? Number(api.subtitleSetTrack(this.player, trackId)) >= 0 : false;
          if (applied) this.refreshNativeTracks(true);
          return applied;
        }
        case 'set-subtitle-delay': {
          if (!api.subtitleSetDelay) return false;
          const applied = Number(api.subtitleSetDelay(this.player, Math.round(command.seconds * 1_000_000))) >= 0;
          if (applied) this.subtitleDelaySeconds = command.seconds;
          return applied;
        }
        case 'set-audio-delay': {
          if (!api.audioSetDelay) return false;
          const applied = Number(api.audioSetDelay(this.player, Math.round(command.seconds * 1_000_000))) >= 0;
          if (applied) this.audioDelaySeconds = command.seconds;
          return applied;
        }
        case 'set-video-aspect': {
          if (!api.videoSetAspectRatio) return false;
          api.videoSetAspectRatio(this.player, command.aspect);
          this.videoAspect = command.aspect;
          return true;
        }
        case 'set-video-crop': {
          if (!api.videoSetCropGeometry) return false;
          api.videoSetCropGeometry(this.player, command.crop);
          this.videoCrop = command.crop;
          return true;
        }
        case 'set-video-rotation': return command.degrees === 0;
        default: return false;
      }
    } catch {
      return false;
    } finally {
      const elapsed = Date.now() - startedAt;
      if (elapsed >= 100) recordPlaybackDiagnostic(`vlc.slow.${command.type}`, elapsed);
    }
  }

  stop(): boolean {
    if (this.stopped) return false;
    this.finish();
    return true;
  }

  private async releaseInstance(): Promise<void> {
    if (!this.instance) return;
    if (this.ownsInstance) await callLibVlcAsync(this.runtime.api.releaseInstance, this.instance);
    else returnWarmLibVlcInstance(this.instance);
  }

  private release(): void {
    this.observePlayer(null);
    this.diagnostics.stop();
    const player = this.player;
    this.player = null;
    const pending = this.playerOperation;
    void trackLibVlcTeardown(async () => {
      // A failed replay or re-arm ends the session with this release. Its
      // rejection was already reported. Clean up unless LibVLC itself failed
      // to stop or release a player, which may still hold the drawable.
      await pending?.catch(() => undefined);
      if (this.nativePlayerTeardownFailed) return;
      if (player) await this.stopAndReleasePlayer(player);
      // At this point the player has stopped and released its drawable.
      // Later descriptor or instance failures must not leak the native view.
      try {
        if (this.media) await callLibVlcAsync(this.runtime.api.mediaRelease, this.media);
      } finally {
        try {
          await this.releaseInstance();
        } finally {
          this.destroyNativeView();
        }
      }
    });
  }

  private destroyNativeView(): void {
    const nativeViewHost = this.nativeViewHost;
    this.nativeViewHost = null;
    const heldFor = this.surfaceHeldUntil - Date.now();
    if (heldFor > 0) setTimeout(() => nativeViewHost?.destroy(), heldFor);
    else nativeViewHost?.destroy();
  }

  private clearWindowListeners(): void {
    this.cancelPendingBounds();
    for (const removeListener of this.windowListeners.splice(0)) removeListener();
    if (this.nativeSyncTimer) clearTimeout(this.nativeSyncTimer);
    this.nativeSyncTimer = null;
    this.nativeSyncForceRebind = false;
    this.nativeSyncRetryCount = 0;
  }

  private finish(finalStatus?: 'ended' | 'error' | 'closed', error?: string): void {
    if (this.stopped) return;
    this.stopped = true;
    releaseNativePlaybackDisplaySleep(this.id);
    this.stopPolling();
    this.clearWindowListeners();
    // A replacement player can start while VLC is stopping on a worker.
    // Hide the outgoing surface and retain it until the worker is done.
    const outgoingViewHost = this.nativeViewHost;
    const hideOutgoingSurface = () => {
      try {
        if (!this.ownerWindow.isDestroyed()) outgoingViewHost?.setVisible(false);
      } catch { /* the window may already be closing */ }
    };
    if (process.platform === 'darwin') {
      // The renderer is still transparent and needs a frame or two to repaint.
      // Hiding first leaves nothing behind it, so the desktop flashes through.
      this.surfaceHeldUntil = Date.now() + SURFACE_HOLD_AFTER_STOP_MS;
      setTimeout(hideOutgoingSurface, SURFACE_HOLD_AFTER_STOP_MS);
    } else {
      hideOutgoingSurface();
    }
    this.release();
    this.onTerminated(this);
    try {
      this.emit({
        status: finalStatus || (this.ended ? 'ended' : 'closed'),
        paused: true,
        ...(error ? { error } : {}),
      });
    } catch { /* the owner may already be destroyed */ }
  }
}

export function startLibVlcPlayback(
  owner: WebContents,
  filePath: string,
  options: LibVlcStartOptions = {},
  sourcePolicy: { allowRemoteHttps?: boolean; addonRelay?: boolean; onDispose?: () => void } = {},
): { ok: boolean; sessionId?: string; surface?: LibVlcSurface; error?: string } {
  if (shutdown) return { ok: false, surface: 'unavailable', error: 'LibVLC is shutting down.' };
  if (!libVlcConfiguredEnabled() || libVlcKillSwitchEnabled() || !libVlcCompositionGateEnabled()) return { ok: false, surface: 'unavailable', error: disabledReason() };
  const isRemoteHttps = /^https:\/\//i.test(filePath);
  const isLocalRelay = sourcePolicy.addonRelay === true && isAddonRelayUrl(filePath);
  if ((/^[a-z][a-z0-9+.-]*:\/\//i.test(filePath) && !(isLocalRelay || (isRemoteHttps && sourcePolicy.allowRemoteHttps))) || /^\\\\/.test(filePath)) {
    return { ok: false, surface: 'unavailable', error: 'LibVLC only accepts an authorized local file.' };
  }
  const cached = cachedRuntime();
  const ownerWindow = BrowserWindow.fromWebContents(owner);
  if (!cached.runtime) return { ok: false, surface: 'unavailable', error: cached.warning || 'LibVLC is unavailable.' };
  if (!ownerWindow || ownerWindow.isDestroyed()) return { ok: false, surface: 'unavailable', error: 'The LoomTV window is unavailable.' };
  try {
    currentSession?.stop();
    const session = new LibVlcPlaybackSession(cached.runtime, owner, ownerWindow, filePath, options, (terminated) => {
      if (currentSession === terminated) currentSession = null;
      sourcePolicy.onDispose?.();
    });
    currentSession = session;
    return { ok: true, sessionId: session.id, surface: 'composited-window' };
  } catch (error) {
    return { ok: false, surface: 'unavailable', error: error instanceof Error ? error.message : 'LibVLC could not start local playback.' };
  }
}

export function commandLibVlcPlayback(sessionId: string, command: LibVlcCommand): boolean {
  return currentSession?.id === sessionId ? currentSession.command(command) : false;
}

export function syncLibVlcPlaybackSurface(owner: WebContents): boolean {
  return currentSession?.syncSurface(owner) ?? false;
}

export function setLibVlcPlaybackViewport(owner: WebContents, viewport: PlaybackViewport): boolean {
  return currentSession?.setViewport(owner, viewport) ?? false;
}

export function setLibVlcPlaybackFullscreenTransition(
  owner: WebContents,
  transitioning: boolean,
  waitForFinalViewport = true,
): boolean {
  return currentSession?.setFullscreenTransition(owner, transitioning, waitForFinalViewport) ?? false;
}

export function stopLibVlcPlayback(sessionId?: string): boolean {
  if (!currentSession || (sessionId && currentSession.id !== sessionId)) return false;
  const stopped = currentSession.stop();
  currentSession = null;
  return stopped;
}

export function stopAllLibVlcPlayback(timeoutMs = 4_000): Promise<void> {
  if (shutdown) return shutdown;
  cancelLibVlcStartupWarmup();
  stopLibVlcPlayback();
  invalidateLibVlcRuntimeCache();
  const deadline = Date.now() + timeoutMs;
  shutdown = (async () => {
    if (await waitForLibVlcTeardowns(timeoutMs)) {
      // Sessions borrow the warm instance. Never drop its reference while a
      // worker is still closing a player, even when quit's deadline expires.
      void releaseWarmLibVlcRuntime();
      if (await waitForLibVlcTeardowns(Math.max(0, deadline - Date.now()))) return;
    }
    console.warn('[libvlc] shutdown timed out waiting for native teardown.');
  })();
  return shutdown;
}
