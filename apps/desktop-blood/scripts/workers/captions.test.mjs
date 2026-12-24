import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, test } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'loom-captions-'));
after(() => rmSync(root, { recursive: true, force: true }));
execFileSync(process.execPath, [join(import.meta.dirname, '../workers-package.mjs'), root]);
const worker = join(root, 'Contents/Resources/Server/workers/captions.mjs');
const discover = video => JSON.parse(execFileSync(process.execPath, [worker], { input: JSON.stringify({ video }) }));

test('subtitle selection respects episode boundaries and matches language tags', () => {
  const dir = join(root, 'episodes');
  mkdirSync(join(dir, 'Subs', 'Show.S01E01'), { recursive: true });
  for (const file of ['Show.S01E01.mkv', 'Show.S01E01.en.forced.srt', 'Show.S01E010.srt',
    'Show.S01E02.ass', 'Show.S01E01.ini', '.Show.S01E01.srt', 'Subs/Show.S01E01.es.srt',
    'Subs/Show.S01E01/de.vtt', 'Subs/Show.S01E02.ass']) {
    writeFileSync(join(dir, file), 'sample');
  }
  writeFileSync(join(dir, 'Show.S01E01.empty.srt'), '');
  if (process.platform !== 'win32') {
    symlinkSync('Show.S01E02.ass', join(dir, 'Show.S01E01.link.ass'));
    symlinkSync('Subs', join(dir, 'Captions'));
  }
  const result = discover(join(dir, 'Show.S01E01.mkv'));
  assert.equal(result.truncated, false);
  assert.deepEqual(result.files.map(f => basename(f.path)).sort(),
    ['Show.S01E01.en.forced.srt', 'Show.S01E01.es.srt', 'de.vtt']);
  assert.ok(result.files.some(f => f.label.startsWith('English')));
  assert.ok(result.files.some(f => f.label.startsWith('Spanish')));
});

test('VobSub index and data appear as one subtitle choice', () => {
  const dir = join(root, 'movie');
  mkdirSync(dir);
  for (const ext of ['mp4', 'idx', 'sub']) writeFileSync(join(dir, 'Movie.' + ext), 'sample');
  const result = discover(join(dir, 'Movie.mp4'));
  assert.deepEqual(result.files.map(f => basename(f.path)), ['Movie.idx']);
});

test('invalid input never starts discovery', () => {
  for (const video of ['https://example.invalid/video.mp4', 'relative.mp4', root]) {
    const result = spawnSync(process.execPath, [worker], { input: JSON.stringify({ video }) });
    assert.equal(result.status, 1);
    assert.equal(result.stdout.length, 0);
  }
});
