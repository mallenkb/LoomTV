// Checks which channels play. The rules and timings match Electron's
// iptvService: a stream counts as working only after a real sample decodes and,
// for a live playlist, a second look shows it moving.
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { electron, isMain, readJson, runJob, writeWhole } from './live-lib.mjs';
import { healthFile, healthKey, readChannels } from './live.mjs';

const STREAM_CONCURRENCY = 24;
const FFMPEG_CONCURRENCY = 4;
const LIVE_MIN_WAIT_MS = 30_000;
const SAVE_EVERY_MS = 5_000;

export function findFfmpeg(env = process.env) {
  const packaged = fileURLToPath(new URL('../../ffmpeg/mac/ffmpeg', import.meta.url));
  if (existsSync(packaged)) return packaged;
  const name = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const places = [...String(env.PATH || '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin'];
  return places.filter(Boolean).map(place => join(place, name)).find(file => existsSync(file)) || null;
}

export function limit(task, count) {
  let active = 0;
  const waiting = [];
  return async input => {
    if (active >= count) await new Promise(resolve => waiting.push(resolve));
    active += 1;
    try { return await task(input); } finally { active -= 1; waiting.shift()?.(); }
  };
}

// A definitive failure hides a stream at once. A passing one must repeat first.
export function nextHealth(entry, result, now) {
  if (result.outcome === 'inconclusive') return null;
  const analyzed = result.analyzed ? now : entry?.analyzed || 0;
  if (result.outcome === 'ok') return { status: 'ok', reason: '', failures: 0, hidden: false, checked: now, analyzed };
  const failures = entry?.status && entry.status !== 'ok' ? entry.failures + 1 : 1;
  return { status: result.outcome, reason: result.reason, failures, hidden: result.definitive || failures >= 2, checked: now, analyzed };
}

export function isDue(entry, before) {
  return !entry || entry.checked < before || (entry.status === 'ok' && entry.analyzed < entry.checked);
}

let save = () => {};

export async function handle({ dir, key, ids, fresh }, deps = {}) {
  const now = deps.now || Date.now;
  const sleep = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const ffmpeg = deps.ffmpeg === undefined ? findFfmpeg() : deps.ffmpeg;
  if (!ffmpeg) return { unavailable: true, transient: 0, checked: 0 };
  const { checkIptvStream, recheckLivePlaylist, createFfmpegRunner } = deps.checks || await electron('main/iptv/iptvStreamHealth');
  const decode = limit(createFfmpegRunner(ffmpeg), FFMPEG_CONCURRENCY);
  const file = healthFile(dir);
  const streams = readJson(file, {}).streams || {};
  const known = new Set();
  let progress = null;
  let saved = 0;
  let transient = 0;
  let total = 0;
  save = () => writeWhole(file, JSON.stringify({ streams, progress }));
  const record = (id, result) => {
    const next = nextHealth(streams[id], result, now());
    if (!next) return;
    streams[id] = next;
    if (next.status !== 'ok' && !next.hidden) transient += 1;
    if (now() - saved >= SAVE_EVERY_MS) { saved = now(); save(); }
  };

  for (const source of ids) {
    const stored = await readChannels({ dir, key, id: source });
    const before = now() - fresh * 1000;
    const queue = [];
    for (const channel of stored?.channels || []) {
      const id = healthKey(channel.u);
      if (!known.has(id) && isDue(streams[id], before)) queue.push({ id, url: channel.u });
      known.add(id);
    }
    progress = { id: source, checked: 0, total: queue.length };
    total += queue.length;
    if (!queue.length) continue;
    save();
    const markers = [];
    const worker = async () => {
      for (let entry = queue.shift(); entry; entry = queue.shift()) {
        const result = await checkIptvStream(entry.url, decode);
        progress.checked += 1;
        // A live stream that decoded is not recorded until its playlist moves.
        if (result.outcome === 'ok' && result.live) markers.push({ id: entry.id, live: result.live });
        else record(entry.id, result);
      }
    };
    await Promise.all(Array.from({ length: STREAM_CONCURRENCY }, worker));
    const readyAt = live => live.fetchedAt + Math.max(live.targetSeconds * 3000, LIVE_MIN_WAIT_MS);
    markers.sort((a, b) => readyAt(a.live) - readyAt(b.live));
    const second = async () => {
      for (let item = markers.shift(); item; item = markers.shift()) {
        const wait = readyAt(item.live) - now();
        if (wait > 0) await sleep(wait);
        const outcome = await recheckLivePlaylist(item.live);
        if (outcome === 'advanced') record(item.id, { outcome: 'ok', analyzed: true, live: null });
        else if (outcome === 'frozen') record(item.id, { outcome: 'blank', reason: 'The stream stopped updating.', definitive: true, analyzed: false });
      }
    };
    await Promise.all(Array.from({ length: STREAM_CONCURRENCY }, second));
  }
  progress = null;
  save();
  return { transient, checked: total };
}

if (isMain(import.meta)) {
  runJob(async input => {
    // Electron's process registry owns the decoders, so stop them through it.
    const governor = await electron('main/ffmpegGovernor');
    process.on('exit', () => governor.interruptAnalysisProcesses());
    return handle(input);
  }, () => save());
}
