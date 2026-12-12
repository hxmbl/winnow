# Winnow memory baseline (STRM-825)

Measured 2026-12-12 on the machine from STRM-774:

- iMac20,1 — 3.1 GHz 6-core i5, 8 GB RAM, AMD Radeon Pro 5300 4 GB
- macOS 26.7.3 (25G342)
- Winnow 1.10.2, release build, installed at `/Applications/Winnow.app`
- WebKit 21624.5.1.11.3

The goal is to make "Winnow is using 1.65 GB while idle" measurable and repeatable,
not to guess at it. Run `web/scripts/memory-footprint.mjs` to reproduce the
process-level numbers below.

## Method

`ps` RSS is misleading for a WKWebView app. Idle WebContent regularly shows a
low RSS because its dirty pages have been swapped out; the same process can still
hold 200 MB of physical footprint. Activity Monitor's "Memory" column is closer
to `footprint -p`, so that is the metric used here.

WebKit runs each web view out of process. The app's memory is therefore the
LaunchServices **coalition** — the Tauri host plus WebKit's Networking, GPU, and
WebContent XPC services — not one PID. The script reads the coalition from
`lsappinfo list`, so unrelated WebKit apps cannot be counted by accident. It also
reports the audio and Metal compiler helpers that the app's use of media/GPU
starts.

Two kinds of measurement were taken:

1. **Whole-process samples** of the installed 1.10.2 app, with the real account and
   with a throwaway copy of the app running the seeded demo mailbox. Sampling used
   `web/scripts/memory-footprint.mjs`; category breakdowns and lifetime peaks come
   from `vmmap -summary <webcontent-pid>`.
2. **Web-content counters** from `web/scripts/leaks.mjs`, run against the 1.10.2 web
   bundle in Chromium. That gives JS heap, DOM nodes, documents and listeners after
   repeated open/close cycles, with a forced GC before each sample.

The release WKWebView is not inspectable (`isInspectable` is not exposed by the
shipped app), so there are no WebKit heap snapshots yet — see Follow-ups.

## Results

### Real account, cold launch → idle

| State | Main | GPU | Networking | WebContent | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| ~5 s after launch (initial load/sync) | 35 MB | 12 MB | 135 MB | 321 MB | **503 MB** |
| Settled idle, no message open (10–40 s) | 34 MB | 12–13 MB | 5–6 MB | 131–145 MB | **182–200 MB** |
| Idle after a sync | 44–45 MB | 15–16 MB | 9 MB | 210–213 MB | **279–283 MB** |
| 20 h uptime, one message had been open | 44 MB | 15 MB | 9 MB | 207–213 MB | **275–283 MB** |

Lifetime peaks for the same processes: WebContent **731 MB** (20 h process) and
**582 MB** (fresh process after relaunch); Networking **338 MB**. The highest
coalition total actually sampled during startup was 503 MB, because the per-process
peaks do not necessarily coincide. Coalition totals below sum the Tauri host, GPU,
Networking and WebContent processes; the audio helper (3–4 MB) and Metal compiler
(15 MB) that the app starts are excluded unless noted.

### Real account, WebContent breakdown

At 207 MB footprint (post-sync / long session):

| Category | Dirty |
| --- | ---: |
| WebKit malloc | 124 MB |
| Owned physical footprint (graphics) | 61 MB |
| JS JIT generated code | 7 MB |
| MALLOC_SMALL / TINY / NANO | ~9 MB |
| untagged VM | 2 MB |

At 137 MB footprint (cold idle, no message open), WebKit malloc falls to about
75 MB dirty / 45 MB swapped, and the graphics category is effectively zero.

### Demo mailbox, repeated body loads

The throwaway copy used the seeded 41-message demo inbox with sender pictures off
and no remote images.

| State | Main | GPU | Networking | WebContent | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| Cold idle | 35 MB | 15 MB | 4 MB | 65 MB | **119 MB** |
| After 40 open/close cycles | 35 MB | 18 MB | 4 MB | 100 MB | **157 MB** |
| Idle a few minutes later | 35 MB | 15 MB | 4 MB | 81 MB | **135 MB** |
| After 120 open/close cycles | 35 MB | 21 MB | 4 MB | 115–116 MB | **176 MB** |
| Idle after that | 35 MB | 16 MB | 4 MB | 99–100 MB | **~155 MB** |

The first pass warmed the body cache by ~35 MB. The second and third passes added
no WebContent growth beyond that working set (115–116 MB); each pass then shed back
to ~81–100 MB when idle. GPU memory crept from 15 MB to 21 MB across the three
passes — small, but worth watching.

### Web-content counters (Chromium, 1.10.2 demo)

After 50 open/close cycles and forced GC:

- JS heap: **8.2 MB**
- DOM nodes: **1,454**
- documents: 2
- JS event listeners: 338
- Growth per cycle: 15.4 KB, 4.7 nodes, 0.28 listeners — under the harness's
  "flat" ceilings, i.e. no whole reader or listener set retained.

## What this says

- **The process footprint is WebKit-native, not app JavaScript.** The app's whole JS
  heap is ~8 MB, roughly 4% of a 207 MB WebContent footprint. DOM and listener counts
  are small and flat across repeated opens, so the WebContent growth is in WebKit's
  native allocations (body/document caches, decoded strings, layout) rather than in
  React state or retained listeners.
- **Email images are a large, separable chunk.** The real account showed ~61 MB in
  the graphics category; the demo with sender pictures off showed ~0. That is the
  single clearest lever visible from process memory alone.
- **Networking RSS is mostly not resident pressure.** It reached 338 MB peak and
  ~200 MB RSS while idle after sync, but its footprint was 6 MB. Reporting RSS would
  make this look like a much bigger leak than it is.
- **No unbounded per-open leak at demo scale.** 120 open/close cycles plateaued at a
  ~116 MB working set and shed when idle. The 1.65 GB report is not a simple
  open-a-message leak at this mailbox size; the remaining candidates are a much
  larger real mailbox, image-heavy threads, and long-session accumulation.
- **1.65 GB was not reproduced at idle on 1.10.2.** Cold idle is 182–200 MB and a 20 h
  session sat at 275–283 MB. That is the gap to explain, not the starting point.

## Targets

Derived from the measurements above rather than an arbitrary ceiling:

- **Idle, list only:** keep the coalition at **≤ 220 MB** (measured 182–200 MB).
- **Idle after sync / normal reading, one message open:** **≤ 300 MB** total
  (measured 279–283 MB at 20 h). A +50 MB move is a regression worth investigating.
- **Startup transient:** WebContent peak **≤ 650 MB** (measured 582 MB cold, 731 MB
  on the older process). If startup regularly exceeds this, that is the 1.65 GB path.
- **Repeated opens:** no monotonic growth. A new 40-message pass may warm the cache
  once; a second pass of the same mailbox must stay within ~10 MB of the first.

## Reproduce

```sh
cd web
node scripts/memory-footprint.mjs --samples 12 --interval 5 --peak \
  --out /tmp/winnow-memory.csv

# Web-content counters against the demo build
npm run leaks
```

To profile a second copy without touching the installed app, duplicate
`/Applications/Winnow.app`, change its `CFBundleIdentifier`, ad-hoc sign it
(`codesign --force --deep --sign -`), and launch it after quitting the real app
(Tauri's single-instance plugin keys off the compiled identifier, so two instances
cannot run at once).

The copy is **not** credential-isolated. The Keychain service is the hardcoded
`app.winnow.desktop` (`native/src-tauri/src/secrets.rs`), not the bundle identifier, so
a copy can restore the installed app's account — and signing in from it would replace
the real token. Two cases:

- **Demo runs:** stay signed out, under a separate macOS user with no Winnow
  credentials in its keychain. A fresh copy launches with the seeded demo
  mailbox (the 41-message inbox in the results above); signing in replaces that
  mailbox with the account's mail, and measurements taken afterwards no longer
  reproduce the demo numbers. And if the copy can read a legacy token from the
  shared Keychain service, startup restores that account without any sign-in and
  the run measures account mail instead — the separate user is what prevents
  that, for demo runs exactly as for real-account runs.
- **Real-account runs:** use a separate macOS user (each user has their own login
  keychain) signed into a dedicated test Google account. Do not sign the copy into
  the real mailbox.

The sampler targets the coalition by bundle id, so point it at the copy's identifier:

```sh
cd web
node scripts/memory-footprint.mjs --bundle <copy-bundle-id> --samples 12 --interval 5
```

## Follow-ups

- Capture WKWebView JS heap and heap snapshots from a **debug/devtools build**; the
  release build is not inspectable. This is the missing piece for splitting WebKit
  malloc between DOM/caches/JS objects.
- Repeat the long-session sample on the real mailbox across a full day, including
  image-heavy threads, to reproduce the 1.65 GB report.
- After STRM-823/822 land, rerun both tables and compare against this baseline.
- Watch the graphics category specifically when changing image decoding/retention;
  it was the difference between 0 MB and 61 MB here.
