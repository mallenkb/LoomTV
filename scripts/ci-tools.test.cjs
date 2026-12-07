const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { packageMatrix } = require('./ci-scope.cjs');

test('the runner comparison only adds a distinct package job', () => {
  const normal = packageMatrix(false).include;
  assert.deepEqual(normal.map(job => job.os), ['macos-26', 'windows-latest', 'ubuntu-latest']);
  const compare = packageMatrix(true).include;
  assert.deepEqual(compare.slice(0, normal.length), normal);
  assert.equal(compare.length, normal.length + 1);
  assert.equal(new Set(compare.map(job => job.artifact)).size, compare.length);
});

test('corrupt cached downloads fail verification before adding anything to PATH', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-ci-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: root, RUNNER_TEMP: root, GITHUB_PATH: path.join(root, 'path') };
  for (const [tool, files] of [['ffmpeg', ['ffmpeg', 'ffprobe']], ['cargo-audit', ['cargo.tgz']]]) {
    const folder = path.join(root, '.cache', 'loom-ci', tool);
    fs.mkdirSync(folder, { recursive: true });
    for (const file of files) fs.writeFileSync(path.join(folder, file), 'corrupt');
    const result = spawnSync('bash', [path.join(__dirname, 'ci-tools.sh'), tool], { env, encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /FAILED/);
    assert.equal(fs.existsSync(env.GITHUB_PATH), false);
  }
});
