// pnpm installs only a launcher. Hutch supplies the full SDK during a Mac build.
// Keep this subset for workspace checks on hosts without the Mac devkit.
import type { Pointer } from "bun:ffi";
type Frame = { x: number; y: number; width: number; height: number };
type MenuEvent = { data: { action: string } };
declare const Electrobun: { events: { on(name: string, listener: (event: { response?: { allow: boolean } }) => void): void } };
export default Electrobun;
export declare class BrowserWindow {
  constructor(options: Record<string, unknown>);
  ptr: Pointer;
  webviewId: number;
  webview: { executeJavascript(code: string): void; on(name: string, listener: () => void): void };
  on(name: string, listener: () => void): void;
  getFrame(): Frame;
  isFullScreen(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  isMaximized(): boolean;
  show(): void;
  hide(): void;
  focus(): void;
  unminimize(): void;
  close(): void;
  setFullScreen(value: boolean): void;
  setAlwaysOnTop(value: boolean): void;
  setFrame(x: number, y: number, width: number, height: number): void;
}
export declare class Tray {
  constructor(options: {image: string; template: boolean});
  setMenu(items: object[]): void;
  on(name: string, listener: (event: MenuEvent) => void): void;
  remove(): void;
}
export declare const ApplicationMenu: {
  setApplicationMenu(items: object[]): void;
  on(name: string, listener: (event: MenuEvent) => void): void;
};
export declare const Screen: {
  getPrimaryDisplay(): { bounds: Frame };
  getAllDisplays(): { bounds: Frame }[];
};
export declare const Session: {defaultSession: {clearStorageData(types: string[]): Promise<void>}};
export declare const Utils: {
  openPath(path: string): boolean;
  openExternal(url: string): boolean;
  showItemInFolder(path: string): void;
  quit(): void;
  openFileDialog(options: object): Promise<string[]>;
  showMessageBox(options: object): unknown;
  clipboardWriteText(text: string): void;
};
