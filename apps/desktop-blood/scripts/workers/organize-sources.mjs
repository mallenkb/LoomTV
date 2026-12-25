// The metadata sources that need no key, for checking a match before a file is renamed.
// Requests hold only the title and year read from the file name.
const TIMEOUT = 10_000;
const LIMIT = 4 * 1024 * 1024;

async function readJson(url, init = {}, fetcher = fetch) {
  const response = await fetcher(url, {
    ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT),
    headers: { accept: 'application/json', 'user-agent': 'LoomTV', ...init.headers },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > LIMIT) throw new Error('The answer is too large.');
  return JSON.parse(text);
}

const yearOf = value => Number(/^\d{4}/.exec(value || '')?.[0]) || undefined;
const text = value => typeof value === 'string' && value.trim() ? value.trim() : undefined;
const list = value => Array.isArray(value) ? value : [];

const ANIME = `query($search:String){Media(search:$search,type:ANIME){id idMal title{romaji english native} synonyms startDate{year}}}`;

export function freeSources(fetcher = fetch) {
  return {
    cinemeta: async (title, year, type) => {
      const answer = await readJson(`https://v3-cinemeta.strem.io/catalog/${type}/top/search=${encodeURIComponent(title)}.json`, {}, fetcher);
      return list(answer?.metas).filter(meta => text(meta?.name) && /^tt\d{5,12}$/.test(meta.id))
        .map(meta => ({ title: text(meta.name), year: yearOf(meta.releaseInfo), providerIds: { imdbId: meta.id } }))
        .sort((left, right) => Number(right.year === year) - Number(left.year === year)).slice(0, 5);
    },
    tvmaze: async (title, year) => {
      const answer = await readJson(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(title)}`, {}, fetcher);
      const shows = list(answer).map(entry => entry?.show).filter(show => text(show?.name));
      const same = shows.filter(show => show.name.toLowerCase() === title.toLowerCase());
      const pool = same.length ? same : shows.slice(0, 1);
      const show = (year && pool.find(value => yearOf(value.premiered) === year)) || pool[0];
      return show ? {
        title: show.name, year: yearOf(show.premiered),
        providerIds: { tvmazeId: `${show.id}`, imdbId: text(show.externals?.imdb), tvdbId: show.externals?.thetvdb ? `${show.externals.thetvdb}` : undefined },
      } : null;
    },
    anilist: async title => {
      const answer = await readJson('https://graphql.anilist.co', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: ANIME, variables: { search: title } }),
      }, fetcher);
      const media = answer?.data?.Media;
      const names = [media?.title?.english, media?.title?.romaji, media?.title?.native, ...list(media?.synonyms)].map(text).filter(Boolean);
      // The library stores AniList's own ID, so compare that one.
      return names.length ? { title: names[0], aliases: names.slice(1), year: Number(media.startDate?.year) || undefined, providerIds: { malId: `anilist:${media.id}` } } : null;
    },
  };
}
