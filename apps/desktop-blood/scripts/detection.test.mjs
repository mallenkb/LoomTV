// No media, app process, network or user library. Exercise the same packaged
// JS algorithms using synthetic feature vectors and subtitle timing fixtures.
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const stage = mkdtempSync(join(tmpdir(), 'loom-detection-'));
after(() => rmSync(stage, { recursive: true, force: true }));
const target = join(stage, 'Contents/Resources/Server');
mkdirSync(target, { recursive: true });
execFileSync(process.execPath, [join(import.meta.dirname, 'detection-package.mjs'), stage]);
const { matchTheme, recapFromCaptions, analyze } = await import(pathToFileURL(join(target, 'detection.mjs')));

function vectors(seed, n) {
  return Array.from({ length: n }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  });
}

test('a repeated 30-second theme matches at different offsets', () => {
  const theme = vectors(61, 240);
  const first = [...vectors(23, 96), ...theme, ...vectors(199, 200)];
  const second = [...vectors(311, 120), ...theme, ...vectors(991, 120)];
  assert.deepEqual(matchTheme(first, second), { kind: 'intro', begin: 12, until: 42, begin_ms: 12000, until_ms: 42000 });
});

test('short, flat and unrelated signatures do not produce skip prompts', () => {
  const flat = Array(300).fill(0);
  assert.equal(matchTheme(flat, flat), null);
  assert.equal(matchTheme(vectors(55, 100), vectors(55, 100)), null);
  assert.equal(matchTheme(vectors(55, 300), vectors(67, 300)), null);
});

test('a recap cue needs an independent, plausible end', () => {
  const cue = '1\r\n00:00:04,000 --> 00:00:06,000\r\nPreviously on Example\r\n';
  assert.deepEqual(recapFromCaptions(cue, 85), { kind: 'recap', begin: 4, until: 85, begin_ms: 4000, until_ms: 85000 });
  for (const end of [undefined, NaN, 0, 11, 181]) assert.equal(recapFromCaptions(cue, end), null);
  assert.equal(recapFromCaptions(cue.replace('Previously on', 'Welcome to'), 75), null);
  assert.equal(recapFromCaptions(cue.replace('00:00:04', '00:00:30'), 75), null);
});

test('remote, relative, too short and invalid sources never invoke a decoder', async () => {
  for (const path of ['https://example.invalid/video', 'relative.mkv']) {
    assert.deepEqual(await analyze({ path, duration: 600, credits: true }), []);
  }
  for (const duration of [-1, 50, 299, NaN, 90000]) {
    assert.deepEqual(await analyze({ path: join(stage, 'none'), duration, credits: true }), []);
  }
});

test('fingerprint matches keep frame boundaries instead of trimming both ends', () => {
  const theme = vectors(61, 240);
  const first = [...vectors(23, 97), ...theme, ...vectors(199, 200)];
  const second = [...vectors(311, 121), ...theme, ...vectors(991, 120)];
  assert.deepEqual(matchTheme(first, second), {
    kind: 'intro', begin: 12, until: 43, begin_ms: 12125, until_ms: 42125,
  });
});

test('subtitle cue and exact intro boundary both survive recap detection', () => {
  const cue = '1\r\n00:00:04,876 --> 00:00:06,000\r\nPreviously on Example\r\n';
  assert.deepEqual(recapFromCaptions(cue, 85.125), {
    kind: 'recap', begin: 4, until: 86, begin_ms: 4876, until_ms: 85125,
  });
  assert.equal(recapFromCaptions(cue, 14.875), null);
});
