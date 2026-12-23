const { app } = require('electron');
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

// A disabled or unwritable cache must never stop the application launching.
try { enableCompileCache(path.join(userData, 'v8-compile-cache')); } catch {}
require('./main-bundle.js');
