import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  beginStartupReveal,
  completeStartupReveal,
  createStartupReveal,
  setCurrentStartupReveal,
} from '../src/main/startupReveal.ts';

function setup(t: { mock: { timers: { enable: (options: { apis: ['setTimeout'] }) => void } } }) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let shown = 0;
  const reveal = createStartupReveal({ present: () => { shown += 1; }, splashAfterMs: 600, deadlineMs: 4_000 });
  return { reveal, shown: () => shown };
}

test('a quick launch shows only the finished page, and shows it once', (t) => {
  const { reveal, shown } = setup(t);
  reveal.painted();
  t.mock.timers.tick(599);
  assert.equal(shown(), 0);
  assert.equal(reveal.begin(), false);
  // The splash is already gone, so passing its deadline must not show the window.
  t.mock.timers.tick(200);
  assert.equal(shown(), 0);
  reveal.complete();
  assert.equal(shown(), 1);
  reveal.painted();
  reveal.complete();
  reveal.force();
  t.mock.timers.tick(10_000);
  assert.equal(shown(), 1);
});

test('a slow launch shows the splash, but never an unpainted window', (t) => {
  const { reveal, shown } = setup(t);
  t.mock.timers.tick(1_000);
  assert.equal(shown(), 0);
  reveal.painted();
  assert.equal(shown(), 1);
  assert.equal(reveal.begin(), true);
  reveal.complete();
  assert.equal(shown(), 1);
});

test('a renderer that never reports back is still shown', (t) => {
  const silent = setup(t);
  t.mock.timers.tick(4_000);
  assert.equal(silent.shown(), 1);
});

test('a renderer that stops halfway is still shown', (t) => {
  const { reveal, shown } = setup(t);
  reveal.painted();
  reveal.begin();
  t.mock.timers.tick(4_000);
  assert.equal(shown(), 1);
});

test('a closed window is never presented', (t) => {
  const { reveal, shown } = setup(t);
  reveal.painted();
  reveal.dispose();
  reveal.complete();
  t.mock.timers.tick(10_000);
  assert.equal(shown(), 0);
});

test('without a window waiting to be shown, the page counts as visible', () => {
  setCurrentStartupReveal(null);
  assert.equal(beginStartupReveal(), true);
  assert.doesNotThrow(completeStartupReveal);
});

test('the splash is in the page itself, so it paints before any script', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /<html[^>]*data-loom-starting/);
  assert.match(html, /id="loom-splash"/);
  assert.ok(html.indexOf('id="loom-splash"') < html.indexOf('<script'));
});
