import assert from 'node:assert/strict';
import { test } from 'node:test';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { commit, organize, plan } from './organize.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'loom-organize-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'Media');
  mkdirSync(dir);
  const path = join(dir, 'Movie.mkv');
  const request = { path, roots: [dir], folder: '', title: 'Film', year: '2024', episode: '', episode_title: '' };
  for (const file of ['Movie.mkv', 'Movie.en.forced.srt', 'Movie-poster.jpg', 'Movie.nfo', 'Movie2.srt', 'poster.jpg']) {
    writeFileSync(join(dir, file), file);
  }
  return { root, dir, request };
}

test('organizer only moves the approved video and its matching files', t => {
  const { dir, request } = fixture(t);
  const original = readdirSync(dir);
  const preview = organize(request);
  assert.deepEqual(readdirSync(dir), original);
  assert.equal(preview.files.length, 4);
  const result = organize({ ...request, apply: true, approval: preview.approval });
  assert.equal(result.error, undefined);
  assert.deepEqual(readdirSync(dir).sort(), ['Film (2024).mkv', 'Film (2024).en.forced.srt',
    'Film (2024)-poster.jpg', 'Film (2024).nfo', 'Movie2.srt', 'poster.jpg'].sort());
  assert.equal(readFileSync(join(dir, 'Film (2024).en.forced.srt'), 'utf8'), 'Movie.en.forced.srt');
});

test('organizer refuses stale or conflicting previews and preserves existing targets', t => {
  const { dir, request } = fixture(t);
  const { approval } = organize(request);
  writeFileSync(join(dir, 'Movie.nfo'), 'edited');
  assert.match(organize({ ...request, apply: true, approval }).error, /changed/);
  const preview = plan(request);
  const conflict = join(dir, 'Film (2024).nfo');
  writeFileSync(conflict, 'preserve');
  const before = readdirSync(dir);
  assert.throws(() => commit(preview), /canceled/);
  assert.match(organize(request).error, /already exists/);
  assert.deepEqual(readdirSync(dir), before);
  assert.equal(readFileSync(conflict, 'utf8'), 'preserve');
});

test('organizer restores originals after a partial unlink failure', t => {
  const { dir, request } = fixture(t);
  const before = readdirSync(dir);
  let removed = 0;
  assert.throws(() => commit(plan(request), {
    linkSync,
    unlinkSync(path) {
      if (++removed === 2) throw new Error('synthetic error');
      unlinkSync(path);
    },
  }), /originals are intact/);
  assert.deepEqual(readdirSync(dir), before);
  for (const name of before) assert.equal(readFileSync(join(dir, name), 'utf8'), name);
});

test('organizer rejects shared sidecars, symlinks and destinations outside the library', t => {
  const { root, dir, request } = fixture(t);
  assert.match(organize({ ...request, folder: root }).error, /inside/);
  const folder = join(dir, 'alias');
  symlinkSync(root, folder, 'junction');
  assert.ok(organize({ ...request, folder }).error);
  writeFileSync(join(dir, 'Movie.mp4'), 'other');
  assert.match(organize(request).error, /Multiple videos/);
});

test('organizer moves a matching set to an existing library folder without renaming', t => {
  const { dir, request } = fixture(t);
  const folder = join(dir, 'Films');
  mkdirSync(folder);
  const move = { ...request, folder };
  const { approval } = organize(move);
  assert.equal(organize({ ...move, apply: true, approval }).error, undefined);
  assert.equal(readFileSync(join(folder, 'Movie.mkv'), 'utf8'), 'Movie.mkv');
  assert.deepEqual(readdirSync(dir).sort(), ['Films', 'Movie2.srt', 'poster.jpg']);
});
