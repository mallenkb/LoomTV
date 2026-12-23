const JPEG_PREFIX = 'data:image/jpeg;base64,';
export const MAX_POSTER_UPLOAD_LENGTH = 125 * 1024;
const ARTWORK_HOSTS = new Set([
  'image.tmdb.org', 'artworks.thetvdb.com', 'images.metahub.space', 'images2.metahub.space',
  'images3.metahub.space', 'm.media-amazon.com', 'ia.media-imdb.com', 'cdn.anilist.co',
  'cdn.myanimelist.net', 'assets.fanart.tv',
]);

/** @param {unknown} value */
export function providerArtworkUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
      || !ARTWORK_HOSTS.has(url.hostname)) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** @param {Record<string, unknown>} item @param {boolean} backdrop */
export function catalogArtworkSources(item, backdrop) {
  const target = backdrop ? 'backdrop' : 'poster';
  const metadata = item.metadata && typeof item.metadata === 'object' ? /** @type {Record<string, unknown>} */ (item.metadata) : {};
  const artwork = item.artwork && typeof item.artwork === 'object' ? /** @type {Record<string, unknown>} */ (item.artwork) : {};
  const candidates = metadata[`${target}Candidates`];
  const ordered = [item[target], metadata[target], artwork[target], backdrop ? artwork.cover : metadata.still,
    ...(Array.isArray(candidates) ? candidates.slice(0, 4) : [])];
  return [...new Set(ordered.map(providerArtworkUrl).filter((source) => source !== null))].slice(0, 4);
}

/** @param {unknown} value @param {boolean} [backdrop] @returns {value is string} */
export function isCatalogPosterUpload(value, backdrop = false) {
  if (typeof value !== 'string' || value.length > MAX_POSTER_UPLOAD_LENGTH || !value.startsWith(JPEG_PREFIX)) return false;
  const encoded = value.slice(JPEG_PREFIX.length);
  const image = Buffer.from(encoded, 'base64');
  if (image.length < 16 || image.toString('base64') !== encoded
    || image.readUInt16BE(0) !== 0xffd8 || image.readUInt16BE(image.length - 2) !== 0xffd9) return false;

  // The client writes an 8-bit baseline JPEG. Check frame dimensions before
  // accepting it and require a scan with image data after the frame.
  let hasFrame = false;
  for (let offset = 2; offset + 4 < image.length;) {
    if (image[offset++] !== 0xff) return false;
    while (image[offset] === 0xff) offset++;
    const marker = image[offset++];
    if (offset + 2 > image.length) return false;
    const size = image.readUInt16BE(offset);
    if (size < 2 || offset + size > image.length - 2) return false;
    if (marker === 0xc0) {
      if (hasFrame || size < 11 || image[offset + 2] !== 8) return false;
      const height = image.readUInt16BE(offset + 3);
      const width = image.readUInt16BE(offset + 5);
      const components = image[offset + 7];
      if (!width || width > (backdrop ? 1440 : 540) || !height || height > 810
        || ![1, 3].includes(components) || size !== 8 + 3 * components) return false;
      hasFrame = true;
    } else if (marker === 0xda) {
      const components = image[offset + 2];
      return hasFrame && [1, 3].includes(components) && size === 6 + 2 * components
        && offset + size < image.length - 2;
    } else if (marker !== 0xc4 && marker !== 0xdb && marker !== 0xdd
      && marker !== 0xfe && !(marker >= 0xe0 && marker <= 0xef)) {
      return false;
    }
    offset += size;
  }
  return false;
}
