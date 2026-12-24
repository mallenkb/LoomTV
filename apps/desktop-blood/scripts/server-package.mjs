// Stage the runtime tree without workspace links. Portable builds use Node on PATH.
import { syncProfile } from './server-sync.mjs';
import { execFileSync } from 'node:child_process';
import { cpSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const source = resolve(import.meta.dirname, '../..');
const portable = process.argv[2] === '--portable';
const app = process.argv[portable ? 3 : 2];
if (!app || (!portable && (!app.endsWith('.app') || process.platform !== 'darwin' || process.arch !== 'arm64'))) {
  throw new Error('Pass the staging .app path on an Apple Silicon Mac.');
}
const runtime = join(app, 'Contents', 'Resources', 'Server');
mkdirSync(runtime, { recursive: true });
if (!portable) {
  const helpers = join(app, 'Contents', 'Helpers');
  const binary = join(helpers, 'loom-node');
  const linked = execFileSync('/usr/bin/otool', ['-L', process.execPath], { encoding: 'utf8' });
  for (const line of linked.trimEnd().split('\n').slice(1)) {
    if (!/^\s*\/(System\/Library|usr\/lib)\//.test(line)) {
      throw new Error('Build with the standalone Node distribution. The current node links external libraries.');
    }
  }
  mkdirSync(helpers, { recursive: true });
  copyFileSync(process.execPath, binary);
  copyFileSync(resolve(dirname(process.execPath), '../LICENSE'), join(runtime, 'NODE-LICENSE'));
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', binary]);
}

const copy = (from, to) => cpSync(from, join(runtime, to), { recursive: true, dereference: true });
const server = join(source, 'server');
for (const part of ['package.json', 'src']) copy(join(server, part), 'server/' + part);
for (const asset of ['admin.html', 'lucide-icons.svg']) {
  const path = 'desktop/src/headless/' + asset;
  copy(join(source, path), path);
}
const require = createRequire(join(server, 'package.json'));
const dependencies = require('./package.json').dependencies;
for (const [name, version] of Object.entries(dependencies)) {
  const dest = 'node_modules/' + name;
  if (name === 'hls.js') {
    const root = dirname(dirname(require.resolve('hls.js/dist/hls.min.js')));
    if (JSON.parse(readFileSync(join(root, 'package.json'))).version !== version) throw new Error('Reinstall the locked hls.js version.');
    for (const part of ['package.json', 'LICENSE', 'dist/hls.min.js']) copy(join(root, part), dest + '/' + part);
  } else if (name.startsWith('@loom-media-server/') && version === 'workspace:*') {
    const root = resolve(source, '../packages', name.split('/')[1]);
    for (const part of ['package.json', 'src']) copy(join(root, part), dest + '/' + part);
  } else {
    throw new Error('Add the new runtime dependency to server-package.mjs: ' + name);
  }
}
const identity = readFileSync(join(source, 'desktop/src/main/lanTlsIdentity.ts'), 'utf8');
writeFileSync(join(runtime, 'identity.mjs'), stripTypeScriptTypes(identity));
copy(join(import.meta.dirname, 'server-runtime.mjs'), 'start.mjs');
writeFileSync(join(runtime, 'sync.js'), syncProfile.toString());
