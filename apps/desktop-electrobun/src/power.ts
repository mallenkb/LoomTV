import { cocoa } from "./native";
import { EventEmitter } from "node:events";
import { dlopen, FFIType } from "bun:ffi";
import { spawn, type ChildProcess } from "node:child_process";

export function createPowerServices() {
  const graphics = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", {
    CGEventSourceSecondsSinceLastEventType: {
      args: [FFIType.i32, FFIType.u32],
      returns: FFIType.f64,
    },
  });
  const idle = () =>
    Math.floor(graphics.symbols.CGEventSourceSecondsSinceLastEventType(1, 0xffffffff));
  const monitor = Object.assign(new EventEmitter(), {
    getSystemIdleTime: idle,
    getSystemIdleState: (threshold: number) => (idle() >= threshold ? "idle" : "active"),
    isOnBatteryPower: () =>
      /Battery Power/.test(Bun.spawnSync(["/usr/bin/pmset", "-g", "batt"]).stdout.toString()),
  });
  const events = [
    "suspend",
    "resume",
    "user-did-resign-active",
    "user-did-become-active",
    "lock-screen",
    "unlock-screen",
  ];
  cocoa.loomPowerObserve();
  const poll = setInterval(() => {
    const pending = cocoa.loomPowerDrain();
    if (pending)
      events.forEach((name, bit) => {
        if (pending & (1 << bit)) monitor.emit(name);
      });
  }, 1000);
  poll.unref();
  let nextId = 0;
  const assertions = new Map<number, ChildProcess>();
  const blocker = {
    start(type: string) {
      const id = ++nextId;
      const child = spawn(
        "/usr/bin/caffeinate",
        [type === "prevent-display-sleep" ? "-d" : "-i", "-w", String(process.pid)],
        { stdio: "ignore" },
      );
      assertions.set(id, child);
      child.once("exit", () => assertions.delete(id));
      return id;
    },
    stop(id: number) {
      assertions.get(id)?.kill();
      assertions.delete(id);
    },
    isStarted: (id: number) => assertions.has(id),
  };
  return { powerMonitor: monitor, powerSaveBlocker: blocker };
}
