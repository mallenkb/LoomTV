import { useDesktopLayout } from '@/lib/desktopLayout';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { observeElementOffset, useVirtualizer, type Virtualizer } from '@tanstack/react-virtual';
import { DeferPosterArtworkContext } from '@/contexts/DeferPosterArtworkContext';
import {
  virtualGridCardHeightDiverges,
  virtualGridItemAttributes,
  virtualGridLayout,
  virtualGridRange,
} from '@/lib/virtualGrid';

const IS_DEVELOPMENT = (
  import.meta as ImportMeta & { env?: { DEV?: boolean } }
).env?.DEV === true;
const FAST_SCROLL_ENTER_SPEED = 4; // pixels per millisecond
const FAST_SCROLL_EXIT_SPEED = 2.5;
const SCROLL_RESET_MS = 80;

type VirtualPosterGridProps<T extends { id: string }> = {
  items: T[];
  renderItem: (item: T) => React.ReactNode;
  minColumnWidth?: number;
  maxColumnWidth?: number;
  rowHeight?: number;
  gap?: number;
  keyboardNavigation?: boolean;
  onExitTop?: () => void;
};

export default function VirtualPosterGrid<T extends { id: string }>({
  items, renderItem, minColumnWidth = 176, maxColumnWidth = 200, rowHeight = 384, gap = 24,
  keyboardNavigation = false, onExitTop,
}: VirtualPosterGridProps<T>) {
  // TanStack Virtual exposes mutable measurements. Read them on every render.
  'use no memo';
  const { layout: appearance } = useDesktopLayout();
  const scale = appearance.scale;
  if (scale !== 1 || appearance.spacing !== 1) {
    const oldGap = gap;
    gap = Math.round(gap * appearance.spacing);
    rowHeight = Math.round(rowHeight + 1.5 * maxColumnWidth * (scale - 1)) + gap - oldGap;
    minColumnWidth = Math.round(minColumnWidth * scale);
    maxColumnWidth = Math.round(maxColumnWidth * scale);
  }
  const rootRef = useRef<HTMLDivElement>(null);
  const itemsLayerRef = useRef<HTMLDivElement>(null);
  const warnedAboutCardHeightRef = useRef(false);
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const [geometry, setGeometry] = useState({ width: 0, margin: 0 });
  const [focusIndex, setFocusIndex] = useState<number | null>(null);
  const [fastScrolling, setFastScrolling] = useState(false);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let parent = root.parentElement;
    while (parent && !/(auto|scroll)/.test(getComputedStyle(parent).overflowY)) parent = parent.parentElement;
    const scroller = parent || document.documentElement;
    setContainer(scroller);
    const measure = () => {
      const width = root.clientWidth;
      const margin = root.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      setGeometry(current => current.width === width && current.margin === margin ? current : { width, margin });
    };
    measure();
    const observer = new ResizeObserver(measure);
    let ancestor: HTMLElement | null = root;
    while (ancestor) {
      observer.observe(ancestor);
      if (ancestor === scroller) break;
      ancestor = ancestor.parentElement;
    }
    return () => observer.disconnect();
  }, []);
  const layout = virtualGridLayout({ containerWidth: geometry.width, minColumnWidth, maxColumnWidth, rowHeight, gap });
  const range = virtualGridRange({ ...layout, itemCount: items.length, containerWidth: geometry.width, scrollTop: 0, viewportHeight: 0 });
  const getRowKey = useCallback((index: number) => items[index * range.columns]?.id || index, [items, range.columns]);
  const observePosterScroll = useCallback((
    instance: Virtualizer<HTMLElement, Element>,
    onOffsetChange: (offset: number, isScrolling: boolean) => void,
  ) => {
    let previousOffset = instance.scrollElement?.scrollTop ?? 0;
    let previousTime = performance.now();
    let wasFast = false;
    return observeElementOffset(instance, (offset, isScrolling) => {
      const now = performance.now();
      // A 120 Hz display reports offsets about 8 ms apart. A 16 ms floor
      // would let twice as many rows start artwork work during a fast fling.
      const speed = Math.abs(offset - previousOffset) / Math.max(8, now - previousTime);
      const fast = isScrolling && speed >= (wasFast ? FAST_SCROLL_EXIT_SPEED : FAST_SCROLL_ENTER_SPEED);
      if (fast !== wasFast) setFastScrolling(fast);
      wasFast = fast;
      previousOffset = offset;
      previousTime = now;
      onOffsetChange(offset, isScrolling);
    });
  }, []);
  const virtual = useVirtualizer({
    count: range.totalRows,
    getScrollElement: () => container,
    estimateSize: () => layout.rowHeight,
    getItemKey: getRowKey,
    scrollMargin: geometry.margin,
    overscan: 2,
    observeElementOffset: observePosterScroll,
    isScrollingResetDelay: SCROLL_RESET_MS,
  });
  const virtualRows = virtual.getVirtualItems();
  const visibleRows = virtual.range;

  useLayoutEffect(() => {
    if (focusIndex === null) return;
    const anchor = rootRef.current?.querySelector<HTMLAnchorElement>(`[data-virtual-index="${focusIndex}"] a[href]`);
    if (!anchor) return;
    anchor.focus({ preventScroll: true });
    setFocusIndex(null);
  }, [focusIndex, virtualRows]);

  const moveFocus = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!keyboardNavigation || !items.length) return;
    if (!(event.target instanceof HTMLAnchorElement)) return;
    const wrapper = event.target.closest<HTMLElement>('[data-virtual-index]');
    if (!wrapper) return;
    const current = Number(wrapper.dataset.virtualIndex);
    let next: number;
    switch (event.key) {
      case 'ArrowRight': next = Math.min(current + 1, items.length - 1); break;
      case 'ArrowLeft': next = Math.max(current - 1, 0); break;
      case 'ArrowDown': next = Math.min(current + range.columns, items.length - 1); break;
      case 'ArrowUp':
        if (current < range.columns) {
          event.preventDefault();
          onExitTop?.();
          return;
        }
        next = current - range.columns;
        break;
      case 'Home': next = 0; break;
      case 'End': next = items.length - 1; break;
      default: return;
    }
    event.preventDefault();
    if (next === current) return;
    virtual.scrollToIndex(Math.floor(next / range.columns), { align: 'auto' });
    setFocusIndex(next);
  };

  const visibleItemIds = IS_DEVELOPMENT ? virtualRows
    .flatMap(row => items.slice(row.index * range.columns, (row.index + 1) * range.columns))
    .map(item => item.id)
    .join('\u0000') : '';

  useEffect(() => {
    if (!IS_DEVELOPMENT || warnedAboutCardHeightRef.current) return undefined;
    const itemsLayer = itemsLayerRef.current;
    if (!itemsLayer) return undefined;

    const renderedCards: HTMLElement[] = [];
    for (const row of itemsLayer.children) {
      for (const wrapper of row.children) {
        const card = wrapper.firstElementChild;
        if (card instanceof HTMLElement) renderedCards.push(card);
      }
    }
    if (renderedCards.length === 0) return undefined;

    const warnIfCardHeightDiverges = (card: HTMLElement) => {
      if (warnedAboutCardHeightRef.current) return true;
      const measuredHeight = card.getBoundingClientRect().height;
      if (!virtualGridCardHeightDiverges(range.itemHeight, measuredHeight)) return false;
      warnedAboutCardHeightRef.current = true;
      console.warn(
        `[VirtualPosterGrid] Rendered card height (${measuredHeight}px) differs from the expected `
        + `${range.itemHeight}px item height. Keep cards pinned to the row pitch minus its gap.`,
      );
      return true;
    };

    for (const card of renderedCards) {
      if (warnIfCardHeightDiverges(card)) return undefined;
    }

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (warnIfCardHeightDiverges(entry.target as HTMLElement)) {
          resizeObserver.disconnect();
          break;
        }
      }
    });
    renderedCards.forEach(card => resizeObserver.observe(card));
    return () => resizeObserver.disconnect();
  }, [range.endIndex, range.itemHeight, range.startIndex, visibleItemIds]);

  return (
    <div ref={rootRef} className="relative w-full" role="list" aria-label="Media items" onKeyDown={moveFocus} style={{ height: Math.max(0, virtual.getTotalSize() - layout.gap) }}>
      <div ref={itemsLayerRef} className="absolute left-0 right-0 top-0">
        {virtualRows.map(row => (
          <div key={row.key} className="absolute left-0 top-0 grid" style={{
            transform: `translateY(${row.start - virtual.options.scrollMargin}px)`,
            gridTemplateColumns: `repeat(${range.columns}, ${range.columnWidth}px)`, gap: layout.gap,
          }}>
            <DeferPosterArtworkContext.Provider value={Boolean(fastScrolling && visibleRows
              && (row.index < visibleRows.startIndex || row.index > visibleRows.endIndex))}>
              {items.slice(row.index * range.columns, (row.index + 1) * range.columns).map((item, column) => {
                const visibleIndex = row.index * range.columns + column;
                return (
                  <div key={item.id} className="h-full" data-virtual-index={visibleIndex} {...virtualGridItemAttributes(range, visibleIndex, items.length)}>
                    {renderItem(item)}
                  </div>
                );
              })}
            </DeferPosterArtworkContext.Provider>
          </div>
        ))}
      </div>
    </div>
  );
}
