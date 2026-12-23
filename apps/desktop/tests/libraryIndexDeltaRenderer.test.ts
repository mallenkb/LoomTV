import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import * as ts from 'typescript';
import type { useLibrary } from '../src/contexts/LibraryContext.tsx';
import type { LibraryCard, LibraryIndexDelta, LibraryIndexPayload, LibraryIndexUpdate } from '../src/shared/desktopProtocol.ts';
import { createLibraryMutationCoordinator } from '../src/contexts/libraryMutationCoordinator.ts';
import { catalogIndex } from '../src/lib/catalogIndex.ts';

type ContextControls = ReturnType<typeof useLibrary>;
type State = ContextControls['state'];
type Action = Parameters<ContextControls['dispatch']>[0];
type FullData = Extract<Action, { type: 'SET_LIBRARY_DATA' }>['payload'];
type DeltaData = Extract<Action, { type: 'SET_LIBRARY_DELTA' }>['payload'];

function card(id: string, title = id): LibraryCard {
  return { id, title, type: 'movie', playbackReferences: [{ progressKey: `file-${id}`, durationSeconds: 120 }] } as LibraryCard;
}

function full(fingerprint: string, revision: number, movies: LibraryCard[]): LibraryIndexPayload {
  return { catalogVersion: 1, fingerprint, revision, movies, tvShows: [], animeShows: [], others: [] };
}

function delta(baseFingerprint: string, fingerprint: string, revision: number): LibraryIndexDelta {
  return {
    catalogVersion: 1, baseFingerprint, fingerprint, revision,
    changes: {
      movies: { length: 3, blocks: [{ offset: 0, cards: [card('b'), card('a', 'Updated A')] }] },
      tvShows: { length: 0, blocks: [] },
      animeShows: { length: 0, blocks: [] },
    },
    libraryFolders: ['/movies'],
    libraryFolderGroups: { movies: ['/movies'], tvShows: [], anime: [], others: [] },
    libraryFolderStatuses: [{ path: '/movies', kind: 'movies', state: 'available', isNetworkLike: false, checkedAt: 1, message: '' }],
  };
}

const source = readFileSync(new URL('../src/contexts/LibraryContext.tsx', import.meta.url), 'utf8');
const compiled = ts.transpileModule(`${source}\nexport { initialState, libraryReducer, libraryDataFromIndex, libraryDataFromDelta };`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;

function mountContext(api: {
  getLibraryIndex?: () => Promise<LibraryIndexPayload>;
  getLibraryIndexIfChanged?: (base: string) => Promise<LibraryIndexUpdate>;
} = {}) {
  let state: State | undefined;
  const actions: Action[] = [];
  const effects: (() => void)[] = [];
  const refs: { current: unknown }[] = [];
  let currentRef = 0;
  const noop = () => undefined;
  let onOrganized: () => void = noop;
  const react = {
    createContext: () => ({ Provider: 'library' }),
    useCallback: (callback: unknown) => callback,
    useEffect: (effect: () => void) => effects.push(effect),
    useLayoutEffect: (effect: () => void) => effect(),
    useReducer: (_reducer: unknown, initial: State) => [state ?? initial, (action: Action) => actions.push(action)],
    useRef: (value: unknown) => {
      const index = currentRef++;
      return refs[index] ??= { current: value };
    },
  };
  const exports = {} as {
    initialState: State;
    libraryReducer: (current: State, action: Action) => State;
    libraryDataFromIndex: (index: LibraryIndexPayload) => FullData;
    libraryDataFromDelta: (current: State, patch: LibraryIndexDelta) => DeltaData | null;
    LibraryProvider: (props: { children: null }) => { value: ContextControls };
  };
  const imports: Record<string, unknown> = {
    react,
    'react/jsx-runtime': { jsx: (_type: unknown, props: unknown) => props },
    '@/lib/queryClient': { queryClient: { removeQueries: noop } },
    '../components/ToastProvider': { useToast: () => ({ showToast: noop }) },
    '@/lib/catalogIndex': { catalogIndex },
    '@/lib/desktopApi': { desktopApi: {
      isRemoteLibraryMode: () => false,
      getLibraryIndex: api.getLibraryIndex,
      onLibraryScanProgress: () => noop,
      onLibraryFilesOrganized(callback: () => void) { onOrganized = callback; return noop; },
    } },
    '@/lib/customArtwork': {},
    '@/lib/progress': {},
    './libraryMutationCoordinator': { createLibraryMutationCoordinator },
    './ProfileContext': { useProfiles: () => ({ activeProfile: { id: 'local', type: 'standard' } }) },
  };
  runInNewContext(compiled, {
    exports, console,
    require(id: string) { assert.ok(id in imports, `Unexpected import ${id}`); return imports[id]; },
    window: { desktopApi: api, setTimeout: noop, setInterval: noop, addEventListener: noop },
    document: { addEventListener: noop },
  });
  return {
    ...exports,
    organized: () => onOrganized(),
    actions,
    mount() {
      currentRef = 0;
      effects.length = 0;
      return exports.LibraryProvider({ children: null }).value;
    },
    runStartup: () => effects.forEach((effect) => effect()),
    commit() {
      state = actions.splice(0).reduce(exports.libraryReducer, state ?? exports.initialState);
      return state;
    },
  };
}

test('the renderer reuses unchanged cards and collections while applying changed blocks and folders', () => {
  const context = mountContext();
  const initial = context.libraryReducer(context.initialState, {
    type: 'SET_LIBRARY_DATA', payload: context.libraryDataFromIndex(full('base', 1, [card('a'), card('b'), card('c')])),
  });
  const patch = delta('base', 'changed', 2);
  const update = context.libraryDataFromDelta(initial, patch);
  assert.ok(update);
  const action: Action = { type: 'SET_LIBRARY_DELTA', baseFingerprint: patch.baseFingerprint, payload: update };
  const changed = context.libraryReducer(initial, action);
  assert.equal(changed.movies[0], initial.movies[1]);
  assert.equal(changed.movies[0].catalogRevision, 1);
  assert.equal(changed.movies[1].title, 'Updated A');
  assert.equal(changed.movies[1].catalogRevision, 2);
  assert.equal(changed.movies[2], initial.movies[2]);
  assert.equal(changed.tvShows, initial.tvShows);
  assert.equal(changed.catalogFingerprint, 'changed');
  assert.deepEqual(changed.libraryFolders, patch.libraryFolders);
  assert.deepEqual(changed.libraryFolderStatuses, patch.libraryFolderStatuses);
  assert.equal(context.libraryReducer(changed, action), changed);
  assert.equal(context.libraryReducer(initial, { ...action, payload: { ...update, catalogRevision: 0 } }), initial);

  const modified = context.libraryReducer(initial, { type: 'SET_MOVIES', payload: [] });
  assert.equal(modified.catalogFingerprint, undefined);
  assert.equal(context.libraryReducer(modified, action), modified);
  assert.equal(context.libraryDataFromDelta(initial, { ...patch, changes: { ...patch.changes, movies: { length: 5, blocks: [] } } }), null);
});

test('an updated catalog uses the new fingerprint on the next refresh', async () => {
  const known: string[] = [];
  let fullReads = 0;
  const context = mountContext({
    async getLibraryIndex() { fullReads += 1; return full('base', 1, [card('a'), card('b'), card('c')]); },
    async getLibraryIndexIfChanged(base) {
      known.push(base);
      if (base === 'base') return delta('base', 'changed', 2);
      return { unchanged: true, fingerprint: base, catalogVersion: 1 };
    },
  });
  context.mount();
  context.runStartup();
  await nextTurn();
  context.commit();
  context.mount();
  context.organized();
  await nextTurn();
  assert.equal(context.commit().catalogFingerprint, 'changed');
  context.mount();
  context.organized();
  await nextTurn();
  assert.deepEqual(known, ['base', 'changed']);
  assert.equal(fullReads, 1);
});

test('an in-flight delta cannot use a base that a newer catalog has superseded before React commits', async () => {
  const responses = [
    full('base', 1, [card('a'), card('b'), card('c')]),
    full('pending', 2, [card('d'), card('b'), card('c')]),
    full('newest', 3, [card('e'), card('b'), card('c')]),
  ];
  let finishDelta!: (value: LibraryIndexDelta) => void;
  const context = mountContext({
    async getLibraryIndex() { const response = responses.shift(); assert.ok(response); return response; },
    getLibraryIndexIfChanged(base) {
      assert.equal(base, 'base');
      return new Promise((resolve) => { finishDelta = resolve; });
    },
  });
  context.mount();
  context.runStartup();
  await nextTurn();
  assert.equal(context.commit().catalogFingerprint, 'base');
  const controls = context.mount();
  context.organized();
  await controls.refreshLibrary();
  finishDelta(delta('base', 'late', 2));
  await nextTurn();
  assert.ok(context.actions.every((action) => action.type !== 'SET_LIBRARY_DELTA'));
  const accepted = context.commit();
  assert.equal(accepted.catalogFingerprint, 'newest');
  assert.equal(accepted.movies[0].id, 'e');
  assert.equal(responses.length, 0);
});
