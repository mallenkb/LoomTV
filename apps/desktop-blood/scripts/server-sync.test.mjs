import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { syncProfile } from './server-sync.mjs';

// Load the same standalone function that server-package writes for WebKit.
// There is no real browser, network, credential store or media library here.
function viewer() {
  const origin = 'https://viewer.invalid';
  const selection = { profileId: 'sample', revision: 1 };
  const data = {
    'auth/me': { user: { id: 'fixture' } },
    'profiles/selection': { selection },
    profiles: { profiles: [{ id: 'sample', name: 'Viewer' }] },
    library: { items: [{ id: 'video', title: 'Fiction', available: true, path: '/fixture/movie' }] },
    'profiles/sample/lists': { entries: [{ mediaId: 'video', kind: 'favorite' }] },
    'profiles/sample/progress': { progress: { video: { position: 12.8, duration: 60 } } },
  };
  let calls = 0;
  const global = {
    AbortSignal, origin, window: {}, crypto: { randomUUID: () => 'scope-' + selection.revision },
    location: { origin, pathname: '/app/' },
    document: { getElementById: () => ({ classList: { contains: () => false } }) },
    fetch: async (url, options) => {
      calls += 1;
      assert.equal(options.method, 'GET');
      assert.equal(options.credentials, 'same-origin');
      assert.equal(options.redirect, 'error');
      const value = data[url.slice('/api/v1/'.length)];
      return { ok: true, json: () => ({ ok: true, data: value }) };
    },
  };
  const run = runInNewContext('(' + syncProfile.toString() + ')', global);
  return { global, selection, calls: () => calls, sync: (op = 0, request = {}) => run(origin, op, request) };
}

test('server sync returns display fields and an opaque selection handle', async () => {
  const browser = viewer();
  const catalog = await browser.sync();
  assert.equal(catalog.label, 'Viewer');
  assert.equal(catalog.rows[0].position, 12);
  assert.equal(catalog.rows[0].favorite, true);
  assert.equal(catalog.rows[0].path, undefined);
  assert.equal(catalog.scope, 'scope-1');
});

test('server sync stops if the viewer navigates away or the profile locks', async () => {
  const browser = viewer();
  browser.global.location.origin = 'https://different.invalid';
  assert.equal((await browser.sync()).issue, 1);
  assert.equal(browser.calls(), 0);
  browser.global.location.origin = browser.global.origin;
  browser.selection.locked = true;
  assert.equal((await browser.sync()).issue, 1);
  assert.equal(browser.calls(), 2);
});

test('a stale server selection cannot change another profile', async () => {
  const browser = viewer();
  const { scope } = await browser.sync();
  const before = browser.calls();
  browser.selection.revision += 1;
  const result = await browser.sync(1, { scope, id: 'video', value: true });
  assert.equal(result.issue, 1);
  assert.equal(browser.calls() - before, 2);
});
