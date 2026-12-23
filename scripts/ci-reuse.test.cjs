const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const { parse } = require('yaml');
const { packageMatrix } = require('./ci-scope.cjs');
const { REUSABLE_JOBS, findReusableJobs } = require('./ci-reuse.cjs');

const [head, merge, tree] = ['a', 'b', 'c'].map(digit => digit.repeat(40));
const everyJob = Object.values(REUSABLE_JOBS).flat();

function find({ parents = ['d'.repeat(40), head], run = {}, artifact = `loomtv-dependency-sbom-${merge}-1`,
  tested = tree, passed = ['Full validation', ...everyJob], failed = [] } = {}) {
  const git = command => command === 'rev-list' ? ['e'.repeat(40), ...parents].join(' ') + '\n' : tree + '\n';
  const api = endpoint => {
    if (endpoint.startsWith('actions/workflows/validate.yml/runs?')) {
      assert.match(endpoint, new RegExp(`event=pull_request&head_sha=${head}&status=success`));
      return { workflow_runs: [{ id: 7, event: 'pull_request', conclusion: 'success', head_sha: head, ...run }] };
    }
    if (endpoint.startsWith('actions/runs/7/artifacts')) return { artifacts: artifact ? [{ name: artifact }] : [] };
    if (endpoint === 'git/commits/' + merge) return { tree: { sha: tested } };
    if (endpoint.startsWith('actions/runs/7/jobs?filter=latest')) {
      return { jobs: [...passed.map(name => ({ name, conclusion: 'success' })), ...failed.map(name => ({ name, conclusion: 'skipped' }))] };
    }
    throw Error('Unexpected endpoint ' + endpoint);
  };
  return findReusableJobs(git, api).jobs;
}

test('main reuses only jobs its pull request passed on the same tree', () => {
  assert.deepEqual(find(), Object.keys(REUSABLE_JOBS));
  const mac = 'Unsigned package smoke (macOS)';
  assert.deepEqual(find({ passed: ['Full validation', ...everyJob.filter(name => name !== mac)], failed: [mac] }),
    Object.keys(REUSABLE_JOBS).filter(id => id !== 'unsigned-package'));
});

test('main runs everything when the evidence is missing or does not match', () => {
  for (const [name, input] of Object.entries({
    'direct push or squash': { parents: ['d'.repeat(40)] },
    'different tested tree': { tested: 'f'.repeat(40) },
    'missing or expired artifact': { artifact: null },
    'different head': { run: { head_sha: merge } },
    'failed run': { run: { conclusion: 'failure' } },
    'manual run': { run: { event: 'workflow_dispatch' } },
    'draft run': { passed: everyJob },
  })) assert.deepEqual(find(input), [], name);
});

test('reusable check names match the workflows', () => {
  const read = file => parse(fs.readFileSync('.github/workflows/' + file, 'utf8'));
  const { jobs } = read('validate.yml');
  const names = {
    'desktop-tests': jobs['desktop-tests'].strategy.matrix.shard.map(shard => jobs['desktop-tests'].name.replace('${{ matrix.shard }}', shard)),
    'unsigned-package': packageMatrix(false).include.map(({ platform }) => jobs['unsigned-package'].name.replace('${{ matrix.platform }}', platform)),
    'mobile-release': Object.values(read('mobile-release-gate.yml').jobs).map(job => 'mobile-release / ' + job.name),
  };
  for (const [id, expected] of Object.entries(REUSABLE_JOBS)) {
    assert.deepEqual(names[id] ?? [jobs[id].name], expected);
    assert.ok(jobs[id].if.includes(`!contains(fromJSON(needs.scope.outputs.reused), '${id}')`), id);
  }
  const conditional = Object.keys(jobs).filter(id => jobs[id].if?.includes('outputs.reused'));
  assert.deepEqual(conditional.sort(), Object.keys(REUSABLE_JOBS).sort());
  const upload = jobs['supply-chain'].steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(upload.with.name, 'loomtv-dependency-sbom-${{ github.sha }}-${{ github.run_attempt }}');
});
