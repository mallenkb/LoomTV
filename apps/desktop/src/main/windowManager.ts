import { app, BrowserWindow, powerMonitor, screen } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { windowChromeOptions } from './windowChrome';
import { isExpectedAppUrl } from './trustedIpcSender';
import { installSettingsShortcut } from './openSettings';
import { recordPlaybackDiagnostic } from './playbackDiagnostics.ts';
import { recordStartupMark } from './startupTiming.ts';
import { createStartupReveal, setCurrentStartupReveal } from './startupReveal.ts';
import { PACKAGED_RENDERER_ORIGIN, PACKAGED_RENDERER_URL, isPackagedRendererUrl } from './rendererProtocol.ts';
import { installWindowRepaint } from './windowRepaint.ts';

const MAIN_WINDOW_DEV_SERVER_URL = (() => {
  if (typeof MAIN_WINDOW_VITE_DEV_SERVER_URL !== 'string') return undefined;
  const rendererUrl = new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  // Forge currently injects `localhost` even when Vite is bound explicitly to
  // IPv4. Normalize the address before Electron loads it so another process
  // listening on ::1 cannot impersonate the LoomTV renderer.
  if (rendererUrl.hostname === 'localhost') rendererUrl.hostname = '127.0.0.1';
  return rendererUrl.toString();
})();
const MAIN_WINDOW_NAME =
  typeof MAIN_WINDOW_VITE_NAME === 'string' && MAIN_WINDOW_VITE_NAME ? MAIN_WINDOW_VITE_NAME : 'main_window';

let mainWindow: BrowserWindow | null = null;
let mainWindowRevealPending = false;
export type MainWindowIpcIdentity = Readonly<{
  webContentsId: number;
  expectedAppUrl: string;
}>;
let mainWindowIpcIdentity: MainWindowIpcIdentity | null = null;

export function packagedRendererRoot(): string {
  return path.join(__dirname, `../renderer/${MAIN_WINDOW_NAME}`);
}

/** Whether a URL belongs to LoomTV's own renderer (packaged scheme or dev server). */
export function isRendererAppUrl(value: string): boolean {
  if (isPackagedRendererUrl(value)) return true;
  if (!MAIN_WINDOW_DEV_SERVER_URL) return false;
  try { return new URL(value).origin === new URL(MAIN_WINDOW_DEV_SERVER_URL).origin; } catch { return false; }
}

function expectedRendererAppUrl(): string {
  if (MAIN_WINDOW_DEV_SERVER_URL) return new URL(MAIN_WINDOW_DEV_SERVER_URL).origin;
  return PACKAGED_RENDERER_URL;
}

export function isAllowedEmbeddedFrameUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    // YouTube can move its frame to consent or account subdomains, so those
    // two sites match by suffix. Vimeo is limited to its embed player.
    return host === 'youtube.com'
      || host.endsWith('.youtube.com')
      || host === 'youtube-nocookie.com'
      || host.endsWith('.youtube-nocookie.com')
      || host === 'player.vimeo.com';
  } catch {
    return false;
  }
}

function presentMainWindow(window: BrowserWindow): void {
  if (process.platform === 'darwin') {
    void app.dock?.show();
    // A hidden/background Electron process can otherwise keep the window on a
    // different Space even after the second-instance event reaches it.
    app.focus({ steal: true });
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

export function getMainWindow(): BrowserWindow | null {
  return mainWindow;
}

export function getRendererAppOrigin(): string {
  return MAIN_WINDOW_DEV_SERVER_URL ? new URL(MAIN_WINDOW_DEV_SERVER_URL).origin : PACKAGED_RENDERER_ORIGIN;
}

export function getRendererDevServerUrl(): string | undefined {
  return MAIN_WINDOW_DEV_SERVER_URL;
}

export function getMainWindowIpcIdentity(): MainWindowIpcIdentity | null {
  return mainWindowIpcIdentity;
}

export function getWindowIconPath(): string | null {
  const iconFileName = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  const candidates = [
    path.join(process.resourcesPath, iconFileName),
    path.join(process.resourcesPath, 'icon', iconFileName),
    path.join(app.getAppPath(), 'resources', iconFileName),
    path.join(__dirname, '../resources', iconFileName),
    path.join(process.resourcesPath, 'icon.png'),
    path.join(app.getAppPath(), 'resources', 'icon.png'),
  ];

  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

// The tray asset is the bare logo glyph on transparency, sized for the menu bar.
// `trayIcon@2x.png` sits beside it and Electron picks it up automatically on
// Retina displays, so only the 1x path is resolved here.
export function getTrayIconPath(): string | null {
  const candidates = ['trayIcon.png', 'lmtv-icon-nobg.svg.png'].flatMap((fileName) => [
    path.join(process.resourcesPath, fileName),
    path.join(app.getAppPath(), 'resources', fileName),
    path.join(__dirname, '../resources', fileName),
  ]);

  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

export function createWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    // macOS also reports the launch itself as an activation. The window that
    // is still loading shows itself once it has something to show.
    if (mainWindowRevealPending) return;
    presentMainWindow(mainWindow);
    return;
  }

  const windowOptions: ConstructorParameters<typeof BrowserWindow>[0] = {
    width: 1280,
    height: 800,
    // Keep the desktop composition at its smallest supported reference view.
    // Below this point the hero controls and episode rows no longer have
    // enough room to remain readable without overlapping.
    minWidth: 1180,
    minHeight: 768,
    title: 'Loom',
    show: false,
    ...windowChromeOptions(process.platform),
    // Native mpv renders in a borderless window behind LoomTV. Normal app
    // screens remain opaque; only the player becomes transparent while the
    // existing React controls remain above the video.
    transparent: true,
    // Keep the BrowserWindow backing transparent so the viewport-sized native
    // LibVLC child can be seen beneath the renderer's transparent player
    // chrome. The native host supplies the opaque player backdrop.
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      sandbox: true,
      // Loom's fields are searches, names, URLs, and API keys. Spellcheck only
      // adds a loaded dictionary, and on Windows and Linux a download from
      // Google's CDN the first time a field is focused.
      spellcheck: false,
    },
  };
  const iconPath = getWindowIconPath();
  if (iconPath) {
    windowOptions.icon = iconPath;
  }

  mainWindow = new BrowserWindow(windowOptions);
  installWindowRepaint(mainWindow, powerMonitor);
  recordPlaybackDiagnostic('desktop.window.created');
  recordStartupMark('windowCreated');
  mainWindow.once('show', () => recordStartupMark('windowRevealed'));
  mainWindow.webContents.once('dom-ready', () => recordStartupMark('domContentLoaded'));
  installSettingsShortcut(mainWindow);
  const expectedAppUrl = expectedRendererAppUrl();
  mainWindowIpcIdentity = Object.freeze({
    webContentsId: mainWindow.webContents.id,
    expectedAppUrl,
  });

  // Presenting the window also takes focus, so it happens exactly once.
  const createdWindow = mainWindow;
  mainWindowRevealPending = true;
  const reveal = createStartupReveal({
    present: () => {
      if (createdWindow.isDestroyed()) return;
      mainWindowRevealPending = false;
      recordPlaybackDiagnostic('desktop.window.revealed');
      presentMainWindow(createdWindow);
    },
  });
  setCurrentStartupReveal(reveal);

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const rejectUnexpectedNavigation = (details: { preventDefault: () => void; url: string; isMainFrame: boolean }): void => {
    if (!details.isMainFrame || !isExpectedAppUrl(details.url, expectedAppUrl)) details.preventDefault();
  };
  const rejectUnexpectedFrameNavigation = (details: { preventDefault: () => void; url: string; isMainFrame: boolean }): void => {
    if (details.isMainFrame) {
      if (!isExpectedAppUrl(details.url, expectedAppUrl)) details.preventDefault();
      return;
    }
    if (!isAllowedEmbeddedFrameUrl(details.url)) details.preventDefault();
  };
  mainWindow.webContents.on('will-navigate', rejectUnexpectedNavigation);
  mainWindow.webContents.on('will-redirect', rejectUnexpectedNavigation);
  mainWindow.webContents.on('will-frame-navigate', rejectUnexpectedFrameNavigation);
  // `ready-to-show` is not guaranteed for every transparent window, so a
  // finished load counts as painted too.
  mainWindow.once('ready-to-show', reveal.painted);
  mainWindow.webContents.once('did-finish-load', reveal.painted);
  // A pairing prompt can show the window before the page is ready.
  mainWindow.once('show', reveal.force);
  mainWindow.webContents.once('render-process-gone', reveal.force);

  let rendererUrl = PACKAGED_RENDERER_URL;
  if (MAIN_WINDOW_DEV_SERVER_URL) {
    const devUrl = new URL(MAIN_WINDOW_DEV_SERVER_URL);
    if (process.env.LOOMTV_ONBOARDING_PREVIEW === 'connect') {
      devUrl.searchParams.set('onboarding', 'connect');
    }
    rendererUrl = devUrl.toString();
  }
  // A failed load also emits did-fail-load; this keeps the rejection handled.
  mainWindow.loadURL(rendererUrl).catch((error: unknown) => {
    console.error('[window] Could not load the renderer:', error);
    reveal.force();
  });

  mainWindow.webContents.on('did-finish-load', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const platformClass = `platform-${process.platform}`;
    void mainWindow.webContents.executeJavaScript(
      `document.body.classList.add(${JSON.stringify(platformClass)})`,
    );
    sendPrimaryDisplayHeight();
  });

  // Title-page heroes take their height from the primary display, so they
  // match windowed, in full screen, and on a secondary display.
  const sendPrimaryDisplayHeight = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const height = screen.getPrimaryDisplay().size.height;
    void mainWindow.webContents.executeJavaScript(
      `document.documentElement.style.setProperty('--loom-screen-height', ${JSON.stringify(`${height}px`)})`,
    ).catch(() => undefined);
  };
  screen.on('display-added', sendPrimaryDisplayHeight);
  screen.on('display-removed', sendPrimaryDisplayHeight);
  screen.on('display-metrics-changed', sendPrimaryDisplayHeight);

  mainWindow.on('closed', () => {
    reveal.dispose();
    screen.removeListener('display-added', sendPrimaryDisplayHeight);
    screen.removeListener('display-removed', sendPrimaryDisplayHeight);
    screen.removeListener('display-metrics-changed', sendPrimaryDisplayHeight);
    if (mainWindow !== createdWindow) return;
    mainWindow = null;
    mainWindowRevealPending = false;
    mainWindowIpcIdentity = null;
  });
}
