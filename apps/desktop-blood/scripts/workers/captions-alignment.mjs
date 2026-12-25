import { lstatSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';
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

export async function alignCaptions({ video, source, reference }) {
  if (!isAbsolute(video) || !isAbsolute(source) || !sourceTypes.has(extname(source).toLowerCase())
      || !Number.isSafeInteger(reference) || reference < 0 || !lstatSync(video).isFile()) {
    throw new Error('Invalid caption alignment request');
  }
  const info = lstatSync(source);
  if (!info.isFile() || !info.size || info.size > 64 * 1024 * 1024) throw new Error('Invalid subtitle file');
  const sidecar = await cues(source, 0, true);
  const embedded = await cues(video, reference, false);
  const delay = subtitleAlignment(sidecar, embedded);
  return delay === null ? { matched: false, ms: 0 } : { matched: true, ms: Math.round(delay * 1000) };
}
