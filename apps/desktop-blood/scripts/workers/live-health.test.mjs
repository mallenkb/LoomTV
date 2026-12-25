import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { handle, isDue, nextHealth } from './live-health.mjs';
import { handle as live, healthFile, healthKey } from './live.mjs';
import { readJson } from './live-lib.mjs';

const dir = mkdtempSync(join(tmpdir(), 'loom-health-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const key = 'ab'.repeat(32);
const url = name => `https://tv.example/${name}.m3u8`;

test('a transient failure must repeat before a channel is hidden', () => {
  const dead = { outcome: 'dead', reason: 'HTTP 500', definitive: false, analyzed: false };
  const first = nextHealth(undefined, dead, 10);
  assert.deepEqual([first.failures, first.hidden], [1, false]);
  const second = nextHealth(first, dead, 20);
  assert.deepEqual([second.failures, second.hidden], [2, true]);
  assert.equal(nextHealth(undefined, { ...dead, definitive: true }, 10).hidden, true);
  const ok = nextHealth(second, { outcome: 'ok', analyzed: true }, 30);
  assert.deepEqual([ok.failures, ok.hidden, ok.analyzed], [0, false, 30]);
  assert.equal(nextHealth(ok, { outcome: 'inconclusive' }, 40), null);
  assert.equal(isDue(ok, 30), false);
  assert.equal(isDue(ok, 31), true);
  assert.equal(isDue(undefined, 0), true);
});

test('a sweep records working, frozen and failing channels once', async () => {
  const list = ['a', 'b', 'c', 'd'].map(name => `#EXTINF:-1,${name}\n${url(name)}`).join('\n');
  await live({ cmd: 'playlist', dir, key, id: 's1', url: 'https://lists.example/x' }, { fetch: async () => new Response(`#EXTM3U\n${list}`) });
  let checks = 0;
  const marker = name => ({ mediaUrl: url(name), lastSegment: '', sequence: 1, targetSeconds: 2, fetchedAt: Date.now() });
  const results = {
    a: { outcome: 'ok', analyzed: true, live: marker('a') },
    b: { outcome: 'ok', analyzed: true, live: marker('b') },
    c: { outcome: 'dead', reason: 'HTTP 500', definitive: false, analyzed: false },
    d: { outcome: 'ok', analyzed: true, live: null },
  };
  let waited = 0;
  const deps = {
    ffmpeg: '/fiction/ffmpeg', sleep: async ms => { waited = Math.max(waited, ms); },
    checks: {
      createFfmpegRunner: () => async () => ({}),
      checkIptvStream: async address => { checks += 1; return results[address.at(-6)]; },
      recheckLivePlaylist: async live => live.mediaUrl === url('a') ? 'advanced' : 'frozen',
    },
  };
  const input = { dir, key, ids: ['s1'], fresh: 1800 };
  assert.deepEqual(await handle(input, deps), { transient: 1, checked: 4 });
  assert.ok(waited > 25_000 && waited <= 30_000);
  const { streams, progress } = readJson(healthFile(dir));
  assert.equal(progress, null);
  assert.equal(streams[healthKey(url('a'))].status, 'ok');
  assert.equal(streams[healthKey(url('b'))].hidden, true);
  assert.equal(streams[healthKey(url('c'))].hidden, false);
  const state = await live({ cmd: 'state', dir, key, id: 's1', ids: ['s1'] });
  assert.equal(state.states, '1201');
  await handle(input, deps);
  assert.equal(checks, 4);
  assert.equal((await handle(input, { ...deps, ffmpeg: null })).unavailable, true);
});
