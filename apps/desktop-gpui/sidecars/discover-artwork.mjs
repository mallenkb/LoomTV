import { safeFetch } from '../../desktop/src/main/safeFetch.ts';
import { providerArtworkUrl } from '../../server/src/catalog-poster.js';

async function load(index, value) {
  try {
    if (typeof value !== 'string' || value.length > 8192) return;
    const safe = restricted ? providerArtworkUrl(value) : value;
    if (!safe) return;
    const url = new URL(safe);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return;
    if (restricted && url.hostname === 'image.tmdb.org') {
      url.pathname = url.pathname.replace(/^\/t\/p\/(?:original|w\d+)\//, '/t/p/w780/');
    }
    const response = await safeFetch(url, { headers: { accept: 'image/jpeg, image/png' } }, {
      allowedHosts: [url.hostname], maxRedirects: 0, retries: 0, timeoutMs: 4500, maxBytes: 320 * 1024,
    });
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (!response.ok || !['image/jpeg', 'image/png'].includes(type)) return;
    const bytes = Buffer.from(await response.arrayBuffer());
    process.stdout.write(JSON.stringify({ index, image: `data:${type};base64,${bytes.toString('base64')}` }) + '\n');
  } catch {
    // Leave the catalog card's placeholder in place.
  }
}

let input = '';
for await (const chunk of process.stdin.setEncoding('utf8')) {
  input += chunk;
  if (input.length > 3 * 1024 * 1024) process.exit(1);
}
const request = JSON.parse(input);
const restricted = !Array.isArray(request);
const urls = restricted ? request?.sources : request;
if (!Array.isArray(urls) || urls.length > 250) process.exit(1);
if (restricted && urls.length > 4) process.exit(1);
for (let index = 0; index < urls.length; index += 6) {
  await Promise.all(urls.slice(index, index + 6).map((url, offset) => load(index + offset, url)));
}
