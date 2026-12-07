'use strict';

// The libmpv render bridge is LoomTV source, so builds compile it rather than
// take the copy inside the downloaded libmpv runtime archive. That copy is only
// as new as the archive: 2.0.19 shipped a version 1 bridge from runtimes-2026-09
// after the host moved to version 2, and packaged builds lost libmpv.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DESKTOP_ROOT = path.resolve(__dirname, '..');
const BRIDGE_ROOT = path.join(DESKTOP_ROOT, 'native', 'libmpv', 'render-bridge');
const BRIDGE_NAME = 'libloomtv_mpv_bridge.dylib';
const INVENTORY_NAME = 'libmpv-inventory.json';

function expectedBridgeVersion() {
  const header = fs.readFileSync(path.join(BRIDGE_ROOT, 'bridge.h'), 'utf8');
  const match = /^#define LOOM_MPV_BRIDGE_VERSION (\d+)u?$/m.exec(header);
  if (!match) throw new Error('bridge.h does not define LOOM_MPV_BRIDGE_VERSION.');
  return Number(match[1]);
}

function sourceFiles(directory = BRIDGE_ROOT) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === 'build' ? [] : sourceFiles(candidate);
    return /\.(?:h|m|mjs)$/.test(entry.name) ? [candidate] : [];
  }).sort();
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function sourceDigest() {
  return sha256(JSON.stringify(sourceFiles().map((file) => [
    path.relative(BRIDGE_ROOT, file), sha256(fs.readFileSync(file)),
  ])));
}

function minimumMacOS(libraryDirectory) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(libraryDirectory, INVENTORY_NAME), 'utf8')).minimumMacOS;
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

function buildKey(arch, minimumMacOS) {
  // Custom headers, search paths and linker settings can add external inputs.
  const overrides = [
    'LIBMPV_INCLUDE_DIR', 'SDKROOT', 'MACOSX_DEPLOYMENT_TARGET', 'TOOLCHAINS',
    'CPATH', 'C_INCLUDE_PATH', 'OBJC_INCLUDE_PATH', 'LIBRARY_PATH', 'COMPILER_PATH',
    'CCC_OVERRIDE_OPTIONS', 'SOURCE_DATE_EPOCH',
  ];
  if (overrides.some((name) => process.env[name]) || Object.keys(process.env).some((name) => name.startsWith('DYLD_'))) {
    return null;
  }
  const toolchain = [['clang', '--version'], ['--show-sdk-build-version']].map((args) =>
    spawnSync('xcrun', args, { encoding: 'utf8' }),
  );
  if (toolchain.some(({ status, stdout }) => status !== 0 || !stdout.trim())) return null;
  return sha256(JSON.stringify({
    source: sourceDigest(), arch, minimumMacOS,
    toolchain: toolchain.map(({ stdout }) => stdout.trim()),
  }));
}

function writeAtomically(file, bytes, mode) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, bytes, { mode, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function cachedBridge(directory) {
  if (!directory) return null;
  try {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[0-9a-f]{64}\.dylib$/.test(entry.name)) continue;
      const bytes = fs.readFileSync(path.join(directory, entry.name));
      if (`${sha256(bytes)}.dylib` === entry.name) return bytes;
    }
  } catch {}
  return null;
}

// Returns true whenever it replaces the bridge in the runtime directory.
function ensureBridge(libraryDirectory, arch, stampPath, cacheRoot) {
  const output = path.join(libraryDirectory, BRIDGE_NAME);
  const minimum = minimumMacOS(libraryDirectory) || process.env.LIBMPV_BRIDGE_MIN_MACOS?.trim() || null;
  const key = buildKey(arch, minimum);
  if (key) {
    try {
      const stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
      if (stamp.key === key && sha256(fs.readFileSync(output)) === stamp.output) return false;
    } catch {}
  }

  const cacheDirectory = cacheRoot && key ? path.join(cacheRoot, 'libmpv-bridge', key) : null;
  let bytes = cachedBridge(cacheDirectory);
  if (bytes) {
    writeAtomically(output, bytes, 0o755);
    console.log('[native-runtimes] Restored the libmpv bridge from the build cache.');
  } else {
    const result = spawnSync(process.execPath, [path.join(BRIDGE_ROOT, 'build.mjs'), output], {
      encoding: 'utf8',
      env: { ...process.env, LIBMPV_BRIDGE_ARCH: arch, ...(minimum ? { LIBMPV_BRIDGE_MIN_MACOS: minimum } : {}) },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`The libmpv bridge did not build:\n${result.stderr || result.stdout}`);
    bytes = fs.readFileSync(output);
    if (cacheDirectory) {
      try {
        fs.mkdirSync(cacheDirectory, { recursive: true });
        writeAtomically(path.join(cacheDirectory, `${sha256(bytes)}.dylib`), bytes);
      } catch (error) {
        console.warn(`[native-runtimes] Could not cache the libmpv bridge: ${error.message}`);
      }
    }
  }
  const digest = sha256(bytes);

  const inventoryPath = path.join(libraryDirectory, INVENTORY_NAME);
  if (fs.existsSync(inventoryPath)) {
    const inventory = JSON.parse(fs.readFileSync(inventoryPath, 'utf8'));
    inventory.bridge = { file: BRIDGE_NAME, sha256: digest, version: expectedBridgeVersion() };
    writeAtomically(inventoryPath, `${JSON.stringify(inventory, null, 2)}\n`);
  }
  fs.mkdirSync(path.dirname(stampPath), { recursive: true });
  writeAtomically(stampPath, `${JSON.stringify({ key, output: digest }, null, 2)}\n`);
  return true;
}

function expectedBridgeExports() {
  const header = fs.readFileSync(path.join(BRIDGE_ROOT, 'bridge.h'), 'utf8');
  return [...new Set([...header.matchAll(/\b(loom_mpv_\w+)\s*\(/g)].map((match) => match[1]))].sort();
}

function exportedSymbols(file) {
  const result = spawnSync('nm', ['-gU', file], { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`nm could not read ${file}: ${result.stderr}`);
  return new Set(result.stdout.split('\n').map((line) => line.trim().split(/\s+/).pop()?.replace(/^_/, '')).filter(Boolean));
}

// Checks a libmpv payload directory without loading anything: the inventory
// must record a bridge of the version bridge.h declares, and the bridge must
// export every function bridge.h declares. There is no hash check because
// signing a package rewrites every dylib.
function bridgeProblems(libraryDirectory, listExports = exportedSymbols) {
  const bridgePath = path.join(libraryDirectory, BRIDGE_NAME);
  if (!fs.existsSync(bridgePath)) return [`Missing libmpv bridge: ${bridgePath}`];
  const problems = [];
  const expected = expectedBridgeVersion();
  let recorded;
  try {
    recorded = JSON.parse(fs.readFileSync(path.join(libraryDirectory, INVENTORY_NAME), 'utf8')).bridge;
  } catch (error) {
    problems.push(`Could not read ${INVENTORY_NAME}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (recorded?.version !== expected) {
    problems.push(`The libmpv bridge is version ${recorded?.version ?? 'unknown'}; the host requires ${expected}. Build it from native/libmpv/render-bridge (fetch-native-runtimes.cjs does this).`);
  }
  const exported = listExports(bridgePath);
  const missing = expectedBridgeExports().filter((name) => !exported.has(name));
  if (missing.length > 0) problems.push(`The libmpv bridge does not export ${missing.join(', ')}.`);
  return problems;
}

module.exports = { BRIDGE_NAME, bridgeProblems, ensureBridge, expectedBridgeExports, expectedBridgeVersion };
