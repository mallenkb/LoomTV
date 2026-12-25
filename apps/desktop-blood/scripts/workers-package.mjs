// Stage background jobs beside the server. They share Electron's own modules
// where possible, so both desktop apps follow the same rules.
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const app = process.argv[2];
if (!app) throw new Error('Pass the staging app path.');
const target = join(app, 'Contents/Resources/Server/workers');
mkdirSync(target, { recursive: true });
cpSync(join(import.meta.dirname, 'workers'), target, {
  recursive: true, filter: path => !path.endsWith('.test.mjs'),
});

// Paths below apps/desktop/src. Relative .ts imports are rewritten to .mjs, and every
// import must also be listed here. Only modules without Electron or npm imports fit.
export const shared = [
  'main/subtitleLanguage.ts',
  'lib/openSubtitlesV3.ts',
];
const source = resolve(import.meta.dirname, '../../desktop/src');
for (const path of shared) {
  const code = stripTypeScriptTypes(readFileSync(join(source, path), 'utf8'))
    .replace(/(from\s*|import\s*\(?\s*)(['"])(\.{1,2}\/[^'"]+?)(?:\.ts)?\2/g, '$1$2$3.mjs$2');
  const out = join(target, 'electron', path.replace(/\.ts$/, '.mjs'));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, code);
}
