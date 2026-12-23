import { timingSummary } from '@/components/VideoPlayer/usePlaybackTiming';
import { desktopApi } from '@/lib/desktopApi';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { SettingsDisclosure, SettingsGroup, SettingsRow } from '@/components/settings/SettingsLayout';
import type { DesktopPerformance, PerformanceAction, StorageGroup } from '@/shared/desktopPerformance';

const storageLabels: Record<StorageGroup, string> = {
  database: 'Video database',
  artwork: 'Artwork',
  previews: 'Thumbnails and previews',
  browser: 'Browser and code caches',
  backups: 'Backups and migration copies',
  snapshots: 'Database snapshots',
  archives: 'Cleanup archive',
};

function count(value: number, label: string) {
  return `${value.toLocaleString()} ${label}${value === 1 ? '' : 's'}`;
}

function size(bytes: number | null) {
  if (bytes === null) return 'Unavailable';
  if (bytes === 0) return '0 MiB';
  if (bytes < 0.1 * 2 ** 20) return '< 0.1 MiB';
  return bytes >= 2 ** 30 ? `${(bytes / 2 ** 30).toFixed(2)} GiB` : `${(bytes / 2 ** 20).toFixed(1)} MiB`;
}

export function DesktopPerformanceSection({ read }: { read: (action: PerformanceAction) => Promise<DesktopPerformance> }) {
  const [sample, setSample] = useState<DesktopPerformance>();
  const [busy, setBusy] = useState<PerformanceAction>();
  const [message, setMessage] = useState('');
  const [engines, showEngines] = useState('');
  async function checkEngines() {
    showEngines('Checking playback engines…');
    try {
      const [vlc, mpv] = await Promise.all([desktopApi.libvlc.availability(), desktopApi.mpv.availability()]);
      showEngines(['LibVLC ' + (vlc.available ? 'available' : vlc.reason || 'unavailable'), 'mpv ' + (mpv.available ? 'available' : mpv.reason || 'unavailable')].join(' · '));
    } catch {showEngines('Could not read playback engine status.');}
  }
  async function request(action: PerformanceAction) {
    if (busy) return;
    setBusy(action);
    setMessage('');
    try {
      const next = await read(action);
      setSample(previous => ({ ...next, storage: next.storage ?? previous?.storage }));
      setMessage(action === 'trim' ? 'Requested cleanup of unused memory. Active playback and files are untouched.' : '');
    } catch {
      setMessage('Could not read performance data. Try again.');
    } finally {
      setBusy(undefined);
    }
  }
  const storage = sample?.storage;
  return <SettingsGroup title="Performance">
    <SettingsDisclosure title="Memory and storage" description="Check this computer’s resource use and release unused memory."
      onOpenChange={open => { if (open) void request('sample'); }}>
      <SettingsRow title="Process memory" description="Processes can share memory, so adding these values can overstate usage.">
        <Button type="button" variant="outline" size="sm" disabled={!!busy} onClick={() => void request('sample')}>Refresh</Button>
      </SettingsRow>
      {sample?.processes.map(({ type, workingSetBytes, cpuPercent }, i) => (
        <SettingsRow key={i} title={type === 'Browser' ? 'Main process' : type === 'Tab' ? 'Renderer' : type}>
          <span className="text-sm tabular-nums">{size(workingSetBytes)} · {cpuPercent.toFixed(1)}% CPU</span>
        </SettingsRow>
      ))}
      {sample && <>
        <SettingsRow title="Library in memory" description={`${size(sample.probeBytes)} of cached media information`}>
          {sample.catalogItems === null ? 'Released' : count(sample.catalogItems, 'title')}
        </SettingsRow>
        <SettingsRow title="Background work" description={sample.playback ? 'Playback active' : 'No active playback'}>
          <span className="text-sm tabular-nums">{count(sample.scans, 'scan')} · {count(sample.encoders, 'encoder')} · {count(sample.queuedTools, 'queued task')}</span>
        </SettingsRow>
      </>}
      <SettingsRow title="Unused memory" description="Release inactive caches. Items load again when you need them.">
        <Button type="button" variant="outline" size="sm" disabled={!!busy} onClick={() => void request('trim')}>Release memory</Button>
      </SettingsRow>
      <SettingsRow title="Local playback this session" description={timingSummary()} />
      <SettingsRow title="Playback engines" description={engines || 'Check native player availability on this computer.'}>
        <Button variant="outline" size="sm" onClick={() => void checkEngines()}>Check engines</Button>
      </SettingsRow>
      <SettingsRow title="Local storage" description="Measure app files and backups. Your media folders are excluded.">
        <Button type="button" variant="outline" size="sm" disabled={!!busy} onClick={() => void request('storage')}>
          {busy === 'storage' ? 'Measuring…' : 'Measure storage'}
        </Button>
      </SettingsRow>
      {storage && (Object.keys(storageLabels) as StorageGroup[]).map(key => (
        <SettingsRow key={key} title={storageLabels[key]}>{size(storage[key])}</SettingsRow>
      ))}
      {message && <p role="status" className="px-4 py-2 text-sm text-[var(--loom-muted)]">{message}</p>}
    </SettingsDisclosure>
  </SettingsGroup>;
}
