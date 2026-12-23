/**
 * Normalize display metadata without accepting changes to catalog identity,
 * access policy, or media sources.
 * @param {unknown} value
 * @returns {import('./server-admin-types.js').CatalogMetadata | null}
 */
export function catalogMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { title, summary, year, genres, match } = /** @type {Record<string, unknown>} */ (value);
  if (typeof title !== 'string' || !title.trim() || title.trim().length > 500 || title.includes('\u0000')) return null;
  if (typeof summary !== 'string' || summary.length > 20_000 || summary.includes('\u0000')) return null;
  if (year !== null && (typeof year !== 'number' || !Number.isInteger(year) || year < 1000 || year > 9999)) return null;
  if (!Array.isArray(genres) || genres.length > 128) return null;
  /** @type {Set<string>} */
  const normalizedGenres = new Set();
  for (const genre of genres) {
    if (typeof genre !== 'string' || !genre.trim() || genre.trim().length > 128 || genre.includes('\u0000')) return null;
    normalizedGenres.add(genre.trim());
  }
  const fields = { title: title.trim(), summary, year, genres: [...normalizedGenres] };
  if (match === undefined) return fields;
  if (!match || typeof match !== 'object' || Array.isArray(match)) return null;
  const { imdbId, rating } = /** @type {Record<string, unknown>} */ (match);
  if (typeof imdbId !== 'string' || !/^tt\d{5,12}$/.test(imdbId)) return null;
  if (rating !== null && (typeof rating !== 'number' || !Number.isFinite(rating) || rating <= 0 || rating > 10)) return null;
  return { ...fields, match: { imdbId, rating } };
}
