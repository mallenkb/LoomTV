import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import * as ts from 'typescript';

const compiledHook = ts.transpileModule(
  readFileSync(new URL('../src/components/VideoPlayer/usePlayerScrubbing.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;

function mountTimeline(native = true, refineKeyframes = false) {
  const window = new EventTarget();
  const slider = Object.assign(new EventTarget(), {
    dataset: {} as Record<string, string>,
    getBoundingClientRect: () => ({ left: 10, width: 100 }),
    setPointerCapture: (id: number) => { captured = id; },
    hasPointerCapture: (id: number) => captured === id,
    releasePointerCapture: () => { captured = null; },
  });
  const isScrubbingRef = { current: false };
  const playbackPositionRef = { current: 20 };
  const paints: (number | null)[] = [];
  const previews: number[] = [];
  const seeks: number[] = [];
  const refinements: number[] = [];
  const frames = new Map<number, () => void>();
  const timers = new Map<number, { callback: () => void; time: number }>();
  let nextId = 0;
  let now = 0;
  let captured: number | null = null;
  let unmount: () => void;
  const exports = {} as { usePlayerScrubbing: typeof import('../src/components/VideoPlayer/usePlayerScrubbing').usePlayerScrubbing };

  runInNewContext(compiledHook, {
    exports,
    window,
    performance: { now: () => now },
    requestAnimationFrame(callback: () => void) {
      frames.set(++nextId, callback);
      return nextId;
    },
    cancelAnimationFrame: (id: number) => { frames.delete(id); },
    setTimeout(callback: () => void, delay: number) {
      timers.set(++nextId, { callback, time: now + delay });
      return nextId;
    },
    clearTimeout: (id: number) => { timers.delete(id); },
    require(id: string) {
      assert.equal(id, 'react');
      return {
        useState: (initial: unknown) => [initial, () => undefined],
        useRef: (current: unknown) => ({ current }),
        useCallback: (callback: unknown) => callback,
        useLayoutEffect: (effect: () => () => void) => { unmount = effect(); },
      };
    },
  });

  const { handleProgressPointerDown } = exports.usePlayerScrubbing({
    duration: 100,
    refineKeyframes,
    getScrubPreview: () => native ? (target, precise) => {
      (precise ? refinements : previews).push(target);
      return Promise.resolve();
    } : undefined,
    isScrubbingRef,
    playbackPositionRef,
    scopeKey: '/movie.mp4',
    seekTo: (target) => { seeks.push(target); },
    previewPlaybackPosition: (target) => { paints.push(target); },
  });

  return {
    paints,
    previews,
    refinements,
    seeks,
    isScrubbingRef,
    down(clientX: number, pointerType = 'mouse') {
      handleProgressPointerDown({
        button: 0,
        pointerId: 1,
        pointerType,
        clientX,
        currentTarget: slider,
        preventDefault: () => undefined,
      } as unknown as Parameters<typeof handleProgressPointerDown>[0]);
    },
    pointer(type: string, clientX = 0, pointerId = 1) {
      const target = type === 'lostpointercapture' ? slider : window;
      target.dispatchEvent(Object.assign(new Event(type), { pointerId, clientX }));
    },
    frame() {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback());
    },
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of timers) {
        if (timer.time > now) continue;
        timers.delete(id);
        timer.callback();
      }
    },
    blur() { window.dispatchEvent(new Event('blur')); },
    unmount() { unmount(); },
    get captured() { return captured; },
  };
}

test('click paints immediately and seeks once at the released position', () => {
  const timeline = mountTimeline();
  timeline.down(60);
  assert.deepEqual(timeline.paints, [50]);
  assert.equal(timeline.captured, 1);
  timeline.pointer('pointerup', 70, 2);
  assert.deepEqual(timeline.seeks, []);
  timeline.pointer('pointerup', 70);
  timeline.frame();
  timeline.advance(100);
  assert.deepEqual(timeline.previews, []);
  assert.deepEqual(timeline.paints, [50, null]);
  assert.deepEqual(timeline.seeks, [60]);
  assert.equal(timeline.captured, null);
  assert.equal(timeline.isScrubbingRef.current, false);
});

test('a local mouse press starts decoding before release without repeating the seek', () => {
  const timeline = mountTimeline();
  timeline.down(60);
  timeline.frame();
  assert.deepEqual(timeline.seeks, [50]);
  timeline.pointer('pointerup', 60);
  assert.deepEqual(timeline.seeks, [50]);

  timeline.down(40);
  timeline.frame();
  timeline.pointer('pointercancel');
  assert.deepEqual(timeline.seeks, [50, 30, 20]);

  timeline.down(110);
  timeline.frame();
  timeline.pointer('pointercancel');
  timeline.down(40, 'touch');
  timeline.frame();
  timeline.pointer('pointercancel');
  assert.deepEqual(timeline.seeks, [50, 30, 20]);
});

test('native drag coalesces seeks and commits a release outside the track', () => {
  const timeline = mountTimeline();
  timeline.down(10);
  timeline.pointer('pointermove', 35);
  timeline.pointer('pointermove', 60);
  timeline.frame();
  assert.deepEqual(timeline.paints, [0, 50]);
  assert.deepEqual(timeline.previews, [50]);

  timeline.advance(10);
  timeline.pointer('pointermove', 80);
  timeline.frame();
  timeline.pointer('pointermove', 90);
  timeline.frame();
  assert.deepEqual(timeline.paints, [0, 50, 70, 80]);
  assert.deepEqual(timeline.previews, [50]);
  timeline.advance(50);
  assert.deepEqual(timeline.previews, [50, 80]);

  timeline.pointer('pointermove', 100);
  timeline.frame();
  timeline.pointer('pointerup', 120);
  timeline.advance(100);
  assert.deepEqual(timeline.previews, [50, 80]);
  assert.deepEqual(timeline.seeks, [100]);
});

test('mpv refines a held keyframe preview and cancels pending refinement on release', () => {
  const timeline = mountTimeline(true, true);
  timeline.down(10);
  timeline.pointer('pointermove', 60);
  timeline.frame();
  timeline.advance(160);
  assert.deepEqual(timeline.refinements, [50]);
  timeline.pointer('pointermove', 90);
  timeline.frame();
  timeline.pointer('pointerup', 100);
  timeline.advance(500);
  assert.deepEqual(timeline.refinements, [50]);
  assert.deepEqual(timeline.seeks, [90]);
});

test('drag without native previews waits for release, and cancellation leaves playback alone', () => {
  const timeline = mountTimeline(false);
  timeline.down(60);
  timeline.pointer('pointermove', 85);
  timeline.frame();
  timeline.pointer('lostpointercapture');
  assert.deepEqual(timeline.paints, [50, 75, null]);
  assert.deepEqual(timeline.previews, []);
  assert.deepEqual(timeline.seeks, []);

  timeline.down(60);
  timeline.pointer('pointermove', 85);
  timeline.frame();
  timeline.pointer('pointerup', 85);
  assert.deepEqual(timeline.seeks, [75]);
});

test('cancel restores playback after a native preview, but a source change just tears down the drag', () => {
  const timeline = mountTimeline();
  timeline.down(10);
  timeline.pointer('pointermove', 60);
  timeline.frame();
  timeline.blur();
  assert.deepEqual(timeline.previews, [50]);
  assert.deepEqual(timeline.seeks, [20]);

  timeline.down(40);
  timeline.pointer('pointermove', 60);
  timeline.frame();
  timeline.pointer('pointermove', 85);
  timeline.frame();
  timeline.unmount();
  timeline.advance(100);
  timeline.pointer('pointerup', 85);
  assert.deepEqual(timeline.previews, [50, 50]);
  assert.deepEqual(timeline.seeks, [20]);
  assert.equal(timeline.isScrubbingRef.current, false);
});
