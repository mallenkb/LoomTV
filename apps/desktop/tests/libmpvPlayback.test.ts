import assert from 'node:assert/strict';
import * as resumeRewind from '../src/shared/resumeRewind.ts';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import vm from 'node:vm';
import * as ts from 'typescript';
import type { MpvCommand, MpvPlaybackState, MpvStartOptions } from '../src/shared/desktopProtocol.ts';
import type { PlaybackViewport } from '../src/shared/playbackProtocol.ts';
import * as helpers from '../src/main/mpvPlaybackHelpers.ts';
import { restoreOffscreenTrack } from '../src/main/offscreenVideoRestore.ts';

function fixture(options: { bundledRuntime?: boolean; source?: string; startSeconds?: number; rejectStart?: boolean; start?: MpvStartOptions } = {}) {
  let nativeLoads = 0;
  let now = Date.now();
  const sent: Array<Partial<MpvPlaybackState>> = [];
  const powerStates: Array<Pick<MpvPlaybackState, 'status' | 'paused'>> = [];
  const intervals = new Map<() => void, number>();
  const queued: unknown[] = [];
  const commands: Array<{ requestId: number; args: unknown[] }> = [];
  const blurUpdates: string[] = [];
  const owner = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    send: (channel: string, state: Partial<MpvPlaybackState>) => { if (channel === 'mpv:state') sent.push(state); },
  });
  const runtime = {
    libraryPath: '/mock/libmpv',
    api: {
      create: () => 1, attach: () => 0,
      setSubtitleBlur: (_engine: number, layout: string) => { blurUpdates.push(layout); return 0; },
      command: (_engine: number, requestId: number, json: string) => {
        const args = JSON.parse(json);
        commands.push({ requestId, args });
        if (options.rejectStart && args[0] === 'set_property' && args[1] === 'options/start') return -1;
        return 0;
      },
      destroy: Object.assign(() => 0, {
        async: (_engine: number, done: (error: Error | null, result: number) => void) => done(null, 0),
      }),
      pollInto: (_engine: number, output: Buffer) => {
        if (queued.length === 0) return 0;
        return output.write(JSON.stringify(queued.splice(0)));
      },
    },
  };
  const dependencies: Record<string, unknown> = {
    '../shared/resumeRewind.ts': resumeRewind,
    electron: { BrowserWindow: {} },
    'node:crypto': { randomUUID: () => 'mpv-session' },
    'node:fs': options.bundledRuntime ? { ...fs, existsSync: () => true } : fs,
    'node:path': path, 'node:util': { isDeepStrictEqual },
    './offscreenVideoRestore.ts': { restoreOffscreenTrack },
    './playbackDiagnostics.ts': { recordPlaybackDiagnostic: () => undefined },
    './screenLock.ts': { isScreenLocked: () => false },
    './mpvPlaybackHelpers.ts': helpers,
    './libvlcPlayback.ts': {
      loadKoffi: () => { nativeLoads += 1; return {}; },
      createNativeViewHost: () => ({ drawable: 1, syncBounds: () => undefined, setVisible: () => undefined, destroy: () => undefined }),
    },
    './nativePlaybackPower.ts': {
      releaseNativePlaybackDisplaySleep: () => undefined,
      syncNativePlaybackDisplaySleep: (_id: string, state: Pick<MpvPlaybackState, 'status' | 'paused'>) => { powerStates.push(state); },
    },
  };
  const source = fs.readFileSync(new URL('../src/main/libmpvPlayback.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code + '\nmodule.exports.LibMpvSession = LibMpvSession;', {
    module, exports: module.exports, Buffer, console, Date: { now: () => now },
    process: options.bundledRuntime ? { ...process, defaultApp: false, env: {
      ...process.env, LOOMTV_DISABLE_LIBMPV: '',
      LOOMTV_LIBMPV_PATH: '/mock/libmpv', LOOMTV_LIBMPV_BRIDGE_PATH: '/mock/bridge',
    } } : process,
    require: (id: string) => { assert.ok(id in dependencies, `Unexpected dependency ${id}`); return dependencies[id]; },
    setInterval: (fn: () => void, ms: number) => { intervals.set(fn, ms); return { fn, unref: () => undefined }; },
    clearInterval: (timer: { fn: () => void }) => { intervals.delete(timer.fn); },
  });
  const { LibMpvSession, libMpvRuntimeSummary } = module.exports as {
    LibMpvSession: new (...args: unknown[]) => {
      command: (command: MpvCommand) => boolean;
      setViewport: (owner: unknown, viewport: PlaybackViewport) => boolean;
      stop: () => boolean;
    };
    libMpvRuntimeSummary: () => string;
  };
  const session = new LibMpvSession(runtime, owner, {}, options.source ?? 'toy.mkv',
    { startSeconds: options.startSeconds, ...options.start }, () => undefined);
  const poll = () => { for (const fn of [...intervals.keys()]) fn(); };
  const batch = (...messages: unknown[]) => { queued.push(...messages); poll(); };
  const event = (message: unknown) => batch(message);
  const ready = () => batch({ event: 'file-loaded' }, { event: 'playback-restart' });
  const property = (name: string, data: unknown) => event({ event: 'property-change', name, data });
  const lastRequest = (verb: string) => {
    const request = commands.findLast(({ args }) => args[0] === verb);
    assert.ok(request);
    return request;
  };
  const restart = () => {
    batch({ event: 'command-reply', request_id: lastRequest('seek').requestId },
      { event: 'seek' }, { event: 'playback-restart' });
    return lastRequest('get_seek_position').requestId;
  };
  const land = (position: number) => event({ event: 'get-property-reply', request_id: restart(), data: position });
  return { session, sent, powerStates, intervals, poll, batch, event, ready, property, blurUpdates, owner,
    commands, lastRequest, restart, land, advance: (ms: number) => { now += ms; poll(); },
    runtimeSummary: libMpvRuntimeSummary, nativeLoads: () => nativeLoads };
}

test('startup logging detects bundled mpv without loading native libraries', () => {
  const f = fixture({ bundledRuntime: true });
  const before = f.nativeLoads();
  assert.match(f.runtimeSummary(), /detected.*loaded on demand/);
  assert.equal(f.nativeLoads(), before);
  f.session.stop();
});

test('libmpv resumes local files before loading and falls back to the post-load seek when needed', () => {
  const local = path.resolve('toy.mkv');
  const remote = 'https://example.com/toy.mkv';
  const originalStartup = (source: string) => fixture({ source, startSeconds: 7 });
  const file = originalStartup(local);
  assert.deepEqual(file.commands.slice(-2).map(({ args }) => args), [
    ['set_property', 'options/start', '7'], ['loadfile', local, 'replace'],
  ]);
  file.event({ event: 'file-loaded' });
  assert.ok(file.commands.every(({ args }) => args[0] !== 'seek'));
  file.session.stop();

  for (const f of [originalStartup(remote), fixture({ source: local, startSeconds: 7, rejectStart: true })]) {
    assert.equal(f.commands.at(-1)?.args[0], 'loadfile');
    f.event({ event: 'file-loaded' });
    assert.deepEqual(f.lastRequest('seek').args, ['seek', 7, 'absolute+exact']);
    f.event({ event: 'playback-restart' });
    assert.equal(f.sent.at(-1)?.status, 'loading');
    f.land(7);
    assert.equal(f.sent.at(-1)?.status, 'ready');
    f.session.stop();
  }
});

test('libmpv applies audio preferences before load and reports ready after playback restarts', () => {
  const f = fixture({ start: { audioLanguage: 'jpn', audioTrackId: 2, muted: true } });
  assert.deepEqual(f.commands.map(({ args }) => args), [
    ['set_property', 'options/volume', 100], ['set_property', 'options/mute', true],
    ['set_property', 'options/speed', 1], ['set_property', 'options/alang', 'jpn'],
    ['set_property', 'options/aid', 2], ['loadfile', 'toy.mkv', 'replace'],
  ]);
  f.event({ event: 'file-loaded' });
  assert.equal(f.sent.at(-1)?.status, 'loading');
  f.session.command({ type: 'set-paused', paused: true });
  f.property('pause', true);
  f.event({ event: 'playback-restart' });
  assert.equal(f.sent.at(-1)?.status, 'ready');
  assert.equal(f.sent.at(-1)?.paused, true);
  f.session.stop();
});

test('libmpv redraws subtitle blur only after its layout changes', () => {
  const f = fixture();
  const viewport = { x: 0, y: 0, width: 1280, height: 720 };
  const blur = { radius: 12, cornerRadius: 4, lines: [{ x: 10, y: 10, width: 40, height: 10 }] };
  assert.equal(f.session.setViewport(f.owner, viewport), true);
  assert.equal(f.session.setViewport(f.owner, { ...viewport, subtitleBlur: blur }), true);
  assert.equal(f.session.setViewport(f.owner, { ...viewport, x: 12, subtitleBlur: blur }), true);
  assert.equal(f.session.setViewport(f.owner, viewport), true);
  assert.equal(f.blurUpdates.length, 2);
  assert.equal(f.blurUpdates.at(-1), 'null');
  f.session.stop();
});

test('libmpv combines property changes in one poll and publishes settled seek and EOF samples', () => {
  const f = fixture();
  const property = (name: string, data: unknown) => ({ event: 'property-change', name, data });
  f.batch(
    { event: 'file-loaded' }, { event: 'playback-restart' }, property('duration', 120), property('time-pos', 3),
    property('demuxer-cache-duration', 20), property('paused-for-cache', true),
  );
  assert.equal(f.sent.length, 3);
  assert.equal(f.sent.at(-1)?.position, 3);
  assert.equal(f.sent.at(-1)?.duration, 120);
  assert.equal(f.sent.at(-1)?.diagnostics?.bufferSeconds, 20);
  assert.equal(f.sent.at(-1)?.diagnostics?.buffering, true);
  assert.equal(f.powerStates.length, 2);

  assert.equal(f.session.command({ type: 'seek', position: 3 }), true);
  const positionRequestId = f.restart();
  f.batch(property('paused-for-cache', false), property('time-pos', null),
    { event: 'get-property-reply', request_id: positionRequestId, data: 3 });
  f.batch(
    property('time-pos', 120),
    { event: 'end-file', reason: 'eof' },
  );
  assert.deepEqual(f.sent.slice(3).map(({ status, position }) => [status, position]), [
    ['ready', 3], ['ready', 120], ['ended', undefined],
  ]);
  assert.equal(f.sent[3].diagnostics?.buffering, false);
  assert.equal(f.powerStates.length, 3);
  f.session.stop();
});

test('libmpv sends no state or display-sleep sync for empty polls or unchanged paused properties', () => {
  const f = fixture();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].status, 'loading');
  assert.deepEqual([...f.intervals.values()], [16]);
  f.ready();
  f.property('pause', true);
  f.property('time-pos', 12);
  f.property('duration', 60);
  f.property('volume', 100);
  f.property('mute', false);
  f.property('speed', 1);
  const sends = f.sent.length;
  const syncs = f.powerStates.length;
  for (let index = 0; index < 100; index++) {
    f.poll();
    for (const [name, value] of [['pause', true], ['time-pos', 12], ['duration', 60], ['volume', 100], ['mute', false], ['speed', 1]]) {
      f.property(String(name), value);
    }
  }
  assert.equal(f.sent.length - sends, 0);
  assert.equal(f.powerStates.length - syncs, 0);
  f.session.stop();
});

test('libmpv sends each real property change once, including tracks, video size, diagnostics and cleared values', () => {
  const f = fixture();
  f.ready();
  const properties: Array<[string, unknown]> = [
    ['time-pos', 12], ['duration', 60], ['pause', true], ['volume', 50], ['speed', 1.5],
    ['track-list', [{ id: 1, type: 'video', codec: 'hevc', selected: true }]],
    ['track-list', [{ id: 1, type: 'video', codec: 'hevc', selected: false }]],
    ['track-list', [{ id: 1, type: 'video', codec: 'hevc', selected: false, title: 'Main' }]],
    ['track-list', []], ['video-params', { w: 1920, h: 1080 }],
    ['video-params', { w: 1280, h: 720 }], ['video-params', {}],
    ['hwdec-current', 'videotoolbox'], ['frame-drop-count', 2], ['decoder-frame-drop-count', 1],
    ['demuxer-cache-duration', 3], ['paused-for-cache', true], ['video-codec', 'hevc'],
    ['estimated-vf-fps', 24], ['hwdec-current', 'no'], ['hwdec-current', null],
    ['time-pos', null], ['duration', null], ['pause', false],
  ];
  for (const [name, value] of properties) {
    const before = f.sent.length;
    f.property(name, value);
    assert.equal(f.sent.length, before + 1, name);
    f.property(name, structuredClone(value));
    assert.equal(f.sent.length, before + 1, `Repeated ${name}`);
  }
  const beforeMute = f.sent.length;
  assert.equal(f.session.command({ type: 'set-muted', muted: true }), true);
  assert.equal(f.sent.length, beforeMute + 1);
  assert.equal(f.sent.at(-1)?.muted, true);
  f.property('mute', true);
  f.session.command({ type: 'set-muted', muted: true });
  assert.equal(f.sent.length, beforeMute + 1);
  f.session.stop();
  assert.equal(f.sent.at(-1)?.status, 'closed');
});

test('libmpv delivers EOF, resume, seek progress and error transitions after deduplicating unchanged state', () => {
  const f = fixture();
  f.ready();
  f.property('time-pos', 12);
  f.property('eof-reached', true);
  assert.equal(f.sent.at(-1)?.status, 'ended');
  assert.equal(f.sent.at(-1)?.paused, true);
  assert.deepEqual([...f.intervals.values()], [125]);
  const endedSends = f.sent.length;
  f.event({ event: 'end-file', reason: 'eof' });
  assert.equal(f.sent.length, endedSends);
  assert.equal(f.session.command({ type: 'set-paused', paused: false }), true);
  f.property('pause', false);
  assert.equal(f.sent.length, endedSends + 1);
  assert.equal(f.session.command({ type: 'seek', position: 5 }), true);
  f.property('eof-reached', false);
  f.land(5);
  assert.equal(f.sent.length, endedSends + 2);
  assert.equal(f.sent.at(-1)?.position, 5);
  const samePositionSyncs = f.powerStates.length;
  assert.equal(f.session.command({ type: 'seek', position: 5 }), true);
  f.land(5);
  assert.equal(f.sent.length, endedSends + 3);
  assert.equal(f.powerStates.length, samePositionSyncs);
  f.property('time-pos', 5);
  assert.equal(f.sent.length, endedSends + 3);
  f.event({ event: 'bridge-error', error: 'Playback failed' });
  assert.equal(f.sent.length, endedSends + 4);
  assert.equal(f.sent.at(-1)?.status, 'error');
  assert.equal(f.sent.at(-1)?.error, 'Playback failed');
  assert.equal(f.intervals.size, 0);
});

test('libmpv ignores superseded seek results and lands an exact seek after a preview at the same target', () => {
  const f = fixture();
  f.ready();
  f.property('time-pos', 1);
  assert.equal(f.session.command({ type: 'set-paused', paused: true }), true);
  f.property('pause', true);
  f.property('duration', 60);
  const beforeSeek = f.sent.length;
  assert.equal(f.session.command({ type: 'seek', position: 8, preview: true, seekId: 10 }), true);
  assert.deepEqual(f.lastRequest('seek').args, ['seek', 8, 'absolute+keyframes']);
  const previewPositionRequest = f.restart();
  assert.equal(f.session.command({ type: 'seek', position: 8, seekId: 11 }), true);
  assert.deepEqual(f.lastRequest('seek').args, ['seek', 8, 'absolute+exact']);
  f.batch(
    { event: 'get-property-reply', request_id: previewPositionRequest, data: 4 },
    { event: 'property-change', name: 'time-pos', data: 8 },
    { event: 'seek' }, { event: 'playback-restart' },
  );
  assert.equal(f.sent.length, beforeSeek);
  assert.equal(f.lastRequest('get_seek_position').requestId, previewPositionRequest);
  f.land(8.016);
  assert.equal(f.sent.length, beforeSeek + 1);
  assert.deepEqual(
    [f.sent.at(-1)?.position, f.sent.at(-1)?.seekId, f.sent.at(-1)?.paused],
    [8.016, 11, true],
  );
  assert.equal(f.session.command({ type: 'set-paused', paused: false, rewindSeconds: 4 }), true);
  assert.deepEqual(f.lastRequest('seek').args, ['seek', 8, 'absolute+exact']);
  f.session.command({ type: 'seek', position: 15, seekId: 12 });
  f.session.command({ type: 'set-paused', paused: true });
  f.session.command({ type: 'set-paused', paused: false, rewindSeconds: 4 });
  assert.deepEqual(f.lastRequest('seek').args, ['seek', 15, 'absolute+exact']);
  f.session.stop();
});

test('libmpv uses brief fast polls for exact seek submission and its decoded position', () => {
  const f = fixture();
  f.ready();
  f.property('pause', true);
  assert.deepEqual([...f.intervals.values()], [125]);
  assert.equal(f.session.command({ type: 'seek', position: 4, preview: true }), true);
  assert.deepEqual([...f.intervals.values()], [16]);
  assert.equal(f.session.command({ type: 'seek', position: 8, seekId: 1 }), true);
  assert.deepEqual([...f.intervals.values()], [4]);
  f.advance(100);
  assert.deepEqual([...f.intervals.values()], [16]);
  const request = f.restart();
  assert.deepEqual([...f.intervals.values()], [1]);
  f.poll();
  assert.deepEqual([...f.intervals.values()], [4]);
  f.event({ event: 'get-property-reply', request_id: request, data: 8 });
  assert.deepEqual([...f.intervals.values()], [16]);
  f.advance(500);
  assert.deepEqual([...f.intervals.values()], [125]);
  f.session.stop();
});

test('libmpv releases a rejected async seek and reports the last playback position', () => {
  const f = fixture();
  f.ready();
  f.property('time-pos', 1);
  assert.equal(f.session.command({ type: 'seek', position: 8, seekId: 1 }), true);
  f.batch(
    { event: 'property-change', name: 'time-pos', data: 2 },
    { event: 'command-reply', request_id: f.lastRequest('seek').requestId, error: 'command failed' },
  );
  assert.deepEqual([f.sent.at(-1)?.status, f.sent.at(-1)?.position, f.sent.at(-1)?.seekId], ['ready', 1, 1]);
  f.property('time-pos', 2);
  assert.equal(f.sent.at(-1)?.position, 2);
  f.session.stop();
});

test('libmpv ignores preview EOF, reports exact EOF and recovers after a seek away', () => {
  const f = fixture();
  f.ready();
  f.property('pause', true);
  f.property('duration', 30);
  f.property('time-pos', 1);
  assert.equal(f.session.command({ type: 'seek', position: 30, preview: true }), true);
  const previewPosition = f.restart();
  f.batch(
    { event: 'get-property-reply', request_id: previewPosition, data: 29.95 },
    { event: 'property-change', name: 'eof-reached', data: true },
  );
  assert.equal(f.sent.at(-1)?.status, 'ready');
  assert.equal(f.session.command({ type: 'seek', position: 30, seekId: 12 }), true);
  f.land(29.95);
  assert.deepEqual([f.sent.at(-1)?.status, f.sent.at(-1)?.seekId], ['ended', 12]);

  assert.equal(f.session.command({ type: 'seek', position: 4, seekId: 13 }), true);
  const exactPosition = f.restart();
  f.batch(
    { event: 'get-property-reply', request_id: exactPosition, data: 4 },
    { event: 'property-change', name: 'eof-reached', data: false },
  );
  assert.deepEqual(
    [f.sent.at(-1)?.status, f.sent.at(-1)?.position, f.sent.at(-1)?.seekId, f.sent.at(-1)?.paused],
    ['ready', 4, 13, true],
  );
  f.session.stop();
});

test('libmpv settles a terminal exact seek when end-file replaces playback-restart', () => {
  const f = fixture();
  f.ready();
  f.property('duration', 30);
  f.property('time-pos', 1);
  assert.equal(f.session.command({ type: 'seek', position: 30, seekId: 14 }), true);
  f.batch(
    { event: 'command-reply', request_id: f.lastRequest('seek').requestId },
    { event: 'end-file', reason: 'eof' },
  );
  assert.deepEqual(
    [f.sent.at(-1)?.status, f.sent.at(-1)?.position, f.sent.at(-1)?.seekId],
    ['ended', 30, 14],
  );
  f.session.stop();
});
