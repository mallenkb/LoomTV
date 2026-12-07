import assert from 'node:assert/strict';
import test from 'node:test';

import { msUntilNextLocalMidnight } from '../src/lib/localMidnight.ts';

test('the midnight reload lands just after the local date changes', () => {
  const evening = new Date(2026, 9, 8, 23, 59, 0);
  const wait = msUntilNextLocalMidnight(evening);
  assert.equal(new Date(evening.getTime() + wait).getDate(), 9);
  assert.ok(wait > 60_000 && wait <= 62_000);
});
