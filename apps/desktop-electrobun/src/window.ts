import { EventEmitter } from "node:events";
import { cocoa, playbackView } from "./native";
import { BrowserWindow as NativeWindow } from "electrobun/main";
import type { startGateway } from "./gateway";

type Gateway = ReturnType<typeof startGateway>;
export class LoomWindow extends EventEmitter {
  native: NativeWindow;
  destroyed = false;
  minimum: [number, number] = [1180, 768];
  webContents: EventEmitter & Record<string, any>;
  constructor(
    private gateway: Gateway,
    hidden: boolean,
  ) {
    super();
    this.native = new NativeWindow({
      title: "Loom Electrobun",
      url: gateway.launchUrl,
      frame: { width: 1280, height: 800 },
      renderer: "native",
      transparent: true,
      titleBarStyle: "hiddenInset",
      spellCheck: false,
      trafficLightOffset: { x: 16, y: 16 },
      sandbox: true,
      allowedProtocols: { views: false, appData: false },
      hidden,
      activate: !hidden,
      navigationRules: JSON.stringify(["^*", gateway.origin + "/*"]),
    });
    this.setMinimumSize(...this.minimum);
    // The web view can attach after the window, so retry once the page loads.
    let fullFrameRate = cocoa.loomWindowFullFrameRate(this.native.ptr!);
    this.native.webview.on("dom-ready", () => {
      if (fullFrameRate || this.destroyed) return;
      fullFrameRate = cocoa.loomWindowFullFrameRate(this.native.ptr!);
      if (!fullFrameRate) console.warn("[window] WebKit kept its 60 fps rendering preference.");
    });
    const frame = { frameTreeNodeId: this.native.webviewId, url: gateway.origin + "/" };
    this.webContents = Object.assign(new EventEmitter(), {
      id: this.native.webviewId,
      mainFrame: frame,
      isDestroyed: () => this.destroyed,
      send: (channel: string, ...args: unknown[]) => gateway.emit(channel, args),
      executeJavaScript: async (js: string) => {
        this.native.webview.executeJavascript(js);
      },
      getURL: () => frame.url,
    });
    this.native.on("close", () => {
      this.destroyed = true;
      this.webContents.emit("destroyed");
      this.emit("closed");
    });
    for (const name of ["move", "resize", "focus", "blur"])
      this.native.on(name, () => this.emit(name));
  }
  getBounds() {
    return this.native.getFrame();
  }
  getNormalBounds() {
    return this.getBounds();
  }
  getContentBounds() {
    return this.getBounds();
  }
  isDestroyed() {
    return this.destroyed;
  }
  isFullScreen() {
    return this.native.isFullScreen();
  }
  isSimpleFullScreen() {
    return this.isFullScreen();
  }
  isVisible() {
    return this.native.isVisible();
  }
  isMinimized() {
    return this.native.isMinimized();
  }
  isMaximized() {
    return this.native.isMaximized();
  }
  show() {
    this.native.show();
  }
  hide() {
    this.native.hide();
  }
  focus() {
    this.native.focus();
  }
  restore() {
    this.native.unminimize();
  }
  setFullScreen(value: boolean) {
    this.native.setFullScreen(value);
  }
  setAlwaysOnTop(value: boolean) {
    this.native.setAlwaysOnTop(value);
  }
  setBounds(rect: { x: number; y: number; width: number; height: number }) {
    this.native.setFrame(rect.x, rect.y, rect.width, rect.height);
  }
  destroy() {
    this.native.close();
  }
  getContentSize() {
    const { width, height } = this.getContentBounds();
    return [width, height];
  }
  getMinimumSize() {
    return this.minimum;
  }
  setMinimumSize(w: number, h: number) {
    this.minimum = [w, h];
    cocoa.loomWindowMinimum(this.native.ptr!, w, h);
  }
  setAspectRatio(ratio: number) {
    cocoa.loomWindowAspect(this.native.ptr!, ratio);
  }
  setWindowButtonVisibility(show: boolean) {
    cocoa.loomWindowButtons(this.native.ptr!, show);
  }
  createLoomPlaybackView() {
    return playbackView(this.native.ptr!);
  }
}
