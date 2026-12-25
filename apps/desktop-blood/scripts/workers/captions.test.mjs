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

test('auto-sync extracts the chosen embedded stream and applies only a consistent dialogue offset', () => {
  const ffmpeg = process.env.FFMPEG_PATH || (process.platform === 'darwin'
    ? join(import.meta.dirname, '../../out/LoomTV Blood.app/Contents/Resources/ffmpeg/mac/ffmpeg') : 'ffmpeg');
  const video = join(root, 'episode.mkv');
  const reference = join(root, 'dialogue.srt');
  const signs = join(root, 'signs.srt');
  const pad = n => String(n).padStart(2, '0');
  const timestamp = ms => '00:' + pad(Math.floor(ms / 60_000)) + ':' + pad(Math.floor(ms / 1000) % 60)
    + ',' + String(ms % 1000).padStart(3, '0');
  const line = i => 'Número ' + i + ' de la colección.';
  function subtitles(start, text = line, count = 10) {
    return Array.from({ length: count }, (_, i) => [
      i + 1, timestamp(start(i)) + ' --> ' + timestamp(start(i) + 1000), text(i), '',
    ].join('\n')).join('\n');
  }
  const time = i => 14_000 + i * 10_000;
  writeFileSync(reference, subtitles(time));
  writeFileSync(signs, subtitles(time, () => 'Opening credits'));
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=16x16:r=1:d=110',
    '-i', signs, '-i', reference, '-map', '0:v', '-map', '1:s', '-map', '2:s',
    '-c:v', 'mpeg4', '-c:s', 'srt', video], { windowsHide: true, timeout: 15_000 });
  const source = join(root, 'external.srt');
  function align(content, index = 1, vtt = false) {
    const path = vtt ? join(root, 'external.vtt') : source;
    writeFileSync(path, vtt ? 'WEBVTT\n\n' + content.replace(/,(\d{3})/g, '.$1') : content);
    const input = JSON.stringify({ operation: 'align', video, source: path, reference: index });
    return JSON.parse(execFileSync(process.execPath, [worker], {
      env: { ...process.env, FFMPEG_PATH: ffmpeg }, input, windowsHide: true, timeout: 15_000,
    }));
  }
  const noMatch = { matched: false, ms: 0 };
  const clean = subtitles(i => time(i) - 1234, i => '<i>' + line(i).toUpperCase() + '</i>');
  assert.deepEqual(align(clean), { matched: true, ms: 1230 });
  assert.deepEqual(align(clean, 0), noMatch);
  assert.deepEqual(align(subtitles(i => time(i) + 750), 1, true), { matched: true, ms: -750 });
  assert.deepEqual(align(subtitles(time)), { matched: true, ms: 0 });
  assert.deepEqual(align(subtitles(i => time(i) - 10_000)), { matched: true, ms: 10_000 });
  assert.deepEqual(align(subtitles(i => time(i) + 10_010)), noMatch);
  assert.deepEqual(align(subtitles(i => time(i) - (i < 2 ? 2500 : 1000))), { matched: true, ms: 1000 });
  assert.deepEqual(align(subtitles(i => time(i) - (i < 3 ? 2500 : 1000))), noMatch);
  assert.deepEqual(align(subtitles(time, line, 7)), noMatch);
  assert.deepEqual(align(subtitles(time, i => line(i < 3 ? 0 : i))), noMatch);
});

test('alignment rejects URLs, relative paths, symlinked tracks and invalid stream numbers', () => {
  const video = join(root, 'placeholder.mkv');
  const source = join(root, 'placeholder.srt');
  writeFileSync(video, 'test');
  writeFileSync(source, 'test');
  const invalid = [{ video: 'https://example.invalid/movie' }, { source: 'captions.srt' }, { reference: -1 },
    { source: 'https://example.invalid/movie.srt' }, { reference: '0:s:1' }, { source: video }];
  if (process.platform !== 'win32') {
    const link = join(root, 'linked.srt');
    symlinkSync(source, link);
    invalid.push({ source: link });
  }
  for (const patch of invalid) {
    const input = JSON.stringify({ operation: 'align', video, source, reference: 0, ...patch });
    const result = spawnSync(process.execPath, [worker], { input, windowsHide: true, encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
  }
});

test('auto-sync uses a second local subtitle or selected audio with no embedded text', async () => {
  const ffmpeg = process.env.FFMPEG_PATH || (process.platform === 'darwin'
    ? join(import.meta.dirname, '../../out/LoomTV Blood.app/Contents/Resources/ffmpeg/mac/ffmpeg') : 'ffmpeg');
  const dir = join(root, 'local-alignment');
  mkdirSync(dir);
  const source = join(dir, 'episode.srt');
  const other = join(dir, 'episode.en.vtt');
  const video = join(dir, 'episode.mkv');
  const pcm = join(dir, 'test.pcm');
  const starts = [12.7, 16.4, 21.2, 32.4, 35.3, 42.8, 51.0, 55.9, 62.7, 74.8, 81.5, 93.1];
  const wave = times => {
    const samples = Buffer.alloc(100 * 8000 * 2);
    for (const time of times) {
      for (let i = 0; i < 8000; i++) {
        const level = (i % 1500 < 1100) ? 9000 : 3500;
        const value = Math.sin(i * 0.19) + 0.4 * Math.sin(i * 0.39);
        samples.writeInt16LE(Math.round(level * value), 2 * (Math.round(time * 8000) + i));
      }
    }
    return samples;
  };
  const stamp = t => new Date(Math.round(t * 1000)).toISOString().slice(11, 23);
  const lines = (times, delta = 0) => times.map((start, i) =>
    `${i + 1}\n${stamp(start + delta)} --> ${stamp(start + delta + 1.3)}\nUnique spoken line ${i}.\n`).join('\n');
  const writeSource = delta => writeFileSync(source, lines(starts, delta).replace(/\./g, ','));
  writeFileSync(other, 'WEBVTT\n\n' + lines(starts));
  writeFileSync(pcm, wave(starts));
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=16x16:r=1:d=100',
    '-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono:d=100', '-f', 's16le', '-ar', '8000', '-ac', '1', '-i', pcm,
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', video],
    { windowsHide: true, timeout: 15000 });
  function request(kind, reference, reference_file = '', audio_delay = 0) {
    const input = JSON.stringify({ operation: 'align', video, source, kind, reference, reference_file, audio_delay });
    const result = spawnSync(process.execPath, [worker], {
      env: { ...process.env, FFMPEG_PATH: ffmpeg }, input, windowsHide: true, timeout: 15000, encoding: 'utf8',
    });
    assert.equal(result.stderr, '');
    if (result.status === 1 && result.stdout === '') return null;
    assert.equal(result.status, 0);
    return JSON.parse(result.stdout);
  }
  writeSource(-1.25);
  assert.deepEqual(request('sidecar', 0, other), { matched: true, ms: 1250 });
  assert.deepEqual(request('audio', 1), { matched: true, ms: 1250 });
  assert.deepEqual(request('audio', 1, '', 250), { matched: true, ms: 1500 });
  assert.equal(request('audio', 1, '', 5010), null);
  assert.deepEqual(request('audio', 0), { matched: false, ms: 0 });
  writeSource(0.73);
  assert.deepEqual(request('audio', 1), { matched: true, ms: -730 });
  writeSource(0);
  assert.deepEqual(request('audio', 1), { matched: true, ms: 0 });
  writeSource(-10.3);
  assert.deepEqual(request('audio', 1), { matched: false, ms: 0 });
  assert.equal(request('sidecar', 0, source), null);
  assert.equal(request('sidecar', 0, 'https://example.invalid/track.srt'), null);
  assert.equal(request('local', 0), null);
  const outside = join(root, 'outside.srt');
  writeFileSync(outside, lines(starts));
  assert.equal(request('sidecar', 0, outside), null);
  if (process.platform !== 'win32') {
    const linked = join(dir, 'link.vtt');
    symlinkSync(other, linked);
    assert.equal(request('sidecar', 0, linked), null);
  }
  // Repeated rhythms yield competing offsets. Do not guess a delay.
  const { audioDelay } = await import('./captions-audio.mjs');
  const periodic = starts.map((_, i) => i * 7 + 10);
  const cues = times => times.map(start => ({ start, end: start + 1.3, text: 'Dialogue' }));
  assert.equal(audioDelay(cues(periodic), wave(periodic)), null);
  assert.equal(audioDelay(cues(starts.slice(0, 8)), wave(starts)), null);
  assert.equal(audioDelay(cues(starts), wave(starts.map((t, i) => t + (i % 2) * 0.65))), null);
});
