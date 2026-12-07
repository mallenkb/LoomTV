const { execFileSync } = require('node:child_process');
const { mkdirSync, writeFileSync } = require('node:fs');
const { dirname, resolve } = require('node:path');

const wrapper = `#!/bin/sh
if [ -f scripts/pre-push.cjs ]; then
  exec node scripts/pre-push.cjs "$@"
fi
`;

function install(cwd = resolve(__dirname, '..')) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trimEnd();
  try {
    git('config', '--get', 'core.hooksPath');
    throw Error('Git already uses core.hooksPath. Call node scripts/pre-push.cjs "$@" from your existing hook with Git\'s standard input.');
  } catch (error) {
    if (error.status !== 1) throw error;
  }

  const hook = resolve(cwd, git('rev-parse', '--git-path', 'hooks/pre-push'));
  mkdirSync(dirname(hook), { recursive: true });
  try {
    writeFileSync(hook, wrapper, { flag: 'wx', mode: 0o755 });
  } catch (error) {
    if (error.code === 'EEXIST') throw Error('A pre-push hook already exists at ' + hook);
    throw error;
  }
  return hook;
}

if (require.main === module) {
  try {
    console.log('Installed the pre-push hook at ' + install());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { install };
