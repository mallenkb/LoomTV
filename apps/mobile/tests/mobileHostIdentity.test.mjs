import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeCertFingerprint } from '../mobileDomain.ts';
import { savedConnectionSchema } from '../mobileDecoders.ts';
import { reconcileSavedHost, validatePairIdentity } from '../mobileHostIdentity.ts';

test('certificate fingerprints normalize to one strict SHA-256 representation', () => {
  const compact = 'ab'.repeat(32);
  const colonSeparated = compact.match(/.{2}/g).join(':').toUpperCase();

  assert.equal(normalizeCertFingerprint(compact), compact);
  assert.equal(normalizeCertFingerprint(`  ${colonSeparated}  `), compact);
  assert.equal(normalizeCertFingerprint('ab'.repeat(31)), '');
  assert.equal(normalizeCertFingerprint('zz'.repeat(32)), '');
  assert.equal(normalizeCertFingerprint(undefined), '');
});

test('saved sessions require a pinned fingerprint before restore', () => {
  const valid = {
    baseUrl: 'https://192.168.1.10:3848',
    deviceId: 'phone',
    deviceToken: 'access',
    accessTokenExpiresAt: Date.now() + 1000,
    refreshToken: 'refresh',
    refreshTokenExpiresAt: Date.now() + 2000,
    certFingerprint: 'ab'.repeat(32),
    hostDeviceId: 'desktop-a',
    hostDeviceName: 'Living Room',
    clientDeviceName: 'Phone',
  };
  assert.equal(savedConnectionSchema.safeParse(valid).success, true);
  assert.equal(savedConnectionSchema.safeParse({ ...valid, hostDeviceId: '' }).success, false);
  assert.equal(savedConnectionSchema.safeParse({ ...valid, certFingerprint: '' }).success, false);
});

test('mDNS can update a saved address only when host ID and certificate pin both match', () => {
  const fingerprint = 'ab'.repeat(32);
  const saved = {
    baseUrl: 'https://192.168.1.10:3848',
    deviceId: 'phone',
    deviceToken: 'access',
    accessTokenExpiresAt: Date.now() + 1000,
    refreshToken: 'refresh',
    refreshTokenExpiresAt: Date.now() + 2000,
    certFingerprint: fingerprint,
    hostDeviceId: 'desktop-a',
    hostDeviceName: 'Living Room',
    clientDeviceName: 'Phone',
  };
  const discovered = {
    deviceId: 'desktop-a',
    deviceName: 'Renamed desktop',
    serviceName: 'spoofable-label',
    baseUrl: 'https://192.168.1.11:3848',
    certFingerprint: fingerprint.toUpperCase(),
  };

  assert.deepEqual(reconcileSavedHost(saved, discovered), {
    kind: 'updated',
    connection: { ...saved, baseUrl: discovered.baseUrl },
  });
  assert.deepEqual(reconcileSavedHost(saved, { ...discovered, deviceId: 'desktop-b' }), { kind: 'identity-mismatch' });
  assert.deepEqual(reconcileSavedHost(saved, { ...discovered, certFingerprint: 'cd'.repeat(32) }), { kind: 'identity-mismatch' });
  assert.deepEqual(reconcileSavedHost(saved, { ...discovered, baseUrl: saved.baseUrl }), {
    kind: 'unchanged',
    connection: saved,
  });
});

test('pairing binds the response identity to discovery before credentials are persisted', () => {
  const fingerprint = 'ab'.repeat(32);
  const payload = { certFingerprint: fingerprint, hostDeviceId: 'desktop-a' };
  const discovered = { certFingerprint: fingerprint, deviceId: 'desktop-a' };
  assert.equal(validatePairIdentity(payload, fingerprint, discovered), fingerprint);
  assert.throws(() => validatePairIdentity(payload, 'cd'.repeat(32), discovered), /TLS identity changed/);
  assert.throws(() => validatePairIdentity(payload, fingerprint, { ...discovered, certFingerprint: 'cd'.repeat(32) }), /security fingerprint changed/);
  assert.throws(() => validatePairIdentity(payload, fingerprint, { ...discovered, deviceId: 'desktop-b' }), /desktop identity changed/);
});
