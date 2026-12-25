// Provider data has a shorter lifetime than file analysis. Keep it out of both
// the local detector cache and the user's saved markers.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { acceptsRange } from '../skip-limits.mjs';
import { electron } from './live-lib.mjs';

const types = ['intro', 'recap', 'outro', 'preview'];
const hour = 3600000;
const positive = 14 * 24 * hour, negative = 12 * hour, stale = 90 * 24 * hour;

function read(file) {
  try {
    const stat = lstatSync(file);
    if (stat.isFile() && stat.size <= 4096) return JSON.parse(readFileSync(file, 'utf8'));
  } catch { /* No usable entry. */ }
  return null;
}

function save(file, data) {
  const tmp = file + '.' + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
}

function valid(segment, now) {
  return types.includes(segment?.type) && Number.isSafeInteger(segment.startMs) && segment.startMs >= 0
    && ((segment.endMs === null && ['outro', 'preview'].includes(segment.type)) ||
      (Number.isSafeInteger(segment.endMs) && segment.endMs - segment.startMs >= 1000))
    && Number.isSafeInteger(segment.staleUntil) && segment.staleUntil > now && segment.staleUntil <= now + stale;
}

function query(request) {
  const q = request.skipdb;
  if (q?.enabled !== true || typeof q.imdb !== 'string' || !/^tt\d{5,12}$/.test(q.imdb) ||
      !Number.isSafeInteger(request.duration) || request.duration < 300 || request.duration > 86400) return null;
  const input = { ids: { imdbId: q.imdb }, durationMs: request.duration * 1000 };
  if (request.movie === true) return input;
  if (request.movie !== false || !Number.isSafeInteger(q.season) || q.season < 0 || q.season > 99 ||
      !Number.isSafeInteger(q.episode) || q.episode < 1 || q.episode > 999) return null;
  return { ...input, season: q.season, episode: q.episode };
}

async function lookup(request, input, signal, deps) {
  const { fetchSkipDBSegments, skipDbLookupKey } = await electron('main/skipSegments/providers');
  const key = skipDbLookupKey(input.ids, input.season, input.episode);
  const bucket = Math.max(1, Math.round(input.durationMs / 5000));
  const digest = createHash('sha256').update(JSON.stringify([request.profile, key, bucket])).digest('hex');
  const file = join(request.cache, 'skipdb-' + digest + '.json');
  const backoff = join(request.cache, 'skipdb-retry.json');
  const now = deps.now ?? Date.now();
  const cached = read(file);
  const segments = Array.isArray(cached?.segments) && cached.segments.length <= types.length
    ? cached.segments.filter(segment => valid(segment, now)) : [];
  if (deps.cacheOnly) return segments;
  if (Number.isSafeInteger(cached?.expiresAt) && cached.expiresAt > now && cached.expiresAt <= now + positive) return segments;
  const retry = read(backoff)?.retryAt;
  if (Number.isSafeInteger(retry) && retry > now) return segments;
  if (process.env.BLOOD_OFFLINE === '1' && !(deps.lookup && deps.requestImpl)) return segments;

  signal?.throwIfAborted();
  // Only the provider ID, runtime and episode numbers cross this boundary.
  const result = await fetchSkipDBSegments({ ...input, lookup: deps.lookup, requestImpl: deps.requestImpl });
  signal?.throwIfAborted();
  if (result.kind === 'retry' && result.retryAfterMs > 0) save(backoff, { retryAt: now + result.retryAfterMs });
  if (result.kind !== 'success' && result.kind !== 'empty') return segments;

  // A null or partial response must not erase prior, still usable markers.
  const merged = new Map(segments.map(segment => [segment.type, segment]));
  for (const { type, startMs, endMs } of result.segments) {
    merged.set(type, { type, startMs, endMs, staleUntil: now + stale });
  }
  const next = [...merged.values()];
  const owner = createHash('sha256').update(JSON.stringify(request.profile)).digest('hex');
  const scope = input.season === undefined ? null
    : createHash('sha256').update(JSON.stringify([input.ids.imdbId, input.season])).digest('hex');
  save(file, { owner, scope, expiresAt: now + (result.kind === 'success' ? positive : negative), segments: next });
  return next;
}

// Called only after coverage validates the local file, root and cache. The
// playback clock uses whole seconds, so trim fractional boundaries inward.
export async function withSkipDB(request, local, signal, deps = {}) {
  const input = query(request);
  if (!input) return local;
  const missing = types.filter(kind => request.skipdb[kind] === true && !local.some(range => range.kind === kind));
  if (!missing.length) return local;
  try {
    const segments = await lookup(request, input, signal, deps);
    signal?.throwIfAborted();
    const ranges = [...local];
    for (const { type, startMs, endMs } of segments) {
      if (!missing.includes(type)) continue;
      const begin = Math.ceil(startMs / 1000);
      const until = Math.min(request.duration, Math.floor((endMs ?? input.durationMs) / 1000));
      const range = { kind: type, begin, until, source: 'skipdb' };
      if (begin < until && acceptsRange(request, range)) ranges.push(range);
    }
    return ranges;
  } catch {
    signal?.throwIfAborted();
    return local;
  }
}
