// Only invoked when the viewer opens a stream with no known media extension.
// Return a status code, never a provider URL, diagnostic, cookie or playlist.
import { electron, isMain } from './live-lib.mjs';

const MAX_BYTES = 256 * 1024;
export const DIRECT = 11, HLS = 10, REJECT = 20;

function playbackUrl(text, base) {
  if (!text || text.length > 8192 || /[\s\\#\p{Cc}]/u.test(text)) throw new Error('Invalid stream address.');
  const url = new URL(text, base);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Unsafe stream address.');
  return url;
}

export async function streamFormat(source, provider) {
  try {
    const url = playbackUrl(source);
    const { safeFetch, resolveSafeProviderAddress } = provider ?? await electron('main/safeFetch');
    const response = await safeFetch(url, {
      headers: { Range: `bytes=0-${MAX_BYTES - 1}` }, signal: AbortSignal.timeout(4000),
    }, {
      operation: 'playback.format', timeoutMs: 4000, maxBytes: MAX_BYTES, retries: 0, maxRedirects: 0,
    });
    // A server can decline a Range request. Keep normal playback restrictions.
    if (response.status === 416) return DIRECT;
    if (!response.ok) return REJECT;
    const text = await response.text();
    if (!text.startsWith('#EXTM3U')) return DIRECT;
    // A regular M3U is not an HLS stream. Never grant references based on a
    // MIME type, a query parameter, or a partial playlist alone.
    if (!/^#EXT-X-(?:TARGETDURATION|STREAM-INF):/m.test(text)) return REJECT;
    if (response.status === 206) {
      const range = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
      if (!range || Number(range[1]) + 1 !== Number(range[2])) return REJECT;
    }
    const hosts = new Map();
    const check = value => {
      const target = playbackUrl(value, url);
      if (!hosts.has(target.hostname)) {
        if (hosts.size >= 16) throw new Error('Too many playlist hosts.');
        hosts.set(target.hostname, target);
      }
    };
    let entries = 0;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      if (!line.startsWith('#')) { check(line); entries++; }
      else if (line.startsWith('#EXT-X-')) {
        for (const match of line.matchAll(/(?:[:,])\s*(?:[A-Z-]+-)?URI\s*=\s*("[^"]*"|[^,]+)/gi)) {
          check(match[1].replace(/^"|"$/g, ''));
        }
      }
    }
    if (!entries) return REJECT;
    await Promise.all([...hosts.values()].map(target => resolveSafeProviderAddress(target)));
    return HLS;
  } catch (error) {
    // safeFetch caps providers that ignore Range. Never enable references
    // when the response couldn't be inspected.
    return error?.message === `Provider response exceeds ${MAX_BYTES} bytes.` ? DIRECT : REJECT;
  }
}

if (isMain(import.meta)) {
  for (const method of ['log', 'debug', 'info', 'warn', 'error']) console[method] = () => {};
  let result = REJECT;
  try {
    const input = [];
    for await (const chunk of process.stdin) input.push(chunk);
    result = await streamFormat(Buffer.concat(input).toString('utf8'));
  } catch {}
  process.exit(result);
}
