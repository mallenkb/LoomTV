import { useEffect, useState } from 'react';
import { desktopApi } from '@/lib/desktopApi';
import type { LibVlcFallbackReason, LibVlcMetrics } from '@/shared/libvlcDiagnostics';

type Props = { sessionId: string; decoder: string };
const ms = (number: number) => number.toFixed(number < 10 ? 1 : 0) + ' ms';
const fallbackLabels: Record<LibVlcFallbackReason, string> = {
  format: 'Decoder or pixel format',
  color: 'Color or HDR metadata',
  geometry: 'Video layout',
  subtitle: 'Subtitle composition',
  backpressure: 'Display queue full',
  display: 'Display layer error',
  interlaced: 'Interlaced video',
};

function rows(value: LibVlcMetrics, fallbackDecoder: string) {
  const decoder =
    value.hardware === true
      ? 'Hardware' + (value.decoder ? ' · ' + value.decoder : '')
      : value.hardware === false
        ? 'Software' + (value.decoder ? ' · ' + value.decoder : '')
        : value.decoder || fallbackDecoder;
  const data: [string, string][] = [['Decoder', decoder]];
  if (value.width && value.height) data.push(['Video output', value.width + ' × ' + value.height]);
  if (value.outputFps !== undefined) data.push(['Output rate', value.outputFps.toFixed(1) + ' fps']);
  if (value.decoded !== undefined) data.push(['Decoded frames', value.decoded.toLocaleString()]);
  if (value.displayed !== undefined) data.push(['Displayed frames', value.displayed.toLocaleString()]);
  if (value.lost !== undefined) data.push(['Dropped frames', value.lost.toLocaleString()]);
  if (value.prepareMs !== undefined) data.push(['Prepare frame', ms(value.prepareMs)]);
  if (value.renderMs !== undefined) data.push(['Render and submit', ms(value.renderMs)]);
  if (value.frameIntervalMs !== undefined) data.push(['Between submissions', ms(value.frameIntervalMs)]);
  if (value.lateFrames !== undefined) data.push(['Long submission gaps', value.lateFrames.toLocaleString()]);
  if (value.directPercent !== undefined) {
    const share = value.directPercent;
    // A single fallback in a long session must not round up to 100%.
    data.push(['Frames sent directly to macOS', share < 100 && share >= 99.995 ? '>99.99%' : share.toFixed(2) + '%']);
  }
  if (value.metalFrames) data.push(['Frames composed with Metal', value.metalFrames.toLocaleString()]);
  if (value.metalLate) data.push(['Metal frames unavailable at deadline', value.metalLate.toLocaleString()]);
  for (const { reason, frames } of value.fallbacks ?? []) {
    data.push(['Fallback · ' + fallbackLabels[reason], frames.toLocaleString()]);
  }
  if (value.missedFrames !== undefined) data.push(['No free surface', value.missedFrames.toLocaleString()]);
  if (value.startupMs !== undefined) data.push(['Time to ready', ms(value.startupMs)]);
  if (value.seekMs !== undefined) data.push(['Last seek acknowledgment', ms(value.seekMs)]);
  data.push(['Buffering events', value.stalls.toLocaleString()]);
  if (value.stalls) data.push(['Time buffering', (value.bufferingMs / 1000).toFixed(1) + ' s']);
  if (value.mainCpuPercent !== undefined) data.push(['Main process CPU', value.mainCpuPercent.toFixed(1) + '%']);
  if (value.deviceGpuPercent !== undefined) data.push(['System-wide GPU', value.deviceGpuPercent + '%']);
  data.push(['Main process memory', (value.mainRssBytes / 1048576).toFixed(0) + ' MiB']);
  if (value.gpuProcessRssBytes !== undefined) data.push(['GPU process memory', (value.gpuProcessRssBytes / 1048576).toFixed(0) + ' MiB']);
  if (value.surfaceBytes !== undefined) data.push(['Video surface pool', (value.surfaceBytes / 1048576).toFixed(1) + ' MiB']);
  if (value.version) data.push(['LibVLC', value.version]);
  return data;
}

function Counters({ sessionId, decoder }: Props) {
  const [data, setData] = useState<LibVlcMetrics | null>();
  useEffect(() => {
    let active = true;
    let pending = false;
    const sample = async () => {
      if (!active || document.hidden || pending) return;
      pending = true;
      try {
        const value = await desktopApi.libvlc.diagnostics(sessionId);
        if (active) setData(value);
      } catch {
        if (active) setData(null);
      } finally {
        pending = false;
      }
    };
    let timer: number | undefined;
    const refresh = () => void sample();
    const syncVisibility = () => {
      window.clearInterval(timer);
      if (document.hidden) return;
      refresh();
      timer = window.setInterval(refresh, 1000);
    };
    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', syncVisibility);
    };
  }, [sessionId]);
  if (!data) {
    return (
      <p className="mt-2 text-xs text-white/70">
        {data === undefined ? 'Reading VLC counters…' : 'VLC counters unavailable.'}
      </p>
    );
  }
  return (
    <>
      <dl className="mt-3 space-y-2 text-xs tabular-nums">
        {rows(data, decoder).map(([label, value]) => (
          <div key={label} className="flex justify-between gap-3">
            <dt className="text-white/70">{label}</dt>
            <dd className="min-w-0 break-words text-right text-white/85">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-3 text-[11px] leading-relaxed text-white/70">
        Buffering counts stalls of at least 400 ms during playback. CPU includes all main process work. One fully
        used core reads 100%.
        {!!data.fallbacks?.length && ' Fallback counts show how many frames OpenGL rendered for each reason.'}
        {data.gpuProcessRssBytes !== undefined && ' GPU process memory covers Electron’s shared graphics process.'}
        {data.lateFrames !== undefined && ' Long gaps count submission intervals over 1.5 frame periods and under 250 ms. Unknown frame rates use a 65 ms threshold.'}
      </p>
    </>
  );
}

export default function LibVlcPerformance(props: Props) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details
      className="mt-3 border-t border-white/10 pt-3"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary className="cursor-pointer text-xs font-semibold text-white">VLC performance</summary>
      {expanded && <Counters key={props.sessionId} {...props} />}
    </details>
  );
}
