import { app, BrowserWindow } from 'electron';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LIBVLC_INSTANCE_ARGUMENTS } from './libvlcRuntimeConfig.ts';
import { recordPlaybackDiagnostic } from './playbackDiagnostics.ts';
import { callLibVlcAsync, trackLibVlcTeardown } from './libvlcTeardown.ts';

/**
 * Reuse a LibVLC instance between playback sessions.
 *
 * LibVLC discovers and loads its plugin bank inside libvlc_new(). Doing that
 * after the user clicks Play puts module discovery directly on the
 * click-to-first-frame path. Keep the instance available between nearby
 * playback sessions and release it after an idle window.
 */

type NativeValue = string | number | bigint | boolean | null | undefined
  | Record<string, unknown>
  | readonly (string | null)[];
type DynamicFunction = {
  (...args: NativeValue[]): NativeValue;
  async: (...args: [...NativeValue[], (error: Error | null, result: NativeValue) => void]) => void;
};
type KoffiLibrary = {
  func: (name: string, returnType: string, argumentTypes: readonly string[]) => DynamicFunction;
};
type KoffiRuntime = {
  load: (libraryPath: string) => KoffiLibrary;
};
export type SharedLibVlcInstance = bigint | number;
type NativeHandle = SharedLibVlcInstance | null;

type WarmRuntime = {
  instance: SharedLibVlcInstance;
  borrowers: number;
  release: DynamicFunction;
  libraries: KoffiLibrary[];
  libraryPath: string;
};

const require = createRequire(__filename);
let warmRuntime: WarmRuntime | null = null;
let warmupStarted = false;
let warmRelease: Promise<void> | null = null;
let warmExpiryTimer: ReturnType<typeof setTimeout> | null = null;
let cancelStartupWarmup: (() => void) | null = null;
const failedWarmReleases = new Set<WarmRuntime>();

function truthy(value: unknown): boolean {
  return ['1', 'true', 'yes', 'on'].includes(String(value || '').trim().toLowerCase());
}

function explicitBoolean(value: unknown): boolean | undefined {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized) return undefined;
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return undefined;
}

function enabled(): boolean {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return false;
  if (truthy(process.env.LOOMTV_DISABLE_EXPERIMENTAL_LIBVLC)) return false;
  if (truthy(process.env.LOOMTV_DISABLE_LIBVLC)) return false;
  if (explicitBoolean(process.env.LOOMTV_LIBVLC_COMPOSITED_SURFACE) === false) return false;
  const configured = explicitBoolean(process.env.LOOMTV_EXPERIMENTAL_LIBVLC);
  const legacyConfigured = explicitBoolean(process.env.LOOMTV_ENABLE_LIBVLC);
  return configured ?? legacyConfigured ?? true;
}

function nativeHandle(value: NativeValue): NativeHandle {
  return typeof value === 'bigint' || typeof value === 'number' ? value : null;
}

function libraryFileName(): string {
  return process.platform === 'win32' ? 'libvlc.dll' : 'libvlc.dylib';
}

function architectureVariants(): string[] {
  if (process.arch === 'arm64') return ['arm64', 'aarch64'];
  if (process.arch === 'x64') return ['x64', 'amd64'];
  if (process.arch === 'ia32') return ['ia32', 'x86'];
  if (process.arch === 'arm') return ['arm', 'armv7'];
  return [process.arch];
}

function platformVariants(): string[] {
  return process.platform === 'darwin'
    ? ['darwin', 'mac', 'macos']
    : ['win32', 'win', 'windows'];
}

function resourceRoots(): string[] {
  const roots: string[] = [];
  if (typeof process.resourcesPath === 'string' && process.resourcesPath.trim()) {
    roots.push(path.join(process.resourcesPath, 'libvlc'));
  }
  if ((process as NodeJS.Process & { defaultApp?: boolean }).defaultApp) {
    roots.push(path.resolve(__dirname, '../../resources/libvlc'));
  }
  return [...new Set(roots)];
}

function bundledCandidates(): string[] {
  const fileName = libraryFileName();
  const layoutRoots: string[] = [];
  for (const root of resourceRoots()) {
    for (const platform of platformVariants()) {
      for (const architecture of architectureVariants()) {
        layoutRoots.push(path.join(root, platform, architecture));
      }
      layoutRoots.push(path.join(root, platform));
    }
    for (const architecture of architectureVariants()) layoutRoots.push(path.join(root, architecture));
    layoutRoots.push(root);
  }

  return layoutRoots.flatMap((root) => [
    path.join(root, fileName),
    path.join(root, 'lib', fileName),
    path.join(root, 'Frameworks', fileName),
    path.join(root, 'MacOS', fileName),
    path.join(root, 'MacOS', 'lib', fileName),
    path.join(root, 'Contents', 'Frameworks', fileName),
    path.join(root, 'Contents', 'MacOS', fileName),
    path.join(root, 'Contents', 'MacOS', 'lib', fileName),
    path.join(root, 'VLC.app', 'Contents', 'Frameworks', fileName),
    path.join(root, 'VLC.app', 'Contents', 'MacOS', fileName),
    path.join(root, 'VLC.app', 'Contents', 'MacOS', 'lib', fileName),
  ]);
}

function systemCandidates(): string[] {
  if (process.platform === 'darwin') {
    return [
      '/Applications/VLC.app/Contents/MacOS/lib/libvlc.dylib',
      '/Applications/VLC.app/Contents/Frameworks/libvlc.dylib',
      '/opt/homebrew/lib/libvlc.dylib',
      '/usr/local/lib/libvlc.dylib',
    ];
  }
  const programFiles = process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData = process.env.LOCALAPPDATA || '';
  return [
    path.join(programFiles, 'VideoLAN', 'VLC', 'libvlc.dll'),
    path.join(programFilesX86, 'VideoLAN', 'VLC', 'libvlc.dll'),
    ...(localAppData ? [path.join(localAppData, 'Programs', 'VideoLAN', 'VLC', 'libvlc.dll')] : []),
  ];
}

function configuredCandidate(): string[] {
  const configured = process.env.LOOMTV_LIBVLC_PATH?.trim();
  if (!configured) return [];
  try {
    return fs.statSync(configured).isDirectory()
      ? [path.join(configured, libraryFileName())]
      : [configured];
  } catch {
    return [configured];
  }
}

function* existingLibraryCandidates(): Iterable<string> {
  const candidates = [
    ...configuredCandidate(),
    ...bundledCandidates(),
    ...systemCandidates(),
  ];
  for (const candidate of new Set(candidates)) {
    try {
      if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) yield candidate;
    } catch {
      // An inaccessible path should not prevent other runtimes from loading.
    }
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

function normalizedLibraryPath(value: string): string {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

function sameLibraryPath(left: string, right: string): boolean {
  return left === right || normalizedLibraryPath(left) === normalizedLibraryPath(right);
}

function loadCandidate(koffi: KoffiRuntime, libraryPath: string): WarmRuntime | null {
  const libraries: KoffiLibrary[] = [];
  try {
    const corePath = path.join(
      path.dirname(libraryPath),
      process.platform === 'win32' ? 'libvlccore.dll' : 'libvlccore.dylib',
    );
    try {
      if (fs.statSync(corePath).isFile()) libraries.push(koffi.load(corePath));
    } catch {
      // System packages can provide their own loader path.
    }

    const library = koffi.load(libraryPath);
    libraries.push(library);
    const create = library.func('libvlc_new', 'void *', ['int', 'const char **']);
    // Koffi void .async callbacks crash Electron 43. Ignore the ABI-safe
    // integer result from the unused return register on arm64/x64.
    const release = library.func('libvlc_release', 'int', ['void *']);
    const previousPluginPath = process.env.VLC_PLUGIN_PATH;
    const pluginPath = pluginPathForLibrary(libraryPath);
    if (pluginPath) process.env.VLC_PLUGIN_PATH = pluginPath;
    try {
      const instance = nativeHandle(create(LIBVLC_INSTANCE_ARGUMENTS.length, LIBVLC_INSTANCE_ARGUMENTS));
      if (!instance) return null;
      return { instance, borrowers: 0, release, libraries, libraryPath };
    } finally {
      if (previousPluginPath === undefined) delete process.env.VLC_PLUGIN_PATH;
      else process.env.VLC_PLUGIN_PATH = previousPluginPath;
    }
  } catch {
    return null;
  }
}

function warmLibVlcRuntime(libraryPath?: string): boolean {
  if (warmRuntime) return true;
  if (warmupStarted || warmRelease || !enabled()) return false;
  warmupStarted = true;
  recordPlaybackDiagnostic('vlc.warmup.start');
  try {
    const koffi = require('koffi') as KoffiRuntime;
    for (const candidate of libraryPath ? [libraryPath] : existingLibraryCandidates()) {
      const loaded = loadCandidate(koffi, candidate);
      if (!loaded) continue;
      warmRuntime = loaded;
      recordPlaybackDiagnostic('vlc.warmup.ready');
      console.info(`[playback] LibVLC shared instance ready (${candidate})`);
      return true;
    }
  } catch {
    // The normal availability path reports a useful failure if playback is requested.
  }
  recordPlaybackDiagnostic('vlc.warmup.failed');
  return false;
}

/**
 * Borrow the shared LibVLC instance only when the playback runtime
 * resolved the same native library. A different configured runtime must never
 * receive a pointer created by another libvlc image.
 */
export function getWarmLibVlcInstance(libraryPath: string): SharedLibVlcInstance | null {
  cancelLibVlcStartupWarmup();
  if (!warmRuntime && !warmupStarted) warmLibVlcRuntime(libraryPath);
  if (!warmRuntime || !sameLibraryPath(warmRuntime.libraryPath, libraryPath)) return null;
  if (warmExpiryTimer) clearTimeout(warmExpiryTimer);
  warmExpiryTimer = null;
  warmRuntime.borrowers += 1;
  return warmRuntime.instance;
}

export function returnWarmLibVlcInstance(instance: SharedLibVlcInstance): void {
  if (!warmRuntime || warmRuntime.instance !== instance || warmRuntime.borrowers === 0) return;
  warmRuntime.borrowers -= 1;
  if (warmRuntime.borrowers === 0) scheduleWarmExpiry();
}

export function releaseWarmLibVlcRuntime(): Promise<void> {
  // A failed player teardown leaves its borrow outstanding to preserve the
  // instance and loaded libraries for the player that may still be running.
  if (warmRuntime && warmRuntime.borrowers > 0) return Promise.resolve();
  if (warmExpiryTimer) clearTimeout(warmExpiryTimer);
  warmExpiryTimer = null;
  const loaded = warmRuntime;
  warmRuntime = null;
  if (!loaded) return warmRelease ?? Promise.resolve();
  const pending = trackLibVlcTeardown(() => callLibVlcAsync(loaded.release, loaded.instance));
  warmRelease = pending;
  void pending.then(() => { warmRelease = null; }, () => {
    // Keep the native libraries loaded if the worker could not release the instance.
    failedWarmReleases.add(loaded);
    warmRelease = null;
  });
  return pending;
}

const WARMUP_DELAY_AFTER_SHOW_MS = 2_000;
const WARM_INSTANCE_IDLE_TIMEOUT_MS = 2 * 60_000;
const MIN_STARTUP_WARMUP_MEMORY_BYTES = 8 * 1024 ** 3;

// Pressure and the owner's manual memory trim may reclaim a warm instance
// immediately. A live player, including one still stopping, retains its lease.
export function trimIdleLibVlcRuntime(): void {
  if (!warmRuntime || warmRuntime.borrowers > 0) return;
  void releaseWarmLibVlcRuntime().then(() => { warmupStarted = false; }, () => undefined);
}

function scheduleWarmExpiry(): void {
  if (warmExpiryTimer) return;
  warmExpiryTimer = setTimeout(() => {
    warmExpiryTimer = null;
    trimIdleLibVlcRuntime();
  }, WARM_INSTANCE_IDLE_TIMEOUT_MS);
  warmExpiryTimer.unref?.();
}

export function cancelLibVlcStartupWarmup(): void {
  cancelStartupWarmup?.();
  cancelStartupWarmup = null;
}

function registerWarmup(): void {
  const electronApp = app as (typeof app | undefined);
  if (!electronApp || typeof electronApp.once !== 'function' || typeof electronApp.isReady !== 'function') return;
  if (!enabled() || os.totalmem() <= MIN_STARTUP_WARMUP_MEMORY_BYTES) return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const pendingWindows = new Map<BrowserWindow, () => void>();
  const visibleWindow = (electronApp.isReady()
    && typeof BrowserWindow?.getAllWindows === 'function'
    && BrowserWindow.getAllWindows().find((window) => window.isVisible())) || null;
  const scheduleWarmup = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (![...pendingWindows.keys()].some((window) => !window.isDestroyed() && window.isVisible())) return;
      cancelLibVlcStartupWarmup();
      if (warmLibVlcRuntime()) scheduleWarmExpiry();
    }, WARMUP_DELAY_AFTER_SHOW_MS);
    timer.unref?.();
  };
  const onWindowCreated = (_event: unknown, window: BrowserWindow) => {
    const onShow = () => scheduleWarmup();
    const remove = () => {
      window.removeListener('show', onShow);
      window.removeListener('closed', remove);
      pendingWindows.delete(window);
      if (pendingWindows.size === 0 && timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    pendingWindows.set(window, remove);
    window.on('show', onShow);
    window.once('closed', remove);
  };
  cancelStartupWarmup = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    electronApp.removeListener('browser-window-created', onWindowCreated);
    for (const remove of pendingWindows.values()) remove();
  };
  electronApp.on('browser-window-created', onWindowCreated);
  if (visibleWindow) {
    onWindowCreated(undefined, visibleWindow);
    scheduleWarmup();
  }
}

registerWarmup();
