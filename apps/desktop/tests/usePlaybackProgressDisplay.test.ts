import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import * as ts from 'typescript';

const compiledHook = ts.transpileModule(
  readFileSync(new URL('../src/components/VideoPlayer/usePlaybackProgressDisplay.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;

function mountTimeline() {
  let now = 0;
  let nextFrame = 0;
  let stateWrites = 0;
  let clockChanges = 0;
  const frames = new Map<number, (at: number) => void>();
  const effects: (() => void)[] = [];
  const attributes = new Map<string, string>();
  const cssVariables = new Map<string, string>();
  const playbackPositionRef = { current: 0 };
  const playbackDurationRef = { current: 0 };
  const progressFill = { style: { transform: '' } };
  const slider = {
    style: {
      getPropertyValue: (property: string) => cssVariables.get(property) ?? '',
      setProperty: (property: string, value: string) => { cssVariables.set(property, value); },
    },
    getAttribute: (attribute: string) => attributes.get(attribute),
    setAttribute: (attribute: string, value: string) => { attributes.set(attribute, value); },
  };
  const document = Object.assign(new EventTarget(), { hidden: false });
  const reducedMotion = Object.assign(new EventTarget(), { matches: false });
  const exports = {} as { usePlaybackProgressDisplay: typeof import('../src/components/VideoPlayer/usePlaybackProgressDisplay').usePlaybackProgressDisplay };

  runInNewContext(compiledHook, {
    exports,
    Event,
    EventTarget,
    document,
    window: { matchMedia: () => reducedMotion },
    performance: { now: () => now },
    requestAnimationFrame(callback: (at: number) => void) {
      frames.set(++nextFrame, callback);
      return nextFrame;
    },
    cancelAnimationFrame: (id: number) => { frames.delete(id); },
    require(id: string) {
      if (id === './helpers') return {
        clampSeconds: (value: number, max = Infinity) => Math.max(0, Math.min(value, max)),
        formatTime: (seconds: number) => String(Math.floor(seconds)),
        seekAccessibilityText: (seconds: number, duration: number) => seconds + ' / ' + duration,
      };
      assert.equal(id, 'react');
      return {
        useState: (initial: unknown) => [
          typeof initial === 'function' ? initial() : initial,
          () => { stateWrites += 1; },
        ],
        useRef: (current: unknown) => ({ current }),
        useCallback: (callback: unknown) => callback,
        useLayoutEffect: (effect: () => void) => { effects.push(effect); },
      };
    },
  });

  const hook = exports.usePlaybackProgressDisplay({ current: false }, playbackPositionRef, playbackDurationRef);
  Object.assign(hook.seekSliderRef, { current: slider });
  Object.assign(hook.progressFillRef, { current: progressFill });
  effects.forEach((effect) => effect());
  hook.clockEvents.addEventListener('change', () => { clockChanges += 1; });
  hook.setPlaybackProgressAnimation(true, 1);

  return {
    hook,
    frames,
    get rawPosition() { return playbackPositionRef.current; },
    get paintedPosition() { return Number(progressFill.style.transform.slice(7, -1)) * 100; },
    get accessiblePosition() { return Number(attributes.get('aria-valuenow')); },
    get clockChanges() { return clockChanges; },
    get stateWrites() { return stateWrites; },
    sample(position: number, arrival: number, animateProgress = true) {
      now = arrival;
      hook.updatePlaybackSnapshot(position, 100, { animateProgress });
    },
    frame(at: number) {
      now = at;
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback(at));
    },
    hide() {
      document.hidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
    },
    reduceMotion() {
      reducedMotion.matches = true;
      reducedMotion.dispatchEvent(new Event('change'));
    },
  };
}

function near(actual: number, expected: number) {
  assert.ok(Math.abs(actual - expected) < 0.0001, 'expected ' + actual + ' near ' + expected);
}

test('sparse native samples animate the timeline without advancing the playback clock', () => {
  const timeline = mountTimeline();
  timeline.sample(10, 0);
  timeline.sample(10.1, 100);
  near(timeline.paintedPosition, 10);
  near(timeline.rawPosition, 10.1);
  near(timeline.accessiblePosition, 10.1);
  assert.equal(timeline.clockChanges, 2);
  assert.equal(timeline.stateWrites, 0);
  timeline.frame(150);
  near(timeline.paintedPosition, 10.05);
  timeline.sample(10.1, 150);
  timeline.frame(200);
  near(timeline.paintedPosition, 10.1);
  assert.equal(timeline.frames.size, 0);
  assert.equal(timeline.clockChanges, 2);
  assert.equal(timeline.stateWrites, 0);
});

test('idle samples publish a pending position once and never republish a constant duration', () => {
  const timeline = mountTimeline();
  timeline.sample(10, 0, false);
  timeline.sample(10, 1000, false);
  assert.equal(timeline.stateWrites, 2);
  timeline.sample(10, 2000, false);
  assert.equal(timeline.stateWrites, 2);
  timeline.sample(11, 2200, false);
  assert.equal(timeline.stateWrites, 3);
});

test('frequent samples, discontinuities, and direct scrubs update geometry immediately', () => {
  const timeline = mountTimeline();
  timeline.sample(10, 0);
  timeline.sample(10.016, 16);
  near(timeline.paintedPosition, 10.016);
  assert.equal(timeline.frames.size, 0);
  timeline.sample(10.1, 100);
  assert.equal(timeline.frames.size, 1);
  timeline.sample(45, 150);
  near(timeline.paintedPosition, 45);
  assert.equal(timeline.frames.size, 0);
  timeline.sample(45.1, 250);
  assert.equal(timeline.frames.size, 1);
  timeline.hook.previewPlaybackPosition(72);
  near(timeline.paintedPosition, 72);
  near(timeline.rawPosition, 45.1);
  timeline.frame(310);
  near(timeline.paintedPosition, 72);
  assert.equal(timeline.frames.size, 0);
  timeline.hook.previewPlaybackPosition(null);
  timeline.hook.updatePlaybackSnapshot(61, 100, { forceReact: true });
  near(timeline.paintedPosition, 61);
});

test('speed changes alter the continuity check and stalled, paused, hidden, or reduced-motion playback settles', () => {
  const timeline = mountTimeline();
  timeline.hook.setPlaybackProgressAnimation(true, 2);
  timeline.sample(20, 0);
  timeline.sample(20.4, 200);
  timeline.frame(260);
  near(timeline.paintedPosition, 20.2);
  timeline.frame(320);
  near(timeline.paintedPosition, 20.4);
  assert.equal(timeline.frames.size, 0);

  timeline.sample(20.8, 400);
  assert.equal(timeline.frames.size, 1);
  timeline.hook.setPlaybackProgressAnimation(false, 2);
  near(timeline.paintedPosition, 20.8);
  assert.equal(timeline.frames.size, 0);
  timeline.sample(21, 500);
  assert.equal(timeline.frames.size, 0);

  timeline.hook.setPlaybackProgressAnimation(true, 2);
  timeline.sample(21, 500);
  timeline.sample(21.2, 600);
  assert.equal(timeline.frames.size, 1);
  timeline.reduceMotion();
  near(timeline.paintedPosition, 21.2);
  timeline.sample(21.4, 700);
  assert.equal(timeline.frames.size, 0);
  near(timeline.paintedPosition, 21.4);

  const hidden = mountTimeline();
  hidden.sample(30, 0);
  hidden.sample(30.1, 100);
  assert.equal(hidden.frames.size, 1);
  hidden.hide();
  hidden.sample(30.2, 200);
  assert.equal(hidden.frames.size, 0);
  near(hidden.paintedPosition, 30.2);
});
