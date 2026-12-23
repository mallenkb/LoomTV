/** The delay applied to an online subtitle, and how to change it. */
export type OnlineSubtitleTiming = { delay: number; setDelay: (seconds: number) => void; align?: () => void; message?: string };

/** "0.50s later", "0.25s earlier" or "In sync", so the direction never depends on reading a sign. */
export function formatSyncOffset(seconds: number): string {
  if (!Number.isFinite(seconds) || Math.abs(seconds) < 0.005) return 'In sync';
  return `${Math.abs(seconds).toFixed(2)}s ${seconds < 0 ? 'earlier' : 'later'}`;
}

// A repeated line cannot identify a point in time. Only unique phrases with
// agreement across the episode are evidence of a constant subtitle delay.
export function subtitleAlignment(source: readonly {text:string; start:number}[], reference: readonly {text:string; start:number}[]): number | null {
  function unique(cues: typeof source) {
    const times = new Map<string, number>();
    for (const cue of cues) {
      const phrase = cue.text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
      if (phrase.length < 10) continue;
      times.set(phrase, times.has(phrase) ? NaN : cue.start);
    }
    return times;
  }
  const target = unique(reference);
  const pairs = [...unique(source)].flatMap(([phrase, time]) => {
    const offset = (target.get(phrase) ?? NaN) - time;
    return Number.isFinite(offset) ? [{time,offset}] : [];
  });
  if (pairs.length < 8) return null;
  const median = pairs.map(pair => pair.offset).sort((a,b) => a-b)[Math.floor(pairs.length/2)];
  if (Math.abs(median) > 10) return null;
  const aligned = pairs.filter(pair => Math.abs(pair.offset - median) < 0.35);
  if (aligned.length < 0.8 * pairs.length || aligned[aligned.length - 1].time - aligned[0].time < 60) return null;
  return Math.round(median * 100) / 100;
}
