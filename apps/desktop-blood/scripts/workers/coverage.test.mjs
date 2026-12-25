import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coverage, maintainCoverage, playbackCoverage, playbackRanges, reviewCoverage } from './coverage.mjs';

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

function community(t) {
  const req = fixture(t);
  req.movie = false;
  req.skipdb = { enabled: true, imdb: 'tt1234567', season: 1, episode: 2,
    intro: true, recap: true, outro: true, preview: true };
  const calls = [];
  const deps = {
    now: Date.now(),
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    requestImpl: async (url, init, address, limit) => {
      calls.push({ url: url.href, headers: Object.fromEntries(new Headers(init.headers)), address, limit });
      return new Response(JSON.stringify(deps.payload), { status: deps.status ?? 200, headers: deps.headers });
    },
    payload: { match: 'exact', duration_ms: 1500000, adjusted: false, offset_ms: 500,
      intro: [11000, 91000], recap: { start_ms: 0, end_ms: 24000 },
      outro: { startMs: 1300100, endMs: 1450999 }, preview: [1460000, null] },
  };
  const play = (local = []) => playbackRanges({ ...req, duration: 1500 }, async () => local, undefined, deps);
  return { req, calls, deps, play };
}

test('SkipDB fills gaps only and shares its bounded cache between coverage and playback', async t => {
  const { req, calls, deps, play } = community(t);
  assert.deepEqual(await coverage(req, async () => ranges, probe, undefined, deps), { found: 4, cached: false });
  assert.deepEqual(playbackCoverage(req), ranges);
  assert.deepEqual(await play(), [...ranges,
    { kind: 'recap', begin: 0, until: 24, begin_ms: 0, until_ms: 24000, source: 'skipdb' },
    { kind: 'outro', begin: 1300, until: 1451, begin_ms: 1300100, until_ms: 1450999, source: 'skipdb' },
    { kind: 'preview', begin: 1460, until: 1500, begin_ms: 1460000, until_ms: 1500000, source: 'skipdb' },
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.skipdb.tv/api/segments?imdb_id=tt1234567&season=1&episode=2&duration=1500&adjust=none');
  assert.equal(calls[0].address, '93.184.216.34');
  assert.equal(calls[0].limit, 65536);
  assert.deepEqual(calls[0].headers, { accept: 'application/json', 'user-agent': 'LoomTV/skip-markers' });
  for (const file of readdirSync(req.cache)) {
    const text = readFileSync(join(req.cache, file), 'utf8');
    for (const privateValue of [req.root, req.profile, req.skipdb.imdb]) assert.ok(!text.includes(privateValue));
  }
  req.skipdb.enabled = false;
  assert.deepEqual(await play(), ranges);
  assert.equal(calls.length, 1);
});

test('SkipDB opt-out, malformed identifiers, disabled sections and untrusted paths cannot query', async t => {
  const { req, calls, play } = community(t);
  const original = req.skipdb;
  for (const patch of [{ enabled: false }, { enabled: 1 }, { imdb: 'tt1234567?path' }, { imdb: 'tt1234567:1:2' },
    { imdb: req.path }, { episode: 0 }, { season: -1 }, { intro: false, recap: false, preview: false, outro: false }]) {
    req.skipdb = { ...original, ...patch };
    assert.deepEqual(await play(), []);
  }
  req.skipdb = { ...original, recap: false, preview: false, outro: false };
  assert.deepEqual(await play(ranges), ranges);
  req.path = join(req.root, '..', 'outside.mkv');
  assert.deepEqual(await play(), []);
  assert.equal(calls.length, 0);
});

test('SkipDB movie lookups omit episode fields and enforce current length settings', async t => {
  const { req, calls, play } = community(t);
  req.movie = true;
  req.intro = req.recap = req.credits = false;
  req.skipdb.recap = false;
  req.limits = { preview: { minimum: 15, maximum: 30 }, outro: { minimum: 151, maximum: 300 } };
  assert.deepEqual(await play(), [{ kind: 'intro', begin: 11, until: 91, begin_ms: 11000, until_ms: 91000, source: 'skipdb' }]);
  assert.equal(calls[0].url, 'https://api.skipdb.tv/api/segments?imdb_id=tt1234567&duration=1500&adjust=none');
  req.limits = {};
  assert.equal((await play()).length, 3);
  assert.equal(calls.length, 1);
  req.profile = 'Another';
  await play();
  assert.equal(calls.length, 2);
});

test('SkipDB rejects incompatible runtimes and unknown match values, and expires negative results', async t => {
  const { calls, deps, play } = community(t);
  deps.payload.duration_ms = 1700000;
  assert.deepEqual(await play(), []);
  assert.deepEqual(await play(), []);
  assert.equal(calls.length, 1);
  deps.now += 12 * 3600000;
  deps.payload.duration_ms = 1500000;
  deps.payload.match = 'future-value';
  assert.deepEqual(await play(), []);
  deps.payload.match = 'partial';
  assert.equal((await play()).length, 4);
  assert.equal(calls.length, 3);
});

test('SkipDB retains usable markers across partial and empty refreshes, then expires stale entries', async t => {
  const { calls, deps, play } = community(t);
  const day = 24 * 3600000;
  assert.equal((await play()).length, 4);
  deps.now += 14 * day;
  deps.payload = { recap: null, intro: [0, 87000] };
  const partial = await play();
  assert.equal(partial.length, 4);
  assert.equal(partial.find(r => r.kind === 'intro').begin, 0);
  deps.now += 14 * day;
  deps.payload = null;
  assert.equal((await play()).length, 4);
  deps.now += 90 * day;
  assert.deepEqual(await play(), []);
  assert.equal(calls.length, 4);
});

test('SkipDB honors Retry-After across episodes without dropping local suggestions', async t => {
  const { req, calls, deps, play } = community(t);
  deps.status = 429;
  deps.headers = { 'retry-after': '42' };
  assert.deepEqual(await play(ranges), ranges);
  const count = calls.length;
  assert.ok(count > 0);
  req.skipdb.episode++;
  deps.status = 200;
  assert.deepEqual(await play(ranges), ranges);
  assert.equal(calls.length, count);
  deps.now += 42000;
  assert.equal((await play(ranges)).length, 4);
});

test('SkipDB cancellation discards an in-flight result without writing it to either cache', async t => {
  const { req, deps } = community(t);
  const controller = new AbortController();
  const request = deps.requestImpl;
  deps.requestImpl = async (...args) => {
    controller.abort();
    return request(...args);
  };
  await assert.rejects(playbackRanges({ ...req, duration: 1500 }, async () => [], controller.signal, deps),
    { name: 'AbortError' });
  assert.deepEqual(readdirSync(req.cache), []);
});

test('maintenance removes stale profile results, keeps current and unrelated entries and rebuilds on demand', async t => {
  const { req, deps } = community(t);
  await coverage(req, async () => ranges, probe, undefined, deps);
  await coverage({ ...req, profile: 'Other' }, async () => ranges, probe, undefined, deps);
  const maintain = (operation, paths = []) => maintainCoverage({ ...req, operation, paths });
  const stats = maintain('stats');
  assert.ok(stats.bytes > 0 && stats.entries === 2);
  assert.equal(maintain('cleanup', [req.path]).removed, 0);
  assert.equal(maintain('cleanup').removed, 1);
  assert.equal(maintain('rebuild').removed, 1);
  assert.equal(maintain('stats').entries, 0);
  assert.equal(readdirSync(req.cache).length, 2);
  assert.throws(() => maintain('other'));
  assert.throws(() => maintain('cleanup', ['../bad']));
});

test('candidate review is cache-only, respects opt-out and ignores replaced files', async t => {
  const { req, calls, deps } = community(t);
  assert.deepEqual((await reviewCoverage(req)).ranges, []);
  await coverage(req, async () => ranges, probe, undefined, deps);
  assert.equal((await reviewCoverage(req)).ranges.length, 4);
  req.skipdb.enabled = false;
  assert.deepEqual((await reviewCoverage(req)).ranges, ranges);
  writeFileSync(req.path, 'replacement');
  assert.equal((await reviewCoverage(req)).cached, false);
  assert.equal(calls.length, 1);
});

test('erasing a season targets only the matching profile, local files and provider season', async t => {
  const { req, deps } = community(t);
  await coverage(req, async () => ranges, probe, undefined, deps);
  const other = { ...req, path: req.peer, peer: req.path, skipdb: { ...req.skipdb, season: 2 } };
  await coverage(other, async () => ranges, probe, undefined, deps);
  await coverage({ ...req, profile: 'Other' }, async () => ranges, probe, undefined, deps);
  const result = maintainCoverage({ ...req, operation: 'erase-season', paths: [req.path], imdb: req.skipdb.imdb, season: 1 });
  assert.equal(result.removed, 2);
  assert.equal(result.entries, 2);
  assert.equal(playbackCoverage(req), null);
  assert.deepEqual(playbackCoverage(other), ranges);
  assert.deepEqual(playbackCoverage({ ...req, profile: 'Other' }), ranges);
});

test('fractional openings, duration, and cached ranges retain every millisecond', async t => {
  const req = { ...fixture(t), opening: 30, opening_ms: 30501 };
  const precise = [{ kind: 'intro', begin: 30, until: 66, begin_ms: 30501, until_ms: 65500 }];
  await coverage(req, async input => {
    assert.equal(input.duration_ms, 1500789);
    return precise;
  }, async () => 1500.789);
  assert.deepEqual(playbackCoverage(req), precise);
  assert.deepEqual((await reviewCoverage(req)).ranges, precise);
  assert.equal(playbackCoverage({ ...req, opening_ms: 30502 }), null);
  assert.equal(playbackCoverage({ ...req, limits: { intro: { minimum: 35 } } }), null);
  const corrupt = [{ ...precise[0], until_ms: 66600 }];
  await assert.rejects(coverage({ ...req, automatic: false }, async () => corrupt, probe));
});

test('SkipDB uses exact durations, clamps open ends and filters exact lengths', async t => {
  const { req, calls, deps } = community(t);
  req.limits = { outro: { minimum: 150, maximum: 151 } };
  const probeMs = async () => 1500.678;
  await coverage(req, async () => [], probeMs, undefined, deps);
  const { ranges } = await reviewCoverage(req);
  assert.equal(ranges.find(r => r.kind === 'outro').begin_ms, 1300100);
  assert.equal(ranges.find(r => r.kind === 'preview').until_ms, 1500678);
  assert.equal(new URL(calls[0].url).searchParams.get('duration'), '1501');
  req.limits.outro.maximum = 150;
  assert.equal((await reviewCoverage(req)).ranges.some(r => r.kind === 'outro'), false);
});

test('old coverage records load and exact final credits remain within legacy cache bounds', async t => {
  const req = fixture(t);
  await coverage(req, async () => ranges, probe);
  const file = join(req.cache, readdirSync(req.cache)[0]);
  const legacy = JSON.parse(readFileSync(file, 'utf8'));
  delete legacy.duration_ms;
  delete legacy.owner;
  writeFileSync(file, JSON.stringify(legacy));
  assert.deepEqual(playbackCoverage(req), ranges);
  const final = [{ kind: 'credits', begin: 1450, until: 1501, begin_ms: 1450625, until_ms: 1500789 }];
  await coverage({ ...req, automatic: false }, async () => final, async () => 1500.789);
  const cached = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(cached.ranges[0].until <= cached.duration);
  assert.deepEqual(playbackCoverage({ ...req, duration: 1500, duration_ms: 1500789 }), final);
});
