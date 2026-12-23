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
  assert.deepEqual(select(['apps/desktop/src/headless/admin.html']), ['server', 'desktop']);
  assert.equal(plan({ GITHUB_EVENT_NAME: 'merge_group' }).mobile, true);
  const manual = scope => plan({ GITHUB_EVENT_NAME: 'workflow_dispatch', CI_SCOPE: scope });
  const desktop = manual('desktop');
  assert.equal(desktop.fast, 'desktop');
  assert.equal(desktop.desktop, true);
  assert.equal(desktop.desktopTests, true);
  assert.equal(desktop.rust, true);
  assert.equal(desktop.mobile, false);
  assert.equal(desktop.container, false);
  assert.equal(desktop.full, false);
  assert.equal(manual('mobile').desktop, false);
  assert.equal(manual('all').full, true);
  assert.throws(() => manual('unknown'));
});

test('draft desktop PRs select source checks and only the relevant integration jobs', () => {
  const base = '1'.repeat(40);
  const draft = { GITHUB_EVENT_NAME: 'pull_request', DRAFT: 'true', BASE_SHA: base };
  const cases = [
    { paths: ['apps/desktop/src/pages/Home.tsx'], fast: 'desktop-renderer', desktopTests: false, rust: false },
    { paths: ['apps/desktop/src/preload.ts'], fast: 'desktop-main', desktopTests: true, rust: false },
    { paths: ['apps/desktop/native/scanner/src/main.rs'], fast: 'desktop-native', desktopTests: true, rust: true },
    { paths: ['apps/desktop/native/libmpv/render-bridge/src/main.m'], fast: 'desktop-native', desktopTests: true, rust: false },
    { paths: ['rust-toolchain.toml'], fast: 'desktop-native', desktopTests: true, rust: true },
    { paths: ['apps/desktop/src/shared/ipcContract.ts'], fast: 'desktop', desktopTests: true, rust: true },
    { paths: ['apps/desktop/src/pages/Home.tsx', 'apps/desktop/src/main/startup.ts'], fast: 'desktop', desktopTests: true, rust: false },
    { paths: ['apps/desktop/src/pages/Home.tsx', 'apps/mobile/app.json'], fast: 'all', desktopTests: true, rust: false },
    { paths: ['apps/desktop/src/headless/admin.html'], fast: 'all', desktopTests: true, rust: true },
    { paths: ['src/main/unknown.ts'], fast: 'all', desktopTests: true, rust: true },
  ];
  for (const { paths, fast, desktopTests, rust } of cases) {
    const diff = (...args) => {
      assert.deepEqual(args, ['diff', '--name-only', '--no-renames', '-z', base, 'HEAD']);
      return paths.join('\0') + '\0';
    };
    const result = plan(draft, diff);
    assert.deepEqual([result.fast, result.desktopTests, result.rust], [fast, desktopTests, rust], paths.join(', '));
    assert.equal(result.full, false);
    const ready = plan({ ...draft, DRAFT: 'false' }, diff);
    assert.equal(ready.full, true);
    assert.equal(ready.desktopTests, true);
    assert.equal(ready.rust, true);
  }
});

test('main pushes and merge groups keep release validation coverage', () => {
  const base = '1'.repeat(40);
  const mobile = plan({ GITHUB_EVENT_NAME: 'push', BASE_SHA: base }, () => 'apps/mobile/app.json\0');
  assert.equal(mobile.fast, 'mobile');
  for (const scope of [mobile, plan({ GITHUB_EVENT_NAME: 'merge_group' })]) {
    for (const key of ['desktop', 'desktopTests', 'rust', 'mobile', 'full', 'container']) assert.equal(scope[key], true, key);
  }
  const compare = { GITHUB_EVENT_NAME: 'workflow_dispatch', COMPARE_MACOS: 'true' };
  assert.equal(plan({ ...compare, CI_SCOPE: 'desktop' }).runnerBenchmark, true);
  assert.equal(plan({ ...compare, CI_SCOPE: 'mobile' }).runnerBenchmark, false);
  assert.equal(plan({ ...compare, GITHUB_EVENT_NAME: 'push', BASE_SHA: base }, () => 'apps/desktop/index.html').runnerBenchmark, false);
});

test('release notes and docs add no builds of their own', () => {
  const base = '1'.repeat(40);
  const change = (event, ...paths) => plan({ GITHUB_EVENT_NAME: event, BASE_SHA: base }, () => paths.join('\0') + '\0');
  const release = change('pull_request', 'CHANGELOG.md', 'apps/desktop/package.json', 'docs/releases/v2.0.44.md');
  assert.deepEqual([release.desktop, release.mobile, release.fast], [true, false, 'desktop']);
  const docs = change('pull_request', 'README.md', 'docs/ci.md');
  assert.deepEqual([docs.fast, docs.full, docs.desktopTests], ['docs', true, true]);
  assert.deepEqual([docs.desktop, docs.mobile, docs.rust, docs.container], [false, false, false, false]);
  assert.equal(change('push', 'docs/ci.md').desktop, true);
  for (const file of ['THIRD_PARTY_NOTICES.md', 'new-docs/ci.md']) assert.equal(change('pull_request', file).mobile, true, file);
  assert.equal(plan({ GITHUB_EVENT_NAME: 'pull_request', BASE_SHA: base }, () => '').mobile, true);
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
  jobs.scope.outputs = { desktop: 'true', mobile: 'true', full: 'true', container: 'true', fast: 'all', reused: '[]' };
  const check = (event = 'pull_request') => spawnSync('bash', ['-e', '-c', workflow.jobs.gate.steps[0].run], {
    env: { ...process.env, REQUIRE_FULL: 'true', EVENT: event, RESULTS: JSON.stringify(jobs) },
  }).status;
  assert.equal(check(), 0);
  for (const name of ['mobile-release', 'desktop-tests', 'rust', 'workspaces', 'unsigned-package']) {
    jobs[name].result = name === 'rust' ? 'failure' : 'skipped';
    assert.equal(check(), 1, name);
    jobs[name].result = 'success';
  }
  jobs.scope.outputs.reused = '["unsigned-package"]';
  jobs['unsigned-package'].result = 'skipped';
  assert.equal(check('push'), 0);
  assert.equal(check('pull_request'), 1);
  jobs['unsigned-package'].result = 'failure';
  assert.equal(check('push'), 1);
  jobs['unsigned-package'].result = 'success';
  jobs.rust.result = 'skipped';
  assert.equal(check('push'), 1);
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
