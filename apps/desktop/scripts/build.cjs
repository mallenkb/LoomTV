const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const output = path.join(root, '.vite');
const vitePackage = require.resolve('vite-plus/package.json');
const vite = path.resolve(path.dirname(vitePackage), require(vitePackage).bin.vp);

function run(label, script, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: root, stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${label} failed (${signal || `exit ${code}`}).`));
    });
  });
}

async function build() {
  fs.mkdirSync(output, { recursive: true });
  const staging = fs.mkdtempSync(path.join(output, 'staging-'));
  const main = path.join(staging, 'main');
  const preload = path.join(staging, 'preload');
  const renderer = path.join(staging, 'renderer');

  try {
    // Main and preload share a directory in the package. Compile them into
    // separate directories and reject any overlapping output when merging.
    const builds = [['main', main], ['preload', preload], ['renderer', path.join(renderer, 'main_window')]];
    const results = await Promise.allSettled(builds.map(([name, directory]) =>
      run(name, vite, ['build', '--config', `vite.${name}.config.ts`, '--outDir', directory]),
    ));
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length > 0) throw new Error(failures.map(({ reason }) => reason.message).join('\n'));

    for (const entry of fs.readdirSync(preload)) {
      fs.cpSync(path.join(preload, entry), path.join(main, entry), {
        recursive: true, errorOnExist: true, force: false,
      });
    }
    await run('Production main verification', path.join(__dirname, 'verify-production-main.cjs'), [main]);
    fs.renameSync(main, path.join(output, 'build'));
    fs.renameSync(renderer, path.join(output, 'renderer'));
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

build().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
