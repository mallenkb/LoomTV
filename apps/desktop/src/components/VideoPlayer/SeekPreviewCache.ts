import { desktopApi } from '@/lib/desktopApi';

const INTERVAL = 2;
const MAX_ENTRIES = 12;
const MAX_DECODED_BYTES = 8 * 1024 * 1024;

type Preview = { frame: number; url: string; image: HTMLImageElement; bytes: number };

// One extraction at a time, with only the latest target and its neighbours
// queued. Let the active frame finish so fast dragging cannot starve previews.
export default class SeekPreviewCache {
  private entries = new Map<number, Preview>();
  private decodedBytes = 0;
  private failed = new Set<number>();
  private attempted = new Set<number>();
  private target: number | null = null;
  private active: AbortController | null = null;
  private disposed = false;

  constructor(
    private filePath: string,
    private duration: number,
    private changed: () => void,
  ) {}

  request(seconds: number): void {
    const target = Math.floor(Math.max(0, Math.min(this.duration - 0.1, seconds)) / INTERVAL) * INTERVAL;
    if (target === this.target || !Number.isFinite(target)) return;
    this.attempted.clear();
    this.target = target;
    const cached = this.entries.get(this.target);
    if (cached) {
      this.entries.delete(this.target);
      this.entries.set(this.target, cached);
    }
    this.pump();
  }

  nearest(seconds: number): Preview | null {
    let nearest: Preview | null = null;
    for (const entry of this.entries.values()) {
      if (!nearest || Math.abs(entry.frame - seconds) < Math.abs(nearest.frame - seconds)) nearest = entry;
    }
    return nearest && Math.abs(nearest.frame - seconds) <= INTERVAL * 2 ? nearest : null;
  }

  private pump(): void {
    if (this.disposed || this.active || this.target === null) return;
    // Size speculative work from the target bitmap. A large target may
    // leave space for one neighbour, or none. Never evict it for a prefetch.
    const target = this.entries.get(this.target);
    const capacity = target ? Math.floor(MAX_DECODED_BYTES / target.bytes) : 3;
    const candidates = [this.target];
    if (capacity > 1 && this.target + INTERVAL < this.duration) candidates.push(this.target + INTERVAL);
    if (capacity > candidates.length && this.target >= INTERVAL) candidates.push(this.target - INTERVAL);
    const frame = candidates.find(
      (time) => time >= 0 && time < this.duration && !this.entries.has(time) && !this.failed.has(time) && !this.attempted.has(time),
    );
    if (frame === undefined) return;
    this.attempted.add(frame);
    const active = new AbortController();
    this.active = active;
    void this.load(frame, active.signal).finally(() => {
      if (this.active !== active) return;
      this.active = null;
      this.pump();
    });
  }

  private async load(frame: number, signal: AbortSignal): Promise<void> {
    // Released in finally unless it moves into the cache, so a preview that
    // finishes after dispose or fails validation drops its decoded bitmap.
    let pending: HTMLImageElement | null = null;
    try {
      const { url } = await desktopApi.getThumbnail(this.filePath, String(frame), true);
      if (signal.aborted || this.target === null || Math.abs(this.target - frame) > INTERVAL) return;
      // An image request supports the authenticated artwork URLs in every
      // desktop mode, including origins that cannot fetch and read the bytes.
      const image = new Image();
      pending = image;
      image.decoding = 'async';
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(timeout);
          image.onload = null;
          image.onerror = null;
          signal.removeEventListener('abort', cancel);
          if (error) reject(error);
          else resolve();
        };
        const cancel = () => finish(new Error('Preview closed.'));
        const timeout = setTimeout(() => finish(new Error('Preview timed out.')), 10_000);
        signal.addEventListener('abort', cancel, { once: true });
        image.onload = () => {
          const bytes = image.naturalWidth * image.naturalHeight * 4;
          if (!bytes || bytes > MAX_DECODED_BYTES) {
            finish(new Error('Invalid preview dimensions.'));
            return;
          }
          void image.decode().then(() => finish(), () => finish());
        };
        image.onerror = () => finish(new Error('Preview unavailable.'));
        image.src = url;
      });
      if (signal.aborted || this.target === null || Math.abs(this.target - frame) > INTERVAL) return;
      const bytes = image.naturalWidth * image.naturalHeight * 4;
      const target = this.entries.get(this.target);
      if (target && target.bytes + bytes > MAX_DECODED_BYTES) return;
      this.entries.set(frame, { frame, url, image, bytes });
      this.decodedBytes += bytes;
      pending = null;
      for (const [key, entry] of this.entries) {
        if (this.entries.size <= MAX_ENTRIES && this.decodedBytes <= MAX_DECODED_BYTES) break;
        if (key === this.target) continue;
        this.decodedBytes -= entry.bytes;
        entry.image.removeAttribute('src');
        this.entries.delete(key);
      }
      this.changed();
    } catch {
      if (!signal.aborted) {
        if (this.failed.size === 0) console.warn('[player] Seek thumbnail unavailable; retaining the timestamp preview.');
        this.failed.add(frame);
        const oldest = this.failed.values().next().value;
        if (this.failed.size > MAX_ENTRIES && oldest !== undefined) this.failed.delete(oldest);
      }
    } finally {
      pending?.removeAttribute('src');
    }
  }

  suspend(): void {
    this.target = null;
    this.attempted.clear();
    this.active?.abort();
    this.active = null;
  }

  trim(): void {
    this.suspend();
    for (const entry of this.entries.values()) entry.image.removeAttribute('src');
    this.entries.clear();
    this.decodedBytes = 0;
    this.failed.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.trim();
  }
}
