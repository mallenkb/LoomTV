// The production HTTPS API with synthetic account, media and profile state.
// No viewer, keychain, real library, external requests or system trust changes.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID, X509Certificate } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createCanonicalVideoServer } from '../../server/src/server.js';
import { syncProfile } from './server-sync.mjs';

test('sync reads the canonical HTTPS library and writes only to the selected profile', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-sync-'));
  let service;
  t.after(async () => {
    try { await service?.stop(); }
    finally { await rm(dir, { recursive: true, force: true }); }
  });
  const paths = { dataDir: join(dir, 'data'), cacheDir: join(dir, 'cache'), mediaDir: null };
  const media = join(dir, 'media');
  await Promise.all([paths.dataDir, paths.cacheDir, media].map(path => mkdir(path)));
  await writeFile(join(media, 'Example.2024.mkv'), 'synthetic');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', 'test.key', '-out', 'test.crt', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1'], { cwd: dir, stdio: 'ignore' });
  const tls = { key: await readFile(join(dir, 'test.key')), cert: await readFile(join(dir, 'test.crt')) };
  const bootstrapSecret = randomUUID();
  service = createCanonicalVideoServer({
    paths, tls, host: '127.0.0.1', port: 0, bootstrapSecret, requireSecureTransport: true, version: '0.0.0-test',
  });
  const address = await service.start();
  const origin = 'https://127.0.0.1:' + address.port;
  const cookies = new Map();
  const fetch = (route, { method, headers, body }) => new Promise((resolve, reject) => {
    assert.match(route, /^\/api\/v1\//);
    const req = request(origin + route, {
      method, ca: tls.cert, headers: { Origin: origin, Cookie: [...cookies.values()].join('; '), ...headers },
    }, res => {
      for (const value of res.headers['set-cookie'] || []) {
        const pair = value.split(';')[0];
        cookies.set(pair.split('=')[0], pair);
      }
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({
        ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json: () => JSON.parse(text),
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const call = async (route, method = 'GET', body) => {
    const csrf = cookies.get('__Host-loomtv_csrf');
    const headers = { 'Content-Type': 'application/json', ...(csrf ? { 'X-Loom-CSRF': csrf.split('=')[1] } : {}) };
    const reply = await fetch('/api/v1/' + route, { method, headers, body: JSON.stringify(body) });
    const response = reply.json();
    assert.equal(reply.ok, true, route + ' ' + reply.status + ' ' + response.error?.code);
    return response.data;
  };
  const password = randomUUID();
  const { profile } = await call('setup/owner', 'POST', { name: 'Fixture', password, bootstrapSecret, sessionMode: 'cookie' });
  await call('setup/libraries', 'POST', { path: media, kind: 'movies' });
  await call('setup/metadata', 'PUT', { skip: true });
  await call('setup/complete', 'POST', { returnTo: 'app' });
  cookies.clear();
  await call('auth/session', 'POST', { username: 'Fixture', password, sessionMode: 'cookie' });
  const select = () => call('profiles/' + profile.id + '/select', 'POST', {});
  await select();
  for (let i = 0; i < 100 && !(await call('library')).items.length; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const run = runInNewContext('(' + syncProfile.toString() + ')', {
    URL, crypto: { randomUUID }, fetch, AbortSignal, location: { origin, pathname: '/app/' }, window: {},
    document: {
      get cookie() { return cookies.get('__Host-loomtv_csrf') || ''; },
      getElementById: () => ({ classList: { contains: () => false } }),
    },
  });
  const catalog = await run(origin, 0, {});
  assert.equal(catalog.issue, undefined);
  assert.equal(catalog.rows.length, 1);
  const input = { scope: catalog.scope, id: catalog.rows[0].id };
  assert.equal((await run(origin, 1, { ...input, value: true })).rows[0].favorite, true);
  assert.equal((await run(origin, 2, { ...input, value: true })).rows[0].listed, true);
  const upload = await run(origin, 5, { ...input, value: false, history: true, duration: 100, position: 20, completed: false });
  assert.equal(upload.rows[0].favorite, false);
  assert.equal(upload.rows[0].position, 20);
  const watched = await run(origin, 3, { ...input, duration: 100, position: 100, completed: true });
  assert.equal(watched.rows[0].completed, true);
  await select();
  assert.equal((await run(origin, 1, { ...input, value: true })).issue, 5);
  assert.equal((await run(origin, 0, {})).rows[0].favorite, false);
  const leaf = new X509Certificate(tls.cert).raw.toString('base64');
  const child = spawn('python3', ['-I', '-B', join(import.meta.dirname, 'server-sync-probe.py')], {
    cwd: dir, env: { PATH: process.env.PATH, HOME: dir, XDG_DATA_HOME: dir }, stdio: ['pipe', 'ignore', 'pipe'],
  });
  let error = '';
  child.stderr.on('data', text => { error += text; });
  const result = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  child.stdin.end(JSON.stringify({ origin, password, leaf }));
  assert.equal(await result, 0, error);
});
