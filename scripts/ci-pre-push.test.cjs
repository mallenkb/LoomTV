const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { delimiter, join } = require('node:path');
const { test } = require('node:test');
const { branchUpdates, checksFor } = require('./pre-push.cjs');

const hook = join(__dirname, 'pre-push.cjs');
const installer = join(__dirname, 'install-pre-push.cjs');

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'loomtv pre-push-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const run = (command, args, input) => spawnSync(command, args, { cwd, env, encoding: 'utf8', input });
  const git = (...args) => {
    const result = run('git', args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '--quiet');
  return { cwd, env, git, node: (args, input) => run(process.execPath, args, input), run };
}

test('pre-push reads branch updates and ignores deletions and tag pushes', () => {
  const tip = '1'.repeat(40);
  const prior = '2'.repeat(40);
  const zero = '0'.repeat(40);
  const updates = [
    `refs/heads/work ${tip} refs/heads/work ${prior}`,
    `HEAD ${tip} refs/heads/new ${zero}`,
    `(delete) ${zero} refs/heads/old ${prior}`,
    `refs/tags/v1 ${tip} refs/tags/v1 ${zero}`,
  ].join('\n');
  assert.deepEqual(branchUpdates(updates), [
    { tip, ref: 'refs/heads/work', previous: prior },
    { tip, ref: 'refs/heads/new', previous: zero },
  ]);
  assert.throws(() => branchUpdates('not a ref update'), /invalid pre-push update/);
  assert.deepEqual(checksFor(['desktop']), [
    ['--filter', 'loom-media-server-desktop', 'lint'],
    ['--filter', 'loom-media-server-desktop', 'typecheck'],
  ]);
  assert.deepEqual(checksFor(['desktop', 'server']), [['lint'], ['typecheck']]);
});

test('installation preserves existing hooks and custom hooksPath', t => {
  const { cwd, git, node, run } = fixture(t);
  const install = () => node(['-e', 'require(process.argv[1]).install(process.cwd())', installer]);
  git('config', 'core.hooksPath', 'custom-hooks');
  assert.match(install().stderr, /already uses core.hooksPath/);
  git('config', '--unset', 'core.hooksPath');
  assert.equal(install().status, 0);
  const file = join(cwd, '.git/hooks/pre-push');
  const original = readFileSync(file, 'utf8');
  assert.match(install().stderr, /pre-push hook already exists/);
  assert.equal(readFileSync(file, 'utf8'), original);

  mkdirSync(join(cwd, 'scripts'));
  writeFileSync(join(cwd, 'scripts/pre-push.cjs'), `process.stdout.write(require('node:fs').readFileSync(0));`);
  const result = run(file, ['origin', 'local-remote'], 'hook input');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'hook input');
});

test('pre-push checks the first pushed branch against an empty tree', t => {
  const { cwd, git, node } = fixture(t);
  writeFileSync(join(cwd, 'example.txt'), 'trailing space \n');
  git('add', 'example.txt');
  git('-c', 'user.name=CI Test', '-c', 'user.email=ci@example.com', 'commit', '--quiet', '-m', 'Initial');
  const tip = git('rev-parse', 'HEAD');
  const result = node([hook, 'origin'], `HEAD ${tip} refs/heads/main ${'0'.repeat(tip.length)}\n`);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /example\.txt:1: trailing whitespace/);
});

test('pre-push runs the lint and type checks for a changed desktop file', t => {
  const { cwd, env, git, node } = fixture(t);
  const commit = description => git('-c', 'user.name=CI Test', '-c', 'user.email=ci@example.com', 'commit', '--quiet', '-m', description);
  writeFileSync(join(cwd, 'README.md'), '# Test\n');
  git('add', 'README.md');
  commit('Initial');
  const previous = git('rev-parse', 'HEAD');
  mkdirSync(join(cwd, 'apps/desktop/src'), { recursive: true });
  writeFileSync(join(cwd, 'apps/desktop/src/renderer.tsx'), 'export {};\n');
  git('add', 'apps/desktop/src/renderer.tsx');
  commit('Update desktop');
  const tip = git('rev-parse', 'HEAD');

  mkdirSync(join(cwd, 'bin'));
  writeFileSync(join(cwd, 'bin/corepack'), '#!/bin/sh\nprintf "%s\\n" "$*"\n', { mode: 0o755 });
  env.PATH = [join(cwd, 'bin'), env.PATH].join(delimiter);
  const result = node([hook, 'origin'], `HEAD ${tip} refs/heads/main ${previous}\n`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /pnpm --filter loom-media-server-desktop lint\n/);
  assert.match(result.stdout, /pnpm --filter loom-media-server-desktop typecheck\n/);
});
