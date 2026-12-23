import assert from 'node:assert/strict';
import test from 'node:test';
import type { WebContents } from 'electron';
import type { KoffiRuntime } from '../src/main/libvlcPlayback.ts';
import { createOutputProbe } from '../src/main/libvlcPerformance.ts';
import { LibVlcDiagnostics, readLibVlcDiagnostics } from '../src/main/libvlcDiagnostics.ts';

test('VLC counters are scoped to the current player, owner and session', () => {
  const owner = {} as WebContents;
  const first = new LibVlcDiagnostics();
  const second = new LibVlcDiagnostics();
  let reads = 0;
  const counters = {
    mediaGetStats: (_media: number | bigint | null, buffer: Buffer) => {
      reads++;
      buffer.writeUInt32LE(35, 24);
      buffer.writeUInt32LE(33, 32);
      buffer.writeUInt32LE(2, 36);
      return 1;
    },
  };
  try {
    first.start(owner, 'one', '3.0.23', 1n, 2n, counters);
    assert.equal(readLibVlcDiagnostics({} as WebContents, 'one'), null);
    assert.equal(readLibVlcDiagnostics(owner, 'two'), null);
    assert.equal(reads, 0);
    const current = readLibVlcDiagnostics(owner, 'one');
    assert.equal(current?.decoded, 35);
    assert.equal(current?.displayed, 33);
    assert.equal(current?.lost, 2);
    first.setPlayer(null);
    assert.equal(readLibVlcDiagnostics(owner, 'one'), null);
    second.start(owner, 'two', '4.0.0', 3n, 4n, counters);
    first.stop();
    const other = readLibVlcDiagnostics(owner, 'two');
    assert.ok(other);
    assert.equal(other.displayed, undefined);
    assert.equal(reads, 1);
  } finally {
    first.stop();
    second.stop();
  }
  assert.equal(readLibVlcDiagnostics(owner, 'two'), null);
});

test('VLC diagnostics separate startup and seek flushes from sustained rebuffering', () => {
  let now = 0;
  const session = new LibVlcDiagnostics(() => now);
  const owner = {} as WebContents;
  try {
    session.start(owner, 'one', '3.0.23', 1n, 2n, {});
    session.state(2);
    now = 2000;
    assert.equal(session.buffering, false);
    session.state(3);
    session.seek();
    session.state(2);
    now += 500;
    session.state(2);
    assert.equal(session.buffering, false);
    session.state(3);
    session.acknowledgeSeek();
    session.state(2);
    now += 399;
    assert.equal(session.buffering, false);
    now++;
    assert.equal(session.buffering, true);
    now += 400;
    session.state(3);
    const status = readLibVlcDiagnostics(owner, 'one');
    assert.equal(status?.startupMs, 2000);
    assert.equal(status?.seekMs, 500);
    assert.equal(status?.stalls, 1);
    assert.equal(status?.bufferingMs, 800);
    assert.equal(session.buffering, false);
  } finally {
    session.stop();
  }
});

test('VLC reports the direct share of submitted frames and supports older plugins', {
  skip: process.platform !== 'darwin' || Boolean(process.env.LOOMTV_LIBVLC_PLUGIN_PATH),
}, () => {
  const runtime = { source: 'bundled', version: '3.0.23', libraryPath: '/test/lib/libvlc.dylib' };
  const counters = new Map([
    ['loom_vlc_presented_frames', 120],
    ['loom_vlc_total_render_us', 24_000],
  ]);
  let loads = 0;
  const koffi = {
    load() {
      loads++;
      return {
        func(name: string) {
          if (!counters.has(name)) throw new Error('Optional symbol missing');
          return () => counters.get(name);
        },
      };
    },
  } as unknown as KoffiRuntime;
  const legacy = createOutputProbe(koffi, runtime);
  assert.ok(legacy);
  assert.equal(legacy().directPercent, undefined);
  assert.equal(legacy().fallbacks, undefined);
  assert.equal(legacy().prepareMs, undefined);
  assert.equal(loads, 2);
  counters.set('loom_vlc_direct_frames', 90);
  counters.set('loom_vlc_metal_frames', 28);
  counters.set('loom_vlc_metal_late', 2);
  counters.set('loom_vlc_total_prepare_us', 12_000);
  counters.set('loom_vlc_late_frames', 3);
  counters.set('loom_vlc_surface_bytes', 8192);
  counters.set('loom_vlc_device_gpu_percent', 27);
  const probe = createOutputProbe(koffi, runtime);
  assert.ok(probe);
  const first = probe();
  assert.equal(first.directPercent, 75);
  assert.equal(first.metalFrames, 28);
  assert.equal(first.metalLate, 2);
  assert.equal(first.prepareMs, 0.1);
  assert.equal(first.lateFrames, 3);
  assert.equal(first.surfaceBytes, 8192);
  assert.equal(first.deviceGpuPercent, 27);
  counters.set('loom_vlc_device_gpu_percent', -1);
  assert.equal(probe().deviceGpuPercent, undefined);
  counters.set('loom_vlc_device_gpu_percent', 101);
  assert.equal(probe().deviceGpuPercent, undefined);
  counters.set('loom_vlc_device_gpu_percent', 0);
  assert.equal(probe().deviceGpuPercent, 0);
  counters.set('loom_vlc_direct_frames', 121);
  assert.equal(probe().directPercent, 100);
  counters.set('loom_vlc_presented_frames', 130);
  counters.set('loom_vlc_total_prepare_us', 16_000);
  assert.equal(probe().prepareMs, 0.4);
  assert.equal(probe().prepareMs, undefined);
  counters.set('loom_vlc_presented_frames', 0);
  assert.equal(probe().directPercent, undefined);
  assert.equal(loads, 4);
});

test('VLC reports a frame count per fallback reason, even as direct submissions advance', {
  skip: process.platform !== 'darwin' || Boolean(process.env.LOOMTV_LIBVLC_PLUGIN_PATH),
}, () => {
  const runtime = { source: 'bundled', version: '3.0.23', libraryPath: '/test/lib/libvlc.dylib' };
  const counts = [1, 2, 3, 4, 5, 6, 7];
  const koffi = {
    load() {
      return {
        func(name: string, type: string, args: string[]) {
          if (name === 'loom_vlc_presented_frames') return () => 99;
          if (name === 'loom_vlc_direct_frames') return () => 72;
          if (name !== 'loom_vlc_fallback_count') throw new Error('Optional symbol missing');
          return (reason: number) => {
            assert.equal(type, 'uint64_t');
            assert.deepEqual(args, ['unsigned int']);
            return BigInt(counts[reason]);
          };
        },
      };
    },
  } as unknown as KoffiRuntime;
  const probe = createOutputProbe(koffi, runtime);
  assert.ok(probe);
  const first = probe();
  assert.equal(first.directPercent, 72);
  assert.deepEqual(first.fallbacks, [
    { reason: 'format', frames: 1 },
    { reason: 'color', frames: 2 },
    { reason: 'geometry', frames: 3 },
    { reason: 'subtitle', frames: 4 },
    { reason: 'backpressure', frames: 5 },
    { reason: 'display', frames: 6 },
    { reason: 'interlaced', frames: 7 },
  ]);
  counts.fill(0);
  assert.deepEqual(probe().fallbacks, []);
  assert.equal(probe().directPercent, 100);
});

test('VLC samples shared graphics process memory only with an active panel and resets stalls on replacement', () => {
  let now = 0;
  let reads = 0;
  const owner = {} as WebContents;
  const session = new LibVlcDiagnostics(() => now);
  try {
    session.start(owner, 'one', '3.0.23', 1n, 2n, {}, () => {
      if (reads++) throw new Error('GPU process restarted');
      return 512;
    });
    session.state(3);
    session.state(2);
    now = 500;
    assert.equal(reads, 0);
    assert.equal(readLibVlcDiagnostics(owner, 'one')?.gpuProcessRssBytes, 512);
    assert.equal(readLibVlcDiagnostics(owner, 'one')?.gpuProcessRssBytes, 512);
    assert.equal(reads, 1);
    session.setPlayer(null);
    now = 10_000;
    session.setPlayer(3n);
    const next = readLibVlcDiagnostics(owner, 'one');
    assert.equal(next?.gpuProcessRssBytes, undefined);
    assert.equal(next?.bufferingMs, 500);
    assert.equal(reads, 2);
  } finally {
    session.stop();
  }
});
