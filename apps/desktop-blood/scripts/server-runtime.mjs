// Copied to Contents/Resources/Server/start.mjs during packaging.
import { randomBytes, X509Certificate } from 'node:crypto';
import { fstatSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { networkInterfaces } from 'node:os';
import { isIPv4 } from 'node:net';
import { resolveRuntimePaths } from '@loom-media-server/runtime-paths';
import { createCanonicalVideoServer, isCanonicalSetupRequired, readServerVersion } from './server/src/server.js';
import { loadOrCreateLanTlsIdentity } from './identity.mjs';

// No shared Electron profile, inherited listener settings or public bootstrap output.
const portable = process.argv[4] === '--portable';
if (!fstatSync(0).isFIFO() || !fstatSync(1).isFIFO()) process.exit(1);
if (portable && !isAbsolute(process.env.LOOMTV_BLOOD_DATA || '')) process.exit(1);
process.umask(0o077);
if (!portable) {
  process.env.LOOMTV_FFMPEG_PATH = join(import.meta.dirname, '..', 'ffmpeg', 'mac', 'ffmpeg');
  process.env.LOOMTV_FFPROBE_PATH = join(import.meta.dirname, '..', 'ffmpeg', 'mac', 'ffprobe');
}
const paths = resolveRuntimePaths({
  dataDir: portable ? process.env.LOOMTV_BLOOD_DATA : join(process.env.HOME, 'Library', 'Application Support', 'LoomTV Blood', 'Server'),
  mediaDir: process.argv[2] || null,
  env: {},
});
await mkdir(paths.dataDir, { recursive: true });
await mkdir(paths.cacheDir, { recursive: true });
// A LAN request lasts for this process only. Refuse wildcard, public, tunnel
// and stale interface addresses before creating any network listener.
const host = process.argv[3] || '127.0.0.1';
const lan = host !== '127.0.0.1';
function isPrivateInterface() {
  if (!isIPv4(host)) return false;
  const [a, b] = host.split('.').map(Number);
  if (!(a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))) return false;
  const adapter = portable ? /^(?:eth\d+|en[a-z0-9]+|wl[a-z0-9]+|Wi-Fi(?: \d+)?|Ethernet(?: \d+)?)$/i : /^en[0-9]+$/;
  return Object.entries(networkInterfaces()).some(([name, entries]) =>
    adapter.test(name) && entries.some((entry) => !entry.internal && entry.address === host));
}
if (lan) {
  if (!isPrivateInterface()) process.exit(20);
  if (await isCanonicalSetupRequired(paths.dataDir)) process.exit(21);
}
const identity = loadOrCreateLanTlsIdentity(lan ? join(paths.dataDir, 'LAN', host) : paths.dataDir, [host]);
const certificate = new X509Certificate(identity.certificatePem);
if (!certificate.checkIP(host)) process.exit(22);
const claim = randomBytes(48).toString('base64url');
const service = createCanonicalVideoServer({
  paths,
  version: await readServerVersion(join(import.meta.dirname, 'server')),
  deploymentMode: 'standalone',
  host,
  port: 0,
  requireSecureTransport: true,
  requireBootstrapSecret: true,
  bootstrapSecret: claim,
  tls: { cert: identity.certificatePem, key: identity.privateKeyPem },
});
const ready = service.start();
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  const timeout = setTimeout(() => process.exit(1), 8_000);
  timeout.unref();
  try {
    await ready;
    await service.stop();
    process.exit(0);
  } catch {
    process.exit(1);
  }
}
// A closed stdin also cleans up the server if the desktop exits unexpectedly.
process.stdin.once('end', stop).resume();
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
const { port } = await ready;
if (!stopping) {
  // stdout is an anonymous pipe owned by the app. Never log this frame.
  if (lan) {
    setInterval(() => { if (!isPrivateInterface()) void stop(); }, 2_000).unref();
  }
  const leaf = certificate.raw.toString('base64');
  process.stdout.write(JSON.stringify({ port, leaf, fingerprint: certificate.fingerprint256, claim: lan ? null : claim }) + '\n');
}
