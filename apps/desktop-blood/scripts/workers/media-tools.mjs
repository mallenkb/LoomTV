// Runs the bundled FFmpeg tools on an open file, so a path never reaches a command line.
import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { join } from 'node:path';

const folder = join(import.meta.dirname, '../../ffmpeg/mac');
const mac = process.platform === 'darwin';
export const ffmpeg = process.env.FFMPEG_PATH || (mac ? join(folder, 'ffmpeg') : 'ffmpeg');
export const ffprobe = process.env.FFPROBE_PATH || (mac ? join(folder, 'ffprobe') : 'ffprobe');

// The demuxer can never open a playlist, URL or second file from a media tag.
const formats = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf,mpeg,mpegts,mpegvideo,flv,ogg,mxf,rm,vob';
export const inputOptions = ['-protocol_whitelist', 'fd', '-format_whitelist', formats, '-fd', '3'];
const running = new Set();
process.once('SIGTERM', () => {
  for (const child of running) child.kill('SIGKILL');
  process.exit(1);
});

// Resolves with the bytes written to stdout, or rejects.
export function run(binary, args, { file, input, timeout = 30_000, limit = 2 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let handle, child;
    try {
      handle = file === undefined ? undefined : openSync(file, 'r');
      child = spawn(binary, args, {
        stdio: [input ? 'pipe' : 'ignore', 'pipe', 'ignore', ...(file === undefined ? [] : [handle])], windowsHide: true,
      });
    } catch (error) {
      return reject(error);
    } finally {
      if (handle !== undefined) closeSync(handle);
    }
    running.add(child);
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > limit) child.kill('SIGKILL');
      else chunks.push(chunk);
    });
    const done = settle => value => { clearTimeout(timer); running.delete(child); settle(value); };
    child.once('error', done(reject));
    child.once('close', done(code => code === 0 && size <= limit ? resolve(Buffer.concat(chunks)) : reject(new Error('Unreadable media'))));
    if (input) { child.stdin.on('error', () => {}); child.stdin.end(input); }
  });
}

// The call Electron's probe makes, with its last argument replaced by the open file.
export function execFile(binary, args, { timeout, maxBuffer }, callback) {
  run(binary, [...args.slice(0, -1), ...inputOptions, '-i', 'fd:'], { file: args.at(-1), timeout, limit: maxBuffer })
    .then(data => callback(null, data.toString('utf8')), error => callback(error));
}
