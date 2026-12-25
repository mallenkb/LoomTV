import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';

// Test the staged files, since that is what ships.
const base = realpathSync(mkdtempSync(join(tmpdir(), 'loom-organize-')));
after(() => rmSync(base, { recursive: true, force: true }));
execFileSync(process.execPath, ['--no-warnings', join(import.meta.dirname, '../workers-package.mjs'), join(base, 'T.app')]);
const workers = join(base, 'T.app/Contents/Resources/Server/workers');
const load = name => import(join(workers, name));
const { openStore } = await load('organize-store.mjs');
const { applyEntries, moveFile, undoBatch } = await load('organize-moves.mjs');
const { confirmMatches, describeLibrary, planLibrary } = await load('organize-plan.mjs');
const { cleanupStore, planCleanup, applyCleanup } = await load('organize-cleanup.mjs');
const { bareVideos } = await load('organize-subtitles.mjs');
const { freeSources } = await load('organize-sources.mjs');

let count = 0;
function library() {
  const home = join(base, `case-${++count}`);
  const root = join(home, 'Library');
  const state = join(home, 'state');
  mkdirSync(root, { recursive: true });
  const add = (path, text = `made up: ${path}`) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  const run = (mode, request = {}) => {
    const { stdout, stderr, status } = spawnSync(process.execPath, ['--no-warnings', join(workers, 'organize.mjs')], {
      input: JSON.stringify({ mode, state, roots: [root], ...request }), encoding: 'utf8',
    });
    assert.equal(status, 0, stderr);
    assert.equal(stderr, '');
    return JSON.parse(stdout);
  };
  const store = work => {
    const db = openStore(state);
    try { return work(db); } finally { db.close(); }
  };
  return { home, root, state, add, run, store, tree: () => tree(root) };
}

function tree(folder, prefix = '') {
  return Object.fromEntries(readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1).flatMap(entry => {
    const path = join(folder, entry.name);
    const name = prefix + entry.name;
    if (entry.isDirectory()) return [[`${name}/`, ''], ...Object.entries(tree(path, `${name}/`))];
    return [[name, entry.isSymbolicLink() ? 'link' : readFileSync(path, 'utf8')]];
  }));
}
const files = value => Object.keys(value).filter(name => !name.endsWith('/')).sort();

const runner = { title: 'Runner', year: '2026', kind: 'Movie', imdb: 'tt0000001', tmdb: '1', locked: true, episodes: [] };
const harbor = {
  title: 'Harbor Lights', year: '2019', kind: 'Series', tvdb: '77', imdb: 'tt0000077', locked: true,
  episodes: [1, 2, 3, 4].map(n => ({ order: 1000 + n, title: ['Low Tide', 'Fog: Part One', 'Fog: Part Two', 'Home'][n - 1] }))
    .concat([{ order: 2001, title: 'New Moon' }, { order: 2002, title: 'The Pier' }]),
};
const movie = (path, title = 0) => ({ path, title, order: 0 });
const episode = (path, order, title = 0) => ({ path, title, order });

// A movie with sidecars, a loose movie and a show with two season folders.
function busyLibrary() {
  const lib = library();
  const list = [
    movie(lib.add('runner.2026.dl/Runner.2026.1080p.WEB-DL.mkv')),
    episode(lib.add('Harbor.Lights.S01.1080p/Season 1/Harbor.Lights.S01E01.mkv'), 1001, 1),
    episode(lib.add('Harbor.Lights.S01.1080p/Season 1/Harbor.Lights.S01E02.1080p.mkv'), 1002, 1),
    episode(lib.add('Harbor.Lights.S01.1080p/Harbor.Lights.S02E01.mkv'), 2001, 1),
  ];
  lib.add('runner.2026.dl/Runner.2026.1080p.WEB-DL.en.srt', 'subtitle');
  lib.add('runner.2026.dl/Runner.2026.1080p.WEB-DL.nfo', 'info');
  lib.add('Harbor.Lights.S01.1080p/Season 1/Harbor.Lights.S01E01.es.forced.srt', 'subtitle');
  lib.add('Harbor.Lights.S01.1080p/notes.pdf', 'kept');
  return { ...lib, request: { files: list, titles: [runner, harbor] } };
}
const organized = [
  'Harbor Lights (2019)/Season 01/S01E01 - Low Tide.es.forced.srt',
  'Harbor Lights (2019)/Season 01/S01E01 - Low Tide.mkv',
  'Harbor Lights (2019)/Season 01/S01E02 - Fog - Part One.mkv',
  'Harbor Lights (2019)/Season 02/S02E01 - New Moon.mkv',
  'Harbor Lights (2019)/notes.pdf',
  'Runner (2026)/Runner (2026).en.srt',
  'Runner (2026)/Runner (2026).mkv',
  'Runner (2026)/Runner (2026).nfo',
];

// What the app does with a delivery.
function follow(path, { files: moves, folders, folders_first: first }) {
  const byFile = value => moves.find(move => move.from === value)?.to ?? value;
  const byFolder = value => folders.reduce((now, { from, to }) => now === from || now.startsWith(`${from}/`) ? to + now.slice(from.length) : now, value);
  return first ? byFile(byFolder(path)) : byFolder(byFile(path));
}

test('a preview, an approval, a second approval and an undo', () => {
  const lib = busyLibrary();
  const before = lib.tree();
  const preview = lib.run('plan', lib.request);
  assert.equal(preview.error, undefined);
  assert.ok(preview.entries.every(entry => entry.confirmed));
  assert.deepEqual(lib.tree(), before, 'a preview changes nothing');
  const ids = preview.entries.map(entry => entry.id);

  const applied = lib.run('apply', { ...lib.request, ids });
  assert.equal(applied.error, undefined);
  assert.equal(applied.renamed, 4);
  assert.deepEqual(files(lib.tree()), organized);
  assert.equal(applied.history[0].files, 4);
  assert.equal(applied.history[0].undone, false);

  const again = lib.run('apply', { ...lib.request, ids });
  assert.match(again.error, /changed since the preview/);
  assert.deepEqual(files(lib.tree()), organized, 'a second approval changes nothing');

  // The app has not said it stored the new paths, so they are sent again.
  assert.equal(again.deliveries.length, 1);
  const [delivery] = again.deliveries;
  const mapped = lib.request.files.map(({ path }) => follow(path, delivery));
  assert.ok(mapped.every(existsSync));
  assert.deepEqual(lib.run('recover', { seen: delivery.id }).deliveries, []);

  const undone = lib.run('undo', { batch: applied.history[0].id });
  assert.equal(undone.restored, 4);
  assert.deepEqual(lib.tree(), before);
  assert.deepEqual(mapped.map(path => follow(path, undone.deliveries[0])), lib.request.files.map(file => file.path));
  assert.match(lib.run('undo', { batch: applied.history[0].id }).error, /already undone/);
  assert.deepEqual(lib.run('plan', lib.request).entries, [], 'an undone name is not offered again');
});

test('names already in LoomTV format, and files without a match, stay as they are', () => {
  const lib = library();
  const request = {
    titles: [{ ...harbor, episodes: harbor.episodes.map(item => ({ ...item, title: 'Another title' })) }, { ...runner, title: 'Runner Renamed' }, { ...runner, year: '' }, { ...runner, imdb: '', tmdb: '', locked: false }],
    files: [
      episode(lib.add('Harbor Lights (2019)/Season 01/S01E01 - Low Tide.mkv'), 1001),
      movie(lib.add('Runner Renamed (2026)/Runner (2026).mkv'), 1),
      movie(lib.add('No match.2020.mkv'), -1),
      movie(lib.add('Sprint.2021.mkv'), 2),
      movie(lib.add('Walker.2022.mkv'), 3),
    ],
  };
  const preview = lib.run('plan', request);
  assert.deepEqual(preview.entries, []);
  assert.deepEqual(preview.skipped.map(skip => skip.reason).sort(), ['No metadata match.', 'No metadata match.', 'The match has no title or year.']);
});

test('no name ever holds an ID, and a title is safe on every drive', () => {
  const lib = library();
  const request = { files: [movie(lib.add('What If.2020.mkv'))], titles: [{ ...runner, title: 'What If: Part 1/2?', year: '2020', imdb: 'tt1234567', tmdb: '7654321' }] };
  const [entry] = lib.run('plan', request).entries;
  assert.equal(entry.to, 'What If - Part 12 (2020).mkv');
  assert.equal(entry.into, 'What If - Part 12 (2020)');
});

test('an occupied name is never planned and never replaced', () => {
  const lib = library();
  const source = lib.add('Runner.2026.mkv', 'mine');
  lib.add('Runner (2026)/runner (2026).MKV', 'other');
  const before = lib.tree();
  assert.deepEqual(lib.run('plan', { files: [movie(source)], titles: [runner] }).entries, []);
  assert.deepEqual(lib.tree(), before);

  // The name is taken after the plan was made.
  const race = library();
  const from = race.add('Runner.2026.mkv', 'mine');
  race.add('Runner.2026.en.srt', 'subtitle');
  race.store(db => {
    const plan = planLibrary(db, { files: [movie(from)], titles: [runner] }, [race.root]);
    assert.equal(plan.entries.length, 1);
    race.add('Runner (2026)/Runner (2026).mkv', 'newer');
    const now = race.tree();
    assert.throws(() => applyEntries(db, { entries: plan.entries, roots: [race.root] }), /already exists/);
    assert.deepEqual(race.tree(), now, 'the subtitle went back too');
    assert.equal(db.prepare('SELECT count(*) n FROM journal').get().n, 0);
  });
});

test('moving a file never replaces one, with or without hard links', () => {
  const lib = library();
  const noLinks = () => { throw Object.assign(new Error('no links'), { code: 'ENOTSUP' }); };
  for (const options of [{}, { link: noLinks }]) {
    const from = lib.add('a.mkv', 'a');
    const to = lib.add('b.mkv', 'b');
    assert.throws(() => moveFile(from, to, options), /already exists/);
    assert.equal(readFileSync(to, 'utf8'), 'b');
    unlinkSync(to);
    moveFile(from, to, options);
    assert.equal(readFileSync(to, 'utf8'), 'a');
    assert.equal(existsSync(from), false);
    moveFile(to, join(lib.root, 'B.mkv'), options);
    assert.deepEqual(readdirSync(lib.root), ['B.mkv'], 'a change of case is a rename');
    rmSync(join(lib.root, 'B.mkv'));
  }
});

test('a different drive is refused in the plan and again during the move', () => {
  const lib = library();
  const from = lib.add('Runner.2026.mkv');
  const request = { files: [movie(from)], titles: [runner] };
  lib.store(db => {
    const refused = planLibrary(db, request, [lib.root], { drives: () => false });
    assert.deepEqual(refused.entries, []);
    assert.match(refused.skipped[0].reason, /different drive/);
    const before = lib.tree();
    const { entries } = planLibrary(db, request, [lib.root]);
    const options = { link: () => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); } };
    assert.throws(() => applyEntries(db, { entries, roots: [lib.root], options }), /EXDEV/);
    assert.deepEqual(lib.tree(), before);
  });
});

test('links that lead out of the library are never followed', () => {
  const lib = library();
  const outside = join(lib.home, 'Outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'Runner.2026.mkv'), 'private');
  symlinkSync(outside, join(lib.root, 'Linked'));
  symlinkSync(join(outside, 'Runner.2026.mkv'), join(lib.root, 'Runner.2026.mkv'));
  const paths = [join(lib.root, 'Linked/Runner.2026.mkv'), join(lib.root, 'Runner.2026.mkv'), join(outside, 'Runner.2026.mkv'), `${lib.root}/../Outside/Runner.2026.mkv`];
  let refused = 0;
  for (const path of paths) {
    const request = { files: [movie(path)], titles: [runner] };
    const { entries } = lib.run('plan', request);
    const result = lib.run('apply', { ...request, ids: entries.map(entry => entry.id) });
    if (entries.length) { refused++; assert.match(result.error, /behind a link|not a regular file/); }
    assert.deepEqual(readdirSync(outside), ['Runner.2026.mkv']);
    assert.deepEqual(readdirSync(lib.root).sort(), ['Linked', 'Runner.2026.mkv']);
  }
  assert.ok(refused > 0);
  // A library folder that is itself a link is resolved first.
  const real = library();
  symlinkSync(real.root, join(real.home, 'Shortcut'));
  const request = { files: [movie(real.add('Runner.2026.mkv'))], titles: [runner], roots: [join(real.home, 'Shortcut')] };
  const ids = real.run('plan', request).entries.map(entry => entry.id);
  assert.equal(real.run('apply', { ...request, ids }).renamed, 1);
});

// Stops the process for good at a chosen point of a real batch.
function crash(lib, request, { step, point = 'step', undo }) {
  const code = `
    import { linkSync } from 'node:fs';
    import { openStore } from ${JSON.stringify(join(workers, 'organize-store.mjs'))};
    import { applyEntries, undoBatch } from ${JSON.stringify(join(workers, 'organize-moves.mjs'))};
    import { planLibrary } from ${JSON.stringify(join(workers, 'organize-plan.mjs'))};
    const { state, root, request, step, point, undo } = JSON.parse(process.argv[1]);
    const die = () => process.kill(process.pid, 'SIGKILL');
    let links = 0;
    const options = point === 'step' ? { step: n => { if (n === step) die(); } }
      : point === 'finishing' ? { finishing: die }
        : { link: (from, to) => { if (point === 'before' && links + 1 === step) die(); linkSync(from, to); if (++links === step) die(); } };
    const db = openStore(state);
    if (undo) undoBatch(db, { batch: undo, roots: [root], options });
    else { const plan = planLibrary(db, request, [root]); applyEntries(db, { entries: plan.entries, roots: [root], options }); }`;
  const { signal } = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code,
    JSON.stringify({ state: lib.state, root: lib.root, request, step, point, undo })], { encoding: 'utf8' });
  return signal === 'SIGKILL';
}

test('a crash at any step of a rename is put back on the next start', () => {
  let stopped = 0;
  for (const point of ['before', 'link', 'step', 'finishing']) {
    for (let step = 1; ; step++) {
      const lib = busyLibrary();
      const before = lib.tree();
      if (!crash(lib, lib.request, { step, point })) break;
      stopped++;
      const result = lib.run('recover');
      assert.equal(result.blocked, undefined);
      assert.deepEqual(lib.tree(), before, `${point} ${step}`);
      assert.deepEqual([result.deliveries, result.history], [[], []]);
      if (point === 'finishing') break;
    }
  }
  assert.ok(stopped > 20, `stopped ${stopped} times`);
});

test('a crash at any step of an undo is put back, and the undo still works', () => {
  for (let step = 1; ; step++) {
    const lib = busyLibrary();
    const before = lib.tree();
    const ids = lib.run('plan', lib.request).entries.map(entry => entry.id);
    const { history } = lib.run('apply', { ...lib.request, ids });
    const renamed = lib.tree();
    if (!crash(lib, lib.request, { step, undo: history[0].id })) { assert.ok(step > 10); break; }
    assert.equal(lib.run('recover').blocked, undefined);
    assert.deepEqual(lib.tree(), renamed, `step ${step}`);
    assert.equal(lib.run('undo', { batch: history[0].id }).error, undefined);
    assert.deepEqual(lib.tree(), before);
  }
});

test('recovery waits for a missing drive and never replaces a file that came back', () => {
  const lib = busyLibrary();
  const before = lib.tree();
  assert.ok(crash(lib, lib.request, { step: 6 }));
  renameSync(lib.root, `${lib.root} away`);
  mkdirSync(lib.root);
  assert.match(lib.run('recover').blocked, /Connect its drive/);
  assert.match(lib.run('apply', { ...lib.request, ids: ['x'] }).error, /Connect its drive/);
  rmSync(lib.root, { recursive: true });
  renameSync(`${lib.root} away`, lib.root);
  // A new download took the old name of a file that had moved.
  const taken = lib.request.files.map(file => file.path).find(path => !existsSync(path));
  writeFileSync(taken, 'newer');
  assert.match(lib.run('recover').blocked, /exists again/);
  assert.equal(readFileSync(taken, 'utf8'), 'newer');
  unlinkSync(taken);
  assert.equal(lib.run('recover').blocked, undefined);
  assert.deepEqual(lib.tree(), before);
});

test('a file that vanishes stops an approval, and is left out of an undo', () => {
  const lib = busyLibrary();
  const ids = lib.run('plan', lib.request).entries.map(entry => entry.id);
  const gone = lib.request.files[2].path;
  renameSync(gone, join(lib.home, 'elsewhere.mkv'));
  const before = lib.tree();
  assert.match(lib.run('apply', { ...lib.request, ids }).error, /changed since the preview/);
  assert.deepEqual(lib.tree(), before);

  renameSync(join(lib.home, 'elsewhere.mkv'), gone);
  const { history } = lib.run('apply', { ...lib.request, ids: lib.run('plan', lib.request).entries.map(entry => entry.id) });
  unlinkSync(join(lib.root, 'Harbor Lights (2019)/Season 01/S01E02 - Fog - Part One.mkv'));
  // Another file with the same name is not the one that was renamed.
  const replaced = join(lib.root, 'Harbor Lights (2019)/Season 02/S02E01 - New Moon.mkv');
  unlinkSync(replaced);
  writeFileSync(replaced, 'a different copy');
  const undone = lib.run('undo', { batch: history[0].id });
  assert.deepEqual([undone.error, undone.restored, undone.missing], [undefined, 2, 2]);
  assert.equal(readFileSync(join(lib.root, 'Harbor.Lights.S01.1080p/Season 02/S02E01 - New Moon.mkv'), 'utf8'), 'a different copy');
  assert.ok(existsSync(lib.request.files[0].path));
});

test('an undo stops when a later rename or a new file is in the way', () => {
  const lib = library();
  const from = lib.add('Runner.2026.mkv');
  lib.store(db => {
    const roots = [lib.root];
    const first = applyEntries(db, { entries: planLibrary(db, { files: [movie(from)], titles: [runner] }, roots).entries, roots });
    const named = join(lib.root, 'Runner (2026)');
    const second = applyEntries(db, { roots, entries: [{ kind: 'folder', from: named, to: join(lib.root, 'Runner, the film (2026)'), sidecars: [] }] });
    const now = lib.tree();
    assert.throws(() => undoBatch(db, { batch: first.batch, roots }), /later rename/);
    assert.deepEqual(lib.tree(), now);
    undoBatch(db, { batch: second.batch, roots });
    writeFileSync(from, 'a new download');
    const blocked = lib.tree();
    assert.throws(() => undoBatch(db, { batch: first.batch, roots }), /already exists/);
    assert.deepEqual(lib.tree(), blocked);
    unlinkSync(from);
    assert.equal(undoBatch(db, { batch: first.batch, roots }).restored, 1);
    assert.deepEqual(files(lib.tree()), ['Runner.2026.mkv']);
  });
});

test('a failed move puts the whole batch back', { skip: process.getuid?.() === 0 }, () => {
  const lib = busyLibrary();
  const before = lib.tree();
  const locked = join(lib.root, 'runner.2026.dl');
  const ids = lib.run('plan', lib.request).entries.map(entry => entry.id);
  chmodSync(locked, 0o500);
  try {
    assert.match(lib.run('apply', { ...lib.request, ids }).error, /EACCES|EPERM/);
  } finally { chmodSync(locked, 0o700); }
  assert.deepEqual(lib.tree(), before);
});

test('loose episodes of one show share its new folder, and other folders are left alone', () => {
  const lib = library();
  const other = { ...harbor, title: 'Open Water', tvdb: '78', imdb: '' };
  const request = {
    titles: [harbor, other, runner],
    files: [
      episode(lib.add('Harbor.Lights.S01E01.mkv'), 1001),
      episode(lib.add('Harbor.Lights.S01E02E03.720p.mkv'), 1002),
      episode(lib.add('Downloads/Open.Water.S01E04.mkv'), 1004, 1),
      movie(lib.add('Movies/Runner.2026.mkv'), 2),
      episode(lib.add('Mixed/Season 1/Harbor.Lights.S01E04.mkv'), 1004),
    ],
  };
  const preview = lib.run('plan', request);
  assert.deepEqual(preview.entries.map(entry => join(entry.into, entry.to)).sort(), [
    'Harbor Lights (2019)/Season 01/S01E01 - Low Tide.mkv',
    'Harbor Lights (2019)/Season 01/S01E02-E03 - Fog - Part One & Fog - Part Two.mkv',
    'Open Water (2019)/Season 01/S01E04 - Home.mkv',
    'Runner (2026)/Runner (2026).mkv',
  ]);
  assert.match(preview.skipped[0].reason, /not a folder for this show/);
  // Approving only the second one still makes the folders it needs.
  const second = preview.entries.find(entry => entry.to.startsWith('S01E02'));
  assert.equal(lib.run('apply', { ...request, ids: [second.id] }).error, undefined);
  request.files = request.files.filter(file => existsSync(file.path));
  const rest = lib.run('plan', request);
  assert.equal(lib.run('apply', { ...request, ids: rest.entries.map(entry => entry.id) }).error, undefined);
  assert.deepEqual(files(lib.tree()), [
    'Downloads/Open Water (2019)/Season 01/S01E04 - Home.mkv',
    'Harbor Lights (2019)/Season 01/S01E01 - Low Tide.mkv',
    'Harbor Lights (2019)/Season 01/S01E02-E03 - Fog - Part One & Fog - Part Two.mkv',
    'Mixed/Season 1/Harbor.Lights.S01E04.mkv',
    'Movies/Runner (2026)/Runner (2026).mkv',
  ]);
});

test('two titles with one name and year, and a folder with other videos, are left alone', () => {
  const lib = library();
  const request = {
    titles: [runner, { ...runner, imdb: 'tt0000002', tmdb: '2' }, { ...runner, title: 'Sea Wall', tmdb: '3' }],
    files: [
      movie(lib.add('A/Runner.2026.mkv')), movie(lib.add('B/Runner.2026.mkv'), 1),
      movie(lib.add('Sea Wall/Sea.Wall.2026.mkv'), 2), movie(lib.add('Sea Wall/Interview.mkv'), -1),
    ],
  };
  const preview = lib.run('plan', request);
  assert.deepEqual(preview.entries, []);
  assert.equal(preview.skipped.filter(skip => /same title and year/.test(skip.reason)).length, 2);
  assert.ok(preview.skipped.some(skip => /holds other videos/.test(skip.reason)));
});

test('the title and year a person typed count as a match', () => {
  const lib = library();
  const file = { ...movie(lib.add('Sen.to.Chihiro.2001.mkv'), -1), own_title: 'Spirited Away', own_year: '2001' };
  const [entry] = lib.run('plan', { files: [file] }).entries;
  assert.deepEqual([entry.to, entry.confirmed], ['Spirited Away (2001).mkv', true]);
  assert.deepEqual(lib.run('plan', { files: [{ ...file, own_year: '' }] }).entries, []);
});

test('automatic runs wait for quiet files and for sources that agree', async () => {
  const lib = library();
  const file = lib.add('Runner.2026.mkv');
  const request = { files: [movie(file)], titles: [{ ...runner, locked: false }], automatic: true };
  const answer = body => async () => new Response(JSON.stringify(body));
  const roots = [lib.root];
  const db = openStore(lib.state);
  try {
    const start = Date.now();
    const first = planLibrary(db, request, roots, { now: start });
    assert.deepEqual([first.entries.length, first.waiting], [0, 1]);
    assert.ok(first.retry > 200);
    assert.equal(planLibrary(db, request, roots, { now: start + 60_000 }).entries.length, 0);
    writeFileSync(file, 'still growing');
    assert.equal(planLibrary(db, request, roots, { now: start + 310_000 }).entries.length, 0);
    const later = start + 900_000;
    const ready = planLibrary(db, request, roots, { now: later });
    assert.equal(ready.entries[0].verification.status, 'unchecked');

    const wrong = freeSources(answer({ metas: [{ id: 'tt0000009', name: 'Runner', releaseInfo: '2026' }] }));
    assert.equal(await confirmMatches(db, ready, roots, wrong, { budget: -1 }), 1, 'no time left');
    assert.equal(await confirmMatches(db, ready, roots, wrong), 0);
    assert.equal(planLibrary(db, request, roots, { now: later }).entries[0].verification.status, 'conflict');
    db.prepare('DELETE FROM media_match_confirmations').run();
    const right = freeSources(answer({ metas: [{ id: 'tt0000001', name: 'Runner', releaseInfo: '2026' }] }));
    await confirmMatches(db, ready, roots, right);
    assert.equal(planLibrary(db, request, roots, { now: later }).entries[0].verification.status, 'confirmed');
  } finally { db.close(); }
  // The worker itself renames nothing while the file is fresh.
  const result = lib.run('plan', request);
  assert.deepEqual([result.renamed, result.waiting, files(lib.tree()).length], [0, 1, 1]);
});

test('a download in progress is never planned', () => {
  const lib = library();
  const request = { files: [movie(lib.add('Runner.2026.mkv'))], titles: [runner] };
  lib.add('Runner.2026.mkv.part');
  assert.deepEqual(lib.run('plan', request).entries, []);
});

test('files outside the library, samples and extras are ignored', () => {
  const { items, skipped } = describeLibrary({
    roots: ['/library'], titles: [runner],
    files: [movie('/library-two/Runner.2026.mkv'), movie('/library/Runner/runner-sample.mkv'), movie('/library/Runner/Featurettes/Runner.2026.mkv')],
  });
  assert.deepEqual([items, skipped], [[], []]);
});

test('clutter is archived after a review and can be put back', () => {
  const lib = library();
  lib.add('Film/Film (2020).mkv');
  lib.add('Film/poster.jpg');
  lib.add('Film/notes.txt', 'mine');
  const note = lib.add('Film/Downloaded from example.txt', 'advert');
  lib.add('Film/Thumbs.db', 'cache');
  const outside = join(lib.home, 'Outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'Thumbs.db'), 'private');
  symlinkSync(outside, join(lib.root, 'Linked'));
  const before = lib.tree();

  const review = lib.run('cleanup-plan', { ffmpeg: '/nonexistent' });
  assert.deepEqual(review.clutter.map(item => item.name).sort(), ['Downloaded from example.txt', 'Thumbs.db']);
  assert.deepEqual(lib.tree(), before);
  const ids = review.clutter.map(item => item.id);
  const done = lib.run('cleanup-apply', { ids });
  assert.deepEqual([done.error, done.archived, done.kept], [undefined, 2, 0]);
  assert.equal(existsSync(note), false);
  assert.match(lib.run('cleanup-apply', { ids }).error, /changed since the review/);
  assert.ok(existsSync(join(outside, 'Thumbs.db')));

  writeFileSync(note, 'something new');
  const partly = lib.run('cleanup-restore', { batch: done.cleanups[0].id });
  assert.deepEqual([partly.restored, partly.missing], [1, 1]);
  assert.equal(readFileSync(note, 'utf8'), 'something new', 'a new file is never replaced');
  unlinkSync(note);
  const restored = lib.run('cleanup-restore', { batch: done.cleanups[0].id });
  assert.equal(restored.cleanups[0].restored, true);
  assert.deepEqual(lib.tree(), before);
  assert.deepEqual(lib.run('cleanup-plan', { ffmpeg: '/nonexistent' }).clutter, [], 'files put back are left alone');
});

test('an automatic cleanup only takes quiet Windows leftovers, and one file can be put back', () => {
  const lib = library();
  lib.add('Film/Film (2020).mkv');
  lib.add('Film/Downloaded from example.txt', 'advert');
  const old = new Date(Date.now() - 3_600_000);
  for (const name of ['Film/Thumbs.db', 'Film/desktop.ini']) utimesSync(lib.add(name, 'cache'), old, old);
  lib.add('Fresh/Thumbs.db', 'still changing');
  const before = lib.tree();
  const done = lib.run('cleanup-plan', { automatic: true, ffmpeg: '/nonexistent' });
  assert.deepEqual([done.error, done.archived], [undefined, 2]);
  assert.deepEqual(files(lib.tree()), ['Film/Downloaded from example.txt', 'Film/Film (2020).mkv', 'Fresh/Thumbs.db']);
  const item = done.cleanups[0].items.findIndex(({ name }) => name === 'Thumbs.db');
  assert.equal(lib.run('cleanup-restore', { batch: done.cleanups[0].id, item }).restored, 1);
  assert.ok(existsSync(join(lib.root, 'Film/Thumbs.db')));
  assert.equal(existsSync(join(lib.root, 'Film/desktop.ini')), false);
  lib.run('cleanup-restore', { batch: done.cleanups[0].id });
  assert.deepEqual(lib.tree(), before);
});

test('a video far shorter than its match is left alone', async () => {
  const lib = library();
  const path = lib.add('Runner.2026.mkv');
  const db = openStore(lib.state);
  try {
    await bareVideos(db, [{ path }], [lib.root], { probe: async () => Object.assign([], { seconds: 1500 }), stopped: () => false });
  } finally { db.close(); }
  const plan = lib.run('plan', { files: [{ path, title: 0, order: 0 }], titles: [{ ...runner, runtime: '1h 53min' }] });
  assert.deepEqual(plan.entries, []);
  assert.match(plan.skipped[0].reason, /runs 25 min but the match lists 113 min/);
});

test('clutter survives a crash, a changed file and a drive with a new number', async () => {
  const lib = library();
  lib.add('Film/Thumbs.db', 'cache');
  const changed = lib.add('Film/desktop.ini', 'settings');
  const db = openStore(lib.state);
  try {
    const roots = [lib.root];
    const review = await planCleanup(cleanupStore(db, lib.state, roots), { roots, state: lib.state });
    writeFileSync(changed, 'edited since');
    const broken = cleanupStore(db, lib.state, roots, { moved: () => { throw new Error('stopped'); } });
    assert.deepEqual(applyCleanup(broken, review.candidates, review.candidates.map(item => item.id)), { archived: 0, kept: 2 });
    assert.equal(readFileSync(changed, 'utf8'), 'edited since');
    cleanupStore(db, lib.state, roots).recoverInterrupted();
    // Pretend the drive had another number when the file was archived.
    const row = db.prepare('SELECT * FROM desktop_cleanup_files').get();
    assert.equal(row.state, 'held');
    const old = row.item.replaceAll(`"${lstatSync(lib.state).dev}:`, '"1:');
    assert.notEqual(old, row.item);
    db.prepare('UPDATE desktop_cleanup_files SET item=?').run(old);
    const store = cleanupStore(db, lib.state, roots);
    assert.deepEqual(store.restore(row.batch), { restored: 1, skipped: [] });
    assert.equal(readFileSync(join(lib.root, 'Film/Thumbs.db'), 'utf8'), 'cache');
  } finally { db.close(); }
});

test('two jobs never move files at the same time', () => {
  const lib = busyLibrary();
  const db = openStore(lib.state);
  try {
    assert.match(lib.run('plan', lib.request).error, /Another job is organizing files/);
  } finally { db.close(); }
  assert.equal(statSync(join(lib.state, 'organize.sqlite')).mode & 0o777, 0o600);
});

test('videos with no subtitles are found once and remembered', async () => {
  const lib = library();
  const bare = lib.add('A/Runner.2026.mkv');
  const inside = lib.add('B/Harbor.Lights.S01E01.mkv');
  const beside = lib.add('C/Open.Water.2020.mkv');
  const broken = lib.add('D/Sea.Wall.2021.mkv');
  lib.add('C/Open.Water.2020.en.srt', 'subtitle');
  const all = [bare, inside, beside, broken].map(path => ({ path }));
  const db = openStore(lib.state);
  let reads = 0;
  const probe = async path => { reads++; return path === broken ? null : path === inside ? [{ index: 2 }] : []; };
  const run = options => bareVideos(db, all, [lib.root], { probe, stopped: () => false, ...options });
  try {
    assert.deepEqual(await run({ stopped: () => true }), { bare: [], left: 3 });
    assert.deepEqual(await run(), { bare: [bare], left: 0 });
    assert.equal(reads, 3);
    assert.deepEqual(await run(), { bare: [bare], left: 0 });
    assert.equal(reads, 3, 'nothing is read twice');
    writeFileSync(bare, 'a longer file');
    await run();
    assert.equal(reads, 4);
    await run({ fresh: true });
    assert.equal(reads, 7);
  } finally { db.close(); }
});

test('stopping a job early leaves the files whole and the next job free to run', async () => {
  for (let wait = 0; wait <= 400; wait += 40) {
    const lib = busyLibrary();
    const before = lib.tree();
    const ids = lib.run('plan', lib.request).entries.map(entry => entry.id);
    const child = spawn(process.execPath, ['--no-warnings', join(workers, 'organize.mjs')], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ mode: 'apply', state: lib.state, roots: [lib.root], ...lib.request, ids }));
    await new Promise(done => { child.on('exit', done); setTimeout(() => child.kill('SIGTERM'), wait); });
    const next = lib.run('recover');
    assert.equal(next.error ?? next.blocked, undefined);
    if (next.deliveries.length) assert.deepEqual(files(lib.tree()), organized);
    else assert.deepEqual(lib.tree(), before);
  }
});

test('an approval expires when a file, subtitle or match changes at the same path', () => {
  for (const replacement of ['Runner.2026.mkv', 'Runner.2026.en.srt', 'match']) {
    const lib = library();
    const request = { files: [movie(lib.add('Runner.2026.mkv'))], titles: [runner] };
    lib.add('Runner.2026.en.srt');
    const ids = lib.run('plan', request).entries.map(entry => entry.id);
    assert.ok(ids.length);
    if (replacement === 'match') request.titles = [{ ...runner, imdb: 'tt1200000' }];
    else {
      renameSync(join(lib.root, replacement), join(lib.home, 'saved'));
      lib.add(replacement, 'different');
    }
    const before = lib.tree();
    assert.match(lib.run('apply', { ...request, ids }).error, /changed since the preview/);
    assert.deepEqual(lib.tree(), before);
  }
});

test('a cleanup record cannot restore files outside the current profile', () => {
  const lib = library();
  lib.add('Film/Thumbs.db');
  const review = lib.run('cleanup-plan', { ffmpeg: '/nonexistent' });
  const done = lib.run('cleanup-apply', { ids: review.clutter.map(entry => entry.id) });
  const batch = done.cleanups[0].id;
  const before = lib.tree();
  const result = lib.run('cleanup-restore', { roots: [], batch });
  assert.match(result.error, /original library folders/);
  assert.deepEqual(lib.tree(), before);
  assert.equal(lib.run('cleanup-restore', { batch }).restored, 1);
});

test('crash recovery refuses a parent replaced by a symlink', () => {
  const lib = busyLibrary();
  const before = lib.tree();
  assert.ok(crash(lib, lib.request, { step: 1, point: 'link' }));
  const added = files(lib.tree()).find(name => !(name in before));
  assert.ok(added);
  const folder = dirname(join(lib.root, added));
  assert.notEqual(folder, lib.root);
  const away = join(lib.home, 'Away');
  renameSync(folder, away);
  symlinkSync(away, folder);
  const outside = tree(away);
  assert.match(lib.run('recover').blocked, /behind a link/);
  assert.deepEqual(tree(away), outside);
  unlinkSync(folder);
  renameSync(away, folder);
  assert.equal(lib.run('recover').blocked, undefined);
  assert.deepEqual(lib.tree(), before);
});
