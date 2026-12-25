// Shared plumbing for the live TV and Discover jobs. Every job reads one JSON
// request on stdin and answers with one JSON document on stdout.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

// A message written for the person using the app. Any other error is replaced,
// because provider errors can repeat an address that holds a password.
export class JobError extends Error {}

const staged = path => new URL(`./electron/${path}.mjs`, import.meta.url);
export function electron(path) {
  const packaged = staged(path);
  return import(existsSync(packaged) ? packaged.href
    : new URL(`../../../desktop/src/${path}.ts`, import.meta.url).href);
}
export function stremioAdapter() {
  const packaged = staged('stremio-adapter');
  return import(existsSync(packaged) ? packaged.href
    : new URL('../../../../packages/stremio-adapter/src/stremio-adapter.mjs', import.meta.url).href);
}

export const children = new Set();
export function isMain(meta) {
  if (typeof meta.main === 'boolean') return meta.main;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(meta.url)); } catch { return false; }
}

// Electron's modules log to the console. Only the reply may reach stdout.
export async function runJob(handle, onStop = () => {}) {
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) console[name] = () => {};
  process.on('SIGTERM', () => {
    for (const child of children) child.kill('SIGKILL');
    try { onStop(); } finally { process.exit(1); }
  });
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  let reply;
  try {
    reply = await handle(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch (error) {
    reply = { error: error instanceof JobError ? error.message : 'Something went wrong. Try again.' };
  }
  process.stdout.write(JSON.stringify(reply), () => process.exit(0));
}

export const digest = text => createHash('sha256').update(text).digest('hex');

export function requireId(id) {
  if (typeof id !== 'string' || !/^[a-z0-9]{1,40}$/.test(id)) throw new JobError('That live TV source no longer exists.');
  return id;
}

export function folder(dir, name) {
  if (typeof dir !== 'string' || !dir) throw new JobError('LoomTV could not open its data folder.');
  const path = join(dir, name);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

export function writeWhole(file, data) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(next, data, { mode: 0o600 });
    renameSync(next, file);
  } catch (error) {
    rmSync(next, { force: true });
    throw error;
  }
}

// Stream and manifest addresses often carry a password, so anything that holds
// one is encrypted on disk. The key stays in the system credential store.
function cipherKey(key) {
  if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) {
    throw new JobError('LoomTV could not read its key from the Keychain. Unlock the Keychain and try again.');
  }
  return Buffer.from(key, 'hex');
}

export function seal(file, value, key) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', cipherKey(key), nonce);
  const body = Buffer.concat([cipher.update(gzipSync(JSON.stringify(value), { level: 1 })), cipher.final()]);
  writeWhole(file, Buffer.concat([nonce, cipher.getAuthTag(), body]));
}

export function unseal(file, key) {
  const secret = cipherKey(key);
  try {
    const data = readFileSync(file);
    const cipher = createDecipheriv('aes-256-gcm', secret, data.subarray(0, 12));
    cipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(gunzipSync(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()])).toString('utf8'));
  } catch {
    return null;
  }
}

export function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function isOffline(error) {
  const text = `${error?.code || ''} ${error?.cause?.code || ''} ${error?.message || ''}`;
  return /ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH/.test(text);
}

// HTTPS only, public addresses only, with size and time limits. Electron's
// transport also pins the checked address, so a second lookup cannot change it.
export async function request(url, init, options, deps = {}) {
  const send = deps.fetch || (await electron('main/safeFetch')).safeFetch;
  return send(url, init || {}, { timeoutMs: 15_000, maxBytes: 4 * 1024 * 1024, retries: 1, maxRedirects: 2, ...options });
}

export async function mapLimit(items, limit, task) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index], index);
    }
  }));
  return results;
}
