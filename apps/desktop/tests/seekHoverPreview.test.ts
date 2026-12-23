import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import * as ts from 'typescript';

type Node = { type: string; props: Record<string, unknown> };
type Listener = (event: { clientX: number; buttons: number }) => void;

function mountPreview() {
  const listeners = new Map<string, Listener>();
  const slider = {
    dataset: {} as Record<string, string>,
    getBoundingClientRect: () => ({ left: 10, width: 200 }),
    addEventListener: (name: string, listener: Listener) => { listeners.set(name, listener); },
    removeEventListener: (name: string) => { listeners.delete(name); },
  };
  const windows = new Map<string, Listener>();
  const frames = new Map<number, () => void>();
  let nextFrame = 0;
  const requests: number[] = [];
  let disposed = false;
  let trims = 0;
  const visibility = new Set<() => void>();
  const document = {
    hidden: false,
    addEventListener(name: string, callback: () => void) {
      if (name === 'visibilitychange') visibility.add(callback);
    },
    removeEventListener(name: string, callback: () => void) {
      if (name === 'visibilitychange') visibility.delete(callback);
    },
  };
  let suspensions = 0;
  class Cache {
    request(seconds: number) { requests.push(seconds); }
    nearest() { return null; }
    suspend() { suspensions += 1; }
    trim() { trims++; }
    dispose() { disposed = true; }
  }

  const slots: { value?: unknown; deps?: unknown[]; cleanup?: () => void }[] = [];
  let cursor = 0;
  let effects: (() => void)[] = [];
  const react = {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { value: initial };
      return [slots[index].value, (value: unknown) => {
        slots[index].value = typeof value === 'function'
          ? (value as (current: unknown) => unknown)(slots[index].value)
          : value;
      }];
    },
    useRef(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { value: { current: initial } };
      return slots[index].value;
    },
    useEffect(effect: () => void | (() => void), deps: unknown[]) {
      const index = cursor++;
      const previous = slots[index];
      if (!previous || deps.some((dep, i) => dep !== previous.deps?.[i])) {
        effects.push(() => {
          previous?.cleanup?.();
          const cleanup = effect();
          slots[index] = { deps, cleanup: cleanup || undefined };
        });
      }
    },
  };
  const jsx = (type: string, props: Record<string, unknown>): Node => ({ type, props });
  const imports: Record<string, unknown> = {
    react,
    'react/jsx-runtime': { jsx, jsxs: jsx },
    // __esModule keeps the default export unwrapped under TypeScript 6 interop.
    './SeekPreviewCache': { __esModule: true, default: Cache },
    './helpers': { formatTime: (seconds: number) => `${Math.floor(seconds)}s` },
  };
  const compiled = ts.transpileModule(readFileSync(new URL('../src/components/VideoPlayer/SeekHoverPreview.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: { default?: (props: Record<string, unknown>) => Node | null } = {};
  runInNewContext(compiled, {
    exports,
    require: (id: string) => { assert.ok(id in imports, `Unexpected import ${id}`); return imports[id]; },
    document,
    window: {
      addEventListener: (name: string, listener: Listener) => { windows.set(name, listener); },
      removeEventListener: (name: string) => { windows.delete(name); },
    },
    requestAnimationFrame: (callback: () => void) => { const id = ++nextFrame; frames.set(id, callback); return id; },
    cancelAnimationFrame: (id: number) => { frames.delete(id); },
  });
  const props = { filePath: '/movie.mp4', duration: 100, sliderRef: { current: slider }, visible: true };
  return {
    listeners,
    requests,
    props,
    slider,
    render() {
      cursor = 0;
      effects = [];
      const result = exports.default?.(props) ?? null;
      effects.forEach((effect) => effect());
      return result;
    },
    flushFrame() { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach((callback) => callback()); },
    unmount() { slots.forEach((slot) => slot.cleanup?.()); },
    hideDocument() { document.hidden = true; visibility.forEach(callback => callback()); },
    get subscribers() { return visibility.size; },
    get scheduledFrames() { return nextFrame; },
    get trims() { return trims; },
    get disposed() { return disposed; },
    get suspensions() { return suspensions; },
  };
}

test('hover and primary-button drag update the preview position, then pointer exit hides it', () => {
  const preview = mountPreview();
  assert.equal(preview.render(), null);
  assert.deepEqual(preview.requests, []);

  preview.listeners.get('pointermove')?.({ clientX: 60, buttons: 0 });
  preview.flushFrame();
  assert.equal(preview.requests.at(-1), 25);
  const hovered = preview.render();
  assert.ok(hovered);
  assert.equal((hovered.props.style as { left: number }).left, 84);

  preview.listeners.get('pointerdown')?.({ clientX: 160, buttons: 2 });
  assert.equal(preview.render(), null);
  assert.equal(preview.requests.at(-1), 25);

  preview.listeners.get('pointerdown')?.({ clientX: 160, buttons: 1 });
  preview.flushFrame();
  assert.equal(preview.requests.at(-1), 75);
  const dragged = preview.render();
  assert.ok(dragged);
  assert.equal((dragged.props.style as { left: number }).left, 116);

  preview.listeners.get('pointerleave')?.({ clientX: 160, buttons: 0 });
  assert.equal(preview.render(), null);
  assert.equal(preview.suspensions, 2);

  preview.listeners.get('pointermove')?.({ clientX: 160, buttons: 0 });
  preview.props.visible = false;
  assert.equal(preview.render(), null);
  preview.flushFrame();
  assert.equal(preview.suspensions, 3);
  assert.equal(preview.listeners.has('pointermove'), false);
  assert.deepEqual(preview.requests, [25, 75]);
  preview.unmount();
  assert.equal(preview.disposed, true);
});

test('pointer bursts use one animation frame and the latest cursor position', () => {
  const preview = mountPreview();
  preview.render();
  for (const clientX of [10, 30, 60, 110, 160]) preview.listeners.get('pointermove')?.({ clientX, buttons: 0 });
  assert.equal(preview.scheduledFrames, 1);
  preview.flushFrame();
  assert.deepEqual(preview.requests, [75]);
  preview.unmount();
});

test('native drag renders a timestamp without pulling thumbnails', () => {
  const preview = mountPreview();
  preview.render();
  preview.listeners.get('pointermove')?.({ clientX: 60, buttons: 0 });
  preview.flushFrame();
  assert.deepEqual(preview.requests, [25]);

  preview.slider.dataset.scrubPreview = 'native';
  preview.listeners.get('pointermove')?.({ clientX: 160, buttons: 1 });
  preview.flushFrame();
  preview.listeners.get('pointermove')?.({ clientX: 210, buttons: 1 });
  preview.flushFrame();
  assert.deepEqual(preview.requests, [25]);
  assert.equal(preview.suspensions, 1);
  const dragged = preview.render();
  assert.ok(dragged);
  const [, timestamp] = dragged.props.children as [false, Node];
  assert.equal(timestamp.props.children, '100s');

  delete preview.slider.dataset.scrubPreview;
  preview.listeners.get('pointermove')?.({ clientX: 160, buttons: 0 });
  preview.flushFrame();
  assert.deepEqual(preview.requests, [25, 75]);
  preview.unmount();
});

test('hiding the player releases preview frames and cancels a queued hover', () => {
  const preview = mountPreview();
  preview.render();
  preview.listeners.get('pointermove')?.({ clientX: 60, buttons: 0 });
  preview.flushFrame();
  assert.ok(preview.render());
  preview.listeners.get('pointermove')?.({ clientX: 160, buttons: 0 });
  preview.hideDocument();
  preview.flushFrame();
  assert.deepEqual(preview.requests, [25]);
  assert.equal(preview.trims, 1);
  assert.equal(preview.render(), null);
  preview.unmount();
  assert.equal(preview.subscribers, 0);
});
