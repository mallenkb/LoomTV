const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { enableCompileCache } = require('node:module');

// Resolve the credential-store identity and data override before loading any
// application modules. Keep this entry separate from the large Vite bundle.
app.setName('LoomTV');
const configuredUserDataDir = String(process.env.LOOMTV_DATA_DIR || '').trim();
const userData = configuredUserDataDir
  ? path.resolve(configuredUserDataDir)
  : path.join(app.getPath('appData'), 'LoomTV');
app.setPath('userData', userData);
if (process.argv.includes('--library-service')) {
  if (process.platform === 'darwin') app.setActivationPolicy('prohibited');
  // A service launch may only serve a library already initialized by Electron.
  if (!require('node:fs').existsSync(path.join(userData, 'loomtv-canonical.sqlite'))) {
    console.error('Open LoomTV to set up a library before starting its background service.');
    app.exit(1);
    return;
  }
}

// The library is checked for damage before the window opens. Reading a cold file
// page by page made that check several times slower, so pull it into the disk
// cache now, in the background, while Electron is still starting.
for (const name of ['loomtv-canonical.sqlite', 'loomtv-canonical.sqlite-wal']) {
  try {
    const file = fs.openSync(path.join(userData, name), 'r');
    const size = Math.min(fs.fstatSync(file).size, 512 * 1024 * 1024);
    const chunk = Buffer.allocUnsafe(4 * 1024 * 1024);
    let pending = Math.ceil(size / chunk.length);
    if (!pending) fs.closeSync(file);
    // Only the caching matters, so every read shares one buffer.
    for (let offset = 0; offset < size; offset += chunk.length) {
      fs.read(file, chunk, 0, chunk.length, offset, () => { if (--pending === 0) fs.close(file, () => {}); });
    }
  } catch { /* A new library has no file yet. */ }
}

// A disabled or unwritable cache must never stop the application launching.
try { enableCompileCache(path.join(userData, 'v8-compile-cache')); } catch {}
require('./main-bundle.js');
