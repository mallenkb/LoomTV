import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join, resolve } from 'node:path';

const target = join(process.argv[2], 'Contents/Resources/Server');
const source = resolve(import.meta.dirname, '../../desktop/src/main/skipSegments');
// Share the reference implementation without copying Electron or its database.
for (const name of ['creditCardClassifier', 'movieCreditsDetector', 'fingerprintMatcher']) {
  const code = readFileSync(join(source, name + '.ts'), 'utf8');
  writeFileSync(join(target, name + '.mjs'), stripTypeScriptTypes(code)
    .replace('./creditCardClassifier.ts', './creditCardClassifier.mjs'));
}
for (const file of ['detection.mjs', 'skip-limits.mjs']) {
  copyFileSync(join(import.meta.dirname, file), join(target, file));
}
