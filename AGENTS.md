# Working on Winnow

Keep Gmail and mailbox logic in `web/src/core`. Route browser and Tauri differences through `web/src/platform`; don't make core depend on React, DOM globals, or Tauri. For mailbox tests use the demo or fake Gmail, not a real inbox.

Start at [docs/MAP.md](docs/MAP.md) for the web, native and proxy boundaries, and [BUILDING.md](BUILDING.md) for setup.

## Verify

Use Node 24 and `npm ci` from `web/`. For a focused classification change, start with `npm test -- src/core/classify` or pass the individual test path. For behavior changes, run `npm run check` and `npm run build`; run the relevant Chromium smoke shard for changes a user can see. For native or Android changes, also run the matching [platform checks](docs/MAP.md#verification). Keep the Vite base relative when changing how the native bundle loads assets.

Be professionally curious: understand why the code is this way before changing it.
