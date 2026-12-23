// Use the same title matching and bounded provider requests as the Electron editor.
import { fetchCinemetaMetadataCandidates } from '../../desktop/src/main/metadata/cinemeta.ts';
import { providerArtworkUrl } from '../../server/src/catalog-poster.js';

try {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk;
    if (input.length > 4096) throw new Error('Invalid metadata request');
  }
  const { title, kind, year } = JSON.parse(input);
  if (
    typeof title !== 'string' ||
    !title.trim() ||
    title.length > 500 ||
    !['movie', 'series'].includes(kind)
  ) {
    throw new Error('Invalid title or media type');
  }
  const items = await fetchCinemetaMetadataCandidates(title, kind, Number.isInteger(year) ? year : undefined);
  const candidates = items.slice(0, 5).map((item) => ({
    title: item.title,
    year: item.year || null,
    genres: item.genres || [],
    summary: (item.summary || '').slice(0, 20000),
    match: { imdbId: item.providerIds.imdbId, rating: item.rating || null },
    poster: providerArtworkUrl(item.poster),
    backdrop: providerArtworkUrl(item.backdrop),
  }));
  process.stdout.write(JSON.stringify(candidates));
} catch {
  process.exitCode = 1;
}
