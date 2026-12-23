/**
 * Decides when a new main window is first shown.
 *
 * The window is transparent, so showing it before the page has painted puts an
 * empty frame on screen. A quick launch goes straight to the finished library:
 * the renderer asks to begin, takes its splash away while the window is still
 * hidden, and then completes. A slower launch shows the painted splash instead,
 * so the app never looks as if it failed to open. The deadline is the last
 * resort for a renderer that never reports back.
 */
export const SPLASH_AFTER_MS = 600;
export const REVEAL_DEADLINE_MS = 4_000;

export type StartupReveal = {
  /** The page has painted, so its splash is safe to show. */
  painted: () => void;
  /** The renderer is ready. Returns true when the user can already see it. */
  begin: () => boolean;
  /** The finished page is painted. Show it. */
  complete: () => void;
  /** Show the window now, whatever it holds. */
  force: () => void;
  isRevealed: () => boolean;
  dispose: () => void;
};

export function createStartupReveal(options: {
  present: () => void;
  splashAfterMs?: number;
  deadlineMs?: number;
}): StartupReveal {
  let revealed = false;
  let disposed = false;
  let hasPainted = false;
  let splashDue = false;
  let finishing = false;

  const dispose = () => {
    disposed = true;
    clearTimeout(splashTimer);
    clearTimeout(deadlineTimer);
  };
  const reveal = () => {
    if (revealed || disposed) return;
    revealed = true;
    dispose();
    options.present();
  };
  const revealSplash = () => {
    if (hasPainted && splashDue && !finishing) reveal();
  };
  const splashTimer = setTimeout(() => { splashDue = true; revealSplash(); }, options.splashAfterMs ?? SPLASH_AFTER_MS);
  const deadlineTimer = setTimeout(reveal, options.deadlineMs ?? REVEAL_DEADLINE_MS);

  return {
    painted: () => { hasPainted = true; revealSplash(); },
    begin: () => {
      if (!revealed) finishing = true;
      return revealed;
    },
    complete: reveal,
    force: reveal,
    isRevealed: () => revealed,
    dispose,
  };
}

let current: StartupReveal | null = null;

export function setCurrentStartupReveal(reveal: StartupReveal | null): void { current = reveal; }
export function markStartupPainted(): void { current?.painted(); }
export function beginStartupReveal(): boolean { return current?.begin() ?? true; }
export function completeStartupReveal(): void { current?.complete(); }
