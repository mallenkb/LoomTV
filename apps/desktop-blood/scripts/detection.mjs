import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { acceptsRange, durationLimit } from './skip-limits.mjs';
import { bestFingerprintMatch } from './fingerprintMatcher.mjs';
import { detectMovieCreditIntervals, MOVIE_CREDIT_FRAME_WIDTH as W, MOVIE_CREDIT_FRAME_HEIGHT as H } from './movieCreditsDetector.mjs';

const ffmpeg = process.platform === 'darwin'
  ? join(import.meta.dirname, '../ffmpeg/mac/ffmpeg')
  : process.env.FFMPEG_PATH || 'ffmpeg';
const abort = new AbortController();
export function cancelDetection() { abort.abort(); }

function decode(path, start, seconds, output, maxBuffer) {
  if (!isAbsolute(path) || path.includes('\0') || abort.signal.aborted) return null;
  return new Promise(resolve => {
    const child = execFile(ffmpeg, [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file',
      '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf,mpeg,mpegts,mpegvideo,flv,ogg,mxf',
      '-threads', '1', '-filter_threads', '1', '-ss', String(start), '-t', String(seconds), '-i', path,
      ...output, 'pipe:1'
    ], { signal: abort.signal, encoding: 'buffer', maxBuffer, timeout: 60000, killSignal: 'SIGKILL' },
    (error, stdout) => resolve(error ? null : stdout));
    if (child.pid) { try { setPriority(child.pid, 10); } catch { /* Best effort on macOS. */ } }
  });
}

// Compare local spectral peaks in overlapping half-second windows. Differential
// bits are independent of playback volume. Silent regions cannot anchor a match.
const stride = 256;
const coeff = Array.from({ length: 33 }, (_, i) => 2 * Math.cos(2 * Math.PI * (60 + 28 * i) / 2048));
function signature(pcm) {
  const frames = [];
  const bands = [];
  for (let offset = 0; offset + stride * 2 <= pcm.length; offset += stride * 2) {
    const power = new Float64Array(coeff.length);
    for (let b = 0; b < coeff.length; ++b) {
      let p = 0, q = 0;
      for (let j = 0; j < stride; ++j) {
        const value = pcm.readInt16LE(offset + j * 2) + coeff[b] * p - q;
        q = p;
        p = value;
      }
      power[b] = p*p + q*q - coeff[b]*p*q;
    }
    bands.push(power);
    if (bands.length < 4) continue;
    let frame = 0;
    for (let b = 0; b < 32; ++b) {
      let delta = 0;
      for (const band of bands) delta += band[b] - band[b + 1];
      if (delta > 0) frame |= 1 << b;
    }
    frames.push(frame);
    bands.shift();
  }
  return frames;
}

export function matchTheme(first, second, limits = durationLimit({}, 'intro')) {
  const window = frames => ({ frames, durationMs: frames.length * 125, windowStartMs: 0 });
  const match = bestFingerprintMatch(window(first), window(second), {
    minDurationMs: limits.minimum * 1000, maxDurationMs: limits.maximum * 1000, minSimilarity: 0.90,
  });
  if (!match) return null;
  const segment = first.slice(match.startFrame, match.endFrame);
  if (new Set(segment).size < 50 || segment.filter(x => !x).length > segment.length / 10) return null;
  return { kind: 'intro', begin: Math.ceil(match.startFrame / 8), until: Math.floor(match.endFrame / 8) };
}

export function recapFromCaptions(subtitles, intro) {
  const captions = [...subtitles.matchAll(/(\d+):(\d+):(\d+),\d+ --> .*?\r?\n([^\r\n]+)/g)];
  const time = m => +m[1] * 3600 + +m[2] * 60 + +m[3];
  const cue = captions.find(m => time(m) < 25 && /\b(previously on|in the last episode|last time on)\b/i.test(m[4]));
  // A cue alone says nothing about when the recap ends. Require an independent
  // opening boundary, and leave titles without one to chapter or manual edits.
  if (!cue || intro < time(cue) + 10 || intro > 180 || !Number.isFinite(intro)) return null;
  return { kind: 'recap', begin: time(cue), until: intro };
}

export async function analyze(request) {
  const { path, peer, duration, intro, recap, credits } = request;
  let { opening } = request;
  const ranges = [];
  if (!Number.isSafeInteger(duration) || duration < 300 || duration > 86400 || !isAbsolute(path)) return ranges;
  if (intro && peer && isAbsolute(peer) && peer !== path) {
    const seconds = Math.min(360, Math.floor(duration / 4));
    const audio = ['-map', '0:a:0', '-vn', '-ac', '1', '-ar', '2048', '-f', 's16le'];
    const left = await decode(path, 0, seconds, audio, seconds * 4096 + 65536);
    const right = left && await decode(peer, 0, seconds, audio, seconds * 4096 + 65536);
    if (right) {
      const theme = matchTheme(signature(left), signature(right), durationLimit(request, 'intro'));
      if (theme && acceptsRange(request, theme)) { opening = theme.begin; ranges.push(theme); }
    }
  }
  if (recap && opening >= 10 && opening <= 180) {
    const text = await decode(path, 0, 30, ['-map', '0:s:0', '-f', 'srt'], 65536);
    const range = text && recapFromCaptions(text.toString('utf8'), opening);
    if (range) ranges.push(range);
  }
  if (credits) {
    const seconds = Math.min(Math.max(600, durationLimit(request, 'credits').maximum), Math.floor(duration / 4));
    const start = duration - seconds;
    const raw = await decode(path, start, seconds, ['-map', '0:v:0', '-an',
      '-vf', 'fps=1,scale=' + W + ':' + H + ':flags=fast_bilinear,format=rgb24', '-pix_fmt', 'rgb24', '-f', 'rawvideo'
    ], (seconds + 2) * W * H * 3);
    if (raw) {
      for (const segment of detectMovieCreditIntervals(raw, start * 1000, duration * 1000, 3).slice(0, 6)) {
        ranges.push({ kind: 'credits', begin: Math.ceil(segment.startMs / 1000),
          until: segment.endMs == null ? duration : Math.floor(segment.endMs / 1000) });
      }
    }
  }
  return ranges.filter(range => acceptsRange(request, range));
}

if (import.meta.main) {
  // The shared provider owns its timeout. Closing the worker also closes any
  // pending provider connection immediately when the user disables detection.
  process.once('SIGTERM', () => { cancelDetection(); process.exit(1); });
  try {
    const request = JSON.parse(readFileSync(0, 'utf8'));
    const ranges = request.cache
      ? await (await import('./workers/coverage.mjs')).playbackRanges(request, analyze, abort.signal)
      : await analyze(request);
    if (!abort.signal.aborted) process.stdout.write(JSON.stringify({ ranges }));
  } catch { process.exitCode = 1; }
}
