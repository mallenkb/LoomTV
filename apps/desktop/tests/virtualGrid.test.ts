import assert from 'node:assert/strict';
import test from 'node:test';
import {
  virtualGridItemAttributes,
  virtualGridLayout,
  virtualGridRange,
} from '../src/lib/virtualGrid.ts';

test('virtual grid renders only visible rows plus overscan', () => {
  const range = virtualGridRange({
    itemCount: 1000,
    containerWidth: 660,
    scrollTop: 900,
    viewportHeight: 600,
    minColumnWidth: 140,
    maxColumnWidth: 200,
    rowHeight: 340,
    gap: 24,
    overscanRows: 1,
  });

  assert.equal(range.columns, 4);
  assert.equal(range.itemHeight, 316);
  assert.equal(range.startIndex, 4);
  assert.equal(range.endIndex, 20);
  assert.equal(range.totalRows, 250);
  assert.equal(range.totalHeight, 84976);
});

test('default grid keeps 1,003 items reachable at a partial final row and deep scroll', () => {
  const range = virtualGridRange({
    itemCount: 1003,
    containerWidth: 660,
    scrollTop: 112_880,
    viewportHeight: 600,
    minColumnWidth: 176,
    maxColumnWidth: 200,
    rowHeight: 340,
    gap: 24,
    overscanRows: 2,
  });

  assert.equal(range.columns, 3);
  assert.equal(range.itemHeight, 316);
  assert.equal(range.totalRows, 335);
  assert.equal(range.totalHeight, 113_876);
  assert.equal(range.startIndex, 990);
  assert.equal(range.endIndex, 1003);
  assert.equal(range.offsetY, 112_200);
});

test('compact grid keeps 1,003 items reachable with a 236px card height', () => {
  const range = virtualGridRange({
    itemCount: 1003,
    containerWidth: 620,
    scrollTop: 49_500,
    viewportHeight: 600,
    minColumnWidth: 104,
    maxColumnWidth: 150,
    rowHeight: 250,
    gap: 14,
    overscanRows: 2,
  });

  assert.equal(range.columns, 5);
  assert.equal(range.itemHeight, 236);
  assert.equal(range.totalRows, 201);
  assert.equal(range.totalHeight, 50_236);
  assert.equal(range.startIndex, 980);
  assert.equal(range.endIndex, 1003);
  assert.equal(range.offsetY, 49_000);
});

test('the 640px transition selects the component compact and default contracts', () => {
  const options = {
    minColumnWidth: 176,
    maxColumnWidth: 200,
    rowHeight: 340,
    gap: 24,
  };
  const compact = virtualGridLayout({ ...options, containerWidth: 639 });
  const regular = virtualGridLayout({ ...options, containerWidth: 640 });

  assert.deepEqual(compact, {
    compact: true,
    minColumnWidth: 104,
    maxColumnWidth: 150,
    rowHeight: 250,
    gap: 14,
  });
  assert.deepEqual(regular, { compact: false, ...options });
  assert.equal(virtualGridRange({
    itemCount: 1,
    containerWidth: 639,
    scrollTop: 0,
    viewportHeight: 600,
    ...compact,
  }).itemHeight, 236);
  assert.equal(virtualGridRange({
    itemCount: 1,
    containerWidth: 640,
    scrollTop: 0,
    viewportHeight: 600,
    ...regular,
  }).itemHeight, 316);
});

test('the final partial row remains rendered at the valid scroll limit after column changes', () => {
  const itemCount = 1003;
  const viewportHeight = 720;
  for (const containerWidth of [420, 660, 900]) {
    const initial = virtualGridRange({
      itemCount,
      containerWidth,
      scrollTop: 0,
      viewportHeight,
      minColumnWidth: 176,
      maxColumnWidth: 200,
      rowHeight: 340,
      gap: 24,
      overscanRows: 2,
    });
    const bottom = virtualGridRange({
      itemCount,
      containerWidth,
      scrollTop: Math.max(0, initial.totalHeight - viewportHeight),
      viewportHeight,
      minColumnWidth: 176,
      maxColumnWidth: 200,
      rowHeight: 340,
      gap: 24,
      overscanRows: 2,
    });

    assert.equal(bottom.endIndex, itemCount);
    assert.ok(bottom.startIndex < itemCount);
    assert.equal(bottom.offsetY % 340, 0);
  }
});

test('rendered wrappers receive exact geometry and virtual-list position metadata', () => {
  const range = virtualGridRange({
    itemCount: 1003,
    containerWidth: 660,
    scrollTop: 112_880,
    viewportHeight: 600,
    minColumnWidth: 176,
    maxColumnWidth: 200,
    rowHeight: 340,
    gap: 24,
    overscanRows: 2,
  });

  assert.deepEqual(virtualGridItemAttributes(range, 0, 1003), {
    role: 'listitem',
    'aria-posinset': 991,
    'aria-setsize': 1003,
    style: { width: 200, height: 316 },
  });
  assert.deepEqual(virtualGridItemAttributes(range, 12, 1003), {
    role: 'listitem',
    'aria-posinset': 1003,
    'aria-setsize': 1003,
    style: { width: 200, height: 316 },
  });
});
