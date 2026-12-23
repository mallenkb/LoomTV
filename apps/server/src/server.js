import fs from 'node:fs/promises';
import path from 'node:path';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import process from 'node:process';
import { MEDIA_CORE_CONTRACT_VERSION } from '@loom-media-server/media-core';
import { VIDEO_CONTRACT_VERSION } from '@loom-media-server/video-contracts';
import { createAdminApiHandler, createAdminPage } from './admin-page.js';
import { createCanonicalPersistence } from './canonical-persistence.js';
import { createHeadlessMediaService } from './media-service.js';
import { createPublicApiHandler, publicHealthSummary } from './public-api.js';
import { remoteRouteClass } from './remote-policy.js';
import { createLegacyV2CompatibilityHandler } from './legacy-v2-adapter.js';
import { createBootstrapSecurity } from './secure-bootstrap.js';
import { createDesktopSetupChannel, DESKTOP_HANDOFF_HEADER } from './desktop-setup-channel.js';
import { createSetupPage } from './setup-page.js';
import { createSetupService } from './setup-service.js';
import { createHeadlessTranscoder } from './transcoder.js';
import { createTrustedProxyPolicy } from './trusted-proxy.js';
import { assertTransportConfiguration } from './transport-security.js';
import { canonicalPublicError, errorDetails } from './public-error.js';
import { createWebAppPage } from './web-app.js';

export { isCanonicalSetupRequired } from './setup-service.js';

const SERVICE_NAME = 'loomtv-headless-server';
const CONTRACT_VERSION = VIDEO_CONTRACT_VERSION;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const DEFAULT_TERM_GRACE_MS = 2_000;

/** @param {import('./server.d.ts').CanonicalRuntimeOptions['tls']} tls */
function verifyDirectTls(tls) {
  if (!tls) return false;
  if (!tls.cert || !tls.key) {
    throw Object.assign(new Error('Direct TLS requires both certificate and private-key material.'), {
      code: 'TLS_CONFIGURATION_INVALID',
    });
  }
  try {
    const certificate = new X509Certificate(tls.cert);
    const privateKey = createPrivateKey(tls.key);
    if (!certificate.checkPrivateKey(privateKey)) throw new Error('The TLS certificate does not match the private key.');
    const validFrom = Date.parse(certificate.validFrom);
    const validTo = Date.parse(certificate.validTo);
    const currentTime = Date.now();
    if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || currentTime < validFrom || currentTime > validTo) {
      throw new Error('The TLS certificate is not currently valid.');
    }
    return certificate.fingerprint256.replaceAll(':', '').toLowerCase();
  } catch (error) {
    throw Object.assign(new Error(`Direct TLS configuration is invalid: ${errorDetails(error).message || String(error)}`), {
      code: 'TLS_CONFIGURATION_INVALID',
      cause: error,
    });
  }
}

/** @param {unknown} value */
function configuredCertificateFingerprint(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const normalized = String(value).replaceAll(':', '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    throw Object.assign(new Error('The advertised certificate fingerprint must be a SHA-256 hex digest.'), {
      code: 'TLS_CONFIGURATION_INVALID',
    });
  }
  return normalized;
}

/** @param {http.ServerResponse} res @param {number} status @param {unknown} payload */
function jsonResponse(res, status, payload, method = 'GET') {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  if (method === 'HEAD') {
    res.end();
    return;
  }
  res.end(body);
}

/** @param {http.ServerResponse} res */
function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}

/** @param {http.Server} server @param {string} fallbackHost */
function formatAddress(server, fallbackHost) {
  const address = server.address();
  if (!address || typeof address === 'string') return { host: fallbackHost, port: 0 };
  const host = address.address === '::' ? 'localhost' : address.address;
  return { host, port: address.port };
}

/** @param {string | null | undefined} mediaDir */
async function inspectMediaPath(mediaDir) {
  if (!mediaDir) return { configured: false, state: 'unconfigured', path: null };
  try {
    const stat = await fs.stat(mediaDir);
    return {
      configured: true,
      state: stat.isDirectory() ? 'online' : 'not-directory',
      path: mediaDir,
      readable: true,
    };
  } catch (error) {
    return {
      configured: true,
      state: errorDetails(error).code === 'EACCES' ? 'permission-denied' : 'offline',
      path: mediaDir,
      readable: false,
    };
  }
}

/** @param {import('./server.d.ts').CanonicalRuntimeOptions} options */
export function createCanonicalVideoServer(options) {
  // Parse before constructing services so malformed trust configuration fails
  // startup without opening a listener or silently falling back to broad trust.
  const proxyPolicy = createTrustedProxyPolicy(options.trustedProxies);
  const startedAt = new Date().toISOString();
  const startedAtMs = Date.now();
  const directCertificateFingerprint = verifyDirectTls(options.tls);
  const advertisedCertificateFingerprint = configuredCertificateFingerprint(options.certificateFingerprint);
  if (directCertificateFingerprint && advertisedCertificateFingerprint
    && directCertificateFingerprint !== advertisedCertificateFingerprint) {
    throw Object.assign(new Error('The advertised certificate fingerprint does not match the direct TLS certificate.'), {
      code: 'TLS_CONFIGURATION_INVALID',
    });
  }
  const certificateFingerprint = advertisedCertificateFingerprint || directCertificateFingerprint || undefined;
  const directTls = Boolean(directCertificateFingerprint);
  const transport = directTls ? 'https' : 'http';
  const deploymentMode = options.deploymentMode === 'desktop-hosted' ? 'desktop-hosted' : 'standalone';
  const requireBootstrapSecret = options.requireBootstrapSecret !== false;
  /** @type {http.Server} */
  let server;
  /** @type {Promise<void> | undefined} */
  let stopPromise;
  let draining = false;
  let organizingFiles = false;
  /** @type {Map<http.IncomingMessage, http.ServerResponse>} */
  const activeRequests = new Map();
  const transcoder = options.transcoder
    || createHeadlessTranscoder({ ffmpegPath: options.ffmpegPath, ffprobePath: options.ffprobePath, cacheDir: path.join(options.paths.dataDir, 'transcode-capabilities') });
  /** @type {ReturnType<typeof createHeadlessMediaService>} */
  let mediaService;
  const mediaClock = typeof options.clock === 'function' ? { now: options.clock } : options.clock;
  const stateClock = typeof options.clock === 'function' ? options.clock : options.clock?.now;
  const bootstrapSecurity = options.bootstrapSecurity || createBootstrapSecurity({
    dataDir: options.paths.dataDir,
    required: requireBootstrapSecret,
    secret: options.bootstrapSecret,
    secretFile: options.bootstrapSecretFile,
    onGenerated: options.onBootstrapSecretGenerated,
    onWarning: options.onBootstrapWarning,
  });

  const healthPayload = async () => {
    const address = formatAddress(server, options.host);
    const port = address.port || options.port;
    const transcoderHealth = transcoder.getHealth();
    const admission = mediaService?.getAdmissionHealth?.();
    const quotaPromise = mediaService?.getCacheQuotaHealth?.();
    const quota = quotaPromise ? await Promise.resolve(quotaPromise).catch(() => null) : null;
    const admissionHealth = admission
      ? { ...admission, ...(quota ? { quota } : {}) }
      : quota ? { quota } : null;
    return {
      ok: true,
      status: draining ? 'draining' : 'ready',
      service: SERVICE_NAME,
      contractVersion: CONTRACT_VERSION,
      mediaCoreContractVersion: MEDIA_CORE_CONTRACT_VERSION,
      version: options.version,
      deploymentMode,
      headless: deploymentMode === 'standalone',
      port,
      transport,
      pid: process.pid,
      hostname: os.hostname(),
      startedAt,
      uptimeSeconds: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
      server: {
        host: options.host,
        port,
        address: `${transport}://${address.host}:${port}`,
        transport,
        ...(certificateFingerprint ? { certificateFingerprint } : {}),
      },
      paths: {
        data: options.paths.dataDir,
        cache: options.paths.cacheDir,
        media: options.paths.mediaDir,
      },
      media: await inspectMediaPath(options.paths.mediaDir),
      capabilities: {
        headless: deploymentMode === 'standalone',
        adminUi: true,
        webApp: true,
        publicApi: true,
        profiles: true,
        watchProgress: true,
        desktopRoutes: false,
        mediaStreaming: true,
        libraryScanning: true,
        transcoding: transcoderHealth.available,
        hardwareAcceleration: transcoderHealth.hardwareAcceleration,
      },
      transcoder: { ...transcoderHealth, ...(admissionHealth ? { admission: admissionHealth } : {}) },
    };
  };

  const persistence = createCanonicalPersistence({
    openDatabase: options.openDatabase,
    dataDir: options.paths.dataDir,
    mediaDir: options.paths.mediaDir || undefined,
    version: options.version,
    baseUrl: options.host === '0.0.0.0' ? undefined : `${transport}://${options.host}:${options.port}`,
    getRuntimeHealth: healthPayload,
    getSessions: () => mediaService?.listSessions() || [],
    onPlaybackSessionsRevoked: /** @param {string} principalId @param {string} reason */ (principalId, reason) => mediaService?.revokePrincipal?.(principalId, reason),
    onPlaybackSessionsRevokedForItem: /** @param {string} itemId @param {string} reason */ (itemId, reason) => mediaService?.revokeItem?.(itemId, reason),
    onAuthenticationSessionRevoked: /** @param {string} sessionId @param {string} reason */ (sessionId, reason) => mediaService?.revokeAuthenticationSession?.(sessionId, reason),
    onAllPlaybackSessionsRevoked: /** @param {string} reason */ (reason) => mediaService?.revokeAllPlaybackSessions?.(reason),
    getCertificateFingerprint: () => certificateFingerprint || undefined,
    clientAddress: /** @param {http.IncomingMessage} req */ (req) => proxyPolicy.clientAddress(req),
    proxyPolicy,
    clock: stateClock,
    probeMedia: /** @param {string} filePath @param {{ sourceId?: string, signal?: AbortSignal }} probeOptions */ async (filePath, probeOptions) => {
      if (!transcoder.getHealth().available) return null;
      return transcoder.probeMedia(filePath, probeOptions);
    },
    bootstrapSecurity,
    requireBootstrapSecret,
  });
  const fileOrganization = deploymentMode === 'desktop-hosted' ? options.fileOrganization : undefined;
  const adminService = persistence.accounts;
  const clientState = persistence.profiles;
  const pairingService = persistence.pairing;
  const remotePolicy = persistence.remote;
  mediaService = createHeadlessMediaService({
    adminService,
    clientState,
    transcoder,
    cacheDir: options.paths.cacheDir,
    authorize: adminService.authorizeRequest,
    remotePolicy,
    clock: mediaClock,
    playbackSessionRegistry: options.playbackSessionRegistry,
    playbackSessionOptions: options.playbackSessionOptions,
    transcodeAdmission: options.transcodeAdmission,
    transcodeAdmissionOptions: options.transcodeAdmissionOptions,
    cacheQuotaOptions: options.cacheQuotaOptions,
    transcodeQuotaOptions: options.transcodeQuotaOptions,
    cacheFileSystem: options.cacheFileSystem,
    spawnProcess: options.spawnProcess,
  });
  const setupService = createSetupService({
    store: persistence.store,
    isOwnerConfigured: () => adminService.isOwnerConfigured(),
  });
  const desktopSetupChannel = createDesktopSetupChannel({
    token: options.desktopSetupToken,
    clientAddress: /** @param {http.IncomingMessage} req */ (req) => proxyPolicy.clientAddress(req),
  });
  // Only the in-process desktop host may hand its owner session to another
  // local app. A standalone server never exposes the handoff route.
  const desktopHandoffChannel = deploymentMode === 'desktop-hosted' && options.desktopHandoffToken
    ? createDesktopSetupChannel({
      token: options.desktopHandoffToken,
      header: DESKTOP_HANDOFF_HEADER,
      clientAddress: /** @param {http.IncomingMessage} req */ (req) => proxyPolicy.clientAddress(req),
    })
    : null;
  // Every surface reads the same status, so `/app`, `/admin`, and `/setup`
  // agree on whether this installation still needs setup.
  const setupStatus = async () => setupService.status();
  const setupPage = createSetupPage({ htmlPath: options.setupHtmlPath, getSetupStatus: setupStatus });
  const adminPage = createAdminPage({
    htmlPath: options.adminHtmlPath,
    iconsPath: options.adminIconsPath,
    getSetupStatus: setupStatus,
  });
  const adminApi = createAdminApiHandler({
    service: adminService,
    authorize: adminService.authorizeRequest,
    ownerConfigured: adminService.isOwnerConfigured,
    requireSecureTransport: options.requireSecureTransport === true,
    requireBootstrapSecret,
    proxyPolicy,
    certificatePem: options.tls?.cert,
  });
  const webApp = createWebAppPage({ htmlPath: options.webAppHtmlPath, getSetupStatus: setupStatus });
  const publicApi = createPublicApiHandler({
    service: adminService,
    clientState,
    mediaService,
    pairingService,
    remotePolicy,
    setupService,
    setupHooks: options.setupHooks,
    getRuntimeHealth: healthPayload,
    version: options.version,
    requireSecureTransport: options.requireSecureTransport === true,
    requireBootstrapSecret,
    proxyPolicy,
    desktopSetupChannel,
    desktopHandoffChannel,
    desktopActiveProfileId: deploymentMode === 'desktop-hosted' ? options.desktopActiveProfileId : undefined,
    pickFolder: options.pickFolder,
    fileOrganization,
    desktopMediaSources: deploymentMode === 'desktop-hosted' ? options.desktopMediaSources : undefined,
    desktopSkipMarkers: deploymentMode === 'desktop-hosted' ? options.desktopSkipMarkers : undefined,
    async runFileOrganization(req, execute) {
      if (draining || req.aborted || organizingFiles || activeRequests.size !== 1 || activeRequests.get(req)?.destroyed !== false
        || adminService.isLibraryScanRunning() || mediaService.hasPlaybackSessions()) {
        throw Object.assign(new Error('Wait for playback and library activity to finish, then try again.'), { status: 409, code: 'conflict' });
      }
      organizingFiles = true;
      try { return await execute(); } finally { organizingFiles = false; }
    },
    deploymentMode,
  });
  const legacyV2 = createLegacyV2CompatibilityHandler({
    authorizeLegacyPairing: options.authorizeLegacyPairing,
    getCertificateFingerprint: () => certificateFingerprint,
    clientAddress: /** @param {http.IncomingMessage} req */ (req) => proxyPolicy.clientAddress(req),
  });

  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set();
  const shutdownTimeoutMs = typeof options.shutdownTimeoutMs === 'number' && Number.isFinite(options.shutdownTimeoutMs)
    ? Math.max(100, Math.min(60_000, Math.trunc(options.shutdownTimeoutMs)))
    : DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const termGraceMs = typeof options.termGraceMs === 'number' && Number.isFinite(options.termGraceMs)
    ? Math.max(0, Math.min(30_000, Math.trunc(options.termGraceMs)))
    : DEFAULT_TERM_GRACE_MS;
  /** @type {Promise<void> | undefined} */
  let closeListenerPromise;

  /** @param {number} milliseconds */
  function delay(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, milliseconds)));
  }

  function closeListener() {
    if (closeListenerPromise) return closeListenerPromise;
    if (!server.listening) {
      closeListenerPromise = Promise.resolve();
      return closeListenerPromise;
    }
    closeListenerPromise = new Promise((resolve) => {
      try {
        server.close((error) => {
          if (error && errorDetails(error).code !== 'ERR_SERVER_NOT_RUNNING') console.error('[loomtv-server] listener close failed:', error);
          resolve();
        });
      } catch (error) {
        if (errorDetails(error).code !== 'ERR_SERVER_NOT_RUNNING') console.error('[loomtv-server] listener close failed:', error);
        resolve();
      }
    });
    return closeListenerPromise;
  }

  /** @param {import('./public-api.js').ApiRequest} req @param {http.ServerResponse} res */
  const handleRequest = async (req, res) => {
    let requestHandled;
    try {
      applySecurityHeaders(res);
      if (draining) {
        jsonResponse(res, 503, { ok: false, error: 'server_draining' }, req.method);
        return;
      }
      const requestUrl = new URL(req.url || '/', `${transport}://${req.headers.host || 'localhost'}`);
      const publicHealthRequest = (req.method === 'GET' || req.method === 'HEAD')
        && ['/healthz', '/api/health', '/api/ping'].includes(requestUrl.pathname);
      if (organizingFiles && !publicHealthRequest) {
        req.resume();
        jsonResponse(res, 503, { ok: false, error: { code: 'request_failed', message: 'File organization is in progress. Try again shortly.' } }, req.method);
        return;
      }
      if (fileOrganization && !publicHealthRequest) {
        activeRequests.set(req, res);
        let handlerFinished = false;
        let responseFinished = false;
        const release = () => { if (handlerFinished && responseFinished) activeRequests.delete(req); };
        const responseDone = () => { responseFinished = true; release(); };
        res.once('finish', responseDone).once('close', responseDone);
        requestHandled = () => { handlerFinished = true; release(); };
      }
      req.__loomRemoteContext = remotePolicy.preflight(req, remoteRouteClass(req.method, requestUrl.pathname));
      const usesDeviceCredential = /^LoomDevice\s+/i.test(String(req.headers.authorization || ''));
      const usesLegacyV2Credential = requestUrl.pathname.startsWith('/api/v2/');
      const usesLegacyStreamCapability = requestUrl.pathname === '/stream' || requestUrl.pathname.startsWith('/hls/');
      if ((usesDeviceCredential || usesLegacyV2Credential || usesLegacyStreamCapability) && !proxyPolicy.isSecureRequest(req)) {
        jsonResponse(res, 426, {
          ok: false,
          error: 'secure_transport_required',
          message: 'Device and compatibility credentials are accepted only over HTTPS or a trusted secure proxy.',
        }, req.method);
        return;
      }
      const isPublicCleartextRoute = (req.method === 'GET' || req.method === 'HEAD') && (
        requestUrl.pathname === '/'
        || requestUrl.pathname === '/healthz'
        || requestUrl.pathname === '/api/health'
        || requestUrl.pathname === '/api/ping'
        || requestUrl.pathname === '/api/v1'
        || requestUrl.pathname === '/api/v1/discovery'
        || requestUrl.pathname === '/api/v1/health'
        || requestUrl.pathname === '/api/v1/auth/onboarding'
        || requestUrl.pathname === '/api/v1/setup/state'
        || requestUrl.pathname === '/setup'
        || requestUrl.pathname === '/setup/'
        || requestUrl.pathname === '/api/v1/openapi.json'
        || requestUrl.pathname === '/api/admin/bootstrap'
      );
      if (options.requireSecureTransport === true && !isPublicCleartextRoute && !proxyPolicy.isSecureRequest(req)) {
        jsonResponse(res, 426, {
          ok: false,
          error: 'secure_transport_required',
          message: 'Use HTTPS for credential, API, and media requests.',
        }, req.method);
        return;
      }
      if (await setupPage(req, res)) return;
      if (await webApp(req, res)) return;
      if (await adminPage(req, res)) return;
      if (await adminApi(req, res)) return;
      if (await publicApi(req, res)) return;
      // Media handlers return false only when the pathname is not theirs;
      // a successful response may itself resolve to undefined after piping.
      if ((await mediaService.handle(req, res, requestUrl)) !== false) return;
      if (await legacyV2(req, res, {
        adminService,
        clientState,
        mediaService,
        pairingService,
        remotePolicy,
        persistence,
        deploymentMode,
      })) return;
      if (typeof options.compatibilityHandler === 'function'
        && await options.compatibilityHandler(req, res, {
          adminService,
          clientState,
          mediaService,
          pairingService,
          remotePolicy,
          persistence,
          deploymentMode,
        })) return;
      if (publicHealthRequest) {
        const health = await healthPayload();
        jsonResponse(res, 200, {
          ok: true,
          service: SERVICE_NAME,
          contractVersion: CONTRACT_VERSION,
          mediaCoreContractVersion: MEDIA_CORE_CONTRACT_VERSION,
          ...publicHealthSummary(health),
        }, req.method);
        return;
      }
      if (requestUrl.pathname === '/api/transcoder/capabilities' && (req.method === 'GET' || req.method === 'HEAD')) {
        const principal = await adminService.authenticateRequest(req);
        if (!principal) {
          jsonResponse(res, 401, { ok: false, error: 'admin_auth_required' }, req.method);
          return;
        }
        if (!await adminService.authorizePrincipal(principal, 'admin.read')) {
          jsonResponse(res, 403, { ok: false, error: 'permission_denied' }, req.method);
          return;
        }
        jsonResponse(res, 200, { ok: true, data: transcoder.getHealth() }, req.method);
        return;
      }
      if (requestUrl.pathname === '/api/transcoder/self-test' && (req.method === 'GET' || req.method === 'HEAD')) {
        const principal = await adminService.authenticateRequest(req);
        if (!principal) {
          jsonResponse(res, 401, { ok: false, error: 'admin_auth_required' }, req.method);
          return;
        }
        if (!await adminService.authorizePrincipal(principal, 'admin.read')) {
          jsonResponse(res, 403, { ok: false, error: 'permission_denied' }, req.method);
          return;
        }
        jsonResponse(res, 200, { ok: true, data: await transcoder.getSelfTest() }, req.method);
        return;
      }
      if (requestUrl.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
        jsonResponse(res, 200, {
          ok: true,
          service: SERVICE_NAME,
          message: 'Loom Media Server headless service is running.',
          health: '/api/health',
        }, req.method);
        return;
      }
      jsonResponse(res, 404, { ok: false, error: 'not_found' });
    } catch (error) {
      const normalized = canonicalPublicError(error);
      if (normalized.status >= 500) console.error('[loomtv-server] request failed:', error);
      if (!res.headersSent) {
        const isCanonical = String(req.url || '').startsWith('/api/v1');
        jsonResponse(res, normalized.status, isCanonical
          ? { ok: false, error: { code: normalized.code, message: normalized.status >= 500
            ? 'The hosted API request could not be completed.' : errorDetails(error).message || 'The request was rejected.' } }
          : { ok: false, error: normalized.code, message: normalized.status >= 500
            ? 'The server request could not be completed.' : errorDetails(error).message || 'The request was rejected.' }, req.method);
      }
      else res.destroy();
    } finally {
      requestHandled?.();
    }
  };
  server = directTls && options.tls
    ? https.createServer({ cert: options.tls.cert, key: options.tls.key, minVersion: 'TLSv1.2' }, handleRequest)
    : http.createServer(handleRequest);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    if (draining) socket.end();
  });

  return {
    address() {
      return formatAddress(server, options.host);
    },
    async createDesktopOwnerSession() {
      if (deploymentMode !== 'desktop-hosted' || !desktopSetupChannel.enabled) {
        throw Object.assign(new Error('Native owner access requires a configured desktop host.'), {
          code: 'native_owner_access_unavailable',
        });
      }
      if (draining || !server.listening) throw Object.assign(new Error('The desktop host is not running.'), {
        code: 'server_draining',
      });
      const session = await adminService.createNativeOwnerSession();
      return { adminToken: session.adminToken, expiresAt: session.expiresAt };
    },
    nativeOwnerPasswordPending() { return persistence.store.nativeOwnerPasswordPending(); },
    /** @param {{name: string; password: string}} input */
    async configureNativeOwner(input) {
      if (deploymentMode !== 'desktop-hosted' || !desktopSetupChannel.enabled || draining || !server.listening) {
        throw Object.assign(new Error('Native owner setup requires the running desktop host.'),{code:'native_owner_access_unavailable'});
      }
      await adminService.configureNativeOwner(input);
    },
    async start() {
      if (draining) throw Object.assign(new Error('The server is shutting down.'), { code: 'server_draining' });
      if (server.listening) return this.address();
      assertTransportConfiguration({
        host: options.host,
        directTls,
        proxyPolicy,
        requireSecureTransport: options.requireSecureTransport === true,
        developmentAllowInsecureNonLoopback: options.developmentAllowInsecureNonLoopback === true,
      });
      try {
        await persistence.start();
        await clientState.repairChildProfileRestrictions();
        await bootstrapSecurity.initialize({ ownerConfigured: await adminService.isOwnerConfigured() });
        await new Promise(/** @param {(value?: void) => void} resolve */ (resolve, reject) => {
          /** @param {Error} error */
          const onError = (error) => {
            server.off('listening', onListening);
            reject(error);
          };
          const onListening = () => {
            server.off('error', onError);
            resolve();
          };
          server.once('error', onError);
          server.once('listening', onListening);
          server.listen(options.port, options.host);
        });
        return this.address();
      } catch (error) {
        draining = true;
        const cleanup = await Promise.allSettled([
          closeListener(),
          persistence.stop(),
          mediaService.stop({ termGraceMs }),
        ]);
        for (const socket of sockets) socket.destroy();
        const cleanupErrors = cleanup.filter((result) => result.status === 'rejected').map((result) => result.reason);
        if (cleanupErrors.length) {
          throw new AggregateError([error, ...cleanupErrors], 'Canonical server startup failed and cleanup was incomplete.', { cause: error });
        }
        throw error;
      }
    },
    async stop() {
      if (stopPromise) return stopPromise;
      draining = true;
      stopPromise = (async () => {
        const shutdownErrors = [];
        // Mark the service draining before closing the listener so requests
        // already queued by a keep-alive connection cannot start new work.
        server.closeIdleConnections?.();
        const listenerClosed = closeListener();
        const servicesStopped = Promise.allSettled([
          persistence.stop(),
          mediaService.stop({ termGraceMs }),
        ]);
        let completed = await Promise.race([
          Promise.all([listenerClosed, servicesStopped]).then(([, results]) => ({ completed: true, results })),
          delay(shutdownTimeoutMs).then(() => ({ completed: false, results: null })),
        ]);
        if (sockets.size) {
          for (const socket of sockets) socket.destroy();
          server.closeAllConnections?.();
        }
        await Promise.race([listenerClosed, delay(250)]);
        if (!completed.completed) {
          completed = await Promise.race([
            Promise.all([listenerClosed, servicesStopped]).then(([, results]) => ({ completed: true, results })),
            delay(250).then(() => ({ completed: false, results: null })),
          ]);
        }
        if (!completed.completed) {
          shutdownErrors.push(Object.assign(new Error('Canonical server shutdown exceeded its deadline.'), {
            code: 'server_shutdown_timeout',
          }));
        } else {
          for (const result of completed.results || []) {
            if (result.status === 'rejected') shutdownErrors.push(result.reason);
          }
        }
        if (shutdownErrors.length) throw new AggregateError(shutdownErrors, 'Canonical server did not shut down cleanly.');
      })();
      return stopPromise;
    },
  };
}

/** @param {string} packageRoot */
export async function readServerVersion(packageRoot) {
  try {
    const packageJson = JSON.parse(await fs.readFile(`${packageRoot}/package.json`, 'utf8'));
    return typeof packageJson.version === 'string' ? packageJson.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}
