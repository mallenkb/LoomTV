const { createHash } = require('node:crypto');
const { readdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join, relative, resolve, sep } = require('node:path');
const { pipeline } = require('node:stream/promises');
const { run } = require('node:test');
const { spec } = require('node:test/reporters');

const DESKTOP = resolve(__dirname, '../apps/desktop');
const DEFAULT_BASELINE = join(__dirname, 'desktop-test-timings.json');
const DEFAULT_DURATION_MS = 250;

function parseArgs(args) {
  const options = { index: 1, count: 1, baseline: DEFAULT_BASELINE, list: false };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--list') {
      options.list = true;
      continue;
    }
    if (flag === '--help') return { help: true };
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}.`);
    switch (flag) {
      case '--shard': {
        const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value);
        if (!match) throw new Error('Use --shard INDEX/COUNT with 1-based indexes.');
        options.index = Number(match[1]);
        options.count = Number(match[2]);
        if (!Number.isSafeInteger(options.count) || options.index > options.count) {
          throw new Error('Shard index must be between 1 and the shard count.');
        }
        break;
      }
      case '--seed': options.seed = value; break;
      case '--baseline': options.baseline = resolve(value); break;
      case '--write-timings': options.writeTimings = resolve(value); break;
      case '--concurrency':
        options.concurrency = Number(value);
        if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(options.concurrency)) {
          throw new Error('Concurrency must be a positive integer.');
        }
        break;
      default: throw new Error(`Unknown option ${flag}.`);
    }
  }

  if (options.writeTimings && (options.list || options.count > 1 || (options.concurrency ?? 1) !== 1)) {
    throw new Error('For a complete timing baseline, run all files with concurrency 1.');
  }
  return options;
}

function loadBaseline(path) {
  let baseline;
  try {
    baseline = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (path === DEFAULT_BASELINE && error.code === 'ENOENT') return {};
    throw error;
  }

  if (baseline?.version !== 1 || !baseline.durationsMs || typeof baseline.durationsMs !== 'object'
    || Array.isArray(baseline.durationsMs)) {
    throw new Error(`Invalid duration baseline in ${path}.`);
  }
  for (const [file, duration] of Object.entries(baseline.durationsMs)) {
    if (!Number.isFinite(duration) || duration <= 0) throw new Error(`Invalid duration for ${file} in ${path}.`);
  }
  return baseline.durationsMs;
}

function buildShards(files, count, durationsMs) {
  if (!Number.isInteger(count) || count < 1 || count > files.length) {
    throw new Error(`Shard count must be between 1 and the ${files.length} discovered test files.`);
  }
  const measured = files.map((file) => durationsMs[file]).filter(Number.isFinite).sort((a, b) => a - b);
  const fallback = measured[Math.floor(measured.length / 2)] ?? DEFAULT_DURATION_MS;
  const ranked = [...files].sort((a, b) => (durationsMs[b] ?? fallback) - (durationsMs[a] ?? fallback)
    || (a < b ? -1 : a > b ? 1 : 0));
  const shards = Array.from({ length: count }, () => ({ files: [], estimatedMs: 0 }));
  for (const file of ranked) {
    const lightest = shards.reduce((best, shard) => shard.estimatedMs < best.estimatedMs ? shard : best);
    lightest.files.push(file);
    lightest.estimatedMs += durationsMs[file] ?? fallback;
  }
  return shards;
}

function shuffleFiles(files, seed) {
  const shuffled = [...files];
  let state = createHash('sha256').update(seed).digest().readUInt32LE();
  for (let i = shuffled.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = Math.floor((state / 0x100000000) * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

async function execute(files, concurrency, writeTimings, directory = DESKTOP) {
  const fileSet = new Set(files);
  const started = new Map();
  const durations = new Map();
  let success;
  process.chdir(directory);
  const cwd = process.cwd();
  const stream = run({
    files,
    concurrency,
    execArgv: ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON'],
  });

  if (writeTimings) {
    stream.on('test:dequeue', (data) => {
      // The outer event names the entry file, before its isolated process loads imports.
      if (data.nesting === 0 && fileSet.has(data.name) && !started.has(data.name)) {
        started.set(data.name, performance.now());
      }
    });
  }
  stream.on('test:summary', (data) => {
    if (!data.file && !data.entryFile) {
      success = data.success;
    } else if (writeTimings) {
      const name = relative(cwd, resolve(data.entryFile ?? data.file)).split(sep).join('/');
      const start = started.get(name);
      if (start !== undefined && !durations.has(name)) {
        durations.set(name, Math.max(1, Math.round(performance.now() - start)));
      }
    }
  });
  await pipeline(stream.compose(spec), process.stdout, { end: false });
  if (success !== true) {
    process.exitCode = 1;
    return;
  }

  if (writeTimings) {
    if (durations.size !== files.length) throw new Error('The test runner did not report timings for every file.');
    const baseline = {
      version: 1,
      platform: `${process.platform}-${process.arch}`,
      node: process.versions.node,
      durationsMs: Object.fromEntries([...durations].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
    };
    writeFileSync(writeTimings, JSON.stringify(baseline, null, 2) + '\n');
  }
}

async function main(args) {
  const options = parseArgs(args);
  if (options.help) {
    console.log('Usage: node scripts/run-desktop-tests.cjs [--shard INDEX/COUNT] [--seed SEED] [--baseline PATH] [--write-timings PATH] [--list] [--concurrency COUNT]');
    return;
  }
  const files = readdirSync(join(DESKTOP, 'tests'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.ts'))
    .map((entry) => `tests/${entry.name}`)
    .sort();
  const shard = buildShards(files, options.count, loadBaseline(options.baseline))[options.index - 1];
  const ordered = options.seed === undefined ? shard.files.sort() : shuffleFiles(shard.files, options.seed);
  const concurrency = options.concurrency ?? (options.seed !== undefined || options.writeTimings ? 1 : true);
  if (options.list) {
    console.log(JSON.stringify({ shard: `${options.index}/${options.count}`, estimatedMs: shard.estimatedMs, seed: options.seed, files: ordered }, null, 2));
    return;
  }
  console.error(`Desktop tests shard ${options.index}/${options.count} (${ordered.length} files, ${shard.estimatedMs} ms estimated work)${options.seed === undefined ? '' : `, seed ${JSON.stringify(options.seed)}`}`);
  await execute(ordered, concurrency, options.writeTimings);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { buildShards, execute, parseArgs, shuffleFiles };
