import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'loom-captions-'));
after(() => rmSync(root, { recursive: true, force: true }));
execFileSync(process.execPath, [join(import.meta.dirname, '../workers-package.mjs'), root]);
const worker = join(root, 'Contents/Resources/Server/workers/captions.mjs');
const onlineWorker = pathToFileURL(join(root, 'Contents/Resources/Server/workers/online-subtitles.mjs'));
const discover = video => JSON.parse(execFileSync(process.execPath, [worker], { input: JSON.stringify({ video }) }));

test('subtitle selection respects episode boundaries and matches language tags', () => {
  const dir = join(root, 'episodes');
  mkdirSync(join(dir, 'Subs', 'Show.S01E01'), { recursive: true });
  for (const file of ['Show.S01E01.mkv', 'Show.S01E01.en.forced.srt', 'Show.S01E010.srt',
    'Show.S01E02.ass', 'Show.S01E01.ini', '.Show.S01E01.srt', 'Subs/Show.S01E01.es.srt',
    'Subs/Show.S01E01/de.vtt', 'Subs/Show.S01E02.ass']) {
    writeFileSync(join(dir, file), 'sample');
  }
  writeFileSync(join(dir, 'Show.S01E01.empty.srt'), '');
  if (process.platform !== 'win32') {
    symlinkSync('Show.S01E02.ass', join(dir, 'Show.S01E01.link.ass'));
    symlinkSync('Subs', join(dir, 'Captions'));
  }
  const result = discover(join(dir, 'Show.S01E01.mkv'));
  assert.equal(result.truncated, false);
  assert.deepEqual(result.files.map(f => basename(f.path)).sort(),
    ['Show.S01E01.en.forced.srt', 'Show.S01E01.es.srt', 'de.vtt']);
  assert.ok(result.files.some(f => f.label.startsWith('English')));
  assert.ok(result.files.some(f => f.label.startsWith('Spanish')));
});

test('VobSub index and data appear as one subtitle choice', () => {
  const dir = join(root, 'movie');
  mkdirSync(dir);
  for (const ext of ['mp4', 'idx', 'sub']) writeFileSync(join(dir, 'Movie.' + ext), 'sample');
  const result = discover(join(dir, 'Movie.mp4'));
  assert.deepEqual(result.files.map(f => basename(f.path)), ['Movie.idx']);
});

test('invalid input never starts discovery', () => {
  for (const video of ['https://example.invalid/video.mp4', 'relative.mp4', root]) {
    const result = spawnSync(process.execPath, [worker], { input: JSON.stringify({ video }) });
    assert.equal(result.status, 1);
    assert.equal(result.stdout.length, 0);
  }
});

test('OpenSubtitles v3 sends only the selected ID and returns English-first approved results', async () => {
  const { requestOnlineSubtitles } = await import(onlineWorker);
  const requests = [];
  const mock = async (url, options) => {
    requests.push(url);
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.referrerPolicy, 'no-referrer');
    return Response.json({ subtitles: [
      { lang: 'fra', url: 'https://subs.strem.io/en/download/synthetic-1', movieReleaseName: 'Première' },
      { lang: 'eng', url: 'https://subs2.strem.io/en/download/synthetic-2', subtitleFileName: 'Original.srt' },
      { lang: 'eng', url: 'https://example.invalid/en/download/synthetic-3' },
    ] });
  };
  const search = target => requestOnlineSubtitles({ operation: 'search', target }, mock, root);
  const data = await search('tt1234567:0:1');
  assert.deepEqual(data.files.map(file => file.language), ['English', 'French']);
  assert.equal(data.files[0].label, 'Original.srt');
  await search('tt1234567');
  await assert.rejects(search('/fixture/film.mp4'));
  await assert.rejects(search('tt1234567:2:0'));
  assert.deepEqual(requests, [
    'https://opensubtitles-v3.strem.io/subtitles/series/tt1234567%3A0%3A1.json',
    'https://opensubtitles-v3.strem.io/subtitles/movie/tt1234567.json',
  ]);
});

test('subtitle downloads use the approved source, validate content and store private files', async () => {
  const { requestOnlineSubtitles } = await import(onlineWorker);
  const { readFileSync, statSync } = await import('node:fs');
  const target = 'https://subs2.strem.io/en/download/synthetic-2';
  const request = { operation: 'download', target };
  let calls = 0;
  const text = '1\n00:00:02,000 --> 00:00:04,000\nSample\n';
  const mock = async url => { calls++; assert.equal(url, target); return new Response(text); };
  await assert.rejects(requestOnlineSubtitles({ ...request, target: 'https://example.invalid/en/download/123' }, mock, root));
  assert.equal(calls, 0);
  await assert.rejects(requestOnlineSubtitles(request, async () => new Response('<html>error</html>'), root));
  await assert.rejects(requestOnlineSubtitles(request, async () => new Response(text, { headers: { 'Content-Length': '2097153' } }), root));
  const result = await requestOnlineSubtitles(request, mock, root);
  assert.equal(calls, 1);
  assert.match(result.downloaded, /\.srt$/);
  assert.equal(readFileSync(result.downloaded, 'utf8'), text);
  if (process.platform !== 'win32') assert.equal(statSync(result.downloaded).mode & 0o077, 0);
});

test('the packaged captions entry point performs only the requested search', () => {
  const fake = join(root, 'mock-provider.mjs');
  writeFileSync(fake, `
    globalThis.fetch = async url => {
      if (url !== 'https://opensubtitles-v3.strem.io/subtitles/movie/tt7654321.json') throw new Error('unexpected request');
      return Response.json({subtitles: [{lang: 'eng', subtitleFileName: 'Sample', url: 'https://subs.strem.io/en/download/test'}]});
    };
  `);
  const output = execFileSync(process.execPath, ['--import', pathToFileURL(fake).href, worker], {
    input: JSON.stringify({ operation: 'search', target: 'tt7654321' }),
  });
  const result = JSON.parse(output);
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].label, 'Sample');
  assert.equal(result.files[0].path, '');
  assert.equal(result.downloaded, undefined);
});
