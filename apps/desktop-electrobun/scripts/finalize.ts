import { join } from "node:path";
const base = process.env.ELECTROBUN_BUILD_DIR;
const app = process.env.ELECTROBUN_APP_NAME;
if (!base || !app) throw new Error("Missing Electrobun package information.");
const root = join(
  base,
  app.endsWith(".app") ? app : app + ".app",
  "Contents/Resources/app/loom/resources/libvlc/darwin",
  process.arch,
);
const result = Bun.spawnSync(
  ["node", "../desktop/scripts/generate-libvlc-plugin-cache.cjs", root],
  { stdout: "inherit", stderr: "inherit" },
);
if (result.exitCode) process.exit(result.exitCode);
