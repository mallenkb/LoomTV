import { useCallback, useEffect, useRef, useState } from 'react';
import { Undo2 } from 'lucide-react';
import {
  SettingsDisclosure,
  SettingsList,
  SettingsNote,
  SettingsRow,
  SettingsSelect,
} from '@/components/settings/SettingsLayout';
import SettingsDetailItem from '@/components/settings/SettingsDetailItem';
import { Button } from '@/components/ui/button';
import { desktopApi } from '@/lib/desktopApi';
import type { LibraryCleanupBatch } from '@/shared/desktopProtocol';

type CleanupMode = 'auto' | 'off';

const MODE_OPTIONS: { value: CleanupMode; label: string }[] = [
  { value: 'auto', label: 'Automatic' },
  { value: 'off', label: 'Off' },
];

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function dateLabel(value: number): string {
  return new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/**
 * Settings for the automatic cleanup that clears leftover download files and
 * redundant subtitles on each sync and launch, with the recent cleanups and
 * a way to put any of them back.
 */
export default function LibraryCleanupSection({ disabled }: { disabled: boolean }) {
  const [mode, setMode] = useState<CleanupMode>('auto');
  const [batches, setBatches] = useState<LibraryCleanupBatch[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  const [page, setPage] = useState(0);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('');
  const token = useRef(0);
  const load = useCallback(async () => {
    const id = ++token.current;
    try {
      const [settings, history] = await Promise.all([
        desktopApi.getSettings(),
        desktopApi.libraryCleanupHistory(page * 20, filter),
      ]);
      if (id !== token.current) return;
      setMode(settings.cleanUpLibraryFiles === 'off' ? 'off' : 'auto');
      setBatches(history);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, [page, filter]);

  useEffect(() => {
    const refresh = () => {
      void load();
    };
    refresh();
    window.addEventListener('loom:archive-change', refresh);
    return () => window.removeEventListener('loom:archive-change', refresh);
  }, [load]);

  const changeMode = async (next: CleanupMode) => {
    setMode(next);
    setError('');
    try {
      await desktopApi.saveSettings({ cleanUpLibraryFiles: next });
    } catch (cause) {
      setError(errorMessage(cause));
      void load();
    }
  };

  const restore = async (batch: LibraryCleanupBatch, index?: number) => {
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const result = await desktopApi.restoreLibraryCleanup(batch.id, index);
      setStatus(
        result.skipped
          ? `Put back ${result.restored.toLocaleString()} ${result.restored === 1 ? 'file' : 'files'}. ${result.skipped.toLocaleString()} remain unresolved. Missing files, occupied destinations, or unavailable drives are listed in the cleanup record.`
          : `Put back ${result.restored.toLocaleString()} ${result.restored === 1 ? 'file' : 'files'}. Cleanup will leave them alone from now on.`,
      );
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const recoverable = (item: LibraryCleanupBatch['items'][number]) =>
    item.state !== 'restored' && item.state !== 'expired';
  const latest = batches.find((batch) => !batch.restoredAt && batch.items.some(recoverable));

  return (
    <>
      <SettingsRow
        title="Clean up download clutter"
        description="Automatically archives system clutter. Review other files and subtitles before moving them. Archived files never expire."
      >
        <SettingsSelect
          label="Clean up library folders"
          value={mode}
          options={MODE_OPTIONS}
          onChange={(value) => void changeMode(value)}
          disabled={busy}
          className="w-36"
        />
      </SettingsRow>
      {status ? <SettingsNote role="status">{status}</SettingsNote> : null}
      {error ? (
        <SettingsNote role="alert" tone="error">
          {error}
        </SettingsNote>
      ) : null}
      <form
        className="flex gap-2 p-2"
        onSubmit={(event) => {
          event.preventDefault();
          setFilter(query.trim());
          setPage(0);
        }}
      >
        <input
          type="search"
          maxLength={256}
          aria-label="Search cleanup history"
          placeholder="File or folder"
          className="min-w-0 flex-1 rounded-md bg-transparent px-2"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <Button size="sm" type="submit">
          Search history
        </Button>
        {filter && (
          <Button
            size="sm"
            type="button"
            onClick={() => {
              setFilter('');
              setQuery('');
              setPage(0);
            }}
          >
            Clear
          </Button>
        )}
      </form>
      {batches.length ? (
        <SettingsDisclosure
          title="Cleanup history"
          description={
            latest
              ? `Last cleanup ${dateLabel(latest.createdAt)}: ${latest.items.length.toLocaleString()} ${latest.items.length === 1 ? 'file' : 'files'} moved aside.`
              : 'No files await restoration on this page.'
          }
          summary={batches.length}
        >
          <div className="max-h-[45vh] overflow-y-auto overscroll-contain">
            {batches.map((batch) => (
              <SettingsDisclosure
                key={batch.id}
                title={`${dateLabel(batch.createdAt)} · ${batch.items.length.toLocaleString()} ${batch.items.length === 1 ? 'file' : 'files'}`}
                description={
                  batch.restoredAt
                    ? 'Put back'
                    : batch.items.some((item) => item.error)
                      ? 'Needs attention'
                      : batch.items.some(recoverable)
                        ? 'Kept until restored'
                        : 'No archived files left'
                }
                actions={
                  !batch.restoredAt && batch.items.some(recoverable) ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void restore(batch)}
                      disabled={disabled || busy}
                      className="gap-1.5"
                    >
                      <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                      Put back
                    </Button>
                  ) : null
                }
              >
                <SettingsList label="Files in this cleanup" maxHeight="max-h-60">
                  {batch.items.map((item, index) => (
                    <div key={`${item.folder}/${item.name}`} className="flex items-center gap-2">
                      <div className="min-w-0 flex-1">
                        <SettingsDetailItem
                          title={item.name}
                          detail={item.folder}
                          reason={`${item.reason}${item.state ? ` · ${item.state}` : ''}${item.error ? ` · ${item.error}` : ''}`}
                        />
                      </div>
                      {!batch.restoredAt && recoverable(item) && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={disabled || busy}
                          onClick={() => void restore(batch, index)}
                          aria-label={`Restore ${item.name}`}
                        >
                          Restore
                        </Button>
                      )}
                    </div>
                  ))}
                </SettingsList>
              </SettingsDisclosure>
            ))}
          </div>
        </SettingsDisclosure>
      ) : filter || page > 0 ? (
        <SettingsNote>No matching batches on this page.</SettingsNote>
      ) : null}
      <div className="flex gap-2">
        {page > 0 && (
          <Button size="sm" disabled={busy} onClick={() => setPage(page - 1)}>
            Newer
          </Button>
        )}
        {batches.length === 20 && (
          <Button size="sm" disabled={busy} onClick={() => setPage(page + 1)}>
            Older
          </Button>
        )}
      </div>
    </>
  );
}
