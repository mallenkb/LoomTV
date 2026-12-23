import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { createLibraryMonitor } from '../src/main/libraryMonitor.ts';

test('automatic sync coalesces requests and waits for playback to end', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  let playing = true;
  const calls: string[][] = [];
  const root = path.resolve('missing-library-folder');
  const monitor = createLibraryMonitor(async (roots, sweep) => {
    assert.equal(sweep, true);
    calls.push(roots);
    return true;
  }, () => playing);
  t.after(() => monitor.stop());
  monitor.update([root], true);
  monitor.requestSweep();
  monitor.requestSweep();
  t.mock.timers.tick(3000);
  assert.deepEqual(calls, []);
  playing = false;
  t.mock.timers.tick(30_000);
  await Promise.resolve();
  assert.deepEqual(calls, [[root]]);
  monitor.stop();
  t.mock.timers.tick(60_000);
  assert.equal(calls.length, 1);
});

test('turning off automatic sync clears a scheduled scan', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  let scans = 0;
  const monitor = createLibraryMonitor(async () => { scans++; return true; });
  const root = path.resolve('missing-library-folder');
  monitor.update([root], true);
  monitor.requestSweep();
  monitor.update([root], false);
  monitor.requestSweep();
  t.mock.timers.tick(120_000);
  assert.equal(scans, 0);
  monitor.stop();
});
