// Run after updating Electron's desktop artwork. Commit the resulting masks so
// packaging Blood needs no JavaScript render or SVG dependencies.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const desktop = join(import.meta.dirname, '../../desktop');
const require = createRequire(join(desktop, 'package.json'));
const sharp = require('sharp');
const lucide = require('lucide-react');
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const source = readFileSync(join(desktop, 'src/components/Sidebar.tsx'), 'utf8');

const vectors = {
  house: 'HomeSmileIcon', 'house-fill': 'HomeSmileSolidIcon',
  anime: 'AnimeIcon', 'anime-fill': 'AnimeSolidIcon',
  movie: 'FilmNavIcon', 'movie-fill': 'FilmNavSolidExactIcon',
  series: 'TVNavIcon', 'series-fill': 'TVNavSolidIcon',
  discover: 'DiscoverIcon', 'discover-fill': 'DiscoverActiveIcon',
  settings: 'SettingsNavExactIcon', 'settings-fill': 'SettingsNavSolidExactIcon',
};
const names = [...Object.keys(vectors),
  'search', 'x', 'arrow-left', 'sliders-horizontal', 'chevron-down', 'list-filter', 'arrow-down-up',
  'folder-plus', 'plus', 'chevron-left', 'chevron-right', 'ellipsis', 'bookmark', 'bookmark-fill',
  'bookmark-fill-black', 'funnel', 'folders', 'clapperboard', 'clapperboard-black', 'play', 'play-black',
  'eye', 'eye-fill', 'circle-help', 'star', 'tv', 'photos', 'folder', 'refresh-cw', 'grip-vertical',
  'check', 'film', 'history', 'list', 'download', 'server', 'radio', 'user-round', 'smile', 'television-placeholder', 'folder-plus-black', 'radio-fill',
  'pause', 'volume-2', 'volume-x', 'captions', 'maximize', 'rotate-ccw', 'rotate-cw', 'skip-back', 'skip-forward', 'minimize', 'list-ordered', 'layout-grid', 'chevron-up', 'subtitles', 'play-outline', 'pause-fill', 'scan-search', 'scan-search-black',
  'library', 'key-round', 'puzzle', 'users', 'wifi', 'palette', 'info', 'corner-down-left', 'arrow-up', 'arrow-down',
  'star-black', 'undo-2', 'skip-forward-black', 'scan-line',
  'file-text', 'image', 'panels-top-left', 'type', 'folder-open',
];

// Keep the toolbar and menu textures at twice their usual layout size. A
// 48px texture painted at 16px samples only the middle of each 3px span.
const compact = new Set(['refresh-cw', 'file-text', 'image', 'panels-top-left', 'type',
  'folder-open', 'x', 'tv', 'clapperboard', 'scan-search', 'scan-search-black']);
const medium = new Set(['arrow-left', 'ellipsis', 'volume-2', 'volume-x', 'rotate-ccw',
  'rotate-cw', 'subtitles', 'maximize', 'minimize', 'sliders-horizontal', 'list-ordered', 'layout-grid']);
const sides = names.map(name => compact.has(name) ? 32 : medium.has(name) ? 40 : 48);

function svg(name) {
  if (name === 'television-placeholder') {
    const tile = readFileSync(join(desktop, 'src/components/TelevisionPlaceholder.tsx'), 'utf8');
    return tile.match(/<svg\b[\s\S]*?<\/svg>/)[0].replace('className={className}', '');
  }
  if (vectors[name]) {
    // These icon components return static paths. Never evaluate imported JSX.
    const start = source.indexOf('function ' + vectors[name] + '(');
    const body = source.slice(start, source.indexOf('\n}', start));
    const svg = body.match(/<svg\b[\s\S]*?<\/svg>/)?.[0];
    if (!svg || start < 0) throw new Error('Missing desktop icon ' + name);
    return svg.replace('className={className}', '')
      .replace("{solid ? 'nonzero' : 'evenodd'}", '"evenodd"')
      .replace(/(?:stroke|fill|clip)[A-Z]\w*/g, attr => attr.replace(/[A-Z]/g, c => '-' + c.toLowerCase()))
      .replaceAll('currentColor', '#fff');
  }
  const key = (name === 'photos' ? 'image' : name).replace(/-black$/, '').replace(/-(fill|outline)$/, '')
    .replace(/(^|-)([a-z0-9])/g, (_, prefix, letter) => letter.toUpperCase());
  const fill = (name.includes('-fill') && name !== 'radio-fill') || ['star', 'star-black', 'skip-forward-black', 'play', 'play-black', 'clapperboard-black'].includes(name);
  if (!lucide[key]) throw new Error('Missing Lucide icon ' + key);
  const transport = ['play-outline', 'pause', 'volume-2', 'volume-x', 'rotate-ccw', 'rotate-cw',
    'subtitles', 'maximize', 'minimize', 'sliders-horizontal'];
  const strokeWidth = transport.includes(name) ? 1.8 : 2;
  return renderToStaticMarkup(createElement(lucide[key], { color: 'white', strokeWidth, fill: fill ? 'white' : 'none' }));
}

// One printable byte describes up to 31 transparent or opaque pixels, or one
// antialiased edge sample. Four bits of coverage per edge at 2x nominal size.
async function mask(name, index) {
  const side = sides[index];
  const scaled = sharp(Buffer.from(svg(name)), { density: 216 }).resize(side, side);
  // Preserve the grey screen and frame in the single-channel atlas.
  const pixels = name === 'television-placeholder'
    ? await scaled.flatten({ background: '#000' }).extractChannel('blue').linear(0.8).raw().toBuffer()
    : await scaled.ensureAlpha().extractChannel('alpha').raw().toBuffer();
  // The TV stores luminance in the alpha mask. Convert its grey levels
  // to linear coverage before the GPU blends the mask over the dark tile.
  const alpha = name === 'television-placeholder'
    ? pixels.map(a => Math.round(15 * Math.pow((a / 255 + 0.055) / 1.055, 2.4)))
    : pixels.map(a => Math.round(a / 17));
  if (alpha.length !== side * side || !alpha.some(Boolean)) throw new Error('Empty icon ' + name);
  let runs = '';
  for (let i = 0; i < alpha.length;) {
    const value = alpha[i++];
    if (value === 0 || value === 15) {
      let n = 1;
      while (n < 31 && alpha[i] === value) { n++; i++; }
      runs += String.fromCharCode((value === 0 ? 39 : 70) + n);
    } else runs += String.fromCharCode(101 + value);
  }
  return runs;
}

const masks = await Promise.all(names.map(mask));
const notice = readFileSync(join(require.resolve('lucide-react'), '../../../LICENSE'), 'utf8')
  .trim().split('\n').map(line => '// ' + line.trimEnd()).join('\n').replace(/^\/\/ $/gm, '//');
const output = [
  'namespace loom', '', '// Generated by scripts/icons.mjs from Sidebar.tsx, TelevisionPlaceholder.tsx and Lucide.', notice, '',
  'const ICON_COUNT: u64 = ' + names.length,
  'fn glyph_index(name: str) -> u64 {', '    match name {',
  ...names.map((name, i) => '        "' + name + '" => ' + i),
  '        _ => ICON_COUNT', '    }', '}', '',
  'fn glyph_side(index: u64) -> u64 {', '    match index {',
  ...sides.flatMap((v, i) => v === 48 ? [] : ['        ' + i + ' => ' + v]),
  '        _ => 48', '    }', '}', '',
  'fn glyph_mask(index: u64) -> str {', '    match index {',
  ...masks.map((run, i) => '        ' + i + ' => r#"' + run + '"#'),
  '        _ => ""', '    }', '}', '',
];
writeFileSync(join(import.meta.dirname, '../src/icon_masks.blood'), output.join('\n'));
