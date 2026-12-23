import { contextBridge, ipcRenderer, webFrame } from 'electron';
import { createDesktopBridge } from './shared/createDesktopBridge';
import type { IdleTrimReason } from './main/idleMemoryTrim';

// The bridge lives in one module so tests exercise the exact object the
// renderer receives.
contextBridge.exposeInMainWorld('desktopApi', createDesktopBridge(ipcRenderer));

// Electron's `ready-to-show` waits for a large first paint, which the splash is
// not. Report the real first paint so a slow launch can show the splash.
const firstPaint = new PerformanceObserver((list) => {
  if (!list.getEntriesByName('first-contentful-paint').length) return;
  firstPaint.disconnect();
  void ipcRenderer.invoke('startup:painted').catch(() => undefined);
});
firstPaint.observe({ type: 'paint', buffered: true });

// Main sends this once after entering playback, or while the app is inactive.
// Wait for renderer idle time and only trim a meaningful amount of unused
// image data. Visible artwork, the current video and the disk cache stay warm.
// An inactivity trim is dropped if the user comes back during that wait, so it
// cannot evict artwork they are about to scroll back to.
const RETURN_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'focus'] as const;
let memoryTrimPending = false;
let userReturned = false;
const markReturned = () => { userReturned = true; };
const markVisible = () => { if (document.visibilityState === 'visible') userReturned = true; };
function watchForReturn(watch: boolean): void {
  const method = watch ? 'addEventListener' : 'removeEventListener';
  for (const type of RETURN_EVENTS) window[method](type, markReturned, { capture: true });
  document[method]('visibilitychange', markVisible);
}
ipcRenderer.on('app:trim-memory', (_event, reason: IdleTrimReason) => {
  if (memoryTrimPending) return;
  memoryTrimPending = true;
  userReturned = false;
  // Playback trims run while the user watches; input then is expected.
  const inactivityTrim = reason !== 'playback';
  if (inactivityTrim) watchForReturn(true);
  window.requestIdleCallback(() => {
    memoryTrimPending = false;
    if (inactivityTrim) watchForReturn(false);
    // A queued trim can outlive the hidden window that requested it. Never
    // clear the library's resource cache once its document is visible again.
    if (userReturned || (inactivityTrim && document.visibilityState !== 'hidden')) return;
    const { images } = webFrame.getResourceUsage();
    if (images.size - images.liveSize >= 16 * 1024 * 1024) webFrame.clearCache();
  }, { timeout: 5_000 });
});
