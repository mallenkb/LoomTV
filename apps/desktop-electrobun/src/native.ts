import { dlopen, FFIType as t, type Pointer } from "bun:ffi";
import { resolve } from "node:path";
import type { PlaybackViewport } from "../../desktop/src/shared/playbackProtocol";
const { ptr, f64, bool, void: none } = t;
const library = dlopen(resolve("../Resources/app/loom/resources/loom-window.dylib"), {
  loomPowerObserve: { args: [], returns: none },
  loomPowerDrain: { args: [], returns: t.u32 },
  loomViewCreate: { args: [ptr], returns: ptr },
  loomViewDestroy: { args: [ptr], returns: none },
  loomViewVisible: { args: [ptr, bool], returns: none },
  loomViewControls: { args: [ptr, ptr, t.i32], returns: none },
  loomViewSize: { args: [ptr, f64, f64, f64, f64, f64], returns: none },
  loomViewAutoresize: { args: [ptr, bool], returns: none },
  loomViewRebind: { args: [ptr, ptr], returns: bool },
  loomWindowMinimum: { args: [ptr, f64, f64], returns: none },
  loomWindowAspect: { args: [ptr, f64], returns: none },
  loomWindowButtons: { args: [ptr, bool], returns: none },
  loomWindowFullFrameRate: { args: [ptr], returns: bool },
});
export const cocoa = library.symbols;
export function playbackView(window: Pointer) {
  const view = cocoa.loomViewCreate(window);
  if (!view) throw new Error("Could not attach the playback surface.");
  let destroyed = false;
  let viewport: PlaybackViewport | null = null;
  return {
    drawable: BigInt(view),
    setVisible(value: boolean) {
      if (!destroyed) cocoa.loomViewVisible(view, value);
    },
    syncBounds(next?: PlaybackViewport | null, seconds = 0) {
      if (next !== undefined) viewport = next;
      if (destroyed) return;
      const controls = (viewport?.controlBackdrops ?? []).slice(0, 32);
      const buffer = new Float64Array(
        controls.flatMap((rect) => [rect.x, rect.y, rect.width, rect.height, rect.cornerRadius]),
      );
      cocoa.loomViewControls(view, buffer.length ? buffer : null, controls.length);
      cocoa.loomViewSize(
        view,
        viewport?.x ?? 0,
        viewport?.y ?? 0,
        viewport?.width ?? -1,
        viewport?.height ?? -1,
        seconds,
      );
    },
    setAutoresize(value: boolean) {
      if (!destroyed) cocoa.loomViewAutoresize(view, value);
    },
    syncHierarchy() {
      return !destroyed && cocoa.loomViewRebind(view, window);
    },
    destroy() {
      if (!destroyed) {
        destroyed = true;
        cocoa.loomViewDestroy(view);
      }
    },
  };
}
