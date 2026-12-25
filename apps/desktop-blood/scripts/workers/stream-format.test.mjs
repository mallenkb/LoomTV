import assert from 'node:assert/strict';
import { test } from 'node:test';
import { streamFormat, DIRECT, HLS, REJECT } from './stream-format.mjs';

const source = 'https://media.example/watch?fixture=1';
const manifest = '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n';
const response = (body, init) => ({
  async safeFetch(url, request, options) {
    assert.equal(url.href, source);
    assert.deepEqual(request.headers, { Range: 'bytes=0-262143' });
    assert.equal(options.retries, 0);
    assert.equal(options.maxRedirects, 0);
    assert.equal(options.maxBytes, 262144);
    assert.ok(request.signal instanceof AbortSignal);
    return new Response(body, init);
  },
  async resolveSafeProviderAddress(url) {
    if (url.hostname !== 'media.example') throw new Error('Not a fixture host');
  },
});

test('extensionless playback grants references only to a complete HLS manifest', async () => {
  assert.equal(await streamFormat(source, response(manifest + 'part.ts')), HLS);
  assert.equal(await streamFormat(source, response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1024\nvariant')), HLS);
  assert.equal(await streamFormat(source, response('some media', { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } })), DIRECT);
  assert.equal(await streamFormat(source, response('#EXTM3U\nvideo.mp4')), REJECT);
  assert.equal(await streamFormat(source, response(manifest + 'part.ts', {
    status: 206, headers: { 'Content-Range': 'bytes 0-64/2300' },
  })), REJECT);
  assert.equal(await streamFormat(source, response('', { status: 302, headers: { Location: 'https://other.example/' } })), REJECT);
});

test('unsafe references, credentials, private hosts and failed checks never enable HLS', async () => {
  for (const target of ['http://media.example/part', 'file:///tmp/part', 'https://user@media.example/part', 'https://127.0.0.1/part', '//private.example/part']) {
    assert.equal(await streamFormat(source, response(manifest + target)), REJECT);
    assert.equal(await streamFormat(source, response(manifest + `#EXT-X-KEY:METHOD=AES-128,URI="${target}"\npart.ts`)), REJECT);
  }
  assert.equal(await streamFormat(source, { safeFetch() { throw new Error('aborted'); } }), REJECT);
  for (const input of ['https://user@tv.example/stream', 'http://tv.example/live', 'https://tv.example/#x']) {
    let called = false;
    assert.equal(await streamFormat(input, { safeFetch() { called = true; } }), REJECT);
    assert.equal(called, false);
  }
});

test('real provider guard rejects loopback without making a request', async () => {
  assert.equal(await streamFormat('https://127.0.0.1/test'), REJECT);
});
