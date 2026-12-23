const assert = require('node:assert/strict');
const test = require('node:test');
const { ApiError, githubRuns, measurements, readWithRetry, report } = require('./ci-performance.cjs');

const time = seconds => new Date(Date.UTC(2026, 11, 7) + seconds * 1000).toISOString();

function run(conclusion, run_attempt, started, ended, jobs) {
  return { id: 123, event: 'pull_request', conclusion, run_attempt, created_at: time(0),
    run_started_at: time(started), updated_at: time(ended), jobs };
}

function job(name, run_attempt, created, started, ended, extra = {}) {
  return { name, run_attempt, conclusion: 'success', runner_id: 123, created_at: time(created),
    started_at: time(started), completed_at: time(ended), ...extra };
}

test('a rerun preserves first-attempt timings and includes retry delays in time to green', () => {
  const first = run('failure', 1, 0, 120, [job('Fast feedback', 1, 18, 20, 90)]);
  const second = run('cancelled', 2, 130, 210, []);
  const third = run('success', 3, 300, 500, [job('Full validation', 3, 495, 496, 498)]);
  const fourth = run('failure', 4, 700, 900, []);
  const recorded = { ...fourth, attempts: [first, second, third, fourth] };
  const observed = measurements([recorded]);
  assert.deepEqual(observed.get('PR / first-attempt result'), [120]);
  assert.deepEqual(observed.get('PR / first-attempt fast feedback'), [90]);
  assert.deepEqual(observed.get('PR / Validate time to green'), [500]);
  assert.deepEqual(observed.get('PR / Full validation time to green'), [498]);
  assert.deepEqual(observed.get('Fast feedback / wait'), [2]);
  assert.equal(observed.has('Full validation / wait'), false);
  assert.match(report([recorded]).markdown, /pull_request \| 1 \| 0 \| 1 \| 0 \| 1 \| 0 \| 1 \| 1 \| 0 \| 0 \| 0/);
});

test('cancelled PR runs appear in outcomes without a green timing', () => {
  const recorded = run('cancelled', 1, 0, 50, [
    job('Full validation', 1, 49, 49, 50, { conclusion: 'cancelled', runner_id: 0 }),
  ]);
  assert.deepEqual([...measurements([recorded])], []);
  const result = report([recorded]);
  assert.match(result.markdown, /pull_request \| 1 \| 1 \| 1 \| 0 \| 0 \| 1 \| 0 \| 0 \| 1 \| 1 \| 0/);
  assert.deepEqual(result.runnerWarnings, []);
});

test('first-attempt setup includes verified downloads and caches', () => {
  const setupNames = ['Cache FFmpeg and FFprobe downloads', 'Install verified FFmpeg and FFprobe',
    'Cache Cargo audit download', 'Install verified Cargo audit', 'Cache electron-builder packaging tools'];
  const steps = setupNames.map((name, index) => ({ name, conclusion: 'success',
    started_at: time(2 + index), completed_at: time(3 + index) }));
  const recorded = run('success', 1, 0, 30, [job('Build', 1, 1, 2, 18, { steps })]);
  const observed = measurements([recorded]);
  assert.deepEqual(observed.get('Build / setup'), [5]);
  assert.deepEqual(observed.get('Build / execution'), [11]);
});

test('GitHub collection keeps real attempts and distinguishes long waits from confirmed capacity failures', () => {
  const first = run('failure', 1, 0, 1050);
  const second = run('success', 2, 1090, 1600);
  const configuredJobs = [
    job('iOS compile', 1, 30, 30, 932, { id: 10, conclusion: 'cancelled', runner_id: 0, labels: ['macos-26'] }),
    job('iOS release', 1, 30, 30, 932, { id: 11, conclusion: 'cancelled', runner_id: 0, labels: ['macos-26'] }),
    job('macOS package', 1, 32, 634, 1010, { id: 12, labels: ['macos-26'] }),
    job('iOS release', 2, 1092, 1095, 1500, { id: 13 }),
    job('Full validation', 2, 1590, 1592, 1599, { id: 14 }),
    job('iOS compile', 2, 1092, 30, 932, { id: 15, conclusion: 'cancelled', runner_id: 0 }),
    job('macOS package', 2, 1092, 634, 1010, { id: 16, labels: ['macos-26'] }),
  ];
  const endpoints = new Map([
    ['actions/workflows/validate.yml/runs?status=completed&per_page=60', { workflow_runs: [second] }],
    ['actions/runs/123/attempts/1', first],
    ['actions/runs/123/jobs?filter=all&per_page=100', configuredJobs],
    ['check-runs/10/annotations?per_page=100', [{ message: 'The job was not acquired by Runner of type hosted even after multiple attempts' }]],
    ['check-runs/11/annotations?per_page=100', [{ message: 'The workflow was cancelled' }]],
  ]);
  const requests = [];
  const { runs: collected, skipped } = githubRuns((endpoint, pagination) => {
    assert.ok(endpoints.has(endpoint), endpoint);
    requests.push([endpoint, pagination]);
    return endpoints.get(endpoint);
  });
  assert.deepEqual(skipped, []);
  assert.equal(requests.length, endpoints.size);
  assert.deepEqual(requests.filter(([endpoint]) => endpoint.includes('annotations')).map(([, pagination]) => pagination), [true, true]);
  assert.deepEqual(collected[0].attempts.map(attempt => attempt.jobs.map(entry => entry.id)), [[10, 11, 12], [13, 14]]);
  const result = report(collected);
  assert.match(result.markdown, /pull_request \| 1 \| 0 \| 0 \| 0 \| 1 \| 0 \| 1 \| 1 \| 2 \| 2 \| 1/);
  assert.match(result.markdown, /iOS compile \| macos-26 \| 902 \| Runner acquisition failed/);
  assert.match(result.markdown, /iOS release \| macos-26 \| 902 \| Cancelled without a runner/);
  assert.match(result.markdown, /macOS package \| macos-26 \| 602 \| Long runner wait/);
  assert.match(result.markdown, /PR \/ Validate time to green \| 1 \| 1600 \| 1600/);
  assert.match(result.markdown, /PR \/ Full validation time to green \| 1 \| 1599 \| 1599/);
  assert.match(result.markdown, /PR \/ first-attempt result \| 1 \| 1050 \| 1050/);
  assert.match(result.runnerWarnings[0], /1 runner acquisition failure/);
  assert.match(result.runnerWarnings[1], /2 jobs waited at least 10 minutes/);
});

test('server errors are retried and other errors are not', () => {
  const failure = message => Object.assign(Error('Command failed'), { stderr: message });
  const waits = [];
  let calls = 0;
  const flaky = () => {
    calls += 1;
    if (calls < 3) throw failure('gh: Server Error (HTTP 502)');
    return 'ok';
  };
  assert.equal(readWithRetry([], flaky, ms => waits.push(ms)), 'ok');
  assert.deepEqual(waits, [2000, 5000]);
  calls = 0;
  const failing = message => () => { calls += 1; throw failure(message); };
  assert.throws(() => readWithRetry([], failing('gh: Server Error (HTTP 502)'), () => {}), ApiError);
  assert.equal(calls, 3);
  calls = 0;
  assert.throws(() => readWithRetry([], failing('gh: Not Found (HTTP 404)'), () => {}), ApiError);
  assert.equal(calls, 1);
});

test('an unreadable run is skipped while a script error or a total outage still fails', () => {
  const listed = [{ ...run('success', 1, 0, 60), id: 1 }, { ...run('success', 1, 0, 60), id: 2 }];
  const api = broken => endpoint => {
    if (endpoint.startsWith('actions/workflows/')) return { workflow_runs: listed };
    if (broken.some(id => endpoint.startsWith(`actions/runs/${id}/`))) throw new ApiError('gh: Server Error (HTTP 502)');
    return [];
  };
  const { runs, skipped } = githubRuns(api([1]));
  assert.deepEqual(runs.map(entry => entry.id), [2]);
  assert.deepEqual(skipped, [{ id: 1, message: 'gh: Server Error (HTTP 502)' }]);
  assert.throws(() => githubRuns(api([1, 2])), /no readable Validate runs/);
  assert.throws(() => githubRuns(endpoint => {
    if (endpoint.startsWith('actions/workflows/')) return { workflow_runs: listed };
    if (endpoint.startsWith('actions/runs/2/')) throw new ApiError('gh: Forbidden (HTTP 403)');
    return [];
  }), /HTTP 403/);
  assert.throws(() => githubRuns(endpoint => {
    if (endpoint.startsWith('actions/workflows/')) return { workflow_runs: listed };
    throw TypeError('bug');
  }), TypeError);
});
