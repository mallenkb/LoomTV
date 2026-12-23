import { catalogIndex } from '@/lib/catalogIndex';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLibrary, type MediaItem } from '@/contexts/LibraryContext';
import { useProfiles } from '@/contexts/ProfileContext';
import { desktopApi } from '@/lib/desktopApi';
import { homeSections, useDesktopLayout, type Tool } from '@/lib/desktopLayout';
import { useNavigate } from '@/lib/navigation';
import { mediaLink } from './MediaPosterCard.helpers';
import Maintenance from './library-settings/Maintenance';
import './desktopTools.css';

const shortcuts = {
  k: 'Play or pause',
  j: 'Rewind',
  l: 'Forward',
  f: 'Fullscreen',
  r: 'Normal speed',
  ',': 'Previous frame',
  '.': 'Next frame',
};
function FileDetails({ item }: { item: MediaItem }) {
  const meta = item.localMetadata;
  const bytes = meta?.fileSize ?? item.fileSize;
  return (
    <article>
      <h3>
        {item.title} {item.year || ''}
      </h3>
      <p>
        {[
          meta?.width && meta?.height ? meta.width + ' × ' + meta.height : '',
          meta?.videoCodec,
          meta?.audioCodec,
          meta?.bitrateKbps ? Math.round(meta.bitrateKbps / 100) / 10 + ' Mbps' : '',
          meta?.colorTransfer,
          bytes ? (bytes / 1073741824).toFixed(2) + ' GiB' : '',
        ]
          .filter(Boolean)
          .join(' · ') || 'Technical details unavailable'}
      </p>
      {meta?.tracks
        ?.filter((track) => track.type === 'audio' || track.type === 'subtitle')
        .map((track) => (
          <p key={track.type + track.index}>
            {[
              track.type,
              track.language,
              track.codec,
              track.channels && track.channels + ' channels',
              track.title,
              track.forced && 'forced',
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        ))}
      {item.subtitles?.length ? <p>{item.subtitles.length} external subtitles</p> : null}
      <small>{item.filePath}</small>
    </article>
  );
}

export default function DesktopTools({
  initial,
  close,
  pin,
}: {
  initial: { tab: Tool; id?: string };
  close: () => void;
  pin: (id: string) => void;
}) {
  const { state, hydrateLibraryItem } = useLibrary();
  const { activeProfile } = useProfiles();
  const { layout, update } = useDesktopLayout();
  const navigate = useNavigate();
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<Tool>(initial.tab);
  const [selected, select] = useState<string[]>(initial.id ? [initial.id] : []);
  const [query, search] = useState('');
  const [full, setFull] = useState<MediaItem[]>([]);
  const [notice, setNotice] = useState('');
  const owner = activeProfile?.type === 'owner' && !desktopApi.isRemoteLibraryMode();
  const index = catalogIndex(state);
  const byId = index.byId;
  const picked = selected.flatMap((id) => byId.get(id) || []);
  const title = full.find((item) => item.id === selected[0]) || picked[0];
  const editions = layout.editions.find((ids) => ids.includes(selected[0]));
  const preferredEdition = editions && byId.get(editions[0]);
  const choices = useMemo(
    () => (['Compare', 'Library', 'Commands'].includes(tab) ? index.search(query, tab === 'Compare') : []),
    [query, index, tab],
  );
  const [comparing, setComparing] = useState(false);
  const [comparison, setComparison] = useState<{ key: string; message: string }>();
  const comparisonKey = JSON.stringify(selected);
  async function compareFiles() {
    setComparing(true);
    try {
      const { copies = [] } = await desktopApi.maintainLibrary({ action: 'compare', ids: selected });
      const seen = new Map<string, number>();
      const names: string[] = [];
      let bytes = 0;
      for (const [i, copy] of copies.entries()) {
        const first = seen.get(copy.hash);
        if (first === undefined) seen.set(copy.hash, i);
        else {
          names.push('Files ' + (first + 1) + ' and ' + (i + 1) + ' match');
          if (copy.uniqueFile) bytes += copy.bytes;
        }
      }
      const message = names.length
        ? names.join('. ') +
          '. ' +
          (bytes / 1073741824).toFixed(2) +
          ' GiB in additional copies, excluding hard links. Files are unchanged.'
        : 'No exact matches. SHA-256 checksums differ.';
      setComparison({ key: comparisonKey, message });
    } catch (error) {
      setComparison({ key: comparisonKey, message: error instanceof Error ? error.message : String(error) });
    } finally {
      setComparing(false);
    }
  }
  const recommendation = useMemo(() => {
    const rated = full
      .filter((item) => item.localMetadata?.width && item.localMetadata.height)
      .sort((a, b) => {
        const pixels = (item: MediaItem) => (item.localMetadata?.width ?? 0) * (item.localMetadata?.height ?? 0);
        return pixels(b) - pixels(a) || (b.localMetadata?.bitrateKbps ?? 0) - (a.localMetadata?.bitrateKbps ?? 0);
      });
    return rated.length === full.length && rated.length > 1 ? rated[0].id : undefined;
  }, [full]);
  const tabs: Tool[] = [
    'Commands',
    'Layout',
    'Shortcuts',
    'Compare',
    ...(owner ? (['Library', 'Maintenance'] as const) : []),
  ];
  const go = (next: Tool) => {
    if (next === 'Compare') select((ids) => ids.slice(0, 4));
    setTab(next);
    search('');
    setNotice('');
    setFull([]);
  };
  const goTitle = (id: string) => {
    select([id]);
    go('Preview');
  };
  function saveEdition(preferred: string) {
    const conflict = layout.editions.find(
      (ids) => ids.some((id) => selected.includes(id)) && ids.some((id) => !selected.includes(id)),
    );
    if (conflict) {
      setNotice('Remove the existing group before changing its members.');
      return;
    }
    const ids = [preferred, ...selected.filter((id) => id !== preferred)];
    update({ editions: [ids, ...layout.editions.filter((old) => !old.some((id) => ids.includes(id)))] });
    select(ids);
    setNotice('Group saved for this profile. The preferred edition is listed first.');
  }
  const details = (item: MediaItem) => {
    close();
    navigate(mediaLink(item));
  };
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    return () => {
      el.close();
    };
  }, []);
  useEffect(() => {
    let current = true;
    if (tab === 'Preview' || tab === 'Compare') {
      const ids = selected.slice(0, tab === 'Compare' ? 4 : 1);
      void Promise.all(
        ids.map(async (id) => (await hydrateLibraryItem(id).catch(() => null)) || byId.get(id)),
      ).then((results) => {
        if (current) setFull(results.filter((item): item is MediaItem => Boolean(item)));
      });
    }
    return () => {
      current = false;
    };
  }, [tab, selected, byId, hydrateLibraryItem]);
  function reorder(index: number, delta: number) {
    const order = layout.order.slice();
    order.splice(index + delta, 0, ...order.splice(index, 1));
    update({ order });
  }
  return (
    <dialog
      className="loom-tools"
      ref={dialog}
      aria-label="Desktop tools"
      onCancel={close}
      onClick={(event) => {
        if (event.target === dialog.current) close();
      }}
    >
      <div>
        <header>
          <strong>Desktop tools</strong>
          <button onClick={close}>Close</button>
        </header>
        <nav>
          {tabs.map((name) => (
            <button key={name} aria-pressed={tab === name} onClick={() => go(name)}>
              {name === 'Library' ? 'Metadata' : name}
            </button>
          ))}
        </nav>
        <section key={tab}>
          {tab === 'Layout' && (
            <>
              <h2>Home and library</h2>
              <label>
                Poster size{' '}
                <select value={layout.scale} onChange={(event) => update({ scale: Number(event.target.value) })}>
                  <option value="0.8">Small</option>
                  <option value="1">Standard</option>
                  <option value="1.2">Large</option>
                </select>
              </label>
              <label>
                Grid spacing{' '}
                <select
                  value={layout.spacing}
                  onChange={(event) => update({ spacing: Number(event.target.value) })}
                >
                  <option value="0.5">Compact</option>
                  <option value="1">Standard</option>
                  <option value="1.5">Roomy</option>
                </select>
              </label>
              <h3>Home rows</h3>
              {layout.order.map((name, i) => (
                <div className="tools-row" key={name}>
                  <label>
                    <input
                      type="checkbox"
                      checked={!layout.hidden.includes(name)}
                      onChange={(event) =>
                        update({
                          hidden: event.target.checked
                            ? layout.hidden.filter((x) => x !== name)
                            : [...layout.hidden, name],
                        })
                      }
                    />
                    {name}
                  </label>
                  <button aria-label={'Move ' + name + ' up'} disabled={!i} onClick={() => reorder(i, -1)}>
                    ↑
                  </button>
                  <button
                    aria-label={'Move ' + name + ' down'}
                    disabled={i === layout.order.length - 1}
                    onClick={() => reorder(i, 1)}
                  >
                    ↓
                  </button>
                </div>
              ))}
              <button onClick={() => update({ order: homeSections, hidden: [], scale: 1, spacing: 1 })}>
                Reset layout
              </button>
            </>
          )}
          {tab === 'Shortcuts' && (
            <>
              <h2>Player shortcuts</h2>
              <p>Focus a shortcut and press a letter, comma or period. Escape closes this panel.</p>
              {Object.entries(shortcuts).map(([key, label]) => (
                <label key={key}>
                  {label}
                  <input
                    className="tools-key"
                    readOnly
                    value={layout.shortcuts[key] || key}
                    onKeyDown={(event) => {
                      if (event.metaKey || event.altKey || event.ctrlKey || !/^[a-z.,]$/i.test(event.key)) return;
                      event.preventDefault();
                      const value = event.key.toLowerCase();
                      if (
                        'mcgq'.includes(value) ||
                        Object.keys(shortcuts).some(
                          (other) => other !== key && (layout.shortcuts[other] || other) === value,
                        )
                      ) {
                        setNotice('That key is in use. Choose another.');
                        return;
                      }
                      update({ shortcuts: { ...layout.shortcuts, [key]: value } });
                      setNotice('');
                    }}
                  />
                </label>
              ))}
              <button onClick={() => update({ shortcuts: {} })}>Reset shortcuts</button>
              <p role="status">{notice}</p>
            </>
          )}
          {tab === 'Preview' &&
            (title ? (
              <>
                <FileDetails item={title} />
                <p>{title.summary}</p>
                <div className="tools-actions">
                  <button onClick={() => details(title)}>Open title</button>
                  <button
                    onClick={() => {
                      pin(title.id);
                      close();
                    }}
                  >
                    {layout.pins.includes(title.id) ? 'Unpin' : 'Pin to Home'}
                  </button>
                  {preferredEdition && preferredEdition.id !== title.id && (
                    <button onClick={() => details(preferredEdition)}>Open preferred edition</button>
                  )}
                  <button
                    onClick={() => {
                      select(
                        editions?.filter((id) => byId.has(id)) || [
                          title.id,
                          ...index
                            .versions(title)
                            .filter((item) => item.id !== title.id)
                            .slice(0, 3)
                            .map((item) => item.id),
                        ],
                      );
                      go('Compare');
                    }}
                  >
                    Compare editions
                  </button>
                  {owner && <button onClick={() => go('Library')}>Edit metadata</button>}
                </div>
              </>
            ) : (
              <p>Title unavailable in this profile.</p>
            ))}
          {(tab === 'Commands' || tab === 'Compare' || (tab === 'Library' && owner)) && (
            <>
              <input
                type="search"
                autoFocus
                aria-label="Search titles and commands"
                placeholder={tab === 'Commands' ? 'Search titles or commands' : 'Filter titles'}
                value={query}
                onChange={(event) => search(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter')
                    dialog.current?.querySelector<HTMLButtonElement>('[data-command]')?.click();
                }}
              />
              {tab === 'Commands' && (
                <>
                  <div className="tools-actions">
                    {(
                      [
                        'Home',
                        'Movies',
                        'TV shows',
                        'Settings',
                        ...tabs.slice(1).map((name) => (name === 'Library' ? 'Metadata' : name)),
                      ] as string[]
                    )
                      .filter((name) => name.toLowerCase().includes(query.toLowerCase()))
                      .map((name) => (
                        <button
                          key={name}
                          data-command
                          onClick={() => {
                            const path = new Map([
                              ['Home', '/'],
                              ['Movies', '/movies'],
                              ['TV shows', '/tv'],
                              ['Settings', '/settings'],
                            ]).get(name);
                            if (path) {
                              close();
                              navigate(path);
                            } else go(name === 'Metadata' ? 'Library' : (name as Tool));
                          }}
                        >
                          {name}
                        </button>
                      ))}
                  </div>
                  <p>Right-click a poster to preview it or drag it to pin on Home.</p>
                </>
              )}
              {tab === 'Compare' && (
                <>
                  <p>
                    Possible editions match by title and year. Search to compare any four files. No files are
                    merged.
                  </p>
                  {layout.editions.map((ids) => {
                    const preferred = byId.get(ids[0]);
                    const visible = ids.filter((id) => byId.has(id));
                    if (!visible.length) return null;
                    return (
                      <div className="tools-actions" key={ids[0]}>
                        <button
                          onClick={() => {
                            select(visible);
                            setFull([]);
                            setNotice('');
                          }}
                        >
                          {byId.get(visible[0])?.title} · {visible.length} editions
                        </button>
                        {preferred && <button onClick={() => details(preferred)}>Open preferred</button>}
                        <button
                          onClick={() => {
                            update({ editions: layout.editions.filter((old) => old !== ids) });
                            setNotice('Group removed. Files are unchanged.');
                          }}
                        >
                          Remove group
                        </button>
                      </div>
                    );
                  })}
                  <p role="status">{notice}</p>
                  {owner &&
                    full.length === selected.length &&
                    full.length > 1 &&
                    full.every((item) => item.type === 'movie') && (
                      <>
                        <button disabled={comparing} onClick={() => void compareFiles()}>
                          {comparing ? 'Reading movie files…' : 'Check for exact duplicates'}
                        </button>
                        {comparing && (
                          <button
                            onClick={() =>
                              void desktopApi
                                .maintainLibrary({ action: 'cancel' })
                                .catch(() => setNotice('Could not cancel.'))
                            }
                          >
                            Cancel comparison
                          </button>
                        )}
                        {comparison?.key === comparisonKey && <p role="status">{comparison.message}</p>}
                      </>
                    )}
                  <div className="tools-compare">
                    {full.map((item) => (
                      <div key={item.id}>
                        {item.id === recommendation && <strong>Suggested by resolution, then bitrate</strong>}
                        <FileDetails item={item} />
                        <button onClick={() => details(item)}>Open edition</button>
                        {full.length >= 2 && selected.length === full.length && selected.includes(item.id) && (
                          <button onClick={() => saveEdition(item.id)}>Save group and prefer this edition</button>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              )}
              {tab !== 'Commands' && (
                <button
                  onClick={() => {
                    select([]);
                    setFull([]);
                  }}
                >
                  Clear selection ({selected.length})
                </button>
              )}
              <div className="tools-list">
                {choices.map((item) =>
                  tab === 'Commands' ? (
                    <button key={item.id} data-command onClick={() => goTitle(item.id)}>
                      {item.title} · {item.year || item.type}
                    </button>
                  ) : (
                    <label key={item.id}>
                      <input
                        type="checkbox"
                        checked={selected.includes(item.id)}
                        disabled={!selected.includes(item.id) && selected.length >= (tab === 'Compare' ? 4 : 500)}
                        onChange={(event) => {
                          setFull([]);
                          select(
                            event.target.checked
                              ? [...selected, item.id]
                              : selected.filter((id) => id !== item.id),
                          );
                        }}
                      />
                      {item.title} · {item.year || item.type}
                      <small>{item.filePath.split(/[\\/]/).pop()}</small>
                    </label>
                  ),
                )}
                {!choices.length && (
                  <p>
                    {tab === 'Compare' ? 'No matching editions. Search by title to choose files.' : 'No matches.'}
                  </p>
                )}
              </div>
              {choices.length === 80 && (
                <small>Showing the first 80 matches. Narrow your search to see more.</small>
              )}
            </>
          )}
          {owner && (tab === 'Library' || tab === 'Maintenance') && (
            <Maintenance editing={tab === 'Library'} selected={selected} />
          )}
        </section>
      </div>
    </dialog>
  );
}
