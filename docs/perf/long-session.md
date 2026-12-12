# Long-session memory benchmark

`npm run bench:memory` drives the store through a synthetic mailbox and reports the
retained heap, body-cache bytes, queue depth and per-open latency. It is opt-in: the
ordinary `npm test` run skips the file, so a 25,000-message mailbox never slows a PR.

```sh
cd web
npm run bench:memory                              # 5k, 10k, 25k
WINNOW_BENCH_SIZES=5000 npm run bench:memory      # one size
```

`.github/workflows/memory-bench.yml` runs the same command on a weekly schedule
(Monday 04:17 UTC) and on demand, against the default branch. The job fails when an
assertion below breaks; it does not compare printed numbers between runs, since runner
hardware changes those without changing the shape.

## What it does

- A **metadata-first** mailbox at 5,000 / 10,000 / 25,000 messages: headers and a
  snippet, `bodyLoaded: false`, as a light sync produces.
- **300 distinct opens** spread across the mailbox. Each loaded body is a 32 KiB HTML
  part, an 8 KiB plain-text part and two attachment descriptors, so the HTML budget is
  exercised rather than the count window.
- **Three passes** over the same 300 messages. The third pass is the plateau check:
  bodies are settled and plain text is resident, so a retained reader or a fresh copy
  per open would show up as growth.
- A burst of **200 rapid opens** without waiting, which is what the queue cap exists
  for.
- A **400-message conversation** opened once, which is what the per-thread prefetch cap
  exists for.
- An **account switch**: sign out, check the cache and queue are gone, connect another
  mailbox.

The cache is deliberately small (4 MiB) so eviction happens within the run. The
production default is 16 MiB.

## What it asserts

- body-cache bytes stay inside the byte budget; evictions happen;
- `state.all` never carries `bodyHtml` (the side-cache invariant);
- queue pending never exceeds `BODY_QUEUE_CAPACITY`, active never exceeds
  `BODY_CONCURRENCY`;
- a huge thread loads only the opened message, at most `PREFETCH_THREAD_MAX` of its
  conversation and a few list neighbours;
- the third pass over the same messages grows by less than 8 KiB per open;
- sign-out and account switch clear the cache and the queue.

These are shape checks, not exact thresholds: they catch a retained reader or an
unbounded cache, not a few hundred bytes of engine bookkeeping.

## Baseline (2026-12-12, `STRM-823` + `STRM-822`)

Measured on an Apple-silicon Mac, Node with `--expose-gc`, 300 opens per size, 4 MiB
HTML budget:

| Messages | Hydrate | Heap after sync | After 300 opens | After pass 2 | After pass 3 | Plateau | Per open |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 5,000 | 17–20 ms | 18 MB | 31 MB | 34 MB | 34 MB | 0 KB | 19–20 ms |
| 10,000 | 20–22 ms | 21 MB | 37 MB | 40 MB | 40 MB | 0 KB | 53–57 ms |
| 25,000 | 56–68 ms | 30 MB | 54 MB | 57 MB | 57 MB | 0 KB | 133–164 ms |

Ranges cover repeated runs on the same machine; the heap figures were stable. The body
cache settled at ~4.0 MB (63 entries) with >1,100 evictions at every size: the byte
budget, not the mailbox size, sets the HTML footprint. Rapid navigation left the queue
empty and the cache at 2.3 MB. The 400-message thread loaded 6 bodies: the opened
message plus the capped slice.

**Reading the numbers**

- The 13–24 MB between sync and 300 opens is plain text and attachment descriptors for
  the messages opened, which `state.all` keeps for search and classification. It is a
  one-time cost per distinct message and the third pass is flat.
- Per-open latency scales with mailbox size: ~19 ms at 5k, ~55 ms at 10k, ~150 ms at
  25k. Most of that is the list/analysis pass each state change triggers, not the body
  request itself. Worth a separate look if 25k-message accounts feel slow to navigate.
- These are store-level numbers, not the app's process footprint. Use
  `npm run footprint` on the real build for the WebKit side; this benchmark is about
  retained JS objects and cache bounds.
