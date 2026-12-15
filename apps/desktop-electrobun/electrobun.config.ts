import manifest from "./package.json";
export default {
  app: {
    name: "Loom Electrobun",
    identifier: "com.mallenkb.loom.electrobun",
    version: manifest.version,
  },
  build: {
    mainProcess: "bun",
    bun: { entrypoint: "src/index.ts" },
    copy: { ".stage": "loom" },
    mac: { bundleCEF: false, createDmg: false, icons: "../desktop/resources/icon.icon" },
  },
  scripts: { postBuild: "scripts/finalize.ts" },
  runtime: { exitOnLastWindowClosed: false },
};
