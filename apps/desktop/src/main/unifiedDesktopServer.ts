import { app, dialog, shell } from 'electron';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { canonicalStatePath } from '@loom-media-server/video-migration';
import { isCanonicalSetupRequired } from 'loom-media-server-headless/runtime';
import type { UnifiedDesktopServerState } from '../shared/desktopProtocol.ts';
import { createCanonicalServerHost, openDesktopServerDatabase } from './canonicalServerHost.ts';
import {
  closeCanonicalSetupWindow,
  configureCanonicalWindow,
  configureDesktopSetupChannel,
  openCanonicalSetupWindow,
} from './canonicalWindow.ts';
import { findFFmpeg, findFFprobe } from './mediaBinaries.ts';
import { getLocalNetworkAddresses } from './networkInfo.ts';
import { loadOrCreateLanTlsIdentity, type LanTlsIdentity } from './lanTlsIdentity.ts';
import { decryptLocalSecret, encryptLocalSecret, localSecretStorage } from './localSecretStorage.ts';
import { createNativeOwnerSession } from './nativeOwnerSession.ts';

type ProtectedSecret = { version: 1; encrypted: string };
type ApiEnvelope<T> = { ok?: boolean; data?: T; error?: { message?: string } };
type LocalRequestOptions = {
  method?: 'GET' | 'POST' | 'DELETE';
  body?: Record<string, unknown>;
  token?: string;
  trustedSetup?: boolean;
};

const TEST_FLAG = 'LOOMTV_UNIFIED_DESKTOP';
const BOOTSTRAP_SECRET_NAME = 'canonical-bootstrap.secure.json';

let host: ReturnType<typeof createCanonicalServerHost> | null = null;
const CANONICAL_PORT_ATTEMPTS = 10;
let identity: LanTlsIdentity | null = null;
let origin = '';
let bootstrapSecret: string | null = null;
let desktopSetupToken = '';
// Published only in the 0600 endpoint descriptor. A new value each run makes
// any copy from an earlier run useless.
let desktopHandoffToken = '';
// The in-process host issues a normal expiring session. Neither the owner
// password nor a bearer credential needs to be saved on disk.
const nativeOwner = createNativeOwnerSession({
  issue: () => {
    if (!host || !identity || !origin) {
      return Promise.reject(new Error('The unified desktop host is not available for native access.'));
    }
    return host.createDesktopOwnerSession();
  },
});
let certificatePinInstalled = false;
let setupRequired = false;
let startup: Promise<UnifiedDesktopServerState> | null = null;
let state: UnifiedDesktopServerState = {
  enabled: false,
  ready: false,
  ownerConfigured: false,
};

function enabledByEnvironment(): boolean {
  const flag = String(process.env[TEST_FLAG] || '').trim().toLowerCase();
  if (flag) return ['1', 'true', 'yes', 'on'].includes(flag);
  // Native repositories prepare the canonical store before this host starts.
  return fs.existsSync(canonicalStatePath(configuredDataDir() || app.getPath('userData')));
}

export async function requiresUnifiedDesktopSetup(): Promise<boolean> {
  const flag = String(process.env[TEST_FLAG] || '').trim().toLowerCase();
  if (!enabledByEnvironment()) return false;
  const dataDir = configuredDataDir();
  const required = !dataDir || await isCanonicalSetupRequired(dataDir, openDesktopServerDatabase);
  // The renderer can choose its saved host mode before the administration
  // server starts. An empty, configured library must not look like a new app.
  state = { enabled: true, ready: false, ownerConfigured: !required };
  return ['1', 'true', 'yes', 'on'].includes(flag) && required;
}

function configuredDataDir(): string | null {
  const value = String(process.env.LOOMTV_DATA_DIR || '').trim();
  if (value) return path.resolve(value);
  const existing = app.getPath('userData');
  return fs.existsSync(canonicalStatePath(existing)) ? existing : null;
}

export type UnifiedDesktopSetupHooks = {
  fileOrganization?: Parameters<typeof createCanonicalServerHost>[0]['fileOrganization'];
  desktopMediaSources?: Parameters<typeof createCanonicalServerHost>[0]['desktopMediaSources'];
  desktopSkipMarkers?: Parameters<typeof createCanonicalServerHost>[0]['desktopSkipMarkers'];
  /** The profile this app has open; a local handoff session starts on it when it has no PIN. */
  desktopActiveProfileId?: () => string | null;
  testMetadata?: (input: { provider: string; apiKey: string }) => Promise<{ ok: boolean; code?: string; message?: string }> | { ok: boolean; code?: string; message?: string };
  saveMetadata?: (input: { keys: Record<string, string>; skipped: boolean }) => Promise<void> | void;
  complete?: (input: {
    roots: Array<{ id: string; path: string; kind: 'movies' | 'tvShows' | 'anime' | 'others'; state?: string }>;
    ownerName: string;
    serverName: string;
    language: string;
  }) => Promise<void> | void;
};

function bootstrapSecretPath(dataDir: string): string {
  return path.join(dataDir, BOOTSTRAP_SECRET_NAME);
}

function readProtectedBootstrapSecret(dataDir: string): string | null {
  const target = bootstrapSecretPath(dataDir);
  if (!fs.existsSync(target)) return null;
  if (!localSecretStorage.isEncryptionAvailable()) {
    throw new Error('Local credential storage is unavailable. LoomTV cannot read its private server setup credential.');
  }
  const value = JSON.parse(fs.readFileSync(target, 'utf8')) as ProtectedSecret;
  if (value.version !== 1 || typeof value.encrypted !== 'string' || !value.encrypted) {
    throw new Error('The protected LoomTV server setup credential is malformed.');
  }
  const recovered = decryptLocalSecret(Buffer.from(value.encrypted, 'base64'));
  if (recovered.needsMigration) writeProtectedBootstrapSecret(dataDir, recovered.plaintext);
  return recovered.plaintext;
}

function writeProtectedBootstrapSecret(dataDir: string, secret: string): void {
  if (!localSecretStorage.isEncryptionAvailable()) {
    throw new Error('Local credential storage is required for the unified desktop server.');
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const target = bootstrapSecretPath(dataDir);
  const temporary = `${target}.${process.pid}.tmp`;
  const value: ProtectedSecret = {
    version: 1,
    encrypted: encryptLocalSecret(secret).toString('base64'),
  };
  fs.writeFileSync(temporary, JSON.stringify(value), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, target);
  try { fs.chmodSync(target, 0o600); } catch { /* Windows protects the file with ACLs. */ }
}

function loadOrCreateBootstrapSecret(dataDir: string): string {
  const existing = readProtectedBootstrapSecret(dataDir);
  if (existing) return existing;
  const created = randomBytes(32).toString('base64url');
  writeProtectedBootstrapSecret(dataDir, created);
  return created;
}

function removeBootstrapSecret(dataDir: string): void {
  try { fs.unlinkSync(bootstrapSecretPath(dataDir)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  bootstrapSecret = null;
}

function requestJson<T>(pathname: string, requestIdentity: LanTlsIdentity, options: LocalRequestOptions = {}): Promise<T> {
  if (!origin) return Promise.reject(new Error('The unified LoomTV server is not running.'));
  const url = new URL(pathname, origin);
  const body = options.body ? JSON.stringify(options.body) : undefined;
  const expectedFingerprint = Buffer.from(requestIdentity.certFingerprint, 'hex');
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method: options.method || 'GET',
      ca: requestIdentity.certificatePem,
      headers: {
        ...(body ? {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        } : {}),
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        ...(options.trustedSetup && desktopSetupToken ? { 'x-loomtv-desktop-setup': desktopSetupToken } : {}),
      },
      checkServerIdentity: (_host, certificate) => {
        const actual = certificate.raw
          ? createHash('sha256').update(certificate.raw).digest()
          : Buffer.alloc(0);
        return actual.length === expectedFingerprint.length && actual.equals(expectedFingerprint)
          ? undefined
          : new Error('The local LoomTV server certificate did not match its saved identity.');
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      let total = 0;
      response.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > 512 * 1024) request.destroy(new Error('The local LoomTV server response was too large.'));
        else chunks.push(chunk);
      });
      response.once('end', () => {
        try {
          const responseBody = Buffer.concat(chunks).toString('utf8');
          if ((response.statusCode || 500) === 204) {
            resolve(undefined as T);
            return;
          }
          const payload = JSON.parse(responseBody) as ApiEnvelope<T>;
          if ((response.statusCode || 500) >= 400 || payload.ok === false) {
            reject(Object.assign(new Error(payload.error?.message || `The local LoomTV server rejected the request (${response.statusCode || 500}).`), {
              status: response.statusCode || 500,
            }));
            return;
          }
          resolve((payload.data ?? payload) as T);
        } catch (error) {
          reject(error);
        }
      });
    });
    request.setTimeout(10_000, () => request.destroy(new Error('The local LoomTV server did not respond.')));
    request.once('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

async function requestNativeJson<T>(pathname: string, options: Pick<LocalRequestOptions, 'method' | 'body'> = {}): Promise<T> {
  const requestIdentity = identity;
  if (!requestIdentity || !host) throw new Error('The unified desktop host is not running.');
  return nativeOwner.send((token) => {
    if (identity !== requestIdentity) throw new Error('The unified desktop host changed before the request.');
    return requestJson<T>(pathname, requestIdentity, { ...options, token });
  });
}

function installCanonicalCertificatePin(): void {
  if (certificatePinInstalled || !identity || !origin) return;
  certificatePinInstalled = true;
  const expectedOrigin = new URL(origin).origin;
  const expectedFingerprint = identity.certFingerprint.replace(/[^0-9a-f]/gi, '').toLowerCase();
  app.on('certificate-error', (event, _webContents, value, _error, certificate, callback) => {
    let matches: boolean;
    try {
      matches = new URL(value).origin === expectedOrigin
        && new X509Certificate(certificate.data).fingerprint256.replace(/[^0-9a-f]/gi, '').toLowerCase() === expectedFingerprint;
    } catch {
      matches = false;
    }
    if (matches) event.preventDefault();
    callback(matches);
  });
}

export function getUnifiedDesktopServerState(): UnifiedDesktopServerState {
  try {
    return {
      ...state,
      ownerConfigured: state.ownerConfigured && (!state.ready || !host || !host.nativeOwnerPasswordPending()),
    };
  } catch (error) {
    // Status is polled by the tray. A failed read must not advertise a healthy
    // host or throw from the poll timer. The next poll retries the same host.
    return {
      enabled: state.enabled,
      ready: false,
      ownerConfigured: false,
      error: error instanceof Error ? error.message : 'The server database could not be read.',
    };
  }
}

export async function waitForUnifiedDesktopServerState(): Promise<UnifiedDesktopServerState> {
  if (startup) await startup;
  return getUnifiedDesktopServerState();
}

export function getUnifiedDesktopLanAdvertisement(): { port: number; certFingerprint: string } | null {
  const address = host?.address();
  if (!state.enabled || !state.ready || !address || address.host === '127.0.0.1' || !identity?.certFingerprint) return null;
  return { port: address.port, certFingerprint: identity.certFingerprint };
}

async function ensureCanonicalProfile(name: string): Promise<void> {
  const listed = await requestNativeJson<{ profiles: Array<{ name?: string }> }>('/api/v1/profiles');
  if (listed.profiles.some((profile) => profile.name === name)) return;
  await requestNativeJson('/api/v1/profiles', {
    method: 'POST',
    body: { name },
  });
}

// Local clients can authenticate the existing HTTPS endpoint without opening
// the catalog database or reading the server's private key.
function publishLiveDesktopEndpoint(dataDir: string, address: string, certificatePem: string, handoffToken: string): void {
  const destination = path.join(dataDir, 'live-desktop-server.json');
  const temporary = destination + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, origin: address, certificatePem, ...(handoffToken ? { handoffToken } : {}) }), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, destination);
  } catch {
    console.warn('[unified desktop] Could not publish the local server address.');
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* The rename removed it. */ }
  }
}

export function startUnifiedDesktopServer(setupHooks: UnifiedDesktopSetupHooks = {}): Promise<UnifiedDesktopServerState> {
  startup ??= startServer(setupHooks);
  return startup;
}

async function startServer(setupHooks: UnifiedDesktopSetupHooks): Promise<UnifiedDesktopServerState> {
  const { fileOrganization, desktopMediaSources, desktopSkipMarkers, desktopActiveProfileId, ...desktopSetupHooks } = setupHooks;
  if (!enabledByEnvironment()) {
    state = { enabled: false, ready: false, ownerConfigured: false };
    return getUnifiedDesktopServerState();
  }

  const dataDir = configuredDataDir();
  if (!dataDir) {
    state = {
      enabled: true,
      ready: false,
      ownerConfigured: false,
      error: `${TEST_FLAG}=1 requires LOOMTV_DATA_DIR so the test cannot touch the live LoomTV database.`,
    };
    return getUnifiedDesktopServerState();
  }

  state = { enabled: true, ready: false, ownerConfigured: state.ownerConfigured };
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    identity = loadOrCreateLanTlsIdentity(dataDir, getLocalNetworkAddresses());
    const protectedSecretExists = fs.existsSync(bootstrapSecretPath(dataDir));
    bootstrapSecret = !fs.existsSync(canonicalStatePath(dataDir)) || protectedSecretExists
      ? loadOrCreateBootstrapSecret(dataDir)
      : null;
    desktopSetupToken = randomBytes(48).toString('base64url');
    desktopHandoffToken = randomBytes(48).toString('base64url');
    const sourceAssets = path.resolve(app.getAppPath(), '../server/src');
    const desktopAssets = path.resolve(app.getAppPath(), 'src/headless');
    const packagedAsset = (name: string, developmentPath: string) => (
      app.isPackaged ? path.join(process.resourcesPath, name) : developmentPath
    );
    const configuredPort = Number.parseInt(String(process.env.LOOMTV_CANONICAL_PORT || ''), 10);

    const explicitPort = Number.isInteger(configuredPort) && configuredPort > 0;
    // The desktop LAN media server already owns 3848. Keep the unified
    // administration server on its own default port so enabling the test
    // cannot silently hide the admin entry after an EADDRINUSE failure.
    const preferredPort = explicitPort ? configuredPort : 3948;
    const tlsIdentity = identity;
    const hostOptions = (port: number): Parameters<typeof createCanonicalServerHost>[0] => ({
      migrationReady: true,
      // Native playback keeps its existing LAN transport. The canonical host
      // shares storage and serves administration locally unless explicitly enabled.
      host: ['1', 'true', 'yes', 'on'].includes(String(process.env[TEST_FLAG] || '').trim().toLowerCase())
        ? '0.0.0.0'
        : '127.0.0.1',
      port,
      paths: {
        dataDir,
        cacheDir: path.join(dataDir, 'canonical-cache'),
        mediaDir: null,
      },
      version: app.getVersion(),
      ffmpegPath: findFFmpeg() || undefined,
      ffprobePath: findFFprobe() || undefined,
      requireSecureTransport: true,
      requireBootstrapSecret: false,
      tls: { cert: tlsIdentity.certificatePem, key: tlsIdentity.privateKeyPem },
      certificateFingerprint: tlsIdentity.certFingerprint,
      bootstrapSecret: bootstrapSecret || undefined,
      desktopSetupToken,
      desktopHandoffToken,
      desktopActiveProfileId: () => {
        try { return desktopActiveProfileId?.() ?? null; } catch { return null; }
      },
      pickFolder: async () => {
        const result = await dialog.showOpenDialog({
          title: 'Choose a library folder',
          properties: ['openDirectory', 'createDirectory'],
        });
        return result.canceled ? null : result.filePaths[0] || null;
      },
      setupHooks: {
        ...desktopSetupHooks,
        ownerCreated: (session) => { nativeOwner.set(session); },
      },
      fileOrganization,
      desktopMediaSources,
      desktopSkipMarkers,
      adminHtmlPath: packagedAsset('admin.html', path.join(desktopAssets, 'admin.html')),
      adminIconsPath: packagedAsset('lucide-icons.svg', path.join(desktopAssets, 'lucide-icons.svg')),
      webAppHtmlPath: packagedAsset('web-app.html', path.join(sourceAssets, 'web-app.html')),
      setupHtmlPath: packagedAsset('setup.html', path.join(sourceAssets, 'setup.html')),
      compatibilityHandler: async () => false,
    });
    // Clients find this server through the LAN advertisement, so another
    // program holding 3948 should move it rather than leave it off. An
    // explicitly configured port stays exact.
    const candidatePorts = explicitPort
      ? [preferredPort]
      : Array.from({ length: CANONICAL_PORT_ATTEMPTS }, (_, offset) => preferredPort + offset);
    let address: { host: string; port: number } | null = null;
    for (const [attempt, port] of candidatePorts.entries()) {
      // A host caches its first start, failed or not, so each port gets a new one.
      host = createCanonicalServerHost(hostOptions(port));
      try {
        address = await host.start();
        break;
      } catch (error) {
        host = null;
        const inUse = (error as NodeJS.ErrnoException | null)?.code === 'EADDRINUSE';
        if (!inUse || attempt === candidatePorts.length - 1) throw error;
        console.warn(`[unified desktop] Port ${port} is in use; trying ${port + 1}.`);
      }
    }
    if (!address) throw new Error('The canonical server did not start.');
    origin = `https://127.0.0.1:${address.port}`;
    configureDesktopSetupChannel(desktopSetupToken);
    configureCanonicalWindow(origin);
    installCanonicalCertificatePin();
    const setup = await requestJson<{ ownerConfigured: boolean; required: boolean }>('/api/v1/setup/state', identity, {
      trustedSetup: true,
    });
    setupRequired = setup.required;
    if (setup.ownerConfigured) removeBootstrapSecret(dataDir);
    if (setup.ownerConfigured) await nativeOwner.token();
    // Hand off only after an owner exists; before that there is no session to share.
    publishLiveDesktopEndpoint(dataDir, origin, tlsIdentity.certificatePem, setup.ownerConfigured ? desktopHandoffToken : '');
    state = {
      enabled: true,
      ready: true,
      ownerConfigured: setup.ownerConfigured,
      adminUrl: `${origin}/admin/`,
      appUrl: `${origin}/app/`,
    };
  } catch (error) {
    await host?.stop().catch(() => undefined);
    host = null;
    state = {
      enabled: true,
      ready: false,
      ownerConfigured: false,
      error: error instanceof Error ? error.message : 'The unified LoomTV server could not start.',
    };
  }
  return getUnifiedDesktopServerState();
}

export async function configureUnifiedDesktopOwner(input: { name: string; password: string }): Promise<UnifiedDesktopServerState> {
  await startup;
  if (!state.enabled) return getUnifiedDesktopServerState();
  if (!state.ready || !identity) throw new Error(state.error || 'The unified LoomTV server is not ready.');
  const name = String(input.name || '').trim();
  const password = String(input.password || '');
  if (!name) throw new Error('Enter an administrator name.');
  if (password.length < 8 || password.length > 256) throw new Error('The administrator password must contain between 8 and 256 characters.');
  if (host?.nativeOwnerPasswordPending()) {
    await host.configureNativeOwner({ name, password });
    nativeOwner.reset();
    state = { ...state, ownerConfigured: true };
    return getUnifiedDesktopServerState();
  }
  if (state.ownerConfigured) {
    await ensureCanonicalProfile(name);
    return getUnifiedDesktopServerState();
  }
  const created = await requestJson<{ adminToken: string; expiresAt: number }>('/api/v1/setup/owner', identity, {
    method: 'POST',
    trustedSetup: true,
    body: { name, password, serverName: `${name}'s LoomTV`, language: 'en', sessionMode: 'bearer' },
  });
  nativeOwner.set(created);
  const dataDir = configuredDataDir();
  if (dataDir) removeBootstrapSecret(dataDir);
  state = { ...state, ownerConfigured: true };
  await ensureCanonicalProfile(name);
  return getUnifiedDesktopServerState();
}

export async function openUnifiedDesktopAdmin(): Promise<boolean> {
  await startup;
  if (!state.ready || !state.adminUrl) return false;
  await shell.openExternal(state.adminUrl);
  return true;
}

export function openUnifiedDesktopSetup(onComplete: () => void): boolean {
  if (!state.enabled || !state.ready || !setupRequired) return false;
  openCanonicalSetupWindow(() => {
    const dataDir = configuredDataDir();
    if (dataDir) removeBootstrapSecret(dataDir);
    state = { ...state, ownerConfigured: true };
    setupRequired = false;
    onComplete();
  });
  return true;
}

export async function stopUnifiedDesktopServer(): Promise<void> {
  await startup?.catch(() => undefined);
  closeCanonicalSetupWindow();
  const current = host;
  host = null;
  origin = '';
  identity = null;
  nativeOwner.reset();
  desktopSetupToken = '';
  desktopHandoffToken = '';
  setupRequired = false;
  state = { ...state, ready: false };
  await current?.stop();
  startup = null;
}
