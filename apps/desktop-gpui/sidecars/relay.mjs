import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { checkServerIdentity } from 'node:tls';
import { rewriteAddonHlsPlaylist } from '../../desktop/src/main/addonHlsPlaylist.ts';
import { resolveSafeProviderAddress } from '../../desktop/src/main/safeFetch.ts';

const MAX_MANIFEST = 2 * 1024 * 1024;
const MAX_RESOURCES = 20_000;
const STREAM_TIMEOUT = 30_000;
const RESOURCE_TTL = 15 * 60_000;
const STATUS_REDIRECT = new Set([301, 302, 303, 307, 308]);
const PROVIDER_HEADERS = new Set(['user-agent', 'referer', 'origin', 'authorization', 'cookie', 'accept-language', 'x-api-key', 'x-auth-token']);
const session = randomBytes(24).toString('base64url');
const resources = new Map();
const byUrl = new Map();

function providerUrl(value, base) {
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.href.length > 8192) {
    throw new Error('Unsupported stream address');
  }
  return url;
}

function register(url, kind = 'auto', permanent = false) {
  const index = `${kind} ${url.href}`;
  let id = byUrl.get(index);
  if (!id) {
    if (resources.size >= MAX_RESOURCES) {
      const now = Date.now();
      for (const [id, entry] of resources) {
        if (entry.expires > now) continue;
        resources.delete(id);
        byUrl.delete(entry.index);
      }
      if (resources.size >= MAX_RESOURCES) throw new Error('Playlist has too many resources');
    }
    id = randomBytes(18).toString('base64url');
    byUrl.set(index, id);
    resources.set(id, {
      url,
      index,
      kind,
      expires: permanent ? Infinity : Date.now() + RESOURCE_TTL,
      binary: false,
    });
  }
  const entry = resources.get(id);
  if (entry.expires !== Infinity) entry.expires = Date.now() + RESOURCE_TTL;
  return `/${session}/${id}`;
}

function scopedProviderHeaders(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid provider headers');
  const fields = Object.entries(value);
  let size = 0;
  for (const [name, content] of fields) {
    if (!PROVIDER_HEADERS.has(name) || typeof content !== 'string' || content.length > 4096 || /[^\x20-\x7e]/.test(content)) {
      throw new Error('Invalid provider headers');
    }
    size += name.length + content.length;
  }
  if (size > 8192) throw new Error('Provider headers are too large');
  return Object.fromEntries(fields);
}

async function connect(url, method, range, signal, providerHeaders) {
  for (let hop = 0; hop <= 4; hop += 1) {
    signal.throwIfAborted();
    const peer = await resolveSafeProviderAddress(url);
    signal.throwIfAborted();
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const response = await new Promise((resolve, reject) => {
      const upstream = request(
        {
          hostname: peer,
          port: url.port || 443,
          path: `${url.pathname}${url.search}`,
          method,
          headers: {
            ...providerHeaders,
            host: url.host,
            accept: '*/*',
            'accept-encoding': 'identity',
            ...(range ? { range } : {}),
          },
          servername: isIP(hostname) ? undefined : hostname,
          checkServerIdentity: (_, certificate) => checkServerIdentity(hostname, certificate),
          signal,
          agent: false,
        },
        (response) => {
          response.on('error', () => {});
          resolve(response);
        },
      );
      upstream.setTimeout(STREAM_TIMEOUT, () => upstream.destroy(new Error('Provider timed out')));
      upstream.once('error', reject);
      upstream.end();
    });
    if (!STATUS_REDIRECT.has(response.statusCode)) {
      const encoding = response.headers['content-encoding'];
      if (!encoding || encoding === 'identity') return { response, url };
      response.destroy();
      throw new Error('Unsupported media encoding');
    }
    response.destroy();
    if (typeof response.headers.location !== 'string') throw new Error('Invalid provider redirect');
    const next = providerUrl(response.headers.location, url);
    if (next.origin !== url.origin) providerHeaders = undefined;
    url = next;
  }
  throw new Error('Too many provider redirects');
}

// VLC receives only the rewritten HLS protocol or a recognizable media file.
// Other playlist and indirection formats must never reach the decoder.
function mediaBody(bytes) {
  const marker = bytes.subarray(0, 12).toString('latin1');
  return (
    /^.{4}(ftyp|styp|moov|moof|sidx|mdat|free)/s.test(marker) ||
    /^(OggS|RIFF....(?:AVI |WAVE)|fLaC|ID3|WEBVTT)/s.test(marker) ||
    bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) ||
    bytes.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0xba])) ||
    (bytes[0] === 0x47 && bytes[188] === 0x47) ||
    (bytes[4] === 0x47 && bytes[196] === 0x47) ||
    (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
  );
}

async function serve(entry, incoming, outgoing, origin, providerHeaders) {
  const abort = new AbortController();
  outgoing.once('close', () => abort.abort());
  const method = incoming.method === 'HEAD' ? 'HEAD' : 'GET';
  const requestedRange = /^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/.test(incoming.headers.range ?? '')
    ? incoming.headers.range : undefined;
  const range = entry.binary ? requestedRange : undefined;
  const { response, url } = await connect(entry.url, method, range, abort.signal, providerHeaders);
  try {
    if (![200, 206].includes(response.statusCode)) {
      outgoing.writeHead(response.statusCode === 416 ? 416 : 502).end();
      return;
    }
    const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
    for (const name of ['content-type', 'content-length', 'accept-ranges', 'content-range']) {
      if (response.headers[name]) headers[name] = response.headers[name];
    }
    if (method === 'HEAD') {
      outgoing.writeHead(response.statusCode, headers).end();
      return;
    }
    const iterator = response[Symbol.asyncIterator]();
    const chunks = [];
    let total = 0;
    while (total < 512) {
      const chunk = await iterator.next();
      if (chunk.done) break;
      chunks.push(chunk.value);
      total += chunk.value.byteLength;
    }
    const initial = Buffer.concat(chunks);
    if (entry.kind === 'key') {
      if (initial.length !== 16) throw new Error('Unsupported HLS key');
      outgoing
        .writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': initial.length,
          'cache-control': 'no-store',
        })
        .end(initial);
      return;
    }
    const hls = initial.subarray(0, 256).toString('utf8').startsWith('#EXTM3U') ||
      initial.subarray(0, 256).toString('utf8').startsWith('\uFEFF#EXTM3U');
    if (hls || entry.kind === 'playlist') {
      if (!hls || !['auto', 'playlist'].includes(entry.kind) || response.statusCode !== 200) throw new Error('Unsupported playlist response');
      for (let chunk = await iterator.next(); !chunk.done; chunk = await iterator.next()) {
        total += chunk.value.byteLength;
        if (total > MAX_MANIFEST) throw new Error('Playlist is too large');
        chunks.push(chunk.value);
      }
      if (total > MAX_MANIFEST) throw new Error('Playlist is too large');
      const body = Buffer.from(rewriteAddonHlsPlaylist(Buffer.concat(chunks).toString('utf8'), url.href,
        (child, kind) => `${origin}${register(providerUrl(child), kind)}`));
      outgoing
        .writeHead(200, {
          'content-type': 'application/vnd.apple.mpegurl',
          'content-length': body.length,
          'cache-control': 'no-store',
        })
        .end(body);
      return;
    }
    const offset = /^bytes (\d+)-/.exec(headers['content-range'] || '')?.[1];
    if (!(offset && offset !== '0' && entry.binary) && !mediaBody(initial))
      throw new Error('Unsupported stream format');
    entry.binary = true;
    if (requestedRange && !range) {
      response.destroy();
      await serve(entry, incoming, outgoing, origin, providerHeaders);
      return;
    }
    // Ignore a misleading provider content type after identifying the binary.
    if (headers['content-type'] && !/^(?:video|audio)\//i.test(headers['content-type'])) {
      headers['content-type'] = initial.subarray(0, 6).toString() === 'WEBVTT' ? 'text/vtt' : 'application/octet-stream';
    }
    outgoing.writeHead(response.statusCode, headers);
    await pipeline(
      Readable.from(
        (async function* () {
          yield initial;
          for (let chunk = await iterator.next(); !chunk.done; chunk = await iterator.next())
            yield chunk.value;
        })(),
      ),
      outgoing,
    );
  } finally {
    response.destroy();
  }
}

const input = createInterface({ input: process.stdin });
input.once('line', (line) => {
  try {
    const { url, headers } = JSON.parse(line);
    const source = providerUrl(url);
    const allowedHeaders = scopedProviderHeaders(headers);
    const first = register(source, 'auto', true);
    let origin = '';
    let active = 0;
    const server = createServer(async (incoming, outgoing) => {
      const match = new RegExp(`^/${session}/([A-Za-z0-9_-]{24})$`).exec(incoming.url || '');
      const entry = match && resources.get(match[1]);
      if (!entry || entry.expires <= Date.now() || !['GET', 'HEAD'].includes(incoming.method)) {
        outgoing.writeHead(404).end();
        return;
      }
      if (active >= 16) {
        outgoing.writeHead(503).end();
        return;
      }
      if (entry.expires !== Infinity) entry.expires = Date.now() + RESOURCE_TTL;
      active += 1;
      try {
        const scopedHeaders = entry.url.origin === source.origin ? allowedHeaders : undefined;
        await serve(entry, incoming, outgoing, origin, scopedHeaders);
      } catch {
        if (outgoing.headersSent) outgoing.destroy();
        else outgoing.writeHead(502).end();
      } finally {
        active -= 1;
      }
    });
    server.once('error', () => process.exit(1));
    server.listen(0, '127.0.0.1', () => {
      origin = `http://127.0.0.1:${server.address().port}`;
      process.stdout.write(`${origin}${first}\n`);
    });
    input.once('close', () => process.exit());
  } catch {
    process.exit(1);
  }
});
