// Find Validate jobs on main that a pull request already passed on the same tree.
// Any doubt returns no jobs, so main runs the full validation.
const { execFileSync } = require('node:child_process');

// The supply-chain job names its artifact after the commit it checked out. For a
// pull request that is GitHub's temporary merge commit.
const TESTED_COMMIT = /^loomtv-dependency-sbom-([a-f0-9]{40})-\d+$/;

// Validate job IDs mapped to every check name that must have passed. Fast feedback
// and the supply-chain audit always run on main.
const REUSABLE_JOBS = {
  'desktop-tests': ['Desktop tests (1/2)', 'Desktop tests (2/2)'],
  workspaces: ['Remaining workspaces and repository contracts'],
  rust: ['Test and audit Rust'],
  container: ['Build and smoke test headless container'],
  'unsigned-package': ['Unsigned package smoke (macOS)', 'Unsigned package smoke (Windows)', 'Unsigned package smoke (Linux)'],
  'mobile-release': ['mobile-release / Compile unsigned Android release', 'mobile-release / Compile iOS Release for Simulator'],
};

function readGit(...args) {
  return execFileSync('git', args, { encoding: 'utf8' });
}

function readApi(endpoint) {
  const result = execFileSync('gh', ['api', 'repos/' + process.env.GITHUB_REPOSITORY + '/' + endpoint],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(result);
}

function findReusableJobs(git = readGit, api = readApi) {
  const [, ...parents] = git('rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ');
  if (parents.length !== 2) return { jobs: [], reason: 'HEAD is not a pull request merge' };
  const head = parents[1];
  const tree = git('rev-parse', 'HEAD^{tree}').trim();
  const { workflow_runs: runs } = api(`actions/workflows/validate.yml/runs?event=pull_request&head_sha=${head}&status=success&per_page=20`);
  for (const run of runs) {
    if (run.event !== 'pull_request' || run.conclusion !== 'success' || run.head_sha !== head) continue;
    const { artifacts } = api(`actions/runs/${run.id}/artifacts?per_page=100`);
    const commit = artifacts.map(artifact => TESTED_COMMIT.exec(artifact.name)?.[1]).find(Boolean);
    if (!commit || api('git/commits/' + commit).tree.sha !== tree) continue;
    const { jobs } = api(`actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
    const passed = new Set(jobs.filter(job => job.conclusion === 'success').map(job => job.name));
    // Draft runs skip this gate and some of the builds.
    if (!passed.has('Full validation')) continue;
    const reused = Object.keys(REUSABLE_JOBS).filter(id => REUSABLE_JOBS[id].every(name => passed.has(name)));
    return { jobs: reused, reason: `Validate run ${run.id} passed on the same tree` };
  }
  return { jobs: [], reason: 'No passing pull request run tested this tree' };
}

module.exports = { REUSABLE_JOBS, findReusableJobs };
