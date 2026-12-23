import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import * as ts from 'typescript';
import type { LibraryData } from '../src/main/appContracts.ts';
import type { MediaItem } from '../src/main/metadata/types.ts';

const compiled = ts.transpileModule(readFileSync(new URL('../src/main/contentPolicy.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

test('indexed paths keep episode and subtitle scope and check current grants', () => {
  const first = '/library/show/first.mkv';
  const second = '/library/show/second.mkv';
  const firstSubtitle = '/library/show/first.srt';
  const secondSubtitle = '/library/show/second.srt';
  const subtitle = (filePath: string) => ({ url: `/subtitle?path=${encodeURIComponent(filePath)}` });
  const show = {
    id: 'show',
    filePath: '/library/show',
    episodeFiles: [
      { season: 1, episode: 1, filePath: first, subtitles: [subtitle(firstSubtitle)] },
      { season: 1, episode: 2, filePath: second, subtitles: [subtitle(secondSubtitle)] },
    ],
    subtitles: [subtitle(firstSubtitle), subtitle(secondSubtitle)],
  } as MediaItem;
  let allowedPath = first;
  let grantReads = 0;
  const dependencies: Record<string, unknown> = {
    'node:path': path,
    './profileService.ts': { ProfileError: Error },
    './database.ts': {
      getProfile: () => ({ type: 'standard' }),
      getProfileRestrictionState: () => ({ configured: false, restrictions: { allowedFolders: ['/library/show'] } }),
      createProfileCanonicalVideoAccess(profileId: string, onlyMediaId: string) {
        grantReads++;
        assert.equal(profileId, 'viewer');
        assert.equal(onlyMediaId, show.id);
        return (id: string, locator?: string) => id === onlyMediaId && (locator === undefined || locator === allowedPath);
      },
    },
  };
  const policy = {} as typeof import('../src/main/contentPolicy.ts');
  runInNewContext(compiled, {
    exports: policy,
    URL,
    require: (id: string) => { assert.ok(id in dependencies, `Unexpected import ${id}`); return dependencies[id]; },
  });

  const library: LibraryData = { movies: [], tvShows: [show], animeShows: [], libraryFolders: ['/library'], scanCache: {} };
  const access = (filePath: string) => policy.assertProfileCanAccessPath(library, 'viewer', filePath);
  const accessSubtitle = (media: string, sidecar: string) => policy.assertSubtitleCanAccessMediaPath(library, 'viewer', media, sidecar);
  access('/library/show/./first.mkv');
  access(firstSubtitle);
  accessSubtitle(first, firstSubtitle);
  assert.throws(() => access(second));
  assert.throws(() => access(secondSubtitle));
  assert.throws(() => access('/library/show/unknown.mkv'));
  assert.throws(() => accessSubtitle(first, secondSubtitle));

  const before = grantReads;
  const check = policy.createProgressPathCheck(library, 'viewer');
  assert.equal(check('/library/show/./first.mkv'), true);
  assert.equal(check(firstSubtitle), true);
  assert.equal(check(second), false);
  assert.equal(check(secondSubtitle), false);
  assert.equal(check('/library/show/unknown.mkv'), false);
  assert.equal(grantReads, before + 1);

  allowedPath = second;
  const next = policy.createProgressPathCheck(library, 'viewer');
  assert.equal(next(first), false);
  assert.equal(next(second), true);
  assert.equal(grantReads, before + 2);
  assert.throws(() => access(first));
  assert.throws(() => access(firstSubtitle));
  accessSubtitle(second, secondSubtitle);
  assert.throws(() => policy.assertProfileCanAccessPath({ ...library, tvShows: [] }, 'viewer', second));
});
