import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { thinMacUniversalBinaries } from "../../desktop/scripts/ensure-update-config.cjs";
import { stageMediaResources } from "./media-resources";
import { fileURLToPath } from "node:url";

const base = fileURLToPath(new URL("../", import.meta.url));
process.chdir(base);
const desktop = resolve("../desktop");
const stage = resolve(".stage");

function run(cmd: string[], cwd = base) {
  const result = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error("Command failed: " + cmd.join(" "));
}
const resources = process.env.LOOM_ELECTROBUN_MEDIA_RESOURCES;
if (process.platform !== "darwin")
  throw new Error("The native window and playback host currently support macOS.");
rmSync(join(desktop, ".vite/renderer/main_window"), { recursive: true, force: true });
run(["corepack", "pnpm", "run", "build:renderer"], desktop);
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
const renderer = join(stage, "renderer/main_window");
cpSync(join(desktop, ".vite/renderer/main_window"), renderer, { recursive: true });
const browser = await Bun.build({
  entrypoints: ["src/renderer.ts"],
  target: "browser",
  format: "iife",
  minify: true,
});
if (!browser.success) throw new AggregateError(browser.logs);
const bridge = await browser.outputs[0].arrayBuffer();
const hash = createHash("sha256").update(new Uint8Array(bridge)).digest("hex").slice(0, 16);
const bridgePath = "assets/desktop-bridge-" + hash + ".js";
await Bun.write(join(renderer, bridgePath), bridge);
const html = join(renderer, "index.html");
const document = readFileSync(html, "utf8");
if (!document.includes('<script type="module"')) throw new Error("Missing renderer entry point.");
writeFileSync(
  html,
  document.replace(
    '<script type="module"',
    '<script defer src="/' + bridgePath + '"></script><script type="module"',
  ),
);
const assetDir = join(renderer, "assets");
for (const file of readdirSync(assetDir)) {
  if (!/\.(css|js)$/.test(file)) continue;
  const path = join(assetDir, file);
  const bytes = readFileSync(path);
  if (bytes.length >= 4096) writeFileSync(path + ".gz", Bun.gzipSync(bytes, { level: 6 }));
}
const ports: Record<string, string> = {
  electron: "platform",
  "electron-squirrel-startup": "squirrel",
  "better-sqlite3": "sqlite",
  windowManager: "windowManager",
  autoUpdater: "updates",
  serverTray: "tray",
  canonicalWindow: "setup",
  rendererStorageMigration: "storageMigration",
};
const backend = await Bun.build({
  entrypoints: [join(desktop, "src/main.ts")],
  target: "bun",
  format: "cjs",
  external: ["koffi", "sharp", "webtorrent"],
  plugins: [
    {
      name: "loom-electrobun-platform",
      setup(builder) {
        builder.onResolve(
          {
            filter:
              /^(electron|electron-squirrel-startup|better-sqlite3)$|(?:^|\/)(windowManager|autoUpdater|serverTray|canonicalWindow|rendererStorageMigration)(?:\.ts)?$/,
          },
          (args) => {
            const key = args.path.split("/").pop()!.replace(/\.ts$/, "");
            return { path: ports[key], namespace: "loom-port" };
          },
        );
        builder.onLoad({ filter: /.*/, namespace: "loom-port" }, (args) => {
          if (args.path === "squirrel") return { contents: "module.exports = false", loader: "js" };
          if (args.path === "sqlite")
            return { contents: readFileSync("src/sqlite.ts", "utf8"), loader: "ts" };
          if (args.path === "storageMigration")
            return { contents: "exports.migrateRendererStorage = async () => {}", loader: "js" };
          return {
            contents:
              "module.exports = globalThis[Symbol.for('loom.electrobun')][" +
              JSON.stringify(args.path) +
              "]",
            loader: "js",
          };
        });
      },
    },
  ],
});
if (!backend.success) throw new AggregateError(backend.logs);
await Bun.write(join(stage, "build/backend.cjs"), backend.outputs[0]);
cpSync("src/torrent-child.mjs", join(stage, "build/torrent-child.mjs"));
cpSync(join(desktop, "src/main/torrent-worker.mjs"), join(stage, "build/torrent-worker.mjs"));
if (!resources) stageMediaResources(desktop, join(stage, "resources"), run);
else
  for (const name of [
    "ffmpeg",
    "fpcalc",
    "libvlc",
    "mpv",
    "scanner",
    "licenses",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "DICEBEAR_GLYPHS_LICENSE.md",
    "admin.html",
    "setup.html",
    "web-app.html",
    "lucide-icons.svg",
    "trayIcon.png",
    "trayIcon@2x.png",
    "icon.png",
  ]) {
    cpSync(join(resources, name), join(stage, "resources", name), {
      recursive: true,
      verbatimSymlinks: true,
    });
  }
thinMacUniversalBinaries(join(stage, "resources"), process.platform, process.arch);
run([
  "/usr/bin/xcrun",
  "clang",
  "-fobjc-arc",
  "-fblocks",
  "-dynamiclib",
  "-O2",
  "-framework",
  "AppKit",
  "-framework",
  "QuartzCore",
  "-framework",
  "ImageIO",
  "native/window.m",
  "native/image.m",
  "-o",
  join(stage, "resources/loom-window.dylib"),
]);
// Self-contained native modules and the optional torrent worker use dynamic require/import.
const installed = resolve("../../node_modules");
const copied = new Set<string>();
function locate(name: string, from: string) {
  for (let current = from; ; current = dirname(current)) {
    const candidate = join(current, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    if (current === dirname(current)) return null;
  }
}
function copyPackage(name: string, from: string, optional = false) {
  const dir = locate(name, from);
  if (!dir) {
    if (optional) return;
    throw new Error("Missing required native module: " + name);
  }
  if (copied.has(dir)) return;
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  if (
    (manifest.os && !manifest.os.includes(process.platform)) ||
    (manifest.cpu && !manifest.cpu.includes(process.arch))
  )
    return;
  const target = relative(installed, dir);
  if (target.startsWith(".."))
    throw new Error("Native dependency outside the workspace install: " + name);
  copied.add(dir);
  const dest = join(stage, "node_modules", target);
  cpSync(dir, dest, {
    recursive: true,
    dereference: true,
    filter: (file) =>
      file === dir ||
      !["node_modules", ".git", "test", "tests", "doc", "docs"].includes(
        file.slice(dir.length + 1).split("/")[0],
      ),
  });
  for (const dependency of Object.keys({
    ...manifest.dependencies,
    ...manifest.optionalDependencies,
  })) {
    copyPackage(dependency, dir, dependency in (manifest.optionalDependencies || {}));
  }
}
for (const name of ["koffi", "sharp", "webtorrent"]) copyPackage(name, desktop);
const variant = process.argv.includes("--stable") ? "stable" : "dev";
const cli = process.env.HUTCH
  ? [process.env.HUTCH, "electrobun"]
  : ["corepack", "pnpm", "exec", "electrobun"];
run([...cli, "build", "--env=" + variant]);

if (variant === "stable") {
  mkdirSync("out", { recursive: true });
  rmSync("out/Loom Electrobun Chrome.app", { recursive: true, force: true });
  run([
    "/usr/bin/tar",
    "-xf",
    "artifacts/stable-macos-" + process.arch + "-LoomElectrobunChrome.app.tar.zst",
    "-C",
    "out",
  ]);
  // Hutch writes update metadata after postBuild. Seal the final payload before imaging it.
  const app = resolve("out/Loom Electrobun Chrome.app");
  const image = resolve("out/Loom Electrobun Chrome-" + process.arch + ".dmg");
  // CEF ships nested helper apps, so sign the whole bundle.
  run(["/usr/bin/codesign", "--force", "--deep", "--sign", "-", "--timestamp=none", app]);
  run(["/usr/bin/codesign", "--verify", "--deep", "--strict", app]);
  const contents = mkdtempSync(join(tmpdir(), "loom-electrobun-image-"));
  try {
    run(["/usr/bin/ditto", app, join(contents, "Loom Electrobun Chrome.app")]);
    symlinkSync("/Applications", join(contents, "Applications"));
    run([
      "/usr/bin/hdiutil",
      "create",
      "-quiet",
      "-ov",
      "-fs",
      "HFS+",
      "-format",
      "ULFO",
      "-volname",
      "Loom Electrobun Chrome",
      "-srcfolder",
      contents,
      image,
    ]);
    run(["/usr/bin/hdiutil", "verify", "-quiet", image]);
  } finally {
    rmSync(contents, { recursive: true, force: true });
  }
}
