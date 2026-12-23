import { EventEmitter } from "node:events";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { dlopen, FFIType } from "bun:ffi";
import Electrobun, { ApplicationMenu, Screen, Session, Tray, Utils } from "electrobun/main";
import manifest from "../package.json";
import { fork, type Serializable } from "node:child_process";
import { ownInstance } from "./instance";
import { startMediaGateway } from "./media";
import { startGateway } from "./gateway";
import { observeTestWindow } from "./test-window";
import { nativeImage } from "./image";
import { setupWindows } from "./setup";
import { LoomWindow } from "./window";
import { createPowerServices } from "./power";

const files = resolve("../Resources/app/loom");
const resources = join(files, "resources");
const dataDir = resolve(
  process.env.LOOM_ELECTROBUN_DATA ||
    join(homedir(), "Library/Application Support/Loom Electrobun Chrome"),
);
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const libc = dlopen("/usr/lib/libSystem.B.dylib", {
  setenv: { args: [FFIType.cstring, FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
});
// The Bun worker has its own JS environment. LibVLC reads the native process environment.
const vlcPlugins = join(resources, "libvlc", "darwin", process.arch, "plugins");
if (existsSync(vlcPlugins)) {
  const code = libc.symbols.setenv(
    Buffer.from("VLC_PLUGIN_PATH\0"),
    Buffer.from(vlcPlugins + "\0"),
    1,
  );
  if (code) throw new Error("Could not configure the packaged LibVLC plugin directory.");
}
const background = process.env.LOOM_ELECTROBUN_BACKGROUND_TEST === "1";
const primary = ownInstance(dataDir, background, () => app.emit("second-instance"));
if (!primary) await new Promise<never>(() => {});
Object.assign(process, { resourcesPath: resources });
const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
let window: LoomWindow | null = null;
const protocolHandlers = new Map<string, (request: Request) => Promise<Response>>();
const media = startMediaGateway(
  () => gateway.origin,
  (req) => {
    const handler = protocolHandlers.get("loomtv");
    if (!handler) return Promise.resolve(new Response(null, { status: 503 }));
    return handler(req);
  },
);
const gateway = startGateway(
  join(files, "renderer/main_window"),
  dataDir,
  media,
  async (channel, args) => {
    const handler = handlers.get(channel);
    if (!handler || !window || window.isDestroyed())
      throw new Error("Desktop command unavailable.");
    const sender = window.webContents;
    return handler({ sender, senderFrame: sender.mainFrame }, ...args);
  },
);
const require = createRequire(join(files, "build/backend.cjs"));
const action = <T>(fn: () => T) => {
  if (background) throw new Error("Interactive controls are disabled during background testing.");
  return fn();
};
const shell = {
  async openPath(path: string) {
    return action(() => Utils.openPath(path)) ? "" : "Could not open the file.";
  },
  async openExternal(url: string) {
    if (!action(() => Utils.openExternal(url))) throw new Error("Could not open the link.");
  },
  showItemInFolder(path: string) {
    action(() => Utils.showItemInFolder(path));
  },
};
const app = Object.assign(new EventEmitter(), {
  name: "Loom Electrobun Chrome",
  isPackaged: true,
  isReady: () => true,
  whenReady: () => Promise.resolve(),
  getAppMetrics: () => [
    {
      pid: process.pid,
      type: "Bun host",
      memory: {
        workingSetSize: process.memoryUsage.rss() / 1024,
        peakWorkingSetSize: process.resourceUsage().maxRSS,
      },
    },
  ],
  getVersion: () => manifest.version,
  getAppPath: () => files,
  getPath(name: string) {
    switch (name) {
      case "appData":
        return dirname(dataDir);
      case "userData":
        return dataDir;
      case "temp":
        return tmpdir();
      case "exe":
        return resolve("launcher");
      default:
        throw new Error("Unknown app path: " + name);
    }
  },
  requestSingleInstanceLock: () => true,
  setName() {},
  commandLine: { appendSwitch() {} },
  quit() {
    Utils.quit();
  },
  exit(code: number) {
    gateway.close();
    media.close();
    process.exit(code);
  },
});
Electrobun.events.on("reopen", () => {
  if (!background) app.emit("activate");
});
Electrobun.events.on("before-quit", (event) => {
  let canceled = false;
  app.emit("before-quit", {
    preventDefault() {
      canceled = true;
    },
  });
  if (canceled) {
    event.response = { allow: false };
    return;
  }
  app.emit("will-quit");
  gateway.close();
  media.close();
});
const methods = {
  handle(channel: string, handler: (...args: unknown[]) => unknown) {
    if (handlers.has(channel)) throw new Error("Duplicate desktop command: " + channel);
    handlers.set(channel, handler);
  },
};
const dialog = {
  async showOpenDialog(...args: unknown[]) {
    const options = args.at(-1) as Electron.OpenDialogOptions;
    const paths = await action(() =>
      Utils.openFileDialog({
        canChooseFiles:
          !options.properties?.includes("openDirectory") || options.properties.includes("openFile"),
        canChooseDirectory: options.properties?.includes("openDirectory"),
        allowsMultipleSelection: options.properties?.includes("multiSelections"),
        ...(options.defaultPath ? { startingFolder: options.defaultPath } : {}),
        allowedFileTypes:
          options.filters?.flatMap((filter) => filter.extensions).join(",") || "*",
      }),
    );
    return { canceled: paths.length === 0, filePaths: paths };
  },
  async showSaveDialog(...args: unknown[]) {
    const { defaultPath = "Untitled", title = "Save file" } = args.at(-1) as Electron.SaveDialogOptions;
    return action(async () => {
      const script =
        'on run argv\ntry\nreturn POSIX path of (choose file name with prompt (item 1 of argv) default name (item 2 of argv))\non error number -128\nreturn ""\nend try\nend run';
      const child = Bun.spawn(
        ["/usr/bin/osascript", "-e", script, title, defaultPath.split("/").pop() || "Untitled"],
        { stdout: "pipe", stderr: "pipe" },
      );
      const path = (await new Response(child.stdout).text()).trimEnd();
      if (await child.exited) throw new Error("The save dialog could not open.");
      return { canceled: !path, filePath: path || undefined };
    });
  },
  showMessageBox(...args: unknown[]) {
    return action(() => Utils.showMessageBox(args.at(-1) as Parameters<typeof Utils.showMessageBox>[0]));
  },
  showErrorBox(title: string, message: string) {
    console.error(title, message);
    if (!background) void Utils.showMessageBox({ title, message, type: "error" });
  },
};
const windowManager = {
  getMainWindow: () => window,
  getRendererAppOrigin: () => gateway.origin,
  getRendererDevServerUrl: () => undefined,
  packagedRendererRoot: () => join(files, "renderer/main_window"),
  getWindowIconPath: () => join(resources, "icon.png"),
  getTrayIconPath: () => join(resources, "trayIcon.png"),
  isRendererAppUrl: (value: string) => {
    try {
      return new URL(value).origin === gateway.origin;
    } catch {
      return false;
    }
  },
  isAllowedEmbeddedFrameUrl: () => false,
  getMainWindowIpcIdentity: () =>
    window && { webContentsId: window.webContents.id, expectedAppUrl: gateway.origin },
  createWindow() {
    if (window && !window.isDestroyed()) {
      if (!background) window.show();
      return;
    }
    window = new LoomWindow(gateway, background);
    if (background && process.env.LOOM_ELECTROBUN_DATA) {
      observeTestWindow(window, gateway.launchUrl, dataDir, handlers.keys(), (key, receive) => {
        handlers.set(key, (_event, value) => {
          receive(value);
          handlers.delete(key);
        });
        window!.once("closed", () => handlers.delete(key));
      });
    }
    app.emit("browser-window-created", {}, window);
    window.on("closed", () => {
      gateway.revokeWindow();
      window = null;
      app.emit("window-all-closed");
    });
  },
};
const { powerMonitor, powerSaveBlocker } = createPowerServices();
const nativeSession = {
  webRequest: { onHeadersReceived() {}, onBeforeSendHeaders() {} },
  clearCache: async () => Session.defaultSession.clearStorageData(["cache"]),
};
const protocol = {
  registerSchemesAsPrivileged() {},
  handle(scheme: string, fn: (request: Request) => Promise<Response>) {
    protocolHandlers.set(scheme, fn);
  },
};
const display = (d: ReturnType<typeof Screen.getPrimaryDisplay>) => ({
  ...d,
  size: { width: d.bounds.width, height: d.bounds.height },
});
const platform = {
  nativeImage,
  app,
  ipcMain: methods,
  dialog,
  shell,
  protocol,
  powerMonitor,
  powerSaveBlocker,
  utilityProcess: {
    fork(script: string) {
      if (script !== join(files, "build/torrent-worker.mjs"))
        throw new Error("Unknown Loom worker.");
      const child = fork(join(files, "build/torrent-child.mjs"), [], {
        execPath: resolve("bun"),
        execArgv: [],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      return Object.assign(child, { postMessage: (message: Serializable) => child.send(message) });
    },
  },
  BrowserWindow: Object.assign(LoomWindow, {
    getAllWindows: () => (window && !window.isDestroyed() ? [window] : []),
    fromWebContents: (sender: unknown) => (sender === window?.webContents ? window : null),
  }),
  safeStorage: { isEncryptionAvailable: () => false },
  session: { defaultSession: nativeSession },
  net: {
    fetch: (url: string, opts: RequestInit = {}) =>
      url.startsWith("file:")
        ? Promise.resolve(new Response(Bun.file(fileURLToPath(url))))
        : fetch(url, opts),
  },
  clipboard: { writeText: (text: string) => action(() => Utils.clipboardWriteText(text)) },
  screen: Object.assign(new EventEmitter(), {
    getPrimaryDisplay: () => display(Screen.getPrimaryDisplay()),
    getDisplayMatching(rect: { x: number; y: number; width: number; height: number }) {
      const cx = rect.x + rect.width / 2,
        cy = rect.y + rect.height / 2;
      const match = Screen.getAllDisplays().find(
        ({ bounds: b }) => cx >= b.x && cx < b.x + b.width && cy >= b.y && cy < b.y + b.height,
      );
      return display(match || Screen.getPrimaryDisplay());
    },
  }),
};
let tray: Tray | undefined;
const trayPort = {
  isServerTrayMenuWindow: () => false,
  createServerTray(options: { iconPath: string; iconIsTemplate: boolean; onOpen(): void; onOpenWeb(): void; onOpenAdmin(): void; onQuit(): void }) {
    if (background) return null;
    tray = new Tray({ image: options.iconPath, template: options.iconIsTemplate });
    const actions = new Map([
      ["open", options.onOpen],
      ["web", options.onOpenWeb],
      ["admin", options.onOpenAdmin],
      ["quit", options.onQuit],
    ]);
    tray.setMenu([
      { type: "normal", label: "Open Loom", action: "open" },
      { type: "normal", label: "Open web player", action: "web" },
      { type: "normal", label: "Open server settings", action: "admin" },
      { type: "separator" },
      { type: "normal", label: "Quit Loom", action: "quit" },
    ]);
    tray.on("tray-clicked", (event) => actions.get((event as {data: {action: string}}).data?.action)?.());
    return tray;
  },
  destroyServerTray() {
    tray?.remove();
    tray = undefined;
  },
};
const getUpdateState = () => ({
  status: "disabled",
  supported: false,
  currentVersion: manifest.version,
  platform: process.platform,
  arch: process.arch,
  message: "This local Electrobun build has no update feed.",
});
const updates = {
  initAutoUpdater() {},
  getUpdateState,
  checkForUpdates: async () => getUpdateState(),
  isUpdateInstalling: () => false,
  stopUpdateCheckTimer() {},
  clearUpdateQuitFallback() {},
  startUpdateAdapter() {},
  installDownloadedUpdate() {
    throw new Error("No Electrobun update feed is configured.");
  },
  buildUpdateMenu() {
    if (background) return;
    ApplicationMenu.setApplicationMenu([
      {
        label: "Loom",
        submenu: [
          { label: "Settings…", accelerator: "Cmd+,", action: "settings" },
          { type: "separator" },
          { label: "Quit Loom", accelerator: "Cmd+Q", action: "quit" },
        ],
      },
      {
        label: "Edit",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
        ],
      },
    ]);
    ApplicationMenu.on("application-menu-clicked", (raw) => {
      const event = raw as {data: {action: string}};
      if (event.data.action === "quit") app.quit();
      if (event.data.action === "settings") {
        windowManager.createWindow();
        window!.webContents.executeJavaScript("location.hash='/settings'");
      }
    });
  },
};
Object.defineProperty(globalThis, Symbol.for("loom.electrobun"), {
  value: {
    platform,
    updates,
    windowManager,
    setup: setupWindows(resources, dataDir, background),
    tray: trayPort,
    origin: gateway.origin,
  },
});
process.on("SIGTERM", () => app.quit());
require("./backend.cjs");
