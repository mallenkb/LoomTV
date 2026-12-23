import { allowedSubtitleUrl, compareSubtitleLanguages, downloadOnlineSubtitle, findOnlineSubtitles, subtitleLanguageLabel } from '../../desktop/src/lib/openSubtitlesV3.ts';
import { safeFetch } from '../../desktop/src/main/safeFetch.ts';
import { captionTextToSrt, subtitleLimit } from './caption-text.mjs';

console.info = console.warn;

function fetchProvider(input, init) {
  const target = new URL(input);
  if (target.origin !== 'https://opensubtitles-v3.strem.io' && !allowedSubtitleUrl(target.href)) {
    throw new Error('Unexpected subtitle provider.');
  }
  return safeFetch(target, init, {allowedHosts:[target.hostname], maxBytes:subtitleLimit, maxRedirects:0, retries:0, timeoutMs:20000});
}

async function handle(input) {
  if (typeof input.key === 'string') {
    const match = /^(tt\d{5,12})(?::(\d{1,4}):([1-9]\d{0,3}))?$/.exec(input.key);
    if (!match) return {error:'Enter an IMDb ID or a series ID followed by season and episode.'};
    const video = match[2] === undefined ? {imdbId:match[1],type:'movie'}
      : {imdbId:match[1], type:'series', season:Number(match[2]), episode:Number(match[3])};
    const found = await findOnlineSubtitles(video, undefined, fetchProvider);
    const results = found.map(s => ({name:s.name, language:subtitleLanguageLabel(s.language), source:s.source, url:s.url}))
      .filter(s => s.url.length <= 2048)
      .sort((a,b) => compareSubtitleLanguages(a.language, b.language) || a.name.localeCompare(b.name));
    return {results};
  }
  if (typeof input.url !== 'string' || !allowedSubtitleUrl(input.url)) return {error:'Invalid subtitle selection.'};
  return captionTextToSrt(await downloadOnlineSubtitle({url:input.url}, undefined, fetchProvider));
}

try {
  let request = '';
  for await (const chunk of process.stdin) {
    request += chunk;
    if (request.length > 8192) throw new Error('Invalid request');
  }
  process.stdout.write(JSON.stringify(await handle(JSON.parse(request))));
} catch {
  process.stdout.write(JSON.stringify({error:'Could not load subtitles from OpenSubtitles v3. Try again or choose another subtitle.'}));
}
