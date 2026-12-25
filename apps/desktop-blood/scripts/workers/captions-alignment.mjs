import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute } from 'node:path';
import { alignAudio } from './captions-audio.mjs';
import { parseVttCues } from './electron/components/VideoPlayer/subtitleCues.mjs';
import { subtitleAlignment } from './electron/components/VideoPlayer/syncOffset.mjs';
import { ffmpeg, inputOptions, run } from './media-tools.mjs';

const sourceTypes = new Set(['.srt', '.vtt', '.ass', '.ssa', '.sub', '.smi', '.ttml']);
const sourceOptions = ['-protocol_whitelist', 'fd', '-format_whitelist',
  'srt,webvtt,ass,sami,microdvd,subviewer,subviewer1,ttml', '-fd', '3'];

async function cues(file, stream, external) {
  // Keep sidecar timestamps on the video's clock. Normalizing its first cue
  // to zero would turn the opening silence into a spurious delay.
  const options = external ? ['-copyts', ...sourceOptions] : inputOptions;
  const data = await run(ffmpeg, ['-nostdin', '-v', 'error', ...options, '-i', 'fd:',
    '-map', '0:s:' + stream, '-f', 'webvtt', 'pipe:1'],
    { file, limit: 8 * 1024 * 1024, timeout: 120_000 });
  return parseVttCues(data.toString('utf8'));
}

function localFile(file, subtitle = false) {
  if (typeof file !== 'string' || !isAbsolute(file) || file.startsWith('//') || file.startsWith('\\\\') ||
      (subtitle && !sourceTypes.has(extname(file).toLowerCase()))) throw new Error('Invalid file');
  const info = lstatSync(file);
  if (!info.isFile() || !info.size || (subtitle && info.size > 64 * 1024 * 1024)) throw new Error('Invalid file');
  return info;
}

function checkReference(video, source, reference) {
  const info = localFile(reference, true);
  const root = dirname(realpathSync.native(video));
  const dir = dirname(realpathSync.native(reference));
  const nearby = dir === root || (dirname(dir) === root && /^(?:subs?|subtitles?|captions)$/i.test(basename(dir)));
  if (!nearby || (source.dev === info.dev && source.ino === info.ino) ||
      /forced|signs|commentary/i.test(basename(reference))) throw new Error('Invalid reference');
}

export async function alignCaptions({ video, source, reference, kind = 'embedded', reference_file = '', audio_delay = 0 }) {
  if (!['embedded', 'sidecar', 'audio'].includes(kind) || !Number.isSafeInteger(reference) || reference < 0) {
    throw new Error('Invalid caption alignment request');
  }
  localFile(video);
  const info = localFile(source, true);
  if (!Number.isSafeInteger(audio_delay) || Math.abs(audio_delay) > 5000 || audio_delay % 10) {
    throw new Error('Invalid audio delay');
  }
  const sidecar = await cues(source, 0, true);
  // The reference can be replaced or removed while the source is decoded.
  localFile(video);
  if (kind === 'sidecar') checkReference(video, info, reference_file);
  let ms;
  if (kind === 'audio') {
    ms = await alignAudio(video, reference, sidecar);
    if (ms !== null) ms = Math.abs(ms + audio_delay) <= 10_000 ? ms + audio_delay : null;
  } else {
    const target = kind === 'sidecar' ? await cues(reference_file, 0, true) : await cues(video, reference, false);
    const delay = subtitleAlignment(sidecar, target);
    ms = delay === null ? null : Math.round(delay * 1000);
  }
  return ms === null ? { matched: false, ms: 0 } : { matched: true, ms };
}
