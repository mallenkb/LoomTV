const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { parse, stringify } = require('yaml');
const { select, lockChanges, plan } = require('./ci-scope.cjs');
const { report } = require('./ci-performance.cjs');

test('automatic checks include shared code, both sides of renames and unknown paths', () => {
  assert.deepEqual(select(['apps/desktop/src/main.ts']), ['desktop']);
  assert.deepEqual(select(['apps/mobile/app.json']), ['mobile']);
  assert.deepEqual(select(['apps/mobile/old', 'apps/desktop/new']), ['mobile', 'desktop']);
  for (const file of ['packages/lan-protocol/index.ts', 'pnpm-workspace.yaml', 'new-toolchain']) {
    assert.deepEqual(select([file]), ['desktop', 'mobile', 'server', 'tv']);
  }
  assert.deepEqual(select(['apps/server/index.js']), ['server', 'desktop']);
  assert.equal(plan({ GITHUB_EVENT_NAME: 'merge_group' }).mobile, true);
  const manual = scope => plan({ GITHUB_EVENT_NAME: 'workflow_dispatch', CI_SCOPE: scope });
  assert.deepEqual(manual('desktop'), { desktop: true, mobile: false, container: false, full: false, fast: 'desktop' });
  assert.equal(manual('mobile').desktop, false);
  assert.equal(manual('all').full, true);
  assert.throws(() => manual('unknown'));
});

test('desktop lockfile changes stay scoped while shared and optional transitive changes fan out', () => {
  const ref = { version: '1' };
  const lock = {
    importers: {
      '.': {}, 'apps/tv': {}, 'apps/server': {},
      'apps/desktop': { dependencies: { video: ref, lan: { version: 'link:../../packages/lan' } } },
      'apps/mobile': { dependencies: { lan: { version: 'link:../../packages/lan' } } },
      'packages/lan': { dependencies: { network: ref } },
    },
    packages: { 'video@1': {}, 'network@1': {}, 'socket@1': {} },
    snapshots: { 'video@1': {}, 'network@1': { optionalDependencies: { socket: '1' } }, 'socket@1': {} },
  };
  const encode = obj => '---\nlockfileVersion: 9\n---\n' + stringify(obj);
  const before = encode(lock);
  lock.packages['video@1'].integrity = 'changed';
  assert.deepEqual(lockChanges(before, encode(lock)), ['desktop']);
  lock.packages['socket@1'].integrity = 'changed';
  assert.deepEqual(lockChanges(before, encode(lock)), ['desktop', 'mobile']);
  delete lock.snapshots['socket@1'];
  assert.throws(() => lockChanges(before, encode(lock)), /Unresolved/);
});

test('the required gate rejects a hidden mobile build, a missing test shard job and a failing audit', () => {
  const workflow = parse(fs.readFileSync('.github/workflows/validate.yml', 'utf8'));
  const jobs = Object.fromEntries(workflow.jobs.gate.needs.map(name => [name, { result: 'success' }]));
  jobs.scope.outputs = { desktop: 'true', mobile: 'true', full: 'true', container: 'true', fast: 'all' };
  const check = () => spawnSync('bash', ['-e', '-c', workflow.jobs.gate.steps[0].run], {
    env: { ...process.env, REQUIRE_FULL: 'true', RESULTS: JSON.stringify(jobs) },
  }).status;
  assert.equal(check(), 0);
  for (const name of ['mobile-release', 'desktop-tests', 'rust', 'workspaces', 'unsigned-package']) {
    jobs[name].result = name === 'rust' ? 'failure' : 'skipped';
    assert.equal(check(), 1, name);
    jobs[name].result = 'success';
  }
});

test('CI trend reports separate queue and setup and only flag sustained regressions', () => {
  const runs = Array.from({ length: 15 }, (_, i) => ({
    created_at: new Date(1000000 - i * 1000).toISOString(), conclusion: 'success', run_attempt: 1,
    jobs: [{ name: 'Build', conclusion: 'success', created_at: '2026-01-01T00:00:00Z',
      started_at: '2026-01-01T00:00:02Z', completed_at: i < 1 ? '2026-01-01T00:01:00Z' : '2026-01-01T00:00:20Z',
      steps: [{ name: 'Install dependencies', conclusion: 'success', started_at: '2026-01-01T00:00:02Z', completed_at: '2026-01-01T00:00:08Z' }] }],
  }));
  assert.deepEqual(report(runs).regressions, []);
  assert.match(report(runs).markdown, /Build \/ setup \| 15 \| 6 \| 6/);
  for (const run of runs.slice(0, 5)) run.jobs[0].completed_at = '2026-01-01T00:01:00Z';
  assert.deepEqual(report(runs).regressions, ['Build / execution rose from 12s to 52s']);
});
