/**
 * The long-session memory benchmark: a synthetic mailbox, hundreds of distinct opens,
 * rapid navigation, a huge thread, and an account switch.
 *
 * A measurement, not a correctness test: it is skipped unless `WINNOW_BENCH=1`, so the
 * ordinary `npm test` run never pays for a 25,000-message mailbox. Run it with
 *
 *   npm run bench:memory
 *   WINNOW_BENCH_SIZES=5000 npm run bench:memory
 *
 * The assertions are ceilings on *shape* — the body cache stays inside its byte budget,
 * the queue stays inside its depth cap, a repeated pass over the same messages does not
 * grow — rather than exact footprint numbers, which move with the engine.
 */
import { appendFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { Email, LoadedBody } from "../model/email";
import { BODY_CONCURRENCY, BODY_QUEUE_CAPACITY, PREFETCH_THREAD_MAX } from "./state";
import { WinnowStore, type MailBackend } from "./store";

const enabled = process.env.WINNOW_BENCH === "1";
const sizes = (process.env.WINNOW_BENCH_SIZES ?? "5000,10000,25000")
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value) && value > 0);

const HTML_BYTES = 32 * 1024;
const TEXT_BYTES = 8 * 1024;
const CACHE_BUDGET = 4 * 1024 * 1024;
const OPEN_COUNT = 300;

/**
 * Loose ceiling on heap after the third pass. The 2026-12 baselines (Mac and the first
 * Linux CI run) sit close to 32 MB + 1.1 KB per message; this allows 25% over that.
 * The plateau check catches growth per open; this catches a slow creep in the whole
 * footprint (a fatter `Email`, a second index) that stays flat across passes.
 */
function heapCeiling(size: number): number {
  return 1.25 * (32e6 + 1.1e3 * size);
}

/** Appends a line to the GitHub job summary when the bench runs in Actions. */
function summary(line: string): void {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) appendFileSync(file, `${line}\n`);
}

const mb = (bytes: number): string => `${Math.round(bytes / 1e6)} MB`;

/**
 * A fresh, flat HTML string for each message.
 *
 * Sharing one `filler` through concatenation would let V8 keep a rope over the same
 * backing store, so a response retained after eviction would cost almost nothing and a
 * leak could pass the plateau check. The buffer round-trip materializes a distinct
 * string of the same length.
 */
function htmlFor(gmailId: string): string {
  const html = `<p>${gmailId}</p><p>${"x".repeat(HTML_BYTES)}</p>`;
  return Buffer.from(html, "utf16le").toString("utf16le");
}

const gc = (): void => {
  const collect = (globalThis as { gc?: () => void }).gc;
  collect?.();
  collect?.();
};

function heapBytes(): number {
  gc();
  return process.memoryUsage().heapUsed;
}

/** Messages the shape a metadata-first sync produces: headers and a snippet only. */
function mailbox(count: number, threadOf: (index: number) => string = (index) => `t-${index}`): Email[] {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    gmailId: `g-${index}`,
    threadId: threadOf(index),
    sender: `person${index % 377}@mail.test`,
    mailbox: "inbox" as const,
    receivedAt: 2_000_000_000_000 - index * 60_000,
    subject: `Message ${index}`,
    body: `snippet ${index}`,
    category: "primary" as const,
    starred: false,
    unread: index % 3 === 0,
    attachments: [],
    urgent: false,
    bodyLoaded: false,
  }));
}

function backendFor(emails: readonly Email[]): { backend: MailBackend; loads: string[] } {
  const loads: string[] = [];
  const text = "y".repeat(TEXT_BYTES);
  const loaded = (gmailId: string): LoadedBody => ({
    body: `${text} ${gmailId}`,
    bodyHtml: htmlFor(gmailId),
    attachments: [
      { id: `a-${gmailId}`, partId: "1", filename: "report.pdf", mimeType: "application/pdf", size: 2_000_000, inline: false },
      { id: `b-${gmailId}`, partId: "2", filename: "photo.jpg", mimeType: "image/jpeg", size: 1_000_000, inline: true },
    ],
  });
  const backend: MailBackend = {
    async sync() {
      return { emails: [...emails], failed: 0, truncated: false };
    },
    async toggleStar() {},
    async moveToMailbox() {},
    async setRead() {},
    async deletePermanently() {},
    async sendReply() {},
    async fetchBody(gmailId) {
      loads.push(gmailId);
      return htmlFor(gmailId);
    },
    async fetchAttachment() {
      return { bytes: new Uint8Array(0), filename: "a.bin", mimeType: "application/octet-stream" };
    },
    async loadMessage(gmailId) {
      loads.push(gmailId);
      return loaded(gmailId);
    },
  };
  return { backend, loads };
}

async function settle(store: WinnowStore, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  const busy = (): boolean =>
    store.bodyQueueStats.active + store.bodyQueueStats.pending > 0 ||
    store.pendingBodies.size > 0 ||
    store.bodyApplyTimer !== null;
  while (busy()) {
    if (Date.now() - started > timeoutMs) throw new Error("body queue did not drain");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** A spread of ids across the mailbox, so recency and eviction are both exercised. */
function spread(emails: readonly Email[], count: number): number[] {
  const step = Math.max(1, Math.floor(emails.length / count));
  const ids: number[] = [];
  for (let index = 0; index < emails.length && ids.length < count; index += step) ids.push(emails[index]!.id);
  return ids;
}

describe.skipIf(!enabled)("long session memory bench", () => {
  for (const size of sizes) {
    it(
      `${size.toLocaleString()} messages: hydrate, open ${OPEN_COUNT} distinct, repeat`,
      async () => {
        const emails = mailbox(size);
        const { backend, loads } = backendFor(emails);
        const store = new WinnowStore({ bodyCacheBudgetBytes: CACHE_BUDGET });
        const start = performance.now();

        try {
          await store.connect(backend, { email: "bench@example.com" });
          // Sync itself, before the post-sync unread prefetch and its 400 ms apply
          // debounce: the debounce would otherwise dominate the hydrate number.
          const hydrateMs = Math.round(performance.now() - start);
          await settle(store);
          const afterSync = heapBytes();

          // A metadata sync hydrates headers, not whole bodies: the unread prefetch may
          // already have filled a little of the cache, but nothing unbounded.
          expect(store.getSnapshot().all).toHaveLength(size);
          expect(store.bodyCacheStats.bytes).toBeLessThanOrEqual(CACHE_BUDGET);
          expect(store.bodyQueueStats.pending).toBe(0);

          const ids = spread(emails, OPEN_COUNT);

          // One pass opens each message; each open also starts and then invalidates a
          // prefetch window as the next one arrives, which is the path STRM-823 bounds.
          const pass = async (): Promise<number> => {
            const started = performance.now();
            for (const id of ids) {
              store.select(id);
              await store.loadBody(id);
            }
            await settle(store);
            return performance.now() - started;
          };

          const firstMs = await pass();
          const afterFirstPass = heapBytes();
          const cache = store.bodyCacheStats;
          expect(cache.bytes).toBeLessThanOrEqual(CACHE_BUDGET);
          expect(cache.evictions).toBeGreaterThan(0);
          expect(store.getSnapshot().all.filter((email) => email.bodyHtml !== undefined)).toHaveLength(0);

          // Two more passes over the same messages: bodies settled and plain text
          // resident, so growth here is retention rather than fresh loading. The third
          // pass is the plateau check.
          const secondMs = await pass();
          const afterSecondPass = heapBytes();
          const thirdMs = await pass();
          const afterThirdPass = heapBytes();
          const perOpen = (afterThirdPass - afterSecondPass) / ids.length;
          const openMs = (firstMs + secondMs + thirdMs) / 3 / ids.length;

          console.log(
            `${size.toLocaleString()} messages: hydrate ${hydrateMs}ms, ` +
              `heap ${Math.round(afterSync / 1e6)}MB after sync → ` +
              `${Math.round(afterFirstPass / 1e6)}MB after ${OPEN_COUNT} opens → ` +
              `${Math.round(afterSecondPass / 1e6)}MB after a second → ` +
              `${Math.round(afterThirdPass / 1e6)}MB after a third; ` +
              `body cache ${Math.round(cache.bytes / 1024)}KB/${Math.round(cache.budgetBytes / 1024)}KB ` +
              `(${cache.entries} entries, ${cache.evictions} evictions); ` +
              `${loads.length} body loads; ${openMs.toFixed(1)}ms/open; ` +
              `plateau ${Math.round(perOpen / 1024)}KB/open`,
          );

          if (size === sizes[0]) {
            summary("| Messages | Hydrate | After sync | Pass 1 | Pass 2 | Pass 3 | Ceiling | Per open | Growth per open |");
            summary("| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
          }
          summary(
            `| ${size.toLocaleString()} | ${hydrateMs} ms | ${mb(afterSync)} | ${mb(afterFirstPass)} | ` +
              `${mb(afterSecondPass)} | ${mb(afterThirdPass)} | ${mb(heapCeiling(size))} | ` +
              `${openMs.toFixed(1)} ms | ${Math.round(perOpen / 1024)} KB |`,
          );

          expect(store.bodyCacheStats.bytes).toBeLessThanOrEqual(CACHE_BUDGET);
          // A few hundred bytes of bookkeeping per open is fine; a retained reader or a
          // fresh body copy every time is not.
          expect(perOpen).toBeLessThan(8 * 1024);
          expect(afterThirdPass).toBeLessThan(heapCeiling(size));
        } finally {
          await store.signOut();
        }
        expect(store.bodyCacheStats.entries).toBe(0);
      },
      600_000,
    );
  }

  it(
    "rapid navigation keeps the queue bounded and the cache inside its budget",
    async () => {
      const emails = mailbox(2_000);
      const { backend } = backendFor(emails);
      const store = new WinnowStore({ bodyCacheBudgetBytes: CACHE_BUDGET });
      try {
        await store.connect(backend, { email: "bench@example.com" });
        const ids = spread(emails, 200);

        // Fire every open without waiting: the queue sees the burst the cap exists for.
        for (const id of ids) {
          store.select(id);
          void store.loadBody(id);
        }
        expect(store.bodyQueueStats.pending).toBeLessThanOrEqual(BODY_QUEUE_CAPACITY);
        expect(store.bodyQueueStats.active).toBeLessThanOrEqual(BODY_CONCURRENCY);

        await settle(store);
        expect(store.bodyQueueStats.pending).toBe(0);
        expect(store.bodyCacheStats.bytes).toBeLessThanOrEqual(CACHE_BUDGET);
        console.log(
          `rapid navigation ×${ids.length}: cache ${Math.round(store.bodyCacheStats.bytes / 1024)}KB, ` +
            `${store.bodyCacheStats.evictions} evictions, queue empty`,
        );
      } finally {
        await store.signOut();
      }
    },
    120_000,
  );

  it(
    "a huge conversation prefetches a bounded slice, not the whole thread",
    async () => {
      const emails = mailbox(400, () => "one-thread");
      const { backend, loads } = backendFor(emails);
      const store = new WinnowStore({ bodyCacheBudgetBytes: CACHE_BUDGET });
      try {
        await store.connect(backend, { email: "bench@example.com" });
        await settle(store);
        loads.length = 0; // the post-sync unread prefetch is not the thread window
        await store.loadBody(emails[0]!.id);
        await settle(store);

        // The opened message plus the capped conversation slice; four neighbours at most.
        expect(loads.length).toBeLessThanOrEqual(1 + PREFETCH_THREAD_MAX + 4);
        console.log(`400-message thread: ${loads.length} bodies loaded`);
      } finally {
        await store.signOut();
      }
    },
    120_000,
  );

  it("account switch drops the cache and the queue", async () => {
    const first = mailbox(1_000);
    const second = mailbox(100);
    const one = backendFor(first);
    const two = backendFor(second);
    const store = new WinnowStore({ bodyCacheBudgetBytes: CACHE_BUDGET });
    try {
      await store.connect(one.backend, { email: "one@example.com" });
      for (const id of spread(first, 60)) await store.loadBody(id);
      await settle(store);
      expect(store.bodyCacheStats.entries).toBeGreaterThan(0);

      await store.signOut();
      expect(store.bodyCacheStats).toMatchObject({ entries: 0, bytes: 0 });
      expect(store.bodyQueueStats).toMatchObject({ active: 0, pending: 0 });

      await store.connect(two.backend, { email: "two@example.com" });
      await settle(store);
      expect(store.getSnapshot().all).toHaveLength(second.length);
      expect(store.bodyCacheStats.bytes).toBeLessThanOrEqual(CACHE_BUDGET);
      console.log("account switch: cache and queue reset");
    } finally {
      await store.signOut();
    }
  }, 120_000);
});
