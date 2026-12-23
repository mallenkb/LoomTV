import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

/**
 * The trusted local channel the desktop app uses to authorize first-owner
 * creation without asking anybody to copy a secret.
 *
 * The desktop main process mints a random token for the run, keeps it in
 * memory, and attaches it to requests from its own window at the network layer.
 * The page never sees it, so it is not in a form, a URL, a log, or browser
 * storage. A request only counts as trusted when it also arrives on the
 * loopback interface, which a LAN or reverse-proxy client cannot forge.
 */

const DESKTOP_SETUP_HEADER = 'x-loomtv-desktop-setup';
/**
 * The per-run token the desktop host publishes to other apps of the same OS
 * user, in its 0600 endpoint descriptor. It only exchanges for an expiring
 * owner session, so it is a separate token from the setup channel's.
 */
export const DESKTOP_HANDOFF_HEADER = 'x-loomtv-desktop-handoff';
const MIN_TOKEN_BYTES = 32;

/** @param {unknown} value */
function digest(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest();
}

/** @param {unknown} value */
function isLoopbackAddress(value) {
  const address = String(value || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (address === 'localhost' || address === '::1' || address === '::ffff:127.0.0.1') return true;
  if (isIP(address) === 4) return address.split('.').map(Number)[0] === 127;
  return false;
}

/** @param {{ token?: string, header?: string, clientAddress?: (req: import('node:http').IncomingMessage) => string }} options */
export function createDesktopSetupChannel({ token, header = DESKTOP_SETUP_HEADER, clientAddress } = {}) {
  const configured = typeof token === 'string' && Buffer.byteLength(token.trim()) >= MIN_TOKEN_BYTES
    ? token.trim()
    : null;
  if (token !== undefined && token !== null && token !== '' && !configured) {
    throw Object.assign(new Error(`The desktop setup token must contain at least ${MIN_TOKEN_BYTES} bytes.`), {
      code: 'desktop_setup_token_invalid',
    });
  }
  /** @type {(req: import('node:http').IncomingMessage) => string} */
  const addressOf = typeof clientAddress === 'function'
    ? clientAddress
    : (req) => req?.socket?.remoteAddress || '';

  return {
    get enabled() {
      return Boolean(configured);
    },
    /** True only for a loopback request carrying this run's desktop token.
     * @param {import('node:http').IncomingMessage | null | undefined} req
     */
    isTrustedRequest(req) {
      if (!configured || !req) return false;
      const presented = Array.isArray(req.headers?.[header])
        ? ''
        : String(req.headers?.[header] || '');
      if (!presented) return false;
      // Both the socket peer and the proxy-resolved client must be loopback.
      if (!isLoopbackAddress(req.socket?.remoteAddress) || !isLoopbackAddress(addressOf(req))) return false;
      return timingSafeEqual(digest(configured), digest(presented));
    },
  };
}
