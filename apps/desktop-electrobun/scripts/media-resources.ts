import { cpSync, existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

export function stageMediaResources(
  desktop: string,
  output: string,
  run: (cmd: string[], cwd: string) => void,
) {
  const manifest = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8"));
  for (const args of [
    ["fetch-fpcalc.cjs"],
    ["fetch-native-runtimes.cjs", "--required"],
    ["build-scanner.cjs"],
  ]) {
    run(["node", "scripts/" + args[0], ...args.slice(1)], desktop);
  }
  const scanner = "scanner/darwin-" + process.arch;
  const copies = [
    ...manifest.build.extraResources,
    ...manifest.build.mac.extraResources,
    { from: "resources/" + scanner, to: scanner },
  ];
  for (const entry of copies) {
    const source = join(desktop, entry.from.replaceAll("${arch}", process.arch));
    const target = join(output, entry.to.replaceAll("${arch}", process.arch));
    if (!existsSync(source)) {
      if (entry.from === "resources/mpv/lib" && process.arch !== "arm64") continue;
      throw new Error("Missing packaged media resource: " + source);
    }
    cpSync(source, target, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      filter: (path) =>
        !(entry.filter ?? []).some(
          (rule: string) => rule.startsWith("!") && rule.slice(1) === basename(path),
        ),
    });
  }
}
