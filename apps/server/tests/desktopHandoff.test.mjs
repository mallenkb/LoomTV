import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCanonicalVideoServer } from '../src/server.js';

const OWNER_PASSWORD = 'desktop-handoff-owner-password';
const SETUP_TOKEN = 'desktop-setup-token-that-is-longer-than-32-bytes';
const HANDOFF_TOKEN = 'desktop-handoff-token-that-is-longer-than-32-bytes';

async function selfSignedIdentity(dir) {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'],
  { stdio: 'ignore' });
  return { cert: await fs.readFile(cert, 'utf8'), key: await fs.readFile(key, 'utf8') };
}

async function startServer(t, options = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'loomtv-handoff-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const paths = { dataDir: path.join(base, 'data'), cacheDir: path.join(base, 'cache'), mediaDir: null };
  await fs.mkdir(paths.dataDir, { recursive: true });
  await fs.mkdir(paths.cacheDir, { recursive: true });
  const tls = await selfSignedIdentity(base);
  const server = createCanonicalVideoServer({
    host: '127.0.0.1', port: 0, paths, version: '0.0.0-test',
    requireSecureTransport: true, requireBootstrapSecret: false, tls,
    desktopSetupToken: SETUP_TOKEN, desktopHandoffToken: HANDOFF_TOKEN,
    ...options,
  });
  const address = await server.start();
  t.after(() => server.stop());
  const origin = `https://127.0.0.1:${address.port}`;
  /** @param {string} method @param {string} route @param {Record<string,string>} headers @param {unknown} [body] */
  const call = (method, route, headers = {}, body) => new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = https.request(`${origin}${route}`, {
      method, ca: tls.cert,
      headers: { Accept: 'application/json', ...(payload ? { 'Content-Type': 'application/json' } : {}), ...headers },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, payload: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(payload);
  });
  return { origin, call };
}

async function createOwner(call) {
  const owner = await call('POST', '/api/v1/setup/owner', { 'x-loomtv-desktop-setup': SETUP_TOKEN },
    { name: 'Owner', password: OWNER_PASSWORD, serverName: 'Test', language: 'en' });
  assert.equal(owner.status, 201, JSON.stringify(owner.payload));
}

test('a standalone server never exposes the desktop handoff route', async (t) => {
  const { origin, call } = await startServer(t);
  await createOwner(call);
  const result = await call('POST', '/api/v1/auth/desktop-handoff',
    { 'x-loomtv-desktop-handoff': HANDOFF_TOKEN, Origin: origin }, { sessionMode: 'cookie' });
  assert.equal(result.status, 404);
});

test('the desktop handoff rejects a missing or wrong token and cross-origin requests', async (t) => {
  const { origin, call } = await startServer(t, { deploymentMode: 'desktop-hosted' });
  await createOwner(call);
  const missing = await call('POST', '/api/v1/auth/desktop-handoff', { Origin: origin }, { sessionMode: 'cookie' });
  assert.equal(missing.status, 403);
  assert.equal(missing.headers['set-cookie'], undefined);
  const wrong = await call('POST', '/api/v1/auth/desktop-handoff',
    { 'x-loomtv-desktop-handoff': `${HANDOFF_TOKEN}x`, Origin: origin }, { sessionMode: 'cookie' });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.headers['set-cookie'], undefined);
  const noOrigin = await call('POST', '/api/v1/auth/desktop-handoff',
    { 'x-loomtv-desktop-handoff': HANDOFF_TOKEN }, { sessionMode: 'cookie' });
  assert.equal(noOrigin.status, 426);
  const foreign = await call('POST', '/api/v1/auth/desktop-handoff',
    { 'x-loomtv-desktop-handoff': HANDOFF_TOKEN, Origin: 'https://evil.example' }, { sessionMode: 'cookie' });
  assert.equal(foreign.status, 426);
});

test('a valid desktop handoff issues an owner cookie session that the viewer can use', async (t) => {
  const { origin, call } = await startServer(t, { deploymentMode: 'desktop-hosted' });
  await createOwner(call);
  const result = await call('POST', '/api/v1/auth/desktop-handoff',
    { 'x-loomtv-desktop-handoff': HANDOFF_TOKEN, Origin: origin }, { sessionMode: 'cookie' });
  assert.equal(result.status, 200, JSON.stringify(result.payload));
  assert.equal(result.payload.data.adminToken, undefined, 'the token stays in the HttpOnly cookie');
  assert.equal(result.payload.data.sessionMode, 'cookie');
  const cookies = result.headers['set-cookie'];
  const session = cookies.find((c) => c.startsWith('__Host-loomtv_session='));
  assert.ok(session, 'session cookie');
  assert.match(session, /HttpOnly/);
  assert.match(session, /Secure/);
  const cookieHeader = cookies.map((c) => c.split(';')[0]).join('; ');
  const me = await call('GET', '/api/v1/auth/me', { Cookie: cookieHeader, Origin: origin });
  assert.equal(me.status, 200, JSON.stringify(me.payload));
  assert.equal(me.payload.data.user.type, 'owner');
});

test('the desktop handoff refuses to issue a session before the owner exists', async (t) => {
  const { origin, call } = await startServer(t, { deploymentMode: 'desktop-hosted' });
  const result = await call('POST', '/api/v1/auth/desktop-handoff',
    { 'x-loomtv-desktop-handoff': HANDOFF_TOKEN, Origin: origin }, { sessionMode: 'cookie' });
  assert.equal(result.status, 409);
});

test('the desktop handoff opens on the desktop profile unless it has a PIN', async (t) => {
  let preferred = null;
  const { origin, call } = await startServer(t, { deploymentMode: 'desktop-hosted', desktopActiveProfileId: () => preferred });
  const owner = await call('POST', '/api/v1/setup/owner', { 'x-loomtv-desktop-setup': SETUP_TOKEN },
    { name: 'Owner', password: OWNER_PASSWORD, serverName: 'Test', language: 'en' });
  assert.equal(owner.status, 201);
  const bearer = { Authorization: `Bearer ${owner.payload.data.adminToken}` };
  const open = await call('POST', '/api/v1/profiles', bearer, { name: 'Open' });
  assert.equal(open.status, 201, JSON.stringify(open.payload));
  const locked = await call('POST', '/api/v1/profiles', bearer, { name: 'Locked' });
  assert.equal(locked.status, 201, JSON.stringify(locked.payload));
  const pinned = await call('PUT', `/api/v1/profiles/${locked.payload.data.profile.id}/pin`, bearer, { pin: '4826' });
  assert.equal(pinned.status, 200, JSON.stringify(pinned.payload));
  assert.equal(pinned.payload.data.profile.hasPin, true);

  async function handoffSelection() {
    const result = await call('POST', '/api/v1/auth/desktop-handoff',
      { 'x-loomtv-desktop-handoff': HANDOFF_TOKEN, Origin: origin }, { sessionMode: 'cookie' });
    assert.equal(result.status, 200);
    const cookie = result.headers['set-cookie'].map((c) => c.split(';')[0]).join('; ');
    const selection = await call('GET', '/api/v1/profiles/selection', { Cookie: cookie, Origin: origin });
    assert.equal(selection.status, 200, JSON.stringify(selection.payload));
    return selection.payload.data.selection;
  }

  preferred = open.payload.data.profile.id;
  assert.equal((await handoffSelection())?.profileId, preferred);

  await call('DELETE', '/api/v1/profiles/selection', bearer);
  preferred = locked.payload.data.profile.id;
  assert.notEqual((await handoffSelection())?.profileId, preferred, 'a PIN profile is never selected for the handoff');
});

test('the navigation handoff redirects to the viewer with a session and refuses other sites', async (t) => {
  const { origin, call } = await startServer(t, { deploymentMode: 'desktop-hosted' });
  await createOwner(call);
  const missing = await call('GET', '/api/v1/auth/desktop-handoff', {});
  assert.equal(missing.status, 403);
  const crossSite = await call('GET', '/api/v1/auth/desktop-handoff',
    { 'x-loomtv-desktop-handoff': HANDOFF_TOKEN, 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(crossSite.status, 426);
  assert.equal(crossSite.headers['set-cookie'], undefined);
  const result = await call('GET', '/api/v1/auth/desktop-handoff',
    { 'x-loomtv-desktop-handoff': HANDOFF_TOKEN, 'Sec-Fetch-Site': 'none' });
  assert.equal(result.status, 303);
  assert.equal(result.headers.location, '/app/');
  assert.equal(result.headers['cache-control'], 'no-store');
  const cookie = result.headers['set-cookie'].map((c) => c.split(';')[0]).join('; ');
  const me = await call('GET', '/api/v1/auth/me', { Cookie: cookie, Origin: origin });
  assert.equal(me.status, 200);
  assert.equal(me.payload.data.user.type, 'owner');
});
