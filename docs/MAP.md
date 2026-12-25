# Where everything lives

[The full project map](../MAP.md) follows a message from Gmail through sync, storage and the interface. Start with the part that owns the behavior:

| Area | First stop | Why it works this way |
| --- | --- | --- |
| Mailbox state and classification | [`web/src/core`](../web/src/core): `store/store.ts`, `classify/classify.ts`, `gmail/sync.ts` | [Derived state and its single pass](../MAP.md#51-store--the-one-derived-pass) and [dependency direction](../MAP.md#3-the-one-rule-dependency-direction). |
| Host differences | [`web/src/platform`](../web/src/platform) and [`native/src-tauri`](../native/src-tauri) | [Platform boundary](../MAP.md#6-websrcplatform--the-boundary) and [native command surface](../MAP.md#81-the-command-surface). |
| Interface | [`web/src/ui`](../web/src/ui), [`App.tsx`](../web/src/App.tsx), [`index.css`](../web/src/index.css) | [UI layout](../MAP.md#7-websrcui--the-screen) and [load-bearing conventions](../MAP.md#13-conventions-that-are-load-bearing). Keep the relative Vite base for Tauri assets. |
| Optional render proxy | [`proxy`](../proxy) | [Proxy design and shared sanitizer](../MAP.md#9-proxy--the-optional-render-proxy). |

## Verification

[BUILDING.md](../BUILDING.md) covers native platform dependencies. [CI](../.github/workflows/ci.yml) and the package scripts define what actually runs. For a web change, use Node 24 and run `npm ci`, `npm run check` and `npm run build` in `web/`. For UI or mailbox behavior use the demo or fake Gmail, not a real inbox. [Smoke suites](../MAP.md#11-tests-and-the-scripts-that-run-them) explain Chromium, individual shards and the shard coverage check. From `web/`, rebuild with `npm run build`, then run the shard that covers your change, for example `node scripts/smoke-shards.mjs core`. The shard runner can otherwise reuse stale `dist/`.

For native checks, produce `web/dist` (or use CI's placeholder for Rust-only tests). In `native/src-tauri` run `cargo fmt --all --check`, `cargo clippy --all-targets --locked -- -D warnings` and `cargo test --locked`. Use the Android CI path for Android-specific bridges and notifications. For release changes run `node scripts/check-version.mjs` and `node scripts/release-notes.mjs lint` from `web/`.
