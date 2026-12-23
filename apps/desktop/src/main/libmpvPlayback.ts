import { normalizeResumeRewind } from '../shared/resumeRewind.ts';
import { restoreOffscreenTrack } from './offscreenVideoRestore.ts';
import { BrowserWindow, type WebContents } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  MpvAvailability,
  MpvCommand,
  MpvPlaybackDiagnostics,
  MpvPlaybackState,
  MpvStartOptions,
} from '../shared/desktopProtocol.ts';
import type { PlaybackViewport } from '../shared/playbackProtocol.ts';
import { recordPlaybackDiagnostic } from './playbackDiagnostics.ts';
import { isScreenLocked } from './screenLock.ts';
import { finiteNumber, meetsMinimumMacOS, mpvColor, mpvFlag, normalizeMpvTracks } from './mpvPlaybackHelpers.ts';
import {
  createNativeViewHost,
  loadKoffi,
  type KoffiLibrary,
  type NativeViewHost,
} from './libvlcPlayback.ts';
import {
  releaseNativePlaybackDisplaySleep,
  syncNativePlaybackDisplaySleep,
} from './nativePlaybackPower.ts';

type NativePointer = bigint | number | null;
type NativeArgument = string | number | bigint | Buffer | null;
type NativeFunction = {
  (...args: NativeArgument[]): unknown;
  async: (...args: [...NativeArgument[], (error: Error | null, result: unknown) => void]) => void;
};
type BridgeApi = {
  library: KoffiLibrary;
  create: NativeFunction;
  attach: NativeFunction;
  setSubtitleBlur: NativeFunction;
  command: NativeFunction;
  pollInto: NativeFunction;
  destroy: NativeFunction;
};
type Runtime = {
  bridgePath: string;
  libraryPath: string;
  api: BridgeApi;
  // False once a bridge without set_property_async rejects the verb.
  asyncPropertySet?: boolean;
};
type NativeTeardown = {
  runtime: Runtime;
  engine: NativePointer;
  host: NativeViewHost | null;
};
type MpvMessage = {
  event?: string;
  name?: string;
  data?: unknown;
  error?: string;
  reason?: string;
  request_id?: number;
};
type PendingSeek = {
  requestId: number;
  seekId?: number;
  preview: boolean;
  target?: number;
  phase: 'queued' | 'accepted' | 'seeking' | 'reading-position';
  positionRequestId?: number;
  sampledPosition?: number | null;
  deadline: number;
  fastPollUntil: number;
  pollPositionSoon?: boolean;
};

const ACTIVE_POLL_MS = 16;
const PAUSED_POLL_MS = 125;
// Matches the LibVLC surface.
const SURFACE_HOLD_AFTER_STOP_MS = 200;
const SEEK_POLL_MS = 4;
const SEEK_POSITION_POLL_MS = 1;
const SEEK_FAST_POLL_WINDOW_MS = 80;
const SEEK_TIMEOUT_MS = 5000;
const SEEK_END_MARGIN_SECONDS = 1.25;
type MpvSeekMode = 'absolute+exact' | 'absolute+keyframes' | 'relative+exact';

let cachedRuntime: Runtime | null | undefined;
let cachedWarning = '';
const pendingNativeTeardowns = new Set<Promise<void>>();
const retainedFailedTeardowns = new Set<NativeTeardown>();
let shutdown: Promise<void> | null = null;

function scheduleNativeTeardown(runtime: Runtime, engine: NativePointer, host: NativeViewHost | null, heldUntil = 0): void {
  const teardown = { runtime, engine, host };
  // Stop all main-thread access before the worker can consume the handle.
  const pending = Promise.resolve().then(() => new Promise<void>((resolve, reject) => {
    if (!teardown.engine) {
      resolve();
      return;
    }
    teardown.runtime.api.destroy.async(teardown.engine, (error) => {
      if (error) reject(error);
      else resolve();
    });
  })).then(() => {
    // The worker first detaches the AppKit renderer, then shuts down mpv.
    // Keep both the bridge library and parent host alive until it completes.
    // A surface still held under the repainting renderer goes once that ends.
    const heldFor = heldUntil - Date.now();
    if (heldFor > 0) setTimeout(() => host?.destroy(), heldFor);
    else host?.destroy();
  }, (error) => {
    // An FFI error leaves handle ownership uncertain. Keep its library and
    // parent alive until process exit rather than freeing a view still in use.
    retainedFailedTeardowns.add(teardown);
    throw error;
  });
  pendingNativeTeardowns.add(pending);
  void pending.then(() => pendingNativeTeardowns.delete(pending), (error) => {
    pendingNativeTeardowns.delete(pending);
    console.warn('[playback] libmpv cleanup failed', error);
  });
}

function runtimeRoots(): string[] {
  const roots = typeof process.resourcesPath === 'string' && process.resourcesPath
    ? [path.join(process.resourcesPath, 'mpv', 'lib')]
    : [];
  if ((process as NodeJS.Process & { defaultApp?: boolean }).defaultApp) {
    roots.push(
      path.resolve(__dirname, '../../resources/mpv/lib'),
    );
  }
  return [...new Set(roots)];
}

function configuredPaths(): { bridgePath: string; libraryPath: string } | null {
  const configuredLibrary = process.env.LOOMTV_LIBMPV_PATH?.trim();
  const configuredBridge = process.env.LOOMTV_LIBMPV_BRIDGE_PATH?.trim();
  const libraryName = process.platform === 'darwin'
    ? 'libmpv.dylib'
    : process.platform === 'win32' ? 'mpv-2.dll' : 'libmpv.so';
  const bridgeName = process.platform === 'darwin'
    ? 'libloomtv_mpv_bridge.dylib'
    : process.platform === 'win32' ? 'loomtv_mpv_bridge.dll' : 'libloomtv_mpv_bridge.so';
  const candidates = [
    ...(configuredLibrary && configuredBridge
      ? [{ bridgePath: path.resolve(configuredBridge), libraryPath: path.resolve(configuredLibrary) }]
      : []),
    ...runtimeRoots().map((root) => ({
      bridgePath: path.join(root, bridgeName),
      libraryPath: path.join(root, libraryName),
    })),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate.bridgePath) && fs.existsSync(candidate.libraryPath)) || null;
}

// Must equal LOOM_MPV_BRIDGE_VERSION in native/libmpv/render-bridge/bridge.h.
export const LIBMPV_BRIDGE_VERSION = 3;

function bind(library: KoffiLibrary, name: string, result: string, args: string[]): NativeFunction {
  return library.func(name, result, args) as NativeFunction;
}

// bundle-libmpv.cjs records the oldest macOS its libraries support. Check it
// before loading so older systems fall back to HLS with a clear reason.
function bundledMinimumMacOS(libraryPath: string): string | null {
  try {
    const inventory: unknown = JSON.parse(fs.readFileSync(path.join(path.dirname(libraryPath), 'libmpv-inventory.json'), 'utf8'));
    const minimum = (inventory as { minimumMacOS?: unknown } | null)?.minimumMacOS;
    return typeof minimum === 'string' ? minimum : null;
  } catch {
    return null;
  }
}

function loadRuntime(force = false): Runtime | null {
  if (force) cachedRuntime = undefined;
  if (cachedRuntime !== undefined) return cachedRuntime;
  const paths = configuredPaths();
  if (!paths) {
    cachedWarning = 'The bundled libmpv library or native bridge is missing.';
    cachedRuntime = null;
    return null;
  }
  const minimumMacOS = bundledMinimumMacOS(paths.libraryPath);
  // getSystemVersion exists only in Electron; plain Node runs skip the check.
  const systemVersion = typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : null;
  if (process.platform === 'darwin' && systemVersion && !meetsMinimumMacOS(systemVersion, minimumMacOS)) {
    cachedWarning = `The bundled libmpv requires macOS ${minimumMacOS} or later.`;
    cachedRuntime = null;
    return null;
  }
  try {
    const koffi = loadKoffi();
    const library = koffi.load(paths.bridgePath);
    const version = bind(library, 'loom_mpv_bridge_version', 'uint32', []);
    const bridgeVersion = Number(version());
    if (bridgeVersion !== LIBMPV_BRIDGE_VERSION) {
      throw new Error(`The bundled libmpv bridge is version ${bridgeVersion}; this build requires version ${LIBMPV_BRIDGE_VERSION}.`);
    }
    cachedWarning = '';
    cachedRuntime = {
      ...paths,
      api: {
        library,
        create: bind(library, 'loom_mpv_create', 'void *', ['str', 'void *', 'size_t']),
        attach: bind(library, 'loom_mpv_attach', 'int', ['void *', 'void *', 'void *', 'size_t']),
        setSubtitleBlur: bind(library, 'loom_mpv_set_subtitle_blur', 'int', ['void *', 'str']),
        command: bind(library, 'loom_mpv_command', 'int', ['void *', 'uint64', 'str', 'void *', 'size_t']),
        pollInto: bind(library, 'loom_mpv_poll_into', 'int', ['void *', 'void *', 'size_t']),
        destroy: bind(library, 'loom_mpv_destroy', 'int', ['void *']),
      },
    };
    return cachedRuntime;
  } catch (error) {
    cachedWarning = error instanceof Error ? error.message : 'The libmpv bridge could not load.';
    cachedRuntime = null;
    return null;
  }
}

function errorText(buffer: Buffer, fallback: string): string {
  const end = buffer.indexOf(0);
  const value = buffer.subarray(0, end < 0 ? buffer.length : end).toString('utf8').trim();
  return value || fallback;
}

function disabled(): boolean {
  const value = process.env.LOOMTV_DISABLE_LIBMPV?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

export function libMpvAvailability(force = false): MpvAvailability {
  if (disabled()) return { available: false, surface: 'unavailable', reason: 'Native libmpv playback is disabled for this run.' };
  const runtime = loadRuntime(force);
  return runtime ? {
    available: true,
    surface: 'composited-window',
    libraryPath: runtime.libraryPath,
    runtimeSource: 'bundled',
    version: 'libmpv client API 2',
  } : {
    available: false,
    surface: 'unavailable',
    reason: cachedWarning || 'libmpv is unavailable.',
  };
}

export function libMpvRuntimeSummary(): string {
  if (disabled()) return '[playback] native libmpv disabled for this run';
  if (cachedRuntime === null) return `[playback] native libmpv unavailable — ${cachedWarning}`;
  if (cachedRuntime) return `[playback] native libmpv ready — ${cachedRuntime.libraryPath}`;
  // Startup logging must not dlopen mpv and all of its codec libraries on the
  // main thread. Availability and playback validate the bridge when needed.
  const paths = configuredPaths();
  return paths
    ? `[playback] native libmpv detected — ${paths.libraryPath}; loaded on demand`
    : '[playback] native libmpv unavailable — the bundled library or bridge is missing';
}

const PRESENTATION_COMMANDS: ReadonlySet<MpvCommand['type']> = new Set([
  'set-video-aspect', 'set-video-crop', 'set-video-rotation', 'set-subtitle-style',
]);

function commandList(command: Exclude<MpvCommand, { type: 'seek' }>): unknown[][] {
  switch (command.type) {
    case 'set-paused': return [['set_property', 'pause', command.paused]];
    case 'set-volume': return [['set_property', 'volume', Math.max(0, Math.min(1, command.volume)) * 100]];
    case 'set-muted': return [['set_property', 'mute', command.muted]];
    case 'step-frame': return [['set_property', 'pause', true], [command.direction === 1 ? 'frame-step' : 'frame-back-step']];
    case 'voice': {
      const filters = [
        ...(command.enabled ? ['lavfi=[equalizer=f=2400:t=q:w=1:g=4]'] : []),
        ...(command.normalize ? ['lavfi=[dynaudnorm=f=150:g=5:p=0.9]'] : []),
      ];
      return [['set_property', 'af', filters.join(',')]];
    }
    case 'set-speed': return [['set_property', 'speed', Math.max(0.25, Math.min(3, command.speed))]];
    case 'set-video-track': return [['set_property', 'vid', command.trackId ?? 'no']];
    case 'set-audio-track': return [['set_property', 'aid', command.trackId ?? 'no']];
    case 'set-subtitle-track': return [['set_property', 'sid', command.trackId ?? 'no']];
    case 'set-secondary-subtitle-track': return [['set_property', 'secondary-sid', command.trackId ?? 'no']];
    case 'set-subtitle-delay': return [['set_property', 'sub-delay', command.seconds]];
    case 'set-audio-delay': return [['set_property', 'audio-delay', command.seconds]];
    case 'set-video-aspect': return [['set_property', 'video-aspect-override', command.aspect ?? '-1']];
    // mpv clears the crop with an empty value; "no" is rejected.
    case 'set-video-crop': return [['set_property', 'video-crop', command.crop ?? '']];
    case 'set-video-rotation': return [['set_property', 'video-rotate', command.degrees]];
    case 'set-subtitle-style': {
      // Saved styles can hold CSS colors such as "transparent" or rgba().
      // Convert them, and leave out any mpv cannot represent rather than let
      // one rejected color end the whole playback session.
      const background = mpvColor(command.backgroundColor);
      const boxed = Boolean(background && background.slice(1, 3) !== '00');
      const colors = [
        ['sub-color', mpvColor(command.color)],
        ['sub-border-color', mpvColor(command.borderColor)],
        ['sub-back-color', background],
      ] as const;
      return [
        ['set_property', 'sub-font-size', command.fontSize],
        ['set_property', 'sub-bold', boxed ? 'yes' : 'no'],
        ['set_property', 'sub-border-style', boxed ? 'background-box' : 'outline-and-shadow'],
        ['set_property', 'sub-shadow-offset', boxed ? 6 : 0],
        ...colors.flatMap(([name, value]) => (value ? [['set_property', name, value]] : [])),
        ['set_property', 'sub-border-size', command.borderWidth],
        ['set_property', 'sub-pos', command.position],
      ];
    }
  }
}

class LibMpvSession {
  readonly id = crypto.randomUUID();
  private engine: NativePointer = null;
  private host: NativeViewHost | null = null;
  private timer: NodeJS.Timeout | null = null;
  private pollInterval = 0;
  private fastPollUntil = 0;
  private eventBuffer: Buffer | null = Buffer.allocUnsafe(2 * 1024 * 1024 + 1);
  private readonly commandError = Buffer.alloc(1024);
  private readonly onOwnerDestroyed = () => this.stop();
  private request = 0;
  private stopped = false;
  private pendingSeek: PendingSeek | null = null;
  private eofReached = false;
  private local4kCacheLimited = false;
  private state: MpvPlaybackState = { sessionId: this.id, status: 'starting' };
  private lastSentState: MpvPlaybackState | null = null;
  private pendingProperties: Partial<MpvPlaybackState> | null = null;
  private diagnostics: MpvPlaybackDiagnostics = {};
  private readonly subtitleSources: Map<string, 'sidecar' | 'opensubtitles'>;
  private afterLoad: unknown[][];
  private deferredStartSeconds = 0;
  private hasRestarted = false;
  private appliedSubtitleBlur = 'null';
  // Mute acts on the audio output, after mpv's ~200 ms buffer, so M is instant
  // both ways. The soft \`mute\` property is applied before that buffer, which
  // let a fifth of a second of sound play after M; it is used only until an
  // output exists. Both output controls are LoomTV's own, never system volume:
  // avfoundation implements ao-mute, and coreaudio only ao-volume on its
  // private audio unit.
  private desiredMuted = false;
  private resumeRewindPending = false;
  private softMuted = false;
  private lastOcclusionCheckAt = 0;
  private occludedSince = 0;
  private selectedVideoTrackId: number | null = null;
  private suspendedVideoTrackId: number | null = null;

  constructor(
    private readonly runtime: Runtime,
    private readonly owner: WebContents,
    private readonly ownerWindow: BrowserWindow,
    private readonly source: string,
    options: MpvStartOptions,
    private readonly onStopped: (session: LibMpvSession) => void,
    engine: NativePointer,
  ) {
    this.subtitleSources = new Map((options.subtitleFiles || []).map((file) => [path.resolve(file.path), file.source]));
    this.desiredMuted = options.muted === true;
    this.softMuted = this.desiredMuted;
    const initialProperties = [
      ['volume', Math.max(0, Math.min(1, options.volume ?? 1)) * 100],
      ['mute', options.muted === true],
      ['speed', Math.max(0.25, Math.min(3, options.speed ?? 1))],
      ...(options.audioLanguage ? [['alang', options.audioLanguage]] : []),
      ...(Number.isFinite(options.audioTrackId) ? [['aid', options.audioTrackId]] : []),
      ...(options.audioDelay !== undefined ? [['audio-delay', options.audioDelay]] : []),
      ...(options.subtitleDelay !== undefined ? [['sub-delay', options.subtitleDelay]] : []),
    ];
    this.afterLoad = [];
    try {
      const error = Buffer.alloc(1024);
      // createLibMpvEngine already built the core on a worker thread.
      this.engine = engine;
      if (!this.engine) throw new Error('libmpv could not create a playback core.');
      this.host = createNativeViewHost(loadKoffi(), ownerWindow);
      const attached = Number(runtime.api.attach(this.engine, this.host.drawable, error, error.length));
      if (attached < 0) throw new Error(errorText(error, 'The libmpv render surface could not attach.'));
      owner.once('destroyed', this.onOwnerDestroyed);
      // Apply the existing preferences before mpv chooses tracks and opens output.
      for (const [name, value] of initialProperties) {
        if (!this.trySend(['set_property', `options/${name}`, value])) this.afterLoad.push(['set_property', name, value]);
      }
      for (const file of options.subtitleFiles ?? []) this.afterLoad.push(['sub-add', file.path, 'auto']);
      if (options.subtitleStyle) this.afterLoad.push(...commandList({ type: 'set-subtitle-style', ...options.subtitleStyle }));
      // Start a local file at the resume point instead of decoding its opening
      // frames and then flushing the decoder for a second startup.
      const startSeconds = options.startSeconds ?? 0;
      if (startSeconds > 0 && !(path.isAbsolute(source)
        && this.trySend(['set_property', 'options/start', String(startSeconds)]))) {
        this.deferredStartSeconds = startSeconds;
      }
      this.setPollInterval(ACTIVE_POLL_MS);
      this.send(['loadfile', source, 'replace']);
      this.emit({ status: 'loading' });
    } catch (cause) {
      this.dispose();
      throw cause;
    }
  }

  private submit(command: unknown[]): number | null {
    if (this.stopped || !this.engine) return null;
    const error = this.commandError;
    error[0] = 0;
    const requestId = ++this.request;
    const result = Number(this.runtime.api.command(
      this.engine,
      requestId,
      JSON.stringify(command),
      error,
      error.length,
    ));
    if (result < 0) throw new Error(`libmpv ${String(command[0])} failed: ${errorText(error, 'command rejected')}`);
    return requestId;
  }

  private send(command: unknown[]): boolean {
    return this.submit(command) !== null;
  }

  /**
   * Pause without waiting for mpv's core thread. The synchronous property
   * set blocked Electron's main thread 30-50 ms per toggle. The UI already
   * shows the new state, and mpv reports the real one as a pause property
   * change. Bridges built before set_property_async keep the old call.
   */
  private sendPause(paused: boolean): boolean {
    if (this.runtime.asyncPropertySet !== false) {
      try {
        return this.send(['set_property_async', 'pause', paused]);
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('Unsupported playback command')) throw error;
        this.runtime.asyncPropertySet = false;
      }
    }
    return this.send(['set_property', 'pause', paused]);
  }

  private sendSeek(position: number, mode: MpvSeekMode, seekId?: number): boolean {
    const requestId = this.submit(['seek', position, mode]);
    if (requestId === null) return false;
    const now = Date.now();
    const preview = mode === 'absolute+keyframes';
    this.pendingSeek = {
      requestId, seekId, preview,
      target: mode === 'absolute+exact' ? position : undefined,
      phase: 'queued', deadline: now + SEEK_TIMEOUT_MS,
      fastPollUntil: preview ? now : now + SEEK_FAST_POLL_WINDOW_MS,
    };
    this.setPollInterval(this.nextPollInterval(now));
    return true;
  }

  private nextPollInterval(now: number): number {
    if (this.pendingSeek?.phase === 'reading-position' && this.pendingSeek.pollPositionSoon) return SEEK_POSITION_POLL_MS;
    if (this.pendingSeek && now < this.pendingSeek.fastPollUntil) return SEEK_POLL_MS;
    const idle = (this.state.status === 'ready' || this.state.status === 'ended') && this.state.paused
      && !this.pendingSeek && !this.diagnostics.buffering && now >= this.fastPollUntil;
    return idle ? PAUSED_POLL_MS : ACTIVE_POLL_MS;
  }

  private setPollInterval(ms: number): void {
    if (this.stopped || this.pollInterval === ms) return;
    if (this.timer) clearInterval(this.timer);
    this.pollInterval = ms;
    this.timer = setInterval(() => {
      // Check the already-submitted position read early once, then back off
      // to the normal seek cadence if libmpv has not replied.
      if (ms === SEEK_POSITION_POLL_MS && this.pendingSeek) this.pendingSeek.pollPositionSoon = false;
      this.poll();
      this.setPollInterval(this.nextPollInterval(Date.now()));
    }, ms);
    this.timer.unref?.();
  }

  private poll(): void {
    if (this.stopped || !this.engine || !this.eventBuffer) return;
    const output = this.eventBuffer;
    try {
      if (this.state.status === 'ready') this.syncOffscreenVideo(Date.now());
      const length = Number(this.runtime.api.pollInto(this.engine, output, output.length));
      if (length !== 0) {
        if (length < 0 || length > output.length - 1) throw new Error('libmpv returned an oversized event batch.');
        const messages = JSON.parse(output.subarray(0, length).toString('utf8')) as MpvMessage[];
        for (const message of messages) {
          if (this.stopped) break;
          if (message.event === 'property-change') this.pendingProperties ??= {};
          else if (message.event === 'start-file' || message.event === 'file-loaded'
            || message.event === 'end-file' || message.event === 'bridge-error') this.flushProperties();
          this.handle(message);
        }
      }
      const seek = this.pendingSeek;
      if (seek && (seek.sampledPosition !== undefined || Date.now() >= seek.deadline)) {
        this.finishSeek(seek.sampledPosition ?? undefined);
      }
      this.flushProperties();
    } catch (error) {
      this.pendingProperties = null;
      this.fail(error instanceof Error ? error.message : 'libmpv returned an invalid event.');
    }
  }

  private handle(message: MpvMessage): void {
    if (message.event === 'bridge-error') return this.fail(message.error || 'The libmpv renderer failed.');
    if (message.event === 'playback-restart') this.hasRestarted = true;
    const seek = this.pendingSeek;
    if (seek) {
      if (message.event === 'command-reply' && message.request_id === seek.requestId) {
        if (message.error) seek.sampledPosition = null;
        else seek.phase = 'accepted';
        return;
      }
      if (message.event === 'seek' && seek.phase !== 'queued') {
        // libmpv acknowledges the command before emitting its untagged seek event.
        seek.phase = 'seeking';
        seek.sampledPosition = undefined;
        return;
      }
      if (message.event === 'playback-restart' && seek.phase === 'seeking') {
        // time-pos can carry the requested target before any frame has landed.
        // Read it after playback-restart, even when it did not change.
        seek.phase = 'reading-position';
        if (!seek.preview) seek.fastPollUntil = Date.now() + SEEK_FAST_POLL_WINDOW_MS;
        try {
          seek.positionRequestId = this.submit(['get_seek_position']) ?? undefined;
          seek.pollPositionSoon = !seek.preview && seek.positionRequestId !== undefined;
        } catch {
          seek.sampledPosition = null;
        }
        return;
      }
      if (message.event === 'get-property-reply' && seek.positionRequestId !== undefined
        && message.request_id === seek.positionRequestId && seek.phase === 'reading-position') {
        seek.sampledPosition = finiteNumber(message.data) ?? null;
        return;
      }
    }
    if (message.event === 'file-loaded') {
      const commands = this.afterLoad.splice(0);
      // These are preferences layered on a file that already opened. One that
      // mpv rejects is logged and skipped, never a reason to abandon native
      // playback for the transcoded fallback.
      for (const command of commands) {
        try {
          this.send(command);
        } catch (error) {
          console.warn(`[playback] libmpv skipped ${String(command[1] ?? command[0])}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const startSeconds = this.deferredStartSeconds;
      this.deferredStartSeconds = 0;
      if (startSeconds > 0 && !this.pendingSeek) {
        try { this.sendSeek(startSeconds, 'absolute+exact'); }
        catch (error) { console.warn('[playback] libmpv skipped the initial seek', error); }
      }
      return;
    }
    if (message.event === 'playback-restart' && this.state.status === 'loading' && !seek) {
      this.emit({ status: 'ready', paused: this.state.paused ?? false });
      return;
    }
    if (message.event === 'start-file') {
      this.eofReached = false;
      this.hasRestarted = false;
      return this.emit({ status: 'loading' });
    }
    if (message.event === 'end-file') {
      if (message.reason === 'eof') {
        this.eofReached = true;
        const duration = this.state.duration;
        if (!seek) this.emit({ status: 'ended', paused: true });
        else if (seek.phase !== 'queued' && seek.target !== undefined && duration !== undefined
          && seek.target >= duration - SEEK_END_MARGIN_SECONDS) {
          // A terminal end-file can arrive without another playback restart.
          seek.sampledPosition = duration;
        }
      } else if (!['stop', 'quit', 'redirect'].includes(message.reason || '')) {
        this.fail(message.error || 'libmpv could not play this source.');
      }
      return;
    }
    if (message.event !== 'property-change' || !message.name) return;
    if (message.name === 'time-pos') {
      if (!seek) this.emit({ position: finiteNumber(message.data) });
    }
    else if (message.name === 'duration') this.emit({ duration: finiteNumber(message.data) });
    else if (message.name === 'pause') this.emit({ paused: mpvFlag(message.data) });
    else if (message.name === 'eof-reached') {
      if (message.data === null) return;
      this.eofReached = mpvFlag(message.data);
      if (this.eofReached && !seek && this.state.status === 'ready') this.emit({ status: 'ended', paused: true });
    }
    else if (message.name === 'volume') this.emit({ volume: finiteNumber(message.data) === undefined ? undefined : Number(message.data) / 100 });
    // The soft mute no longer carries the viewer's choice; report that choice.
    else if (message.name === 'mute') this.emit({ muted: this.desiredMuted });
    else if (message.name === 'current-ao') {
      // A new audio output starts at full volume: after an audio track change
      // or a device switch, carry the mute over to it.
      if (typeof message.data === 'string' && message.data && this.desiredMuted
        && this.muteOutput(true) && this.softMuted
        && this.trySend(['set_property', 'mute', false])) {
        this.softMuted = false;
      }
    }
    else if (message.name === 'speed') this.emit({ speed: finiteNumber(message.data) });
    else if (message.name === 'track-list') {
      const tracks = normalizeMpvTracks(message.data, this.subtitleSources);
      const selectedVideo = tracks.find((track) => track.type === 'video' && track.selected);
      if (selectedVideo) this.selectedVideoTrackId = selectedVideo.id;
      // Turning video off offscreen is not the viewer's choice; keep the
      // track shown as selected.
      this.emit({
        tracks: this.suspendedVideoTrackId === null ? tracks : tracks.map((track) => (
          track.type === 'video' ? { ...track, selected: track.id === this.suspendedVideoTrackId } : track
        )),
      });
    }
    else if (message.name === 'video-params' && message.data && typeof message.data === 'object') {
      const params = message.data as Record<string, unknown>;
      const width = finiteNumber(params.w);
      const height = finiteNumber(params.h);
      this.emit({ videoWidth: width, videoHeight: height });
      if (!this.local4kCacheLimited && path.isAbsolute(this.source)
        && ((width ?? 0) > 2560 || (height ?? 0) > 1440)) {
        this.local4kCacheLimited = true;
        // Bound compressed packet retention for local 4K files. Decoder frame
        // pools, rendering quality, and exact seek behavior remain engine-owned.
        this.send(['set_property', 'demuxer-max-bytes', 64 * 1024 * 1024]);
        this.send(['set_property', 'demuxer-max-back-bytes', 16 * 1024 * 1024]);
        recordPlaybackDiagnostic('mpv.local4k.packetBudgetBytes', 80 * 1024 * 1024);
      }
    } else if (message.name === 'hwdec-current') {
      const decoder = typeof message.data === 'string' && message.data ? message.data : undefined;
      if (decoder !== this.diagnostics.hardwareDecoder) {
        recordPlaybackDiagnostic('mpv.decoder', decoder || 'unknown');
      }
      this.updateDiagnostics({
        hardwareDecoder: decoder,
        hardwareDecode: decoder === undefined ? undefined : decoder !== 'no',
      });
    }
    else if (message.name === 'frame-drop-count') this.updateDiagnostics({ frameDrops: finiteNumber(message.data) });
    else if (message.name === 'decoder-frame-drop-count') this.updateDiagnostics({ decoderFrameDrops: finiteNumber(message.data) });
    else if (message.name === 'demuxer-cache-duration') this.updateDiagnostics({ bufferSeconds: finiteNumber(message.data) });
    else if (message.name === 'demuxer-cache-state') {
      const cache = message.data as { 'seekable-ranges'?: unknown } | null;
      const ranges = cache?.['seekable-ranges'];
      this.updateDiagnostics({ bufferedRanges: Array.isArray(ranges) ? ranges.flatMap(range => {
        if (!range || typeof range.start !== 'number' || typeof range.end !== 'number'
          || !Number.isFinite(range.start) || !Number.isFinite(range.end) || range.end <= range.start) return [];
        return [{ start: Math.max(0, range.start), end: range.end }];
      }) : [] });
    }
    else if (message.name === 'cache-buffering-state') this.updateDiagnostics({ bufferingPercent: finiteNumber(message.data) });
    else if (message.name === 'paused-for-cache') this.updateDiagnostics({ buffering: mpvFlag(message.data) });
    else if (message.name === 'video-codec') this.updateDiagnostics({ videoCodec: typeof message.data === 'string' ? message.data : undefined });
    else if (message.name === 'estimated-vf-fps') this.updateDiagnostics({ estimatedFps: finiteNumber(message.data) });
  }

  private finishSeek(position: number | undefined): void {
    const seek = this.pendingSeek;
    if (!seek) return;
    this.pendingSeek = null;
    let status = this.state.status;
    if (status === 'loading' && this.hasRestarted) status = 'ready';
    if (position !== undefined) {
      const atEnd = this.eofReached && (this.state.duration === undefined
        || position >= this.state.duration - SEEK_END_MARGIN_SECONDS);
      if (!atEnd) status = 'ready';
      else if (!seek.preview) status = 'ended';
    }
    this.emit({
      position: position ?? this.state.position,
      status,
      paused: status === 'ended' ? true : this.state.paused,
      ...(seek.seekId !== undefined && !seek.preview ? { seekId: seek.seekId } : {}),
    }, true);
  }

  private updateDiagnostics(patch: MpvPlaybackDiagnostics): void {
    this.diagnostics = { ...this.diagnostics, ...patch };
    this.emit({ diagnostics: this.diagnostics });
  }

  private emit(patch: Partial<MpvPlaybackState>, force = false): void {
    const changed = Object.entries(patch).some(([key, value]) => !isDeepStrictEqual(this.state[key as keyof MpvPlaybackState], value));
    if (changed) {
      this.state = { ...this.state, ...patch, sessionId: this.id };
    }
    if (this.pendingProperties) {
      if (changed || force) Object.assign(this.pendingProperties, patch);
      // Publish a settled seek even when it lands on the current frame.
      if (force) this.flushProperties(true);
      return;
    }
    this.publish(patch, force);
  }

  private flushProperties(force = false): void {
    const patch = this.pendingProperties;
    this.pendingProperties = null;
    if (patch && Object.keys(patch).length > 0) this.publish(patch, force);
  }

  private publish(patch: Partial<MpvPlaybackState>, force: boolean): void {
    if (!force && isDeepStrictEqual(this.state, this.lastSentState)) return;
    if (this.state.status !== this.lastSentState?.status || this.state.paused !== this.lastSentState?.paused) {
      syncNativePlaybackDisplaySleep(this.id, this.state, () => {
        if (!this.owner.isDestroyed()) {
          this.owner.send('media-control:command', { type: 'pause' }, true);
        }
        this.command({ type: 'set-paused', paused: true });
      });
    }
    if (!this.owner.isDestroyed()) {
      this.owner.send('mpv:state', { ...patch, sessionId: this.id, status: this.state.status });
      this.lastSentState = this.state;
    }
  }

  private fail(message: string): void {
    console.warn(`[playback] libmpv session failed — ${message}`);
    try {
      this.emit({ status: 'error', paused: true, error: message });
    } finally {
      this.dispose();
    }
  }

  private trySend(command: unknown[]): boolean {
    try { return this.send(command); } catch { return false; }
  }

  /** Mute or unmute at the audio output. False when no output control exists yet. */
  private muteOutput(muted: boolean): boolean {
    if (this.trySend(['set_property', 'ao-mute', muted])) {
      // Undo an earlier ao-volume mute in case the output changed type.
      if (!muted) this.trySend(['set_property', 'ao-volume', 100]);
      return true;
    }
    return this.trySend(['set_property', 'ao-volume', muted ? 0 : 100]);
  }

  private applyMute(muted: boolean): boolean {
    this.desiredMuted = muted;
    this.emit({ muted });
    const appliedAtOutput = this.muteOutput(muted);
    try {
      // Without an audio output yet, or to clear a mute set at startup, fall
      // back to the soft property. Either failing still fails closed.
      if (!appliedAtOutput || (!muted && this.softMuted)) {
        this.send(['set_property', 'mute', muted]);
        this.softMuted = muted;
      }
      return true;
    } catch (error) {
      this.fail(error instanceof Error ? error.message : 'libmpv rejected the mute command.');
      return false;
    }
  }

  /**
   * Turn video off while the window is fully hidden. mpv keeps about 200 MB
   * of OpenGL render targets in the main process for as long as a video
   * output exists, which is wasted while nothing is on screen; audio keeps
   * playing. See LibVlcPlaybackSession.syncOffscreenVideo for the LibVLC case.
   */
  private syncOffscreenVideo(now: number): void {
    if (now - this.lastOcclusionCheckAt < 500) return;
    this.lastOcclusionCheckAt = now;
    if (!this.host?.isOccluded?.() && !isScreenLocked()) {
      this.occludedSince = 0;
      this.resumeOffscreenVideo();
      return;
    }
    if (this.occludedSince === 0) this.occludedSince = now;
    if (this.suspendedVideoTrackId !== null || this.selectedVideoTrackId === null) return;
    if (now - this.occludedSince < 3_000) return;
    if (!this.trySend(['set_property', 'vid', 'no'])) return;
    this.suspendedVideoTrackId = this.selectedVideoTrackId;
    recordPlaybackDiagnostic('mpv.offscreen', 'video-suspended');
  }

  private resumeOffscreenVideo(): void {
    const trackId = this.suspendedVideoTrackId;
    if (trackId === null) return;
    this.suspendedVideoTrackId = restoreOffscreenTrack(trackId,
      (id) => this.trySend(['set_property', 'vid', id]),
      () => this.trySend(['seek', 0, 'relative+exact']));
    if (this.suspendedVideoTrackId !== null) return;
    recordPlaybackDiagnostic('mpv.offscreen', 'video-restored');
  }

  command(command: MpvCommand): boolean {
    if (this.stopped) return false;
    const now = Date.now();
    this.fastPollUntil = now + 500;
    this.setPollInterval(this.nextPollInterval(now));
    if (command.type === 'set-muted') return this.applyMute(command.muted);
    if (command.type === 'set-video-track') this.suspendedVideoTrackId = null;
    try {
      if (command.type === 'set-paused') {
        const rewind = this.resumeRewindPending ? normalizeResumeRewind(command.rewindSeconds, 0) : 0;
        if (!command.paused) this.resumeRewindPending = false;
        if (!command.paused && rewind > 0 && (this.state.duration || 0) > 0) {
          try { this.sendSeek(-rewind, 'relative+exact'); } catch { /* Resume even if rewind is rejected. */ }
        }
        const applied = this.sendPause(command.paused);
        if (applied && command.paused) this.resumeRewindPending = this.pendingSeek === null;
        return applied;
      }
      if (command.type === 'seek') {
        this.resumeRewindPending = false;
        return this.sendSeek(Math.max(0, command.position), command.preview ? 'absolute+keyframes' : 'absolute+exact', command.seekId);
      }
      return commandList(command).every((entry) => this.send(entry));
    }
    catch (error) {
      const message = error instanceof Error ? error.message : 'libmpv rejected a playback command.';
      // A rejected seek does not invalidate the open file. Keep direct
      // playback alive and let the renderer roll back the attempted jump.
      if (command.type === 'seek' || PRESENTATION_COMMANDS.has(command.type)) {
        console.warn(`[playback] libmpv skipped ${command.type}: ${message}`);
        return false;
      }
      this.fail(message);
      return false;
    }
  }

  setViewport(owner: WebContents, viewport: PlaybackViewport): boolean {
    if (owner !== this.owner || this.stopped || !this.host) return false;
    this.host.syncBounds(viewport);
    if (this.engine) {
      const blur = viewport.subtitleBlur;
      const layout = JSON.stringify(blur ? {
        ...blur, width: viewport.width, height: viewport.height,
      } : null);
      if (layout === this.appliedSubtitleBlur) return true;
      if (Number(this.runtime.api.setSubtitleBlur(this.engine, layout)) !== 0) return false;
      this.appliedSubtitleBlur = layout;
    }
    return true;
  }

  syncSurface(owner: WebContents): boolean {
    if (owner !== this.owner || this.stopped || !this.host) return false;
    this.host.syncHierarchy(true);
    this.host.setVisible(!this.ownerWindow.isMinimized() && this.ownerWindow.isVisible());
    return true;
  }

  setFullscreenTransition(owner: WebContents, transitioning: boolean): boolean {
    if (owner !== this.owner || this.stopped || !this.host) return false;
    this.host.setAutoresize(transitioning);
    if (!transitioning) this.host.syncHierarchy(true);
    return true;
  }

  private dispose(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.owner.removeListener('destroyed', this.onOwnerDestroyed);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.eventBuffer = null;
    this.pendingSeek = null;
    const engine = this.engine;
    const host = this.host;
    this.engine = null;
    this.host = null;
    // The renderer needs a frame or two to repaint over the outgoing video.
    // Hiding the surface first shows the desktop through the window.
    const holdMs = process.platform === 'darwin' ? SURFACE_HOLD_AFTER_STOP_MS : 0;
    const hide = () => {
      try { host?.setVisible(false); } catch (error) { console.warn('[playback] libmpv cleanup failed', error); }
    };
    if (holdMs > 0) setTimeout(hide, holdMs);
    else hide();
    for (const cleanup of [
      () => releaseNativePlaybackDisplaySleep(this.id),
      () => scheduleNativeTeardown(this.runtime, engine, host, Date.now() + holdMs),
      () => this.onStopped(this),
    ]) {
      try { cleanup(); } catch (error) { console.warn('[playback] libmpv cleanup failed', error); }
    }
  }

  stop(): boolean {
    if (this.stopped) return false;
    try { this.send(['stop']); } catch {}
    try {
      this.emit({ status: 'closed' });
    } finally {
      this.dispose();
    }
    return true;
  }
}

let currentSession: LibMpvSession | null = null;

/**
 * Build a libmpv core on a koffi worker thread. dlopen, option parsing and
 * mpv_initialize took ~300 ms, and the bridge documents loom_mpv_create as
 * worker-only; on Electron's main thread that froze clicks while opening.
 */
function createLibMpvEngine(runtime: Runtime): Promise<NativePointer> {
  const error = Buffer.alloc(1024);
  return new Promise((resolve, reject) => {
    runtime.api.create.async(runtime.libraryPath, error, error.length, (cause, result) => {
      if (cause) reject(cause);
      else if (!result) reject(new Error(errorText(error, 'libmpv could not create a playback core.')));
      else resolve(result as NativePointer);
    });
  });
}

let startGeneration = 0;

export async function startLibMpvPlayback(owner: WebContents, source: string, options: MpvStartOptions = {}, lifecycle: { onDispose?: () => void } = {}) {
  if (shutdown) return { ok: false, error: 'libmpv is shutting down.' };
  if (disabled()) return { ok: false, error: libMpvAvailability().reason };
  const runtime = loadRuntime();
  const ownerWindow = BrowserWindow.fromWebContents(owner);
  if (!runtime) return { ok: false, error: cachedWarning || 'libmpv is unavailable.' };
  if (!ownerWindow || ownerWindow.isDestroyed()) return { ok: false, error: 'The LoomTV window is unavailable.' };
  currentSession?.stop();
  currentSession = null;
  const generation = ++startGeneration;
  let engine: NativePointer;
  try {
    engine = await createLibMpvEngine(runtime);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'libmpv could not start.' };
  }
  // A newer start, a quit or a closed window wins over this one. The core has
  // no renderer yet, so the worker teardown only shuts it down.
  if (generation !== startGeneration || shutdown || owner.isDestroyed() || ownerWindow.isDestroyed()) {
    scheduleNativeTeardown(runtime, engine, null);
    return { ok: false, error: 'This libmpv start was replaced by a newer request.' };
  }
  try {
    const session = new LibMpvSession(runtime, owner, ownerWindow, source, options, (stopped) => {
      if (currentSession === stopped) currentSession = null;
      lifecycle.onDispose?.();
    }, engine);
    currentSession = session;
    return { ok: true, sessionId: session.id, surface: 'composited-window' as const };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'libmpv could not start.' };
  }
}

export function commandLibMpvPlayback(sessionId: string, command: MpvCommand): boolean {
  return currentSession?.id === sessionId ? currentSession.command(command) : false;
}
export function stopLibMpvPlayback(sessionId?: string): boolean {
  if (!currentSession || (sessionId && currentSession.id !== sessionId)) return false;
  const result = currentSession.stop();
  currentSession = null;
  return result;
}
export function syncLibMpvPlaybackSurface(owner: WebContents): boolean {
  return currentSession?.syncSurface(owner) ?? false;
}
export function setLibMpvPlaybackViewport(owner: WebContents, viewport: PlaybackViewport): boolean {
  return currentSession?.setViewport(owner, viewport) ?? false;
}
export function setLibMpvPlaybackFullscreenTransition(owner: WebContents, transitioning: boolean): boolean {
  return currentSession?.setFullscreenTransition(owner, transitioning) ?? false;
}
export function stopAllLibMpvPlayback(timeoutMs = 4_000): Promise<void> {
  if (shutdown) return shutdown;
  stopLibMpvPlayback();
  cachedRuntime = undefined;
  // Stopped and failed-construction sessions leave currentSession before
  // their workers finish. Drain those jobs as well as the current session.
  const drained = (async () => {
    while (pendingNativeTeardowns.size > 0) {
      await Promise.allSettled([...pendingNativeTeardowns]);
    }
  })();
  // A stalled mpv_terminate_destroy must not keep the app from quitting.
  // LibVLC uses the same bound.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`[playback] libmpv cleanup did not finish within ${timeoutMs} ms; continuing.`);
      resolve();
    }, timeoutMs);
  });
  // Clear the latch once draining ends. An update install that fails and
  // recovers keeps the app running, and libmpv must be able to start again.
  const current = Promise.race([drained, timedOut]).finally(() => {
    if (timer) clearTimeout(timer);
    if (shutdown === current) shutdown = null;
  });
  shutdown = current;
  return current;
}
