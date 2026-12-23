import { createHash } from "node:crypto";
import { chmodSync, openSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dlopen, FFIType as t } from "bun:ffi";

// The process lock is released by the kernel on exit, including after a crash.
export function ownInstance(dataDir: string, hidden: boolean, present: () => void) {
  const system = dlopen("/usr/lib/libSystem.B.dylib", {
    flock: { args: [t.i32, t.i32], returns: t.i32 },
  });
  const lock = openSync(join(dataDir, "app.lock"), "a", 0o600);
  const id = createHash("sha256").update(dataDir).digest("hex").slice(0, 16);
  const address = join(tmpdir(), "loom-" + id + ".sock");
  if (system.symbols.flock(lock, 2 | 4) !== 0) {
    if (hidden) process.exit(0);
    const client = createConnection(address, () => client.end());
    client.on("error", () => process.exit(0));
    client.on("close", () => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
    return false;
  }
  rmSync(address, { force: true });
  const server = createServer((socket) => {
    socket.end();
    if (!hidden) present();
  });
  server.listen(address, () => chmodSync(address, 0o600));
  process.once("exit", () => {
    server.close();
    rmSync(address, { force: true });
  });
  return true;
}
