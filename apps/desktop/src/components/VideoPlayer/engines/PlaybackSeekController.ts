import type { PlaybackCommand, PlaybackSeekOptions } from './PlaybackEngine';

const PREVIEW_INTERVAL_MS = 16;

type SeekCommand = Extract<PlaybackCommand, { type: 'seek' }>;
type PendingSeek = PromiseWithResolvers<void> & { command: SeekCommand; flush: boolean };

/** Send at most one seek at a time and retain only the newest waiting target. */
export default class PlaybackSeekController {
  private pending: PendingSeek | null = null;
  private inFlight: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastDispatchAt = -Infinity;

  constructor(private readonly send: (command: SeekCommand) => Promise<void>) {}

  seek(position: number, { preview = false, seekId }: PlaybackSeekOptions = {}): Promise<void> {
    const command: SeekCommand = {
      type: 'seek',
      position: Math.max(0, Number.isFinite(position) ? position : 0),
    };
    if (preview) command.preview = true;
    else if (seekId !== undefined) command.seekId = seekId;

    const pending = this.pending ??= { ...Promise.withResolvers<void>(), command, flush: false };
    pending.command = command;
    this.schedule();
    return pending.promise;
  }

  flush(): Promise<void> | null {
    const pending = this.pending;
    if (!pending) return this.inFlight;
    pending.flush = true;
    this.schedule();
    return pending.promise;
  }

  reset(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.pending?.resolve();
    this.pending = null;
    this.inFlight = null;
    this.lastDispatchAt = -Infinity;
  }

  private schedule(): void {
    const pending = this.pending;
    if (!pending || this.inFlight) return;
    const delay = pending.command.preview && !pending.flush
      ? PREVIEW_INTERVAL_MS - (performance.now() - this.lastDispatchAt)
      : 0;
    if (delay > 0) {
      this.timer ??= setTimeout(() => {
        this.timer = null;
        void this.dispatch(pending);
      }, delay);
      return;
    }
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    void this.dispatch(pending);
  }

  private async dispatch(pending: PendingSeek): Promise<void> {
    this.pending = null;
    this.inFlight = pending.promise;
    this.lastDispatchAt = performance.now();

    try {
      await this.send(pending.command);
      pending.resolve();
    } catch (error) {
      pending.reject(error);
    } finally {
      if (this.inFlight === pending.promise) {
        this.inFlight = null;
        this.schedule();
      }
    }
  }
}
