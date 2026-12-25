import { prepareFile } from './stremio-file.mjs';
// Discover and Stremio add-ons. One command per run, see the switch at the end.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  JobError, digest, folder, isMain, isOffline, mapLimit, readJson, request, requireId, runJob, seal, stremioAdapter, unseal, writeWhole,
} from './live-lib.mjs';
import * as catalogs from './discover-catalogs.mjs';

const { card, fromMeta, secure, text } = catalogs;
const BUILT_IN = { 'com.linvo.cinemeta': 'Cinemeta', 'org.stremio.opensubtitlesv3': 'OpenSubtitles' };
const TYPES = ['movie', 'tv', 'anime'];
const SECTIONS = ['trending', 'popular', 'top_rated', 'new'];

const list = value => Array.isArray(value) ? value : [];

// Installed add-ons. The record holds the reviewed manifest and its address, so
// it is encrypted whenever that address can hold a password.

const recordFile = (dir, id) => join(folder(dir, 'addons'), requireId(id));

function manifestUrl(value) {
  let link = String(value || '').trim();
  if (/^stremio:\/\//i.test(link)) link = `https://${link.slice(10)}`;
  if (/^http:\/\//i.test(link)) throw new JobError('This add-on link uses HTTP. LoomTV only installs add-ons served over HTTPS.');
  if (!/^https:\/\//i.test(link)) throw new JobError('Paste an add-on manifest link that starts with https:// or stremio://.');
  let url;
  try { url = new URL(link); } catch { throw new JobError('This is not a valid add-on link. Paste the full manifest URL.'); }
  if (url.username || url.password || url.hash) throw new JobError('Use a manifest link without user information or a fragment.');
  if (!url.pathname.endsWith('/manifest.json')) throw new JobError('This link is not an add-on manifest. Manifest links end in /manifest.json.');
  return url.href;
}

async function options(deps) {
  const fetchImpl = (url, init) => request(url, init, { timeoutMs: 30_000, maxBytes: 4 * 1024 * 1024, maxRedirects: 0, retries: 0 }, deps);
  return { fetchImpl, timeoutMs: 30_000, maxItems: 1000, maxResponseBytes: 4 * 1024 * 1024, isAddonConfigured: () => true };
}

function configured(url) {
  const at = new URL(url);
  return at.pathname !== '/manifest.json' || Boolean(at.search);
}

function save(input, addon, record) {
  const file = recordFile(input.dir, addon.id);
  if (addon.private) seal(file, record, input.key);
  else writeWhole(file, JSON.stringify(record));
}

function summary(url, record, warnings) {
  const manifest = record.manifest;
  const at = new URL(url);
  return {
    manifest: manifest.id, name: text(manifest.name, 150), version: manifest.version, about: text(manifest.description, 600),
    origin: at.origin, private: configured(url), warnings: list(warnings).map(entry => text(entry, 300)),
    resources: manifest.resources.map(entry => entry.name), types: [...manifest.types], catalogs: manifest.catalogs.length,
    configurable: manifest.behaviorHints.configurable === true || manifest.behaviorHints.configurationRequired === true,
    setup: manifest.behaviorHints.configurationRequired === true, sources: true, torrents: manifest.peerToPeerDeclared,
  };
}

// Reads and checks a manifest without turning the add-on on.
async function review(input, deps) {
  const url = manifestUrl(input.url);
  const adapter = await stremioAdapter();
  const registry = adapter.createStremioAddonRegistry(await options(deps));
  let record;
  try {
    record = await registry.reviewManifestUrl(url);
  } catch (error) {
    if (isOffline(error)) throw new JobError('No internet connection. Connect and try again.');
    if (['INVALID_MANIFEST', 'INVALID_JSON', 'INVALID_RESPONSE'].includes(error?.code)) throw new JobError('This link did not return a valid add-on manifest.');
    throw new JobError('LoomTV could not read this add-on. Check the link and try again.');
  }
  if (BUILT_IN[record.addonId]) throw new JobError(`${BUILT_IN[record.addonId]} is built into LoomTV and does not need to be installed.`);
  return { url, approval: digest(JSON.stringify(record.manifest)), ...summary(url, record, record.reviewWarnings) };
}

async function openAddon(input, addon, deps) {
  const adapter = await stremioAdapter();
  const url = manifestUrl(addon.url);
  // Never rely on a profile flag alone when deciding to write cleartext.
  addon = { ...addon, private: addon.private || configured(url) };
  const file = recordFile(input.dir, addon.id);
  const stored = addon.private ? unseal(file, input.key) : readJson(file, null);
  const settings = await options(deps);
  if (input.do !== 'install' && stored?.manifestUrl === url) {
    try { return adapter.StremioAddonRegistry.fromPersistedState({ stateVersion: 1, addons: [stored] }, settings); } catch { /* read it again */ }
  }
  const registry = adapter.createStremioAddonRegistry(settings);
  const reviewed = await registry.reviewManifestUrl(url);
  if (input.approval && input.approval !== digest(JSON.stringify(reviewed.manifest))) {
    throw new JobError('The add-on changed. Open its manifest and review it again.');
  }
  registry.approve(reviewed.addonId, { confirmed: true, reviewToken: reviewed.reviewToken });
  save(input, addon, registry.toJSON().addons[0]);
  return registry;
}
const only = registry => registry.toJSON().addons[0];

function supports(manifest, resource, type, id) {
  const entry = manifest.resources.find(value => value.name === resource);
  if (!entry) return false;
  const types = entry.types?.length ? entry.types : manifest.types;
  const prefixes = entry.idPrefixes?.length ? entry.idPrefixes : manifest.idPrefixes;
  return types.includes(type) && (!prefixes?.length || prefixes.some(prefix => id.startsWith(prefix)));
}

const kindOf = type => type === 'series' ? 'tv' : type;
function fromItem(item) {
  return card({
    id: text(item.id, 512), imdb: /^tt\d+$/.test(item.id) ? item.id : '', type: kindOf(item.type), title: text(item.title, 300),
    year: /(19|20)\d{2}/.exec(`${item.releaseInfo || ''} ${item.released || ''}`)?.[0] || '', runtime: text(item.runtime, 40),
    rating: Number(item.rating) > 0 && Number(item.rating) <= 10 ? Number(item.rating) : 0, poster: secure(item.posterUrl),
    backdrop: secure(item.backgroundUrl), logo: secure(item.logoUrl), about: text(item.description),
    genres: list(item.genres).map(genre => text(genre, 80)), cast: list(item.cast).map(person => text(person.name, 80)).slice(0, 12),
  });
}

async function addonCatalogs(input, deps) {
  const manifest = only(await openAddon(input, input.addon, deps)).manifest;
  return { catalogs: manifest.catalogs.map(entry => {
    const extra = name => list(entry.extra).find(value => value.name === name);
    return {
      id: entry.id, type: entry.type, name: text(entry.name, 120) || entry.id,
      search: Boolean(extra('search')), needs: list(entry.extra).filter(value => value.isRequired).map(value => value.name),
      genres: list(extra('genre')?.options).map(value => text(value, 80)).slice(0, 200), skip: Boolean(extra('skip')),
    };
  }) };
}

async function addonCatalog(input, deps) {
  const registry = await openAddon(input, input.addon, deps);
  const record = only(registry);
  const entry = record.manifest.catalogs.find(value => value.type === input.type && value.id === input.catalog);
  if (!entry) throw new JobError('This catalog is no longer available.');
  const declares = name => list(entry.extra).some(value => value.name === name);
  const query = text(input.query, 200), genre = text(input.genre, 80), offset = Number(input.offset) || 0;
  const extra = {
    ...(query && declares('search') ? { search: query } : {}), ...(genre && declares('genre') ? { genre } : {}),
    ...(offset > 0 && declares('skip') ? { skip: String(offset) } : {}),
  };
  if (offset > 0 && !declares('skip')) return { items: [], more: false };
  const reply = await registry.fetchCatalog(record.addonId, { type: entry.type, catalogId: entry.id, extra });
  let items = reply.items.map(fromItem);
  const count = items.length;
  if (query && !declares('search')) {
    const words = query.toLowerCase();
    items = items.filter(item => `${item.title} ${item.about} ${item.genres.join(' ')}`.toLowerCase().includes(words));
  }
  if (genre && !declares('genre')) items = items.filter(item => item.genres.some(value => value.toLowerCase() === genre.toLowerCase()));
  if (input.year) items = items.filter(item => item.year === String(input.year));
  return { items, more: declares('skip') && count > 0 && offset + count < 1000, next: offset + count };
}

// Season and episode pairs keep their numbers. Anything else takes the next
// free number in its season.
export function numberEpisodes(videos) {
  const used = new Set();
  const placed = [];
  const loose = [];
  for (const video of videos) {
    const season = Number.isInteger(video.season) && video.season >= 0 ? video.season : 1;
    const key = `${season}:${video.episode}`;
    if (Number.isInteger(video.episode) && video.episode > 0 && !used.has(key)) { used.add(key); placed.push({ ...video, season }); }
    else loose.push({ ...video, season });
  }
  for (const video of loose) {
    let episode = 1;
    while (used.has(`${video.season}:${episode}`)) episode += 1;
    used.add(`${video.season}:${episode}`);
    placed.push({ ...video, episode });
  }
  // Specials come last, as in the title page.
  return placed.sort((a, b) => (a.season || 1e6) - (b.season || 1e6) || a.episode - b.episode);
}

const episode = video => ({
  id: text(video.id, 512), season: video.season, episode: video.episode, title: text(video.title || video.name, 200),
  about: text(video.overview || video.description, 600), art: secure(video.thumbnailUrl || video.thumbnail),
  aired: /^\d{4}-\d{2}-\d{2}/.exec(video.released || video.firstAired || '')?.[0] || '',
});

async function detail(input, deps) {
  const credential = text(input.tmdb, 600);
  let item = card(input.item);
  let episodes = [];
  const fill = other => {
    for (const [name, value] of Object.entries(other)) {
      if (name === 'id' || name === 'type') continue;
      const fuller = name === 'about' && value && value.length > (item.about || '').length;
      if (fuller || (Array.isArray(value) ? value.length && !item[name]?.length : value && !item[name])) item[name] = value;
    }
  };
  if (input.addon) {
    // The add-on that listed the title goes first, then the others, then Cinemeta.
    for (const addon of [input.addon, ...list(input.others)]) {
      try {
        const registry = await openAddon(input, addon, deps);
        const record = only(registry);
        const type = item.type === 'tv' ? 'series' : item.type;
        if (!supports(record.manifest, 'meta', type, item.id)) continue;
        const meta = (await registry.fetchMeta(record.addonId, { type, id: item.id })).item;
        fill(fromItem(meta));
        if (meta.videos?.length) episodes = numberEpisodes(meta.videos).map(episode);
        break;
      } catch { /* the next source may know this title */ }
    }
  } else if (credential) {
    const found = item.type === 'anime' ? await catalogs.tmdbMatch(item, credential, deps).catch(() => null)
      : /^\d+$/.test(item.id) ? await catalogs.tmdbDetail(item.type, item.id, credential, deps).catch(() => null) : null;
    if (found) {
      if (item.type !== 'anime') item = { ...item, genres: found.genres.length ? found.genres : item.genres };
      item.kind = found.type;
      fill(found);
    }
  }
  const imdb = item.imdb || (/^tt\d+$/.test(item.id) ? item.id : '');
  if (imdb) {
    const type = item.type === 'movie' || item.kind === 'movie' ? 'movie' : 'tv';
    const meta = await catalogs.cinemetaMeta(type, imdb, deps).catch(() => null);
    if (meta) {
      fill(fromMeta({ ...meta, id: imdb }, type));
      if (!episodes.length && type === 'tv') episodes = numberEpisodes(list(meta.videos).filter(video => video?.id)
        .map(video => ({ ...video, episode: video.episode ?? video.number }))).map(episode);
    }
    item.imdb = imdb;
  }
  delete item.kind;
  return { item, episodes: episodes.slice(0, 3000) };
}

// Sources

export function resolution(stream) {
  for (const value of [stream.name || '', stream.description || '']) {
    const size = /(?:^|\D)\d{3,5}\s*[x×]\s*(4320|2160|1440|1080|720|480|360)(?:\D|$)/i.exec(value)
      || /(?:^|[^a-z0-9])(4320|2160|1440|1080|720|480|360)(?:p(?:\d{2,3})?)?(?:$|[^a-z0-9])/i.exec(value);
    if (size) return size[1];
    if (/(?:^|[^a-z0-9])8k(?:$|[^a-z0-9])/i.test(value)) return '4320';
    if (/(?:^|[^a-z0-9])(?:4k|uhd)(?:$|[^a-z0-9])/i.test(value)) return '2160';
    if (/(?:^|[^a-z0-9])sd(?:$|[^a-z0-9])/i.test(value)) return 'sd';
  }
  return 'unknown';
}

const SERVICE = '(?:RD|AD|PM|TB|DL|OC|ED)';
function describe(stream, addon) {
  const label = `${stream.name || ''}\n${stream.description || ''}`;
  const direct = stream.sourceKind === 'https-media' || stream.sourceKind === 'hls';
  const blocked = stream.sourceKind === 'unsupported' || (stream.requestHeadersRequired && !stream.requestHeaders);
  const rank = blocked ? 6 : new RegExp(`\\[${SERVICE}\\s+download\\]`, 'i').test(label) ? 4
    : direct && new RegExp(`\\[${SERVICE}\\+\\]`, 'i').test(label) ? 0 : direct ? 1 : 5;
  const size = /(\d+(?:[.,]\d+)?)\s*(TB|GB|GiB|MB|MiB)\b/i.exec(label);
  const unit = { t: 1048576, g: 1024, m: 1 }[size?.[2][0].toLowerCase()] || 0;
  return {
    name: text(stream.name, 200) || 'Source', about: String(stream.description || '').split('\n').map(line => text(line, 200)).filter(Boolean).slice(0, 4),
    ...(stream.torrent ? { hash: stream.torrent.infoHash, file: (stream.torrent.fileIdx ?? -1) + 1 } : {}),
    kind: blocked ? 'blocked' : stream.torrent ? 'service' : direct ? 'play' : stream.sourceKind === 'youtube' ? 'web' : stream.sourceKind === 'external' ? 'web' : 'blocked',
    url: blocked ? '' : stream.url || stream.externalUrl || (stream.ytId ? `https://www.youtube.com/watch?v=${stream.ytId}` : ''),
    host: stream.externalUrl ? new URL(stream.externalUrl).hostname : stream.ytId ? 'www.youtube.com' : '',
    headers: Object.entries(stream.requestHeaders || {}).map(([name, value]) => `${name}: ${value}`),
    reason: blocked ? text(stream.reason, 200) || 'This source needs request headers that LoomTV does not allow.' : '',
    quality: resolution(stream), rank, size: size ? Math.round(Number(size[1].replace(',', '.')) * unit) : 0,
    print: digest(JSON.stringify([addon.manifest || addon.id, stream.name || '', stream.description || ''])).slice(0, 16),
  };
}

const waitUntil = (task, time) => Promise.race([task, new Promise(done => { setTimeout(done, time, null).unref?.(); })]);

// Quick add-ons are shown first. The ones still working are named in waiting,
// and the app asks for them again.
async function sources(input, deps) {
  const type = input.type === 'tv' ? 'series' : input.type;
  const id = text(input.video, 512);
  const settled = new Map();
  const work = mapLimit(list(input.addons), 4, async addon => {
    try {
      const registry = await openAddon(input, addon, deps);
      const record = only(registry);
      if (!supports(record.manifest, 'stream', type, id)) { settled.set(addon.id, { id: addon.id, state: 'skip', sources: [] }); return; }
      const reply = await registry.fetchStreams(record.addonId, { type, videoId: id });
      const streams = reply.sources.filter(stream => stream.sourceKind !== 'peer-to-peer' &&
        (stream.sourceKind !== 'torrent' || (input.localService && stream.torrent)));
      settled.set(addon.id, { id: addon.id, state: 'ready', sources: streams.map(stream => describe(stream, addon)) });
    } catch (error) {
      settled.set(addon.id, { id: addon.id, state: 'error', offline: isOffline(error), sources: [] });
    }
  });
  await waitUntil(work, deps.wait ?? (input.patient ? 32_000 : 4_000));
  return {
    groups: list(input.addons).map(addon => settled.get(addon.id)).filter(Boolean),
    waiting: list(input.addons).filter(addon => !settled.has(addon.id)).map(addon => addon.id),
  };
}

function filters(input) {
  return {
    type: TYPES.includes(input.type) ? input.type : 'movie', section: SECTIONS.includes(input.section) ? input.section : 'trending',
    query: text(input.query, 200), genres: list(input.genres).map(value => text(value, 80)).filter(Boolean).slice(0, 20),
    year: /^(19|20)\d{2}$/.test(input.year || '') ? input.year : '', provider: /^[\d,]+$/.test(input.provider || '') ? input.provider : '',
    region: text(input.region, 3) || 'US',
  };
}

export async function handle(input, deps = {}) {
  const credential = text(input.tmdb, 600);
  try {
    switch (input.do) {
      case 'browse': return { items: await catalogs.browse(filters(input), credential, deps) };
      case 'options': {
        const { type, region } = filters(input);
        const [genres, providers] = await Promise.all([
          catalogs.genres(type, credential, deps).catch(() => []),
          credential && type !== 'anime' ? catalogs.tmdbProviders(type, region, credential, deps).catch(() => null) : [],
        ]);
        return { genres, providers: providers || [], failed: providers === null };
      }
      case 'detail': return await detail(input, deps);
      case 'review': return await review(input, deps);
      case 'install': { await openAddon(input, input.addon, deps); return { ok: true }; }
      case 'catalogs': return await addonCatalogs(input, deps);
      case 'catalog': return await addonCatalog(input, deps);
      case 'sources': return await sources(input, deps);
      case 'forget': rmSync(recordFile(input.dir, input.id), { force: true }); return { ok: true };
      default: throw new JobError('Something went wrong. Try again.');
    }
  } catch (error) {
    if (error instanceof JobError) throw error;
    if (isOffline(error)) return { error: 'offline' };
    throw new JobError(input.do === 'catalog' || input.do === 'catalogs' ? 'This add-on did not respond. Try again shortly.'
      : 'Titles could not be loaded right now. Please try again shortly.');
  }
}

// Blood uses one request structure and a small set of display fields. Keep
// private manifest URLs and stream headers out of the returned profile data.
export async function desktopJob(input, deps = {}) {
  const { cmd, kind, id, url } = input;
  if (cmd === 'service') return prepareFile(input, deps.service);
  const type = kind === 'series' && cmd !== 'catalog' ? 'tv' : kind;
  // Public add-ons installed before profile IDs were added still work.
  const addon = url && cmd !== 'review' ? { id: id || digest(url).slice(0, 24), url, private: configured(url) } : undefined;
  const item = { type, id: input.title_id, title: input.title, imdb: input.imdb || undefined };
  const result = await handle({
    ...input, localService: process.platform === 'darwin', do: cmd, type, item, addon, addons: addon ? [addon] : [], patient: true,
    genres: input.genre ? [input.genre] : [],
  }, deps);
  if (result.error) return result;
  if (cmd === 'review') {
    const { origin, name, resources, catalogs, approval, warnings } = result;
    return {
      origin, name, configured: result.private, approval, warning: warnings.join(' '),
      metadata: resources.includes('meta'), streams: resources.includes('stream'), catalogs: catalogs > 0,
    };
  }
  if (cmd === 'catalogs') return { rows: result.catalogs.map(row => ({
    id: row.id, kind: row.type, name: row.name, search: row.search, skip: row.skip, genres: row.genres,
    info: row.needs.length ? `Requires ${row.needs.join(', ')}` : '',
  })) };
  if (cmd === 'catalog' || cmd === 'browse') return {
    next: result.next || 0, more: Boolean(result.more),
    rows: result.items.map(row => ({
      id: String(row.id), imdb: row.imdb, kind: row.type === 'tv' ? 'series' : row.type,
      name: row.title, info: row.about, poster: row.poster, year: String(row.year || ''),
      rating: row.rating ? Number(row.rating).toFixed(1) : '', genres: row.genres,
    })),
  };
  if (cmd === 'detail') return {
    imdb: result.item.imdb || '', info: result.item.about,
    rows: result.episodes.map(row => ({
      id: row.id, name: `S${row.season} E${row.episode}`, info: row.title || row.about,
    })),
  };
  if (cmd === 'sources') {
    const group = result.groups[0];
    if (!group || group.state === 'error') return { error: group?.offline ? 'offline' : 'This provider did not respond. Try again.' };
    const rows = group.sources.filter(row => ['play', 'service'].includes(row.kind) && !row.headers.length)
      .sort((a, b) => a.rank - b.rank || b.size - a.size)
      .map(row => ({ name: row.name, info: row.about.join(' · '), kind: row.quality,
        ...(row.kind === 'service' ? { hash: row.hash, file: row.file } : { url: row.url }) }));
    return { rows };
  }
  return result;
}

if (isMain(import.meta)) await runJob(input => input.cmd ? desktopJob(input) : handle(input));
