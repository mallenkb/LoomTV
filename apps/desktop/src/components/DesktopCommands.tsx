import { lazy, Suspense, useEffect, useState } from 'react';
import { openTools, useDesktopLayout, type Tool } from '@/lib/desktopLayout';
import { useLibrary } from '@/contexts/LibraryContext';

const DesktopTools = lazy(() => import('./DesktopTools'));
export default function DesktopCommands() {
  const [panel, setPanel] = useState<{ tab: Tool; id?: string } | null>(null);
  const [generation, setGeneration] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [undo, setUndo] = useState<string[] | null>(null);
  const { layout, update } = useDesktopLayout();
  const { state } = useLibrary();
  useEffect(() => {
    function open(event: Event) {
      setGeneration((value) => value + 1);
      setPanel((event as CustomEvent<{ tab: Tool; id?: string }>).detail);
    }
    function keyboard(event: KeyboardEvent) {
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.key.toLowerCase() !== 'k' ||
        event.altKey ||
        event.isComposing
      )
        return;
      if (document.querySelector('dialog[open]:not(.loom-tools),[role="dialog"][aria-modal="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      openTools('Commands');
    }
    function drag(event: DragEvent) {
      if (event.target instanceof Element && event.target.closest('.loom-poster-link')) setDragging(true);
    }
    function end() {
      setDragging(false);
    }
    window.addEventListener('loom:open-tools', open);
    window.addEventListener('keydown', keyboard, true);
    window.addEventListener('dragstart', drag, true);
    window.addEventListener('dragend', end);
    window.addEventListener('drop', end);
    return () => {
      window.removeEventListener('loom:open-tools', open);
      window.removeEventListener('keydown', keyboard, true);
      window.removeEventListener('dragstart', drag, true);
      window.removeEventListener('dragend', end);
      window.removeEventListener('drop', end);
    };
  }, []);
  useEffect(() => {
    if (!undo) return;
    const timer = setTimeout(() => setUndo(null), 8000);
    return () => clearTimeout(timer);
  }, [undo]);
  const pin = (id: string) => {
    setUndo(layout.pins);
    update({
      pins: layout.pins.includes(id) ? layout.pins.filter((value) => value !== id) : [id, ...layout.pins],
    });
  };
  return (
    <>
      {dragging && (
        <div
          className="fixed inset-x-1/4 bottom-10 z-[999] rounded-xl border border-dashed border-[var(--loom-accent)] bg-[var(--loom-surface)] p-5 text-center"
          onDragOver={(event) => {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
          }}
          onDrop={(event) => {
            event.preventDefault();
            const id = event.dataTransfer.getData('application/x-loom-title');
            if (
              !layout.pins.includes(id) &&
              [state.movies, state.tvShows, state.animeShows].some((list) => list.some((item) => item.id === id))
            )
              pin(id);
            setDragging(false);
          }}
        >
          Drop to pin on Home
        </div>
      )}
      {undo && !panel && (
        <div
          role="status"
          className="fixed bottom-8 left-1/2 z-[999] flex -translate-x-1/2 gap-5 rounded-xl bg-[var(--loom-surface)] p-4 shadow-xl"
        >
          Home updated{' '}
          <button
            className="text-[var(--loom-accent)]"
            onClick={() => {
              update({ pins: undo });
              setUndo(null);
            }}
          >
            Undo
          </button>
        </div>
      )}
      {panel && (
        <Suspense fallback={null}>
          <DesktopTools key={generation} initial={panel} close={() => setPanel(null)} pin={pin} />
        </Suspense>
      )}
    </>
  );
}
