'use strict';

// Only the downloaded VLC 3.0.23 runtime is patched. Explicit runtime
// overrides are staged separately and retain their supplied plugins.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { sha256File } = require('./file-digest.cjs');

const source = path.resolve(__dirname, '../native/libvlc');
const inputs = [
  'build-caopengllayer-fix.sh', 'compile-videotoolbox.sh',
  'caopengllayer-iosurface-present.patch', 'videotoolbox-hevc-parameter-sets.patch',
  'videotoolbox-4k-gate.h', 'player-events.c', 'metal-compositor.h',
];
const outputs = {
  'plugins/libcaopengllayer_plugin.dylib': [
    'loom_vlc_direct_frames', 'loom_vlc_fallback_count', 'loom_vlc_presented_frames', 'loom_vlc_missed_surfaces', 'loom_vlc_last_render_us',
    'loom_vlc_metal_frames', 'loom_vlc_metal_late',
    'loom_vlc_total_render_us', 'loom_vlc_last_present_interval_us',
    'loom_vlc_late_frames', 'loom_vlc_surface_bytes', 'loom_vlc_total_prepare_us', 'loom_vlc_device_gpu_percent',
  ],
  'plugins/libvideotoolbox_plugin.dylib': ['loom_vlc_vt_decoder'],
  'lib/loom_vlc_events.dylib': ['loom_events_open', 'loom_events_read', 'loom_events_close'],
};
const macos = 'VLC.app/Contents/MacOS';
const files = Object.keys(outputs).map(file => macos + '/' + file);

function fingerprint(destination, arch) {
  const hash = createHash('sha256').update(arch);
  for (const name of inputs) hash.update(sha256File(path.join(source, name)));
  for (const library of ['libvlc.dylib', 'libvlccore.dylib']) {
    hash.update(sha256File(path.join(destination, macos, 'lib', library)));
  }
  return hash.digest('hex');
}

function validate(folder, cpu) {
  for (const [name, symbols] of Object.entries(outputs)) {
    const file = path.join(folder, name);
    execFileSync('/usr/bin/lipo', [file, '-verify_arch', cpu]);
    const exported = new Set(execFileSync('/usr/bin/nm', ['-gUj', file], {encoding: 'utf8'}).split('\n'));
    for (const symbol of symbols) {
      if (!exported.has('_' + symbol)) throw new Error(name + ' is missing ' + symbol);
    }
  }
}

function installPlugins(destination, arch, stampPath, built, digest = fingerprint(destination, arch)) {
  validate(path.join(built, macos), arch === 'x64' ? 'x86_64' : 'arm64');
  const inventory = 'runtime-manifest.json';
  const packaged = 'packaged-runtime-manifest.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(destination, inventory), 'utf8'));
  if (manifest.architecture !== arch || manifest.platform !== 'darwin') throw new Error('Wrong VLC runtime target.');
  const hashes = {};
  for (const file of files) {
    hashes[file] = sha256File(path.join(built, file));
    const entry = manifest.files.find(item => item.path === file);
    if (entry) entry.sha256 = hashes[file];
    else manifest.files.push({ path: file, sha256: hashes[file] });
  }
  fs.writeFileSync(path.join(built, inventory), JSON.stringify(manifest, null, 2) + '\n');

  // Release signatures change the bytes. The signed payload manifest checks
  // existence, whereas the staging manifest above includes ad hoc signed hashes.
  const release = JSON.parse(fs.readFileSync(path.join(destination, packaged), 'utf8'));
  for (const file of Object.keys(outputs)) {
    if (!release.files.some(entry => entry.path === file)) release.files.push({path: file});
  }
  fs.writeFileSync(path.join(built, packaged), JSON.stringify(release, null, 2) + '\n');

  // Staging sits on the same filesystem. Replace whole files so a running
  // player keeps its original mapped images until it exits.
  const previous = fs.mkdtempSync(path.join(built, 'previous-'));
  const installed = [];
  try {
    for (const file of [...files, inventory, packaged]) {
      const target = path.join(destination, file);
      const backup = path.join(previous, path.basename(file));
      if (fs.existsSync(target)) fs.linkSync(target, backup);
      fs.renameSync(path.join(built, file), target);
      installed.push({target, backup});
    }
    fs.writeFileSync(stampPath, JSON.stringify({ digest, hashes }) + '\n');
  } catch (error) {
    for (const {target, backup} of installed.reverse()) {
      if (fs.existsSync(backup)) fs.renameSync(backup, target);
      else fs.unlinkSync(target);
    }
    throw error;
  }
}

async function ensureMacVlcPlugins(destination, arch, stampPath, fetchSource) {
  if (process.platform !== 'darwin') throw new Error('Building the macOS VLC plugins requires macOS.');
  const digest = fingerprint(destination, arch);
  if (fs.existsSync(stampPath)) {
    let stamp;
    try { stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8')); } catch { /* Rebuild an incomplete stamp. */ }
    if (stamp?.digest === digest && files.every(file => fs.existsSync(path.join(destination, file))
      && stamp.hashes?.[file] === sha256File(path.join(destination, file)))) return;
  }

  const archive = await fetchSource();
  console.log('[libvlc] Building macOS plugins for ' + arch);
  const built = fs.mkdtempSync(path.join(path.dirname(destination), '.libvlc-build-'));
  try {
    execFileSync('/usr/bin/arch', [
      arch === 'x64' ? '-x86_64' : '-arm64', '/bin/bash', path.join(source, inputs[0]),
      archive, path.join(destination, 'VLC.app'), path.join(built, 'VLC.app'),
    ], { env: { ...process.env, LOOMTV_BUILD_VLC_PLUGINS: '1' }, stdio: 'inherit' });
    installPlugins(destination, arch, stampPath, built, digest);
  } finally {
    fs.rmSync(built, {recursive: true, force: true});
  }
}

module.exports = { ensureMacVlcPlugins };
