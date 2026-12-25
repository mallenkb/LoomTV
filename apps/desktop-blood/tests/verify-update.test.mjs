import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkBuild, verifyUpdate } from '../scripts/verify-update.mjs';

const base = 'https://github.com/mallenkb/LoomTV/releases/download/blood-updates/';
const ns = 'http://www.andymatuschak.org/xml-namespaces/sparkle';
const archive = 'LoomTV-Blood-macos-arm64-12.zip';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'loom feed '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicBytes = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  // A synthetic empty ZIP and ephemeral test key, with no app or keychain.
  const bytes = Buffer.alloc(22);
  bytes.write('PK\x05\x06');
  const signature = sign(null, bytes, privateKey).toString('base64');
  const env = {
    LOOMTV_BLOOD_BUILD: '12', LOOMTV_BLOOD_PREVIOUS_BUILD: '11',
    LOOMTV_BLOOD_VERSION: '1.2.0', LOOMTV_SPARKLE_PUBLIC_KEY: publicBytes.toString('base64'),
  };
  const info = {
    CFBundleVersion: '12', CFBundleShortVersionString: '1.2.0',
    SUPublicEDKey: env.LOOMTV_SPARKLE_PUBLIC_KEY, SUFeedURL: base + 'appcast.xml',
  };
  const item = `<item><sparkle:version>12</sparkle:version><sparkle:shortVersionString>1.2.0</sparkle:shortVersionString>
    <enclosure url="${base}${archive}" length="22" type="application/octet-stream" sparkle:edSignature="${signature}"/></item>`;
  const xml = `<rss xmlns:sparkle="${ns}" version="2.0"><channel>${item}</channel></rss>`;
  const write = text => writeFileSync(join(dir, 'appcast.xml'), text);
  write(xml);
  writeFileSync(join(dir, archive), bytes);
  return { dir, env, info, xml, item, signature, write, verify: () => verifyUpdate(dir, info, env) };
}

test('only strictly increasing positive integer build numbers reach signing', () => {
  checkBuild('2', '1');
  checkBuild('100', '99');
  for (const [current, previous] of [['2', undefined], ['2', '0'], ['0', '1'], ['12', '12'],
    ['2', '10'], ['12.0', '10'], ['012', '10'], ['1000000000', '1']]) {
    assert.throws(() => checkBuild(current, previous), /PREVIOUS_BUILD/);
  }
});

test('release preflight rejects missing or stale previous builds before any signing step', () => {
  const run = previous => execFileSync(process.execPath,
    [join(import.meta.dirname, '../scripts/verify-update.mjs'), '--check-build'],
    { env: { LOOMTV_BLOOD_BUILD: '3', LOOMTV_BLOOD_PREVIOUS_BUILD: previous }, stdio: 'pipe' });
  run('1');
  assert.throws(() => run(''), /PREVIOUS_BUILD/);
  assert.throws(() => run('4'), /PREVIOUS_BUILD/);
});

test('valid single-item appcast and matching local archive pass', t => {
  const f = fixture(t);
  f.verify();
  f.write(f.xml.replaceAll('sparkle:', 's:').replace('xmlns:sparkle', 'xmlns:s'));
  f.verify();
});

test('rejects ambiguous XML and mismatched release metadata', t => {
  const f = fixture(t);
  for (const [xml, error] of [
    [f.xml.replace('>12<', '>11<'), /build/],
    [f.xml.replace('<enclosure ', '<enclosure sparkle:version="9" '), /Conflicting enclosure build/],
    [f.xml.replace('1.2.0', '1.1.0'), /release version/],
    [f.xml.replace('length="22"', 'length="23"'), /length/],
    [f.xml.replace(archive, 'another.zip'), /URL/],
    [f.xml.replace(base, 'https://example.invalid/'), /URL/],
    [f.xml.replace(ns, 'urn:another-namespace'), /version/],
    [f.xml.replace(f.item, f.item + f.item), /item/],
    [f.xml.replace('</item>', '<enclosure/></item>'), /enclosure/],
    [f.xml.replace(f.signature, 'bad'), /signature/],
    ['<!DOCTYPE rss [<!ENTITY x "bad">]>' + f.xml, /DTD/],
    [f.xml.replace('</channel>', ''), /XML|tag/],
  ]) {
    f.write(xml);
    assert.throws(f.verify, error);
  }
});

test('rejects an unrelated signature, changed archive bytes and a mismatched staged key', t => {
  const f = fixture(t);
  const other = fixture(t);
  f.write(f.xml.replace(f.signature, other.signature));
  assert.throws(f.verify, /Archive signature/);
  f.write(f.xml);
  writeFileSync(join(f.dir, archive), Buffer.alloc(22));
  assert.throws(f.verify, /Archive signature/);
  f.info.SUPublicEDKey = other.info.SUPublicEDKey;
  assert.throws(f.verify, /staged app/);
});

test('macOS CLI reads the actual staged plist and fails closed on an altered build', { skip: process.platform !== 'darwin' }, t => {
  const f = fixture(t);
  const plist = join(f.dir, 'Info.plist');
  const run = () => execFileSync(process.execPath,
    [join(import.meta.dirname, '../scripts/verify-update.mjs'), f.dir, plist],
    { env: f.env, stdio: 'pipe', encoding: 'utf8' });
  writeFileSync(plist, JSON.stringify(f.info));
  assert.match(run(), /Verified/);
  writeFileSync(plist, JSON.stringify({ ...f.info, CFBundleVersion: '13' }));
  assert.throws(run, /staged app/);
});
