import * as diagnostics from '../src/main/libvlcDiagnostics.ts';
import * as vlcPerformance from '../src/main/libvlcPerformance.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { isNetworkLikePath } from '../src/main/libraryFolders.ts';
import * as ts from 'typescript';
import type { PlaybackState } from '../src/shared/playbackProtocol.ts';
import * as platform from '../src/main/libvlcPlatform.ts';
import * as sessionState from '../src/main/libvlcSessionState.ts';
import { restoreOffscreenTrack } from '../src/main/offscreenVideoRestore.ts';
import * as resumeRewind from '../src/shared/resumeRewind.ts';
import { isAddonRelayUrl } from '../src/shared/addonPlaybackReference.ts';

function loadModule(name: string, dependencies: Record<string, unknown>, globals: Record<string, unknown> = {}, extra = '') {
  const source = fs.readFileSync(new URL(`../src/main/${name}.ts`, import.meta.url), 'utf8')
    .replace('const require = createRequire(__filename);', '');
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code + extra, {
    module, exports: module.exports, Buffer, console, __filename: `/mock/${name}.js`,
    require: (id: string) => {
      if (id === '../shared/resumeRewind.ts') return resumeRewind;
      assert.ok(id in dependencies, `Unexpected dependency ${id}`);
      return dependencies[id];
    },
    ...globals,
  });
  return module.exports;
}

const flush = async () => { for (let index = 0; index < 30; index++) await Promise.resolve(); };

test('every LibVLC async teardown binding has an integer return type for Electron 43', async () => {
  const f = fixture();
  const declarations = new Map<string, unknown>();
  const calls: string[] = [];
  const library = {
    func: (name: string, returnType: unknown) => {
      declarations.set(name, returnType);
      return Object.assign(() => name === 'libvlc_get_version' ? '3.0.21' : 1, {
        async: (_handle: number, callback: (error: Error | null, result: number) => void) => {
          assert.equal(returnType, 'int', `${name} .async must not use a void return`);
          calls.push(name);
          callback(null, 0);
        },
      });
    },
  };
  const runtime = f.playback.bindRuntime(library);
  assert.ok(runtime);
  const source = fs.readFileSync(new URL('../src/main/libvlcPlayback.ts', import.meta.url), 'utf8');
  const bindings = new Set([...source.matchAll(/(?:callLibVlcAsync|this\.nativePlayerTeardown)\((?:this\.runtime\.api|api)\.(\w+),/g)]
    .map((match) => match[1]));
  assert.equal(bindings.size, 4);
  for (const binding of bindings) await f.teardown.callLibVlcAsync(runtime.api[binding], 1);

  const warmup = loadModule('libvlcWarmup', {
    electron: {}, 'node:fs': fs, 'node:os': {}, 'node:path': path,
    './libvlcRuntimeConfig.ts': { LIBVLC_INSTANCE_ARGUMENTS: [] },
    './playbackDiagnostics.ts': { recordPlaybackDiagnostic: () => undefined },
    './libvlcTeardown.ts': f.teardown,
  }, {
    process: { platform: 'darwin', arch: 'arm64', env: {} },
  }, 'module.exports.loadCandidate = loadCandidate;') as {
    loadCandidate: (koffi: unknown, libraryPath: string) => {
      instance: number; release: Parameters<typeof f.teardown.callLibVlcAsync>[0];
    };
  };
  const warm = warmup.loadCandidate({ load: () => library }, '/mock/libvlc');
  assert.ok(warm);
  await f.teardown.callLibVlcAsync(warm.release, warm.instance);
  assert.equal(calls.length, 5);
  assert.equal(declarations.get('libvlc_media_add_option'), 'void');
  assert.equal(declarations.get('libvlc_track_description_list_release'), 'void');
});

function fixture(sharedInstance: number | null = null, playerEvents?: vlcPerformance.PlayerEvents) {
  const events: string[] = [];
  const mediaOptions: string[] = [];
  const pending: Array<{ name: string; handle: number; callback: (error: Error | null) => void }> = [];
  const players = new Map<number, { state: number; positionMs: number; durationMs: number; stopping: boolean; releasing: boolean }>();
  const views = new Map<number, boolean>();
  const intervals = new Map<() => void, number>();
  const timeouts = new Set<() => void>();
  // The outgoing surface stays under the renderer for 200 ms after a stop.
  const surfaceHolds: Array<() => void> = [];
  const hiddenViews = new Set<number>();
  const elapseSurfaceHold = () => { for (const fn of surfaceHolds.splice(0)) fn(); };
  let holdSurfaces = false;
  const sent: PlaybackState[] = [];
  const powerStates: Array<Pick<PlaybackState, 'status' | 'paused'>> = [];
  const descriptions = new Map<number, { i_id: number; psz_name: string; p_next: number | null }>();
  let audioTracks: Array<{ id: number; title: string }> = [];
  let selectedAudioTrack = 1;
  let trackReads = 0;
  let durationReads = 0;
  let stateReads = 0;
  let now = 10_000;
  let pauseImmediately = true;
  let handle = 0;
  let playFails = false;
  const livePlayer = (id: number) => {
    const player = players.get(id);
    assert.ok(player, `Use after release: ${id}`);
    assert.equal(player.stopping, false, `Call during stop: ${id}`);
    assert.equal(player.releasing, false, `Call after release was scheduled: ${id}`);
    return player;
  };
  const blocking = (name: string) => Object.assign(() => { assert.fail(`Synchronous ${name}`); }, {
    async: (id: number, callback: (error: Error | null) => void) => {
      if (name === 'stop') livePlayer(id).stopping = true;
      if (name === 'player-release') livePlayer(id).releasing = true;
      events.push(`${name}:queued:${id}`);
      pending.push({ name, handle: id, callback });
    },
  });
  const api = {
    newInstance: () => ++handle,
    releaseInstance: blocking('instance-release'),
    mediaNewPath: () => ++handle,
    mediaAddOption: (_media: number, option: string) => mediaOptions.push(option),
    mediaRelease: blocking('media-release'),
    playerNewFromMedia: () => {
      const id = ++handle;
      players.set(id, { state: 3, positionMs: 12000, durationMs: 60000, stopping: false, releasing: false });
      events.push(`create:${id}`);
      return id;
    },
    playerStop: blocking('stop'),
    playerRelease: blocking('player-release'),
    playerPlay: (id: number) => { livePlayer(id).state = 3; events.push(`play:${id}`); return playFails ? -1 : 0; },
    playerGetState: (id: number) => { stateReads++; return livePlayer(id).state; },
    playerGetTime: (id: number) => livePlayer(id).positionMs,
    playerGetLength: (id: number) => { durationReads++; return livePlayer(id).durationMs; },
    playerSetTime: (id: number, value: number) => { livePlayer(id).positionMs = value; events.push(`seek:${id}:${value}`); },
    playerSetPause: (id: number, paused: number) => { if (pauseImmediately) livePlayer(id).state = paused ? 4 : 3; },
    setDrawable: (id: number) => { livePlayer(id); },
    audioSetVolume: (id: number) => { livePlayer(id); return 0; },
    audioSetMute: (id: number) => { livePlayer(id); },
    audioGetTrack: (id: number) => { livePlayer(id); return selectedAudioTrack; },
    audioSetTrack: (id: number, trackId: number) => { livePlayer(id); selectedAudioTrack = trackId; return 0; },
    audioGetTrackDescription: (id: number) => {
      livePlayer(id); trackReads++;
      descriptions.clear();
      audioTracks.forEach((track, index) => descriptions.set(1000 + index, {
        i_id: track.id, psz_name: track.title, p_next: index + 1 < audioTracks.length ? 1001 + index : null,
      }));
      return audioTracks.length > 0 ? 1000 : null;
    },
    trackDescriptionListRelease: () => undefined,
    playerSetRate: (id: number) => { livePlayer(id); return 0; },
  };
  const owner = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    send: (channel: string, state: PlaybackState) => { if (channel === 'libvlc:state') sent.push(state); },
  });
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isMinimized: () => false, isVisible: () => true, isFullScreen: () => false,
  });
  const host = () => {
    const id = views.size + 1;
    views.set(id, true);
    return {
      drawable: id, syncBounds: () => undefined, syncHierarchy: () => false,
      setVisible: (visible: boolean) => { if (!visible) hiddenViews.add(id); }, setAutoresize: () => undefined,
      destroy: () => { assert.equal(views.get(id), true); views.set(id, false); events.push(`destroy:${id}`); },
    };
  };
  const teardown = loadModule('libvlcTeardown', {}, { setTimeout, clearTimeout }) as typeof import('../src/main/libvlcTeardown.ts');
  const warmup = loadModule('libvlcWarmup', {
    electron: {}, 'node:fs': fs, 'node:os': {}, 'node:path': path,
    './libvlcRuntimeConfig.ts': { LIBVLC_INSTANCE_ARGUMENTS: [] },
    './playbackDiagnostics.ts': { recordPlaybackDiagnostic: () => undefined },
    './libvlcTeardown.ts': teardown,
  }, {
    process: { platform: 'darwin', arch: 'arm64', env: {} },
    setTimeout, clearTimeout, fixtureWarmInstance: sharedInstance, fixtureWarmRelease: blocking('warm-release'),
  }, `
    warmupStarted = true;
    warmRuntime = fixtureWarmInstance === null ? null : {
      instance: fixtureWarmInstance, borrowers: 0, release: fixtureWarmRelease, libraries: [], libraryPath: '/mock/libvlc',
    };
  `) as typeof import('../src/main/libvlcWarmup.ts');
  const playback = loadModule('libvlcPlayback', {
    '../shared/addonPlaybackReference.ts': { isAddonRelayUrl },
    electron: { BrowserWindow: { fromWebContents: () => window } },
    'node:module': { createRequire: () => () => ({}) },
    'node:crypto': { randomUUID: () => `session-${++handle}` },
    'node:fs': fs, 'node:path': path,
    './libraryFolders.ts': { isNetworkLikePath },
    './offscreenVideoRestore.ts': { restoreOffscreenTrack },
    './nativePlaybackPower': {
      releaseNativePlaybackDisplaySleep: () => undefined,
      syncNativePlaybackDisplaySleep: (_id: string, state: Pick<PlaybackState, 'status' | 'paused'>) => { powerStates.push(state); },
    },
    './libvlcPlatform.ts': platform,
    './libvlcDiagnostics.ts': {
      ...diagnostics,
      // Keep the diagnostics' monotonic clock in sync with the simulated
      // player clock. Advancing a fixture does not advance performance.now().
      LibVlcDiagnostics: class extends diagnostics.LibVlcDiagnostics {
        constructor() { super(() => now); }
      },
    },
    './libvlcPerformance.ts': vlcPerformance,
    './libvlcWarmup.ts': warmup,
    './libvlcTeardown.ts': teardown,
    './libvlcRuntimeConfig.ts': { LIBVLC_INSTANCE_ARGUMENTS: [] },
    './playbackDiagnostics.ts': { recordPlaybackDiagnostic: () => undefined, playbackDiagnostics: () => [] },
    './screenLock.ts': { isScreenLocked: () => false },
    './libvlcSessionState.ts': sessionState,
  }, {
    process: { platform: 'darwin', arch: 'arm64', env: {} }, fixtureApi: api, fixtureHost: host, playerEvents,
    fixtureDecode: (pointer: number) => descriptions.get(pointer),
    Date: class extends Date { static now() { return now; } },
    setInterval: (fn: () => void, ms: number) => { intervals.set(fn, ms); return { unref: () => undefined, fn }; },
    clearInterval: (timer: { fn: () => void }) => { intervals.delete(timer.fn); },
    setTimeout: (fn: () => void, ms?: number) => { if (ms === 200) surfaceHolds.push(fn); else timeouts.add(fn); return { unref: () => undefined, fn }; },
    clearTimeout: (timer: { fn: () => void }) => { timeouts.delete(timer.fn); },
  }, `
    cachedRuntime = () => ({ runtime: {
      events: playerEvents, api: fixtureApi, libraryPath: '/mock/libvlc', decode: fixtureDecode, trackDescriptionType: {},
    } });
    createNativeViewHost = fixtureHost;
    loadKoffi = () => ({});
    module.exports.session = () => currentSession;
    module.exports.bindRuntime = (library) => {
      loadKoffi = () => ({ load: () => library, struct: () => ({}), decode: () => ({}) });
      candidateLibraryPaths = () => [{ path: '/mock/libvlc', source: 'environment' }];
      return loadRuntime().runtime;
    };
  `) as typeof import('../src/main/libvlcPlayback.ts') & {
    session: () => { stop: () => boolean; rearmNativeVideoOutput: () => void };
    bindRuntime: (library: unknown) => { api: Record<string, Parameters<typeof teardown.callLibVlcAsync>[0]> };
  };
  const complete = async (name: string, error: Error | null = null) => {
    const item = pending.shift();
    assert.ok(item);
    assert.equal(item.name, name);
    events.push(`${name}:returned:${item.handle}`);
    if (name === 'stop') {
      const player = players.get(item.handle);
      assert.ok(player); player.stopping = false;
      if (!error) player.state = 5;
    }
    if (name === 'player-release' && !error) players.delete(item.handle);
    item.callback(error);
    await flush();
    if (!holdSurfaces) elapseSurfaceHold();
  };
  const drain = async () => {
    await flush();
    while (pending.length) await complete(pending[0].name);
  };
  const start = (startSeconds = 0, filePath = 'toy.mkv') => {
    const result = playback.startLibVlcPlayback(owner as never, filePath, { startSeconds });
    assert.equal(result.ok, true, result.error);
    assert.ok(result.sessionId);
    return { sessionId: result.sessionId, player: handle, session: playback.session() };
  };
  return { playback, teardown, warmup, events, mediaOptions, pending, players, views, intervals, timeouts, owner, start, complete, drain, sent, powerStates,
    hiddenViews, elapseSurfaceHold, holdSurfaces: () => { holdSurfaces = true; },
    failPlay: () => { playFails = true; }, poll: () => { for (const fn of [...intervals.keys()]) fn(); },
    advance: (ms: number) => { now += ms; }, deferPause: () => { pauseImmediately = false; },
    stateReads: () => stateReads, trackReads: () => trackReads, durationReads: () => durationReads,
    setAudioTracks: (tracks: typeof audioTracks) => { audioTracks = tracks; },
  };
}

test('bundled VLC consumes native track and length changes without enumerating them on stable ticks', async () => {
  const handles = new Set<number | bigint>();
  let flags = 0;
  const f = fixture(null, {
    open(player) { handles.add(player); return player; },
    close(player) { assert.ok(handles.delete(player)); },
    read(player) {
      assert.ok(handles.has(player));
      const result = flags;
      flags = 0;
      return result;
    },
  });
  const first = f.start();
  f.poll();
  f.advance(5100);
  f.poll();
  const previousReads = f.trackReads();
  for (let i = 0; i < 50; i++) { f.advance(96); f.poll(); }
  assert.deepEqual([...f.intervals.values()], [96]);
  assert.equal(f.durationReads(), 1);
  assert.equal(f.trackReads(), previousReads);
  const player = f.players.get(first.player);
  assert.ok(player);
  player.durationMs = 73000;
  f.setAudioTracks([{ id: 1, title: 'English' }]);
  flags = vlcPerformance.TRACKS_CHANGED | vlcPerformance.LENGTH_CHANGED;
  f.poll();
  assert.equal(f.durationReads(), 2);
  assert.equal(f.sent.at(-1)?.duration, 73);
  assert.equal(f.sent.findLast(value => value.tracks)?.tracks?.[0].title, 'English');
  f.playback.commandLibVlcPlayback(first.sessionId, { type: 'set-paused', paused: true });
  f.poll();
  assert.deepEqual([...f.intervals.values()], [750]);
  f.advance(5000);
  f.poll();
  assert.deepEqual([...f.intervals.values()], [1500]);
  f.playback.commandLibVlcPlayback(first.sessionId, { type: 'seek', position: 14 });
  assert.deepEqual([...f.intervals.values()], [3]);
  f.playback.stopLibVlcPlayback();
  assert.equal(handles.size, 0);
  await f.drain();
});

test('VLC adjusts future read-ahead only for the affected source', () => {
  const source = vlcPerformance.playbackCache('/Volumes/Slow/first.mkv', false, true, 'darwin');
  assert.equal(source.option, undefined);
  source.noteStall();
  assert.equal(source.option, undefined);
  assert.equal(vlcPerformance.playbackCache('/Volumes/Slow/second.mkv', false, true, 'darwin').option, ':file-caching=1200');
  assert.equal(vlcPerformance.playbackCache('/Volumes/Fast/other.mkv', false, true, 'darwin').option, undefined);
  assert.equal(vlcPerformance.pollCadence(false, true, 500, 1), 16);
  assert.equal(vlcPerformance.pollCadence(false, true, 8000, 2), 48);
});

test('remote stalls raise read-ahead once per playback, scoped to the same origin and capped', () => {
  const stream = (host: string) => vlcPerformance.playbackCache('https://' + host + '/movie', true, false, 'darwin');
  const first = stream('slow.example');
  first.noteStall();
  first.noteStall();
  assert.equal(stream('other.example').option, undefined);
  const second = stream('slow.example');
  assert.equal(second.option, ':network-caching=2000');
  second.noteStall();
  const third = stream('slow.example');
  assert.equal(third.option, ':network-caching=3000');
  third.noteStall();
  assert.equal(stream('slow.example').option, ':network-caching=3000');
});

test('slow startup backs off polling and duration reads until the input is ready', async () => {
  const f = fixture();
  const first = f.start();
  const player = f.players.get(first.player);
  assert.ok(player);
  player.state = 2;
  player.durationMs = -1;
  f.poll();
  f.advance(750);
  f.poll();
  assert.deepEqual([...f.intervals.values()], [96]);
  assert.equal(f.durationReads(), 1);
  player.state = 3;
  player.durationMs = 60_000;
  f.poll();
  assert.equal(f.sent.at(-1)?.duration, 60);
  f.playback.stopLibVlcPlayback();
  await f.drain();
});

test('a network refill cannot acknowledge the pre-seek clock while VLC still reports playing', async () => {
  let flags = 0;
  const f = fixture(null, { open: id => id, read: () => flags, close: () => undefined });
  const first = f.start();
  const player = f.players.get(first.player);
  assert.ok(player);
  f.poll();
  f.playback.commandLibVlcPlayback(first.sessionId, { type: 'seek', position: 40, seekId: 42 });
  flags = vlcPerformance.BUFFERING;
  player.positionMs = 12_000;
  f.advance(800);
  f.poll();
  assert.equal(f.sent.at(-1)?.seekId, undefined);
  assert.deepEqual([...f.intervals.values()], [96]);
  const held = f.sent.length;
  f.advance(500);
  f.poll();
  assert.equal(f.sent.length, held + 1);
  assert.equal(f.sent.at(-1)?.diagnostics?.buffering, true);
  f.poll();
  assert.equal(f.sent.length, held + 1);
  flags = 0;
  player.positionMs = 40_000;
  f.poll();
  assert.equal(f.sent.at(-1)?.seekId, 42);
  assert.equal(f.sent.at(-1)?.position, 40);
  assert.equal(f.sent.at(-1)?.diagnostics?.buffering, false);
  f.playback.stopLibVlcPlayback();
  await f.drain();
});

test('an unacknowledged pause returns to normal polling after the deadline', async () => {
  const f = fixture();
  const first = f.start();
  f.poll();
  f.deferPause();
  f.playback.commandLibVlcPlayback(first.sessionId, { type: 'set-paused', paused: true });
  f.advance(750);
  f.poll();
  assert.deepEqual([...f.intervals.values()], [96]);
  assert.equal(f.sent.at(-1)?.paused, false);
  f.playback.stopLibVlcPlayback();
  await f.drain();
});

test('unchanged paused LibVLC polls send no state and skip display-sleep sync and extra state reads', async () => {
  const f = fixture();
  const first = f.start();
  f.poll();
  assert.equal(f.playback.commandLibVlcPlayback(first.sessionId, { type: 'set-paused', paused: true }), true);
  f.poll();
  assert.deepEqual([...f.intervals.values()], [250]);
  const sends = f.sent.length;
  const syncs = f.powerStates.length;
  const reads = f.stateReads();
  for (let index = 0; index < 100; index++) { f.advance(250); f.poll(); }
  assert.equal(f.sent.length - sends, 0);
  assert.equal(f.powerStates.length - syncs, 0);
  assert.equal(f.stateReads() - reads, 100);
  f.playback.stopLibVlcPlayback();
  await f.drain();
});

test('LibVLC sends each changed control and progress value once, including cleared values and errors', async () => {
  const f = fixture();
  const first = f.start();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].status, 'loading');
  f.poll();
  const commands = [
    { type: 'set-paused', paused: true },
    { type: 'set-volume', volume: 0.5 },
    { type: 'set-muted', muted: true },
    { type: 'set-speed', speed: 1.5 },
  ] as const;
  for (const command of commands) {
    const before = f.sent.length;
    assert.equal(f.playback.commandLibVlcPlayback(first.sessionId, command), true);
    assert.equal(f.sent.length, before + 1, command.type);
    assert.equal(f.playback.commandLibVlcPlayback(first.sessionId, command), true);
    f.poll();
    assert.equal(f.sent.length, before + 1, `Repeated ${command.type}`);
  }
  const player = f.players.get(first.player);
  assert.ok(player);
  for (const [position, duration] of [[13000, 60000], [13000, 61000], [-1, -1]]) {
    player.positionMs = position; player.durationMs = duration;
    const before = f.sent.length;
    f.poll();
    assert.equal(f.sent.length, before + 1);
    f.poll();
    assert.equal(f.sent.length, before + 1);
  }
  assert.equal(f.sent.at(-1)?.position, undefined);
  assert.equal(f.sent.at(-1)?.duration, undefined);
  player.state = 7;
  f.poll();
  assert.equal(f.sent.at(-1)?.status, 'error');
  assert.equal(f.sent.at(-1)?.error, 'LibVLC reported a playback error.');
  await f.drain();
});

test('native pause acknowledgement updates display sleep even when optimistic renderer state is unchanged', async () => {
  const f = fixture();
  const first = f.start();
  f.poll();
  f.deferPause();
  assert.equal(f.playback.commandLibVlcPlayback(first.sessionId, { type: 'set-paused', paused: true }), true);
  const sends = f.sent.length;
  const syncs = f.powerStates.length;
  f.poll();
  assert.equal(f.sent.length, sends);
  assert.equal(f.powerStates.length, syncs);
  assert.equal(f.powerStates.at(-1)?.paused, false);
  assert.deepEqual([...f.intervals.values()], [16]);
  const player = f.players.get(first.player);
  assert.ok(player); player.state = 4;
  f.poll();
  assert.equal(f.sent.length, sends);
  assert.equal(f.powerStates.length, syncs + 1);
  assert.equal(f.powerStates.at(-1)?.paused, true);
  assert.deepEqual([...f.intervals.values()], [250]);
  f.playback.stopLibVlcPlayback();
  await f.drain();
});

test('paused VLC seeks briefly check for a landing sooner, then restore normal polling', async () => {
  const f = fixture();
  const first = f.start();
  f.poll();
  f.playback.commandLibVlcPlayback(first.sessionId, { type: 'set-paused', paused: true });
  f.poll();
  assert.deepEqual([...f.intervals.values()], [250]);
  const sends = f.sent.length;
  assert.equal(f.playback.commandLibVlcPlayback(first.sessionId, { type: 'seek', position: 5 }), true);
  assert.deepEqual([...f.intervals.values()], [3]);
  f.poll();
  assert.equal(f.sent.length, sends + 1);
  assert.equal(f.sent.at(-1)?.position, 5);
  assert.equal(f.sent.at(-1)?.paused, true);
  f.advance(749); f.poll();
  assert.deepEqual([...f.intervals.values()], [16]);
  f.advance(1); f.poll();
  assert.deepEqual([...f.intervals.values()], [250]);
  const samePositionSends = f.sent.length;
  f.playback.commandLibVlcPlayback(first.sessionId, { type: 'seek', position: 5 });
  assert.deepEqual([...f.intervals.values()], [3]);
  f.poll();
  assert.equal(f.sent.length, samePositionSends + 1);
  assert.equal(f.sent.at(-1)?.position, 5);
  f.poll();
  assert.equal(f.sent.length, samePositionSends + 1);
  f.advance(750); f.poll();
  assert.deepEqual([...f.intervals.values()], [250]);
  assert.equal(f.playback.commandLibVlcPlayback(first.sessionId, { type: 'set-paused', paused: false }), true);
  assert.deepEqual([...f.intervals.values()], [16]);
  assert.equal(f.sent.at(-1)?.paused, false);
  f.poll();
  assert.deepEqual([...f.intervals.values()], [16]);
  f.playback.stopLibVlcPlayback();
  await f.drain();
});

test('a paused scrub acknowledges only the final short jump, then resumes at that frame', async () => {
  const f = fixture();
  const first = f.start();
  const player = f.players.get(first.player);
  assert.ok(player);
  const send = (command: Parameters<typeof f.playback.commandLibVlcPlayback>[1]) =>
    f.playback.commandLibVlcPlayback(first.sessionId, command);
  f.poll();
  send({ type: 'set-paused', paused: true });
  f.poll();
  send({ type: 'seek', position: 12, preview: true });
  send({ type: 'seek', position: 12.15, seekId: 1 });
  send({ type: 'seek', position: 12.3, seekId: 2 });
  assert.deepEqual([...f.intervals.values()], [3], 'the exact release takes over from slower previews');
  f.poll();
  assert.equal(player.positionMs, 12300);
  player.positionMs = 12150;
  f.poll();
  assert.equal(f.sent.at(-1)?.seekId, undefined);
  player.positionMs = 12295;
  f.poll();
  assert.equal(f.sent.at(-1)?.seekId, 2);
  assert.equal(f.sent.at(-1)?.position, 12.295);
  send({ type: 'set-paused', paused: false, rewindSeconds: 5 });
  f.poll();
  assert.equal(player.positionMs, 12295);
  assert.equal(f.sent.at(-1)?.paused, false);
  send({ type: 'seek', position: 15, seekId: 3 });
  send({ type: 'set-paused', paused: true });
  send({ type: 'set-paused', paused: false, rewindSeconds: 5 });
  f.poll();
  assert.equal(player.positionMs, 15000);
  assert.equal(f.sent.at(-1)?.seekId, 3);
  f.playback.stopLibVlcPlayback();
  await f.drain();
});

test('LibVLC track discovery slows after startup and still reports additions, selection and removal within a second', async () => {
  const f = fixture();
  f.setAudioTracks([{ id: 1, title: 'English' }]);
  const first = f.start();
  f.poll();
  const initialReads = f.trackReads();
  f.advance(499); f.poll();
  assert.equal(f.trackReads(), initialReads);
  f.advance(1); f.poll();
  assert.equal(f.trackReads(), initialReads + 1);
  f.advance(4500); f.poll();
  const reads = f.trackReads();
  const sends = f.sent.length;
  f.setAudioTracks([{ id: 1, title: 'English' }, { id: 2, title: 'French' }]);
  f.advance(500); f.poll();
  assert.equal(f.trackReads(), reads);
  assert.equal(f.sent.length, sends);
  f.advance(500); f.poll();
  assert.equal(f.trackReads(), reads + 1);
  assert.equal(f.sent.length, sends + 1);
  assert.equal(f.sent.at(-1)?.tracks?.length, 2);
  assert.equal(f.playback.commandLibVlcPlayback(first.sessionId, { type: 'set-audio-track', trackId: 2 }), true);
  assert.equal(f.sent.length, sends + 2);
  assert.equal(f.sent.at(-1)?.tracks?.find((track) => track.id === 2)?.selected, true);
  f.playback.commandLibVlcPlayback(first.sessionId, { type: 'set-audio-track', trackId: 2 });
  assert.equal(f.sent.length, sends + 2);
  f.setAudioTracks([]);
  f.advance(1000); f.poll();
  assert.equal(f.sent.length, sends + 3);
  assert.equal(f.sent.at(-1)?.tracks?.length, 0);
  f.playback.stopLibVlcPlayback();
  await f.drain();
});

test('stop detaches immediately and retains the view until worker stop and releases return', async () => {
  const f = fixture();
  const first = f.start();
  assert.equal(f.playback.stopLibVlcPlayback(first.sessionId), true);
  assert.equal(first.session.stop(), false);
  assert.equal(f.playback.stopLibVlcPlayback(first.sessionId), false);
  assert.equal(f.playback.commandLibVlcPlayback(first.sessionId, { type: 'set-muted', muted: true }), false);
  assert.equal(f.intervals.size, 0);
  assert.equal(f.owner.listenerCount('destroyed'), 0);
  await flush();
  assert.equal(f.views.get(1), true);
  assert.equal(f.pending.length, 1);
  await f.complete('stop');
  assert.equal(f.views.get(1), true);
  await f.complete('player-release');
  await f.complete('media-release');
  assert.equal(f.views.get(1), true);
  await f.complete('instance-release');
  assert.equal(f.views.get(1), false);
  assert.deepEqual(f.events.filter((event) => !event.startsWith('create:') && !event.startsWith('play:')), [
    `stop:queued:${first.player}`, `stop:returned:${first.player}`,
    `player-release:queued:${first.player}`, `player-release:returned:${first.player}`,
    'media-release:queued:3', 'media-release:returned:3',
    'instance-release:queued:2', 'instance-release:returned:2', 'destroy:1',
  ]);
});

test('replacement starts during old teardown and never releases the borrowed instance', async () => {
  const f = fixture(900);
  const first = f.start();
  const second = f.start();
  await flush();
  assert.ok(f.events.includes(`play:${second.player}`));
  assert.equal(f.players.get(first.player)?.stopping, true);
  assert.equal(f.playback.commandLibVlcPlayback(first.sessionId, { type: 'seek', position: 2 }), false);
  assert.equal(f.playback.commandLibVlcPlayback(second.sessionId, { type: 'seek', position: 2 }), true);
  await f.drain();
  assert.equal(f.views.get(1), false);
  assert.equal(f.views.get(2), true);
  assert.equal(f.events.some((event) => event.startsWith('instance-release:')), false);
  f.playback.stopLibVlcPlayback();
  await f.drain();
});

test('a media release failure still frees the instance and the already detached drawable', async () => {
  const f = fixture();
  f.start();
  f.playback.stopLibVlcPlayback();
  await flush();
  await f.complete('stop');
  await f.complete('player-release');
  await f.complete('media-release', new Error('media release failed'));
  await f.complete('instance-release');
  assert.equal(f.views.get(1), false);
});

test('re-arm waits for native release and applies the latest seek and pause when the new input is ready', async () => {
  const f = fixture();
  const first = f.start();
  first.session.rearmNativeVideoOutput();
  assert.equal(f.intervals.size, 0);
  f.poll();
  f.playback.syncLibVlcPlaybackSurface(f.owner as never);
  assert.equal(f.playback.commandLibVlcPlayback(first.sessionId, { type: 'seek', position: 3 }), true);
  assert.equal(f.playback.commandLibVlcPlayback(first.sessionId, { type: 'set-paused', paused: true }), true);
  await flush();
  await f.complete('stop');
  assert.equal(f.events.filter((event) => event.startsWith('create:')).length, 1);
  await f.complete('player-release');
  assert.equal(f.events.filter((event) => event.startsWith('create:')).length, 2);
  assert.deepEqual([...f.intervals.values()], [16]);
  assert.equal(f.views.get(1), true);
  const [id, player] = [...f.players][0];
  player.state = 1;
  f.advance(800);
  f.poll();
  assert.ok(!f.events.some(event => event.startsWith('seek:')));
  player.state = 3;
  f.poll();
  assert.equal(player.state, 4);
  assert.ok(!f.events.some(event => event.startsWith('seek:')));
  f.poll();
  assert.ok(f.events.includes(`seek:${id}:3000`));
  assert.equal(f.playback.commandLibVlcPlayback(first.sessionId, { type: 'seek', position: 25 }), true);
  f.poll();
  for (const fn of f.timeouts) fn();
  assert.equal(player.positionMs, 25000);
  f.playback.stopLibVlcPlayback();
  await f.drain();
});

test('stopping during re-arm skips recreation and keeps media and view alive until release completes', async () => {
  const f = fixture();
  const first = f.start();
  first.session.rearmNativeVideoOutput();
  first.session.stop();
  await flush();
  await f.complete('stop');
  assert.equal(f.pending[0].name, 'player-release');
  assert.equal(f.views.get(1), true);
  await f.complete('player-release');
  assert.equal(f.events.filter((event) => event.startsWith('create:')).length, 1);
  await f.drain();
  assert.equal(f.views.get(1), false);
});

test('a failed re-arm still stops, releases and destroys the native view', async () => {
  const f = fixture();
  const first = f.start();
  f.failPlay();
  first.session.rearmNativeVideoOutput();
  await flush();
  await f.complete('stop');
  await f.complete('player-release');
  assert.equal(f.events.filter((event) => event.startsWith('create:')).length, 2);
  await f.drain();
  assert.ok(f.events.some((event) => event.startsWith('media-release:queued')), 'media must be released');
  assert.ok(f.events.some((event) => event.startsWith('instance-release:queued')), 'instance must be released');
  assert.equal(f.views.get(1), false);
});

test('replay waits for worker stop and applies the latest seek and pause after playback resumes', async () => {
  const f = fixture();
  const first = f.start();
  const player = f.players.get(first.player);
  assert.ok(player); player.state = 6;
  f.poll();
  assert.equal(f.intervals.size, 0);
  assert.equal(f.playback.commandLibVlcPlayback(first.sessionId, { type: 'seek', position: 4 }), true);
  assert.equal(f.playback.commandLibVlcPlayback(first.sessionId, { type: 'seek', position: 9 }), true);
  assert.equal(f.playback.commandLibVlcPlayback(first.sessionId, { type: 'set-paused', paused: false }), true);
  assert.equal(f.playback.commandLibVlcPlayback(first.sessionId, { type: 'set-volume', volume: 0.5 }), false);
  assert.equal(f.intervals.size, 0);
  f.poll();
  f.playback.syncLibVlcPlaybackSurface(f.owner as never);
  await flush();
  assert.equal(f.events.filter((event) => event.startsWith('play:')).length, 1);
  await f.complete('stop');
  assert.equal(f.events.filter((event) => event.startsWith('play:')).length, 2);
  assert.deepEqual([...f.intervals.values()], [16]);
  f.poll();
  assert.ok(f.events.includes(`seek:${first.player}:9000`));
  assert.equal(player.state, 3);
  f.playback.stopLibVlcPlayback();
  await f.drain();
});

test('replacement during replay releases the stopped player without restarting or stopping it twice', async () => {
  const f = fixture();
  const first = f.start();
  const player = f.players.get(first.player);
  assert.ok(player); player.state = 6;
  f.playback.commandLibVlcPlayback(first.sessionId, { type: 'set-paused', paused: false });
  f.start();
  await f.drain();
  assert.equal(f.events.filter((event) => event === `stop:queued:${first.player}`).length, 1);
  assert.equal(f.events.filter((event) => event === `play:${first.player}`).length, 1);
  assert.equal(f.views.get(1), false);
  f.playback.stopLibVlcPlayback();
  await f.drain();
});

for (const state of [5, 7]) {
  test(`native state ${state} finishes through worker teardown`, async () => {
    const f = fixture();
    const first = f.start();
    const player = f.players.get(first.player);
    assert.ok(player); player.state = state;
    f.poll();
    assert.equal(f.playback.stopLibVlcPlayback(), false);
    assert.equal(f.views.get(1), true);
    await f.drain();
    assert.equal(f.views.get(1), false);
  });
}

test('owner destruction and failed startup also retain the view during worker teardown', async () => {
  const f = fixture();
  f.start();
  f.owner.emit('destroyed');
  await f.drain();
  f.failPlay();
  assert.equal(f.playback.startLibVlcPlayback(f.owner as never, 'toy.mkv').ok, false);
  assert.equal(f.views.get(2), true);
  await f.drain();
  assert.equal(f.views.get(2), false);
  assert.equal(f.players.size, 0);
});

test('delayed NSView destruction releases the retained views without messaging a destroyed NSWindow', () => {
  const f = fixture();
  let destroyed = false;
  let pointer = 100;
  const selectors = new Map<number, string>();
  const messages: Array<{ receiver: number; selector: string }> = [];
  const library = {
    func: (name: string) => {
      if (name === 'objc_getClass') return () => ++pointer;
      if (name === 'sel_registerName') return (selector: string) => {
        const id = ++pointer; selectors.set(id, selector); return id;
      };
      return (receiver: number, selector: number) => {
        const method = selectors.get(selector) || '';
        messages.push({ receiver, selector: method });
        if (method === 'window') return 50;
        if (method === 'contentView') return 60;
        if (method === 'superview') return 70;
        if (method === 'init') return receiver;
        return ++pointer;
      };
    },
  };
  const nativeWindowHandle = Buffer.alloc(8);
  nativeWindowHandle.writeBigUInt64LE(1n);
  const host = f.playback.createNativeViewHost({
    load: () => library, struct: () => ({}),
  } as never, {
    isDestroyed: () => destroyed, getNativeWindowHandle: () => nativeWindowHandle,
    getContentSize: () => [1000, 700], setBackgroundColor: () => undefined,
  } as never);
  messages.length = 0;
  destroyed = true;
  host.destroy();
  assert.equal(messages.some((message) => message.receiver === 50), false);
  assert.equal(messages.filter((message) => message.selector === 'release').length, 2);
  const count = messages.length;
  host.destroy();
  assert.equal(messages.length, count);
});

for (const operation of ['replay', 're-arm']) {
  test(`failed ${operation} stop retains the native view and media instead of freeing a live drawable`, async () => {
    const f = fixture();
    const first = f.start();
    if (operation === 're-arm') first.session.rearmNativeVideoOutput();
    else {
      const player = f.players.get(first.player);
      assert.ok(player); player.state = 6;
      f.playback.commandLibVlcPlayback(first.sessionId, { type: 'seek', position: 4 });
    }
    await flush();
    await f.complete('stop', new Error('Native stop failed'));
    assert.equal(f.playback.stopLibVlcPlayback(), false);
    assert.equal(f.pending.length, 0);
    assert.equal(f.players.size, 1);
    assert.equal(f.views.get(1), true);
    assert.equal(f.events.some((event) => event.startsWith('media-release:')), false);
  });
}

test('shutdown waits for replaced sessions and releases the warm instance only after all players', async () => {
  const f = fixture(900);
  f.start();
  f.start();
  let finished = false;
  const quit = f.playback.stopAllLibVlcPlayback().then(() => { finished = true; });
  assert.equal(f.playback.startLibVlcPlayback(f.owner as never, 'toy.mkv').ok, false);
  await flush();
  assert.equal(finished, false);
  assert.equal(f.pending.filter((item) => item.name === 'stop').length, 2);
  while (f.pending[0]?.name !== 'warm-release') await f.complete(f.pending[0].name);
  assert.equal(f.players.size, 0);
  assert.equal(f.warmup.getWarmLibVlcInstance('/mock/libvlc'), null);
  assert.equal(finished, false);
  assert.equal(f.pending.length, 1);
  await f.complete('warm-release');
  await quit;
  assert.equal(finished, true);
  assert.equal(f.views.get(1), false);
  assert.equal(f.views.get(2), false);
  const count = f.events.length;
  await f.playback.stopAllLibVlcPlayback();
  assert.equal(f.events.length, count);
});

test('shutdown gives up at the timeout and retains the warm instance and view while stop is pending', async () => {
  const f = fixture(900);
  f.start();
  const quit = f.playback.stopAllLibVlcPlayback(15);
  assert.equal(f.playback.stopAllLibVlcPlayback(), quit);
  await quit;
  assert.equal(f.pending[0].name, 'stop');
  assert.equal(f.views.get(1), true);
  assert.equal(f.warmup.getWarmLibVlcInstance('/mock/libvlc'), 900);
  assert.equal(f.events.some((event) => event.startsWith('warm-release:')), false);
  await f.drain();
  assert.equal(f.views.get(1), false);
});

test('the shutdown deadline also bounds a warm instance release that does not complete', async () => {
  const f = fixture(900);
  const quit = f.playback.stopAllLibVlcPlayback(15);
  await flush();
  assert.equal(f.pending[0].name, 'warm-release');
  await quit;
  assert.equal(f.pending.length, 1);
  await f.drain();
});

test('shutdown settles a failed worker call while retaining its unreleased drawable', async () => {
  const f = fixture();
  f.start();
  const quit = f.playback.stopAllLibVlcPlayback(15);
  await flush();
  await f.complete('stop', new Error('Native stop failed'));
  await quit;
  assert.equal(f.views.get(1), true);
  assert.equal(f.pending.length, 0);
  assert.equal(f.events.some((event) => event.startsWith('player-release:')), false);
});

function quitFixture(f: ReturnType<typeof fixture>) {
  const app = new EventEmitter();
  const quits: boolean[] = [];
  const quit = () => {
    let prevented = false;
    app.emit('before-quit', { preventDefault: () => { prevented = true; } });
    quits.push(prevented);
  };
  Object.assign(app, { quit });
  const source = fs.readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  const block = source.slice(source.indexOf('let scannerQuitPending = false;'), source.indexOf('// Trim cold data'));
  assert.ok(block.includes("app.on('before-quit'"));
  const code = ts.transpileModule(block, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const noop = () => undefined;
  vm.runInNewContext(code, {
    app, console, activeScans: [], isAppShuttingDown: false,
    stremioPlayback: { dispose: () => undefined },
    torrentEngine: { dispose: () => undefined },
    stopAllLibVlcPlayback: () => f.playback.stopAllLibVlcPlayback(15),
    hasScannerProcesses: () => false, stopScannerProcesses: () => Promise.resolve(),
    releaseAllMediaSessions: noop, flushPairedDeviceTouches: noop, clearAllGuestProfiles: noop,
    clearUpdateQuitFallback: noop, destroyServerTray: noop, destroyLanDiscovery: noop, stopAllMpvPlayback: noop,
    stopUnifiedDesktopServer: () => Promise.resolve(), isUpdateInstalling: () => false,
    stopAllTranscodes: noop, stopUpdateCheckTimer: noop, getMediaServer: () => null, getLanMediaServer: () => null,
  });
  return { quit, quits };
}

test('before-quit defers exit and repeated quit requests until worker teardown returns', async () => {
  const f = fixture(900);
  f.start();
  const q = quitFixture(f);
  q.quit();
  q.quit();
  await flush();
  assert.deepEqual(q.quits, [true, true]);
  await f.drain();
  assert.deepEqual(q.quits, [true, true, false]);
});

test('before-quit resumes without blocking the event loop when teardown times out', async () => {
  const f = fixture(900);
  f.start();
  const q = quitFixture(f);
  q.quit();
  await f.playback.stopAllLibVlcPlayback();
  await flush();
  assert.deepEqual(q.quits, [true, false]);
  assert.equal(f.views.get(1), true);
  await f.drain();
});

function startupWarmupFixture(memoryGiB = 16) {
  const electronApp = Object.assign(new EventEmitter(), { isReady: () => false });
  const diagnostics: string[] = [];
  const timers = new Map<() => void, number>();
  const releases: number[] = [];
  let instances = 0;
  const libraryPath = '/mock/libvlc.dylib';
  const warmup = loadModule('libvlcWarmup', {
    electron: { app: electronApp, BrowserWindow: { getAllWindows: () => [] } },
    'node:fs': { statSync: (path: string) => path === libraryPath ? { isFile: () => true, isDirectory: () => false } : undefined },
    'node:os': { totalmem: () => memoryGiB * 1024 ** 3 }, 'node:path': path,
    koffi: { load: () => ({ func: (name: string) => name === 'libvlc_new'
      ? () => ++instances
      : (handle: number) => { releases.push(handle); } }) },
    './libvlcRuntimeConfig.ts': { LIBVLC_INSTANCE_ARGUMENTS: [] },
    './playbackDiagnostics.ts': { recordPlaybackDiagnostic: (event: string) => { diagnostics.push(event); } },
    './libvlcTeardown.ts': {
      callLibVlcAsync: (fn: (handle: number) => void, handle: number) => Promise.resolve(fn(handle)),
      trackLibVlcTeardown: (fn: () => Promise<void>) => fn(),
    },
  }, {
    process: { platform: 'darwin', arch: 'arm64', env: { LOOMTV_LIBVLC_PATH: libraryPath } },
    setTimeout: (callback: () => void, delay: number) => { timers.set(callback, delay); return callback; },
    clearTimeout: (callback: () => void) => { timers.delete(callback); },
  }) as typeof import('../src/main/libvlcWarmup.ts');
  const addWindow = () => {
    let visible = false;
    const window = Object.assign(new EventEmitter(), { isDestroyed: () => false, isVisible: () => visible });
    electronApp.emit('browser-window-created', {}, window);
    return {
      show: () => { visible = true; window.emit('show'); },
      close: () => { visible = false; window.emit('closed'); },
    };
  };
  return { electronApp, diagnostics, timers, releases, warmup, libraryPath, addWindow, tick() {
    for (const callback of [...timers.keys()]) {
      timers.delete(callback);
      callback();
    }
  } };
}

test('LibVLC waits for a visible playback window and releases the unused startup instance', async () => {
  const f = startupWarmupFixture();
  f.electronApp.emit('ready');
  assert.deepEqual(f.diagnostics, []);
  assert.equal(f.timers.size, 0);

  const window = f.addWindow();
  assert.equal(f.timers.size, 0);
  window.show();
  assert.deepEqual([...f.timers.values()], [2_000]);
  window.close();
  assert.equal(f.timers.size, 0);

  f.addWindow().show();
  f.addWindow().show();
  assert.equal(f.timers.size, 1);
  f.tick();
  assert.deepEqual(f.diagnostics, ['vlc.warmup.start', 'vlc.warmup.ready']);
  assert.deepEqual([...f.timers.values()], [120_000]);
  f.tick();
  await flush();
  assert.deepEqual(f.releases, [1]);
  assert.equal(f.warmup.getWarmLibVlcInstance(f.libraryPath), 2);
  assert.equal(f.timers.size, 0);
});

test('LibVLC keeps a borrowed startup instance and defers warmup on memory-constrained machines', async () => {
  const prepared = startupWarmupFixture();
  prepared.addWindow().show();
  prepared.tick();
  assert.equal(prepared.warmup.getWarmLibVlcInstance(prepared.libraryPath), 1);
  assert.equal(prepared.timers.size, 0);
  assert.deepEqual(prepared.releases, []);
  assert.equal(prepared.warmup.getWarmLibVlcInstance(prepared.libraryPath), 1);
  prepared.warmup.returnWarmLibVlcInstance(1);
  await prepared.warmup.releaseWarmLibVlcRuntime();
  assert.equal(prepared.timers.size, 0);
  assert.deepEqual(prepared.releases, []);
  prepared.warmup.returnWarmLibVlcInstance(1);
  assert.deepEqual([...prepared.timers.values()], [120_000]);
  assert.equal(prepared.warmup.getWarmLibVlcInstance(prepared.libraryPath), 1);
  assert.equal(prepared.timers.size, 0);
  prepared.warmup.returnWarmLibVlcInstance(1);
  prepared.tick();
  await flush();
  assert.deepEqual(prepared.releases, [1]);

  const onDemand = startupWarmupFixture(8);
  onDemand.addWindow().show();
  assert.equal(onDemand.timers.size, 0);
  assert.equal(onDemand.warmup.getWarmLibVlcInstance(onDemand.libraryPath), 1);
  onDemand.warmup.trimIdleLibVlcRuntime();
  assert.deepEqual(onDemand.releases, []);
  onDemand.warmup.returnWarmLibVlcInstance(1);
  onDemand.warmup.trimIdleLibVlcRuntime();
  await flush();
  assert.equal(onDemand.timers.size, 0);
  assert.deepEqual(onDemand.releases, [1]);
  assert.equal(onDemand.warmup.getWarmLibVlcInstance(onDemand.libraryPath), 2);
});

test('VLC resumes without flushing the first pictures while its opening clock still reports zero', async () => {
  const f = fixture();
  const first = f.start(31.125, '/Users/test/episode.mkv');
  const player = f.players.get(first.player);
  assert.ok(player);
  assert.ok(f.mediaOptions.includes(':start-time=31.125'));
  player.positionMs = 0;
  player.state = 2;
  f.poll();
  player.state = 3;
  f.poll();
  assert.equal(f.sent.at(-1)?.position, undefined);
  f.advance(260);
  player.positionMs = 31300;
  f.poll();
  assert.equal(f.sent.at(-1)?.position, 31.3);
  assert.equal(f.events.some(event => event.startsWith('seek:')), false);
  assert.equal(f.mediaOptions.at(-1), ':start-time=0');
  f.playback.stopLibVlcPlayback();
  await f.drain();
});

test('an ignored VLC start time falls back once, and a new jump supersedes resume', async () => {
  const f = fixture();
  for (const superseded of [false, true]) {
    const first = f.start(31, '/Users/test/episode.mkv');
    const player = f.players.get(first.player);
    assert.ok(player);
    player.positionMs = 0;
    f.poll();
    if (superseded) f.playback.commandLibVlcPlayback(first.sessionId, { type: 'seek', position: 9, seekId: 1 });
    else f.advance(500);
    f.poll();
    f.poll();
    const expected = superseded ? 9 : 31;
    assert.equal(f.sent.at(-1)?.position, expected);
    assert.deepEqual(f.events.filter(event => event.startsWith(`seek:${first.player}:`)), [
      `seek:${first.player}:${expected * 1000}`,
    ]);
    f.playback.stopLibVlcPlayback();
    await f.drain();
  }
});

test('resume and rapid seeks never acknowledge an old VLC clock as the new position', async () => {
  const f = fixture();
  const first = f.start(31, '/Users/test/episode.mkv');
  assert.ok(f.mediaOptions.includes(':file-caching=150'));
  assert.equal(f.mediaOptions.includes(':avcodec-threads=4'), process.arch === 'arm64');
  const player = f.players.get(first.player);
  assert.ok(player);
  f.poll();
  assert.equal(player.positionMs, 31000);
  assert.equal(f.sent.at(-1)?.status, 'loading');
  player.positionMs = 0;
  f.poll();
  assert.equal(f.sent.at(-1)?.status, 'loading');
  player.positionMs = 31000;
  f.poll();
  assert.equal(f.sent.at(-1)?.position, 31);
  for (const position of [12, 45]) f.playback.commandLibVlcPlayback(first.sessionId, { type: 'seek', position });
  player.positionMs = 12000;
  f.poll();
  assert.equal(f.sent.at(-1)?.position, 31);
  player.positionMs = 45000;
  f.poll();
  assert.equal(f.sent.at(-1)?.position, 45);
  f.playback.commandLibVlcPlayback(first.sessionId, { type: 'seek', position: 54, seekId: 4 });
  player.state = 2;
  player.positionMs = 51000;
  f.advance(48);
  f.poll();
  assert.deepEqual([...f.intervals.values()], [16], 'a slow input must leave the fast seek cadence');
  f.advance(752);
  f.poll();
  assert.equal(f.sent.at(-1)?.status, 'loading');
  assert.equal(f.sent.at(-1)?.seekId, undefined);
  assert.equal(f.sent.at(-1)?.position, 45);
  player.state = 3;
  f.poll();
  assert.equal(f.sent.at(-1)?.seekId, 4);
  assert.equal(f.sent.at(-1)?.position, 51, 'a keyframe-only source must eventually publish its real position');
  f.mediaOptions.length = 0;
  f.start(0, '/Volumes/NAS/episode.mkv');
  assert.ok(!f.mediaOptions.some(option => option.startsWith(':file-caching=')));
  assert.ok(!f.mediaOptions.some(option => option.startsWith(':avcodec-threads=')));
  f.playback.stopLibVlcPlayback();
  await f.drain();
});

test('a stopped video stays behind the renderer until it has repainted', async () => {
  const f = fixture();
  f.holdSurfaces();
  f.start();
  f.hiddenViews.clear();
  f.playback.stopLibVlcPlayback();
  await f.drain();
  assert.equal(f.hiddenViews.has(1), false, 'hiding it early shows the desktop through the window');
  assert.equal(f.views.get(1), true);
  f.elapseSurfaceHold();
  assert.equal(f.hiddenViews.has(1), true);
  assert.equal(f.views.get(1), false);
});
