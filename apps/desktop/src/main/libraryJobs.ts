// Exclusive jobs share a cancellation boundary. A pause only parks work
// between folders, never midway through a journaled filesystem transfer.
export class LibraryJobs {
  private active = new Map<string, AbortController>();
  private waiters = new Set<() => void>();
  paused = false;

  get names() {
    return [...this.active.keys()];
  }
  get busy() {
    return this.active.size > 0;
  }

  pause() {
    this.paused = true;
  }
  resume() {
    this.paused = false;
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }
  cancel() {
    for (const job of this.active.values()) job.abort();
    this.resume();
  }

  async checkpoint(signal: AbortSignal) {
    signal.throwIfAborted();
    while (this.paused) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.waiters.delete(wake);
          signal.removeEventListener('abort', wake);
          resolve();
        };
        signal.addEventListener('abort', wake, { once: true });
        this.waiters.add(wake);
      });
      signal.throwIfAborted();
    }
  }

  async run<T>(name: string, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.busy || this.paused) throw new Error('Finish or resume the current library task first.');
    const controller = new AbortController();
    this.active.set(name, controller);
    try {
      return await task(controller.signal);
    } finally {
      this.active.delete(name);
    }
  }
}
