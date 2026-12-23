import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import test from 'node:test';
import { createPosterThumbnails } from '../src/components/posterThumbnails.ts';

test('poster requests share active work and skip cards that leave the viewport', async () => {
  const requests: string[] = [];
  const received: string[] = [];
  let finish!: () => void;
  const enqueue = createPosterThumbnails(async (file, time) => {
    requests.push(file + time);
    if (file === 'first') await new Promise<void>(resolve => { finish = resolve; });
    return { url: file + time };
  }, 1);
  const off = enqueue('first', '0', url => received.push('old ' + url));
  off();
  enqueue('first', '0', url => received.push(url));
  enqueue('offscreen', '0', url => received.push(url))();
  enqueue('last', '0', url => received.push(url));
  enqueue('last', '0', url => received.push('copy ' + url));
  assert.deepEqual(requests, ['first0']);
  finish();
  await settle();
  assert.deepEqual(requests, ['first0', 'last0']);
  assert.deepEqual(received, ['first0', 'last0', 'copy last0']);
});

test('thumbnail failures free a slot and timestamps have distinct identities', async () => {
  const times: string[] = [];
  const received: string[] = [];
  const enqueue = createPosterThumbnails(async (_file, time) => {
    times.push(time);
    if (time === '0') throw new Error('missing');
    return { url: time };
  });
  for (const time of ['0', '30', '60']) enqueue('movie', time, url => received.push(url));
  assert.deepEqual(times, ['0', '30']);
  await settle();
  assert.deepEqual(times, ['0', '30', '60']);
  assert.deepEqual(received, ['30', '60']);
});
