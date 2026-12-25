import { ffmpeg, inputOptions, run } from './media-tools.mjs';

// Compare only distinct dialogue starts after a quiet gap. Each frame is
// 10 ms of mono PCM. The audio never leaves the worker or touches disk.
function activityStarts(pcm) {
  const levels = [];
  for (let i = 0; i + 160 <= pcm.length; i += 160) {
    let energy = 0;
    for (let j = i; j < i + 160; j += 2) energy += pcm.readInt16LE(j) ** 2;
    levels.push(10 * Math.log10(1 + energy / 80));
  }
  if (levels.length < 6000) return [];
  const sorted = levels.toSorted((a, b) => a - b);
  const quiet = sorted[Math.floor(sorted.length * 0.15)];
  const loud = sorted[Math.floor(sorted.length * 0.95)];
  if (loud < 45 || loud - quiet < 16) return [];
  const threshold = Math.max(35, Math.min(loud - 9, quiet + 12));
  const starts = [];
  let gap = 0;
  for (let i = 0; i < levels.length; i++) {
    if (levels[i] < threshold) { gap++; continue; }
    if (gap >= 30 && i + 40 <= levels.length) {
      // Exclude clicks and short transients that could be mistaken for words.
      let active = 0;
      for (let j = i; j < i + 40; j++) if (levels[j] >= threshold) active++;
      if (active >= 24) starts.push(i);
    }
    gap = 0;
  }
  return starts;
}

export function audioDelay(cues, pcm) {
  const starts = activityStarts(pcm);
  if (starts.length < 10) return null;
  const phrases = [];
  let end = 0;
  for (const cue of cues) {
    const start = Math.round(cue.start * 100);
    const gap = cue.start - end;
    end = Math.max(end, cue.end);
    if (gap >= 0.4 && start >= 0 && start < pcm.length / 160 &&
        cue.end - cue.start >= 0.4 && cue.end - cue.start <= 8 &&
        /\p{L}/u.test(cue.text) && !/^\s*[[♪♫(]/u.test(cue.text)) phrases.push(start);
  }
  if (phrases.length < 10) return null;

  // A narrow peak in the distribution of timing differences must explain
  // most phrases. Search past ±10 s so an out-of-range peak cannot be clipped.
  const offsets = [];
  for (const start of phrases) {
    for (const onset of starts) {
      const delta = onset - start;
      if (delta > 1100) break;
      if (delta >= -1100) offsets.push({ start, delta });
    }
  }
  offsets.sort((a, b) => a.delta - b.delta);
  let left = 0, best = 0, first = 0;
  const peaks = [];
  for (let i = 0; i < offsets.length; i++) {
    while (offsets[i].delta - offsets[left].delta > 30) left++;
    const count = i - left + 1;
    peaks.push({ count, delta: offsets[i].delta });
    if (count > best) { best = count; first = left; }
  }
  if (best < 10 || best < phrases.length * 0.8) return null;
  const cluster = offsets.slice(first, first + best);
  const median = cluster[Math.floor(best / 2)].delta;
  if (Math.abs(median) > 1000 || peaks.some(p => Math.abs(p.delta - median) > 45 && p.count >= best * 0.6)) return null;
  const times = cluster.filter(pair => Math.abs(pair.delta - median) <= 10).map(pair => pair.start);
  if (times.length < best * 0.8 || Math.max(...times) - Math.min(...times) < 6000) return null;
  return median * 10;
}

export async function alignAudio(video, stream, cues) {
  // Bound work regardless of movie duration. Preserve initial silence and
  // audio stream offsets, then restrict energy measurements to vocal frequencies.
  const pcm = await run(ffmpeg, ['-nostdin', '-v', 'error', ...inputOptions, '-i', 'fd:',
    '-map', '0:a:' + stream, '-t', '600', '-ac', '1', '-ar', '8000',
    '-af', 'aresample=8000:async=1:first_pts=0,highpass=f=160,lowpass=f=3300', '-f', 's16le', 'pipe:1'],
    { file: video, limit: 10 * 1024 * 1024, timeout: 45_000 });
  return audioDelay(cues, pcm);
}
