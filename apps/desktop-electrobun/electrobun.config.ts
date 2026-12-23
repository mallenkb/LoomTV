import manifest from "./package.json";
export default {
  app: {
    name: "Loom Electrobun Chrome",
    identifier: "com.mallenkb.loom.electrobun.chrome",
    version: manifest.version,
  },
  build: {
    mainProcess: "bun",
    bun: { entrypoint: "src/index.ts" },
    copy: { ".stage": "loom" },
    mac: { bundleCEF: true, createDmg: false, icons: "../desktop/resources/icon.icon" },
  },
  scripts: { postBuild: "scripts/finalize.ts" },
  runtime: { exitOnLastWindowClosed: false },
};
