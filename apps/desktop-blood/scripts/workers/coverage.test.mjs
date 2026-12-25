import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coverage, playbackCoverage } from './coverage.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'loom-coverage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'Library');
  mkdirSync(root);
  const path = join(root, 'Show.S01E02.mkv'), peer = join(root, 'Show.S01E03.mkv');
  writeFileSync(path, 'one');
  writeFileSync(peer, 'two');
  return { root, path, peer, cache: join(dir, 'loomtv-blood', 'coverage'), profile: 'Adult',
    duration: 0, opening: 0, intro: true, recap: true, credits: true, automatic: true };
}

const probe = async () => 1500;
const ranges = [{ kind: 'intro', begin: 10, until: 30 }];

test('analysis cache is reused for playback and isolated by profile, settings, file and peer', async t => {
  const req = fixture(t);
  let calls = 0;
  const detect = async request => {
    calls++;
    assert.equal(request.duration, 1500);
    return ranges;
  };
  assert.deepEqual(await coverage(req, detect, probe), { found: 1, cached: false });
  assert.deepEqual(await coverage(req, detect, probe), { found: 1, cached: true });
  assert.equal(calls, 1);
  assert.deepEqual(playbackCoverage({ ...req, duration: 1500, opening: 1500 }), ranges);
  assert.equal(playbackCoverage({ ...req, profile: 'Other' }), null);
  assert.equal(playbackCoverage({ ...req, intro: false }), null);
  assert.equal(playbackCoverage({ ...req, duration: 1300 }), null);
  const entries = readdirSync(req.cache);
  assert.equal(entries.length, 1);
  assert.ok(!readFileSync(join(req.cache, entries[0]), 'utf8').includes(req.path));
  writeFileSync(req.peer, 'new peer');
  assert.equal(playbackCoverage(req), null);
  assert.equal((await coverage(req, detect, probe)).cached, false);
  writeFileSync(req.path, 'new file');
  assert.equal(playbackCoverage(req), null);
  await coverage(req, detect, probe);
  await coverage({ ...req, automatic: false }, detect, probe);
  assert.equal(calls, 4);
});

test('remote and escaped paths never reach the decoder', async t => {
  const req = fixture(t);
  const outside = join(req.root, '..', 'other.mp4');
  writeFileSync(outside, 'fixture');
  const rejected = [{ path: 'https://example.invalid/a.mp4' }, { peer: outside }, { path: outside }, { path: req.root }];
  if (process.platform !== 'win32') {
    const link = join(req.root, 'linked.mkv');
    symlinkSync(outside, link);
    rejected.push({ path: link });
  }
  let probes = 0;
  for (const invalid of rejected) {
    await assert.rejects(coverage({ ...req, ...invalid }, async () => ranges, async () => { probes++; return 1500; }));
  }
  assert.equal(probes, 0);
});

test('cancellation, changed files and disabled ranges cannot write new suggestions', async t => {
  const req = fixture(t);
  const controller = new AbortController();
  await assert.rejects(coverage(req, async () => { controller.abort(); return ranges; }, probe, controller.signal));
  await assert.rejects(coverage({ ...req, intro: false }, async () => ranges, probe));
  await assert.rejects(coverage(req, async () => { writeFileSync(req.path, 'edited'); return ranges; }, probe));
  assert.deepEqual(readdirSync(req.cache), []);
});

test('custom lengths invalidate cached suggestions and keep movie credits independent', async t => {
  const req = fixture(t);
  const detect = async () => [...ranges, { kind: 'credits', begin: 1000, until: 1500 }];
  await coverage(req, detect, probe);
  assert.deepEqual(playbackCoverage(req), ranges);
  req.limits = { intro: { minimum: 21, maximum: 90 } };
  assert.equal(playbackCoverage(req), null);
  assert.deepEqual(await coverage(req, detect, probe), { found: 0, cached: false });
  assert.deepEqual(playbackCoverage(req), []);
  req.movie = true;
  assert.equal(playbackCoverage(req), null);
  assert.deepEqual(await coverage(req, detect, probe), { found: 1, cached: false });
  assert.deepEqual(playbackCoverage(req), [{ kind: 'credits', begin: 1000, until: 1500 }]);
});
