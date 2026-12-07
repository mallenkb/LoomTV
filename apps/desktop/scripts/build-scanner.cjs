const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { homedir } = require('node:os');
const root = path.resolve(__dirname, '..');
const targets = {
  'darwin-arm64': 'aarch64-apple-darwin', 'darwin-x64': 'x86_64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-gnu', 'linux-arm64': 'aarch64-unknown-linux-gnu',
  'win32-x64': 'x86_64-pc-windows-msvc', 'win32-arm64': 'aarch64-pc-windows-msvc',
};
function buildScanner(platform = process.platform, arch = process.arch) {
  const target = targets[`${platform}-${arch}`];
  if (!target) throw new Error(`Unsupported scanner target: ${platform}-${arch}`);
  const executable = platform === 'win32' ? 'loom-scanner.exe' : 'loom-scanner';
  const destination = path.join(root, 'resources/scanner', `${platform}-${arch}`);
  fs.mkdirSync(destination, { recursive: true });
  const binary = path.join(destination, executable);

  // Only the unsigned CI job opts in. Release builds always go through Cargo.
  const id = process.env.GITHUB_WORKFLOW === 'Validate' && process.env.LOOMTV_UNSIGNED_SCANNER_CACHE;
  const cache = id && path.join(homedir(), '.cache', 'loom-scanner-packages', target);
  const checksum = bytes => createHash('sha256').update(id).update(target).update(bytes).digest('hex');
  if (cache && fs.existsSync(cache)) {
    const bytes = fs.readFileSync(cache);
    if (fs.readFileSync(cache + '.sha256', 'utf8') !== checksum(bytes)) {
      throw Error('Invalid cached scanner for ' + target);
    }
    fs.writeFileSync(binary, bytes);
    console.log('Restored verified scanner for ' + target);
  } else {
    if (platform !== process.platform || arch !== process.arch) execFileSync('rustup', ['target', 'add', target], { stdio: 'inherit' });
    const crate = path.join(root, 'native/scanner');
    execFileSync('cargo', ['build', '--locked', '--release', '--manifest-path', path.join(crate, 'Cargo.toml'), '--target', target], { stdio: 'inherit' });
    fs.copyFileSync(path.join(crate, 'target', target, 'release', executable), binary);
    if (cache) {
      const bytes = fs.readFileSync(binary);
      fs.mkdirSync(path.dirname(cache), { recursive: true });
      fs.writeFileSync(cache, bytes);
      fs.writeFileSync(cache + '.sha256', checksum(bytes));
    }
  }
  fs.chmodSync(binary, 0o755);
  return binary;
}
module.exports = { buildScanner };
if (require.main === module) buildScanner(process.argv[2], process.argv[3]);
