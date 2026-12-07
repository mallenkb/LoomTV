import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { clearOversizedHttpCacheOnce } from '../src/main/httpCacheBudget.ts';

test('clears an oversized cache exactly once per data directory', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-http-cache-'));
  let clears = 0;
  const clear = async () => { clears += 1; };
  assert.equal(await clearOversizedHttpCacheOnce(dir, clear), true);
  assert.equal(await clearOversizedHttpCacheOnce(dir, clear), false);
  assert.equal(clears, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});
