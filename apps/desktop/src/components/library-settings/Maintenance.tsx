import { useEffect, useState, useRef, useCallback } from 'react';
import { useLibrary } from '@/contexts/LibraryContext';
import { desktopApi } from '@/lib/desktopApi';
import type { MaintenanceReport, MaintenanceRequest } from '@/shared/maintenance';

import LibraryCleanupSection from './LibraryCleanupSection';
import OriginalImportsSection from './OriginalImportsSection';

export default function Maintenance({ editing, selected }: { editing: boolean; selected: string[] }) {
  const { state, refreshLibrary } = useLibrary();
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [report, setReport] = useState<MaintenanceReport>();
  const [snapshots, setSnapshots] = useState<MaintenanceReport['snapshots']>();
  const [snapOffset, setSnapOffset] = useState(0);
  const [savedEdit, setSavedEdit] = useState<number>();
  const [edits, setEdits] = useState<MaintenanceReport['changes']>();
  const [offset, setOffset] = useState(0);
  const revision = useRef<string | undefined>(undefined);
  const sequence = useRef(0);
  const show = useCallback((next: MaintenanceReport) => {
    revision.current = next.revision;
    setReport((old) =>
      next.sameCandidates && old?.revision === next.revision ? { ...next, candidates: old.candidates } : next,
    );
  }, []);
  const [undoBatch, setUndoBatch] = useState<string>();
  const [error, fail] = useState('');
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<{ revision?: string; ids: string[]; confirm: boolean }>({
    ids: [],
    confirm: false,
  });
  const checked = review.revision === report?.revision ? review.ids : [];
  const confirm = review.revision === report?.revision && review.confirm;
  const pick = (ids: string[]) => setReview({ ids, revision: report?.revision, confirm: false });
  const ask = (value: boolean) => setReview({ ids: checked, revision: report?.revision, confirm: value });
  const [core, lock] = useState('');
  const [art, lockArt] = useState('');
  const [year, setYear] = useState('');
  const [genre, setGenre] = useState('');
  const [draft, setDraft] = useState<{ id?: string; value: string }>({ value: '' });
  const title = selected.length === 1 && draft.id === selected[0] ? draft.value : '';
  const setTitle = (value: string) => setDraft({ id: selected[0], value });
  useEffect(() => {
    let current = true;
    let pending = false;
    const read = () => {
      if (pending || document.hidden) return;
      pending = true;
      const token = sequence.current;
      void desktopApi
        .maintainLibrary({ action: 'status', revision: revision.current })
        .then((result) => {
          if (current && token === sequence.current) show(result);
        })
        .catch((reason) => {
          if (current) fail(String(reason));
        })
        .finally(() => {
          pending = false;
        });
    };
    read();
    const timer = window.setInterval(read, 3500);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [show]);
  async function run(request: MaintenanceRequest) {
    const control = ['pause', 'resume', 'cancel'].includes(request.action);
    if (!control) setBusy(true);
    fail('');
    try {
      const result = await desktopApi.maintainLibrary(request);
      sequence.current++;
      if (request.action === 'snaplist') {
        setSnapshots(result.snapshots);
        setSnapOffset(request.offset);
      }
      if (request.action === 'edits') {
        setEdits(result.changes);
        setOffset(request.offset);
      }
      if (request.action === 'edit' || request.action === 'undo') {
        setSavedEdit(request.action === 'edit' ? result.editId : undefined);
        setEdits(undefined);
      }
      show(result);
      if (result.archivedBatch) {
        setUndoBatch(result.archivedBatch);
        window.dispatchEvent(new Event('loom:archive-change'));
      }
      if (result.editId || result.archivedBatch) await refreshLibrary();
      if (request.action === 'edit') {
        setYear('');
        setGenre('');
        lock('');
        lockArt('');
        setTitle('');
      }
    } catch (reason) {
      fail(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (!control) setBusy(false);
    }
  }
  async function undoArchive(batch: string) {
    setBusy(true);
    fail('');
    try {
      const result = await desktopApi.restoreLibraryCleanup(batch);
      setUndoBatch(undefined);
      show(await desktopApi.maintainLibrary({ action: 'status' }));
      window.dispatchEvent(new Event('loom:archive-change'));
      if (result.skipped) fail('Some files need attention in Cleanup history.');
      await refreshLibrary();
    } catch (reason) {
      fail(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }
  const blocked = busy || report?.paused || Boolean(report?.running.length);
  return (
    <>
      <p role="status">
        {report?.running.join(' · ') || 'No active library tasks'}
        {report?.paused && ' · Paused at next checkpoint'}
      </p>
      {report?.message && <p role="status">{report.message}</p>}
      {error && <p role="alert">{error}</p>}
      {editing ? (
        <>
          <h3>Edit {selected.length} selected</h3>
          <p>
            Only filled fields change. Editing a field locks title details against automatic refresh unless you
            choose Unlock.
          </p>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void run({
                action: 'edit',
                ids: selected,
                title: (selected.length === 1 && title.trim()) || undefined,
                year: year ? Number(year) : undefined,
                genre: genre.trim() || undefined,
                core: core ? core === 'lock' : undefined,
                artwork: art ? art === 'lock' : undefined,
              });
            }}
          >
            {selected.length === 1 && (
              <input
                placeholder="New title"
                aria-label="New title"
                maxLength={300}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            )}
            <input
              type="number"
              min={1800}
              max={2200}
              placeholder="Year"
              aria-label="Year"
              value={year}
              onChange={(event) => setYear(event.target.value)}
            />
            <input
              placeholder="Add genre"
              aria-label="Add genre"
              maxLength={80}
              value={genre}
              onChange={(event) => setGenre(event.target.value)}
            />
            {['Title details', 'Artwork'].map((name, i) => (
              <label key={name}>
                {name}
                <select value={i ? art : core} onChange={(event) => (i ? lockArt : lock)(event.target.value)}>
                  <option value="">Default</option>
                  <option value="lock">Lock</option>
                  <option value="unlock">Unlock</option>
                </select>
              </label>
            ))}
            <button
              disabled={blocked || !selected.length || !(title.trim() || year || genre.trim() || art || core)}
            >
              Save changes
            </button>
          </form>
          {savedEdit && (
            <button disabled={blocked} onClick={() => void run({ action: 'undo', editId: savedEdit })}>
              Undo this edit
            </button>
          )}
          <button disabled={busy} onClick={() => void run({ action: 'edits', offset: 0 })}>
            Review metadata history
          </button>
          {edits && (
            <div>
              {!edits.length && <p>No more edits.</p>}
              {edits.map((edit) => (
                <details key={edit.id}>
                  <summary>
                    {new Date(edit.created).toLocaleString()} · {edit.count}{' '}
                    {edit.count === 1 ? 'title' : 'titles'}
                    {edit.undone ? ' · Undone' : ''}
                  </summary>
                  <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{edit.summary}</p>
                  {!edit.undone && (
                    <button disabled={blocked} onClick={() => void run({ action: 'undo', editId: edit.id })}>
                      Undo edit #{edit.id}
                    </button>
                  )}
                </details>
              ))}
              {offset > 0 && (
                <button disabled={busy} onClick={() => void run({ action: 'edits', offset: offset - 20 })}>
                  Newer
                </button>
              )}
              {edits.length === 20 && (
                <button disabled={busy} onClick={() => void run({ action: 'edits', offset: offset + 20 })}>
                  Older
                </button>
              )}
            </div>
          )}
        </>
      ) : (
        <>
          <div className="tools-actions">
            <button disabled={!report} onClick={() => void run({ action: report?.paused ? 'resume' : 'pause' })}>
              {report?.paused ? 'Resume' : 'Pause'}
            </button>
            <button disabled={!report?.running.length} onClick={() => void run({ action: 'cancel' })}>
              Cancel work
            </button>
          </div>
          <small>
            Scans pause between folders. Transfers pause between files. An active database copy can finish before
            cancellation takes effect.
          </small>
          <h3>Library recovery</h3>
          <p>{report?.archiveCount || 0} open batches. Archived files never expire.</p>
          <button aria-expanded={recoveryOpen} onClick={() => setRecoveryOpen((open) => !open)}>
            {recoveryOpen ? 'Hide recovery options' : 'Review archived files and original paths'}
          </button>
          {recoveryOpen && (
            <>
              <LibraryCleanupSection disabled={Boolean(blocked)} />
              <OriginalImportsSection disabled={Boolean(blocked)} />
            </>
          )}
          <h3>Cleanup review</h3>
          {undoBatch && (
            <button disabled={blocked} onClick={() => void undoArchive(undoBatch)}>
              Undo this archive
            </button>
          )}
          <button disabled={blocked} onClick={() => void run({ action: 'preview' })}>
            Review library files
          </button>
          {report && report.candidates.length > 0 && (
            <>
              <div className="tools-list">
                {report.candidates.map((item) => (
                  <label key={item.id}>
                    <input
                      type="checkbox"
                      checked={checked.includes(item.id)}
                      disabled={busy || (checked.length >= 500 && !checked.includes(item.id))}
                      onChange={(event) => {
                        pick(
                          event.target.checked ? [...checked, item.id] : checked.filter((id) => id !== item.id),
                        );
                      }}
                    />
                    <span>
                      {item.name}
                      <small>{item.reason}</small>
                    </span>
                  </label>
                ))}
              </div>
              {confirm && (
                <p>
                  Move these files out of the library into Loom’s archive? Subtitles with matching labels may have
                  different translations.
                </p>
              )}
              <button
                disabled={!checked.length || blocked}
                onClick={() => {
                  if (!confirm) {
                    ask(true);
                    return;
                  }
                  ask(false);
                  void run({ action: 'archive', revision: report.revision, ids: checked });
                }}
              >
                {confirm ? 'Confirm archive' : 'Archive selected'} ({checked.length})
              </button>
              {confirm && <button onClick={() => ask(false)}>Cancel</button>}
            </>
          )}
          <h3>Folder rules</h3>
          <p>Check a folder to require manual organization and cleanup. Scanning still runs.</p>
          {state.libraryFolders.map((folder) => (
            <label key={folder}>
              <input
                type="checkbox"
                disabled={blocked || !report}
                checked={report?.manualFolders.includes(folder) || false}
                onChange={(event) => void run({ action: 'folder', folder, manual: event.target.checked })}
              />
              {folder}
            </label>
          ))}
          <h3>Database snapshots</h3>
          <p>
            Automatic snapshots share compressed blocks. Keep the entire Library snapshots folder together. Export
            a verified SQLite copy to recover an earlier database without replacing the live one. Snapshots include
            private settings and history. They exclude video files.
          </p>
          <div className="tools-actions">
            <button disabled={blocked} onClick={() => void run({ action: 'snapshot' })}>
              Save snapshot
            </button>
            <button disabled={busy} onClick={() => void run({ action: 'snaplist', offset: 0 })}>
              Review recovery points
            </button>
            <button onClick={() => void run({ action: 'snapshots' })}>Show snapshots</button>
          </div>
          {snapshots && (
            <>
              {snapshots.length === 0 && <p>No more recovery points.</p>}
              {snapshots.map((snap) => (
                <div className="tools-actions" key={snap.name}>
                  <span>
                    {new Date(snap.created).toLocaleString()} · {(snap.bytes / 1048576).toFixed(1)} MiB
                    uncompressed
                  </span>
                  <button disabled={blocked} onClick={() => void run({ action: 'export', name: snap.name })}>
                    Export database
                  </button>
                </div>
              ))}
              {snapOffset > 0 && (
                <button disabled={busy} onClick={() => void run({ action: 'snaplist', offset: snapOffset - 20 })}>
                  Newer
                </button>
              )}
              {snapshots.length === 20 && (
                <button disabled={busy} onClick={() => void run({ action: 'snaplist', offset: snapOffset + 20 })}>
                  Older
                </button>
              )}
            </>
          )}
          {report && report.lastSnapshot > 0 && (
            <small>Last saved this session · {new Date(report.lastSnapshot).toLocaleString()}</small>
          )}
        </>
      )}
    </>
  );
}
