// Run against the GitHub API or a directory of recorded runs with their jobs.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const LONG_QUEUE_SECONDS = 600;
const RUNNER_ACQUISITION_FAILURE = /\bjob was not acquired by (?:a )?runner\b/i;
const SETUP_STEP = /^(Set up job|Check out|Set up (Node|pnpm)|Enable Corepack|Install (dependencies|(?:verified )?(FFmpeg|Cargo audit)|repository Rust)|Cache |Restore |Run actions\/(checkout|setup-node)|Run pnpm\/(action-setup)|Run pnpm install)/i;

function seconds(start, end) {
  const elapsed = (Date.parse(end) - Date.parse(start)) / 1000;
  return elapsed >= 0 ? elapsed : NaN;
}

function percentile(values, p) {
  if (!values.length) return null;
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
}

function hasRunner(job) {
  return job.runner_id > 0 || Boolean(job.runner_name);
}

function capacityIncident(job) {
  if (job.conclusion === 'cancelled' && !hasRunner(job)) {
    const wait = seconds(job.created_at, job.completed_at);
    if (job.runner_acquisition_failed) return { wait, kind: 'Runner acquisition failed' };
    if (wait >= LONG_QUEUE_SECONDS) return { wait, kind: 'Cancelled without a runner' };
    return null;
  }
  const wait = seconds(job.created_at, job.started_at);
  if (hasRunner(job) && wait >= LONG_QUEUE_SECONDS) return { wait, kind: 'Long runner wait' };
  return null;
}

function summarize(runs) {
  const samples = new Map();
  const outcomes = new Map();
  const incidents = [];
  function add(name, value) {
    if (!Number.isFinite(value)) return;
    if (!samples.has(name)) samples.set(name, []);
    samples.get(name).push(value);
  }

  for (const run of [...runs].sort((a, b) => b.created_at.localeCompare(a.created_at))) {
    const attempts = run.attempts ?? [run];
    const first = attempts.find(attempt => attempt.run_attempt === 1);
    const green = attempts.find(attempt => attempt.conclusion === 'success');
    const jobs = attempts.flatMap(attempt => attempt.jobs);
    const kind = run.event ?? 'unknown';
    if (!outcomes.has(kind)) outcomes.set(kind, {
      runs: 0, cancelledRuns: 0, cancelledAttempts: 0, firstPass: 0, firstFail: 0, firstCancelled: 0,
      reruns: 0, rerunPass: 0, cancelledJobs: 0, noRunner: 0, acquisitionFailures: 0,
    });
    const counts = outcomes.get(kind);
    counts.runs += 1;
    counts.cancelledRuns += Number(run.conclusion === 'cancelled');
    counts.cancelledAttempts += attempts.filter(attempt => attempt.conclusion === 'cancelled').length;
    counts.firstPass += Number(first?.conclusion === 'success');
    counts.firstFail += Number(first?.conclusion === 'failure');
    counts.firstCancelled += Number(first?.conclusion === 'cancelled');
    counts.reruns += Number(run.run_attempt > 1);
    counts.rerunPass += Number(Boolean(first) && green?.run_attempt > 1);
    for (const job of jobs) {
      counts.cancelledJobs += Number(job.conclusion === 'cancelled');
      counts.noRunner += Number(job.conclusion === 'cancelled' && !hasRunner(job));
      counts.acquisitionFailures += Number(Boolean(job.runner_acquisition_failed));
      const incident = capacityIncident(job);
      if (incident) incidents.push({ ...incident, job, run });
    }

    if (run.event === 'pull_request') {
      if (green) add('PR / Validate time to green', seconds(run.created_at, green.updated_at));
      const gate = jobs.find(job => job.name === 'Full validation' && job.conclusion === 'success');
      if (gate) add('PR / Full validation time to green', seconds(run.created_at, gate.completed_at));
    }
    if (!['success', 'failure'].includes(first?.conclusion)) continue;
    if (run.event === 'pull_request') add('PR / first-attempt result', seconds(run.created_at, first.updated_at));
    for (const job of first.jobs) {
      if (job.conclusion !== 'success') continue;
      const name = job.name;
      if (name === 'Fast feedback' && run.event === 'pull_request') {
        add('PR / first-attempt fast feedback', seconds(run.created_at, job.completed_at));
      }
      // Job creation happens after upstream dependencies resolve.
      const wait = seconds(job.created_at, job.started_at);
      const total = seconds(job.started_at, job.completed_at);
      const setup = (job.steps ?? []).filter(step => SETUP_STEP.test(step.name) && step.conclusion === 'success')
        .reduce((sum, step) => sum + seconds(step.started_at, step.completed_at), 0);
      add(name + ' / wait', wait);
      add(name + ' / setup', setup);
      add(name + ' / execution', Math.max(0, total - setup));
    }
  }
  return { samples, outcomes, incidents };
}

function measurements(runs) {
  return summarize(runs).samples;
}

function row(values) {
  return '| ' + values.map(value => String(value).replaceAll('|', '\\|')).join(' | ') + ' |';
}

function report(runs) {
  const { samples, outcomes, incidents } = summarize(runs);
  const rows = [
    '## Validate outcomes', '',
    '| Event | Runs | Latest attempt cancelled | Cancelled attempts | First attempt passed | First attempt failed | First attempt cancelled | Runs with reruns | First passed on rerun | Jobs cancelled | Jobs cancelled without a runner | Confirmed runner acquisition failures |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const [kind, counts] of outcomes) rows.push(row([kind, ...Object.values(counts)]));
  rows.push('', 'Job counts include all recorded attempts.', '', '## Validate timings in seconds', '',
    '| Job and phase | Samples | Median | p95 |', '|---|---:|---:|---:|');
  const regressions = [];
  for (const [label, values] of samples) {
    rows.push(row([label, values.length, percentile(values, .5), percentile(values, .95)]));
    // A queue spike or a single outlier cannot fail a pull request.
    if (values.length < 15 || label.endsWith('/ wait')) continue;
    const recent = percentile(values.slice(0, 5), .5);
    const baseline = percentile(values.slice(5, 25), .5);
    if (recent > baseline * 1.3 && recent - baseline >= 15) {
      regressions.push(label + ' rose from ' + baseline + 's to ' + recent + 's');
    }
  }
  rows.push('', 'Time to green starts at the original PR run creation and includes the time between attempts. Each run contributes once per metric, when Validate or Full validation first passes. First-attempt results include successes and failures. Job timings use successful jobs from those first attempts. Execution includes cleanup.');

  rows.push('', '## Runner capacity', '');
  if (!incidents.length) rows.push('No runner acquisition failures or waits of at least 10 minutes in this sample.');
  const runnerWarnings = [];
  if (incidents.length) {
    rows.push('| Run | Attempt | Job | Runner label | Wait (s) | Outcome |', '|---|---:|---|---|---:|---|');
    for (const { job, run, wait, kind } of incidents) {
      const runLink = run.html_url ? `[${run.id}](${run.html_url})` : run.id ?? 'Recorded run';
      const jobLink = job.html_url ? `[${job.name}](${job.html_url})` : job.name;
      rows.push(row([runLink, job.run_attempt ?? run.run_attempt, jobLink, job.labels?.join(', ') || 'Unknown',
        Number.isFinite(wait) ? wait : 'Unknown', kind]));
    }
    const failures = incidents.filter(incident => incident.kind === 'Runner acquisition failed').length;
    if (failures) runnerWarnings.push(`GitHub reported ${failures} runner acquisition ${failures === 1 ? 'failure' : 'failures'}. See Runner capacity in the job summary.`);
    const longQueues = incidents.length - failures;
    if (longQueues) runnerWarnings.push(`${longQueues} ${longQueues === 1 ? 'job waited' : 'jobs waited'} at least 10 minutes for a runner. See Runner capacity in the job summary.`);
  }
  return { markdown: rows.join('\n'), regressions, runnerWarnings };
}

class ApiError extends Error {}

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

// GitHub sometimes answers large job listings with a 502.
function readWithRetry(args, read = gh, wait = pause) {
  for (const delay of [2000, 5000, null]) {
    try {
      return read(args);
    } catch (error) {
      const message = String(error.stderr || error.message).trim();
      if (delay === null || !/HTTP 5\d\d/.test(message)) throw new ApiError(message);
      wait(delay);
    }
  }
}

function githubApi(endpoint, pageKey) {
  const args = ['api', 'repos/' + process.env.GITHUB_REPOSITORY + '/' + endpoint];
  if (pageKey) args.push('--paginate', '--slurp');
  const result = JSON.parse(readWithRetry(args));
  if (pageKey === true) return result.flat();
  return pageKey ? result.flatMap(page => page[pageKey]) : result;
}

function githubRun(run, api) {
  const base = 'actions/runs/' + run.id;
  const jobs = api(base + '/jobs?filter=all&per_page=100', 'jobs');
  const attempts = [];
  for (let number = 1; number <= run.run_attempt; number += 1) {
    const attempt = number === run.run_attempt ? run : api(base + '/attempts/' + number);
    // GitHub copies inherited jobs into reruns with new IDs and old completion times.
    const attemptJobs = jobs.filter(job => {
      const inherited = number > 1 && Date.parse(job.completed_at) < Date.parse(attempt.run_started_at);
      return job.run_attempt === number && !inherited;
    });
    for (const job of attemptJobs) {
      if (job.conclusion !== 'cancelled' || hasRunner(job)) continue;
      const wait = seconds(job.created_at, job.completed_at);
      if (attempt.conclusion === 'cancelled' && !(wait >= LONG_QUEUE_SECONDS)) continue;
      const annotations = api('check-runs/' + job.id + '/annotations?per_page=100', true);
      job.runner_acquisition_failed = annotations.some(annotation => RUNNER_ACQUISITION_FAILURE.test(annotation.message));
    }
    attempts.push({ ...attempt, jobs: attemptJobs });
  }
  return { ...run, attempts };
}

function githubRuns(api = githubApi) {
  const runs = api('actions/workflows/validate.yml/runs?status=completed&per_page=60').workflow_runs;
  if (!runs.length) throw Error('No completed Validate runs found');
  const collected = [];
  const skipped = [];
  for (const run of runs) {
    try {
      collected.push(githubRun(run, api));
    } catch (error) {
      // Only transient GitHub server failures can leave an individual run out.
      // Authentication, rate limits and local failures need operator attention.
      if (!(error instanceof ApiError) || !/HTTP 5\d\d\b/.test(error.message)) throw error;
      skipped.push({ id: run.id, message: error.message.split('\n')[0] });
    }
  }
  if (!collected.length) throw Error('GitHub returned no readable Validate runs: ' + skipped[0].message);
  return { runs: collected, skipped };
}

if (require.main === module) {
  const dir = process.argv[2];
  const { runs, skipped } = dir ? { skipped: [], runs: fs.readdirSync(dir).filter(file => /^\d+\.json$/.test(file))
    .map(file => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))) } : githubRuns();
  const result = report(runs);
  const { regressions, runnerWarnings } = result;
  const coverage = skipped.length
    ? 'Included ' + runs.length + ' of ' + (runs.length + skipped.length) + ' runs. GitHub could not return runs ' +
      skipped.map(run => '#' + run.id).join(', ') + ' after three attempts.\n\n'
    : '';
  const markdown = coverage + result.markdown;
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n');
  console.log(markdown);
  const unreadable = skipped.map(run => `Skipped Validate run ${run.id} because GitHub could not return it: ${run.message}`);
  for (const warning of [...regressions, ...runnerWarnings, ...unreadable]) console.log('::warning::' + warning);
}
module.exports = { report, measurements, percentile, githubRuns, readWithRetry, ApiError };
