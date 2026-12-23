import { spawn } from 'node:child_process';
import {
  chmod,
  cp,
  copyFile,
  mkdir,
  readdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serverOrigin } from './server-origin.mjs';
import { bundleMediaTools } from './bundle-media-tools.mjs';
import { bundleVlc } from './bundle-vlc.mjs';

const appDir = fileURLToPath(new URL('./', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const manifest = path.join(appDir, 'Cargo.toml');
const appName = 'Loom GPUI';
const executable = 'loom-desktop-gpui';
const targetDir = path.join(appDir, 'target');
const bundleDir = path.join(targetDir, 'bundle');
const icon = fileURLToPath(new URL('../desktop/resources/icon.icns', import.meta.url));

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with ${signal || `status ${code}`}.`));
    });
  });
}

async function copySidecars(resources) {
  const destination = path.join(resources, 'sidecar');
  const scriptDirectory = path.join(appDir, 'sidecars');
  const scripts = (await readdir(scriptDirectory)).filter((name) => name.endsWith('.mjs'));
  const sourceFiles = [
    ...scripts.map((name) => `apps/desktop-gpui/sidecars/${name}`),
    'apps/server/src/catalog-poster.js',
    'apps/desktop/src/main/iptv/m3uPlaylist.ts',
    'apps/desktop/src/main/iptv/xmltvGuide.ts',
    'apps/desktop/src/main/observability.ts',
    'apps/desktop/src/main/publicationArchive.ts',
    'apps/desktop/src/main/metadata/cinemeta.ts',
    'apps/desktop/src/main/metadata/helpers.ts',
    'apps/desktop/src/main/safeFetch.ts',
    'apps/desktop/src/main/addonHlsPlaylist.ts',
    'apps/desktop/src/lib/openSubtitlesV3.ts',
    'apps/desktop/src/components/VideoPlayer/subtitleCues.ts',
    'apps/desktop/src/main/scanning/scanMetrics.ts',
    'apps/desktop/src/shared/iptvLogoUrl.ts',
    'apps/desktop/src/shared/iptvSearch.ts',
    'packages/stremio-adapter/src/stremio-adapter.mjs',
    'packages/stremio-adapter/src/stremio-adapter.ts',
    'packages/stremio-adapter/src/index.mjs',
    'packages/stremio-adapter/src/index.ts',
  ];
  await mkdir(destination, { recursive: true });
  const modules = path.join(destination, 'node_modules');
  await mkdir(modules, { recursive: true });
  await cp(path.join(repoRoot, 'node_modules/zod'), path.join(modules, 'zod'), {
    recursive: true,
    dereference: true,
  });
  await writeFile(path.join(destination, 'package.json'), '{"type":"module"}\n');
  await Promise.all(
    sourceFiles.map(async (relative) => {
      const target = path.join(destination, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(path.join(repoRoot, relative), target);
    }),
  );
}

function infoPlist(version) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDisplayName</key>
  <string>${appName}</string>
  <key>CFBundleExecutable</key>
  <string>${executable}</string>
  <key>CFBundleIconFile</key>
  <string>Loom.icns</string>
  <key>CFBundleIdentifier</key>
  <string>com.mallenkb.loommediaserver.gpui</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${appName}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
  <key>CFBundleVersion</key>
  <string>${version}</string>
  <key>LSApplicationCategoryType</key>
  <string>public.app-category.entertainment</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`;
}

async function installBundle(stagedApp, destination) {
  const previous = await mkdtemp(path.join(path.dirname(destination), '.previous-'));
  const backup = path.join(previous, path.basename(destination));
  let replacing = false;
  try {
    await rename(destination, backup);
    replacing = true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    await rename(stagedApp, destination);
  } catch (error) {
    if (replacing) {
      try {
        await rename(backup, destination);
      } catch (restoreError) {
        throw new Error(`Could not restore the previous build. Its bundle is at ${backup}.`, { cause: restoreError });
      }
    }
    await rm(previous, { recursive: true, force: true });
    throw error;
  }
  await rm(previous, { recursive: true, force: true });
}

async function bundle() {
  if (process.platform !== 'darwin') throw new Error('The GPUI app bundle can only be built on macOS.');
  const target = { arm64: 'aarch64-apple-darwin', x64: 'x86_64-apple-darwin' }[process.arch];
  if (!target) throw new Error(`Unsupported macOS architecture ${process.arch}.`);

  const origin = serverOrigin(process.env.LOOM_GPUI_SERVER?.trim() || 'http://127.0.0.1:3847');
  const manifestText = await readFile(manifest, 'utf8');
  const version = manifestText.match(/^version\s*=\s*"(\d+\.\d+\.\d+)"\s*$/m)?.[1];
  if (!version) throw new Error('Cargo.toml must declare a numeric major.minor.patch version.');
  await run('cargo', [
    'build',
    '--locked',
    '--release',
    '--manifest-path',
    manifest,
    '--target-dir',
    targetDir,
    '--target',
    target,
  ]);

  await mkdir(bundleDir, { recursive: true });
  const stagingDir = await mkdtemp(path.join(bundleDir, '.build-'));
  const stagedApp = path.join(stagingDir, `${appName}.app`);
  const app = path.join(bundleDir, `${appName}.app`);
  const contents = path.join(stagedApp, 'Contents');
  const binaries = path.join(contents, 'MacOS');
  const resources = path.join(contents, 'Resources');
  try {
    await Promise.all([mkdir(binaries, { recursive: true }), mkdir(resources, { recursive: true })]);
    await Promise.all([
      copyFile(path.join(targetDir, target, 'release', executable), path.join(binaries, executable)),
      copyFile(icon, path.join(resources, 'Loom.icns')),
      writeFile(
        path.join(resources, 'server-origin.txt'),
        process.env.LOOM_GPUI_SERVER?.trim() ? `${origin}\n` : 'auto\n',
      ),
      writeFile(path.join(contents, 'Info.plist'), infoPlist(version)),
    ]);
    await bundleMediaTools(repoRoot, resources, binaries, run);
    await bundleVlc(resources, run);
    const node = path.join(binaries, 'loom-node');
    await Promise.all([copyFile(process.execPath, node), copySidecars(resources)]);
    await chmod(node, 0o755);
    await run('codesign', ['--force', '--sign', '-', '--timestamp=none', node]);
    await run('codesign', ['--force', '--sign', '-', '--timestamp=none', stagedApp]);
    await run('codesign', ['--verify', '--strict', '--deep', stagedApp]);
    await installBundle(stagedApp, app);
    console.log(
      `[loom-gpui] Built ${app}\n[loom-gpui] Configured server ${process.env.LOOM_GPUI_SERVER?.trim() ? origin : 'existing Electron library'}`,
    );
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
}

try {
  await bundle();
} catch (error) {
  console.error(`[loom-gpui] ${error.message}`);
  process.exitCode = 1;
}
