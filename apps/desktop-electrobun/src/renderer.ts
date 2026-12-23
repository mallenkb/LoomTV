import { createDesktopBridge } from "../../desktop/src/shared/createDesktopBridge";
const fragment = new URLSearchParams(location.hash.slice(1));
const launch = fragment.get("_loom");
if (launch) {
  sessionStorage.setItem("loom.window", launch);
  if (fragment.has("media")) sessionStorage.setItem("loom.media", fragment.get("media")!);
  history.replaceState(null, "", location.pathname + location.search);
}
const key = sessionStorage.getItem("loom.window");
if (key && window === window.top) {
  document.documentElement.dataset.loomRenderer = "webkit";
  const media = sessionStorage.getItem("loom.media");
  const mediaUrl = (url: string) =>
    media && /^(?:plexserver|loomtv):\/\/(?:photos|media-libraries|remote)\//.test(url)
      ? url.replace(/^[^:]+:\/\//, media + "/")
      : url;
  Object.defineProperty(window, "loomRemoteMediaUrl", {
    value: (route: string) => mediaUrl("loomtv://remote" + route),
  });
  document.addEventListener(
    "DOMContentLoaded",
    () => {
      document.body.classList.add("platform-darwin");
      document.documentElement.style.setProperty("--loom-screen-height", screen.height + "px");
    },
    { once: true },
  );
  const headers = { Authorization: "Bearer " + key, "Content-Type": "application/json" };
  type Listener = (event: unknown, ...args: unknown[]) => void;
  const listeners = new Map<string, Set<Listener>>();
  const api = createDesktopBridge({
    async invoke(channel, ...args) {
      const response = await fetch("/_loom/invoke", {
        method: "POST",
        headers,
        body: JSON.stringify({
          channel,
          args,
          missing: args.flatMap((value, index) => (value === undefined ? [index] : [])),
        }),
      });
      const result = /^(?:photos|media-libraries):/.test(channel)
        ? JSON.parse(await response.text(), (_name, value) =>
            typeof value === "string" ? mediaUrl(value) : value,
          )
        : await response.json();
      if (!response.ok) throw new Error(result.error ?? "Loom desktop command failed.");
      return result.value;
    },
    on(channel, listener) {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel)!.add(listener);
    },
    removeListener(channel, listener) {
      listeners.get(channel)?.delete(listener);
    },
  });
  Object.defineProperty(window, "desktopApi", { value: api });
  let socket: WebSocket | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 250;
  function connectEvents() {
    const current = new WebSocket("ws://" + location.host + "/_loom/events", ["loom-events", key!]);
    socket = current;
    current.onopen = () => {
      retryDelay = 250;
    };
    current.onmessage = (event: MessageEvent<string>) => {
      const { channel, args } = JSON.parse(event.data);
      for (const listener of listeners.get(channel) ?? []) listener(undefined, ...args);
    };
    current.onclose = (event) => {
      if (socket !== current || event.code === 1000) return;
      reconnect = setTimeout(connectEvents, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 5000);
    };
  }
  window.addEventListener("pagehide", () => {
    clearTimeout(reconnect);
    const current = socket;
    socket = undefined;
    current?.close();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && !socket) connectEvents();
  });
  connectEvents();
}
