// Select fast PR checks and native builds. Missing history or an unknown path
// must expand coverage. GitHub's pull_request checkout is the synthetic merge.
const { execFileSync } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const { posix } = require('node:path');
const { findReusableJobs } = require('./ci-reuse.cjs');

const all = ['desktop', 'mobile', 'server', 'tv'];
// No build or test reads these files. Other root documents may ship with an app.
function documentation(path) {
  return path.startsWith('docs/') || path === 'CHANGELOG.md' || path === 'README.md';
}

function affected(path) {
  if (documentation(path)) return [];
  if (path.startsWith('apps/desktop/src/headless/')) return ['server', 'desktop'];
  if (path.startsWith('apps/desktop/') || path.startsWith('scripts/desktop-') ||
      path === 'scripts/run-desktop-tests.cjs' || path === 'rust-toolchain.toml') return ['desktop'];
  if (path.startsWith('apps/mobile/') || path.startsWith('.github/workflows/mobile-') ||
      path.startsWith('scripts/verify-mobile-') || path === 'scripts/mobile-toolchain.init.gradle') return ['mobile'];
  if (path.startsWith('apps/tv/')) return ['tv'];
  if (path.startsWith('apps/server/') || path.startsWith('deploy/docker/') ||
      /^packages\/(media-core|runtime-paths|transcode-capabilities|video-contracts)\//.test(path)) return ['server', 'desktop'];
  if (/^packages\/(stremio-adapter|video-migration)\//.test(path)) return ['desktop'];
  return all;
}

function desktopScope(path) {
  if (path === 'rust-toolchain.toml') return 'desktop-native';
  if (!path.startsWith('apps/desktop/')) return 'desktop';
  const file = path.slice('apps/desktop/'.length);
  if (/^src\/(assets|components|contexts|pages)\//.test(file) ||
      ['src/App.tsx', 'src/index.css', 'src/renderer.tsx', 'index.html', 'postcss.config.js', 'vite.renderer.config.ts'].includes(file)) {
    return 'desktop-renderer';
  }
  if (file.startsWith('src/main/') ||
      ['src/main.ts', 'src/mainEntry.cjs', 'src/preload.ts', 'vite.main.config.ts', 'vite.preload.config.ts'].includes(file)) {
    return 'desktop-main';
  }
  if (file.startsWith('native/')) return 'desktop-native';
  // Shared imports, dependencies and unknown paths need all desktop checks.
  return 'desktop';
}

// Compare the resolved subgraph, including optional dependencies and peer
// variants. A different importer elsewhere in the monorepo is insufficient.
function closure(lock, root) {
  const seen = new Map();
  function visit(key, workspace) {
    const id = (workspace ? 'workspace:' : 'package:') + key;
    if (seen.has(id)) return;
    const entry = workspace ? lock.importers[key] : lock.snapshots[key];
    if (!entry) throw Error('Unresolved dependency ' + key);
    const metadata = workspace ? undefined : lock.packages[key.split('(')[0]];
    if (!workspace && !metadata) throw Error('Missing package ' + key);
    seen.set(id, [entry, metadata]);
    for (const group of ['dependencies', 'optionalDependencies', 'devDependencies']) {
      for (const [name, ref] of Object.entries(entry[group] || {})) {
        const v = workspace ? ref.version : ref;
        if (v.startsWith('link:')) visit(posix.join(key, v.slice(5)), true);
        else visit(lock.snapshots[name + '@' + v] ? name + '@' + v : v, false);
      }
    }
  }
  visit('.', true);
  visit(root, true);
  return seen;
}

function lockChanges(before, after) {
  const { parseAllDocuments } = require('yaml');
  // pnpm 12 may prepend a separate package-manager lock document.
  const documents = source => parseAllDocuments(source).map(doc => {
    if (doc.errors.length) throw doc.errors[0];
    return doc.toJS();
  });
  const left = documents(before);
  const right = documents(after);
  const a = left.pop();
  const b = right.pop();
  if (!isDeepStrictEqual(left, right)) return all;
  const config = ({ importers: _importers, packages: _packages, snapshots: _snapshots, ...rest }) => rest;
  if (!isDeepStrictEqual(config(a), config(b))) return all;
  const changed = all.filter(app => !isDeepStrictEqual(closure(a, 'apps/' + app), closure(b, 'apps/' + app)));
  // Unreachable or unrecognized changes need a full check as well.
  return changed.length ? changed : all;
}

function route(paths, lock, mode) {
  if (mode && mode !== 'all' && !['desktop', 'mobile'].includes(mode)) throw Error('Unknown CI scope');
  const result = new Set(mode ? (mode === 'all' ? all : [mode]) : []);
  const desktopScopes = new Set();
  let scanner = false;
  if (!mode) for (const file of paths) {
    const targets = file === 'pnpm-lock.yaml' ? lock() : affected(file);
    for (const target of targets) result.add(target);
    if (!targets.includes('desktop')) continue;
    const scope = desktopScope(file);
    desktopScopes.add(scope);
    scanner ||= scope === 'desktop' || file.startsWith('apps/desktop/native/scanner/') || file === 'rust-toolchain.toml';
  }
  const documentsOnly = !mode && paths.length > 0 && paths.every(documentation);
  const apps = result.size || documentsOnly ? [...result] : all;
  const desktop = desktopScopes.size === 1 ? [...desktopScopes][0] : 'desktop';
  return { apps, desktop, scanner: scanner || ((mode || !result.size) && apps.includes('desktop')), documentsOnly };
}

function select(paths, lock, mode) {
  return route(paths, lock, mode).apps;
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

function plan(env, readGit = git) {
  const event = env.GITHUB_EVENT_NAME;
  const mode = event === 'workflow_dispatch' ? env.CI_SCOPE : undefined;
  let scope = route([], null, mode);
  if (event === 'pull_request' || event === 'push') {
    const base = env.BASE_SHA;
    try {
      if (!/^[a-f0-9]{40}$/.test(base)) throw Error('Missing base commit');
      const files = readGit('diff', '--name-only', '--no-renames', '-z', base, 'HEAD').split('\0').filter(Boolean);
      scope = route(files, () => lockChanges(readGit('show', base + ':pnpm-lock.yaml'), readGit('show', 'HEAD:pnpm-lock.yaml')));
    } catch (error) {
      console.warn('Using full validation:', error.message.split('\n')[0]);
    }
  }
  const { apps } = scope;
  // Release automation requires every main SHA to have desktop packaging evidence.
  const desktop = apps.includes('desktop') || event === 'push';
  const mobile = apps.includes('mobile');
  const full = (!mode || mode === 'all') && !(event === 'pull_request' && env.DRAFT === 'true');
  let fast = 'all';
  if (scope.documentsOnly) fast = 'docs';
  else if (apps.length === 1) fast = apps[0] === 'desktop' ? scope.desktop : apps[0];
  return {
    desktop,
    desktopTests: full || (desktop && fast !== 'desktop-renderer'),
    rust: desktop && (full || scope.scanner),
    mobile,
    full,
    fast,
    container: full && (apps.includes('server') || event === 'push'),
    runnerBenchmark: event === 'workflow_dispatch' && desktop && env.COMPARE_MACOS === 'true',
  };
}

function packageMatrix(benchmark) {
  const include = [
    { platform: 'macOS', os: 'macos-26', artifact: 'loomtv-unsigned-macos' },
    { platform: 'Windows', os: 'windows-latest', artifact: 'loomtv-unsigned-windows' },
    { platform: 'Linux', os: 'ubuntu-latest', artifact: 'loomtv-unsigned-linux' },
  ];
  if (benchmark) {
    include.push({ platform: 'macOS 15', os: 'macos-15', artifact: 'loomtv-unsigned-macos-15' });
  }
  return { include };
}

if (require.main === module) {
  const result = plan(process.env);
  result.packages = JSON.stringify(packageMatrix(result.runnerBenchmark));
  result.reused = '[]';
  if (process.env.GITHUB_EVENT_NAME === 'push') {
    try {
      const { jobs, reason } = findReusableJobs();
      console.log(reason + '. Reusing: ' + (jobs.join(', ') || 'nothing'));
      result.reused = JSON.stringify(jobs);
    } catch (error) {
      console.warn('Running every check:', error.message.split('\n')[0]);
    }
  }
  console.log(result);
  for (const [name, value] of Object.entries(result)) appendFileSync(process.env.GITHUB_OUTPUT, name + '=' + value + '\n');
}
module.exports = { select, lockChanges, plan, packageMatrix };
