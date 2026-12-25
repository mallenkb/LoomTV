import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const stage = mkdtempSync(join(tmpdir(), 'loom-preview-'));
after(() => rmSync(stage, { recursive: true, force: true }));
const entry = join(stage, 'Server/workers/previews.mjs');
mkdirSync(join(stage, 'Server/workers'), { recursive: true });
copyFileSync(join(import.meta.dirname, 'previews.mjs'), entry);
const ffmpeg = process.platform === 'darwin'
  ? join(import.meta.dirname, '../../out/LoomTV Blood.app/Contents/Resources/ffmpeg/mac/ffmpeg')
  : (process.env.FFMPEG_PATH || 'ffmpeg');
if (process.platform === 'darwin') {
  mkdirSync(join(stage, 'ffmpeg/mac'), { recursive: true });
  symlinkSync(ffmpeg, join(stage, 'ffmpeg/mac/ffmpeg'));
}
function request(path, seconds) {
  return spawnSync(process.execPath, [entry], {
    timeout: 16000, windowsHide: true, encoding: 'utf8', input: JSON.stringify({ path, seconds }),
  });
}

test('preview rejects URLs, relative paths, playlists and non-file input', () => {
  const playlist = join(stage, 'list.m3u8');
  writeFileSync(playlist, '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nmissing.ts\n#EXT-X-ENDLIST\n');
  for (const path of ['https://example.invalid/a.mp4', '../relative.mp4', stage, playlist]) {
    const result = request(path, 0);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
  }
});

test('preview decodes the selected timestamp and preserves pillarboxing', () => {
  const path = join(stage, 'color sample.mkv');
  execFileSync(ffmpeg, [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'color=c=red:s=96x96:r=4:d=1[r];color=c=blue:s=96x96:r=4:d=1[b];[r][b]concat=n=2:v=1:a=0',
    '-threads', '1', '-c:v', 'ffv1', '-an', path,
  ], { timeout: 6000, windowsHide: true });
  for (const seconds of [0, 1]) {
    const result = request(path, seconds);
    assert.equal(result.status, 0);
    const pixels = Buffer.from(JSON.parse(result.stdout).pixels, 'hex');
    assert.equal(pixels.length, 320 * 180 * 4);
    const center = (320 * 90 + 160) * 4;
    assert.ok(pixels[center + (seconds === 0 ? 0 : 2)] > 230);
    assert.ok(pixels[center + (seconds === 0 ? 2 : 0)] < 20);
    assert.deepEqual([...pixels.subarray(0, 4)], [0, 0, 0, 255]);
  }
  for (const seconds of [-1, 0.5, 3]) assert.equal(request(path, seconds).status, 1);
});
