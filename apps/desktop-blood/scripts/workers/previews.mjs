// Decode a single frame into memory. Keep previews out of shared caches and
// never ask ffmpeg to resolve playlists, remote resources or sidecar subtitles.
import { execFile } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import { isAbsolute, join } from 'node:path';

const bundled = join(import.meta.dirname, '../../ffmpeg/mac/ffmpeg');
const ffmpeg = process.platform === 'darwin' ? bundled : (process.env.FFMPEG_PATH || 'ffmpeg');
const pixelBytes = 192 * 108 * 4;
const formats = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf,mpeg,mpegts,mpegvideo,flv,ogg,mxf';
const abort = new AbortController();

async function preview({ path, seconds }) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') ||
      !Number.isSafeInteger(seconds) || seconds < 0 || seconds > 0x7fffffff ||
      !lstatSync(path).isFile()) return null;
  const args = [
    '-nostdin', '-hide_banner', '-loglevel', 'error',
    '-protocol_whitelist', 'file', '-format_whitelist', formats,
    '-threads', '1', '-filter_threads', '1', '-ss', String(seconds), '-i', path,
    '-map', '0:V:0', '-an', '-sn', '-dn', '-frames:v', '1',
    '-vf', 'scale=192:108:force_original_aspect_ratio=decrease,pad=192:108:(ow-iw)/2:(oh-ih)/2,setsar=1',
    '-threads', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1',
  ];
  return new Promise(resolve => {
    const child = execFile(ffmpeg, args, {
      encoding: 'buffer', maxBuffer: pixelBytes, timeout: 12000, windowsHide: true,
      signal: abort.signal, killSignal: 'SIGKILL',
    }, (error, data) => {
      resolve(!error && data.length === pixelBytes ? { pixels: data.toString('hex') } : null);
    });
    if (child.pid) {
      try { setPriority(child.pid, 10); } catch { /* May already have completed. */ }
    }
  });
}

process.once('SIGTERM', () => abort.abort());
try {
  const result = await preview(JSON.parse(readFileSync(0, 'utf8')));
  if (!result) process.exitCode = 1;
  else process.stdout.write(JSON.stringify(result));
} catch {
  process.exitCode = 1;
}
