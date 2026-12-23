import { useLayoutEffect } from 'react';

/**
 * The splash is static markup in index.html, so it is the first thing the page
 * paints, before any script has loaded. React only shows and hides it.
 */
const FADE_MS = 200;
const ARTWORK_WAIT_MS = 300;

const splashElement = () => document.getElementById('loom-splash');
let holders = 0;
let fadeTimer: number | undefined;

function showSplash(): void {
  const splash = splashElement();
  if (!splash) return;
  window.clearTimeout(fadeTimer);
  splash.classList.remove('is-leaving');
  splash.hidden = false;
}

function hideSplash(fade: boolean): void {
  const splash = splashElement();
  if (!splash || splash.hidden) return;
  window.clearTimeout(fadeTimer);
  if (!fade) {
    splash.hidden = true;
    return;
  }
  splash.classList.add('is-leaving');
  fadeTimer = window.setTimeout(() => { splash.hidden = true; }, FADE_MS);
}

/** Keeps the splash up while mounted. It fades away with the last holder. */
export function StartupSplash(): null {
  useLayoutEffect(() => {
    holders += 1;
    showSplash();
    return () => {
      holders -= 1;
      // Another holder can mount in the same commit, so decide afterwards.
      queueMicrotask(() => { if (holders === 0) hideSplash(true); });
    };
  }, []);
  return null;
}

/** Two frames, so the current layout is on screen. Hidden windows can throttle frames, so time out. */
function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    const deadline = window.setTimeout(resolve, 100);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      window.clearTimeout(deadline);
      resolve();
    }));
  });
}

function visibleArtworkPending(): HTMLImageElement[] {
  return Array.from(document.querySelectorAll<HTMLImageElement>('#root img')).filter((image) => {
    if (image.complete) return false;
    const box = image.getBoundingClientRect();
    return box.top < window.innerHeight && box.bottom >= 0 && box.left < window.innerWidth && box.right >= 0;
  });
}

/** Local artwork is ready almost at once. Slow network artwork is not waited for. */
async function visibleArtworkReady(): Promise<void> {
  const pending = visibleArtworkPending();
  if (pending.length === 0) return;
  await Promise.race([
    Promise.allSettled(pending.map((image) => image.decode())),
    new Promise((resolve) => window.setTimeout(resolve, ARTWORK_WAIT_MS)),
  ]);
}

/**
 * Swaps the splash for the finished page. If the window is still hidden the
 * splash is dropped first, so the user only ever sees the finished page.
 */
export async function finishStartup(): Promise<void> {
  let alreadyVisible = true;
  try {
    alreadyVisible = await window.desktopApi?.beginStartupReveal?.() ?? true;
  } catch { /* The main process shows the window on its own deadline. */ }
  // Chromium does not draw what an opaque splash covers, so uncover the page
  // before waiting for it to be drawn.
  if (!alreadyVisible) hideSplash(false);
  await visibleArtworkReady();
  await nextPaint();
  if (!alreadyVisible) {
    // Large artwork is uploaded a frame or two after it is laid out.
    await nextPaint();
    await nextPaint();
    await window.desktopApi?.completeStartupReveal?.().catch(() => undefined);
  } else {
    hideSplash(true);
  }
  delete document.documentElement.dataset.loomStarting;
}
