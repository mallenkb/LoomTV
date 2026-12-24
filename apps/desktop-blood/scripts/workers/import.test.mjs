import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { preview } from './import.mjs';

const dir = mkdtempSync(join(tmpdir(), 'loom-import-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const movie = join(dir, 'Sample Film.mkv');

function backup(path, pin = 0) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE meta(key TEXT, value TEXT);
      INSERT INTO meta VALUES ('native_owner_profile','a');
      CREATE TABLE profiles(id TEXT, kind TEXT, has_pin INTEGER);
      CREATE TABLE library_roots(locator TEXT, state TEXT, created_at INTEGER);
      CREATE TABLE media_sources(locator TEXT, media_id TEXT, state TEXT, indexed_at INTEGER);
      CREATE TABLE native_progress_locators(profile_id TEXT, media_id TEXT, locator TEXT);
      CREATE TABLE watch_progress(profile_id TEXT,media_id TEXT,position_seconds INTEGER,duration_seconds INTEGER,watched INTEGER,updated_at INTEGER);
      INSERT INTO watch_progress VALUES ('a','v',45,100,0,2),('b','v',81,100,1,3);
      CREATE TABLE profile_list_entries(profile_id TEXT, media_id TEXT,kind TEXT, created_at INTEGER);
      INSERT INTO profile_list_entries VALUES ('a','v','favorite',1),('a','v','watchlist',2),('a','missing','watched',3),('b','v','watched',4);
      CREATE TABLE catalog_items(media_kind TEXT,title TEXT,year INTEGER,anime_likely INTEGER,extension_json TEXT);
      INSERT INTO catalog_items VALUES ('movie','Sample Film',2025,1,'{"summary":"Example"}');
    `);
    db.prepare("INSERT INTO profiles VALUES ('a','adult',?)").run(pin);
    db.prepare("INSERT INTO library_roots VALUES (?,'online',1),(?,'removed',2)").run(dir, dir);
    db.prepare("INSERT INTO media_sources VALUES (?,'v','online',99)").run(movie);
  } finally {
    db.close();
  }
}

test('Electron backup preview reads only owner rows without changing SQLite or creating sidecars', () => {
  const path = join(dir, 'library #1.sqlite');
  backup(path);
  const before = readFileSync(path);
  const files = readdirSync(dir);
  const result = JSON.parse(execFileSync(process.execPath, ['--no-warnings', join(import.meta.dirname, 'import.mjs')], {
    input: JSON.stringify(path),
  }));
  assert.deepEqual(result.roots, [dir]);
  assert.deepEqual(result.history, [{ path: movie, position_seconds: 45, duration_seconds: 100, completed: false }]);
  assert.deepEqual(result.favorites, [movie]);
  assert.deepEqual(result.watchlist, [movie]);
  assert.equal(result.skipped, 1);
  assert.equal(result.titles[0].anime, true);
  assert.equal(result.titles[0].summary, 'Example');
  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual(readdirSync(dir), files);
});

test('locked owner and active database exports do not expose content', () => {
  const path = join(dir, 'locked.db');
  backup(path, 1);
  assert.deepEqual(preview(path), { issue: 'owner' });
  writeFileSync(path + '-wal', 'placeholder');
  assert.deepEqual(preview(path), { issue: 'live' });
  assert.equal(readFileSync(path + '-wal', 'utf8'), 'placeholder');
});

test('profile JSON keeps local history, skips remote entries, and refuses unsupported profiles', () => {
  const path = join(dir, 'sample.loomprofile.json');
  const record = { duration: 90, position: 51.8, watched: false, updatedAt: 100 };
  const bundle = { format: 'loomtv.profile.v1', profile: { type: 'standard' },
    progress: { [movie]: record, 'https://invalid.example/film.mp4': record, '//server.invalid/share/film.mkv': record },
    lists: [{ mediaId: 'opaque', kind: 'favorite' }] };
  writeFileSync(path, JSON.stringify(bundle));
  const result = preview(path);
  assert.equal(result.skipped, 3);
  assert.deepEqual(result.history, [{ path: movie, position_seconds: 51, duration_seconds: 90, completed: false }]);
  assert.deepEqual(result.roots, []);
  bundle.profile.type = 'kid';
  writeFileSync(path, JSON.stringify(bundle));
  assert.deepEqual(preview(path), { issue: 'format' });
});

test('profile preview retains explicit off and zero values and omits unsupported state', () => {
  const path = join(dir, 'settings.json');
  const bundle = { format: 'loomtv.profile.v1', profile: { type: 'owner' }, progress: {}, preferences: {
    appThemeColor: 'twitch', appModernHeroMode: 'continue-watching', autoplayNextEnabled: false,
    playbackSkipBackSeconds: 8, playbackSkipForwardSeconds: 17, playbackRewindOnResumeSeconds: 0,
    hiddenSidebarItems: ['movies'], layout: { pins: ['unsupported'] },
  } };
  writeFileSync(path, JSON.stringify(bundle));
  assert.deepEqual(preview(path).settings, {
    color: 'twitch', featured: false, autoplay: false,
    skip_back_seconds: 8, skip_forward_seconds: 17, rewind_seconds: 0,
  });
  bundle.preferences = { appThemeColor: 'invalid', appModernHeroMode: 1, autoplayNextEnabled: 'false',
    playbackSkipBackSeconds: 0, playbackSkipForwardSeconds: 3601, playbackRewindOnResumeSeconds: 31 };
  writeFileSync(path, JSON.stringify(bundle));
  assert.deepEqual(preview(path).settings, {});
});

test('database settings follow the unlocked owner and root kinds stay aligned with local roots', () => {
  const path = join(dir, 'owner-prefs.db');
  backup(path);
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      ALTER TABLE library_roots ADD COLUMN kind TEXT;
      UPDATE library_roots SET kind='anime';
      INSERT INTO library_roots VALUES ('relative','online',0,'movies');
      CREATE TABLE profile_preferences(profile_id TEXT, preferences_json TEXT);
      INSERT INTO profile_preferences VALUES ('b','{"appThemeColor":"blue","autoplayNextEnabled":false}'),
        ('a','{"appThemeColor":"orange","appModernHeroMode":"featured","autoplayNextEnabled":true}');
    `);
  } finally { db.close(); }
  const before = readFileSync(path);
  const files = readdirSync(dir);
  const result = preview(path);
  assert.deepEqual(result.settings, { color: 'orange', featured: true, autoplay: true });
  assert.deepEqual(result.roots, [dir]);
  assert.deepEqual(result.root_kinds, ['anime']);
  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual(readdirSync(dir), files);
});

test('corrupt owner preferences do not discard watch history or import another profile', () => {
  const path = join(dir, 'corrupt-prefs.db');
  backup(path);
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE profile_preferences(profile_id TEXT, preferences_json TEXT);
      INSERT INTO profile_preferences VALUES ('a','invalid JSON'), ('b','{"autoplayNextEnabled":true}');
    `);
  } finally { db.close(); }
  const result = preview(path);
  assert.deepEqual(result.settings, {});
  assert.equal(result.history.length, 1);
  assert.equal(result.history[0].position_seconds, 45);
});
