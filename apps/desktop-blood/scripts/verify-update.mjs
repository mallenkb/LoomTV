// Verify the local, single-release Sparkle feed before build.sh moves it out
// of staging. This must never contact the feed or open a signing key.
import { execFileSync } from 'node:child_process';
import { createPublicKey, verify } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const sparkle = 'http://www.andymatuschak.org/xml-namespaces/sparkle';
const releases = 'https://github.com/mallenkb/LoomTV/releases/download/blood-updates/';

export function checkBuild(current, previous) {
  const valid = value => typeof value === 'string' && /^[1-9]\d{0,8}$/.test(value);
  if (!valid(current) || !valid(previous) || Number(current) <= Number(previous)) {
    throw Error('LOOMTV_BLOOD_BUILD must exceed LOOMTV_BLOOD_PREVIOUS_BUILD. Use 1 as the previous build for the first release.');
  }
}

function decode(value, size, name) {
  const bytes = Buffer.from(value ?? '', 'base64');
  if (bytes.length !== size || !bytes.some(Boolean) || bytes.toString('base64') !== value) {
    throw Error('Invalid ' + name);
  }
  return bytes;
}

function readFeed(file) {
  const info = lstatSync(file);
  if (!info.isFile() || info.size > 1024 * 1024) throw Error('Expected a small local appcast');
  const xml = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file));
  if (xml.includes('\0') || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw Error('Appcast cannot contain DTDs or declared entities');

  // Use macOS libxml2 with network access disabled. Supply the same in-memory
  // XML to each query and never interpolate feed values into XPath.
  function xpath(query) {
    try {
      return execFileSync('/usr/bin/xmllint', ['--nonet', '--xpath', query, '-'], {
        input: xml, stdio: 'pipe', encoding: 'utf8',
      }).replace(/\n$/, '');
    } catch {
      throw Error('Could not parse appcast XML with macOS xmllint');
    }
  }
  const item = '/rss/channel/item';
  const enclosure = item + '/enclosure';
  const qualified = name => `*[namespace-uri()='${sparkle}' and local-name()='${name}']`;
  const version = item + '/' + qualified('version');
  const short = item + '/' + qualified('shortVersionString');
  for (const [name, path] of [['channel', '/rss/channel'], ['item', item], ['version', version], ['enclosure', enclosure]]) {
    if (xpath('count(' + path + ')') !== '1') throw Error('Expected one direct ' + name);
  }
  if (xpath(`count(${short}) > 1 or boolean(${version}/* | ${short}/*)`) === 'true') {
    throw Error('Ambiguous release version in appcast');
  }
  const value = path => xpath('string(' + path + ')');
  return {
    version: value(version).trim(),
    shortVersion: xpath(`count(${short})`) === '1' ? value(short).trim() : null,
    enclosureVersion: value(enclosure + '/@' + qualified('version')),
    url: value(enclosure + '/@url'),
    length: value(enclosure + '/@length'),
    signature: value(enclosure + '/@' + qualified('edSignature')),
  };
}

export function verifyUpdate(directory, info, env) {
  const build = env.LOOMTV_BLOOD_BUILD;
  checkBuild(build, env.LOOMTV_BLOOD_PREVIOUS_BUILD);
  if (info.CFBundleVersion !== build || info.CFBundleShortVersionString !== env.LOOMTV_BLOOD_VERSION ||
      info.SUFeedURL !== releases + 'appcast.xml' || info.SUPublicEDKey !== env.LOOMTV_SPARKLE_PUBLIC_KEY) {
    throw Error('The staged app does not match the release configuration');
  }

  const item = readFeed(join(directory, 'appcast.xml'));
  if (item.version !== build) throw Error('Appcast build does not match the staged app');
  if (item.shortVersion !== null && item.shortVersion !== info.CFBundleShortVersionString) {
    throw Error('Appcast release version does not match the staged app');
  }
  if (item.enclosureVersion && item.enclosureVersion !== build) throw Error('Conflicting enclosure build');
  const zip = 'LoomTV-Blood-macos-arm64-' + build + '.zip';
  if (item.url !== releases + zip) throw Error('Incorrect archive URL');
  const archive = join(directory, zip);
  const stat = lstatSync(archive);
  if (!stat.isFile() || !stat.size || item.length !== String(stat.size)) {
    throw Error('Incorrect archive length');
  }
  const signature = decode(item.signature, 64, 'Ed25519 signature');
  const raw = decode(info.SUPublicEDKey, 32, 'Ed25519 public key');
  const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') } });
  if (!verify(null, readFileSync(archive), key, signature)) {
    throw Error('Archive signature does not match the public key in the staged app');
  }
}

// An older Node must not interpret an unknown import.meta.main as a
// successful, empty verification when this script runs from the release job.
if (typeof import.meta.main !== 'boolean') throw Error('Use a Node release with import.meta.main support.');
if (import.meta.main) {
  const [directory, plist] = process.argv.slice(2);
  checkBuild(process.env.LOOMTV_BLOOD_BUILD, process.env.LOOMTV_BLOOD_PREVIOUS_BUILD);
  if (directory !== '--check-build') {
    if (!directory || !plist) throw Error('Expected release directory and staged Info.plist');
    const info = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8' }));
    verifyUpdate(directory, info, process.env);
    console.log('Verified the appcast and archive against the staged app.');
  }
}
