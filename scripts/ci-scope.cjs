// Select fast PR checks and native builds. Missing history or an unknown path
// must expand coverage. GitHub's pull_request checkout is the synthetic merge.
const { execFileSync } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const { posix } = require('node:path');

const all = ['desktop', 'mobile', 'server', 'tv'];
function affected(path) {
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

function select(paths, lock, mode) {
  if (mode && mode !== 'all' && !['desktop', 'mobile'].includes(mode)) throw Error('Unknown CI scope');
  const result = new Set(mode ? (mode === 'all' ? all : [mode]) : []);
  if (!mode) for (const file of paths) {
    const targets = file === 'pnpm-lock.yaml' ? lock() : affected(file);
    for (const target of targets) result.add(target);
  }
  if (!result.size) return all;
  return [...result];
}

function plan(env) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const event = env.GITHUB_EVENT_NAME;
  const mode = event === 'workflow_dispatch' ? env.CI_SCOPE : undefined;
  let apps = all;
  if (mode) apps = select([], null, mode);
  else if (event === 'pull_request' || event === 'push') {
    const base = env.BASE_SHA;
    try {
      if (!/^[a-f0-9]{40}$/.test(base)) throw Error('Missing base commit');
      const files = git('diff', '--name-only', '--no-renames', '-z', base, 'HEAD').split('\0').filter(Boolean);
      apps = select(files, () => lockChanges(git('show', base + ':pnpm-lock.yaml'), git('show', 'HEAD:pnpm-lock.yaml')));
    } catch (error) {
      console.warn('Using full validation:', error.message.split('\n')[0]);
    }
  }
  // Release automation requires every main SHA to have desktop packaging evidence.
  const desktop = apps.includes('desktop') || event === 'push';
  const mobile = apps.includes('mobile');
  const full = (!mode || mode === 'all') && !(event === 'pull_request' && env.DRAFT === 'true');
  const fast = apps.length === 1 ? apps[0] : 'all';
  return { desktop, mobile, full, fast, container: full && (apps.includes('server') || event === 'push') };
}

if (require.main === module) {
  const result = plan(process.env);
  console.log(result);
  for (const [name, value] of Object.entries(result)) appendFileSync(process.env.GITHUB_OUTPUT, name + '=' + value + '\n');
}
module.exports = { select, lockChanges, plan };
