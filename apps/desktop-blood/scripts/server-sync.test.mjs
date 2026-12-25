import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { syncProfile } from './server-sync.mjs';

// Load the same standalone function that server-package writes for WebKit.
// There is no real browser, network, credential store or media library here.
function viewer() {
  const origin = 'https://viewer.invalid';
  const selection = { profileId: 'sample', selectionRevision: 1 };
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
    AbortSignal, URL, origin, window: {}, crypto: { randomUUID: () => 'scope-' + selection.selectionRevision },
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
  return { global, data, selection, calls: () => calls, sync: (op = 0, request = {}) => run(origin, op, request) };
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
  browser.selection.selectionRevision += 1;
  const result = await browser.sync(1, { scope, id: 'video', value: true });
  assert.equal(result.issue, 5);
  assert.equal(browser.calls() - before, 2);
});

test('background refresh is bound to the original selection', async () => {
  const browser = viewer();
  const { scope } = await browser.sync();
  assert.equal((await browser.sync(0, { scope })).scope, scope);
  const before = browser.calls();
  browser.selection.selectionRevision += 1;
  assert.equal((await browser.sync(0, { scope })).issue, 5);
  assert.equal(browser.calls() - before, 2);
});

test('invitation sessions see only the permitted catalog and never request profile resources', async () => {
  const browser = viewer();
  browser.data['auth/me'].invitation = { profileId: 'shared' };
  const catalog = await browser.sync();
  assert.equal(catalog.shared, true);
  assert.equal(catalog.rows[0].favorite, false);
  assert.equal(browser.calls(), 3);
  const result = await browser.sync(1, { id: 'video', value: true, scope: catalog.scope });
  assert.equal(result.issue, 4);
  assert.equal(browser.calls(), 4);
});

test('server sync accepts equivalent HTTPS origins and reports API errors without private content', async () => {
  const browser = viewer();
  const run = runInNewContext('(' + syncProfile.toString() + ')', browser.global);
  assert.equal((await run('https://VIEWER.invalid:443', 0, {})).label, 'Viewer');
  for (const [status, issue] of [[401, 1], [403, 4], [429, 10], [426, 8], [503, 2]]) {
    browser.global.fetch = async () => ({ status, ok: false, json: () => ({ error: 'private server details' }) });
    assert.equal(JSON.stringify(await browser.sync()), JSON.stringify({ issue }));
  }
});
