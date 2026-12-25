import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { preview, readSnapshot } from './import.mjs';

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
    appThemeMode: 'light', appHomeStyle: 'default', showProviderRatingBadges: false, appLoaderStyle: 'horizontal-logo',
    appThemeColor: 'twitch', appModernHeroMode: 'continue-watching', autoplayNextEnabled: false,
    playbackSkipBackSeconds: 8, playbackSkipForwardSeconds: 17, playbackRewindOnResumeSeconds: 0,
    hiddenSidebarItems: ['movies'], layout: { pins: ['unsupported'] },
  } };
  writeFileSync(path, JSON.stringify(bundle));
  assert.deepEqual(preview(path).settings, {
    light_mode: true, classic_home: true, show_ratings: false, loader: 2, hidden_sidebar: ['movies'],
    color: 'twitch', featured: false, autoplay: false,
    skip_back_seconds: 8, skip_forward_seconds: 17, rewind_seconds: 0,
  });
  bundle.preferences = { appThemeMode: 'unknown', appHomeStyle: 0, showProviderRatingBadges: 'no', appLoaderStyle: 'unknown',
    appThemeColor: 'invalid', appModernHeroMode: 1, autoplayNextEnabled: 'false',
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

test('canonical series, offline episodes and cached renditions use the matched parent, never a same-name release', () => {
  const root = mkdtempSync(join(dir, 'fixture-'));
  const path = join(root, 'loomtv-canonical.sqlite');
  backup(path);
  const cache = join(root, 'artwork-cache');
  mkdirSync(cache);
  const poster = join(cache, 'poster.jpg'), logo = join(cache, 'logo.png'), still = join(cache, 'still.webp');
  const photo = join(cache, 'photo.jpg'), backdrop = join(cache, 'backdrop.jpg');
  const episode = join(dir, 'Offline', 'unrelated filename.mkv');
  for (const file of [poster, logo, still, photo, backdrop]) writeFileSync(file, 'fixture');
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      ALTER TABLE catalog_items ADD COLUMN id TEXT;
      ALTER TABLE catalog_items ADD COLUMN series_season INTEGER;
      ALTER TABLE catalog_items ADD COLUMN series_episode INTEGER;
      ALTER TABLE catalog_items ADD COLUMN created_at INTEGER;
      ALTER TABLE catalog_items ADD COLUMN updated_at INTEGER;
      UPDATE catalog_items SET id='v';
      CREATE TABLE artwork_cache(source_url TEXT, cache_path TEXT);
      INSERT INTO catalog_items VALUES ('series','Same Name',2000,0,'{}','other',NULL,NULL,0,0);
      INSERT INTO catalog_items VALUES ('episode','Hidden',NULL,0,'{"seriesId":"series","nativeEpisodeHidden":true}','hidden',1,1,0,0);
      INSERT INTO catalog_items VALUES ('movie','Removed',1998,0,'{"nativeRemoved":true}','removed',NULL,NULL,0,0);
      INSERT INTO catalog_items VALUES ('episode','Arrival',NULL,0,'{"seriesId":"series","metadata":{"still":"https://example.invalid/still","airDate":"2024-03-22","localMetadata":{"durationSeconds":2580}},"rating":8.5,"summary":"Story"}','e',2,3,0,0);
    `);
    const cacheImage = db.prepare('INSERT INTO artwork_cache VALUES (?,?)');
    cacheImage.run('https://image.tmdb.org/t/p/w342/p.jpg', poster);
    cacheImage.run('https://example.invalid/logo', logo);
    cacheImage.run('https://example.invalid/still', still);
    cacheImage.run('https://example.invalid/photo#loom-width=185', photo);
    cacheImage.run('https://example.invalid/backdrop', backdrop);
    const source = db.prepare('INSERT INTO media_sources VALUES (?,?,?,9)');
    source.run(episode, 'e', 'offline');
    source.run(join(dir, 'Hidden.mkv'), 'hidden', 'online');
    source.run(join(dir, 'Removed.mkv'), 'removed', 'online');
    source.run('https://example.invalid/not-local.mkv', 'v', 'online');
    db.prepare("INSERT INTO catalog_items VALUES ('series','Same Name',2024,1,?,'series',NULL,NULL,1700000000000,1700000001000)")
      .run(JSON.stringify({
        summary: 'Preferred summary', artwork: { logo: 'https://example.invalid/logo' },
        providerIds: { imdbId: 'tt0000001', tmdbId: '42' }, genres: ['Drama'], rating: 7.9,
        metadata: { summary: 'Old summary', contentRating: 'TV-14', runtime: '43 min', poster: 'https://image.tmdb.org/t/p/original/p.jpg',
          backdropCandidates: ['https://example.invalid/backdrop'], providerRatings: { imdb: { value: 8, scale: 10 } },
          cast: [{ name: 'Actor', character: 'Lead', image: 'https://example.invalid/photo' }],
          streamingProviders: [{ name: 'Stream', logoUrl: 'https://example.invalid/private' }] },
      }));
    const result = readSnapshot(db, true);
    assert.equal(result.catalog.length, 2);
    assert.deepEqual(result.catalog.find(item => item.path === episode),
      { path: episode, title: 'Same Name', kind: 'Series', year: '2024', episode_order: 2003, episode: 'S02E03', episode_title: 'Arrival' });
    const title = result.titles.find(item => item.year === '2024');
    assert.equal(title.summary, 'Preferred summary');
    assert.equal(title.added, 1700000000);
    assert.equal(title.rating, 79);
    assert.equal(title.content_rating, 'TV-14');
    assert.equal(title.imdb, 'tt0000001');
    assert.deepEqual(title.providers, ['Stream']);
    assert.deepEqual(title.scores, [{ source: 'IMDb', value: '8/10' }]);
    assert.deepEqual([title.poster, title.logo, title.backdrop], [poster, logo, backdrop]);
    assert.deepEqual(title.cast, [{ name: 'Actor', role: 'Lead', image: photo }]);
    assert.deepEqual(title.episodes, [{ order: 2003, title: 'Arrival', summary: 'Story', still, air_date: '2024-03-22', rating: 85, runtime: 43 }]);
    assert.ok(!result.titles.find(item => item.year === '2000').episodes);
    assert.ok(!JSON.stringify(result).includes('https:'));
    assert.equal(readSnapshot(db).catalog, undefined);
  } finally { db.close(); }
});

test('untrusted cache paths, remote links and unapproved local files never become artwork', () => {
  const root = mkdtempSync(join(dir, 'guard-'));
  const path = join(root, 'library.sqlite');
  backup(path);
  const cache = join(root, 'artwork-cache');
  mkdirSync(cache);
  const foreign = join(root, 'outside.jpg');
  writeFileSync(foreign, 'fixture');
  const linked = join(cache, 'linked.jpg');
  if (process.platform !== 'win32') symlinkSync(foreign, linked);
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE artwork_cache(source_url TEXT, cache_path TEXT)');
    const put = db.prepare('INSERT INTO artwork_cache VALUES (?,?)');
    put.run('https://example.invalid/one', linked);
    put.run('https://example.invalid/two', foreign);
    db.prepare('UPDATE catalog_items SET extension_json=?').run(JSON.stringify({ metadata: {
      poster: 'https://example.invalid/one', logo: 'https://example.invalid/two', backdrop: foreign,
      cast: [{ name: 'Name', image: 'https://example.invalid/uncached' }], trailerUrl: 'https://example.invalid/watch',
    } }));
    const item = readSnapshot(db).titles[0];
    assert.ok(!item.poster && !item.logo && !item.backdrop && !item.trailer);
    assert.deepEqual(item.cast, [{ name: 'Name' }]);
  } finally { db.close(); }
});

test('Live TV addresses require a separate backup import and an unlocked owner', () => {
  const path = join(dir, 'playlists.db');
  backup(path);
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE iptv_sources(name TEXT, icon_id TEXT, playlist_url TEXT, epg_url TEXT, sort_order INTEGER);
      INSERT INTO iptv_sources VALUES
        ('News', 'news', 'https://sample.invalid/list?demo=one', 'https://sample.invalid/guide', 2),
        ('https://sample.invalid/hidden', 'unknown', 'https://sample.invalid/second', 'file:///fixture', 1),
        ('Plain', 'sports', 'http://sample.invalid/list', '', 3);
    `);
  } finally { db.close(); }
  const overview = preview(path);
  assert.equal(overview.live_count, 2);
  assert.ok(!JSON.stringify(overview).includes('sample.invalid'));
  const result = preview(path, true);
  assert.deepEqual(result.sources, [
    { name: 'Live TV', icon: 'general', playlist: 'https://sample.invalid/second', guide: '' },
    { name: 'News', icon: 'news', playlist: 'https://sample.invalid/list?demo=one', guide: 'https://sample.invalid/guide' },
  ]);
  const locked = new DatabaseSync(path);
  try { locked.exec('UPDATE profiles SET has_pin=1'); } finally { locked.close(); }
  assert.deepEqual(preview(path, true), { issue: 'owner' });
});

test('enriched profile layout resolves local pins, old section IDs and explicit shortcuts', () => {
  const path = join(dir, 'extra-layout.json');
  const bundle = { format: 'loomtv.profile.v1', profile: { type: 'owner' }, progress: {},
    preferences: { sidebarNavOrder: ['movies','tv','anime','my-list','discover','divider','live:news','movies','home'],
      hiddenSidebarItems: ['home','settings','tv','tv'] },
    desktopLayout: { order: ['Movies','Continue Watching','TV Shows','Anime','My List'], hidden: ['Anime','TV Shows'],
      pins: ['a','missing','a','b'], shortcuts: { k: 'x', '.': 'e' }, scale: 1.2, spacing: 0.5 },
    mediaPaths: { a: movie, b: 'https://invalid.example/movie.mkv' } };
  writeFileSync(path, JSON.stringify(bundle));
  const result = preview(path);
  assert.deepEqual(result.settings, {
    home_order: [5,4,0,3,2,1], hidden_rows: 12, pins: [movie], keys: 'xjlfr,e', poster_scale: 120, grid_spacing: 50,
    sidebar_order: ['movies','tv','anime','my-list','discover','divider','live:news'], hidden_sidebar: ['tv'],
  });
  assert.equal(result.skipped, 2);
  bundle.desktopLayout.shortcuts = { k: 'j' };
  bundle.desktopLayout.order[0] = 'Anime';
  bundle.desktopLayout.hidden = [];
  bundle.preferences.hiddenSidebarItems = [];
  writeFileSync(path, JSON.stringify(bundle));
  const invalid = preview(path).settings;
  assert.equal(invalid.keys, undefined);
  assert.equal(invalid.home_order, undefined);
  assert.equal(invalid.hidden_rows, 0);
  assert.deepEqual(invalid.hidden_sidebar, []);
});
