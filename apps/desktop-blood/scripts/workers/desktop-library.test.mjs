import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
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
