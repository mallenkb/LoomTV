// Run against the GitHub API or a directory of recorded run + jobs responses.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const seconds = (start, end) => Math.max(0, (Date.parse(end) - Date.parse(start)) / 1000);
function percentile(values, p) {
  if (!values.length) return null;
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
}

function measurements(runs) {
  const samples = new Map();
  function add(name, value) {
    if (!Number.isFinite(value)) return;
    if (!samples.has(name)) samples.set(name, []);
    samples.get(name).push(value);
  }
  for (const run of [...runs].sort((a, b) => b.created_at.localeCompare(a.created_at))) {
    if (!['success', 'failure'].includes(run.conclusion) || run.run_attempt !== 1) continue;
    if (run.event === 'pull_request') add('PR / result', seconds(run.created_at, run.updated_at));
    for (const job of run.jobs) {
      if (job.conclusion !== 'success') continue;
      const name = job.name;
      if (name === 'Fast feedback' && run.event === 'pull_request') {
        add('PR / fast feedback', seconds(run.created_at, job.completed_at));
      }
      // Exclude upstream dependencies where GitHub supplies job creation time.
      const wait = seconds(job.created_at, job.started_at);
      const total = seconds(job.started_at, job.completed_at);
      const setup = job.steps.filter(step => /^(Set up job|Check out|Set up (Node|pnpm)|Enable Corepack|Install (dependencies|FFmpeg|repository Rust)|Cache |Restore |Run actions\/(checkout|setup-node)|Run pnpm\/(action-setup)|Run pnpm install)/i.test(step.name)
        && step.conclusion === 'success').reduce((n, step) => n + seconds(step.started_at, step.completed_at), 0);
      add(name + ' / wait', wait);
      add(name + ' / setup', setup);
      add(name + ' / execution', Math.max(0, total - setup));
    }
  }
  return samples;
}

function report(runs) {
  const rows = ['## Validate timings in seconds', '', '| Job and phase | Samples | Median | p95 |', '|---|---:|---:|---:|'];
  const regressions = [];
  for (const [label, values] of measurements(runs)) {
    rows.push('| ' + [label, values.length, percentile(values, .5), percentile(values, .95)].join(' | ') + ' |');
    // A queue spike or a single outlier cannot fail a pull request.
    if (values.length < 15 || label.endsWith('/ wait')) continue;
    const recent = percentile(values.slice(0, 5), .5);
    const baseline = percentile(values.slice(5, 25), .5);
    if (recent > baseline * 1.3 && recent - baseline >= 15) {
      regressions.push(label + ' rose from ' + baseline + 's to ' + recent + 's');
    }
  }
  rows.push('', 'First attempts only. PR results include failures. Job timings use successful jobs. Execution includes cleanup.');
  return { markdown: rows.join('\n'), regressions };
}

function githubRuns() {
  const api = endpoint => JSON.parse(execFileSync('gh', ['api', 'repos/' + process.env.GITHUB_REPOSITORY + '/actions/' + endpoint],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
  const runs = api('workflows/validate.yml/runs?status=completed&per_page=60').workflow_runs;
  if (!runs.length) throw Error('No completed Validate runs found');
  return runs.filter(r => ['success', 'failure'].includes(r.conclusion) && r.run_attempt === 1)
    .map(r => ({ ...r, jobs: api('runs/' + r.id + '/jobs?per_page=100').jobs }));
}

if (require.main === module) {
  const dir = process.argv[2];
  const runs = dir ? fs.readdirSync(dir).filter(file => /^\d+\.json$/.test(file))
    .map(file => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))) : githubRuns();
  const { markdown, regressions } = report(runs);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n');
  console.log(markdown);
  for (const regression of regressions) console.log('::warning::' + regression);
}
module.exports = { report, measurements, percentile };
