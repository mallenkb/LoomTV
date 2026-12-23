// Keep manual skip intervals in media time. Ranges from different clients must
// produce the same order and must never make two skip actions overlap.
const kinds = new Set(['intro', 'recap', 'outro', 'credits', 'preview']);

/** @param {unknown} value @returns {import('./server-admin-types.js').SkipMarker[] | null} */
export function skipMarkers(value) {
  if (!Array.isArray(value) || value.length > 128) return null;
  /** @type {import('./server-admin-types.js').SkipMarker[]} */
  const rows = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') return null;
    const { kind, startMs, endMs } = entry;
    if (!kinds.has(kind) || !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs)
      || startMs < 0 || endMs <= startMs) return null;
    rows.push({ kind, startMs, endMs });
  }
  rows.sort((a, b) => a.startMs - b.startMs);
  if (rows.some((row, i) => i > 0 && row.startMs < rows[i - 1].endMs)) return null;
  return rows;
}
