const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transform } = require('sucrase');
const { NativeSessionLease } = require('../src/components/VideoPlayer/engines/NativeSessionLease.ts');

const directory = path.resolve(__dirname, '../src/components/VideoPlayer/engines');
const settle = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
// Execute the actual engine classes with a fake desktop transport. The native
// libraries and Electron are deliberately not involved in these tests.
function compile(name, dependencies) {
  const filename = path.join(directory, `${name}.ts`);
  // Sucrase throws on syntax errors, which fails the test with the location.
  const { code } = transform(fs.readFileSync(filename, 'utf8'), {
    filePath: filename,
    transforms: ['typescript', 'imports'],
  });
  const module = { exports: {} };
  const run = vm.runInThisContext(`(function(require,module,exports){${code}\n})`, { filename });
  run(id => {
    if (id in dependencies) return dependencies[id];
    throw new Error(`Unexpected test dependency: ${id}`);
  }, module, module.exports);
  return module.exports;
}
function fixture(kind) {
  const starts = [], stops = [], states = [], commands = [], probes = [];
  let receive, unsubscriptions = 0, commandOk = true, handleCommand, probeResult = {};
  const port = {
    async availability() { return { available: true, enabled: true, surface: 'composited-window' }; },
    start(source, options) { const d = deferred(); starts.push({ ...d, source, options }); return d.promise; },
    async stop(id) { stops.push(id); return true; },
    async command(id, value) { commands.push({ id, value }); return handleCommand ? handleCommand(id, value) : commandOk; },
    onState(listener) { receive = listener; return () => { unsubscriptions++; }; },
  };
  const desktopApi = {
    mpv: port, libvlc: port,
    media: { async probe(source) { probes.push(source); return { ok: true, data: probeResult }; } },
  };
  const volume = compile('PlaybackVolumeController', {});
  const name = kind === 'libvlc' ? 'LibVlcPlaybackEngine' : 'MpvPlaybackEngine';
  const Engine = compile(name, {
    '@/lib/desktopApi': { desktopApi },
    './NativeSessionLease': { NativeSessionLease },
    './PlaybackSeekController': compile('PlaybackSeekController', {}),
    './PlaybackVolumeController': volume,
    '../helpers': { probeTracks: (data) => data.tracks || [] },
  }).default;
  const engine = new Engine(state => states.push(state));
  return { engine, port, starts, stops, states, commands, probes,
    emit: state => receive(state),
    get unsubscriptions() { return unsubscriptions; },
    set commandOk(value) { commandOk = value; },
    set handleCommand(value) { handleCommand = value; },
    set probeResult(value) { probeResult = value; },
  };
}
async function start(f, id = 'active', surface = 'composited-window') {
  const promise = f.engine.load('movie.mkv'); await settle();
  f.starts.at(-1).resolve({ ok: true, sessionId: id, surface });
  return promise;
}
for (const kind of ['libvlc', 'mpv']) {
  test(`${kind}: destroy during start stops a late native session`, async () => {
    const f = fixture(kind); const p = f.engine.load('slow.mkv'); await settle();
    const d = f.engine.destroy(); f.starts[0].resolve({ ok: true, sessionId: 'late', surface: 'composited-window' });
    assert.equal(await p, false); await d; assert.deepEqual(f.stops, ['late']); assert.equal(f.states.length, 0);
    assert.equal(f.unsubscriptions, 1);
  });
  test(`${kind}: destroy before dispatch never starts playback`, async () => {
    const f = fixture(kind); const p = f.engine.load('slow.mkv'); const d = f.engine.destroy();
    assert.equal(await p, false); await d; assert.equal(f.starts.length, 0);
  });
  test(`${kind}: repeated destroy is safe and load after destroy is rejected`, async () => {
    const f = fixture(kind); await start(f); await Promise.all([f.engine.destroy(), f.engine.destroy()]);
    assert.deepEqual(f.stops, ['active']); assert.equal(f.unsubscriptions, 1);
    await assert.rejects(f.engine.load('new.mkv'), /disposed/);
  });
  test(`${kind}: active state and early track patches remain scoped to the returned ID`, async () => {
    const f = fixture(kind); const p = f.engine.load('movie.mkv'); await settle();
    f.emit({ sessionId: 'obsolete', status: 'error' });
    f.emit({ sessionId: 'active', status: 'loading', tracks: [{id: 1, type: 'audio', source: 'embedded', selected: true}] });
    f.emit({ sessionId: 'active', status: 'ready', position: 8 });
    f.starts[0].resolve({ok:true,sessionId:'active',surface:'composited-window'}); await p;
    assert.equal(f.states.length, 1); assert.equal(f.states[0].position, 8); assert.equal(f.states[0].tracks.length, 1);
    await f.engine.destroy();
  });
  test(`${kind}: queued loads are serialized and only the newest survives`, async () => {
    const f = fixture(kind); const a = f.engine.load('a'); await settle();
    const b = f.engine.load('b'), c = f.engine.load('c');
    f.starts[0].resolve({ok:true,sessionId:'a',surface:'composited-window'});
    assert.equal(await a,false); assert.equal(await b,false); await settle();
    assert.deepEqual(f.starts.map(s=>s.source),['a','c']);
    f.starts[1].resolve({ok:true,sessionId:'c',surface:'composited-window'}); assert.equal(await c,true);
    await f.engine.destroy(); assert.deepEqual(f.stops,['a','c']);
  });
  test(`${kind}: a failed pause can be retried`, async () => {
    const f = fixture(kind); await start(f); f.commandOk = false;
    await assert.rejects(f.engine.pause()); f.commandOk = true; await f.engine.pause();
    assert.equal(f.commands.filter(c=>c.value.type==='set-paused').length,2); await f.engine.destroy();
  });
  test(`${kind}: queued seeks are cancelled on destroy`, async () => {
    const f = fixture(kind); await start(f);
    const seeks = Promise.all([f.engine.seek(1), f.engine.seek(2), f.engine.seek(3)]);
    await f.engine.destroy(); await seeks; await new Promise(r=>setTimeout(r,30));
    assert.deepEqual(f.commands.map(({ value }) => value.position), [1]);
  });
  test(`${kind}: destroyed engines cannot forward stale seek commands`, async () => {
    const f = fixture(kind); await start(f); await f.engine.destroy(); await f.engine.seek(100);
    assert.equal(f.commands.length,0);
  });
  test(`${kind}: the latest exact seek replaces queued previews without reporting a fake position`, async () => {
    const f = fixture(kind);
    const first = deferred();
    await start(f);
    f.emit({ sessionId: 'active', status: 'ready', paused: true, position: 5 });
    f.handleCommand = (_id, command) => command.position === 10 ? first.promise : true;

    const initialPreview = f.engine.seek(10, { preview: true });
    const waitingPreview = f.engine.seek(20, { preview: true });
    const firstCommit = f.engine.seek(30, { seekId: 1 });
    const latestCommit = f.engine.seek(40, { seekId: 2 });
    assert.deepEqual(f.commands.map(({ value }) => value), [{ type: 'seek', position: 10, preview: true }]);
    assert.deepEqual(f.states.map(({ position }) => position), [5]);

    first.resolve(true);
    await Promise.all([initialPreview, waitingPreview, firstCommit, latestCommit]);
    assert.deepEqual(f.commands.map(({ value }) => value), [
      { type: 'seek', position: 10, preview: true },
      { type: 'seek', position: 40, seekId: 2 },
    ]);
    f.emit({ sessionId: 'active', status: 'ready', paused: true, position: 40, seekId: 2 });
    assert.equal(f.states.at(-1).seekId, 2);
    assert.equal(f.states.at(-1).paused, true);
    await f.engine.destroy();
  });
  test(`${kind}: a rejected exact seek can be retried`, async () => {
    const f = fixture(kind);
    const first = deferred();
    await start(f);
    f.handleCommand = (_id, command) => command.position === 10 ? first.promise : command.seekId === 2;

    const preview = f.engine.seek(10, { preview: true });
    const rejection = assert.rejects(f.engine.seek(20, { seekId: 1 }));
    first.resolve(true);
    await Promise.all([preview, rejection]);
    await f.engine.seek(20, { seekId: 2 });
    assert.deepEqual(f.commands.map(({ value }) => value.position), [10, 20, 20]);
    await f.engine.destroy();
  });
  test(`${kind}: a pause supersedes a resume waiting on a seek command`, async () => {
    const f = fixture(kind);
    const first = deferred();
    const last = deferred();
    await start(f);
    f.handleCommand = (_id, command) => command.type === 'seek'
      ? (command.position === 10 ? first.promise : last.promise) : true;
    const initialSeek = f.engine.seek(10);
    const finalSeek = f.engine.seek(20);
    const play = f.engine.play();
    await f.engine.pause();
    first.resolve(true);
    last.resolve(true);
    await Promise.all([initialSeek, finalSeek, play]);
    assert.deepEqual(f.commands.map(({ value }) => value), [
      { type: 'seek', position: 10 }, { type: 'set-paused', paused: true }, { type: 'seek', position: 20 },
    ]);
    await f.engine.destroy();
  });
}
test('libvlc: wrong-surface success is rejected and its allocated session reclaimed', async () => {
  const f=fixture('libvlc'); await assert.rejects(start(f,'wrong','external-window'), /not composited/);
  await f.engine.destroy(); assert.deepEqual(f.stops,['wrong']);
});
test('mpv: surface remains truthful until embedded native integration is connected', async () => {
  const f=fixture('mpv'); await start(f,'external','external-window'); assert.equal(f.engine.surface,'external-window');
  await f.engine.destroy();
});
test('mpv: compositor confirmation from the host is preserved', async () => {
  const f=fixture('mpv'); await start(f); assert.equal(f.engine.surface,'composited-window'); await f.engine.destroy();
});
test('libvlc: disposal cancels metadata work scheduled by an early ready event', async () => {
  const f=fixture('libvlc'); const p=f.engine.load('movie.mkv'); await settle();
  f.emit({sessionId:'active',status:'ready'}); f.starts[0].resolve({ok:true,sessionId:'active',surface:'composited-window'}); await p;
  await f.engine.destroy(); await new Promise(r=>setTimeout(r,280)); assert.equal(f.probes.length,0);
});

test('libvlc: an early terminal state rejects startup without reaching the runtime fallback listener', async () => {
  const f = fixture('libvlc');
  const loading = f.engine.load('movie.mkv');
  const rejected = assert.rejects(loading, /could not decode/);
  await settle();
  f.emit({ sessionId: 'active', status: 'error', error: 'could not decode' });
  f.starts[0].resolve({ ok: true, sessionId: 'active', surface: 'composited-window' });
  await rejected;
  assert.deepEqual(f.states, []);
  await f.engine.destroy();
  assert.deepEqual(f.stops, ['active']);
});

test('libvlc: positional state omits tracks and probe-only entries are marked', async () => {
  const f = fixture('libvlc');
  f.probeResult = { tracks: [{ index: 0, type: 'audio', codec: 'aac' }], durationSeconds: 120 };
  await start(f);
  f.emit({ sessionId: 'active', status: 'ready', position: 1 });
  await new Promise(resolve => setTimeout(resolve, 275));
  assert.deepEqual(f.probes, ['movie.mkv']);
  assert.equal(f.states.at(-1).probeData.durationSeconds, 120);
  assert.equal(f.states.at(-1).tracks[0].metadataOnly, true);
  f.emit({ sessionId: 'active', status: 'ready', position: 2,
    tracks: [{ id: 7, type: 'audio', source: 'embedded', selected: true }] });
  assert.equal(f.states.at(-1).tracks[0].id, 7);
  assert.equal(f.states.at(-1).tracks[0].streamIndex, 0);
  assert.equal(f.states.at(-1).tracks[0].metadataOnly, undefined);
  f.emit({ sessionId: 'active', status: 'ready', position: 3 });
  assert.equal(f.states.at(-1).tracks, undefined);
  assert.equal(f.states.at(-1).probeData, undefined);
  await f.engine.destroy();
});

test('libvlc: seeks keep only the latest request while native IPC is busy and propagate rejection', async () => {
  const f = fixture('libvlc');
  const first = deferred();
  await start(f);
  f.handleCommand = (_id, command) => command.position === 10 ? first.promise : false;
  const initialSeek = f.engine.seek(10);
  const middleSeek = f.engine.seek(20);
  const finalSeek = f.engine.seek(30);
  assert.equal(middleSeek, finalSeek);
  assert.deepEqual(f.commands.map(({ value }) => value.position), [10]);
  const rejected = assert.rejects(finalSeek, /could not seek/);
  first.resolve(true);
  await initialSeek;
  await rejected;
  assert.deepEqual(f.commands.map(({ value }) => value.position), [10, 30]);
  await f.engine.destroy();
});

test('libvlc: a duplicate subtitle request shares the in-flight native command', async () => {
  const f = fixture('libvlc');
  const selection = deferred();
  await start(f);
  f.handleCommand = () => selection.promise;
  const first = f.engine.selectSubtitle(7);
  const duplicate = f.engine.selectSubtitle(7);
  assert.equal(first, duplicate);
  assert.equal(f.commands.length, 1);
  selection.resolve(true);
  await first;
  assert.deepEqual(f.states, []);
  await f.engine.destroy();
});
