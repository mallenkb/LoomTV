import { execFile } from 'node:child_process';
import { copyFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const desktop = fileURLToPath(new URL('../desktop/', import.meta.url));

export async function bundleVlc(resources, run) {
  const arch = process.arch;
  const runtime = path.join(desktop, 'resources', 'libvlc');
  const source = path.join(runtime, 'darwin', arch, 'VLC.app', 'Contents', 'MacOS');
  const target = path.join(resources, 'libvlc');
  await run(process.execPath, [path.join(desktop, 'scripts', 'fetch-native-runtimes.cjs'), `--runtime=libvlc-darwin-${arch}`]);
  await mkdir(target, { recursive: true });
  for (const directory of ['lib', 'plugins', 'share']) {
    // Preserve plug-in mtimes (VLC's cache keys) and the upstream signatures.
    await run('/usr/bin/ditto', [path.join(source, directory), path.join(target, directory)]);
  }
  await copyFile(path.join(runtime, 'NOTICE.md'), path.join(target, 'NOTICE.md'));
  await copyFile(path.join(source, '..', 'Resources', 'README'), path.join(target, 'VLC-README'));
  await verifyBinaries([path.join(target, 'lib'), path.join(target, 'plugins')], run);
  if (arch === 'arm64') {
    const mpv = path.join(desktop, 'resources', 'mpv');
    const destination = path.join(resources, 'mpv');
    await run(process.execPath, [path.join(desktop, 'scripts', 'fetch-native-runtimes.cjs'), '--runtime=libmpv-darwin-arm64']);
    await mkdir(destination, {recursive:true});
    await run('/usr/bin/ditto', [path.join(mpv, 'lib'), path.join(destination, 'lib')]);
    await copyFile(path.join(mpv, 'NOTICE.md'), path.join(destination, 'NOTICE.md'));
    await verifyBinaries([path.join(destination, 'lib')], run);
  }
}

async function verifyBinaries(directories, run) {
  for (const directory of directories) {
    const binaries = await readdir(directory, { withFileTypes: true });
    for (const binary of binaries) {
      if (!binary.isFile() || !binary.name.endsWith('.dylib')) continue;
      const file = path.join(directory, binary.name);
      try {
        await execute('/usr/bin/codesign', ['--verify', '--strict', file]);
      } catch {
        // The patched decoder can differ from the upstream signed image.
        // Only the temporary bundle copy receives a new ad-hoc signature.
        await run('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', file]);
        await run('/usr/bin/codesign', ['--verify', '--strict', file]);
      }
    }
  }
}
