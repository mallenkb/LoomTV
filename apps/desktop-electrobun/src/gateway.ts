import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function startGateway(
  root: string,
  dataDir: string,
  media: { base: string; origin: string },
  invoke: (channel: string, args: unknown[]) => Promise<unknown>,
) {
  let capability = randomBytes(32).toString("base64url");
  const connections = new Set<Bun.ServerWebSocket<{ capability: string }>>();
  const headers = {
    "Content-Security-Policy": "frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "Cross-Origin-Resource-Policy": "same-origin",
  };
  let origin: string;
  const document = readFileSync(join(root, "index.html"), "utf8");
  let html: string;
  const assets = new Set(readdirSync(join(root, "assets")));
  const portFile = join(dataDir, "renderer-port");
  const saved = existsSync(portFile) ? Number(readFileSync(portFile, "utf8")) : 0;
  const serve = (port: number) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port,
      maxRequestBodySize: 8 * 1024 * 1024,
      idleTimeout: 0,
      websocket: {
        data: {} as { capability: string },
        idleTimeout: 0,
        backpressureLimit: 1024 * 1024,
        closeOnBackpressureLimit: true,
        maxPayloadLength: 1024,
        open(socket) {
          if (socket.data.capability !== capability) {
            socket.close(1000, "Window closed");
            return;
          }
          connections.add(socket);
        },
        close(socket) {
          connections.delete(socket);
        },
        message(socket) {
          socket.close(1008, "Receive-only channel");
        },
      },
      async fetch(request, server) {
        const url = new URL(request.url);
        const deny = () => new Response(null, { status: 403, headers });
        if (url.origin !== origin || request.headers.get("host") !== new URL(origin).host)
          return deny();
        if (url.pathname === "/_loom/events") {
          const protocols = request.headers
            .get("sec-websocket-protocol")
            ?.split(",")
            .map((s) => s.trim());
          if (
            request.method !== "GET" ||
            request.headers.get("origin") !== origin ||
            protocols?.length !== 2 ||
            protocols[0] !== "loom-events" ||
            protocols[1] !== capability
          )
            return deny();
          if (
            server.upgrade(request, {
              data: { capability },
              headers: { "Sec-WebSocket-Protocol": "loom-events" },
            })
          )
            return;
          return deny();
        }
        if (url.pathname === "/_loom/invoke") {
          if (
            request.method !== "POST" ||
            request.headers.get("origin") !== origin ||
            request.headers.get("authorization") !== "Bearer " + capability
          )
            return deny();
          if (request.headers.get("content-type") !== "application/json") return deny();
          try {
            const { channel, args, missing = [] } = await request.json();
            if (typeof channel !== "string" || !Array.isArray(args)) return deny();
            if (
              !Array.isArray(missing) ||
              !missing.every(
                (index) =>
                  Number.isInteger(index) &&
                  index >= 0 &&
                  index < args.length &&
                  args[index] === null,
              )
            )
              return deny();
            for (const index of missing) args[index] = undefined;
            const value = await invoke(channel, args);
            return Response.json({ value }, { headers });
          } catch (error) {
            return Response.json(
              { error: error instanceof Error ? error.message : "Desktop request failed" },
              { status: 400, headers },
            );
          }
        }
        if (request.method !== "GET" && request.method !== "HEAD") return deny();
        const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
        if (name !== "index.html" && !/^assets\/[\w.-]+$/.test(name))
          return new Response(null, { status: 404, headers });
        if (name === "index.html")
          return new Response(request.method === "HEAD" ? null : html, {
            headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
          });
        const filename = name.slice("assets/".length);
        if (!assets.has(filename) || filename.endsWith(".gz"))
          return new Response(null, { status: 404, headers });
        const hasGzip = assets.has(filename + ".gz");
        const gzip =
          hasGzip &&
          (request.headers.get("accept-encoding") ?? "").split(",").some((entry) => {
            const [coding, quality] = entry
              .trim()
              .toLowerCase()
              .split(/\s*;\s*q=/);
            return coding === "gzip" && (quality === undefined || Number(quality) > 0);
          });
        const file = Bun.file(join(root, name));
        const body = gzip ? Bun.file(join(root, name + ".gz")) : file;
        return new Response(request.method === "HEAD" ? null : body, {
          headers: {
            ...headers,
            "Cache-Control": /-[\w-]{8,}\.[\w]+$/.test(name)
              ? "private, max-age=31536000, immutable"
              : "no-cache",
            "Content-Type": file.type,
            ...(hasGzip ? { Vary: "Accept-Encoding" } : {}),
            ...(gzip ? { "Content-Encoding": "gzip" } : {}),
          },
        });
      },
    });
  let server;
  try {
    server = serve(Number.isInteger(saved) && saved >= 1024 && saved <= 65535 ? saved : 0);
  } catch (error) {
    if (!saved || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    server = serve(0);
  }
  origin = "http://127.0.0.1:" + server.port;
  html = document
    .replace("frame-src 'self'", "frame-src 'self' " + media.origin)
    .replace("connect-src 'self'", "connect-src 'self' ws://127.0.0.1:" + server.port);
  writeFileSync(portFile, String(server.port), { mode: 0o600 });
  return {
    origin,
    get launchUrl() {
      return (
        origin + "/#" + new URLSearchParams({ _loom: capability, media: media.base }).toString()
      );
    },
    revokeWindow() {
      capability = randomBytes(32).toString("base64url");
      for (const connection of connections) connection.close(1000, "Window closed");
      connections.clear();
    },
    emit(channel: string, args: unknown[]) {
      if (!connections.size) return;
      const message = JSON.stringify({ channel, args });
      for (const connection of connections) connection.send(message);
    },
    close() {
      for (const connection of connections) connection.close(1000, "Window closed");
      connections.clear();
      server.stop(true);
    },
  };
}
