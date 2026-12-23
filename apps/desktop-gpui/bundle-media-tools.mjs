import { cp, copyFile } from 'node:fs/promises';
import path from 'node:path';

export async function bundleMediaTools(root, resources, binaries, run) {
  const pdf = path.join(binaries, 'loom-pdf');
  await run('xcrun', [
    'clang',
    '-fobjc-arc',
    '-O2',
    path.join(root, 'apps/desktop-gpui/native/pdf-page.m'),
    '-framework',
    'Foundation',
    '-framework',
    'CoreGraphics',
    '-framework',
    'ImageIO',
    '-o',
    pdf,
  ]);
  await run('codesign', ['--force', '--sign', '-', '--timestamp=none', pdf]);
  const licenses = path.join(resources, 'licenses');
  await cp(path.join(root, 'apps/desktop/resources/licenses'), licenses, { recursive: true });
  await Promise.all(['LICENSE', 'THIRD_PARTY_NOTICES.md'].map(name =>
    copyFile(path.join(root, name), path.join(licenses, name)),
  ));
}
