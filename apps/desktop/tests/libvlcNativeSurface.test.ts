import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as ts from 'typescript';
import type { BrowserWindow } from 'electron';
import type { createNativeViewHost, KoffiRuntime } from '../src/main/libvlcPlayback.ts';
import type { PlaybackViewport } from '../src/shared/playbackProtocol.ts';
import * as platform from '../src/main/libvlcPlatform.ts';

const source = fs.readFileSync(new URL('../src/main/libvlcPlayback.ts', import.meta.url), 'utf8')
  .replace('const require = createRequire(__filename);', '');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});

function loadNativeSurface(os = 'darwin') {
  const exports = {};
  vm.runInNewContext(`${outputText}\nexports.sessionPrototype = LibVlcPlaybackSession.prototype;`, {
    exports, process: { platform: os, arch: 'arm64', env: {} },
    require: (id: string) => id === './libvlcPlatform.ts' ? platform : {},
    console: { warn: () => undefined },
  });
  return exports as {
    createNativeViewHost: typeof createNativeViewHost;
    sessionPrototype: object;
  };
}

function appKitFixture() {
  const window = 1n;
  const contentView = 2n;
  let renderer = 3n;
  let attached = true;
  let lastHandle = 10n;
  const parents = new Map([[renderer, contentView]]);
  const flippedParents = new Set<bigint>();
  const selectors = new Map<bigint, string>();
  const frames: Array<{ view: bigint; y: number }> = [];
  const detachedViews: bigint[] = [];
  const objc = {
    func: (name: string) => {
      if (name === 'objc_getClass') return (className: string) => className === 'NSView' ? 4n : null;
      if (name === 'sel_registerName') return (selector: string) => {
        const handle = ++lastHandle;
        selectors.set(handle, selector);
        return handle;
      };
      return (receiver: bigint, selector: bigint, arg: bigint | { origin: { y: number } }) => {
        switch (selectors.get(selector)) {
          case 'alloc': return ++lastHandle;
          case 'init': return receiver;
          case 'window': return attached ? window : null;
          case 'contentView': return contentView;
          case 'superview': return parents.get(receiver) ?? null;
          case 'isFlipped': return flippedParents.has(receiver);
          case 'removeFromSuperview': detachedViews.push(receiver); parents.delete(receiver); return;
          case 'addSubview:positioned:relativeTo:': parents.set(arg as bigint, receiver); return;
          case 'setFrame:': frames.push({ view: receiver, y: (arg as { origin: { y: number } }).origin.y }); return;
          default: return null;
        }
      };
    },
  };
  const owner = {
    isDestroyed: () => false,
    getContentSize: () => [640, 480],
    getNativeWindowHandle: () => {
      const buffer = Buffer.alloc(8);
      buffer.writeBigUInt64LE(renderer);
      return buffer;
    },
    setBackgroundColor: () => undefined,
  } as unknown as BrowserWindow;
  const host = loadNativeSurface().createNativeViewHost({ load: () => objc, struct: () => ({}) } as KoffiRuntime, owner);
  return {
    host, frames, detachedViews,
    videoOriginY: () => frames.findLast(({ view }) => view === host.drawable)?.y,
    replaceRenderer: () => { renderer = 5n; parents.set(renderer, contentView); },
    detachRenderer: () => { attached = false; },
    reparentRenderer: () => { attached = true; parents.set(renderer, 6n); flippedParents.add(6n); },
  };
}

const viewport: PlaybackViewport = { x: 20, y: 40, width: 500, height: 300 };

test('AppKit skips unchanged frames and reapplies them after autoresize', () => {
  const { host, frames, videoOriginY } = appKitFixture();
  host.syncBounds(viewport);
  assert.equal(videoOriginY(), 140);
  const before = frames.length;
  host.syncBounds(viewport);
  assert.equal(host.syncHierarchy(true), false);
  assert.equal(frames.length, before);
  host.setAutoresize(true);
  host.setAutoresize(false);
  assert.equal(host.syncHierarchy(true), false);
  assert.equal(frames.length, before + 2);
});

test('AppKit distinguishes a new renderer sibling from a real reparent', () => {
  const { host, videoOriginY, detachedViews, replaceRenderer, detachRenderer, reparentRenderer } = appKitFixture();
  host.syncBounds(viewport);
  detachedViews.length = 0;
  replaceRenderer();
  assert.equal(host.syncHierarchy(true), false);
  assert.ok(!detachedViews.includes(BigInt(host.drawable)));
  detachRenderer();
  assert.throws(() => host.syncHierarchy(true), /temporarily detached/);
  assert.ok(!detachedViews.includes(BigInt(host.drawable)));
  reparentRenderer();
  assert.equal(host.syncHierarchy(true), true);
  assert.equal(videoOriginY(), viewport.y);
  assert.equal(host.syncHierarchy(true), false);
});

function sessionFixture(os: string, syncHierarchy: () => boolean) {
  const owner = {};
  const operations: string[] = [];
  const appliedViewports: PlaybackViewport[] = [];
  const autoresizeStates: boolean[] = [];
  const session = Object.assign(Object.create(loadNativeSurface(os).sessionPrototype), {
    owner, viewport, player: 1, nativeFullscreenTransition: true,
    ownerWindow: { isDestroyed: () => false, isMinimized: () => false, isVisible: () => true },
    nativeViewHost: {
      syncBounds: (next: PlaybackViewport) => appliedViewports.push(next),
      syncHierarchy,
      setVisible: () => undefined,
      setAutoresize: (enabled: boolean) => autoresizeStates.push(enabled),
    },
    runtime: { api: { setDrawable: () => operations.push('bind') } },
    rearmNativeVideoOutput: () => operations.push('rebuild'),
    scheduleNativeViewSync: () => operations.push('retry'),
  }) as { setFullscreenTransition: (owner: object, transitioning: boolean, waitForFinalViewport: boolean) => boolean };
  return {
    completeFullscreen: () => session.setFullscreenTransition(owner, false, true),
    cancelFullscreen: () => session.setFullscreenTransition(owner, false, false),
    operations, appliedViewports, autoresizeStates,
  };
}

test('fullscreen rebuilds only when the macOS video view was reparented', () => {
  for (const [os, reparented, expected] of [
    ['darwin', false, 'bind'], ['darwin', true, 'rebuild'], ['win32', true, 'bind'],
  ] as const) {
    const { completeFullscreen, operations } = sessionFixture(os, () => reparented);
    assert.equal(completeFullscreen(), true);
    assert.deepEqual(operations, [expected]);
  }
});

test('fullscreen reports native sync failure and queues another attempt', () => {
  const { completeFullscreen, operations } = sessionFixture('darwin', () => { throw new Error('temporarily detached'); });
  assert.equal(completeFullscreen(), false);
  assert.deepEqual(operations, ['retry']);
});

test('canceling fullscreen restores the frame without rebinding an attached video view', () => {
  const { cancelFullscreen, operations, appliedViewports, autoresizeStates } = sessionFixture('darwin', () => false);
  assert.equal(cancelFullscreen(), true);
  assert.deepEqual(autoresizeStates, [false]);
  assert.deepEqual(appliedViewports, [viewport]);
  assert.deepEqual(operations, []);
});
