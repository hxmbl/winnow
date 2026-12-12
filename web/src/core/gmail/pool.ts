/**
 * Bounded concurrency for Gmail requests.
 *
 * Why a pool and not Gmail's batch endpoint (`/batch/gmail/v1`, multipart/mixed):
 *
 *   - Both work from a browser — the batch endpoint answers CORS preflights for any
 *     origin and returns `Access-Control-Allow-Origin` on the multipart response — and
 *     from the desktop webview. So CORS does not decide it.
 *   - Quota does. Gmail charges every request *inside* a batch separately (20 units per
 *     `messages.get`), and the per-user limit of 6,000 units/minute is the ceiling either
 *     way. A batch saves round trips, which a pool of eight on one HTTP/2 connection
 *     already hides.
 *   - A batch fails per part: a 429 on part 17 of 50 needs its own retry, its own
 *     backoff and its own 401 handling, all of which `GmailClient.request` already does
 *     for a single request. A pool reuses that path unchanged.
 *
 * Two shapes:
 *
 *   - `mapPool` — run a list through a worker, at most `concurrency` at a time, in list
 *     order. The sync engine's message fetch.
 *   - `TaskQueue` — a long-lived queue with two priorities, so a body the user just
 *     opened overtakes the background prefetch instead of waiting behind it.
 */

/**
 * Map `items` through `worker` with at most `concurrency` in flight.
 *
 * Items start in order, so the newest mail (which `messages.list` returns first) is
 * requested first. `onResult` runs as each finishes — not in order — and is awaited
 * before that slot takes its next item, which is what keeps a slow consumer (a cache
 * write) from being outrun. A worker that throws rejects the whole map; callers that
 * want per-item failure accounting catch inside the worker, as `sync.ts` does.
 */
export async function mapPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  onResult?: (result: R, item: T, index: number) => void | Promise<void>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const width = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  let next = 0;

  const lane = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      const item = items[index];
      const result = await worker(item, index);
      results[index] = result;
      if (onResult) await onResult(result, item, index);
    }
  };

  await Promise.all(Array.from({ length: width }, lane));
  return results;
}

export type Priority = "high" | "low";

/** A queue waiting longer than its cap holds; the oldest speculative job is dropped. */
const DEFAULT_QUEUE_CAPACITY = 32;

type Job = { run: () => Promise<void>; cancel: () => void; priority: Priority; tag?: string };

/** What a job dropped by `TaskQueue.clear`, `dropTagged` or overflow rejects with. */
export class TaskCancelled extends Error {
  constructor() {
    super("cancelled");
    this.name = "TaskCancelled";
  }
}

/**
 * What `TaskQueue.push` rejects with when the queue is full and holds nothing
 * speculative it can drop. Callers treat it like a cancellation: the work was never
 * started and can be asked for again later.
 */
export class TaskQueueFull extends Error {
  constructor() {
    super("queue full");
    this.name = "TaskQueueFull";
  }
}

/** Lightweight queue counters, for tests and the Dev Options profiling surface. */
export type TaskQueueStats = {
  active: number;
  pending: number;
  pendingHigh: number;
  pendingLow: number;
  capacity: number;
};

/**
 * A queue with a concurrency cap, a pending-depth cap and two priorities.
 *
 * High-priority work starts before any queued low-priority work, but never preempts
 * a job already running — a request on the wire cannot be taken back, and the cap is
 * the point. The pending cap bounds speculative work: at capacity the oldest tagged
 * (prefetch) job is dropped; with nothing tagged, an opened message may displace the
 * oldest queued low job. A foreground request is never rejected while another open is
 * pending: the oldest open is dropped instead, since the reader has moved on. Only a
 * new speculative request is refused at capacity. Untagged low work is offline storage,
 * which is expensive to lose and cheap to keep, so prefetch goes first. `clear` drops
 * queued work (a sign-out, a demo switch) and leaves running jobs to finish.
 */
export class TaskQueue {
  private readonly high: Job[] = [];
  private readonly low: Job[] = [];
  private running = 0;
  private readonly capacity: number;

  constructor(
    private readonly concurrency: number,
    maxPending: number = DEFAULT_QUEUE_CAPACITY,
  ) {
    this.capacity = Math.max(1, Math.floor(maxPending) || 1);
  }

  /**
   * Queue `task`; the promise settles with it.
   *
   * `tag` labels reproducible background work (body prefetch) so it can be cancelled
   * as a group and so overflow drops it before offline storage.
   */
  push<T>(task: () => Promise<T>, priority: Priority = "low", tag?: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const job: Job = {
        priority,
        tag,
        run: () => task().then(resolve, reject),
        cancel: () => reject(new TaskCancelled()),
      };
      if (!this.admit(priority)) {
        reject(new TaskQueueFull());
        return;
      }
      // High-priority work is newest-first: the reader has moved on from older opens,
      // and an overflow drops the oldest one from the back.
      if (priority === "high") this.high.unshift(job);
      else this.low.push(job);
      this.pump();
    });
  }

  /** How many jobs are waiting (not running). */
  get pending(): number {
    return this.high.length + this.low.length;
  }

  /** How many jobs are on the wire. */
  get active(): number {
    return this.running;
  }

  /** Queue depth and concurrency, for diagnostics. */
  get stats(): TaskQueueStats {
    return {
      active: this.running,
      pending: this.pending,
      pendingHigh: this.high.length,
      pendingLow: this.low.length,
      capacity: this.capacity,
    };
  }

  /** Drop everything not yet started; each dropped job rejects with `TaskCancelled`. */
  clear(): void {
    const dropped = [...this.high, ...this.low];
    this.high.length = 0;
    this.low.length = 0;
    for (const job of dropped) job.cancel();
  }

  /**
   * Drop queued jobs whose tag starts with `prefix`; running jobs are untouched.
   * Returns the tags that were dropped, so callers can release anything keyed by them.
   */
  dropTagged(prefix: string): string[] {
    const dropped: string[] = [];
    for (const list of [this.high, this.low]) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const job = list[i]!;
        if (job.tag?.startsWith(prefix)) {
          list.splice(i, 1);
          job.cancel();
          dropped.push(job.tag);
        }
      }
    }
    return dropped;
  }

  /**
   * Move a queued job to the front of the high queue and give it `nextTag` (or clear
   * its tag). Used both to turn queued prefetch into an opened-message request, so a
   * window swap cannot cancel it, and to bring a reopened message back in front of
   * opens that came after it. Returns false when the job is already running or gone;
   * a running request is never reordered or cancelled.
   */
  promote(tag: string, nextTag?: string): boolean {
    const lowAt = this.low.findIndex((job) => job.tag === tag);
    if (lowAt >= 0) {
      const [job] = this.low.splice(lowAt, 1);
      job!.tag = nextTag;
      job!.priority = "high";
      this.high.unshift(job!);
      return true;
    }
    const highAt = this.high.findIndex((job) => job.tag === tag);
    if (highAt < 0) return false;
    const [job] = this.high.splice(highAt, 1);
    job!.tag = nextTag;
    this.high.unshift(job!);
    return true;
  }

  /** Make room for one more queued job, dropping speculative work first. */
  private admit(priority: Priority): boolean {
    if (this.pending < this.capacity) return true;
    const tagged = this.low.findIndex((job) => job.tag !== undefined);
    if (tagged >= 0) {
      const [dropped] = this.low.splice(tagged, 1);
      dropped!.cancel();
      return true;
    }
    // Nothing speculative to drop. An opened message may still displace offline work;
    // a new speculative job may not, or a prefetch burst would starve storage.
    if (priority === "low") return false;
    if (this.low.length > 0) {
      const [dropped] = this.low.splice(0, 1);
      dropped!.cancel();
      return true;
    }
    // The queue is all opened messages. The newest open is the one the reader is looking
    // at, so the oldest — at the back — is the safe thing to drop; a foreground request
    // is never rejected while a slot is over capacity.
    if (this.high.length > 0) {
      const dropped = this.high.pop();
      dropped!.cancel();
      return true;
    }
    return false;
  }

  private pump(): void {
    while (this.running < this.concurrency) {
      const job = this.high.shift() ?? this.low.shift();
      if (!job) return;
      this.running += 1;
      void job.run().finally(() => {
        this.running -= 1;
        this.pump();
      });
    }
  }
}
