import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const manifest = fileURLToPath(new URL('./Cargo.toml', import.meta.url));
const signalExitCodes = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

function signalClient(client, signal) {
  if (!client?.pid || client.exitCode !== null || client.signalCode !== null) return;
  try {
    if (process.platform === 'win32') client.kill(signal);
    else process.kill(-client.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH')
      console.error(`[loom-gpui] Could not signal the desktop process group. ${error.message}`);
  }
}

async function main() {
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) {
    throw new Error('The GPUI development launcher supports macOS, Linux, and Windows.');
  }

  let stopSignal;
  let client;
  let killTimer;
  const signalHandlers = Object.keys(signalExitCodes).map((signal) => {
    const handler = () => {
      if (stopSignal) return;
      stopSignal = signal;
      if (client) {
        signalClient(client, 'SIGTERM');
        killTimer = setTimeout(() => signalClient(client, 'SIGKILL'), 5_000);
      }
    };
    process.on(signal, handler);
    return [signal, handler];
  });

  try {
    const environment = { ...process.env, LOOM_GPUI_NODE: process.execPath };
    if (
      process.platform === 'darwin' &&
      !environment.VLC_PLUGIN_PATH &&
      !environment.LOOMTV_LIBVLC_PATH &&
      !environment.LOOMTV_LIBVLC_PLUGIN_PATH
    ) {
      const runtime = path.join(
        repoRoot,
        'apps',
        'desktop',
        'resources',
        'libvlc',
        'darwin',
        process.arch,
        'VLC.app',
        'Contents',
        'MacOS',
      );
      if (
        await access(path.join(runtime, 'lib', 'libvlc.dylib')).then(
          () => true,
          () => false,
        )
      ) {
        environment.VLC_PLUGIN_PATH = path.join(runtime, 'plugins');
        environment.VLC_DATA_PATH ||= path.join(runtime, 'share');
      }
    }
    let executable = 'cargo';
    let args = ['run', '--locked', '--manifest-path', manifest];
    if (process.platform === 'win32') {
      const targetDir = path.join(path.dirname(manifest), 'target');
      client = spawn('cargo', ['build', '--locked', '--manifest-path', manifest, '--target-dir', targetDir], {
        stdio: 'inherit',
      });
      const status = await new Promise((resolve, reject) => {
        client.once('error', reject);
        client.once('exit', resolve);
      });
      if (stopSignal || status !== 0) return signalExitCodes[stopSignal] || status || 1;
      executable = path.join(targetDir, 'debug', 'loom-desktop-gpui.exe');
      args = [];
    }
    if (stopSignal) return signalExitCodes[stopSignal];
    client = spawn(executable, args, {
      cwd: repoRoot,
      detached: process.platform !== 'win32',
      env: environment,
      stdio: 'inherit',
    });
    return await new Promise((resolve, reject) => {
      client.once('error', (error) => {
        if (error.code === 'ENOENT') reject(new Error('Install Rust and make cargo available on PATH.'));
        else reject(error);
      });
      client.once('exit', (code, signal) =>
        resolve(signalExitCodes[stopSignal || signal] || code || (signal ? 1 : 0)),
      );
    });
  } finally {
    clearTimeout(killTimer);
    for (const [signal, handler] of signalHandlers) process.off(signal, handler);
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`[loom-gpui] ${error.message}`);
  process.exitCode = 1;
}
