import { parseVttCues } from '../../desktop/src/components/VideoPlayer/subtitleCues.ts';

export const subtitleLimit = 2 * 1024 * 1024;

function timestamp(seconds) {
  const ms = Math.round(seconds * 1000);
  const two = n => String(n).padStart(2, '0');
  return `${two(Math.floor(ms / 3600000))}:${two(Math.floor(ms / 60000) % 60)}:${two(Math.floor(ms / 1000) % 60)},${String(ms % 1000).padStart(3, '0')}`;
}

export function captionTextToSrt(data) {
  const cues = parseVttCues(data).filter(cue => cue.start >= 0 && cue.end < 100 * 3600);
  if (!cues.length) return {error:'This file has no readable timed captions.'};
  // Give the decoder only numbered, timed, plain-text cues.
  const srt = cues.map((cue, index) => {
    // Strip or reject ASCII control characters in external input.
    // oxlint-disable-next-line no-control-regex
    const text = cue.text.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').replace(/\n\s*\n/g, '\n')
      .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    return `${index + 1}\n${timestamp(cue.start)} --> ${timestamp(cue.end)}\n${text}\n`;
  }).join('\n');
  return Buffer.byteLength(srt) <= subtitleLimit ? {srt} : {error:'This subtitle file is too large.'};
}
