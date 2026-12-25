// The probe bundle symlinks range.mjs to the shipping worker. Replace only
// its service client with local, deterministic byte ranges from the test.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { readPart } from './range.mjs';

const video = readFileSync('sample.mkv');
const client = {
  stremioTorrentMediaUrl(id, number) {
    assert.equal(id, 'a'.repeat(40));
    assert.equal(number, 7);
    return 'fixture';
  },
  openStremioTorrentMedia(url, { range }) {
    assert.equal(url, 'fixture');
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range);
    const response = Readable.from([video.subarray(Number(start), Number(end) + 1)]);
    response.statusCode = 206;
    response.headers = { 'content-range': `bytes ${start}-${end}/${video.length}` };
    return { response };
  },
};
let selection;
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (!selection) selection = request;
  else process.stdout.write(await readPart(selection, request, client));
}
