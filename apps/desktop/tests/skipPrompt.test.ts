import test from 'node:test';
import assert from 'node:assert/strict';
import { activeSkipSegmentAt, buildSkipAction, extendSkipThroughOverlaps, pinVisibleTarget, skipPromptLabel, timelineSegmentBands } from '../src/components/VideoPlayer/skipPrompt.ts';

test('unknown client segment types are ignored and labels have a safe fallback', () => {
  const segment = activeSkipSegmentAt([{ type: 'commercial', startMs: 0, endMs: 60_000, mediaDurationMs: 60_000 }], 10);
  assert.equal(segment, null);
  assert.equal(skipPromptLabel('commercial', true), 'Skip');
});

test('an overlapping ending takes prompt precedence over a broader credits range', () => {
  const credits = { type: 'credits' as const, startMs: 1_425_000, endMs: 1_560_000, mediaDurationMs: 1_560_000 };
  const outro = { type: 'outro' as const, startMs: 1_430_000, endMs: 1_500_000, mediaDurationMs: 1_560_000 };
  const preview = { type: 'preview' as const, startMs: 1_520_000, endMs: 1_550_000, mediaDurationMs: 1_560_000 };
  assert.equal(activeSkipSegmentAt([credits, outro, preview], 1_450)?.type, 'outro');
  assert.equal(activeSkipSegmentAt([credits, outro, preview], 1_510)?.type, 'credits');
  assert.equal(activeSkipSegmentAt([credits, outro, preview], 1_530)?.type, 'preview');
});

test('null endMs targets media duration minus pre-roll', () => {
  assert.equal(buildSkipAction({ startMs: 0, endMs: null, mediaDurationMs: 10_000 }, 1_000), 9_500);
  assert.equal(buildSkipAction({ startMs: 0, endMs: null, mediaDurationMs: 10_000 }, 1_000, 1_000), 9_000);
});

test('zero and infinite durations are refused', () => {
  assert.equal(buildSkipAction({ startMs: 0, endMs: 5_000, mediaDurationMs: 0 }, 1_000), null);
  assert.equal(buildSkipAction({ startMs: 0, endMs: 5_000, mediaDurationMs: Number.POSITIVE_INFINITY }, 1_000), null);
});

test('pinVisibleTarget keeps old target for same id and adopts fresh target on id change', () => {
  assert.equal(pinVisibleTarget('a', 9_000, 'a', 9_500), 9_000);
  assert.equal(pinVisibleTarget('a', 9_000, 'b', 9_500), 9_500);
  assert.equal(pinVisibleTarget(null, null, 'b', 9_500), 9_500);
});

test('timeline bands scale markers to the player duration and draw broad ranges first', () => {
  const bands = timelineSegmentBands([
    { id: 'outro', type: 'outro', startMs: 1_430_000, endMs: 1_500_000, mediaDurationMs: 1_600_000 },
    { id: 'credits', type: 'credits', startMs: 1_420_000, endMs: null, mediaDurationMs: 1_600_000 },
    { id: 'intro', type: 'intro', startMs: 0, endMs: 80_000, mediaDurationMs: 1_600_000 },
    { id: 'ad', type: 'commercial', startMs: 100_000, endMs: 120_000, mediaDurationMs: 1_600_000 },
  ], 1_500);
  assert.deepEqual(bands.map((band) => band.key), ['credits', 'intro', 'outro']);
  const credits = bands[0];
  assert.ok(Math.abs(credits.leftPct - (1_420 / 1_500) * 100) < 1e-9);
  assert.ok(Math.abs(credits.leftPct + credits.widthPct - 100) < 1e-9, 'an open-ended range stops at the player duration');
  assert.equal(bands[1].leftPct, 0);
});

test('skip lands after a recap that sits inside an intro', () => {
  const segments = [
    { type: 'intro', startMs: 36_000, endMs: 126_000, mediaDurationMs: 1_471_000 },
    { type: 'recap', startMs: 67_814, endMs: 112_904, mediaDurationMs: 1_471_000 },
  ];
  assert.equal(extendSkipThroughOverlaps(segments, 112_904), 126_000);
});

test('skip follows an ending into an overlapping preview but never into credits', () => {
  const segments = [
    { type: 'outro', startMs: 1_300_000, endMs: 1_390_000, mediaDurationMs: 1_470_000 },
    { type: 'preview', startMs: 1_380_000, endMs: 1_410_000, mediaDurationMs: 1_470_000 },
    { type: 'credits', startMs: 1_405_000, endMs: null, mediaDurationMs: 1_470_000 },
  ];
  assert.equal(extendSkipThroughOverlaps(segments, 1_390_000), 1_410_000);
});

test('skip leaves touching or disabled markers alone', () => {
  const touching = [
    { type: 'recap', startMs: 0, endMs: 60_000, mediaDurationMs: 1_000_000 },
    { type: 'intro', startMs: 60_000, endMs: 150_000, mediaDurationMs: 1_000_000 },
  ];
  assert.equal(extendSkipThroughOverlaps(touching, 60_000), 60_000);
  assert.equal(extendSkipThroughOverlaps([], 60_000), 60_000);
});
