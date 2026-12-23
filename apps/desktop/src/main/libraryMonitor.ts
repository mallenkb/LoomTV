import fs from 'node:fs';
import path from 'node:path';
import { isSubtitleFileName, isVideoFileName } from './fileClassification.ts';
import { PARTIAL_EXTENSIONS, STABLE_CHECK_MS } from './fileRename/fileSettling.ts';

const MAX_WATCHES = 24;
const MAX_PENDING = 256;
const HEALTH_MS = 60_000;
const RETRY_MS = 30_000;
const DEBOUNCE_MS = 3_000;
const markers = new Set([...PARTIAL_EXTENSIONS, '.aria2']);

type Root = {
  folder: string;
  identity?: string | null;
  stamp?: number;
  watcher?: fs.FSWatcher;
  retryWatchAt: number;
  revision: number;
  due: number;
  probeAt: number;
  probing: boolean;
  pending: Map<string, { stamp: string; since: number } | null>;
};

/**
 * Native events are hints. A scan is the only writer. Probe missing and
 * replaced mounts even when the original watcher never emits a close event.
 * The regular scheduled scan remains the fallback for silent network mounts.
 */
export function createLibraryMonitor(
  scan: (changedRoots: string[], sweep: boolean) => Promise<boolean>,
  defer: () => boolean = () => false,
) {
  const roots = new Map<string, Root>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watching = 0;
  let probes = 0;
  const ready = new Map<Root, number>();
  let dispatchAt = 0;
  let scanning = false;
  let stopped = false;
  let sweepAt = Infinity;
  let resumeAt = 0;

  function active(root: Root) {
    return roots.get(root.folder) === root;
  }

  function close(root: Root) {
    const watcher = root.watcher;
    if (!watcher) return;
    root.watcher = undefined;
    watching--;
    watcher.close();
  }

  function mark(root: Root, name?: string) {
    if (!active(root)) return;
    let file: string | undefined;
    if (name) {
      // Some platforms deliver a directory move as one event. Unknown
      // directory names need a rescan, but transient side files do not.
      if (name.split(path.sep).some((part) => part.startsWith('.'))) return;
      const ext = path.extname(name).toLowerCase();
      const base = markers.has(ext) ? name.slice(0, -ext.length) : name;
      if (isVideoFileName(base) || isSubtitleFileName(base)) {
        file = path.resolve(root.folder, base);
        const relative = path.relative(root.folder, file);
        if (!relative || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return;
      } else if (markers.has(ext) || /\.(db|ini|tmp|log|torrent|nzb)$/i.test(name)) return;
    }
    ready.delete(root);
    root.revision++;
    if (file && (root.pending.has(file) || root.pending.size < MAX_PENDING)) {
      root.pending.set(file, null);
    }
    // A burst too large to track individually, or a directory-only event,
    // gets a full quiet interval before we trust a root-level scan.
    root.due = Date.now() + (file && root.pending.has(file) ? DEBOUNCE_MS : STABLE_CHECK_MS);
    schedule();
  }

  function attach(root: Root) {
    if (root.watcher || watching >= MAX_WATCHES || Date.now() < root.retryWatchAt) return;
    try {
      // Recursive watches on Linux allocate one descriptor per subdirectory.
      const recursive = process.platform === 'darwin' || process.platform === 'win32';
      const watcher = fs.watch(root.folder, { persistent: false, recursive }, (_event, name) => {
        if (root.watcher === watcher) mark(root, name || undefined);
      });
      root.watcher = watcher;
      watching++;
      const ended = () => {
        if (root.watcher !== watcher) return;
        close(root);
        root.retryWatchAt = Date.now() + HEALTH_MS;
        root.probeAt = Date.now();
        schedule();
      };
      watcher.on('error', ended);
      watcher.on('close', ended);
    } catch {
      root.retryWatchAt = Date.now() + HEALTH_MS;
    }
  }

  async function checkRoot(root: Root) {
    root.probeAt = Date.now() + HEALTH_MS;
    const stat = await fs.promises.stat(root.folder);
    if (!stat.isDirectory()) throw new Error('Library root unavailable');
    await fs.promises.access(root.folder, fs.constants.R_OK);
    if (!active(root)) return;
    const identity = stat.dev + '/' + stat.ino;
    if (root.identity !== undefined && root.identity !== identity) {
      close(root);
      root.pending.clear();
      root.retryWatchAt = 0;
      mark(root);
    } else if (root.stamp !== undefined && root.stamp !== stat.mtimeMs && !root.due) {
      mark(root);
    }
    root.identity = identity;
    root.stamp = stat.mtimeMs;
    attach(root);
  }

  async function settle(root: Root, revision: number) {
    let wait = 0;
    const partials = new Map<string, Set<string>>();
    for (const [file, previous] of root.pending) {
      if (!active(root) || root.revision !== revision) return false;
      const parent = path.dirname(file);
      let incomplete = partials.get(parent);
      if (!incomplete) {
        incomplete = new Set<string>();
        const names = await fs.promises.readdir(parent).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return [];
        });
        for (const name of names) {
          const ext = path.extname(name).toLowerCase();
          if (markers.has(ext)) incomplete.add(name.slice(0, -ext.length));
        }
        partials.set(parent, incomplete);
      }
      const stat = await fs.promises.lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (!active(root) || revision !== root.revision) return false;
      // A standalone .part file is invisible to the scanner. Only defer
      // the root if its final filename also exists during the download.
      if (!stat || !stat.isFile()) continue;
      if (incomplete.has(path.basename(file))) {
        root.pending.set(file, null);
        wait = STABLE_CHECK_MS;
        continue;
      }
      const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('/');
      const since = previous?.stamp === stamp ? previous.since : Date.now();
      root.pending.set(file, { stamp, since });
      wait = Math.max(wait, stat.size ? since + STABLE_CHECK_MS - Date.now() : STABLE_CHECK_MS);
    }
    if (!active(root) || root.revision !== revision) return false;
    if (wait > 0) root.due = Date.now() + wait;
    return !wait;
  }

  function schedule() {
    clearTimeout(timer);
    let next = scanning ? Infinity : Math.min(sweepAt, ready.size ? dispatchAt : Infinity);
    if (probes < 2) {
      for (const root of roots.values()) {
        if (!root.probing) next = Math.min(next, root.probeAt, root.due || Infinity);
      }
    }
    if (!Number.isFinite(next)) return;
    timer = setTimeout(tick, Math.max(100, Math.max(next, resumeAt) - Date.now()));
    timer.unref();
  }

  function tick() {
    const now = Date.now();
    if (defer()) {
      // Keep filesystem events queued without probing disks during playback.
      resumeAt = now + RETRY_MS;
      schedule();
      return;
    }
    // A periodic sweep must respect the same settling time as native events.
    if (now >= sweepAt && [...roots.values()].some(root => root.due)) {
      sweepAt = now + RETRY_MS;
    }
    if (!scanning && (now >= sweepAt || (ready.size && now >= dispatchAt))) {
      void dispatch(now >= sweepAt);
    }
    for (const root of roots.values()) {
      if (probes >= 2) break;
      if (root.probing || (root.probeAt > now && (!root.due || root.due > now))) continue;
      root.probing = true;
      probes++;
      void inspect(root).finally(() => {
        root.probing = false;
        probes--;
        schedule();
      });
    }
    schedule();
  }

  async function inspect(root: Root) {
    try {
      await checkRoot(root);
      if (!active(root) || !root.due || root.due > Date.now()) return;
      const revision = root.revision;
      if (!(await settle(root, revision)) || !active(root) || revision !== root.revision) return;
      if (!ready.size) dispatchAt = Date.now() + 500;
      ready.set(root, revision);
      root.due = 0;
    } catch {
      close(root);
      ready.delete(root);
      root.identity = null;
      root.due = 0;
      root.probeAt = Date.now() + HEALTH_MS;
    }
  }

  async function dispatch(sweep: boolean) {
    const batch = [...ready.entries()];
    ready.clear();
    scanning = true;
    if (sweep) sweepAt = Infinity;
    let accepted = false;
    try {
      accepted = await scan(sweep ? [...roots.keys()] : batch.map(([root]) => root.folder), sweep);
    } catch {
      // A busy or changed catalog is retried without dropping newer events.
    } finally {
      if (sweep && !accepted && roots.size) sweepAt = Date.now() + RETRY_MS;
      for (const [root, revision] of batch) {
        if (!active(root) || revision !== root.revision || !root.identity) continue;
        if (accepted) root.pending.clear();
        root.due = accepted ? 0 : Date.now() + RETRY_MS;
      }
      scanning = false;
      schedule();
    }
  }

  function update(folders: readonly string[], enabled: boolean) {
    const wanted = new Set(enabled && !stopped ? folders.filter((folder) => path.isAbsolute(folder)) : []);
    if (!wanted.size) sweepAt = Infinity;
    for (const [folder, root] of roots)
      if (!wanted.has(folder)) {
        close(root);
        ready.delete(root);
        roots.delete(folder);
      }
    for (const folder of wanted)
      if (!roots.has(folder)) {
        roots.set(folder, {
          folder,
          retryWatchAt: 0,
          revision: 0,
          due: 0,
          probeAt: Date.now() + DEBOUNCE_MS,
          probing: false,
          pending: new Map(),
        });
      }
    schedule();
  }

  return {
    update,
    requestSweep() {
      if (!roots.size || Number.isFinite(sweepAt)) return;
      sweepAt = Date.now() + DEBOUNCE_MS;
      schedule();
    },
    stop() {
      stopped = true;
      update([], false);
    },
  };
}
