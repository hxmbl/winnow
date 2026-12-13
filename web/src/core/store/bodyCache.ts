/**
 * Resident HTML bodies, bounded by bytes and evicted least-recently-used first.
 *
 * A message count is a poor proxy for memory: one newsletter with a table layout can
 * weigh more than a hundred plain replies. The cache therefore accounts for the
 * strings it holds and keeps the total under a budget. `get` marks an entry recent, so
 * the messages the reader keeps revisiting survive while old prefetches fall out.
 *
 * The size is an estimate: JavaScript strings are UTF-16 here, so a code unit costs
 * two bytes. That is the storage the engine actually holds for ASCII and the common
 * Latin range, and it errs high for astral characters rather than under-counting.
 */

/** 16 MiB of HTML, roughly a few hundred ordinary messages or a handful of huge ones. */
export const DEFAULT_BODY_CACHE_BUDGET_BYTES = 16 * 1024 * 1024;

/** JavaScript strings are UTF-16; count the backing store rather than UTF-8 bytes. */
export const BODY_BYTES_PER_CHAR = 2;

export type BodyCacheStats = {
  entries: number;
  bytes: number;
  budgetBytes: number;
  /** Entries evicted since this cache was created, for tests and diagnostics. */
  evictions: number;
};

export type BodyCacheOptions = {
  budgetBytes?: number;
  /** Called for each entry dropped by the budget, so callers can release side state. */
  onEvict?: (id: number) => void;
};

function sizeOf(html: string): number {
  return html.length * BODY_BYTES_PER_CHAR;
}

export class BodyCache extends Map<number, string> {
  readonly budgetBytes: number;
  private bytes = 0;
  private evictions = 0;
  private readonly onEvict: ((id: number) => void) | undefined;

  constructor(
    entries: Iterable<readonly [number, string]> = [],
    options: BodyCacheOptions = {},
  ) {
    super();
    this.budgetBytes = Math.max(1, Math.floor(options.budgetBytes ?? DEFAULT_BODY_CACHE_BUDGET_BYTES));
    this.onEvict = options.onEvict;
    for (const [id, html] of entries) this.set(id, html);
  }

  /** Reading a body makes it the most recent, which is what keeps it resident. */
  override get(id: number): string | undefined {
    const html = super.get(id);
    if (html !== undefined) {
      super.delete(id);
      super.set(id, html);
    }
    return html;
  }

  override set(id: number, html: string): this {
    const previous = super.get(id);
    if (previous !== undefined) {
      this.bytes -= sizeOf(previous);
      super.delete(id);
    }
    super.set(id, html);
    this.bytes += sizeOf(html);
    this.evict();
    return this;
  }

  override delete(id: number): boolean {
    const html = super.get(id);
    if (html === undefined) return false;
    this.bytes -= sizeOf(html);
    return super.delete(id);
  }

  override clear(): void {
    super.clear();
    this.bytes = 0;
  }

  stats(): BodyCacheStats {
    return {
      entries: this.size,
      bytes: this.bytes,
      budgetBytes: this.budgetBytes,
      evictions: this.evictions,
    };
  }

  /**
   * Drop the oldest entries until the cache fits. The newest entry is always kept,
   * even if it alone is over budget: the reader asked for that message, and showing
   * blank HTML to stay under a soft cap would be worse than one oversized body.
   */
  private evict(): void {
    while (this.bytes > this.budgetBytes && this.size > 1) {
      const oldest = super.keys().next().value as number | undefined;
      if (oldest === undefined) return;
      const html = super.get(oldest);
      super.delete(oldest);
      if (html !== undefined) this.bytes -= sizeOf(html);
      this.evictions += 1;
      this.onEvict?.(oldest);
    }
  }
}
