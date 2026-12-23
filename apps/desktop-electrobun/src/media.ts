import { randomBytes } from "node:crypto";

type FetchResource = (request: Request) => Promise<Response>;
// A separate origin serves authenticated media. A document loaded there has no desktop bridge.
export function startMediaGateway(rendererOrigin: () => string, resource: FetchResource) {
  const ticket = randomBytes(32).toString("base64url");
  const namespaces = new Set(["remote", "photos", "media-libraries"]);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (
        url.origin !== server.url.origin ||
        request.headers.get("host") !== server.url.host ||
        !["HEAD", "GET"].includes(request.method)
      )
        return new Response(null, { status: 403 });
      const [, token, host, ...parts] = url.pathname.split("/");
      if (token !== ticket || !namespaces.has(host)) return new Response(null, { status: 403 });
      const origin = request.headers.get("origin");
      if (origin && origin !== rendererOrigin()) return new Response(null, { status: 403 });
      const headers = new Headers();
      const range = request.headers.get("range");
      if (range) headers.set("range", range);
      const response = await resource(
        new Request("loomtv://" + host + "/" + parts.join("/") + url.search, {
          method: request.method,
          headers,
          signal: request.signal,
        }),
      );
      const out = new Headers(response.headers);
      out.set("access-control-allow-origin", rendererOrigin());
      out.set("referrer-policy", "no-referrer");
      out.set("content-security-policy", "sandbox; frame-ancestors " + rendererOrigin());
      out.set("x-content-type-options", "nosniff");
      out.set("cache-control", "private, no-store");
      out.delete("set-cookie");
      if (request.method === "HEAD") await response.body?.cancel();
      return new Response(request.method === "HEAD" ? null : response.body, {
        status: response.status,
        headers: out,
      });
    },
  });
  return {
    origin: server.url.origin,
    base: server.url.origin + "/" + ticket,
    close() {
      server.stop(true);
    },
  };
}
