const { execFileSync, spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { select, lockChanges } = require('./ci-scope.cjs');

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

function readGit(...args) {
  try {
    return git(...args).trimEnd();
  } catch (error) {
    if (Number.isInteger(error.status)) return '';
    throw error;
  }
}

function branchUpdates(input) {
  const updates = [];
  for (const line of input.trim().split('\n').filter(Boolean)) {
    const [, tip, ref, previous] = line.split(' ');
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tip) || tip.length !== previous?.length || !/^[0-9a-f]+$/.test(previous)) {
      throw Error('Git sent an invalid pre-push update.');
    }
    if (ref.startsWith('refs/heads/') && !/^0+$/.test(tip)) updates.push({ tip, ref, previous });
  }
  return updates;
}

function findBase({ tip, previous }, remote) {
  const previousCommit = readGit('rev-parse', '--quiet', '--verify', previous + '^{commit}');
  if (previousCommit) return previousCommit;
  const trackingBranch = readGit('rev-parse', '--quiet', '--verify', `refs/remotes/${remote}/HEAD^{commit}`) ||
    readGit('rev-parse', '--quiet', '--verify', `refs/remotes/${remote}/main^{commit}`);
  const common = trackingBranch && readGit('merge-base', tip, trackingBranch);
  return common || git('hash-object', '-t', 'tree', '--stdin').trimEnd();
}

function checksFor(apps) {
  const desk = ['--filter', 'loom-media-server-desktop'];
  const mobile = ['--filter', '@loom-media-server/mobile'];
  if (apps.length === 1) {
    if (apps[0] === 'desktop') return [[...desk, 'lint'], [...desk, 'typecheck']];
    if (apps[0] === 'mobile') return [[...mobile, 'lint'], [...mobile, 'typecheck']];
    if (apps[0] === 'tv') return [['--filter', '@loom-media-server/tv', 'typecheck']];
  }
  return [['lint'], ['typecheck']];
}

function run(command, args) {
  const result = spawnSync(command, args, { stdio: ['ignore', 'inherit', 'inherit'] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`Failed to run ${command} ${args.join(' ')}.`);
}

function checkPush(input, remote) {
  const updates = branchUpdates(input);
  if (!updates.length) return;

  const head = git('rev-parse', 'HEAD').trimEnd();
  const apps = new Set();
  let workflowPolicy = false;
  for (const update of updates) {
    const { tip, ref } = update;
    const base = findBase(update, remote);
    run('git', ['diff', '--check', '--no-ext-diff', base, tip, '--']);
    if (tip !== head) {
      console.log('Pre-push checked whitespace for ' + ref + '. Source checks use the checked-out worktree.');
      continue;
    }
    const paths = git('diff', '--name-only', '--no-renames', '-z', base, tip, '--').split('\0').filter(Boolean);
    if (!paths.length) continue;
    const targets = select(paths, () => {
      try {
        return lockChanges(git('show', base + ':pnpm-lock.yaml'), git('show', tip + ':pnpm-lock.yaml'));
      } catch {
        // A new or unavailable lockfile can't establish a narrower scope.
        return select([]);
      }
    });
    for (const app of targets) apps.add(app);
    workflowPolicy ||= paths.some(path => path.startsWith('.github/workflows/') || path.startsWith('scripts/verify-workflow-policy'));
  }

  if (workflowPolicy) run('corepack', ['pnpm', 'verify:workflow-policy']);
  if (!apps.size) return;
  console.log('Running pre-push source checks in the current worktree.');
  for (const check of checksFor([...apps])) run('corepack', ['pnpm', ...check]);
}

if (require.main === module) {
  try {
    checkPush(readFileSync(0, 'utf8'), process.argv[2]);
  } catch (error) {
    console.error('Pre-push checks failed. ' + error.message);
    process.exitCode = 1;
  }
}

module.exports = { branchUpdates, checksFor };
