import { EventEmitter } from "node:events";
const parent = new EventEmitter();
process.on("message", (data) => parent.emit("message", { data }));
parent.postMessage = (data) => process.send(data);
process.parentPort = parent;
await import("./torrent-worker.mjs");
