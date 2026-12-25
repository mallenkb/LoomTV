import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desktopFile, desktopLibrary } from './desktop-library.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'loom-desktop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = desktopFile({ LOOMTV_DATA_DIR: dir });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE meta(key TEXT, value TEXT);
    INSERT INTO meta VALUES('native_owner_profile','p');
    CREATE TABLE profiles(id TEXT, kind TEXT, has_pin INTEGER);
    INSERT INTO profiles VALUES ('p','adult',0), ('q','adult',0);
    CREATE TABLE native_profile_ui(profile_id TEXT, payload_json TEXT);
    INSERT INTO native_profile_ui VALUES ('p','{"appModernHeroMode":"featured","appPlayerControlStyle":"default","appThemeColor":"blue","playbackRewindOnResumeSeconds":1}');
    CREATE TABLE profile_preferences(profile_id TEXT, payload_json TEXT);
    INSERT INTO profile_preferences VALUES ('q','{"skipForwardSeconds":99}'),('p','{"themeColor":"red","skipForwardSeconds":15,"autoplayNextEnabled":true}');
    CREATE TABLE library_roots(id TEXT, locator TEXT, state TEXT, kind TEXT, created_at INTEGER);
    CREATE TABLE media_sources(media_id TEXT, locator TEXT, root_id TEXT, state TEXT, indexed_at INTEGER);
    CREATE TABLE native_progress_locators(profile_id TEXT, media_id TEXT, locator TEXT);
    CREATE TABLE watch_progress(profile_id TEXT,media_id TEXT,position_seconds INTEGER,duration_seconds INTEGER,watched INTEGER,updated_at INTEGER);
    CREATE TABLE profile_list_entries(profile_id TEXT,media_id TEXT,kind TEXT,created_at INTEGER);
    CREATE TABLE catalog_items(id TEXT, media_kind TEXT,title TEXT,year INTEGER,anime_likely INTEGER,extension_json TEXT);
    INSERT INTO catalog_items VALUES('film','movie','Beacon',2025,0,'{}');
    INSERT INTO profile_list_entries VALUES ('q','film','favorite',1);
  `);
  db.prepare("INSERT INTO library_roots VALUES('r',?,'online','movies',0)").run(dir);
  db.prepare("INSERT INTO media_sources VALUES('film',?,'r','online',0)").run(join(dir, 'fixture.mkv'));
  return { path, db, dir };
}

test('desktop path follows platform data roots and the Electron override', () => {
  const home = tmpdir();
  const name = 'loomtv-canonical.sqlite';
  assert.equal(desktopFile({}, 'darwin', home), join(home,'Library','Application Support','LoomTV',name));
  assert.equal(desktopFile({ APPDATA: home }, 'win32', home), join(home,'LoomTV',name));
  assert.equal(desktopFile({ XDG_CONFIG_HOME: home }, 'linux', home), join(home,'LoomTV',name));
  assert.equal(desktopFile({ LOOMTV_DATA_DIR: home }, 'darwin', home), join(home,name));
});

test('closed canonical library stays byte-identical, with no new sidecars', t => {
  const { path, db, dir } = fixture(t);
  db.close();
  const before = readFileSync(path);
  const result = desktopLibrary(path);
  assert.equal(result.issue, undefined);
  assert.equal(result.catalog.length, 1);
  assert.equal(result.catalog[0].title, 'Beacon');
  assert.deepEqual(result.settings, { color:'red', featured:true, classic_controls:true, autoplay:true, skip_forward_seconds:15, rewind_seconds:1 });
  assert.deepEqual(result.favorites, []);
  assert.deepEqual(readdirSync(dir), ['loomtv-canonical.sqlite']);
  assert.ok(readFileSync(path).equals(before));
});

test('active WAL uses committed rows only and never changes the source transaction', t => {
  const { path, db } = fixture(t);
  try {
    db.exec("UPDATE catalog_items SET title='Committed'; BEGIN; UPDATE catalog_items SET title='Pending'");
    assert.equal(desktopLibrary(path).catalog[0].title, 'Committed');
    assert.equal(db.prepare('SELECT title FROM catalog_items').get().title, 'Pending');
    db.exec("ROLLBACK; UPDATE profiles SET has_pin=1 WHERE id='p'");
    assert.deepEqual(desktopLibrary(path), { issue:'owner' });
    db.exec("UPDATE profiles SET has_pin=0, kind='child' WHERE id='p'");
    assert.deepEqual(desktopLibrary(path), { issue:'owner' });
  } finally { db.close(); }
});

test('missing, partial and invalid sources fail closed without initializing a database', t => {
  const { path, db, dir } = fixture(t);
  db.close();
  assert.deepEqual(desktopLibrary(join(dir,'missing.sqlite')), { issue:'missing' });
  assert.deepEqual(desktopLibrary('relative.sqlite'), { issue:'format' });
  writeFileSync(path+'-wal', 'incomplete');
  assert.deepEqual(desktopLibrary(path), { issue:'busy' });
  assert.equal(readFileSync(path+'-wal','utf8'), 'incomplete');
});

test('only global tracks for the owner load and omit file-specific track identifiers', t => {
  const { db, path } = fixture(t);
  db.exec(`CREATE TABLE track_preferences(profile_id TEXT, scope TEXT, payload_json TEXT);
    INSERT INTO track_preferences VALUES
      ('q','player:defaults','{"audio":{"enabled":true,"language":"fr"}}'),
      ('p','per-file','{"audio":{"enabled":false}}'),
      ('p','player:defaults','{"audio":{"enabled":true,"language":"es","index":7,"title":"/fixture/subtitle.srt"},"subtitle":{"enabled":false,"forced":true}}');`);
  db.close();
  const data = desktopLibrary(path);
  assert.deepEqual(data.settings.audio_preference, { enabled:true, language:'es' });
  assert.deepEqual(data.settings.subtitle_preference, { enabled:false, forced:true });
});

test('a series saved by parent id opens its earliest indexed episode', t => {
  const { db, path, dir } = fixture(t);
  db.exec(`ALTER TABLE catalog_items ADD COLUMN series_season INTEGER;
    ALTER TABLE catalog_items ADD COLUMN series_episode INTEGER;
    INSERT INTO catalog_items VALUES
      ('show','series','Signal',2023,0,'{}',NULL,NULL),
      ('b','episode','Later',2023,0,'{"seriesId":"show"}',2,3),
      ('missing','episode','Missing',2023,0,'{"seriesId":"show"}',1,1),
      ('a','episode','First',2023,0,'{"seriesId":"show"}',1,2);
    INSERT INTO profile_list_entries VALUES ('p','show','watchlist',5);`);
  const insert = db.prepare("INSERT INTO media_sources VALUES(?,?,'r','online',0)");
  db.prepare("INSERT INTO media_sources VALUES('missing',?,'r','missing',0)").run(join(dir,'missing.mkv'));
  insert.run('b', join(dir,'b.mkv'));
  insert.run('a', join(dir,'a.mkv'));
  db.close();
  assert.deepEqual(desktopLibrary(path).watchlist, [join(dir,'a.mkv')]);
});

// Minimal synthetic LevelDB bytes. No desktop process or real app data.
const bytes = (...items) => Buffer.concat(items.map(v => Buffer.isBuffer(v) ? v : Buffer.from(v)));
function fixed(n, width = 4) {
  const b = Buffer.alloc(width);
  if (width === 8) b.writeBigUInt64LE(BigInt(n));
  else b.writeUIntLE(n, 0, width);
  return b;
}
function vint(n) { return Buffer.from(n < 128 ? [n] : [128 | (n & 127), ...vint(n >>> 7)]); }
function field(v) { return bytes(vint(v.length), v); }
function checksum(data) {
  let n = -1;
  for (const b of data) {
    n ^= b;
    for (let i = 0; i < 8; i++) n = n & 1 ? 0x82f63b78 ^ (n >>> 1) : n >>> 1;
  }
  n = ~n;
  return fixed(((n >>> 15 | n << 17) + 0xa282ead8) >>> 0);
}
function record(data, kind = 1) {
  const payload = bytes([kind], data);
  return bytes(checksum(payload), fixed(data.length, 2), payload);
}
const rendererKey = name => Buffer.from('_loomtv://app\0\x01' + name);
const key = rendererKey('loom:layout:1:p');
const rendererValue = layout => bytes([1], JSON.stringify(layout));
const layout = { order: ['Movies','Pinned','My List','Continue Watching','TV Shows','Anime'],
  hidden: ['TV Shows'], pins: ['film','offline'], shortcuts: { j:'x' }, scale: 0.8, spacing: 1.5 };
function batch(seq, entries) {
  return bytes(fixed(seq,8), fixed(entries.length), ...entries.map(([id, value]) =>
    value ? bytes([1], field(id), field(value)) : bytes([0], field(id))));
}
function store(dir, edit = []) {
  const root = join(dir, 'Local Storage', 'leveldb');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'CURRENT'), 'MANIFEST-000001\n');
  writeFileSync(join(root, 'MANIFEST-000001'), record(bytes([2, 3], edit)));
  return root;
}

test('only an explicit layout request reads the unlocked LoomTV owner in the canonical store', t => {
  const { path, db, dir } = fixture(t);
  db.close();
  const root = store(dir);
  const log = join(root, '000003.log');
  const other = rendererKey('loom:layout:1:q');
  const hidden = rendererKey('loomtv:sidebar-visibility:v1:["local","p"]');
  const data = batch(1, [[other, rendererValue({ ...layout, scale: 1 })], [key, rendererValue(layout)],
    [hidden, bytes([0], Buffer.from('["movies","home"]','utf16le'))]]);
  const original = bytes(record(data.subarray(0,40), 2), record(data.subarray(40), 4));
  writeFileSync(log, original);
  assert.equal(desktopLibrary(path).settings.pins, undefined);
  const settings = desktopLibrary(path, true).settings;
  assert.deepEqual(settings.pins, [join(dir, 'fixture.mkv')]);
  assert.equal(settings.keys, 'kxlfr,.');
  assert.deepEqual(settings.home_order, [4,5,1,0,3,2]);
  assert.deepEqual(settings.hidden_sidebar, ['movies']);
  assert.equal(settings.hidden_rows, 8);
  assert.equal(settings.grid_spacing, 150);
  assert.equal(settings.poster_scale, 80);
  assert.deepEqual(readFileSync(log), original);
  const preview = JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname,'desktop-library.mjs')], {
    env: { LOOMTV_DATA_DIR: dir, HOME: dir },
    input: JSON.stringify({ layout: true, settingsOnly: true }),
  }));
  assert.deepEqual(preview.settings, settings);
  assert.deepEqual(Object.keys(preview).sort(), ['settings','skipped']);
  writeFileSync(log, bytes(original, record(batch(10, [[key]]))));
  assert.equal(desktopLibrary(path, true).settings.pins, undefined);
  writeFileSync(log, original.subarray(0, -3));
  assert.equal(desktopLibrary(path, true).settings.pins, undefined);
  assert.equal(desktopLibrary(path, true).catalog[0].title, 'Beacon');
  rmSync(log);
  writeFileSync(join(dir, 'redirect'), original);
  symlinkSync(join(dir, 'redirect'), log);
  assert.equal(desktopLibrary(path, true).settings.pins, undefined);
});

function block(k, v, compressed = false) {
  const payload = bytes([0], vint(k.length), vint(v.length), k, v, fixed(0), fixed(1));
  const encoded = compressed ? bytes(vint(payload.length), [244], fixed(payload.length - 1, 2), payload) : payload;
  const raw = bytes(encoded, [compressed ? 1 : 0]);
  return bytes(raw, checksum(raw));
}

test('an active compressed table is superseded by newer writes and tombstones', t => {
  const { path, db, dir } = fixture(t);
  db.close();
  const internal = bytes(key, fixed(2 * 256 + 1, 8));
  const data = block(internal, rendererValue(layout), true);
  const index = block(internal, bytes([0], vint(data.length - 5)));
  const footer = Buffer.alloc(48);
  bytes([0,0], vint(data.length), vint(index.length - 5)).copy(footer);
  footer.writeBigUInt64LE(0xdb4775248b80fb57n, 40);
  const table = bytes(data, index, footer);
  const root = store(dir, bytes([7,0,2], vint(table.length), field(internal), field(internal)));
  writeFileSync(join(root,'000002.ldb'), table);
  assert.equal(desktopLibrary(path, true).settings.keys, 'kxlfr,.');
  writeFileSync(join(root,'000003.log'), record(batch(7, [[key, rendererValue({ ...layout, shortcuts:{} })]])));
  assert.equal(desktopLibrary(path, true).settings.keys, 'kjlfr,.');
  writeFileSync(join(root,'000003.log'), record(batch(8, [[key]])));
  assert.equal(desktopLibrary(path, true).settings.keys, undefined);
});
