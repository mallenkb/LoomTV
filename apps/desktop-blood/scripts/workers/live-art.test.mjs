import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { handle, isImage, trim } from './live-art.mjs';

const dir = mkdtempSync(join(tmpdir(), 'loom-art-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32)]);

test('only real images are stored, and each is fetched once', async () => {
  let calls = 0;
  const fetch = async url => { calls += 1; return new Response(url.includes('page') ? '<html>not an image at all</html>' : png); };
  const urls = ['http://img.example/a.png', 'https://img.example/page'];
  const first = await handle({ dir, urls }, { fetch });
  assert.ok(existsSync(first.files[0].path));
  assert.equal(first.files[1].path, '');
  await handle({ dir, urls: urls.slice(0, 1) }, { fetch });
  assert.equal(calls, 2);
  assert.equal(isImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">')), false);
});

test('the folder drops its oldest files first', () => {
  const art = join(dir, 'art');
  for (const [index, name] of ['1', '2', '3'].entries()) {
    const file = join(art, name.repeat(64));
    writeFileSync(file, png);
    utimesSync(file, index + 1, index + 1);
  }
  trim(art, 3, 1024);
  const left = readdirSync(art);
  assert.equal(left.length, 3);
  assert.ok(!left.includes('1'.repeat(64)));
});
