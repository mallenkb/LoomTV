import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LoomWindow } from "./window";

// Only installed by the explicit background test launcher in its private profile.
export function observeTestWindow(
  window: LoomWindow,
  url: string,
  profile: string,
  channels: Iterable<string>,
  report: (key: string, receive: (value: unknown) => void) => void,
) {
  const key = "qa:" + randomBytes(24).toString("hex");
  const file = join(profile, "native-render.json");
  rmSync(file, { force: true });
  writeFileSync(
    join(profile, "test-window.json"),
    JSON.stringify({ url, hidden: !window.native.isVisible(), pid: process.pid }),
    { mode: 0o600 },
  );
  report(key, (render) => {
    const commands = Array.from(channels).filter((channel) => channel !== key).sort();
    writeFileSync(file, JSON.stringify({ render, commands }), { mode: 0o600 });
  });
  const inspect = `(async () => {
    for (let attempt = 0; attempt < 160; attempt++) {
      const text = document.body?.innerText.trim() || "";
      if (window.desktopApi && text.length > 20 && !text.startsWith("Preparing your library")) {
        await fetch("/_loom/invoke",{method:"POST",headers:{"Content-Type":"application/json",authorization:"Bearer "+sessionStorage.getItem("loom.window")},
          body:JSON.stringify({channel:${JSON.stringify(key)},args:[{title:document.title,heading:text.slice(0,100),buttons:document.querySelectorAll("button").length}]})});
        return;
      }
      await new Promise(resolve=>setTimeout(resolve,175));
    }
  })()`;
  window.native.webview.on("dom-ready", () => window.native.webview.executeJavascript(inspect));
  // A cached document may be ready before the view forwards the first event.
  const retry = setTimeout(() => {
    if (!window.isDestroyed()) window.native.webview.executeJavascript(inspect);
  }, 1500);
  window.once("closed", () => clearTimeout(retry));
}
