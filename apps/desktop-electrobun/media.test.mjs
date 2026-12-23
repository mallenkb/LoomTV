import assert from "node:assert/strict";
import test from "node:test";
import { startMediaGateway } from "./src/media.ts";

test("media gateway forwards ranges and restricts responses to the renderer", async (t) => {
  const renderer = "http://127.0.0.1:1234";
  let handle;
  const initial = globalThis.Bun;
  t.after(() => {
    if (initial === undefined) delete globalThis.Bun;
    else globalThis.Bun = initial;
  });
  globalThis.Bun = {
    serve(options) {
      handle = options.fetch;
      return { url: new URL("http://127.0.0.1:4321"), stop() {} };
    },
  };
  let requests = 0;
  const gateway = startMediaGateway(() => renderer, async (request) => {
    requests++;
    assert.equal(request.url, "loomtv://photos/cover.jpg");
    assert.equal(request.headers.get("range"), "bytes=0-2");
    return new Response("abc", { status: 206, headers: { "set-cookie": "x=y" } });
  });
  const read = (origin) => handle(new Request(gateway.base + "/photos/cover.jpg", {
    headers: { host: new URL(gateway.origin).host, origin, range: "bytes=0-2" },
  }));
  assert.equal((await read("https://example.org")).status, 403);
  assert.equal(requests, 0);
  const response = await read(renderer);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("access-control-allow-origin"), renderer);
  assert.equal(response.headers.has("set-cookie"), false);
  assert.equal(await response.text(), "abc");
  gateway.close();
});
