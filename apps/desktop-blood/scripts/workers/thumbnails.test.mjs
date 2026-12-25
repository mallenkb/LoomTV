import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cacheName, prune, thumbnails } from './thumbnails.mjs';

function setup(t) {
  const base = mkdtempSync(join(tmpdir(), 'loom-frames-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const folder = join(base, 'loomtv-blood/thumbnails');
  const file = join(base, 'test.mp4');
  writeFileSync(file, 'sample');
  return { base, folder, file };
}

test('thumbnails reuse cached pictures until a video changes', async t => {
  const { folder, file } = setup(t);
  let count = 0;
  const capture = async () => { count++; return Buffer.from('image'); };
  const request = { folder, paths: [file, 'https://example.invalid/video.mkv', './relative.mp4'] };
  const { results } = await thumbnails(request, capture);
  assert.ok(existsSync(results[0].image));
  assert.equal(results[1].image, '');
  assert.equal(results[2].image, '');
  assert.deepEqual((await thumbnails(request, capture)).results, results);
  assert.equal(count, 1);
  writeFileSync(file, 'different size');
  assert.notEqual((await thumbnails(request, capture)).results[0].image, results[0].image);
  assert.equal(count, 2);
});

test('pruning only removes generated frames within the cache', t => {
  const { folder, file, base } = setup(t);
  const key = cacheName(file, { mtimeMs: 123, size: 17 });
  const dir = join(folder, key.slice(0, 2));
  mkdirSync(dir, { recursive: true });
  const frame = join(folder, key);
  writeFileSync(frame, 'image');
  const keep = join(dir, 'other.jpg');
  writeFileSync(keep, 'other');
  const outside = join(base, 'other');
  mkdirSync(outside);
  const linked = join(outside, 'a'.repeat(64) + '.jpg');
  writeFileSync(linked, 'other');
  symlinkSync(outside, join(folder, key.startsWith('00') ? '01' : '00'), 'dir');
  assert.equal(prune(folder, 0), 1);
  assert.ok(!existsSync(frame) && existsSync(keep) && existsSync(linked));
});

test('bad files keep their placeholder and invalid cache folders are refused', async t => {
  const { base, file, folder } = setup(t);
  const capture = async () => { throw new Error('No frame'); };
  const result = await thumbnails({ folder, paths: [file] }, capture);
  assert.equal(result.results[0].image, '');
  await assert.rejects(thumbnails({ folder: base, paths: [file] }, capture));
});
