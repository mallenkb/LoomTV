import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { acceptsRange, durationLimit, durationMs, openingMs, timedRange } from './skip-limits.mjs';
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
  return timedRange('intro', match.startFrame * 125, match.endFrame * 125);
}

export function recapFromCaptions(subtitles, intro) {
  return captionRange(subtitles, Math.round(intro * 1000));
}

function captionRange(subtitles, introMs) {
  const captions = [...subtitles.matchAll(/(\d+):(\d+):(\d+),(\d{1,3}) --> .*?\r?\n([^\r\n]+)/g)];
  const time = m => (+m[1] * 3600 + +m[2] * 60 + +m[3]) * 1000 + Number(m[4].padEnd(3, '0'));
  const cue = captions.find(m => time(m) < 25000 && /\b(previously on|in the last episode|last time on)\b/i.test(m[5]));
  // A cue alone says nothing about when the recap ends. Require an independent
  // opening boundary, and leave titles without one to chapter or manual edits.
  if (!cue || introMs < time(cue) + 10000 || introMs > 180000 || !Number.isSafeInteger(introMs)) return null;
  return timedRange('recap', time(cue), introMs);
}

export async function analyze(request) {
  const { path, peer, intro, recap, credits } = request;
  const runtime = durationMs(request);
  let opening = openingMs(request);
  const ranges = [];
  if (!Number.isSafeInteger(runtime) || runtime < 300000 || runtime > 86400000 || !isAbsolute(path)) return ranges;
  if (intro && peer && isAbsolute(peer) && peer !== path) {
    const seconds = Math.min(360000, Math.floor(runtime / 4)) / 1000;
    const audio = ['-map', '0:a:0', '-vn', '-ac', '1', '-ar', '2048', '-f', 's16le'];
    const left = await decode(path, 0, seconds, audio, Math.ceil(seconds * 4096) + 65536);
    const right = left && await decode(peer, 0, seconds, audio, Math.ceil(seconds * 4096) + 65536);
    if (right) {
      const theme = matchTheme(signature(left), signature(right), durationLimit(request, 'intro'));
      if (theme && acceptsRange(request, theme)) { opening = theme.begin_ms; ranges.push(theme); }
    }
  }
  if (recap && opening >= 10000 && opening <= 180000) {
    const text = await decode(path, 0, 30, ['-map', '0:s:0', '-f', 'srt'], 65536);
    const range = text && captionRange(text.toString('utf8'), opening);
    if (range) ranges.push(range);
  }
  if (credits) {
    const lengthMs = Math.min(Math.max(600, durationLimit(request, 'credits').maximum) * 1000, Math.floor(runtime / 4));
    const startMs = runtime - lengthMs;
    const raw = await decode(path, startMs / 1000, lengthMs / 1000, ['-map', '0:v:0', '-an',
      '-vf', 'fps=1,scale=' + W + ':' + H + ':flags=fast_bilinear,format=rgb24', '-pix_fmt', 'rgb24', '-f', 'rawvideo'
    ], (Math.ceil(lengthMs / 1000) + 2) * W * H * 3);
    if (raw) {
      for (const segment of detectMovieCreditIntervals(raw, startMs, runtime, 3).slice(0, 6)) {
        ranges.push(timedRange('credits', segment.startMs, segment.endMs ?? runtime));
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
