const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { buildShards, parseArgs, shuffleFiles } = require('./run-desktop-tests.cjs');

const runner = require.resolve('./run-desktop-tests.cjs');

test('balance each file once and give missing measurements the median cost', () => {
  const files = ['a', 'b', 'c', 'd', 'e', 'new-file'];
  const durations = { a: 80, b: 70, c: 60, d: 50, e: 30, removed: 2500 };
  const shards = buildShards(files, 3, durations);
  assert.deepEqual(shards, [
    { files: ['a', 'e'], estimatedMs: 110 },
    { files: ['b', 'd'], estimatedMs: 120 },
    { files: ['c', 'new-file'], estimatedMs: 120 },
  ]);
  assert.deepEqual(shards.flatMap(({ files }) => files).sort(), files);
  assert.deepEqual(buildShards(files.toReversed(), 3, durations), shards);
  assert.throws(() => buildShards(files, 7, durations), /Shard count/);
});

test('seeds reproduce a shuffled order while preserving shard membership', () => {
  const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const order = shuffleFiles(files, '2026-12-07');
  assert.deepEqual(order, shuffleFiles(files, '2026-12-07'));
  assert.notDeepEqual(order, shuffleFiles(files, 'another-attempt'));
  assert.deepEqual(order.toSorted(), files);
  assert.equal(parseArgs(['--shard', '2/4', '--seed', 'replay']).index, 2);
  assert.throws(() => parseArgs(['--shard', '0/4']), /1-based/);
  assert.throws(() => parseArgs(['--write-timings', 'timings.json', '--concurrency', '2']), /timing baseline/);
});

test('the CLI lists precisely the desktop package test files across all shards', () => {
  const expected = readdirSync(join(__dirname, '../apps/desktop/tests'))
    .filter((name) => name.endsWith('.test.ts'))
    .map((name) => 'tests/' + name)
    .sort();
  const plans = [1, 2, 3, 4].map((index) => {
    const listed = spawnSync(process.execPath, [runner, '--shard', `${index}/4`, '--list'], { encoding: 'utf8' });
    assert.equal(listed.status, 0, listed.stderr);
    return JSON.parse(listed.stdout);
  });
  assert.deepEqual(plans.flatMap((plan) => plan.files).sort(), expected);
});

test('the Node test runner executes the seeded file order and reports failure status', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'loom-desktop-order-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const orderFile = join(directory, 'order.txt');
  const timings = join(directory, 'baseline.json');
  const files = ['a', 'b', 'c', 'd'].map((name) => name + '.test.cjs');
  for (const file of files) {
    writeFileSync(join(directory, file), `
      const { appendFileSync } = require('node:fs');
      const { test } = require('node:test');
      appendFileSync(${JSON.stringify(orderFile)}, ${JSON.stringify(file + '\n')});
      test(${JSON.stringify(file)}, () => {
        if (process.env.LOOM_TEST_FAIL === ${JSON.stringify(file)}) throw new Error('fixture failure');
      });
    `);
  }

  const order = shuffleFiles(files, 'verify');
  const entry = join(directory, 'execute.cjs');
  writeFileSync(entry, `
    require(${JSON.stringify(runner)}).execute(${JSON.stringify(order)}, 1, ${JSON.stringify(timings)}, ${JSON.stringify(directory)})
      .catch(error => { console.error(error); process.exitCode = 1; });
  `);
  const run = (fail) => {
    const env = { ...process.env, LOOM_TEST_FAIL: fail };
    delete env.NODE_TEST_CONTEXT;
    return spawnSync(process.execPath, [entry], { encoding: 'utf8', env });
  };
  const passed = run('');
  assert.equal(passed.status, 0, passed.stderr + passed.stdout);
  assert.deepEqual(readFileSync(orderFile, 'utf8').trim().split('\n'), order);
  const baseline = readFileSync(timings, 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(baseline).durationsMs), files);

  const failed = run(order[0]);
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stdout, /fixture failure/);
  assert.deepEqual(readFileSync(orderFile, 'utf8').trim().split('\n'), [...order, ...order]);
  assert.equal(readFileSync(timings, 'utf8'), baseline);
});
