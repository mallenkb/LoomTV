type ThumbnailLoader = (file: string, time: string) => Promise<{ url: string }>;
type Listener = (url: string) => void;

/** Only enqueue posters with a mounted, visible subscriber. IPC requests that
 * have started cannot be aborted, so let a remounted card share their result. */
export function createPosterThumbnails(load: ThumbnailLoader, concurrency = 2) {
  type Job = { file: string; time: string; listeners: Set<Listener> };
  const waiting = new Map<string, Job>();
  const active = new Map<string, Job>();

  function pump() {
    for (const [key, job] of waiting) {
      if (active.size >= concurrency) break;
      waiting.delete(key);
      active.set(key, job);
      void extract(key, job);
    }
  }

  async function extract(key: string, job: Job) {
    try {
      const { url } = await load(job.file, job.time);
      for (const listener of job.listeners) listener(url);
    } catch {
      // The existing artwork or placeholder stays visible.
    } finally {
      active.delete(key);
      pump();
    }
  }

  return (file: string, time: string, listener: Listener) => {
    const key = time + '\0' + file;
    const job = active.get(key) ?? waiting.get(key) ?? { file, time, listeners: new Set<Listener>() };
    job.listeners.add(listener);
    if (!active.has(key)) waiting.set(key, job);
    pump();
    return () => {
      job.listeners.delete(listener);
      if (!job.listeners.size && waiting.get(key) === job) waiting.delete(key);
    };
  };
}
