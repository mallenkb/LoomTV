import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import type { LocalMediaDetails } from '@/contexts/LibraryContext';
import type { PlaybackEngineKind } from './engines/PlaybackEngine';

export type PlaybackTimingAttempt = {
  requestId: string;
  requestedAtMs: number;
  loadStartedAtMs: number;
  source: 'local' | 'remote';
  mode: 'native-direct' | 'direct' | 'transcode';
  engine: PlaybackEngineKind | null;
  sourceOpenedReported: boolean;
  firstFrameReported: boolean;
  metadataReported: boolean;
};

// Keep only anonymous, in-memory samples from the current app session.
const samples = { startup: [] as number[], seek: [] as number[] };
export function recordLocalTiming(kind: keyof typeof samples, ms: number) {
  if (!Number.isFinite(ms) || ms < 0) return;
  const values = samples[kind];
  values.push(Math.round(ms));
  if (values.length > 50) values.shift();
}
export function timingSummary() {
  const describe = (label: string, values: number[]) => {
    const sorted = values.slice().sort((a, b) => a - b);
    if (!sorted.length) return label + ' · no samples';
    const middle = Math.floor(sorted.length / 2);
    const median = Math.round((sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2);
    return label + ' · ' + median + ' ms median (' + values.length + ')';
  };
  return describe('Player ready', samples.startup) + '  /  ' + describe('Native seek acknowledged', samples.seek);
}
export function usePlaybackTiming(
  playbackTimingAttemptRef: RefObject<PlaybackTimingAttempt | null>,
  cachedMediaFacts: LocalMediaDetails,
) {
  const cachedMediaFactsRef = useRef(cachedMediaFacts);
  useLayoutEffect(() => {
    cachedMediaFactsRef.current = cachedMediaFacts;
  }, [cachedMediaFacts]);

  const logPlaybackTiming = useCallback(
    (event: string, details: Record<string, unknown> = {}) => {
      const attempt = playbackTimingAttemptRef.current;
      if (!attempt) return;
      const now = performance.now();
      const facts = cachedMediaFactsRef.current;
      console.info(
        '[playback-timing]',
        JSON.stringify({
          event,
          requestId: attempt.requestId,
          elapsedMs: Math.max(0, Math.round(now - attempt.requestedAtMs)),
          playerLoadMs: Math.max(0, Math.round(now - attempt.loadStartedAtMs)),
          platform: navigator.platform || 'unknown',
          source: attempt.source,
          mode: attempt.mode,
          engine: attempt.engine || 'pending',
          metadataCache: Object.keys(facts).length > 0 ? 'hit' : 'miss',
          container: facts.container || 'unknown',
          videoCodec: facts.videoCodec || 'unknown',
          audioCodec: facts.audioCodec || 'unknown',
          ...details,
        }),
      );
    },
    [playbackTimingAttemptRef],
  );

  const reportFirstFrame = useCallback(
    (engine: PlaybackEngineKind) => {
      const attempt = playbackTimingAttemptRef.current;
      if (!attempt || attempt.firstFrameReported) return;
      attempt.engine = engine;
      attempt.firstFrameReported = true;
      if (attempt.source === 'local') recordLocalTiming('startup', performance.now() - attempt.requestedAtMs);
      logPlaybackTiming('first_frame');
      logPlaybackTiming('playing');
    },
    [logPlaybackTiming, playbackTimingAttemptRef],
  );

  return { logPlaybackTiming, reportFirstFrame };
}
