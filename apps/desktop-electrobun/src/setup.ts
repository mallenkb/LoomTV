import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BrowserWindow } from "electrobun/main";

export function setupWindows(resources: string, dataDir: string, hidden: boolean) {
  let origin = "",
    desktopSecret = "";
  let active: { window: BrowserWindow; server: Bun.Server<undefined> } | null = null;
  function close() {
    const current = active;
    active = null;
    if (current) {
      current.server.stop(true);
      current.window.close();
    }
  }
  return {
    configureCanonicalWindow(value: string) {
      const target = new URL(value);
      if (target.protocol !== "https:" || target.hostname !== "127.0.0.1")
        throw new Error("Unexpected local setup address.");
      origin = target.origin;
    },
    configureDesktopSetupChannel(value: string) {
      desktopSecret = value;
    },
    closeCanonicalSetupWindow: close,
    openCanonicalSetupWindow(complete: () => void) {
      if (active) {
        if (!hidden) active.window.show();
        return;
      }
      if (!origin || !desktopSecret) throw new Error("Server setup is unavailable.");
      const ticket = randomBytes(32).toString("base64url");
      const ca = JSON.parse(
        readFileSync(join(dataDir, "lan-tls-identity.json"), "utf8"),
      ).certificatePem;
      const script = `(() => {
        const key = location.hash.slice(1) || sessionStorage.getItem('setup-window');
        sessionStorage.setItem('setup-window',key); history.replaceState(null,'',location.pathname+location.search);
        const original = window.fetch.bind(window);
        window.fetch = (input, init={}) => {
          const url = new URL(typeof input==='string'?input:input.url,location.href);
          if (url.origin!==location.origin || !url.pathname.startsWith('/api/v1/setup/')) return original(input,init);
          const headers = new Headers(init.headers); headers.set('x-loom-window', key);
          return original(input,{...init,headers});
        };
      })();`;
      const html = readFileSync(join(resources, "setup.html"), "utf8").replace(
        "<head>",
        "<head><script>" + script + "</script>",
      );
      const hashes = (tag: string) =>
        Array.from(
          html.matchAll(new RegExp("<" + tag + "[^>]*>([\\s\\S]*?)</" + tag + ">", "gi")),
          (m) => "'sha256-" + createHash("sha256").update(m[1]).digest("base64") + "'",
        ).join(" ");
      const headers = {
        "Content-Security-Policy":
          "default-src 'none'; script-src " +
          hashes("script") +
          "; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      };
      let finished = false;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        maxRequestBodySize: 1024 * 1024,
        async fetch(req) {
          const url = new URL(req.url);
          if (url.origin !== server.url.origin || req.headers.get("host") !== server.url.host)
            return new Response(null, { status: 403 });
          if (url.pathname === "/setup" && req.method === "GET")
            return new Response(html, {
              headers: { ...headers, "content-type": "text/html;charset=utf-8" },
            });
          if (url.pathname === "/admin/lucide-icons.svg" && req.method === "GET")
            return new Response(Bun.file(join(resources, "lucide-icons.svg")), {
              headers: { ...headers, "content-type": "image/svg+xml" },
            });
          if (
            !["GET", "POST"].includes(req.method) ||
            !/^\/api\/v1\/setup\/[a-z/]+$/.test(url.pathname) ||
            req.headers.get("x-loom-window") !== ticket ||
            (req.method === "POST" && req.headers.get("origin") !== url.origin)
          )
            return new Response(null, { status: 403 });
          const upstream = new Headers({
            "x-loomtv-desktop-setup": desktopSecret,
            origin: origin,
            "content-type": "application/json",
          });
          const auth = req.headers.get("authorization");
          if (auth) upstream.set("authorization", auth);
          const res = await fetch(origin + url.pathname + url.search, {
            method: req.method,
            headers: upstream,
            body: req.method === "GET" ? undefined : await req.text(),
            redirect: "error",
            tls: { ca, serverName: "localhost", rejectUnauthorized: true },
            signal: AbortSignal.timeout(30_000),
          });
          const body = await res.text();
          if (
            !finished &&
            res.ok &&
            (url.pathname.endsWith("/complete") ||
              (url.pathname.endsWith("/state") && JSON.parse(body).required === false))
          ) {
            finished = true;
            setTimeout(() => {
              close();
              complete();
            }, 100);
          }
          return new Response(body, {
            status: res.status,
            headers: { ...headers, "content-type": "application/json" },
          });
        },
      });
      const window = new BrowserWindow({
        title: "Set up Loom",
        url: server.url.origin + "/setup#" + ticket,
        sandbox: true,
        hidden,
        activate: !hidden,
        frame: { width: 1180, height: 800 },
        allowedProtocols: { views: false, appData: false },
        navigationRules: JSON.stringify(["^*", server.url.origin + "/setup*"]),
      });
      active = { window, server };
      window.on("close", () => {
        if (active?.window === window) {
          active = null;
          server.stop(true);
        }
      });
    },
  };
}
