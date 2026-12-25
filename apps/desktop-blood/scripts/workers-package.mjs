// Stage background jobs beside the server. They share Electron's own modules
// where possible, so both desktop apps follow the same rules.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';

const app = process.argv[2];
if (!app) throw new Error('Pass the staging app path.');
const target = join(app, 'Contents/Resources/Server/workers');
mkdirSync(target, { recursive: true });
cpSync(join(import.meta.dirname, 'workers'), target, {
  recursive: true, filter: path => !path.endsWith('.test.mjs'),
});

// Entry points below apps/desktop/src. Everything they import comes along. Modules
// that reach Electron or a native npm package fail the check below.
export const shared = [
  'components/VideoPlayer/subtitleCues.ts',
  'components/VideoPlayer/syncOffset.ts',
  'main/skipSegments/providers.ts',
  // Organize files: the planner, the recoverable moves and the cleanup rules.
  'main/animeSeasonMapping.ts',
  'main/fileClassification.ts',
  'main/fileRename/fileSettling.ts',
  'main/fileRename/importInventory.ts',
  'main/fileRename/matchConfirmation.ts',
  'main/fileRename/recoverableFileMove.ts',
  'main/fileRename/renamePlanner.ts',
  'main/libraryCleanup.ts',
  'main/libraryScanFiles.ts',
  'main/metadata/helpers.ts',
  'main/scanClassification.ts',
  'main/subtitleLanguage.ts',
  'lib/openSubtitlesV3.ts',
  'main/metadataItemBuilders.ts',
  'main/mediaProbeFile.ts',
  'main/showSchedule.ts',
  'main/libraryInsights.ts',
  ...['anilist', 'cinemeta', 'fanart', 'jikan', 'omdb', 'providerRatings', 'tmdb', 'tvdb', 'tvmaze']
    .map(name => `main/metadata/${name}.ts`),
  // Live TV and Discover
  'main/stremioServiceClient.ts',
  'main/safeFetch.ts', 'main/observability.ts', 'main/ffmpegGovernor.ts', 'main/scanning/scanMetrics.ts',
  'main/iptv/m3uPlaylist.ts', 'main/iptv/xmltvGuide.ts', 'main/iptv/iptvStreamHealth.ts',
  'shared/iptvSearch.ts', 'shared/iptvLogoUrl.ts', 'shared/iptvChannelName.ts',
];
// These two reach SQLite's native package and Electron. Blood has already scanned the
// files and ships FFmpeg at a fixed place, so small helpers replace them.
const replaced = {
  'main/scanning/inventory.ts': `import { stat, readdir } from 'node:fs/promises';
export const scanInventory = { getStore() {} };
export const readScanDirectory = dir => readdir(dir, { withFileTypes: true });
export const scanFileSize = async file => (await stat(file)).size;
export const verifyDiscoveredFile = async () => {};
`,
  'main/mediaBinaries.ts': `import { ffprobe } from '../../media-tools.mjs';
export const findFFprobe = () => ffprobe;
`,
};
// Electron passes FFprobe the file's path. Workers hand over an open file instead.
const redirected = { 'main/mediaProbeFile.ts': { 'node:child_process': '../../media-tools.mjs' } };
const packages = new Set(['zod', '@loom-media-server/media-core', '@loom-media-server/lan-protocol']);
const source = resolve(import.meta.dirname, '../../desktop/src');
// An import statement's module name, a re-export's, and a literal dynamic import's.
const imports = /(^\s*(?:import|export)\s(?:[^;'"]*?\sfrom\s*)?|\bimport\s*\(\s*)(['"])([^'"\n]+)\2/gm;
const queue = [...shared];
const staged = new Set();
while (queue.length) {
  const path = queue.pop();
  if (staged.has(path)) continue;
  staged.add(path);
  const file = join(source, path);
  const plain = replaced[path] ?? stripTypeScriptTypes(readFileSync(file, 'utf8'));
  const code = plain.replace(imports, (statement, head, quote, name) => {
    const other = redirected[path]?.[name];
    if (other) return `${head}${quote}${other}${quote}`;
    if (path in replaced) return statement;
    if (name.startsWith('.')) {
      const next = resolve(dirname(file), name.endsWith('.ts') ? name : `${name}.ts`);
      queue.push(relative(source, next).split(sep).join('/'));
      return `${head}${quote}${name.replace(/\.ts$/, '')}.mjs${quote}`;
    }
    if (!name.startsWith('node:') && !packages.has(name)) throw new Error(`${path} needs ${name}, which workers cannot load.`);
    return statement;
  });
  const out = join(target, 'electron', path.replace(/\.ts$/, '.mjs'));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, code);
}

// The packages those modules use.
const modules = join(target, 'node_modules');
let zod = dirname(createRequire(join(source, 'package.json')).resolve('zod'));
while (!existsSync(join(zod, 'LICENSE'))) zod = dirname(zod);
for (const path of ['package.json', 'LICENSE', 'index.js', 'v4/package.json', 'v4/classic', 'v4/core', 'v4/locales']) {
  if (existsSync(join(zod, path))) cpSync(join(zod, path), join(modules, 'zod', path), {
    recursive: true, filter: file => !/\.(?:cjs|cts|ts|map)$/.test(file),
  });
}
const core = resolve(source, '../../../packages/media-core');
for (const path of ['package.json', 'src']) {
  cpSync(join(core, path), join(modules, '@loom-media-server/media-core', path), {
    recursive: true, filter: file => !file.endsWith('.ts'),
  });
}
// Node does not strip types below node_modules, so this package is stripped here.
const protocol = resolve(source, '../../../packages/lan-protocol/src');
const staging = join(modules, '@loom-media-server/lan-protocol');
mkdirSync(staging, { recursive: true });
for (const name of readdirSync(protocol)) {
  if (!name.endsWith('.ts')) continue;
  writeFileSync(join(staging, name.replace(/\.ts$/, '.mjs')),
    stripTypeScriptTypes(readFileSync(join(protocol, name), 'utf8')).replace(imports, (statement, head, quote, path) =>
      path.startsWith('.') ? `${head}${quote}${path.replace(/\.ts$/, '')}.mjs${quote}` : statement));
}
writeFileSync(join(staging, 'package.json'), JSON.stringify({
  name: '@loom-media-server/lan-protocol', type: 'module', exports: './index.mjs',
}));
// The Stremio adapter is a plain module without imports.
cpSync(resolve(import.meta.dirname, '../../../packages/stremio-adapter/src/stremio-adapter.mjs'), join(target, 'electron/stremio-adapter.mjs'));
