import assert from 'node:assert/strict';
import test from 'node:test';

import {
  remoteLibraryRefreshIdentity,
} from '../src/lib/settingsTabs.ts';
import { buildNetworkStatus } from '../src/main/ipcHandlerPolicy.ts';

test('network status IPC avoids synchronous Wi-Fi name probing', () => {
  let fastNameCalls = 0;
  const status = buildNetworkStatus({
    loadSettings: () => ({}),
    getLanShareToken: () => 'token',
    getLanServerBase: () => 'http://127.0.0.1:3847',
    isLanSharingEnabled: () => true,
    getLocalNetworkNameFast: () => {
      fastNameCalls += 1;
      return 'Local network';
    },
    getMediaServerPort: () => 3847,
    getLocalNetworkAddresses: () => ['127.0.0.1'],
  });

  assert.equal(fastNameCalls, 1);
  assert.equal(status.networkName, 'Local network');
});



test('remote library refresh identity ignores refreshed library payload changes', () => {
  const first = remoteLibraryRefreshIdentity({
    baseUrl: 'http://192.168.1.4:3847',
    deviceId: 'device-a',
    deviceToken: 'token-a',
    libraryEtag: 'etag-1',
    library: { movies: [{ id: 'movie-1' }] },
  });
  const refreshed = remoteLibraryRefreshIdentity({
    baseUrl: 'http://192.168.1.4:3847',
    deviceId: 'device-a',
    deviceToken: 'token-a',
    libraryEtag: 'etag-2',
    library: { movies: [{ id: 'movie-1' }, { id: 'movie-2' }] },
  });
  const reconnected = remoteLibraryRefreshIdentity({
    baseUrl: 'http://192.168.1.4:3847',
    deviceId: 'device-b',
    deviceToken: 'token-b',
    libraryEtag: 'etag-2',
    library: { movies: [{ id: 'movie-1' }] },
  });

  assert.equal(first, refreshed);
  assert.notEqual(first, reconnected);
});
