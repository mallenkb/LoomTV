export function serverOrigin(value) {
  const invalid = 'LOOM_GPUI_SERVER must be an HTTPS origin or an HTTP loopback origin.';
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(invalid);
  }
  const loopback =
    /^127(?:\.\d{1,3}){3}$/.test(url.hostname) || ['[::1]', 'localhost'].includes(url.hostname);
  const supportedProtocol = url.protocol === 'https:' || (url.protocol === 'http:' && loopback);
  if (!supportedProtocol || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(invalid);
  }
  return url.origin;
}
