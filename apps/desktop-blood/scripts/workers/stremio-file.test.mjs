import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { desktopJob } from './discover.mjs';
import { readPart } from './stremio-file.mjs';

const id = 'a'.repeat(40);
const file = { id, number: 7, size: 20 };
const request = { offset: 4, length: 3 };

test('service preparation needs explicit consent and strips provider tracking data', async () => {
  let calls = 0;
  const service = {
    stremioServiceStatus() { calls++; return { available: true, version: '1.0.0' }; },
    prepareStremioTorrent(source) {
      assert.deepEqual(source, { infoHash: id, fileIdx: 7, sources: [] });
      return { files: [{ name: 'folder/Example.mkv', index: 7, size: 20 }], suggestedIndex: 7 };
    },
  };
  const input = { cmd: 'service', id, file: 8, sources: ['ignored'], url: 'https://fixture.invalid' };
  assert.ok((await desktopJob(input, { service })).error);
  assert.ok((await desktopJob({ ...input, consent: true, file: 65537 }, { service })).error);
  assert.equal(calls, 0);
  const result = await desktopJob({ ...input, consent: true }, { service });
  assert.equal(calls, 1);
  assert.equal(result.rows[0].name, 'Example.mkv');
  assert.equal(result.rows[0].file, 8);
  assert.ok(!JSON.stringify(result).includes(id));
});

test('service reader accepts only an exact bounded range for the selected file', async () => {
  const client = (statusCode, bytes) => ({
    stremioTorrentMediaUrl(hash, number) {
      assert.equal(hash, id);
      assert.equal(number, 7);
      return 'fixed-test-file';
    },
    openStremioTorrentMedia(url, options) {
      assert.equal(url, 'fixed-test-file');
      assert.equal(options.range, 'bytes=4-6');
      const response = Readable.from([Buffer.from(bytes)]);
      response.statusCode = statusCode;
      response.headers = { 'content-range': 'bytes 4-6/20' };
      return { response };
    },
  });
  assert.equal((await readPart(file, request, client(206, 'abc'))).toString(), 'abc');
  for (const status of [200, 301, 401]) await assert.rejects(readPart(file, request, client(status, 'abc')));
  for (const data of ['ab', 'abcd']) await assert.rejects(readPart(file, request, client(206, data)));
  await assert.rejects(readPart({ ...file, id: '../unsafe' }, request, {}));
  await assert.rejects(readPart(file, { offset: -1, length: 1 }, {}));
});
