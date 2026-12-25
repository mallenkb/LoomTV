// Renames and tidies library files. One JSON request on stdin, one JSON answer on stdout.
// Modes: recover, plan, apply, undo, subtitles, cleanup-plan, cleanup-apply, cleanup-restore.
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { applyCleanup, cleanupHistory, cleanupStore, planCleanup, presentClutter, rememberedSubtitles, subtitleTools, systemClutter } from './organize-cleanup.mjs';
import { applyEntries, pendingDeliveries, recover, renameHistory, undoBatch } from './organize-moves.mjs';
import { confirmMatches, planLibrary, presentEntry } from './organize-plan.mjs';
import { within } from './electron/main/fileRename/importInventory.mjs';
import { freeSources } from './organize-sources.mjs';
import { openStore, OrganizeError } from './organize-store.mjs';
import { bareVideos } from './organize-subtitles.mjs';

let ffmpeg = null;
// A batch of moves is one synchronous step, so this never runs in the middle of one. The
// next job sends the app any new paths this one could not.
process.on('SIGTERM', () => { ffmpeg?.stop(); process.exit(0); });

async function read() {
  const parts = [];
  for await (const part of process.stdin) parts.push(part);
  const request = JSON.parse(Buffer.concat(parts).toString());
  if (typeof request.state !== 'string' || !isAbsolute(request.state) || !Array.isArray(request.roots)) throw new Error('Bad request.');
  return { files: [], titles: [], ids: [], seen: 0, ...request };
}

// Library folders with links resolved. A disconnected folder is left out.
function openRoots(paths) {
  const roots = new Set();
  for (const path of paths) {
    try {
      const root = realpathSync(path);
      if (statSync(root).isDirectory() && resolve(root) === root && root !== '/') roots.add(root);
    } catch { /* Not connected. */ }
  }
  return [...roots];
}

const modes = {
  recover: () => ({}),

  plan: async ({ db, request, roots }) => {
    let planned = planLibrary(db, request, roots);
    let unchecked = 0;
    if (request.check && !request.automatic && process.env.BLOOD_OFFLINE !== '1' && planned.items.length) {
      unchecked = await confirmMatches(db, planned, roots, freeSources(), { budget: request.budget ?? 20_000 });
      planned = planLibrary(db, request, roots);
    }
    const answer = { waiting: planned.waiting, retry: planned.retry, unchecked, skipped: planned.skipped };
    if (!request.automatic) return { ...answer, entries: planned.entries.map(presentEntry) };
    // Only matches the sources agree on are renamed without asking.
    const chosen = planned.entries.filter(entry => entry.verification?.status === 'confirmed');
    if (unchecked || !chosen.length) return { ...answer, left: planned.entries.length - chosen.length, renamed: 0 };
    const made = applyEntries(db, { entries: chosen, roots, keep: planned.shared, automatic: true });
    return { ...answer, left: planned.entries.length - chosen.length, renamed: made.renamed, moved_folders: made.folders };
  },

  apply: ({ db, request, roots }) => {
    // The plan is made again from the disk, so approving the same preview twice does nothing.
    const planned = planLibrary(db, { ...request, automatic: false }, roots);
    const wanted = new Set(request.ids);
    const entries = planned.entries.filter(entry => wanted.has(entry.id));
    const stale = wanted.size - entries.length;
    if (stale) throw new OrganizeError(`${stale} of the approved ${stale === 1 ? 'changes has' : 'changes have'} changed since the preview. Review the renames again.`);
    if (!entries.length) return { renamed: 0, moved_folders: 0 };
    const made = applyEntries(db, { entries, roots, keep: planned.shared });
    return { renamed: made.renamed, moved_folders: made.folders };
  },

  undo: ({ db, request, roots }) => undoBatch(db, { batch: request.batch, roots }),

  subtitles: async ({ db, request, roots }) => {
    ffmpeg = subtitleTools(request.ffmpeg || join(import.meta.dirname, '../../ffmpeg/mac'), request.budget);
    if (!ffmpeg) return { bare: [], left: 0 };
    return bareVideos(db, request.files, roots, { probe: ffmpeg.tools.probe, stopped: ffmpeg.tools.shouldStop, fresh: request.fresh });
  },

  'cleanup-plan': async ({ request, roots, clutter }) => {
    ffmpeg = subtitleTools(request.ffmpeg || join(import.meta.dirname, '../../ffmpeg/mac'), request.budget);
    const { candidates, stuck } = await findClutter(request, roots, clutter, request.automatic ? null : ffmpeg?.tools);
    if (request.automatic) return applyCleanup(clutter, candidates, candidates.filter(systemClutter).map(item => item.id));
    // Subtitles that were not reached are checked in the next review.
    return { clutter: candidates.map(presentClutter), stuck, partial: ffmpeg?.stopped() ?? true };
  },

  'cleanup-apply': async ({ request, roots, clutter }) => {
    const { candidates } = await findClutter(request, roots, clutter, rememberedSubtitles);
    return applyCleanup(clutter, candidates, request.ids);
  },

  'cleanup-restore': ({ request, clutter, roots }) => {
    if (!clutter.history().some(batch => batch.id === request.batch && batch.items.every(item =>
      roots.some(root => within(item.from, root))))) throw new OrganizeError('Open the original library folders to restore that cleanup.');
    try {
      const { restored, skipped } = clutter.restore(request.batch, Date.now(), Number.isInteger(request.item) ? request.item : undefined);
      return { restored, missing: skipped.length };
    } catch { throw new OrganizeError('That cleanup could not be found.'); }
  },
};

const findClutter = (request, roots, clutter, tools) => planCleanup(clutter, { roots, state: request.state, tools });

async function answer() {
  const request = await read();
  const run = modes[request.mode];
  if (!run) throw new Error('Unknown mode.');
  let db;
  try {
    db = openStore(request.state);
  } catch (error) {
    return { error: error.message };
  }
  const result = {};
  const roots = openRoots(request.roots);
  try {
    const clutter = cleanupStore(db, request.state, roots);
    try { recover(db); } catch (error) { result.blocked = said(error, 'An interrupted rename could not be put back. Reopen LoomTV to try again.'); }
    clutter.recoverInterrupted();
    try {
      if (result.blocked && request.mode !== 'recover') throw new OrganizeError(result.blocked);
      Object.assign(result, await run({ db, request, roots, clutter }));
    } catch (error) { result.error = said(error, 'LoomTV could not organize these files. Nothing was renamed.'); }
    result.today = today();
    result.deliveries = pendingDeliveries(db, request.seen);
    result.history = renameHistory(db, roots);
    result.cleanups = cleanupHistory(clutter, roots);
  } finally { db.close(); }
  return result;
}

const today = (now = new Date()) => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

const said = (error, fallback) => error instanceof OrganizeError ? error.message : fallback;

// Electron's stores warn on the console. Nothing about the library may reach a log.
console.warn = console.error = console.info = console.log = () => {};
const text = JSON.stringify(await answer());
process.stdout.write(text, () => process.exit(0));
