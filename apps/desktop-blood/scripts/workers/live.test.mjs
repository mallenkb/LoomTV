import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { handle, healthFile, healthKey } from './live.mjs';
import { seal, unseal, writeWhole } from './live-lib.mjs';

const dir = mkdtempSync(join(tmpdir(), 'loom-live-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const key = 'ab'.repeat(32);
const now = 1_800_000_000;
const stamp = seconds => new Date(seconds * 1000).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
const playlist = [
  '#EXTM3U x-tvg-url="https://guide.example/tv.xml.gz"',
  '#EXTINF:-1 tvg-id="rain.tv@SD" tvg-logo="https://img.example/rain.png" group-title="Weather;News",Rain TV (720p)',
  'https://tv.example/secret-token/rain.m3u8',
  '#EXTINF:-1 tvg-id="clay.tv" group-title="Craft",Clay TV',
  'https://tv.example/secret-token/clay.m3u8',
  '#EXTINF:-1,An ungrouped channel',
  'https://tv.example/secret-token/other.m3u8',
  '#EXTINF:-1,Old',
  'http://tv.example/old.m3u8',
].join('\n');
const guide = `<tv><programme channel="rain.tv" start="${stamp(now - 600)}" stop="${stamp(now + 600)}"><title>Morning rain &amp; wind</title><desc>All about rain.</desc></programme>
<programme channel="rain.tv" start="${stamp(now + 600)}" stop="${stamp(now + 1800)}"><title>Clouds</title></programme>
<programme channel="unknown.tv" start="${stamp(now)}" stop="${stamp(now + 1800)}"><title>Elsewhere</title></programme></tv>`;
const reply = (body, status = 200) => new Response(body, { status });
const fetch = async url => url.includes('guide') ? reply(gzipSync(guide)) : reply(playlist);
const base = { dir, key, id: 's1', now };

test('a playlist is stored encrypted, sorted and grouped', async () => {
  const result = await handle({ ...base, cmd: 'playlist', url: 'https://lists.example/get?password=private' }, { fetch });
  assert.deepEqual(result, { channels: 3, insecure: 1, invalid: 0, guide: true, refreshed: now });
  const loaded = await handle({ ...base, cmd: 'load' });
  assert.deepEqual(loaded.groups, ['Craft', 'News', 'Weather']);
  assert.deepEqual(loaded.channels.map(channel => channel.n), ['Clay TV', 'Rain TV', 'An ungrouped channel']);
  assert.deepEqual(loaded.channels.map(channel => channel.r), [1, 2, 0]);
  assert.deepEqual(loaded.channels[1].c, [1, 2]);
  assert.equal(loaded.channels[1].e, 'rain.tv');
  assert.equal(loaded.channels[1].v, 'rain.tv@SD');
  assert.equal(loaded.states, '000');
  for (const name of readdirSync(join(dir, 'live'))) {
    const file = join(dir, 'live', name);
    assert.ok(!readFileSync(file).includes('secret-token'));
    assert.equal(statSync(file).mode & 0o077, 0);
  }
});

test('the guide answers by channel, time and program name', async () => {
  assert.deepEqual(await handle({ ...base, cmd: 'guide', count: 0 }, { fetch }), { entries: 2 });
  const loaded = await handle({ ...base, cmd: 'load' });
  assert.deepEqual(loaded.channels.map(channel => channel.p), [false, true, false]);
  const shown = await handle({ ...base, cmd: 'window', keys: ['clay.tv', 'rain.tv', ''], from: now - 3600, to: now + 3600 });
  assert.equal(shown.rows[0].length, 0);
  assert.deepEqual(shown.rows[1].map(item => item.title), ['Morning rain & wind', 'Clouds']);
  assert.equal(shown.rows[1][0].about, 'All about rain.');
  assert.deepEqual(await handle({ ...base, cmd: 'find', query: 'WIND rain', now }), { keys: ['rain.tv'] });
  assert.deepEqual(await handle({ ...base, cmd: 'find', query: '100%', now }), { keys: [] });
});

test('a guide that fails keeps the old listings and explains why', async () => {
  const failed = await handle({ ...base, cmd: 'guide', guide: 'https://guide.example/x', count: 2 }, { fetch: async () => reply('', 503) });
  assert.equal(failed.entries, 2);
  assert.equal(failed.warning, 'Channels were updated, but the guide was not: The guide server answered 503.');
  const kept = await handle({ ...base, cmd: 'window', keys: ['rain.tv'], from: now, to: now + 60 });
  assert.equal(kept.rows[0].length, 1);
});

test('provider errors never repeat the address', async () => {
  const input = { ...base, id: 's2', cmd: 'playlist', url: 'https://lists.example/get?password=private' };
  const fail = error => handle(input, { fetch: async () => { throw error; } });
  await assert.rejects(fail(new Error('fetch failed for https://lists.example/get?password=private')), /could not be downloaded/);
  await assert.rejects(fail(new Error('https://lists.example/get?password=private')), error => !error.message.includes('private'));
  await assert.rejects(handle({ ...input, url: 'http://lists.example/a' }), /must use https/);
  await assert.rejects(handle(input, { fetch: async () => reply('', 403) }), /The playlist server answered 403\./);
  await assert.rejects(handle(input, { fetch: async () => reply('#EXTM3U') }), /contains no channels/);
  await assert.rejects(handle({ ...input, id: '../x' }, { fetch }), /no longer exists/);
});

test('private addresses are refused by the shared transport', async () => {
  await assert.rejects(handle({ ...base, id: 's3', cmd: 'playlist', url: 'https://127.0.0.1/list.m3u' }), /does not open this playlist address/);
});

test('local playlists and guides are read from disk', async () => {
  const list = join(dir, 'mine.m3u');
  const listing = join(dir, 'mine.xml');
  writeFileSync(list, playlist);
  writeFileSync(listing, guide);
  assert.equal((await handle({ ...base, id: 's4', cmd: 'playlist', path: list })).channels, 3);
  assert.deepEqual(await handle({ ...base, id: 's4', cmd: 'guide', guide_path: listing }), { entries: 2 });
  await assert.rejects(handle({ ...base, id: 's4', cmd: 'playlist', path: join(dir, 'gone.m3u') }), /could not find the playlist file/);
});

test('channel states count working, hidden and waiting channels', async () => {
  const at = Date.now();
  const url = name => healthKey(`https://tv.example/secret-token/${name}.m3u8`);
  writeWhole(healthFile(dir), JSON.stringify({ streams: {
    [url('clay')]: { status: 'ok', failures: 0, hidden: false, checked: at, analyzed: at },
    [url('rain')]: { status: 'dead', failures: 2, hidden: true, checked: at, analyzed: 0 },
    [url('other')]: { status: 'dead', failures: 1, hidden: false, checked: at, analyzed: 0 },
  }, progress: { id: 's1', checked: 3, total: 9 } }));
  const state = await handle({ ...base, cmd: 'state', ids: ['s1'] });
  assert.equal(state.states, '120');
  assert.deepEqual(state.sources, [{ id: 's1', working: 1, hidden: 1, waiting: 1 }]);
  assert.equal(state.progress.total, 9);
});

test('a wrong key and a removed source read as missing', async () => {
  const file = join(dir, 'sample');
  seal(file, { a: 1 }, key);
  assert.deepEqual(unseal(file, key), { a: 1 });
  assert.equal(unseal(file, 'cd'.repeat(32)), null);
  assert.throws(() => unseal(file, ''), /Keychain/);
  await handle({ ...base, cmd: 'forget' });
  assert.equal((await handle({ ...base, cmd: 'load' })).missing, true);
});
