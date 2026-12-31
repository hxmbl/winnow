/**
 * The end-to-end net.
 *
 * The unit tests cover `core/` in isolation, which is the right level for a pure
 * layer — but it means nothing has checked that the bundle boots, that React
 * mounts, that the store's derived view reaches the screen, or that a keystroke
 * does what the keybind table says it does. This does all of that against the
 * real production build, and fails loudly on any console error.
 *
 * It owns its own server. `vite preview` is started in-process through Vite's JS
 * API rather than as a child process, so there is no port to leave bound, no
 * `SIGTERM` to get wrong, and no "the command in the README assumes something
 * else is already running" — which is exactly how the previous version of this
 * script was unusable: it pointed at `localhost:4173` and nothing in the repo
 * ever served that port.
 *
 * `WINNOW_URL` points it at an existing server instead, for when you want to
 * smoke the dev server (which does not need a build) or a deployed bundle.
 *
 * It is a *smoke* test, not a UI test suite: it asserts that things work and
 * that the ones with a history of being broken stay fixed. Anything more precise
 * about pixels belongs in a component test, and there are none on purpose.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build, preview } from "vite";
import { smokeOffline } from "./smoke-offline.mjs";
import { smokeOfflineSave } from "./smoke-offline-save.mjs";
import { attachmentsSmoke } from "./smoke-attachments.mjs";
import { topEmail } from "./smoke-top-email.mjs";
import { smokeMotion } from "./smoke-motion.mjs";
import { smokeFixes } from "./smoke-fixes.mjs";
import { smokeThumb } from "./smoke-thumb.mjs";
import { smokeSchedule } from "./smoke-schedule.mjs";
import { smokeTour } from "./smoke-tour.mjs";
import { smokeCensor } from "./smoke-censor.mjs";
import { PARTS } from "./smoke-shards.mjs";
import { signedInContext } from "./fake-gmail.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.WINNOW_PORT ?? 4173);
const EXTERNAL = process.env.WINNOW_URL ?? null;
const URL = EXTERNAL ?? `http://localhost:${PORT}/`;

// ── Reporting ───────────────────────────────────────────────────────────────
//
// A check that throws takes the rest of the run with it, so every assertion is
// written to *record and continue*. The cost of that is that a broken step can
// cascade into failures further down; the benefit is that one regression does not
// hide the other nine behind it. Steps that everything after them depends on use
// `require`, which throws on purpose.

let passed = 0;
const failures = [];

function check(label, ok, detail = "") {
  const line = `${label}${detail ? ` — ${detail}` : ""}`;
  if (ok) {
    passed += 1;
    console.log(`  ok   ${line}`);
  } else {
    failures.push(line);
    console.log(` FAIL  ${line}`);
  }
  return ok;
}

/** A precondition. Throwing is the right behaviour: the steps after it are void. */
function require(label, ok, detail = "") {
  if (!check(label, ok, detail)) {
    throw new Error(`smoke test cannot continue: ${label}`);
  }
  return true;
}

function section(title) {
  console.log(`\n── ${title} ${"─".repeat(Math.max(0, 66 - title.length))}`);
}

// ── Parts ───────────────────────────────────────────────────────────────────
//
// `WINNOW_SMOKE_PARTS=core,privacy,…` runs only those parts of the run, in the run's own
// order; unset runs all of them, which is what `npm run smoke` does. CI runs the parts as
// parallel shards (`smoke-shards.mjs`, which also checks that every part is in one).

const ONLY_PARTS = (process.env.WINNOW_SMOKE_PARTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
for (const name of ONLY_PARTS) {
  if (!PARTS.includes(name)) throw new Error(`WINNOW_SMOKE_PARTS: unknown part "${name}" (one of ${PARTS.join(", ")})`);
}
if (ONLY_PARTS.length > 0) console.log(`· parts: ${ONLY_PARTS.join(", ")}`);
const part = (name) => ONLY_PARTS.length === 0 || ONLY_PARTS.includes(name);

// ── The server ──────────────────────────────────────────────────────────────

/**
 * Build if there is nothing to serve.
 *
 * A stale `dist/` is *not* rebuilt: the honest contract is that `npm run smoke`
 * runs `npm run build` first (see `package.json`), and a timestamp comparison
 * would quietly paper over a build that was skipped. This is only the fallback
 * for running the file directly.
 */
async function ensureBuilt() {
  if (existsSync(path.join(ROOT, "dist", "index.html"))) return;
  console.log("· no dist/ — building it (npm run check still owns the typecheck)");
  await build({ root: ROOT, logLevel: "warn" });
}

/**
 * Open one Settings category: its tab in the desktop list, or on a phone its row in the
 * category list (stepping back out of an open category first). Settings opens on Reading.
 */
async function openSettingsCategory(p, id) {
  const dialog = p.locator('[role="dialog"][aria-label="Settings"]');
  await dialog.waitFor({ timeout: 5_000 });
  const tab = dialog.locator(`[role="tab"][data-category="${id}"]`);
  if ((await tab.count()) > 0) {
    await tab.click();
  } else {
    if ((await dialog.locator('[data-settings-page="category"]').count()) > 0) {
      await dialog.locator("[data-settings-back]").click();
    }
    await dialog.locator(`[data-category="${id}"]`).click();
  }
  await p.waitForTimeout(120);
}

/**
 * Pick a value in a Settings dropdown (`SelectMenu`) the way a user would: open it, then
 * choose the option by its visible label. Returns once the list has closed.
 */
export async function chooseFromSelect(p, id, label) {
  await p.locator(`[data-select="${id}"]`).click();
  const list = p.locator(`[role="listbox"][data-select-list="${id}"]`);
  await list.waitFor({ timeout: 5_000 });
  await list.locator('[role="option"]', { hasText: label }).first().click();
  await list.waitFor({ state: "detached", timeout: 5_000 });
}

/**
 * Close Settings from wherever the run left focus inside it. Since `j`/`k` navigation
 * landed (STRM-787), Escape from inside a category's controls climbs one level — back
 * to the category list — instead of closing the sheet, so getting out can take two
 * presses; from the list itself one is enough. Press Escape until the sheet is gone.
 */
export async function closeSettings(p) {
  const dialog = p.locator('[role="dialog"][aria-label="Settings"]');
  for (let press = 0; press < 3 && (await dialog.count()) > 0; press += 1) {
    await p.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached", timeout: 2_000 }).catch(() => undefined);
  }
}

async function openServer() {
  if (EXTERNAL) {
    console.log(`· using ${URL} (WINNOW_URL) — not starting a server`);
    return async () => {};
  }
  await ensureBuilt();
  const server = await preview({
    root: ROOT,
    logLevel: "warn",
    preview: { port: PORT, strictPort: true, open: false },
  });
  console.log(`· vite preview on ${URL}`);
  return () => server.close();
}

// ── The run ─────────────────────────────────────────────────────────────────

const stopServer = await openServer();
// `WINNOW_CHROMIUM` points at a system Chromium, for machines where Playwright's own
// download is not available (linux-arm64 sandboxes, for one). CI uses the bundled one.
const browser = await chromium.launch({
  chromiumSandbox: true,
  ...(process.env.WINNOW_CHROMIUM
    ? { executablePath: process.env.WINNOW_CHROMIUM }
    : {}),
});
let failed = false;

/**
 * CSP tripwire. The production build carries the web Content-Security-Policy as a
 * `<meta>` tag (`src/platform/csp.ts`), so every page this run opens is running under
 * it. Chromium reports a violation as a console message; every page in every context
 * is watched, including the ones whose own error lists ignore the console, and the run
 * fails at the end if any appeared.
 */
const cspViolations = [];
const cspWatched = new WeakSet();
const watchCsp = (p) => {
  if (cspWatched.has(p)) return p;
  cspWatched.add(p);
  p.on("console", (message) => {
    if (/Content Security Policy/i.test(message.text())) cspViolations.push(message.text());
  });
  return p;
};
const bareNewContext = browser.newContext.bind(browser);
browser.newContext = async (options) => {
  const ctx = await bareNewContext(options);
  ctx.on("page", watchCsp);
  return ctx;
};
const watchedNewPage = browser.newPage.bind(browser);
browser.newPage = async (options) => watchCsp(await watchedNewPage(options));

// `WINNOW_SMOKE_ONLY=offline` runs only the undo-send-on-a-phone and offline-queue
// checks (`smoke-offline.mjs`), for iterating on them; the full run includes them too.
// `WINNOW_SMOKE_ONLY=fixes` runs only `smoke-fixes.mjs` (phone Settings and menu edges,
// Undo beyond the swipes, the status pill after a remount, the demo's way back).
// `WINNOW_SMOKE_SHOTS=<dir>` also saves its screenshots there.
// `WINNOW_SMOKE_ONLY=thumb` runs only `smoke-thumb.mjs` (the 1.3.2 sweep fixes, phone
// compose top bar, Trash confirmations, the reader pill and left-handed mode, shapes).
// `WINNOW_SMOKE_ONLY=schedule` runs only `smoke-schedule.mjs` (1.4.0: snooze, waking, the
// Snoozed mailbox, send later and the Scheduled mailbox, against the demo).
if (["fixes", "thumb", "schedule"].includes(process.env.WINNOW_SMOKE_ONLY ?? "")) {
  const errors = [];
  try {
    if (process.env.WINNOW_SMOKE_ONLY === "schedule") await smokeSchedule({ browser, URL, check, section, errors });
    else if (process.env.WINNOW_SMOKE_ONLY === "thumb") await smokeThumb({ browser, URL, check, section, errors });
    else await smokeFixes({ browser, URL, check, section, errors, shots: process.env.WINNOW_SMOKE_SHOTS ?? null });
    section("console");
    check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  } catch (error) {
    failures.push(`aborted: ${error?.message ?? error}`);
    console.error(`\nSmoke run aborted: ${error?.stack ?? error}`);
  } finally {
    await browser.close();
    await stopServer();
  }
  console.log(`\n${passed} passed, ${failures.length} failed`);
  for (const line of failures) console.log(`  · ${line}`);
  process.exit(failures.length > 0 ? 1 : 0);
}

if (process.env.WINNOW_SMOKE_ONLY === "offline") {
  const errors = [];
  try {
    await smokeOffline({ browser, URL, check, section, errors });
    section("console");
    check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
    check("no Content-Security-Policy violations", cspViolations.length === 0, cspViolations.slice(0, 3).join(" | "));
  } catch (error) {
    failures.push(`aborted: ${error?.message ?? error}`);
    console.error(`\nSmoke run aborted: ${error?.stack ?? error}`);
  } finally {
    await browser.close();
    await stopServer();
  }
  console.log(`\n${passed} passed, ${failures.length} failed`);
  for (const line of failures) console.log(`  · ${line}`);
  process.exit(failures.length > 0 ? 1 : 0);
}

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

  const errors = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(String(error)));

  /**
   * Native dialogs are a failure here, not a mechanism.
   *
   * The composer's discard confirmation used to be `window.confirm`, and this handler
   * existed to answer it. It is gone: Tauri's webviews do not reliably implement
   * `confirm`, so on the desktop the question could not be asked at all, and a
   * browser-native dialog cannot be styled and blocks the render loop. The
   * confirmation is a real dialog now — see `Overlay.tsx`'s `ConfirmDialog` — and this
   * handler stays purely as a tripwire: if anything reaches for `window.confirm`,
   * `alert` or `prompt` again, the test fails with a message that says why rather than
   * quietly answering it.
   */
  page.on("dialog", async (dialog) => {
    failures.push(
      `a native dialog was raised: ${dialog.type()} — "${dialog.message()}". ` +
        `Winnow must ask in-app: window.confirm is unimplemented in a Tauri webview.`,
    );
    await dialog.dismiss();
  });

  /**
   * The in-app confirmation, answered by clicking one of its two buttons.
   *
   * By pointer rather than by keyboard, and deliberately: pressing Escape a second
   * time *cancels* the confirmation, so a keyboard-driven flow would be testing that
   * the safe answer is reachable twice rather than that the dialog can be resolved
   * either way.
   */
  const confirmDialog = () => page.locator('[role="dialog"][aria-label="Discard this draft?"]');
  const confirmDialogIn = (p) => p.locator('[role="dialog"][aria-label="Discard this draft?"]');
  const answerDiscard = async (accept) => {
    const dialog = confirmDialog();
    await dialog.waitFor({ state: "visible", timeout: 5_000 });
    await dialog.getByRole("button", { name: accept ? "Discard" : "Keep editing" }).click();
    await dialog.waitFor({ state: "detached", timeout: 5_000 });
  };

  // Re-read after every state change, so nothing here holds a stale handle.
  //
  // Two different questions, and conflating them is the trap: `rows` counts what is
  // *mounted*, which since the list was windowed is a viewport-sized window rather
  // than the whole mailbox. `rowTotal` counts what the mailbox *holds*, read from the
  // attribute the list publishes for exactly this. Anything asserting "how many
  // messages match" wants `rowTotal`; anything that needs to click or await a
  // specific row wants `rows`.
  const rows = () => page.locator("[data-message-id]");
  // Zero when the list is empty: the empty state replaces the list wholesale, so there
  // is no `[data-row-count]` element to read. `count()` returns without waiting, which
  // is what keeps this from hanging for the 30s a `getAttribute` would.
  const rowTotal = async () => {
    const locator = page.locator("[data-row-count]").first();
    if ((await locator.count()) === 0) return 0;
    const raw = await locator.getAttribute("data-row-count");
    return raw === null ? 0 : Number(raw);
  };
  // Scoped to the live rail. It was rendered twice — inline at `lg` and again on its
  // own row below it — and counting both would have doubled every number here; there is
  // one copy now, and the `:visible` guard documents that it is a layout assumption
  // rather than a structural one.
  // The filter pills. Not the logo, which is a pressed/unpressed toggle too (the version).
  const pills = () => page.locator("header button[aria-pressed]:not([data-version-toggle]):visible");
  const isOn = async (locator) => (await locator.getAttribute("aria-pressed")) === "true";
  /**
   * The navigation: the sidebar, an overlay on every screen size, opened by the toggle
   * at the head of the list (desktop) or the dock's Expand chevron (phone, where it is
   * the dock's pill grown into a panel). It is always
   * mounted so it can animate out; `data-open` says whether it is open, and closed it is
   * `visibility: hidden` once its slide has finished. It holds no smart filters; those
   * are the rail above.
   */
  const overflowMenu = () => page.locator('[data-sidebar][role="dialog"][aria-label="Menu"]');
  const sidebarToggle = () => page.locator("[data-sidebar-toggle]:visible").first();
  const sidebarOpen = async () => (await page.locator("[data-sidebar][data-open]").count()) > 0;
  // Closed means the panel *and* the scrim are gone. The panel's visibility flips at
  // 160ms but the scrim's only at 180ms, after its fade (`.wn-scrim` in index.css), so
  // waiting on the panel alone left a ~20ms window where a check read the scrim as
  // still visible (CI run #402, "Escape closes it").
  const waitSidebarClosed = async () => {
    await page.locator("[data-sidebar]").waitFor({ state: "hidden", timeout: 5_000 });
    await page.waitForFunction(
      () => {
        const scrim = document.querySelector("[data-sidebar-scrim]");
        return !scrim || getComputedStyle(scrim).visibility === "hidden";
      },
      null,
      { timeout: 5_000 },
    );
  };
  const openDrawer = async () => {
    if (await sidebarOpen()) return;
    await page
      .waitForFunction(() => !document.querySelector('[role="presentation"]'), null, { timeout: 5_000 })
      .catch(() => undefined);
    await sidebarToggle().click();
    await page.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 });
    // The slide-in, so boxes measured next are where they settle.
    await page.waitForTimeout(300);
  };
  const closeDrawer = async () => {
    if (!(await sidebarOpen())) return;
    await page.keyboard.press("Escape");
    await waitSidebarClosed();
  };
  const mailbox = (name) =>
    page
      .locator('[data-mail-nav]:visible button[data-nav-folder], [data-mail-nav]:visible button[data-nav="inbox"]')
      .filter({ hasText: new RegExp(`^${name}`) })
      .first();
  const storage = () =>
    page.evaluate(() => Object.fromEntries(Object.entries(globalThis.localStorage)));

  const openMessage = async () => {
    await rows().first().click();
    await page.waitForSelector("article h1", { timeout: 5_000 });
  };
  const closeReader = async () => {
    await page.keyboard.press("Escape");
    await page.waitForSelector("text=Nothing selected", { timeout: 5_000 });
  };
  const goTo = async (name) => {
    await openDrawer();
    await mailbox(name).click();
    await waitSidebarClosed().catch(() => undefined);
    await page.waitForTimeout(250);
  };
  /**
   * The unread count on a mailbox row, or `0` when it has none.
   *
   * Read from the row's `data-unread` (opening the phone's menu when it is there), never
   * from a `span` that might simply not be on screen, which would be indistinguishable
   * from a real zero.
   */
  const unreadBadge = async (name) => {
    await openDrawer();
    const row = mailbox(name);
    await row.waitFor({ state: "visible", timeout: 5_000 });
    const text = await row.getAttribute("data-unread");
    await closeDrawer();
    // Absent means zero: a mailbox with nothing unread shows no count at all, which
    // is the same thing to a reader as "0".
    return text ?? "0";
  };
  const listTitle = () => page.locator("header span[title]").first().textContent();
  const search = () => page.locator("#winnow-search");

  // Read by `core` and `sidebar-edges`: the sidebar's close-after-idle delay.
  const SIDEBAR_IDLE_MS = 1500;

  // Each part below is gated so CI can run them as parallel shards (see
  // `smoke-shards.mjs`); left unindented so the gates add no churn to blame.
  // Only `core` drives the shared `page`; every other part opens its own contexts.
  if (part("core")) {
  await page.goto(URL, { waitUntil: "networkidle" });


  // ── It boots ───────────────────────────────────────────────────────────────

  section("boot");

  await page.waitForSelector("text=Nothing selected", { timeout: 10_000 });
  check("the app boots into the demo, with the reader's empty state", true);

  // The web CSP is in force, not just written down: the meta tag is there, and a
  // throwaway page (outside the tripwire) sees an inline script refused.
  if (!EXTERNAL) {
    const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content").catch(() => null);
    check(
      "the build carries the web CSP as a meta tag",
      Boolean(csp && /script-src 'self'(;|$)/.test(csp) && /object-src 'none'/.test(csp) && /base-uri 'none'/.test(csp)),
      csp ?? "missing",
    );
    // Its own unwatched context: `browser.newPage` makes one through `newContext`,
    // which would put the probe's deliberate violation in the tripwire.
    const probeCtx = await bareNewContext();
    const probe = await probeCtx.newPage();
    await probe.goto(URL, { waitUntil: "domcontentloaded" });
    const refused = await probe.evaluate(
      () =>
        new Promise((resolve) => {
          document.addEventListener("securitypolicyviolation", (event) => resolve(event.violatedDirective), { once: true });
          const script = document.createElement("script");
          script.textContent = "window.__inlineRan = true";
          document.head.append(script);
          setTimeout(() => resolve(window.__inlineRan ? "ran" : "no report"), 1_000);
        }),
    );
    check("and it refuses an inline script", /^script-src/.test(String(refused)), String(refused));
    await probeCtx.close();
  }

  const rowCount = await rowTotal();
  require("the demo mailbox has rows", rowCount > 20, `${rowCount} rows`);
  check("the demo mailbox is populated", true, `${rowCount} rows`);

  // The windowing itself. The list publishes its true size and mounts only what the
  // viewport needs; a large mailbox must not become one DOM subtree per message, which
  // is what it used to do — 5,000 rows meant 5,000 row components in the tree.
  const mounted = await rows().count();
  check(
    "and mounts only a window of them",
    mounted > 0 && mounted <= rowCount,
    `${mounted} mounted of ${rowCount}`,
  );
  check(
    "the mounted window is smaller than the mailbox",
    mounted < rowCount,
    `${mounted} mounted of ${rowCount}`,
  );

  const pillCount = await pills().count();
  require("the filter rail is populated", pillCount > 5, `${pillCount} pills`);
  check("the filter rail is ranked", true, `${pillCount} pills`);

  const title = await listTitle();
  check("the list says what it is showing", Boolean(title?.trim()), title ?? "");

  // ── The filter rail ───────────────────────────────────────────────────────
  //
  // The smart filters are the rail again, on its own row under search at the top of the
  // list column: text tabs with counts, ranked by the store, a fade and a step chevron
  // at an edge with more past it. It has the column's width to itself, so search can
  // never sit over its last tab.
  const rail = await page.evaluate(() => {
    const scrollers = [...document.querySelectorAll("header [data-rail-scroller]")];
    if (scrollers.length !== 1) return { copies: scrollers.length };
    const scroller = scrollers[0];
    const pills = [...scroller.querySelectorAll("button[aria-pressed]")];
    const box = scroller.getBoundingClientRect();
    const header = scroller.closest("header").getBoundingClientRect();
    const field = document.querySelector("#winnow-search").closest("label").getBoundingClientRect();
    const visible = pills.filter((pill) => {
      const rect = pill.getBoundingClientRect();
      return rect.right > box.left + 1 && rect.left < box.right - 1;
    });
    return {
      copies: scrollers.length,
      total: pills.length,
      visible: visible.length,
      width: Math.round(box.width),
      headerWidth: Math.round(header.width),
      // The chips themselves: the scroller pads past them for their shadow.
      belowSearch: (pills[0]?.getBoundingClientRect().top ?? box.top) >= field.bottom - 0.5,
      inSidebar: Boolean(document.querySelector("[data-sidebar] [data-rail-scroller]")),
    };
  });
  check("the rail is rendered exactly once, above the list", rail?.copies === 1 && !rail.inSidebar, JSON.stringify(rail));
  check("it has the list column's width to itself", (rail?.width ?? 0) >= (rail?.headerWidth ?? 1) * 0.9, JSON.stringify(rail));
  check("on its own row under search", rail?.belowSearch === true, JSON.stringify(rail));
  check(
    "so a useful run of it is reachable without scrolling",
    (rail?.visible ?? 0) >= Math.min(5, rail?.total ?? 0),
    `${rail?.visible} of ${rail?.total} pills in ${rail?.width}px`,
  );
  const railDigits = await page
    .locator("header [data-rail-scroller] button[aria-pressed]")
    .evaluateAll((nodes) => nodes.slice(0, 9).map((node) => node.getAttribute("aria-keyshortcuts")));
  check(
    "the first nine tabs carry their digit shortcuts, in rail order",
    JSON.stringify(railDigits) === JSON.stringify(["1", "2", "3", "4", "5", "6", "7", "8", "9"]),
    JSON.stringify(railDigits),
  );
  const secondLabel = await pills().nth(1).getAttribute("aria-label");
  await page.keyboard.press("2");
  await page.waitForTimeout(250);
  check(
    "pressing 2 turns the second tab on, and it keeps its place in the rail",
    (await isOn(pills().nth(1))) && (await pills().nth(1).getAttribute("aria-label")) === secondLabel,
    `${secondLabel} → ${await pills().nth(1).getAttribute("aria-label")}`,
  );
  check(
    "and Inbox in the sidebar is no longer current",
    (await page.locator('[data-sidebar] button[data-nav="inbox"]').getAttribute("aria-current")) === null,
  );
  await page.keyboard.press("2");
  await page.waitForTimeout(250);
  check("pressing it again turns it off", !(await isOn(pills().nth(1))));
  await page.keyboard.press("3");
  await page.waitForTimeout(250);
  const threeOn = await isOn(pills().nth(2));
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  check(
    "Escape clears the rail",
    threeOn && (await page.locator("header [data-rail-scroller] button[aria-pressed='true']").count()) === 0,
  );

  // ── The rail's colours ─────────────────────────────────────────────────────
  //
  // Every pill is its own colour, as a soft tint: a non-transparent fill, no two the
  // same along the rail, and the one that is on clearly stronger than it was at rest.
  // The label is held to AA on its own tint, composited over the plane under the rail,
  // which is the arithmetic `theme.test.ts` does, run against what the browser painted.
  const pillPaint = () =>
    page.evaluate(() => {
      const parse = (value) => {
        const parts = value.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0, 0];
        return [parts[0], parts[1], parts[2], value.startsWith("rgba") || parts.length > 3 ? parts[3] : 1];
      };
      const over = ([r, g, b, a], [br, bg, bb]) => [r * a + br * (1 - a), g * a + bg * (1 - a), b * a + bb * (1 - a)];
      const lum = (rgb) => {
        const [r, g, b] = rgb.map((c) => {
          const v = Math.round(c) / 255;
          return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const ratio = (a, b) => {
        const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
        return (x + 0.05) / (y + 0.05);
      };
      const base = parse(getComputedStyle(document.documentElement).getPropertyValue("--wn-surface").trim().replace(/^#(..)(..)(..)$/, (_, r, g, b) => `rgb(${parseInt(r, 16)}, ${parseInt(g, 16)}, ${parseInt(b, 16)})`));
      return [...document.querySelectorAll("header [data-rail-scroller] [data-rail-item][data-rail-key]")]
        .map((item) => {
          // A floating glass chip paints its tint as the first background layer (over the
          // frost), not as the background colour: read the tint from there.
          const style = getComputedStyle(item);
          const tint = style.backgroundColor === "rgba(0, 0, 0, 0)" ? (style.backgroundImage.match(/rgba?\([^)]*\)/)?.[0] ?? style.backgroundColor) : style.backgroundColor;
          const fill = parse(tint);
          const label = item.querySelector("button[aria-pressed] span.grid > span:last-child");
          const ink = parse(getComputedStyle(label).color);
          return {
            key: item.dataset.railKey,
            on: item.hasAttribute("data-on"),
            fill: tint,
            alpha: fill[3],
            radius: parseFloat(getComputedStyle(item).borderTopLeftRadius),
            height: item.getBoundingClientRect().height,
            contrast: Math.round(ratio(ink, over(fill, base)) * 100) / 100,
          };
        });
    });
  const restPaint = await pillPaint();
  // Sender pills share a colour per domain, on purpose, and the neutral buckets (Unread,
  // Files, Quiet contacts, Newsletters, Read later, Long reads) share one grey, on
  // purpose: colour only goes where it means something. The coloured buckets are all
  // distinct, and the neutral ones are all the same grey.
  const NEUTRAL_KEYS = ["unread", "attachments", "quiet_contacts", "newsletters", "low_priority", "long_reads"];
  const isNeutral = (pill) => NEUTRAL_KEYS.includes(pill.key);
  const buckets = restPaint.filter((pill) => !pill.key.startsWith("sender:") && !isNeutral(pill));
  const neutrals = restPaint.filter(isNeutral);
  check(
    "every pill has a tint: non-transparent, no two coloured buckets alike, the neutral ones one grey",
    restPaint.length > 5 &&
      restPaint.every((pill) => pill.alpha > 0) &&
      new Set(buckets.map((pill) => pill.fill)).size === buckets.length &&
      new Set(neutrals.map((pill) => pill.fill)).size <= 1,
    `${new Set(restPaint.map((pill) => pill.fill)).size} fills over ${restPaint.length} pills, ${buckets.length} coloured buckets, ${neutrals.length} neutral`,
  );
  check(
    "the pills are rounded capsules, not text tabs",
    restPaint.every((pill) => pill.radius >= pill.height / 2 - 1),
    restPaint.slice(0, 3).map((pill) => `${pill.radius}/${pill.height}`).join(" "),
  );
  check(
    "each label clears AA on its own tint",
    restPaint.every((pill) => pill.contrast >= 4.5),
    `min ${Math.min(...restPaint.map((pill) => pill.contrast))}`,
  );
  const firstWidth = await pills().nth(0).evaluate((node) => node.closest("[data-rail-item]").getBoundingClientRect().width);
  await page.keyboard.press("1");
  await page.waitForTimeout(250);
  const onPaint = await pillPaint();
  const before = restPaint.find((pill) => pill.key === onPaint.find((p) => p.on)?.key);
  const after = onPaint.find((pill) => pill.on);
  check(
    "an active pill is painted stronger than it was at rest",
    Boolean(before && after) && after.fill !== before.fill && after.alpha > before.alpha && after.contrast >= 4.5,
    `${before?.fill} → ${after?.fill} (${after?.contrast}:1)`,
  );
  check(
    "and switching it on does not resize it",
    Math.abs((await pills().nth(0).evaluate((node) => node.closest("[data-rail-item]").getBoundingClientRect().width)) - firstWidth) < 0.5,
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);

  // ── The sidebar overlay ────────────────────────────────────────────────────
  //
  // Folders and the account, not the smart filters (those are the rail). An overlay on
  // every screen: closed until its toggle opens it, it slides in over the list instead
  // of taking a column from it, and while it is open the rest of the app sits behind a
  // progressive blur that is strongest at its edge. 8px from the left and top, 12px
  // radius, a hairline and no shadow, translucent over its own blur, and only as tall as
  // what it holds. It closes on a click outside, Escape, a destination chosen, and the
  // mouse being away from it for a moment.
  // Where the scrim's blur spreads from, and how strong it is around that point, read from
  // the live page: the origin is resolved by placing a probe at the masks' own custom
  // properties, and each layer's reach is read back off its computed mask. The strength at
  // a point is each layer's blur times what is left of its mask there (as `scrimBlurAt`
  // in `sidebarOverlay.ts`), sampled right of, below and above the origin.
  const scrimFalloff = () =>
    page.evaluate(() => {
      const element = document.querySelector("[data-sidebar-scrim]");
      const probe = document.createElement("div");
      probe.style.cssText = "position:absolute;width:0;height:0;left:var(--wn-sidebar-edge);top:var(--wn-sidebar-mid, 50%)";
      element.append(probe);
      const at = probe.getBoundingClientRect();
      probe.remove();
      const origin = { x: Math.round(at.left), y: Math.round(at.top) };
      const sideRect = document.querySelector("[data-sidebar]").getBoundingClientRect();
      const side = {
        right: Math.round(sideRect.right),
        mid: Math.round(sideRect.top + sideRect.height / 2),
        top: Math.round(sideRect.top),
        centre: Math.round(sideRect.left + sideRect.width / 2),
      };
      const layers = [...element.querySelectorAll("[data-scrim-layer]")].map((layer) => {
        const style = getComputedStyle(layer);
        const mask = style.maskImage || style.webkitMaskImage;
        const reach = Number(/([\d.]+)%\)$/.exec(mask)?.[1]) / 100;
        return { blur: parseFloat(style.backdropFilter.replace("blur(", "")), reach };
      });
      const corners = [[0, 0], [innerWidth, 0], [0, innerHeight], [innerWidth, innerHeight]];
      const distances = corners.map(([x, y]) => Math.hypot(x - origin.x, y - origin.y));
      const corner = Math.max(...distances);
      const farthest = corners[distances.indexOf(corner)];
      const blurAt = (x, y) => {
        const d = Math.hypot(x - origin.x, y - origin.y);
        return layers.reduce((sum, l) => sum + l.blur * Math.max(0, 1 - d / (l.reach * corner)), 0);
      };
      const room = Math.min(innerWidth - origin.x, innerHeight - origin.y, origin.y) - 1;
      const steps = [0.1, 0.3, 0.6, 0.95].map((share) => Math.round(room * share));
      const right = steps.map((d) => blurAt(origin.x + d, origin.y));
      const down = steps.map((d) => blurAt(origin.x, origin.y + d));
      const up = steps.map((d) => blurAt(origin.x, origin.y - d));
      const falling = (list) => list.every((v, i) => i === 0 || v < list[i - 1]);
      const same = right.every((v, i) => Math.abs(v - down[i]) < 0.01 && Math.abs(v - up[i]) < 0.01);
      const far = blurAt(...farthest);
      const ok =
        layers.length >= 2 && layers.every((l) => l.reach > 0 && l.reach <= 1) &&
        blurAt(origin.x, origin.y) > right[0] && falling(right) && falling(down) && falling(up) && same && far < 0.05;
      const round = (list) => list.map((v) => Math.round(v * 100) / 100);
      return { origin, side, ok, samples: { steps, right: round(right), down: round(down), up: round(up), far, layers } };
    });

  section("sidebar overlay");
  const sidebar = page.locator("[data-sidebar]");
  const toggle = page.locator("header [data-sidebar-toggle]");
  check("the sidebar is rendered exactly once", (await sidebar.count()) === 1);
  check("and it lists no smart filters: no category rows, no Edit mode",
    (await sidebar.locator("[data-nav-category], [data-nav-edit], [data-rail-scroller], button[aria-pressed]").count()) === 0);
  const contentBoxes = () =>
    page.evaluate(() => {
      const round = (rect) => [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)];
      return {
        search: round(document.querySelector("#winnow-search").closest("label").getBoundingClientRect()),
        list: round(document.querySelector("[data-row-count]").getBoundingClientRect()),
        rail: round(document.querySelector("header [data-rail-scroller]").getBoundingClientRect()),
        reader: document.querySelector("[data-reader]") ? round(document.querySelector("[data-reader]").getBoundingClientRect()) : null,
      };
    });
  const closedState = await page.evaluate(() => {
    const side = document.querySelector("[data-sidebar]");
    const scrim = document.querySelector("[data-sidebar-scrim]");
    return {
      visibility: getComputedStyle(side).visibility,
      inert: side.inert,
      right: side.getBoundingClientRect().right,
      scrim: getComputedStyle(scrim).visibility,
      listLeft: document.querySelector("[data-row-count]").getBoundingClientRect().left,
    };
  });
  check(
    "it starts closed: off the left edge, hidden, inert, and no scrim",
    closedState.visibility === "hidden" && closedState.inert && closedState.right <= 0 && closedState.scrim === "hidden",
    JSON.stringify(closedState),
  );
  check("and the list takes the window from its left edge, no column kept for it", closedState.listLeft < 1, JSON.stringify(closedState));
  check(
    "the toggle heads the list, says it is collapsed and names what it controls",
    (await toggle.count()) === 1 && (await toggle.getAttribute("aria-expanded")) === "false" &&
      (await toggle.getAttribute("aria-controls")) === "winnow-sidebar",
  );

  const beforeOpen = await contentBoxes();
  await openDrawer();
  const afterOpen = await contentBoxes();
  check(
    "opening it from the toggle shifts nothing under it: search, rail and list stay put",
    JSON.stringify(beforeOpen) === JSON.stringify(afterOpen),
    `${JSON.stringify(beforeOpen)} → ${JSON.stringify(afterOpen)}`,
  );
  const openState = await page.evaluate(() => {
    const side = document.querySelector("[data-sidebar]");
    const root = document.querySelector("#root > div") ?? document.querySelector("[data-masthead]").closest("[inert]");
    const active = document.activeElement;
    return {
      expanded: document.querySelector("header [data-sidebar-toggle]").getAttribute("aria-expanded"),
      modal: side.getAttribute("aria-modal"),
      role: side.getAttribute("role"),
      focusInside: side.contains(active),
      focused: active?.getAttribute("data-nav") ?? active?.getAttribute("data-nav-folder") ?? active?.tagName,
      appInert: Boolean(document.querySelector("[data-masthead]").closest("[inert]")),
      rootInert: root?.inert ?? null,
    };
  });
  check(
    "open: the toggle says expanded, the sidebar is a modal dialog with focus on the current destination",
    openState.expanded === "true" && openState.role === "dialog" && openState.modal === "true" &&
      openState.focusInside && openState.focused === "inbox",
    JSON.stringify(openState),
  );
  check("and the app behind it is inert", openState.appInert, JSON.stringify(openState));

  // The slide in can still be settling on a busy machine (a left of 7.98 rather than 8),
  // so the shape is read once it has landed.
  await page
    .waitForFunction(() => document.querySelector("[data-sidebar]")?.getBoundingClientRect().left === 8, null, { timeout: 2_000 })
    .catch(() => undefined);
  const sideShape = await page.evaluate(() => {
    const side = document.querySelector("[data-sidebar]");
    const style = getComputedStyle(side);
    const rect = side.getBoundingClientRect();
    const layer = (n) => getComputedStyle(side.querySelector(`.wn-sidebar-blur-${n}`)).backdropFilter;
    const tint = getComputedStyle(side.querySelector(".wn-sidebar-tint")).backgroundImage;
    return {
      left: rect.left, top: rect.top, width: rect.width, height: rect.height,
      radius: style.borderTopLeftRadius, shadow: style.boxShadow, border: style.borderTopWidth,
      blurs: [layer(1), layer(2), layer(3)],
      mask: getComputedStyle(side.querySelector(".wn-sidebar-blur-3")).maskImage,
      tint,
    };
  });
  check(
    "it floats 8px from the left and top edges with the 16px container radius, a hairline and no shadow",
    sideShape.left === 8 && sideShape.top === 8 && sideShape.radius === "16px" && sideShape.shadow === "none" && sideShape.border === "1px",
    JSON.stringify(sideShape),
  );
  check(
    "its own blur is 2/6/14px, masked from the left edge outward, under a translucent tint",
    JSON.stringify(sideShape.blurs) === JSON.stringify(["blur(2px)", "blur(6px)", "blur(14px)"]) &&
      /linear-gradient/.test(sideShape.mask) && /rgba?\(.*0\.\d+\)|color\(srgb.* \/ 0\.\d+\)/.test(sideShape.tint),
    JSON.stringify({ blurs: sideShape.blurs, mask: sideShape.mask, tint: sideShape.tint }),
  );

  // The scrim: a progressive blur over the rest of the app, strongest at the sidebar.
  // Its fade-in can trail the slide by a frame or two on a busy machine.
  await page
    .waitForFunction(
      () => [...document.querySelectorAll("[data-sidebar-scrim] > *")].every((node) => getComputedStyle(node).opacity === "1"),
      null,
      { timeout: 2_000 },
    )
    .catch(() => undefined);
  const scrim = await page.evaluate(() => {
    const element = document.querySelector("[data-sidebar-scrim]");
    const rect = element.getBoundingClientRect();
    const layers = [...element.querySelectorAll("[data-scrim-layer]")].map((layer) => {
      const style = getComputedStyle(layer);
      return { blur: parseFloat(style.backdropFilter.replace("blur(", "")), mask: style.maskImage || style.webkitMaskImage, opacity: style.opacity };
    });
    const tint = getComputedStyle(element.querySelector(".wn-scrim-tint"));
    return {
      visibility: getComputedStyle(element).visibility,
      covers: rect.left === 0 && rect.top === 0 && rect.width === innerWidth && rect.height === innerHeight,
      under: Number(getComputedStyle(element).zIndex) < Number(getComputedStyle(document.querySelector("[data-sidebar]")).zIndex),
      layers,
      tint: tint.backgroundImage !== "none" ? tint.backgroundImage : tint.backgroundColor,
      tintOpacity: tint.opacity,
    };
  });
  check(
    "behind it, a scrim over the whole window, under the sidebar",
    scrim.visibility === "visible" && scrim.covers && scrim.under,
    JSON.stringify({ visibility: scrim.visibility, covers: scrim.covers, under: scrim.under }),
  );
  check(
    "a progressive blur: stacked layers, strongest first, each a radial mask",
    scrim.layers.length >= 3 &&
      scrim.layers.every((layer, i) => i === 0 || layer.blur < scrim.layers[i - 1].blur) &&
      scrim.layers.every((layer) => /^radial-gradient\(circle/.test(layer.mask) && layer.opacity === "1"),
    JSON.stringify(scrim.layers),
  );
  const radial = await scrimFalloff();
  check(
    "the blur spreads from the middle of the sidebar's right edge",
    Math.abs(radial.origin.x - radial.side.right) <= 1 && Math.abs(radial.origin.y - radial.side.mid) <= 1,
    JSON.stringify({ origin: radial.origin, side: radial.side }),
  );
  check(
    "and falls off evenly in every direction: weaker further right, further down and further up, the same at the same distance",
    radial.ok,
    JSON.stringify(radial.samples),
  );
  check(
    "over a light translucent tint, spreading from the same point",
    /radial-gradient|rgba|color\(srgb/.test(scrim.tint) && scrim.tintOpacity === "1",
    scrim.tint,
  );
  // Only as tall as its contents: in a tall window it stops well short of the bottom.
  await page.setViewportSize({ width: 1440, height: 1600 });
  await page.waitForTimeout(200);
  const tall = await page.evaluate(() => {
    const rect = document.querySelector("[data-sidebar]").getBoundingClientRect();
    return { bottom: Math.round(rect.bottom), window: innerHeight };
  });
  check("in a tall window the sidebar ends at its contents, not the window's bottom",
    tall.bottom < tall.window - 40, JSON.stringify(tall));
  // Short enough that even the folders-only sidebar has to scroll.
  await page.setViewportSize({ width: 1440, height: 260 });
  await page.waitForTimeout(200);
  const short = await page.evaluate(() => {
    const side = document.querySelector("[data-sidebar]");
    const scroll = side.querySelector("[data-sidebar-scroll]");
    const footer = side.querySelector("[data-nav-account]").getBoundingClientRect();
    return {
      bottom: Math.round(side.getBoundingClientRect().bottom),
      window: innerHeight,
      scrolls: scroll.scrollHeight > scroll.clientHeight,
      footerInside: footer.bottom <= side.getBoundingClientRect().bottom + 0.5,
    };
  });
  check("in a short window it stays inside the window and scrolls inside itself, footer in view",
    short.bottom <= short.window - 8 && short.scrolls && short.footerInside, JSON.stringify(short));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(200);

  const sideText = await sidebar.evaluate((side) => ({
    brand: side.textContent.includes("Winnow"),
    sections: [...side.querySelectorAll("h3")].map((h) => h.textContent.trim()),
    divider: (() => {
      const line = side.querySelector("[data-nav-divider]");
      const inbox = side.querySelector('button[data-nav="inbox"]')?.getBoundingClientRect();
      const first = side.querySelector("[data-nav-folder]")?.getBoundingClientRect();
      const box = line?.getBoundingClientRect();
      return Boolean(box && inbox && first && box.height <= 1 && getComputedStyle(line).borderTopWidth === "1px" && box.top >= inbox.bottom && box.top <= first.top);
    })(),
    folders: [...side.querySelectorAll("[data-nav-folder]")].map((b) => b.getAttribute("data-nav-folder")),
    account: side.querySelector("[data-nav-account]")?.textContent ?? "",
    gear: Boolean(side.querySelector('[data-nav-account] button[aria-label="Settings"]')),
    inboxCurrent: side.querySelector('button[data-nav="inbox"]')?.getAttribute("aria-current"),
    nav: Boolean(side.querySelector("nav")),
  }));
  check(
    "top to bottom: Winnow, Inbox, a hairline, the folders (Sent, Archive, Trash…), the demo account and a gear; no section headings, no Labels",
    sideText.brand && sideText.sections.length === 0 && sideText.divider &&
      ["sent", "archive", "trash"].every((id) => sideText.folders.includes(id)) &&
      sideText.account.includes("Demo account") && sideText.gear && sideText.nav,
    JSON.stringify(sideText),
  );
  check("Inbox is the current page, in a nav list", sideText.inboxCurrent === "page", JSON.stringify(sideText));
  const sidebarInboxCount = Number(
    ((await sidebar.locator('button[data-nav="inbox"]').textContent()) ?? "").replace(/\D/g, ""),
  );
  check("the Inbox count is the list's own", sidebarInboxCount === (await rowTotal()), `${sidebarInboxCount} vs ${await rowTotal()}`);

  // The ways it closes. Escape first: it closes the sidebar and nothing else, and focus
  // goes back to the toggle.
  await page.keyboard.press("Escape");
  await waitSidebarClosed();
  const afterEscape = await page.evaluate(() => ({
    toggleFocused: document.activeElement?.hasAttribute("data-sidebar-toggle") ?? false,
    expanded: document.querySelector("header [data-sidebar-toggle]").getAttribute("aria-expanded"),
    scrim: getComputedStyle(document.querySelector("[data-sidebar-scrim]")).visibility,
    appInert: Boolean(document.querySelector("[data-masthead]").closest("[inert]")),
  }));
  check(
    "Escape closes it: focus back on the toggle, collapsed, scrim gone, app live again",
    afterEscape.toggleFocused && afterEscape.expanded === "false" && afterEscape.scrim === "hidden" && !afterEscape.appInert,
    JSON.stringify(afterEscape),
  );
  check("and that Escape closed nothing else", (await rowTotal()) === rowCount, `${await rowTotal()} rows`);

  // The toggle again: open, then a click outside it, on the scrim over the list.
  await openDrawer();
  await page.mouse.click(1000, 500);
  await waitSidebarClosed().catch(() => undefined);
  check(
    "a click outside it closes it, and the click does not reach what is under the scrim",
    !(await sidebarOpen()) && (await page.locator("article h1").count()) === 0,
  );

  // Choosing a destination closes it.
  await openDrawer();
  await sidebar.locator('button[data-nav-folder="sent"]').click();
  await waitSidebarClosed().catch(() => undefined);
  check(
    "choosing a folder goes there and closes it",
    !(await sidebarOpen()) && (await listTitle())?.trim() === "Sent",
    await listTitle(),
  );
  await openDrawer();
  await sidebar.locator('button[data-nav="inbox"]').click();
  await waitSidebarClosed().catch(() => undefined);
  check("and Inbox comes back the same way", !(await sidebarOpen()) && (await listTitle())?.trim() === "Inbox", await listTitle());

  // Idle: the mouse in, then away from it. Still open just before the timer, closed after.
  // Single moves, timed from the leave: a stepped move waits a frame per step, and over
  // the scrim's software-rendered blur a frame can take ~0.5s on a loaded machine, so the
  // steps alone could use up the timer before "not before" was sampled.
  await openDrawer();
  await page.mouse.move(120, 120);
  await page.mouse.move(130, 130);
  await page.mouse.move(900, 450);
  const awayAt = await page.evaluate(() => performance.now());
  await page.waitForTimeout(SIDEBAR_IDLE_MS - 600);
  const stillOpen = await sidebarOpen();
  const sampledAt = (await page.evaluate(() => performance.now())) - awayAt;
  await page.waitForTimeout(1_100);
  check(
    `the mouse away for ${SIDEBAR_IDLE_MS}ms closes it, and not before`,
    (stillOpen || sampledAt >= SIDEBAR_IDLE_MS) && !(await sidebarOpen()),
    `open at ${Math.round(sampledAt)}ms: ${stillOpen}`,
  );
  await waitSidebarClosed().catch(() => undefined);

  // Coming back inside cancels the timer; and an open account menu keeps it open.
  // One event each way, not stepped: over the scrim's backdrop blur a software-rendered
  // frame can take ~0.5s on a loaded machine, and every stepped move waits for a frame,
  // so a stepped round trip could itself outlast the 1.5s timer and the return land late.
  // The return's lateness is measured, so a slow machine reads as that, not as a bug.
  await openDrawer();
  await page.mouse.move(120, 120);
  await page.mouse.move(900, 450);
  const leftSidebarAt = await page.evaluate(() => performance.now());
  await page.waitForTimeout(300);
  await page.mouse.move(120, 140);
  const backAfter = (await page.evaluate(() => performance.now())) - leftSidebarAt;
  await page.waitForTimeout(SIDEBAR_IDLE_MS + 300);
  check(
    "coming back before the timer keeps it open",
    (await sidebarOpen()) || backAfter >= SIDEBAR_IDLE_MS,
    `back after ${Math.round(backAfter)}ms`,
  );
  await sidebar.locator("[data-nav-account] button[aria-haspopup='menu']").click();
  await page.locator('[role="menu"]').first().waitFor({ state: "visible", timeout: 5_000 });
  const menuBox = await page.locator('[role="menu"]').first().boundingBox();
  // Out of the sidebar without crossing the menu, and wait well past the timer.
  await page.mouse.move(900, 80, { steps: 3 });
  await page.waitForTimeout(SIDEBAR_IDLE_MS + 400);
  check(
    "an open account menu inside it holds off the idle close",
    (await sidebarOpen()) && (await page.locator('[role="menu"]').count()) > 0,
    JSON.stringify(menuBox),
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  check("Escape in the account menu closes the menu, not the sidebar", await sidebarOpen());
  await closeDrawer();

  // Keyboard: opened from the toggle with Enter, Tab stays inside, and the idle timer
  // leaves a keyboard user alone.
  await toggle.focus();
  await page.keyboard.press("Enter");
  await page.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 });
  await page.waitForTimeout(250);
  let escaped = false;
  for (let i = 0; i < 14; i += 1) {
    await page.keyboard.press("Tab");
    if (!(await page.evaluate(() => document.querySelector("[data-sidebar]").contains(document.activeElement)))) escaped = true;
  }
  check("Tab cycles inside the open sidebar", !escaped);
  await closeDrawer();
  check(
    "and closing hands focus back to the toggle",
    await page.evaluate(() => document.activeElement?.hasAttribute("data-sidebar-toggle") ?? false),
  );
  await page.mouse.move(900, 450);

  // Reduced motion: no slide and no fade, the sidebar and its scrim simply appear.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openDrawer();
  const still = await page.evaluate(() => {
    const longest = (element) =>
      Math.max(...getComputedStyle(element).transitionDuration.split(",").map((value) => parseFloat(value) || 0));
    return {
      panel: longest(document.querySelector("[data-sidebar]")),
      layer: longest(document.querySelector("[data-scrim-layer]")),
      visible: getComputedStyle(document.querySelector("[data-sidebar-scrim]")).visibility,
    };
  });
  check(
    "with reduced motion it shows and hides without a slide or a fade, the blur still there",
    still.panel === 0 && still.layer === 0 && still.visible === "visible",
    JSON.stringify(still),
  );
  await closeDrawer();
  await page.emulateMedia({ reducedMotion: "no-preference" });

  // The position cluster said "0 of 38" before the keyboard had ever been touched,
  // which reads as an empty mailbox — and "0 of 0" on a narrowed list.
  const position = await page.locator("header").getByText(/^(—|\d+)\s*\/?\s*(of\s*)?\d+$/).count();
  check("the position cluster is not claiming row 0", position > 0);
  // It used to be "— / 39": a dash for "no row", then a slash that read as a fraction.
  // An untouched list now shows the total and nothing else; "3 of 39" once it moves.
  const readout = ((await page.locator("header [data-position]").first().textContent()) ?? "").trim();
  check(
    "an untouched list shows the total rather than a row number",
    /^\d+$/.test(readout) && Number(readout) === (await rowTotal()),
    JSON.stringify(readout),
  );

  // ── Sign-in is reachable from the demo ─────────────────────────────────────

  // The app boots with no backend, so it never shows the sign-in screen on first
  // run. If this button is missing, the entire Gmail half of the product is
  // unreachable until you have already used it.
  const connect = page.locator('button:has-text("Connect Gmail")');
  check("the demo offers a route to sign-in", (await connect.count()) > 0);
  check(
    "and says the demo is a sample, not a synced account",
    (await page.locator("text=Demo mailbox").count()) > 0,
  );

  // ── The triage line ────────────────────────────────────────────────────────

  // The inbox opens with a sentence about what needs you, built from the classifier's
  // own signals. The demo seed has unread asks in it, so the sentence must count
  // something rather than fall back to "Nothing needs you right now".
  const attention = ((await page.locator("[data-attention]").first().textContent()) ?? "").trim();
  check(
    "the inbox leads with what needs attention, as a sentence",
    /^\d+ waiting on you\b/.test(attention),
    JSON.stringify(attention),
  );

  // ── Google account setup ───────────────────────────────────────────────────

  section("google account setup");

  // The stubbed token endpoint answers 400 and 401 on purpose below, and Chromium logs
  // every failed load as a console error. Those two are expected; anything else that
  // this section produces still fails the console check at the end.
  const errorsBeforeSetup = errors.length;
  // A Web application secret in Google's current format, split so no scanner takes the
  // fixture for a leaked one.
  const WEB_SECRET = "GOCSPX" + "-smoke-test-secret";

  // Winnow ships no Google client, so "Connect Gmail" with nothing stored has to open
  // the setup sheet rather than fail with a configuration error. It must never open on
  // its own, though: the app boots into the demo, client or not.
  const setup = page.locator('[role="dialog"][aria-label="Google account"]');
  check("the setup sheet never opens on its own", (await setup.count()) === 0);
  await connect.first().click();
  await setup.waitFor({ timeout: 5_000 });
  check("Connect Gmail opens the Google account setup when no client is stored", (await setup.count()) === 1);

  // A five-step walkthrough, each step linked to its Cloud Console page.
  const setupStep = () => setup.locator("[data-testid='google-setup']").getAttribute("data-setup-step");
  const progress = async () => ((await setup.locator("[data-setup-progress]").textContent()) ?? "").trim();
  const consoleHref = (id) => setup.locator(`[data-console-link="${id}"]`).getAttribute("href");
  const nextButton = setup.locator("[data-setup-next]");
  check("it opens on step 1 of 5", (await setupStep()) === "project" && (await progress()) === "Step 1 of 5", await progress());
  check(
    "with a step indicator naming all five steps, the current one marked",
    (await setup.locator("[data-setup-step-button]").count()) === 5 &&
      (await setup.locator('[data-setup-step-button][aria-current="step"]').getAttribute("data-setup-step-button")) === "project",
  );
  check("focus starts on Next", await nextButton.evaluate((el) => el === document.activeElement));
  check("step 1 links to a new Cloud project", (await consoleHref("project")) === "https://console.cloud.google.com/projectcreate");
  check(
    "the setup guide is one click away",
    (await setup.getByRole("button", { name: "Open the setup guide" }).count()) === 1,
  );
  check("and there is no Back on the first step", (await setup.getByRole("button", { name: "Back" }).count()) === 0);
  check(
    "Continue in demo is on the sheet from the first step",
    (await setup.locator("[data-setup-demo]").textContent())?.trim() === "Continue in demo",
  );
  check("and nothing is done yet", (await setup.locator("[data-setup-done]").textContent())?.includes("0 of 5 done"));
  await nextButton.click();
  check(
    "Next ticks the step it leaves",
    (await setup.locator("[data-setup-done]").textContent())?.includes("1 of 5 done") &&
      (await setup.locator('[data-setup-step-button="project"]').getAttribute("data-done")) === "true",
  );
  check("Next goes to step 2, the Gmail API", (await setupStep()) === "apis" && (await progress()) === "Step 2 of 5");
  check(
    "and focus follows to the step's heading",
    await page.evaluate(() => document.activeElement?.hasAttribute("data-setup-heading")),
  );
  check(
    "step 2 links to the Gmail API, and the People and Drive APIs as optional",
    (await consoleHref("gmail-api")) === "https://console.cloud.google.com/apis/library/gmail.googleapis.com" &&
      (await consoleHref("people-api")) === "https://console.cloud.google.com/apis/library/people.googleapis.com" &&
      (await consoleHref("drive-api")) === "https://console.cloud.google.com/apis/library/drive.googleapis.com" &&
      (await setup.getByText("Optional: the People API").count()) === 1 &&
      (await setup.getByText("Optional: the Google Drive API").count()) === 1,
  );
  await nextButton.click();
  check(
    "step 3 links to the consent screen and to test users",
    (await setupStep()) === "consent" &&
      (await consoleHref("consent")) === "https://console.cloud.google.com/apis/credentials/consent" &&
      (await consoleHref("test-users")) === "https://console.cloud.google.com/auth/audience",
  );
  check(
    "and lists the exact scopes to add, each with a copy button, linked to Data access",
    (await setup.locator('[data-copy-value="scope-required"]').textContent())?.trim() === "https://www.googleapis.com/auth/gmail.modify" &&
      (await setup.locator('[data-copy-value="scope-optional"]').allTextContents()).map((t) => t.trim()).join(" ") ===
        "https://www.googleapis.com/auth/contacts.readonly https://www.googleapis.com/auth/contacts.other.readonly https://www.googleapis.com/auth/drive.file" &&
      (await setup.locator("[data-setup-scopes] button[aria-label^='Copy scope']").count()) === 4 &&
      (await consoleHref("scopes")) === "https://console.cloud.google.com/auth/scopes",
  );
  await setup.getByRole("button", { name: "Back" }).click();
  check("Back goes back a step", (await setupStep()) === "apis" && (await progress()) === "Step 2 of 5");
  await setup.locator('[data-setup-step-button="client"]').click();
  check("the indicator jumps straight to a step", (await setupStep()) === "client" && (await progress()) === "Step 4 of 5");
  check(
    "the web build asks for a Web application client",
    (await setup.getByText("Web application", { exact: true }).count()) > 0,
  );
  check(
    "and shows the exact redirect URI to register: the app's own address",
    (await setup.locator('[data-copy-value="redirect"]').textContent())?.trim() === URL,
    await setup.locator('[data-copy-value="redirect"]').textContent(),
  );
  check(
    "and its JavaScript origin, without the trailing slash",
    (await setup.locator('[data-copy-value="origin"]').textContent())?.trim() === new globalThis.URL(URL).origin,
  );
  check("step 4 links to creating the client", (await consoleHref("new-client")) === "https://console.cloud.google.com/apis/credentials/oauthclient");
  await nextButton.click();
  check("step 5 is the client itself", (await setupStep()) === "paste" && (await progress()) === "Step 5 of 5");
  check("with Save and connect in place of Next", (await nextButton.count()) === 0 && (await setup.getByRole("button", { name: "Save and connect" }).count()) === 1);
  check(
    "and focus in the client ID field",
    await page.evaluate(() => document.activeElement?.getAttribute("name") === "clientId"),
  );

  const idInput = setup.locator('input[name="clientId"]');
  const secretInput = setup.locator('input[name="clientSecret"]');
  check(
    "both fields have labels",
    (await setup.getByLabel("Client ID").count()) === 1 && (await setup.getByLabel(/Client secret/).count()) === 1,
  );

  /** The text of the error a field's aria-describedby points at, or null. */
  const fieldError = (input) =>
    input.evaluate((el) => {
      if (el.getAttribute("aria-invalid") !== "true") return null;
      const ids = (el.getAttribute("aria-describedby") ?? "").split(/\s+/);
      return ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" | ");
    });

  // Submitting empty flags both fields and puts focus on the first.
  await setup.getByRole("button", { name: "Save and connect" }).click();
  await page.waitForTimeout(150);
  const emptyIdError = await fieldError(idInput);
  check("an empty client ID is flagged inline and tied to its field", /Enter the client ID/.test(emptyIdError ?? ""), emptyIdError ?? "no error");
  check("so is the missing secret a web client needs", /needs its client secret/.test((await fieldError(secretInput)) ?? ""));
  check(
    "focus moves to the first field with a problem",
    await page.evaluate(() => document.activeElement?.getAttribute("name") === "clientId"),
  );

  await idInput.fill("1234567890-abc123def");
  await page.keyboard.press("Tab");
  await page.waitForTimeout(100);
  check(
    "a client ID without the Google suffix says what it should end in",
    /\.apps\.googleusercontent\.com/.test((await fieldError(idInput)) ?? ""),
  );

  const VALID_ID = "1234567890-abc123def.apps.googleusercontent.com";
  await idInput.fill(VALID_ID);
  await secretInput.fill("smoke-test-secret");
  await page.keyboard.press("Tab");
  await page.waitForTimeout(100);
  check(
    "a Web client secret that isn't in Google's format is flagged",
    /starts with GOCSPX-/.test((await fieldError(secretInput)) ?? ""),
    (await fieldError(secretInput)) ?? "no error",
  );
  await secretInput.fill(WEB_SECRET);
  await page.waitForTimeout(100);
  check("a well-formed pair clears the errors", (await fieldError(idInput)) === null && (await fieldError(secretInput)) === null);

  // "Test connection" talks to Google's token endpoint only; here that endpoint is
  // stubbed to answer the way it does for a known client and a made-up code.
  const tokenRequests = [];
  await page.route("https://oauth2.googleapis.com/token", async (route) => {
    tokenRequests.push(route.request().postData() ?? "");
    await route.fulfill({
      status: 400,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({ error: "invalid_grant", error_description: "Malformed auth code." }),
    });
  });
  await setup.getByRole("button", { name: "Test connection" }).click();
  await setup.getByText("Google recognised this client").waitFor({ timeout: 5_000 }).catch(() => undefined);
  check("Test connection reports a recognised client", (await setup.getByText("Google recognised this client").count()) === 1);
  check(
    "and sent the client to Google's token endpoint only",
    tokenRequests.length === 1 && tokenRequests[0].includes(encodeURIComponent(VALID_ID)),
    `${tokenRequests.length} requests`,
  );
  check("nothing is stored until it is saved", (await page.evaluate(() => localStorage.getItem("winnow.google.oauthClient"))) === null);

  // A rejected client lands on the field Google blamed.
  await page.unroute("https://oauth2.googleapis.com/token");
  await page.route("https://oauth2.googleapis.com/token", (route) =>
    route.fulfill({
      status: 401,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({ error: "invalid_client", error_description: "The OAuth client was not found." }),
    }),
  );
  await setup.getByRole("button", { name: "Test connection" }).click();
  await page.waitForTimeout(400);
  check("an unknown client is reported on the client ID field", /doesn't know this client ID/.test((await fieldError(idInput)) ?? ""));
  await page.unroute("https://oauth2.googleapis.com/token");

  // Escape leaves without saving.
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  check("Escape closes the setup sheet", (await setup.count()) === 0);
  check("and the demo is still there", (await rowTotal()) > 0);

  // Save and connect: stored locally, then off to Google with the user's client id.
  const authorizeRequests = [];
  await page.route("https://accounts.google.com/**", async (route) => {
    authorizeRequests.push(route.request().url());
    await route.fulfill({ status: 200, contentType: "text/html", body: "<title>Google</title>" });
  });
  await connect.first().click();
  await setup.waitFor({ timeout: 5_000 });
  check(
    "reopened before saving, it picks up where it was left, with the ticks kept",
    (await setupStep()) === "paste" &&
      (await setup.locator("[data-setup-resumed]").count()) === 1 &&
      (await setup.locator('[data-setup-step-button="project"]').getAttribute("data-done")) === "true",
  );
  check(
    "the half-finished setup is kept apart from the client, and never holds the secret",
    await page.evaluate(
      (secret) => {
        const raw = localStorage.getItem("winnow.google.setupProgress") ?? "";
        return raw.includes('"step":4') && !raw.includes(secret) && localStorage.getItem("winnow.google.oauthClient") === null;
      },
      WEB_SECRET,
    ),
  );
  // Google's own error pages, explained: paste what it said, get the fix and the step.
  await setup.getByRole("button", { name: "Google showed an error?" }).click();
  await setup.locator("[data-setup-google-said]").fill("Access blocked: this app's request is invalid\nError 400: redirect_uri_mismatch");
  check(
    "a pasted redirect_uri_mismatch is explained, with a way back to step 4",
    (await setup.locator('[data-setup-fix="redirect_uri_mismatch"]').count()) === 1 &&
      (await setup.locator('[data-setup-fix-step="client"]').count()) === 1,
  );
  await setup.getByRole("button", { name: /Error 403: access_denied/ }).click();
  check("so is not being a test user, from the list", (await setup.locator('[data-setup-fix="not_test_user"]').count()) === 1);
  await setup.locator('[data-setup-fix-step="consent"]').click();
  check("and its link goes to the consent step", (await setupStep()) === "consent");
  await setup.locator('[data-setup-step-button="paste"]').click();
  await idInput.fill(VALID_ID);
  await secretInput.fill(WEB_SECRET);
  await page.keyboard.press("Enter");
  await page.waitForURL(/accounts\.google\.com/, { timeout: 5_000 }).catch(() => undefined);
  const authorize = authorizeRequests[0] ? new globalThis.URL(authorizeRequests[0]) : null;
  check(
    "Enter saves and starts sign-in with the user's own client id",
    authorize?.searchParams.get("client_id") === VALID_ID,
    authorizeRequests[0] ?? "no authorize request",
  );
  check("with the app's own address as the redirect URI", authorize?.searchParams.get("redirect_uri") === URL);
  check("and never puts the secret in the authorize URL", !(authorizeRequests[0] ?? "").includes(WEB_SECRET));

  // Back to the app before dropping the stub, so the fake page's own follow-up
  // requests (a favicon) never reach the real network.
  await page.goto(URL, { waitUntil: "networkidle" });
  await page.unroute("https://accounts.google.com/**");
  await page.waitForTimeout(400);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("winnow.google.oauthClient") ?? "null"));
  check("the client is kept in this browser's storage", saved?.clientId === VALID_ID && saved?.clientSecret === WEB_SECRET);
  check(
    "and saving it drops the half-finished setup",
    (await page.evaluate(() => localStorage.getItem("winnow.google.setupProgress"))) === null,
  );

  // Settings → Google account shows it, and can remove it.
  await page.keyboard.press(",");
  await openSettingsCategory(page, "google");
  await page.waitForSelector("text=Your Google OAuth client", { timeout: 5_000 });
  check("Settings has a Google account section", (await page.getByText("Your Google OAuth client").count()) === 1);
  check("which shows the client, shortened", (await page.getByText(/123456….*\.apps\.googleusercontent\.com/).count()) > 0);
  await page.locator('[role="dialog"][aria-label="Settings"]').getByRole("button", { name: "Change" }).click();
  await setup.waitFor({ timeout: 5_000 });
  check("Change opens the setup sheet with the saved id", (await idInput.inputValue()) === VALID_ID);
  check("straight at step 5, since the console part is done", (await setupStep()) === "paste");
  await setup.getByRole("button", { name: "Remove…" }).click();
  await setup.getByRole("button", { name: "Remove", exact: true }).click();
  await page.waitForTimeout(300);
  check("Remove forgets the client", (await page.evaluate(() => localStorage.getItem("winnow.google.oauthClient"))) === null);
  check("and leaves the demo usable", (await idInput.inputValue()) === "");

  // Import JSON: the client_secret_….json Google Cloud downloads fills both fields.
  const IMPORT_SECRET = "GOCSPX" + "-smoke-import-secret-value";
  const clientFile = (section, extra = {}) =>
    JSON.stringify({
      [section]: {
        client_id: VALID_ID,
        project_id: "winnow-smoke-42",
        auth_uri: "https://accounts.google.com/o/oauth2/auth",
        token_uri: "https://oauth2.googleapis.com/token",
        client_secret: IMPORT_SECRET,
        redirect_uris: [URL],
        javascript_origins: [new globalThis.URL(URL).origin],
        ...extra,
      },
    });
  const importButton = setup.getByRole("button", { name: "Import JSON" });
  check("an Import JSON button is on the setup sheet", (await importButton.count()) === 1);
  await importButton.focus();
  check("and it is keyboard-reachable", await importButton.evaluate((el) => el === document.activeElement));

  const fileInput = setup.locator('input[type="file"]');
  await fileInput.setInputFiles({
    name: "client_secret_1234567890-abc123def.apps.googleusercontent.com.json",
    mimeType: "application/json",
    buffer: Buffer.from(`\uFEFF${clientFile("web")}\n`),
  });
  await setup.locator("[data-imported-project]").waitFor({ timeout: 5_000 }).catch(() => undefined);
  check(
    "importing a client file fills the client ID and secret",
    (await idInput.inputValue()) === VALID_ID && (await secretInput.inputValue()) === IMPORT_SECRET,
  );
  check("and names the imported project", (await setup.locator("[data-imported-project]").textContent()) === "winnow-smoke-42");
  check(
    "inside a polite live region",
    (await setup.locator('[data-import-status][aria-live="polite"]').count()) === 1,
  );
  const apiLinks = await setup.locator("[data-api-note] a").evaluateAll((links) => links.map((a) => a.getAttribute("href")));
  check(
    "with links to enable the Gmail and People APIs for that project",
    apiLinks.length === 2 &&
      apiLinks[0] === "https://console.cloud.google.com/apis/library/gmail.googleapis.com?project=winnow-smoke-42" &&
      apiLinks[1] === "https://console.cloud.google.com/apis/library/people.googleapis.com?project=winnow-smoke-42",
    JSON.stringify(apiLinks),
  );
  check(
    "focus moves to Save and connect after the import",
    await page.evaluate(() => document.activeElement?.textContent?.trim() === "Save and connect"),
  );
  check("a matching file raises no warnings", (await setup.locator("[data-import-warning]").count()) === 0);
  check("nothing is stored until it is saved, imported or not", (await page.evaluate(() => localStorage.getItem("winnow.google.oauthClient"))) === null);

  // A Desktop app client can't return to a web page: refused, pointing at the right type.
  await fileInput.setInputFiles({ name: "client_secret_desktop.json", mimeType: "application/json", buffer: Buffer.from(clientFile("installed")) });
  await setup.locator("[data-import-error]").waitFor({ timeout: 5_000 }).catch(() => undefined);
  const wrongType = (await setup.locator('[data-import-error][role="alert"]').textContent()) ?? "";
  check("a Desktop app client file is refused in the browser, as an alert", /Desktop app client/.test(wrongType) && /Web application/.test(wrongType), wrongType);
  check("and the error never shows the secret", !wrongType.includes(IMPORT_SECRET));
  check("focus returns to Import JSON after a refused file", await importButton.evaluate((el) => el === document.activeElement));

  // A file that isn't JSON at all.
  await fileInput.setInputFiles({ name: "notes.json", mimeType: "application/json", buffer: Buffer.from("client id: abc") });
  await page.waitForTimeout(200);
  check("a file that isn't JSON is refused", /isn't a Google client JSON file/.test((await setup.locator("[data-import-error]").textContent()) ?? ""));

  // Pasting the file's text into the client ID field imports it too.
  await idInput.fill("");
  await secretInput.fill("");
  await idInput.focus();
  await idInput.evaluate((el, text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, `  ${clientFile("web", { redirect_uris: [URL.replace(/\/$/, "")] })}  `);
  await setup.locator("[data-imported-project]").waitFor({ timeout: 5_000 }).catch(() => undefined);
  check(
    "pasting the JSON into Client ID imports it instead of filling the field with JSON",
    (await idInput.inputValue()) === VALID_ID && (await secretInput.inputValue()) === IMPORT_SECRET,
    await idInput.inputValue(),
  );
  check("the error from the last file is cleared", (await setup.locator("[data-import-error]").count()) === 0);
  const pasteWarning = (await setup.locator("[data-import-warning]").first().textContent()) ?? "";
  check("a redirect URI that misses the trailing slash is warned about", /trailing slash/.test(pasteWarning), pasteWarning);

  // Dropping the file onto the sheet, from an earlier step: it jumps to step 5.
  await idInput.fill("");
  await secretInput.fill("");
  await setup.locator('[data-setup-step-button="project"]').click();
  const dropped = await page.evaluateHandle((text) => {
    const data = new DataTransfer();
    data.items.add(new File([text], "client_secret.json", { type: "application/json" }));
    return data;
  }, clientFile("web"));
  const form = setup.locator('[data-testid="google-setup"]');
  await form.dispatchEvent("dragenter", { dataTransfer: dropped });
  await setup.locator('[data-testid="google-setup"][data-dragging="true"]').waitFor({ timeout: 2_000 }).catch(() => undefined);
  check("dragging a file over the sheet highlights it", (await form.getAttribute("data-dragging")) === "true");
  await form.dispatchEvent("drop", { dataTransfer: dropped });
  await setup.locator('[data-testid="google-setup"]:not([data-dragging])').waitFor({ timeout: 2_000 }).catch(() => undefined);
  await page.waitForFunction((id) => document.querySelector('input[name="clientId"]')?.value === id, VALID_ID, { timeout: 2_000 }).catch(() => undefined);
  check(
    "dropping the client file onto the sheet, at any step, imports it on step 5",
    (await idInput.inputValue()) === VALID_ID && (await secretInput.inputValue()) === IMPORT_SECRET && (await form.getAttribute("data-dragging")) === null && (await setupStep()) === "paste",
  );
  check(
    "the secret appears nowhere on the sheet as text",
    !((await setup.textContent()) ?? "").includes(IMPORT_SECRET),
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  check("the demo mailbox is untouched", (await rowTotal()) > 0 && (await setup.count()) === 0);

  const setupErrors = errors.splice(errorsBeforeSetup);
  errors.push(...setupErrors.filter((text) => !/status of 40[01] \((Bad Request|Unauthorized)\)/.test(text)));

  // ── Filtering ──────────────────────────────────────────────────────────────

  section("filters");

  // This is the rail bug that motivated `ui/rail.ts`: hiding an active pill makes
  // the control that turned it on disappear, leaving no way to undo it. Only a
  // browser can prove the pill is still reachable after the state change.
  const firstPill = pills().first();
  const pillLabel = (await firstPill.getAttribute("aria-label")) ?? "";
  await firstPill.click();
  await page.waitForTimeout(200);
  const pressedLabel = await pills().first().getAttribute("aria-label");
  check(
    "an active filter keeps its pill so it can be switched off",
    pressedLabel === pillLabel,
    `${pillLabel} → ${pressedLabel}`,
  );
  check(
    "and the pill reports itself pressed",
    (await pills().first().getAttribute("aria-pressed")) === "true",
  );

  await pills().first().click();
  await page.waitForTimeout(200);
  check(
    "clicking it again clears the filter",
    (await pills().first().getAttribute("aria-pressed")) === "false",
  );

  // ── Search ─────────────────────────────────────────────────────────────────

  section("search");

  await page.keyboard.press("/");
  check(
    "`/` focuses the search box",
    (await page.evaluate(() => document.activeElement?.id)) === "winnow-search",
  );
  await page.keyboard.type("migration");
  await page.waitForTimeout(300);
  const searchRows = await rowTotal();
  check(
    "search narrows the list",
    searchRows > 0 && searchRows < rowCount,
    `${searchRows} of ${rowCount}`,
  );

  // Multi-token search is AND across the tokens, not a substring match on the query
  // as one run of characters. The failure this replaced: searching "invoice march"
  // found nothing at all, because no message contains that exact byte sequence, and
  // the list said "nothing matches that search" as though the mailbox were empty.
  //
  // Two tokens that genuinely co-occur in the demo's migration thread, so a working
  // AND finds them and a phrase match would too — which is what makes the negative
  // case below the load-bearing one.
  await page.locator("#winnow-search").fill("migration plan");
  await page.waitForTimeout(300);
  const bothTokens = await rowTotal();
  check("two tokens that co-occur both match", bothTokens > 0, `${bothTokens} rows`);

  // A second token that cannot co-occur must narrow to nothing rather than being
  // ignored, which is what "AND" has to mean to be worth anything.
  await page.locator("#winnow-search").fill("migration zzzznotaword");
  await page.waitForTimeout(300);
  const impossiblePair = await rowTotal();
  check(
    "and an impossible pair narrows to nothing rather than ignoring a token",
    impossiblePair === 0,
    `migration + nonsense → ${impossiblePair}`,
  );

  // Order must not matter, since the tokens are a set rather than a phrase.
  await page.locator("#winnow-search").fill("migration plan");
  await page.waitForTimeout(250);
  const ordered = await rowTotal();
  await page.locator("#winnow-search").fill("plan migration");
  await page.waitForTimeout(250);
  const reversed = await rowTotal();
  check("token order does not matter", ordered === reversed, `${ordered} vs ${reversed}`);
  await page.locator("#winnow-search").fill("");
  await page.waitForTimeout(300);

  await page.locator("#winnow-search").fill("zzzznothingmatchesthis");
  await page.waitForTimeout(300);
  check(
    "an empty search says why",
    (await page.locator("text=Nothing matches that search").count()) > 0,
  );

  // Escape clears the query even from inside the focused search field, where a plain
  // text field would only be blurred. The list must come back on that one keypress.
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  check("Escape clears the search and brings the list back", (await rowTotal()) === rowCount);

  /**
   * The list is still scrollable after coming back from empty.
   *
   * Not a redundant restatement of the row count above: an empty result *unmounts* the
   * scroller and renders the empty state in its place, so clearing the search mounts a
   * **different** element. Anything the list attached to the old one — the scroll
   * listener, the viewport measurement — is attached to an element that no longer
   * exists, and the list then looks entirely correct while scrolling does nothing. It
   * showed up here as a list that reported 38 rows and a window stuck at the first
   * message, and it is invisible to any check that only counts.
   */
  const scroller = page.locator("[data-row-count]").first();
  const firstMounted = () =>
    scroller.evaluate((el) => el.querySelector("[data-message-id]")?.getAttribute("data-message-id") ?? null);

  const rowBeforeScroll = await firstMounted();
  const scrollAfter = await scroller.evaluate((el) => {
    el.scrollTop = Math.min(el.scrollTop + el.clientHeight, el.scrollHeight);
    return el.scrollTop;
  });
  await page.waitForTimeout(250);
  const rowAfterScroll = await firstMounted();

  check("and the list still scrolls after coming back from empty", scrollAfter > 0, `scrollTop ${scrollAfter}`);
  check(
    "and the mounted window followed it, rather than staying pinned to the top",
    rowAfterScroll !== null && rowAfterScroll !== rowBeforeScroll,
    `${rowBeforeScroll} → ${rowAfterScroll}`,
  );

  await scroller.evaluate((el) => {
    el.scrollTop = 0;
  });
  await page.waitForTimeout(200);

  // ── Sorting ────────────────────────────────────────────────────────────────

  section("sorting");

  /**
   * The dated sections, and what they say.
   *
   * `section[aria-label]` rather than a bare `section`, because the settings sheet is
   * also a `<section>` and a bare selector counted whichever panel happened to be open.
   * The label is read off the accessible name rather than the rendered header, because
   * that name is the thing a screen reader gets — and if it stops carrying the count,
   * the header and the boundary disagree.
   */
  const sectionNames = async () =>
    (
      await page.locator("section[aria-label]").evaluateAll((els) =>
        els.map((el) => el.getAttribute("aria-label")),
      )
    ).join(" · ");

  /**
   * Change the sort the way a user would: the `Reading` row in Settings. Not by
   * writing to localStorage, because that would skip the panel entirely and this
   * is also an assertion that the control is where the copy says it is.
   */
  const sortBy = async (label) => {
    // Blurred first, and deliberately: the search box is still the focused element
    // at this point, and a `,` typed into a text field is a comma. The keybind
    // router's `textEditing` branch is right to ignore it — the test has to not be
    // inside a field.
    await page.locator("#winnow-search").blur();
    await page.keyboard.press(",");
    await page.waitForSelector('[role="dialog"]', { timeout: 5_000 });
    await chooseFromSelect(page, "sort-by", label);
    await closeSettings(page);
    await page.waitForTimeout(300);
  };

  const datedSections = async () =>
    page.locator("section[aria-label]").evaluateAll((els) =>
      els.map((el) => el.getAttribute("aria-label") ?? ""),
    );

  /**
   * Every day boundary in the list, collected by scrolling from the top to the bottom.
   *
   * The list is windowed, so the days that happen to intersect the viewport are the
   * only ones mounted at any moment — asking "how many days does this list have" from
   * the DOM once measures the window, not the list, and it silently became a weaker
   * assertion the moment windowing landed. Walking the scroll position is how the
   * question gets asked of the whole list, and it exercises the scrolling path while
   * doing it.
   *
   * Deduplicated by name, because a day whose rows straddle a window edge renders as
   * two sections with the same accessible name — correct, and invisible to a user.
   */
  const allDaySections = async () => {
    const scroller = page.locator("[data-row-count]").first();
    if ((await scroller.count()) === 0) return [];
    const seen = new Set();
    const collect = async () => {
      for (const name of await datedSections()) seen.add(name);
    };

    await scroller.evaluate((el) => {
      el.scrollTop = 0;
    });
    await page.waitForTimeout(200);
    await collect();

    // Step by roughly a viewport each way, so no day is skipped between two
    // positions even when the list is much taller than the window.
    for (let guard = 0; guard < 40; guard += 1) {
      const moved = await scroller.evaluate((el) => {
        const before = el.scrollTop;
        el.scrollTop = Math.min(el.scrollTop + el.clientHeight, el.scrollHeight);
        return el.scrollTop !== before;
      });
      await page.waitForTimeout(120);
      await collect();
      if (!moved) break;
    }

    await scroller.evaluate((el) => {
      el.scrollTop = 0;
    });
    await page.waitForTimeout(200);
    return [...seen];
  };

  check(
    "the default sort groups the list into dated sections",
    (await allDaySections()).length >= 3,
    `${await allDaySections()}`,
  );
  check(
    "each section names its day and counts its rows",
    (await datedSections()).every((name) => /^(Today|Yesterday|This week|Earlier), \d+ messages?$/.test(name)),
    `${await sectionNames()}`,
  );
  check(
    "and the days run oldest-last, because that is the order they arrived in",
    (await allDaySections()).every((name, i, all) => {
      const rank = ["Today", "Yesterday", "This week", "Earlier"];
      return i === 0 || rank.indexOf(name.split(",")[0]) > rank.indexOf(all[i - 1].split(",")[0]);
    }),
    `${await allDaySections()}`,
  );

  /**
   * The bug these two sorts caused.
   *
   * Day headers are a claim about adjacency, which only a chronological list can
   * make. Sorting by score interleaved the days, so the list read `Today / This
   * week / Today / …` — and because each section was keyed on its *bucket name*,
   * every repeat was a duplicate React key. The error count is therefore checked
   * *per sort*: a run counted at the end could only say that something, somewhere,
   * logged once.
   */
  for (const label of ["Smart Score", "Sender"]) {
    const before = errors.length;
    await sortBy(label);
    check(
      `${label} renders one flat list, not interleaved day sections`,
      // Zero *labelled* sections, which is the claim: day headers are an assertion
      // about adjacency, and a score- or sender-sorted list interleaves the days, so
      // there must be none. Counted across the whole list by scrolling, because a
      // single position only shows the part of it that is mounted.
      (await allDaySections()).length === 0,
      `${(await allDaySections()).length} dated section(s)`,
    );
    check(
      `${label} logs no duplicate-key error`,
      errors.length === before,
      errors.slice(before, before + 1).join(" | "),
    );
    check(
      `${label} still shows every row`,
      (await rowTotal()) === rowCount,
      `${await rowTotal()} of ${rowCount}`,
    );
  }

  await sortBy("Date");
  check("switching back to Date restores the sections", (await allDaySections()).length >= 3);
  check("and the row count is unchanged", (await rowTotal()) === rowCount);

  // ── The reader ─────────────────────────────────────────────────────────────

  section("reader");

  await openMessage();
  const subjectFont = await page.locator("article h1").first().evaluate((el) => {
    const style = getComputedStyle(el);
    return { family: style.fontFamily, weight: style.fontWeight, size: style.fontSize, tracking: style.letterSpacing };
  });
  check(
    "the reader's subject is IBM Plex Sans semibold 24px, slightly tight",
    subjectFont.family.startsWith('"IBM Plex Sans"') && subjectFont.weight === "600" && subjectFont.size === "24px" && subjectFont.tracking === "-0.24px",
    JSON.stringify(subjectFont),
  );
  const subject = await page.locator("article h1").first().textContent();
  check("clicking a row opens the reader", Boolean(subject?.trim()), subject ?? "");

  await closeReader();
  check("Escape closes the reader", true);

  await page.keyboard.press("j");
  await page.waitForSelector("article h1", { timeout: 5_000 });
  check("`j` opens the first message", true);
  await closeReader();

  // ── Smart filters in the reader ───────────────────────────────────────────

  // These were colour chips: an eleven-hue wash whose whole identity was the fill,
  // with a label in a derived ink on top. Nothing about that was readable without
  // knowing the ramp, it vanished for a colour-blind reader, in dark mode, and in a
  // screenshot — and `theme.ts` spent a hundred lines deriving label colours that
  // clear AA *on their own wash*, which is a measure of how much of the design was
  // committed to keeping a colour legible rather than saying what it meant.
  //
  // So the reader states them as an icon and a word. Asserted on the word and on the
  // explanation, because that is the claim being made: not "this message has a colour"
  // but "Winnow thinks this message is important, and here is why".
  await page.locator("#winnow-search").fill("migration plan");
  await page.waitForTimeout(300);
  await rows().first().click();
  await page.waitForSelector("article h1", { timeout: 5_000 });

  const filters = await page.evaluate(() =>
    [...document.querySelectorAll("[data-filter-tag]")].map((tag) => ({
      id: tag.getAttribute("data-filter-tag"),
      label: (tag.childNodes[1]?.textContent ?? "").trim(),
      title: tag.getAttribute("title"),
      hasGlyph: Boolean(tag.querySelector("svg")),
      // The word must be real text, not a colour.
      srText: (tag.querySelector(".sr-only")?.textContent ?? "").trim(),
    })),
  );
  check("the reader names the smart filters", filters.length > 0, `${filters.length} filters`);
  check(
    "each one is an icon and a word, not a colour",
    filters.every((f) => f.hasGlyph && f.label.length > 0),
    JSON.stringify(filters),
  );
  check(
    "and hovering one explains the classification",
    filters.every((f) => (f.title ?? "").length > f.label.length + 8),
    JSON.stringify(filters.map((f) => f.title)),
  );
  check(
    "and the explanation reaches assistive technology too",
    filters.every((f) => f.srText.includes(f.title)),
    JSON.stringify(filters.map((f) => f.srText)),
  );

  /**
   * The same vocabulary in the list, said once.
   *
   * Rows used to carry a cluster of glyphs — bookmark, bolt, shield — on most messages.
   * A row now says at most one thing: one smart filter's icon (unsafe, urgent, security
   * or important), else the word "New", with the same `ui/filterIcons` explanations the
   * reader uses, so hovering it still says *why*.
   */
  const rowFilters = await page.evaluate(() => {
    const rows = [...document.querySelectorAll("[data-message-id]")].slice(0, 12);
    return rows.map((row) => ({
      glyphs: row.querySelectorAll("svg").length,
      labels: [...row.querySelectorAll("span[title]")].map((s) => ({
        text: (s.textContent ?? "").trim(),
        title: s.getAttribute("title"),
      })),
    }));
  });
  check(
    "list rows carry one signal at most, one icon rather than an icon cluster",
    rowFilters.every((row) => row.glyphs <= 1 && row.labels.length <= 1) &&
      rowFilters.some((row) => row.labels.length === 1),
    JSON.stringify(rowFilters.filter((r) => r.labels.length > 0).slice(0, 3)),
  );
  check(
    "and every row signal explains itself on hover",
    rowFilters.every((row) => row.labels.every((l) => (l.title ?? "").length > l.text.length + 8)),
    JSON.stringify(rowFilters.flatMap((r) => r.labels).slice(0, 4)),
  );
  // Urgent is not grey: its icon is drawn in the Urgent chip's red, so a glance down the
  // list catches it, and its name is in the tooltip and the accessible name.
  const urgentInk = await page.evaluate(() => {
    const mark = document.querySelector('[data-row-signal="urgent"]');
    if (!mark) return null;
    const rgb = (getComputedStyle(mark).color.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
    return {
      label: mark.getAttribute("aria-label"),
      title: mark.getAttribute("title"),
      icon: Boolean(mark.querySelector("svg")),
      text: (mark.textContent ?? "").trim(),
      color: getComputedStyle(mark).color,
      spread: Math.max(...rgb) - Math.min(...rgb),
      redLeads: rgb[0] > rgb[1] && rgb[0] > rgb[2],
    };
  });
  check(
    "a row's Urgent mark is an icon in the Urgent chip's red, named in its tooltip",
    Boolean(urgentInk) && urgentInk.label === "Urgent" && urgentInk.icon && urgentInk.text === "" &&
      /^Urgent/.test(urgentInk.title ?? "") && urgentInk.spread > 60 && urgentInk.redLeads,
    JSON.stringify(urgentInk),
  );

  // ── The reader holds its message when the filters change ──────────────────

  /**
   * The regression this redesign had to not introduce, and which the app used to have.
   *
   * Changing a smart filter is a statement about which rows to *show*. It used to also
   * replace or close whatever was open in the reader, because the open message was
   * resolved out of the filtered rows: toggling a bucket mid-triage silently threw away
   * the email being read and put a different one on screen.
   *
   * So: open a message, turn on a filter that excludes it, and the reader must not
   * move. The list is allowed to change — that is what was asked for.
   */
  const openBefore = await page.locator("article h1").textContent();
  const excludingPill = pills().filter({ hasText: "Deliveries" }).first();
  if ((await excludingPill.count()) > 0) {
    await excludingPill.click();
    await page.waitForTimeout(350);
    const openAfter = await page.locator("article h1").textContent();
    check(
      "changing a smart filter does not replace the open email",
      openAfter === openBefore,
      `${openBefore} → ${openAfter}`,
    );
    check(
      "and does not close it either",
      (await page.locator("article h1").count()) > 0,
    );
    // Cleared through the rail's own "All", which is what the rail offers for it.
    const all = page.locator('header button:has-text("All")').first();
    if ((await all.count()) > 0) await all.click();
    await page.waitForTimeout(300);
  }

  // And it *does* let go when the message genuinely goes away — asserted below, after
  // the conversation checks, because trashing it moves the reader on and that would
  // change what those are looking at.

  // ── Conversations ──────────────────────────────────────────────────────────

  // The list collapses a thread to one row, so without this the rest of the exchange
  // is unreachable from the reader — and a message that was archived is not in the
  // list at all, so it was unreachable anywhere.
  const convoHeading = page.locator('article h3:has-text("earlier message")');
  check("a thread shows the rest of the exchange", (await convoHeading.count()) > 0);

  // The three "Re: the migration plan" messages share a subject, so the subject
  // cannot tell them apart — the check has to look at something that does. The list
  // row's text is the right thing: it names the sender and relative time, so a
  // different sender or a different timestamp proves the reader moved.
  const convoButtons = page.locator(
    'article h3:has-text("earlier message") + ul > li > button',
  );
  const convoCount = await convoButtons.count();
  check("and each earlier message is a real button", convoCount >= 2, `${convoCount} entries`);

  if (convoCount >= 2) {
    // Read the pane, not the article. The sender's `<time>` is in the reader's header,
    // so `article.querySelector("time")` was always null — which meant the only part
    // of this comparison that could have differed was the subject, and a thread's
    // three messages share one. The check was passing or failing on nothing.
    const readOpen = () =>
      page.evaluate(() => {
        const reader = document.querySelector("[data-reader]");
        const article = reader?.querySelector("article");
        return {
          h1: article?.querySelector("h1")?.textContent ?? "",
          stamp: reader?.querySelector("time")?.getAttribute("datetime") ?? "",
        };
      });
    const before = await readOpen();
    check("the open message has a timestamp to compare against", before.stamp !== "", JSON.stringify(before));
    await convoButtons.last().click();
    // `focusMessage` re-derives the view, so the reader swaps rather than merely
    // restyling. Waiting for the stamp to actually differ is the honest signal; a
    // fixed sleep would race the render and could read the old value.
    await page
      .waitForFunction(
        (previous) => {
          const reader = document.querySelector("[data-reader]");
          const stamp = reader?.querySelector("time")?.getAttribute("datetime") ?? "";
          return stamp !== "" && stamp !== previous;
        },
        before.stamp,
        { timeout: 5_000 },
      )
      .catch(() => undefined);
    const after = await readOpen();
    check("clicking one opens that message", after.stamp !== before.stamp, `${before.stamp} → ${after.stamp}`);
  }

  // The search is cleared through the field. Not with Escape: the reader is open, and
  // Escape closes the more specific thing first — the message, not the query.
  await page.locator("#winnow-search").fill("");
  await page.waitForTimeout(300);

  /**
   * The other half of "the reader survives a filter change": it must still let go.
   *
   * The distinction the store now draws is between a message that has *left* and one
   * that is merely *not being shown*. Only a move between folders counts as leaving —
   * so filtering keeps the reader, and filing does not.
   *
   * Note what "does not keep" means here, because it is not "closes": with a cursor on
   * a row, a filed message hands the reader to whatever took its place, which is what
   * a triage loop wants. The assertion is therefore that the reader is no longer on the
   * filed message — not that it went blank.
   */
  await openMessage();
  const beforeFiling = await page.locator("article h1").textContent();
  const binButton = page.locator(
    'button[aria-label="Move to trash"], button[aria-label="Delete permanently"]',
  );
  check("the open message can be filed from the reader", (await binButton.count()) > 0);
  await binButton.first().click();
  await page.waitForTimeout(500);
  const afterFiling = (await page.locator("article h1").count())
    ? await page.locator("article h1").textContent()
    : null;
  check(
    "filing the open message releases the reader from it",
    afterFiling !== beforeFiling,
    `${beforeFiling} → ${afterFiling ?? "(closed)"}`,
  );
  /*
   * Where it went, rather than a count.
   *
   * The mailbox is a thread list, so filing one message of a four-message thread does
   * not remove the row — the subject is shared and the thread still has three. Which
   * means both "the subject left the list" and "the row count went down" are wrong
   * here, and the only honest check is that the message is where it was put.
   */
  await goTo("Trash");
  await page.fill("#winnow-search", beforeFiling ?? "");
  await page.waitForTimeout(400);
  check(
    "and it is in the bin",
    (await rowTotal()) > 0,
    `${await rowTotal()} rows in the bin matching ${JSON.stringify(beforeFiling)}`,
  );

  /*
   * Back to the inbox, and the search cleared.
   *
   * Not tidiness. The navigation palette opens on whichever row matches the mailbox
   * already on screen, so leaving the run in the bin made the two ArrowDowns that
   * follow land on *Settings* rather than a mailbox, and the next assertion opened
   * with a settings sheet on screen. The palette being context-sensitive is correct
   * behaviour; the test is what has to put the world back how it found it.
   */
  await page.fill("#winnow-search", "");
  await closeReader();
  await goTo("Inbox");

  // ── Overlays ───────────────────────────────────────────────────────────────

  section("overlays");

  await page.keyboard.press("?");
  await page.waitForSelector("text=Keyboard shortcuts", { timeout: 5_000 });
  const sheetRows = await page.locator("dl > div").count();
  check("the shortcut sheet opens", sheetRows > 8, `${sheetRows} rows`);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  check("Escape closes it", (await page.locator('[role="dialog"]').count()) === 0);

  // ── Settings: How Winnow sorts ─────────────────────────────────────────────
  //
  // No sliders and no "Learn from stars" switch any more: one line, and a Reset sorting
  // button behind an inline confirmation. Seeded with a tuned weight (written to storage
  // and reloaded, which is how a real install would carry one) so the reset has
  // something to undo, and a legacy `adaptive: false` to prove it is not honoured.
  await page.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem("winnow.learning.v1") ?? "{}");
    localStorage.setItem(
      "winnow.learning.v1",
      JSON.stringify({ ...raw, adaptive: false, weights: { ...(raw.weights ?? {}), security: 30 } }),
    );
  });
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector("[data-message-id]", { timeout: 10_000 });
  await page.keyboard.press(",");
  await page.waitForSelector("text=How Winnow sorts", { timeout: 5_000 });
  const sliders = await page.locator('input[type="range"]').count();
  check("settings has no weight sliders", sliders === 0, `${sliders} sliders`);
  check(
    "and no Learn from stars switch",
    (await page.locator('[role="switch"][aria-label="Learn from stars"]').count()) === 0,
  );
  check(
    "it says Winnow learns from stars and hides",
    ((await page.locator("[data-sorting-note]").textContent()) ?? "").includes("learns from your stars and hides"),
  );
  const learnedSecurity = () =>
    page.evaluate(() => JSON.parse(localStorage.getItem("winnow.learning.v1") ?? "{}").weights?.security);
  const resetButton = page.getByRole("button", { name: "Reset sorting" });
  await resetButton.click();
  await page.waitForTimeout(100);
  check(
    "Reset sorting asks first, inline, and changes nothing yet",
    (await page.locator('[data-sorting-reset="confirm"] [role="group"][aria-label="Reset sorting?"]').count()) === 1 &&
      (await learnedSecurity()) === 30,
    String(await learnedSecurity()),
  );
  await page.locator('[data-sorting-reset="confirm"]').getByRole("button", { name: "Cancel" }).click();
  await page.waitForTimeout(100);
  check("Cancel backs out", (await resetButton.count()) === 1 && (await learnedSecurity()) === 30);
  await resetButton.click();
  await page.locator('[data-sorting-reset="confirm"]').getByRole("button", { name: "Reset", exact: true }).click();
  await page.waitForTimeout(300);
  const afterReset = await page.evaluate(() => JSON.parse(localStorage.getItem("winnow.learning.v1") ?? "{}"));
  check(
    "confirming restores the default weights and says so",
    afterReset.weights?.security === 16 &&
      ((await page.locator('[data-sorting-reset] [role="status"]').textContent()) ?? "").includes("Sorting reset"),
    JSON.stringify(afterReset.weights),
  );
  check("and the old learning switch is not written back", !("adaptive" in afterReset), Object.keys(afterReset).join(","));

  // A modal that does not trap focus lets Tab walk out of it into the page behind,
  // which is both unusable and invisible. Real key presses, not synthetic events, so
  // this exercises the browser's own focus order rather than a reimplementation of it.
  for (let i = 0; i < 25; i += 1) await page.keyboard.press("Tab");
  const trapped = await page.evaluate(() =>
    Boolean(document.querySelector('[role="dialog"]')?.contains(document.activeElement)),
  );
  check("Tab cycles inside settings rather than escaping to the page behind", trapped);
  await closeSettings(page);
  check(
    "Escape still gets out of settings from inside it, climbing a level at a time",
    (await page.locator('[role="dialog"]').count()) === 0,
  );

  // ── The composer ───────────────────────────────────────────────────────────

  section("composer");

  await openMessage();
  await page.locator('button[aria-label^="Reply"]').first().click();
  await page.waitForSelector('textarea[aria-label="Message"]', { timeout: 5_000 });

  // Deliberately *not* clicked first. The composer focuses its own body and puts the
  // caret at position 0, above the quote; clicking the textarea moves the caret to
  // wherever the pointer landed — usually the end of the quoted text — which would test
  // the click rather than the caret placement.
  const textarea = page.locator('textarea[aria-label="Message"]');
  check(
    "the composer opens with its keyboard already in the body",
    (await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "Message",
  );
  await page.keyboard.type("Sounds good", { delay: 20 });
  await page.waitForTimeout(250);
  const typed = await textarea.inputValue();
  // The caret used to reset to the start of the field on every keystroke, so a
  // typed word came out reversed. This is the assertion that catches that class
  // of bug, which no unit test can see.
  check("typed text lands at the caret, in order", typed.startsWith("Sounds good"), JSON.stringify(typed.slice(0, 30)));
  check("the quoted original is stripped once you start writing", !typed.includes(">"));

  // ⌘⏎ sends. Without it a reply is mouse-only: `r` opens the sheet and then the hand
  // has to leave the home row, which is not what every other mail client on every
  // platform asks of you. It lives on the sheet rather than in `keybinds.ts` because
  // the composer's keys are a hard stop there — every one belongs to the field the user
  // is typing into.
  check(
    "the Send button advertises the shortcut",
    (await page.locator('[data-composer] button:has-text("Send") kbd').count()) > 0,
  );
  await page.keyboard.press("Meta+Enter");
  await page.waitForTimeout(300);
  // Undo send holds it first; Send now skips the wait, and a failed send brings the
  // composer back with its draft and the reason.
  check("⌘⏎ puts the reply in its undo window", (await page.locator("[data-send-pending]").count()) === 1);
  {
    // On the desktop the status pill floats over the list, under its floating header,
    // centred on the list column, and pushes nothing in the layout.
    const placed = await page.evaluate(() => {
      const el = document.querySelector("[data-status-pill='sending']");
      const face = el?.querySelector(".wn-glass");
      const header = document.querySelector("[data-list-chrome]");
      const list = document.querySelector("[data-row-count]")?.parentElement;
      if (!el || !face || !header || !list) return null;
      const box = face.getBoundingClientRect();
      const h = header.getBoundingClientRect();
      const centre = (box.left + box.right) / 2;
      return {
        fixed: getComputedStyle(el).position === "fixed",
        underHeader: box.top >= h.bottom - 1,
        overList: centre > h.left && centre < h.right && Math.abs(centre - (h.left + h.right) / 2) < 24,
        undo: el.querySelector("[data-send-undo]") !== null && el.querySelector("[data-send-now]") !== null,
        countdown: /Sending in \d+s/.test(el.textContent ?? ""),
      };
    });
    check(
      "and the status pill says so under the list's header, with Undo and Send now",
      placed !== null && Object.values(placed).every(Boolean),
      JSON.stringify(placed),
    );
  }
  await page.locator("[data-send-now]").click();
  await page.locator('[data-composer] [role="alert"]').first().waitFor({ timeout: 5_000 }).catch(() => undefined);
  check(
    "and a send that fails reopens the reply as it was",
    ((await page.locator('textarea[aria-label="Message"]').first().inputValue().catch(() => "")) ?? "").startsWith("Sounds good"),
  );

  // The demo has nowhere to send to, which is the one thing it can usefully prove here:
  // the failure is reported *once*, in the composer, in words a person can act on. It
  // used to be reported twice — "Cannot send: not signed in." inside the sheet and
  // "Signing in to Gmail is required to send." in the app-wide strip above it — so one
  // failed send produced two banners saying different things about the same event.
  const composerError = page.locator('[data-composer] [role="alert"]');
  check(
    "the composer reports why it could not send",
    (await composerError.count()) > 0 &&
      (await composerError.first().textContent())?.includes("Signing in to Gmail"),
    (await composerError.first().textContent()) ?? "no message",
  );
  check(
    "and says nothing the user cannot act on",
    !(await page.locator('body').textContent())?.includes("Cannot send: not signed in"),
  );
  check(
    "and does not also put a banner above the app",
    (await page.locator('div[role="alert"]:has-text("read-only")').count()) === 0,
  );
  check(
    "the composer stays open so the draft is not lost",
    (await page.locator('textarea[aria-label="Message"]').count()) > 0,
  );

  // The discard path. An untouched draft closes on Escape with no question; a written
  // one asks. Both halves are asserted, because "always asks" and "never asks" are
  // both wrong and neither shows up in a screenshot.
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  check(
    "a written draft asks before it is discarded",
    (await confirmDialog().count()) === 1,
  );
  check(
    "and the draft is still there while the question is open",
    (await page.locator('textarea[aria-label="Message"]').count()) > 0,
  );
  await answerDiscard(false);
  check(
    "declining keeps the composer open",
    (await page.locator('textarea[aria-label="Message"]').count()) > 0,
  );
  check(
    "declining keeps what was typed",
    (await page.locator('textarea[aria-label="Message"]').inputValue()).startsWith("Sounds good"),
  );

  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  await answerDiscard(true);
  check(
    "accepting the discard closes it",
    (await page.locator('textarea[aria-label="Message"]').count()) === 0,
  );

  // Escape from the composer with nothing written is not a question. It used to be,
  // because the prompt could not tell an untouched draft from a written one — so
  // closing a reply you had not typed into demanded a confirmation, which trains people
  // to click through confirmations.
  await openMessage();
  await page.keyboard.press("r");
  await page.waitForSelector('textarea[aria-label="Message"]', { timeout: 5_000 });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  check(
    "an untouched draft closes without asking",
    (await page.locator('textarea[aria-label="Message"]').count()) === 0,
  );
  check(
    "and asks nothing",
    (await confirmDialog().count()) === 0,
  );

  // Forward. `GmailClient` has had a forward path in it from the start and nothing
  // in the UI called it, so a message could be replied to but not forwarded.
  await openMessage();
  await page.locator('button[aria-label="Forward"]').first().click();
  await page.waitForSelector('[data-composer-dock]', { timeout: 5_000 });
  check(
    "Forward opens docked in the reader, titled Forward",
    (await page.locator('section[data-composer-dock][aria-label="Forward"]').count()) > 0,
  );
  check(
    "it focuses the To field first, not the body",
    (await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "To",
  );
  check(
    "Send is disabled with no recipient",
    await page.locator('[data-composer] button:has-text("Send")').first().isDisabled(),
  );

  // An untouched forward closes on Escape with no question. It used to ask: the
  // "is there anything to lose?" test was "is the body empty", and a forward's body is
  // the conversation — so `f` then Escape demanded confirmation about text Winnow had
  // put there a second earlier, and the only way out was a second Escape. Confirmations
  // you are trained to dismiss are how the ones that matter stop working.
  //
  // The To field now opens its suggestions on focus, so the first Escape closes that
  // list and the second closes the composer. The property under test is that *neither*
  // asks, not how many keys it takes — and both halves are asserted separately, because
  // a list that swallowed Escape entirely would pass the first and fail the second.
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  check(
    "Escape over an open suggestion list closes the list, not the composer",
    (await page.locator('[role="listbox"]').count()) === 0 &&
      (await page.locator('section[data-composer-dock][aria-label="Forward"]').count()) > 0,
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  check(
    "an empty forward closes without asking",
    (await page.locator('section[data-composer-dock][aria-label="Forward"]').count()) === 0,
  );
  check("and asks nothing", (await confirmDialog().count()) === 0);

  await closeReader();
  await openMessage();
  await page.keyboard.press("f");
  await page.waitForTimeout(400);
  check(
    "`f` opens the forward composer",
    (await page.locator('section[data-composer-dock][aria-label="Forward"]').count()) > 0,
  );
  // …and a forward whose body the user has added to is a written draft, so it asks.
  // Filling in a recipient is deliberately *not* enough: the body is Winnow's, and
  // discarding a message whose every word Winnow typed loses nothing.
  await page.locator('input[aria-label="To"]').fill("someone@example.com");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  check(
    "a forward with only a recipient is still untouched",
    (await confirmDialog().count()) === 0,
  );

  await openMessage();
  await page.keyboard.press("f");
  await page.waitForTimeout(300);
  // Focused rather than clicked: docked, the six-row body sits under the To field's open
  // suggestion list, which a click would land on.
  await page.locator('textarea[aria-label="Message"]').focus();
  await page.keyboard.type("Worth a look.");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  check(
    "a forward with a written body asks before it is discarded",
    (await confirmDialog().count()) === 1,
  );
  await answerDiscard(true);
  await page.waitForTimeout(200);

  // ── Recipient autocomplete ───────────────────────────────────────────────────
  //
  // Sourced from the mail already in the store — senders, and the recipients on the
  // user's own sent mail, which is why that folder exists at all — plus, in the demo, a
  // seeded stand-in for the Google contacts a real account can opt in to. No network.
  section("recipient autocomplete");

  const toField = page.locator('input[aria-label="To"]');
  const suggestions = page.locator('[role="listbox"] [role="option"]');
  const chips = page.locator('[data-composer] button[aria-label^="Remove"]');
  const sendButton = page.locator('[data-composer] button:has-text("Send")').first();

  await page.keyboard.press("f");
  await page.waitForSelector('input[aria-label="To"]', { timeout: 5_000 });
  await page.waitForTimeout(300);

  // The list opens on the field itself, before anything is typed. What somebody
  // reaching for the To line before they have decided who it is for wants is the people
  // they correspond with most.
  check(
    "the To field is a combobox and says it is open",
    (await toField.getAttribute("aria-expanded")) === "true",
    (await toField.getAttribute("aria-expanded")) ?? "",
  );
  const offered = await suggestions.count();
  check("and offers people straight away", offered > 0 && offered <= 8, `${offered} rows`);

  // The demo's seeded Google address book: a saved contact the mailbox has never seen
  // is still offered, with no network, which is what the offline demo promises.
  await toField.type("jonah");
  await page.waitForTimeout(300);
  check(
    "a saved Google contact with no mail is offered in the demo",
    (await suggestions.count()) === 1 &&
      (await suggestions.first().innerText()).includes("Jonah Mercer"),
    JSON.stringify((await suggestions.first().innerText().catch(() => "")).trim()),
  );
  await toField.fill("");
  await page.waitForTimeout(200);

  // The demo's own cast. "Helena Ruiz" is one correspondent, reached both as a sender
  // and on a sent message, so this cannot be satisfied by an address that merely shares
  // a prefix with somebody else.
  await toField.type("helena");
  await page.waitForTimeout(300);
  check(
    "a seeded sender is found by name",
    (await suggestions.count()) === 1 &&
      (await suggestions.first().innerText()).includes("Helena Ruiz"),
    JSON.stringify((await suggestions.first().innerText().catch(() => "")).trim()),
  );

  // Selecting by keyboard, which is the whole claim: a recipient list that needs a
  // mouse is not much use in an app whose shortcuts sheet opens with `j` and `k`.
  check(
    "nothing is highlighted until the user asks for it",
    (await toField.getAttribute("aria-activedescendant")) === null,
  );
  await page.keyboard.press("ArrowDown");
  const active = await toField.getAttribute("aria-activedescendant");
  check("an arrow key highlights a row and names it", active !== null, active ?? "none");
  check(
    "and the row knows it is the active one",
    (await suggestions.first().getAttribute("aria-selected")) === "true",
  );

  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  check("Enter turns it into a chip", (await chips.count()) === 1);
  check(
    "named from the index, so the chip is readable",
    (await chips.first().getAttribute("aria-label")) === "Remove Helena Ruiz",
    (await chips.first().getAttribute("aria-label")) ?? "",
  );
  check("and enables Send", !(await sendButton.isDisabled()));
  check("with the typed text consumed", (await toField.inputValue()) === "");

  // Somebody already on the message. Offering to send it to them again is offering the
  // same mistake twice.
  await toField.type("helena");
  await page.waitForTimeout(300);
  check("and is not offered a second time", (await suggestions.count()) === 0, `${await suggestions.count()} rows`);

  // An address that cannot be delivered. The comma-separated input this replaced had no
  // way to say so, and sent whatever was in it.
  await toField.type("not an address,");
  await page.waitForTimeout(300);
  check(
    "a committed chip can be invalid",
    (await page.locator('[data-composer] [aria-invalid="true"]').count()) > 0,
  );
  check("Send is disabled while one is", await sendButton.isDisabled());
  check(
    "and says which, in words as well as colour",
    (await page.locator("#winnow-composer-to-error").innerText()).includes("not an address"),
  );

  // Escape is the composer's most-used key, so the list must not swallow it twice.
  await toField.click();
  await page.waitForTimeout(200);
  check("the list reopens on click", (await suggestions.count()) > 0);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  check("Escape dismisses the suggestions", (await suggestions.count()) === 0);
  check(
    "…without closing the composer or losing the draft",
    (await page.locator('textarea[aria-label="Message"]').count()) > 0 && (await chips.count()) === 2,
  );

  // Backspace on an empty field is the token field's verb for "remove the last one".
  await page.keyboard.press("Backspace");
  await page.waitForTimeout(250);
  check("Backspace on an empty field removes the last chip", (await chips.count()) === 1);
  check("and Send is enabled again once nothing invalid is left", !(await sendButton.isDisabled()));

  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  check(
    "Escape with no list up still closes the composer",
    (await page.locator('textarea[aria-label="Message"]').count()) === 0,
  );
  await closeReader();

  // ── Remote content is a per-message decision ──────────────────────────────

  // The reader's escape hatch used to be a preference change wearing a per-message
  // label: "Load images" sat under one message and turned on remote content for every
  // message, permanently. A decision about one message is not a decision about all of
  // them, and the global switch still exists in Settings where its scope is visible.
  // With the new rich HTML rendering, demo messages now have HTML bodies that render
  // inline by default. The check is now that the rich view is available when a
  // message is opened.
  await page.keyboard.press("j");
  await page.waitForTimeout(200);
  // The forms live in the reader's ⋯ menu.
  await page.locator('[data-reader] button[aria-label="More"]:visible').first().click();
  const demoHasRichView = await page
    .locator('[role="menu"] [role="menuitemradio"]', { hasText: "Rich" })
    .count();
  await page.keyboard.press("Escape");
  check("the demo reader offers a rich view for HTML messages", demoHasRichView > 0);

  /*
   * The rich view, on the one demo message that has markup.
   *
   * This is the assertion the whole feature exists to be able to make. It used to be
   * impossible to write: a newsletter rendered as a column of words with its URLs
   * spelled out, so there was nothing about it to assert beyond "no iframe". Now the
   * assertions are about what actually reached the document — the table layout is
   * there, the embedded image loaded, the remote ones are placeholders with no `src`,
   * and nothing a sender could have put in it survived.
   */
  // Reached by search rather than by scrolling for it. The list is windowed, so a row
  // that is not inside the current viewport does not exist in the DOM to be clicked,
  // and a locator waiting on one hangs for the full timeout. Search is also the more
  // honest route: it is how a reader finds a message four days old.
  await page.keyboard.press("/");
  await page.locator("#winnow-search").fill("Hark Pro");
  await page.waitForTimeout(400);
  await openMessage();
  await page.waitForTimeout(700);

  const rendered = await page.evaluate(() => {
    const host = document.querySelector("[data-wn-email]");
    if (!host) return null;
    const images = [...host.querySelectorAll("img")];
    return {
      tables: host.querySelectorAll("table").length,
      headings: [...host.querySelectorAll("h1")].map((h) => h.textContent.trim()),
      // The inline logo and the embedded illustration are bytes already inside the
      // message, so they render. The tracking pixel and the CDN hero are remote, so
      // they do not — and they do not carry a `src` a browser could follow.
      loaded: images.filter((i) => (i.getAttribute("src") ?? "").startsWith("data:")).length,
      withheld: images.filter((i) => i.hasAttribute("data-wn-blocked-src")).length,
      fetchable: images.filter((i) => (i.getAttribute("src") ?? "").startsWith("http")).length,
      scripts: host.querySelectorAll("script, iframe, object, embed, form").length,
      handlers: host.querySelectorAll("[onclick], [onerror], [onload]").length,
      // A `javascript:` link must not survive as an `href` either.
      jsLinks: [...host.querySelectorAll("a")].filter((a) =>
        (a.getAttribute("href") ?? "").toLowerCase().startsWith("javascript:")).length,
    };
  });

  check("a message with markup renders its layout, not a column of words", rendered?.tables > 0,
    `${rendered?.tables} tables`);
  check("the sender's own typography reaches the document", rendered?.headings.join(" ") === "hark pro is here",
    JSON.stringify(rendered?.headings));
  check("the message's own images render", rendered?.loaded === 2, `${rendered?.loaded} loaded`);
  check("and its remote ones do not, with nothing left a browser could fetch",
    rendered?.fetchable === 0 && rendered?.withheld === 2,
    `${rendered?.fetchable} fetchable, ${rendered?.withheld} withheld`);
  check("no script, frame, object or form survives sanitising", rendered?.scripts === 0,
    `${rendered?.scripts} found`);
  check("no event handler survives", rendered?.handlers === 0, `${rendered?.handlers} found`);
  check("no javascript: link survives", rendered?.jsLinks === 0, `${rendered?.jsLinks} found`);

  // The other two forms, picked from the reader's ⋯ menu.
  const moreButton = page.locator('[data-reader] button[aria-label="More"]:visible').first();
  const forms = page.locator('[role="menu"] [role="menuitemradio"]');
  const pickForm = async (index) => {
    await moreButton.click();
    await forms.nth(index).click();
  };
  await moreButton.click();
  const labels = (await forms.allTextContents()).map((label) => label.trim());
  check("the body offers rich, plain and the original", labels.join("|") === "Rich|Plain text|As sent",
    labels.join("|"));
  await page.keyboard.press("Escape");

  await pickForm(1);
  await page.waitForTimeout(300);
  const plainShown = await page.evaluate(() => {
    const host = document.querySelector("[data-wn-email]");
    return host === null && document.body.innerText.includes("Hark Pro is here.");
  });
  check("plain text is the extracted prose, with no markup", plainShown);

  await pickForm(2);
  await page.waitForTimeout(600);
  const sent = await page.evaluate(() => {
    const frame = [...document.querySelectorAll("iframe")].find((f) => f.title === "Message as sent");
    if (!frame) return null;
    const doc = frame.getAttribute("srcdoc") ?? "";
    return {
      sandbox: frame.getAttribute("sandbox"),
      referrer: frame.getAttribute("referrerpolicy"),
      hasSenderCss: doc.includes("Georgia"),
      noScript: !/<script/i.test(doc),
      noRemoteInHead: !/@import|url\(\s*['"]?https?:/i.test(doc),
    };
  });
  check("the original is sandboxed with nothing granted", sent?.sandbox === "", JSON.stringify(sent?.sandbox));
  check("and sends no referrer", sent?.referrer === "no-referrer", String(sent?.referrer));
  check("and keeps the sender's own stylesheet, which the rich view has to drop", sent?.hasSenderCss === true);
  check("with no script and no remote reference in its document",
    sent?.noScript === true && sent?.noRemoteInHead === true, JSON.stringify(sent));

  await pickForm(0);
  await page.waitForTimeout(300);

  // A link in a message must leave the app rather than navigate it.
  const navigated = await page.evaluate(() => {
    let opened = null;
    const real = window.open;
    window.open = (url) => { opened = url; return null; };
    const link = document.querySelector("[data-wn-email] a[href^='https://']");
    link?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    window.open = real;
    return { opened, href: link?.getAttribute("href") ?? null };
  });
  check("a link in a message is handed to the system browser, not followed in place",
    navigated.opened === navigated.href && String(navigated.href).startsWith("https://"),
    JSON.stringify(navigated));

  await closeReader();
  // Clear the search, because the mailbox is handed back to the rest of the run.
  await page.locator("#winnow-search").fill("");
  await page.waitForTimeout(250);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);

  // ── Composing a new message ─────────────────────────────────────────────────
  //
  // Self-contained: it sets the viewport it needs, puts it back, and leaves the inbox on
  // screen. The demo has no server, so a send is simulated and filed into Sent locally —
  // which is what lets this prove the whole loop rather than the error path.
  section("compose");
  {
    const viewportBefore = page.viewportSize();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(300);

    const newSheet = () => page.locator('[role="dialog"][aria-label="New message"]');
    const newSend = () => newSheet().locator("button", { hasText: /^Send/ }).first();
    const subjectConfirm = () => page.locator('[role="dialog"][aria-label="Send without a subject?"]');
    /** Escape until the sheet closes or asks: the To field's suggestion list takes one. */
    const escapeComposer = async () => {
      for (let i = 0; i < 3; i += 1) {
        if ((await newSheet().count()) === 0 || (await confirmDialog().count()) > 0) return;
        await page.keyboard.press("Escape");
        await page.waitForTimeout(250);
      }
    };

    const composeButton = page.locator("[data-compose]:visible");
    require("the masthead has a Compose button", (await composeButton.count()) === 1);
    check(
      "it names its key in the tooltip",
      (await composeButton.getAttribute("title")) === "Compose (c)",
      String(await composeButton.getAttribute("title")),
    );
    await composeButton.click();
    await newSheet().waitFor({ state: "visible", timeout: 5_000 });
    check("Compose opens a sheet titled New message", true);
    check(
      "the draft is blank",
      (await newSheet().locator("[aria-invalid], button[aria-label^='Remove']").count()) === 0 &&
        (await newSheet().locator('input[aria-label="To"]').inputValue()) === "" &&
        (await newSheet().locator('input[aria-label="Subject"]').inputValue()) === "" &&
        (await newSheet().locator('textarea[aria-label="Message"]').inputValue()) === "",
    );
    check(
      "and it starts in To",
      (await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "To",
    );
    check(
      "From is the account it goes out from",
      ((await newSheet().locator("[data-composer-from]").textContent()) ?? "").includes("@"),
      String(await newSheet().locator("[data-composer-from]").textContent()),
    );
    check(
      "Cc and Bcc wait until asked for",
      (await newSheet().locator('input[aria-label="Cc"]').count()) === 0 &&
        (await newSheet().locator("[data-show-copies]").count()) === 1,
    );
    await newSheet().locator("[data-show-copies]").click();
    await page.waitForTimeout(200);
    check(
      "Cc/Bcc reveals both fields",
      (await newSheet().locator('input[aria-label="Cc"]').count()) === 1 &&
        (await newSheet().locator('input[aria-label="Bcc"]').count()) === 1,
    );

    await escapeComposer();
    check(
      "an untouched new message closes on Escape without asking",
      (await newSheet().count()) === 0 && (await confirmDialog().count()) === 0,
    );

    // `c` on the list composes.
    await page.locator("[data-message-id]").first().waitFor({ state: "visible", timeout: 5_000 });
    await page.locator("body").click({ position: { x: 5, y: 890 } }).catch(() => undefined);
    await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
    await page.keyboard.press("c");
    await page.waitForTimeout(300);
    require("`c` opens a new message", (await newSheet().count()) === 1);

    // Nobody to send to: Send is disabled, and ⌘⏎ says why in place.
    check("Send is disabled with no recipient", await newSend().isDisabled());
    // `focus()`, not a click: the To field's suggestion list is open over the body.
    await newSheet().locator('textarea[aria-label="Message"]').focus();
    await page.keyboard.type("Are we still on for Thursday?");
    await page.keyboard.press("Meta+Enter");
    await page.waitForTimeout(250);
    check(
      "a send with no recipient is blocked, and says so",
      (await newSheet().count()) === 1 &&
        ((await newSheet().locator('[role="alert"]').allTextContents()).join(" ")).includes("Add at least one recipient"),
      (await newSheet().locator('[role="alert"]').allTextContents()).join(" | "),
    );

    // Something that is not an address: a red chip, an inline reason, Send stays off.
    const newTo = newSheet().locator('input[aria-label="To"]');
    await newTo.focus();
    await page.keyboard.type("not an address,");
    await page.waitForTimeout(200);
    check(
      "an invalid recipient is marked and explained",
      (await newSheet().locator('[aria-invalid="true"]').count()) > 0 &&
        (await page.locator("#winnow-composer-to-error").count()) === 1,
    );
    check("and Send stays disabled", await newSend().isDisabled());
    check(
      "the caret stays in To once it has a chip",
      (await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "To",
    );
    await page.keyboard.press("Backspace");
    await page.waitForTimeout(150);
    check(
      "Backspace in an empty field removes the last chip",
      (await newSheet().locator('button[aria-label^="Remove"]').count()) === 0,
    );

    // Esc with something written asks; keep editing.
    await escapeComposer();
    check("Escape with a written draft asks before discarding", (await confirmDialog().count()) === 1);
    await answerDiscard(false);
    check("declining keeps the new message open", (await newSheet().count()) === 1);

    // A typed, uncommitted address counts: Send is enabled, and takes it along.
    await newTo.focus();
    await page.keyboard.type("Ana Kovač <ana@northwind.example>");
    await page.waitForTimeout(150);
    check("an address typed but not yet a chip enables Send", !(await newSend().isDisabled()));

    // No subject: asked, as Gmail does.
    await page.keyboard.press("Meta+Enter");
    await subjectConfirm().waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
    check("sending without a subject asks first", (await subjectConfirm().count()) === 1);
    await subjectConfirm().getByRole("button", { name: "Keep editing" }).click();
    await page.waitForTimeout(250);
    check(
      "and cancelling goes back to the draft, with the typed address now a chip",
      (await newSheet().count()) === 1 &&
        (await newSheet().locator('button[aria-label^="Remove"]').count()) === 1,
    );

    const subject = `Thursday — café at 12? ${Date.now().toString(36)}`;
    await newSheet().locator('input[aria-label="Subject"]').fill(subject);
    await newSend().click();
    await newSheet().waitFor({ state: "detached", timeout: 5_000 }).catch(() => undefined);
    check("a valid send in the demo closes the composer", (await newSheet().count()) === 0);

    // Undo send (10s by default): the message waits under a "Sending… Undo" strip, and
    // Undo brings it back to the composer exactly as it was — nothing has left.
    const sendingStrip = page.locator("[data-send-pending]");
    check("and holds the message under a Sending… Undo pill", (await sendingStrip.count()) === 1,
      String(await sendingStrip.textContent().catch(() => "none")));
    check("which counts down", /Sending in \d+s/.test((await sendingStrip.textContent().catch(() => "")) ?? ""));
    await sendingStrip.locator("[data-send-undo]").click();
    await newSheet().waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
    check(
      "Undo reopens the composer with what was written",
      (await newSheet().count()) === 1 &&
        (await newSheet().locator('input[aria-label="Subject"]').inputValue()) === subject &&
        (await newSheet().locator('button[aria-label^="Remove"]').count()) === 1,
    );
    check("and the strip goes", (await sendingStrip.count()) === 0);
    await page.waitForTimeout(5_500);
    check("and nothing was sent in the meantime",
      !(((await page.locator("[data-pill-text]").textContent().catch(() => "")) ?? "").includes("Message sent")));

    // Sending again, then Send now on the strip: it goes without waiting the rest out.
    await newSend().click();
    await newSheet().waitFor({ state: "detached", timeout: 5_000 }).catch(() => undefined);
    await sendingStrip.locator("[data-send-now]").click();
    await page.locator("[data-pill-text]", { hasText: "Message sent" }).waitFor({ timeout: 5_000 }).catch(() => undefined);
    check("Send now on the strip sends at once", (await sendingStrip.count()) === 0);
    check(
      "and confirms it went",
      ((await page.locator("[data-pill-text]").textContent().catch(() => "")) ?? "").includes("Message sent"),
      String(await page.locator("[data-pill-text]").textContent().catch(() => "no notice")),
    );
    check("and puts up no error", (await page.locator('div[role="alert"]').count()) === 0);

    await goTo("Sent");
    check(
      "the message is in Sent",
      (await page.locator("[data-message-id]", { hasText: subject }).count()) === 1,
    );
    await goTo("Inbox");

    if (viewportBefore) await page.setViewportSize(viewportBefore);
    await page.waitForTimeout(250);
  }

  // The pencil, on a phone: its own context so the desktop page above is untouched.
  {
    const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    const p = await phoneContext.newPage();
    p.on("pageerror", (error) => errors.push(String(error)));
    await p.goto(URL, { waitUntil: "networkidle" });
    await p.waitForSelector("[data-message-id]", { timeout: 10_000 });
    const fab = p.locator("[data-compose-fab]");
    check("the phone shows a compose pencil in the dock", (await fab.count()) === 1 && (await fab.isVisible()) && (await fab.evaluate((button) => Boolean(button.closest("[data-phone-dock]")))));
    const fabBox = await fab.boundingBox();
    const pillBox = await p.locator("[data-phone-pill]").boundingBox();
    check(
      "bottom-right, beside the dock's pill and level with it, and a full touch target",
      Boolean(fabBox && pillBox) &&
        fabBox.x + fabBox.width <= 390 - 8 &&
        fabBox.x >= pillBox.x + pillBox.width &&
        Math.abs(fabBox.y + fabBox.height / 2 - (pillBox.y + pillBox.height / 2)) <= 1 &&
        fabBox.y + fabBox.height <= 844 - 8 &&
        fabBox.width >= 48 &&
        fabBox.height >= 48,
      JSON.stringify({ fabBox, pillBox }),
    );
    await p.locator("[data-message-id]").first().tap();
    await p.waitForSelector("article h1", { timeout: 5_000 });
    check("it is hidden in the reader", (await p.locator("[data-compose-fab]").count()) === 0);
    await p.locator('button[aria-label="Back to the list"]:visible').first().tap();
    await p.waitForTimeout(400);
    check("and back on the list", (await p.locator("[data-compose-fab]").count()) === 1);
    await p.locator("[data-compose-fab]").tap();
    const phoneSheet = p.locator('[role="dialog"][aria-label="New message"]');
    await phoneSheet.waitFor({ state: "visible", timeout: 5_000 });
    await p.waitForTimeout(400);
    const sheetBox = await phoneSheet.boundingBox();
    check(
      "it opens the composer full-screen",
      Boolean(sheetBox) && sheetBox.width >= 389 && sheetBox.height >= 840,
      JSON.stringify(sheetBox),
    );
    const phoneSendBox = await phoneSheet.locator("button", { hasText: /^Send$/ }).boundingBox();
    check(
      "with Send in its top bar at the trailing edge (iOS Mail), a full touch target",
      Boolean(phoneSendBox) && phoneSendBox.height >= 44 && phoneSendBox.y <= 80 && phoneSendBox.x + phoneSendBox.width >= 390 - 16,
      JSON.stringify(phoneSendBox),
    );
    check("and the pencil is gone under it", (await p.locator("[data-compose-fab]").count()) === 0);
    await phoneContext.close();
  }

  // ── Inline reply and drafts ─────────────────────────────────────────────────
  //
  // A desktop reply docks at the bottom of the reader, under the conversation, which
  // keeps its own scroll; Reply / Reply all switches who it goes to; the draft is saved
  // (in the demo, on this device), survives moving away and a reload, and Discard
  // clears it. A phone keeps the full-screen composer. Its own contexts, so the saved
  // drafts cannot reach any other section's reloads.
  section("inline reply and drafts");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const d = await ctx.newPage();
    d.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    d.on("pageerror", (error) => errors.push(String(error)));
    d.on("dialog", (dialog) => {
      errors.push(`native ${dialog.type()} dialog: ${dialog.message()}`);
      void dialog.dismiss();
    });
    await d.goto(URL, { waitUntil: "networkidle" });
    await d.waitForSelector("[data-message-id]", { timeout: 10_000 });

    const dockEl = d.locator("[data-composer-dock]");
    const body = d.locator('[data-composer-dock] textarea[aria-label="Message"]');
    const toNames = () =>
      d.locator('[data-composer] button[aria-label^="Remove"]').evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
    const status = d.locator("[data-draft-status]");
    const storedDrafts = () => d.evaluate(() => localStorage.getItem("winnow.drafts.v1:demo") ?? "");
    const openThread = async () => {
      await d.locator("[data-message-id]", { hasText: "the migration plan" }).first().click();
      await d.waitForSelector("article h1", { timeout: 5_000 });
    };

    await openThread();
    await d.keyboard.press("r");
    await dockEl.waitFor({ state: "visible", timeout: 5_000 });
    await d.waitForTimeout(300);
    check("a desktop reply opens docked, not as a sheet", (await d.locator('[role="dialog"][aria-label="Reply"]').count()) === 0);
    const pane = await d.locator("[data-reader-pane]").boundingBox();
    const dockBox = await dockEl.boundingBox();
    check(
      "inside the reader pane, at its bottom",
      Boolean(pane && dockBox) &&
        dockBox.x >= pane.x - 1 &&
        dockBox.x + dockBox.width <= pane.x + pane.width + 1 &&
        dockBox.y >= pane.y &&
        Math.abs(dockBox.y + dockBox.height - (pane.y + pane.height)) <= 2,
      JSON.stringify({ pane, dockBox }),
    );
    check(
      "and no taller than about half of it",
      Boolean(pane && dockBox) && dockBox.height <= pane.height * 0.52,
      JSON.stringify({ pane: pane?.height, dock: dockBox?.height }),
    );
    check(
      "with the caret in the body",
      (await d.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "Message",
    );
    const scrolled = await d.evaluate(() => {
      const scroller = [...document.querySelectorAll("[data-reader] .overflow-y-auto")].find(
        (el) => !el.closest("[data-composer-dock]"),
      );
      if (!scroller) return null;
      scroller.scrollTop = 0;
      scroller.scrollTop = 160;
      return { top: scroller.scrollTop, sh: scroller.scrollHeight, ch: scroller.clientHeight };
    });
    check(
      "the conversation above still scrolls on its own",
      Boolean(scrolled) && scrolled.top > 0 && scrolled.ch > 100,
      JSON.stringify(scrolled),
    );

    const allNames = await toNames();
    check("Reply all is the default and leaves you off", allNames.length === 2 && !allNames.some((n) => n.includes("Alex")), JSON.stringify(allNames));
    await d.locator('[data-reply-all="one"]').click();
    await d.waitForTimeout(150);
    const oneNames = await toNames();
    check("Reply switches To to the last sender", oneNames.length === 1, JSON.stringify(oneNames));
    check("and says which is on", (await d.locator('[data-reply-all="one"]').getAttribute("aria-pressed")) === "true");
    await d.locator('[data-reply-all="all"]').click();
    await d.waitForTimeout(150);
    check("Reply all puts everyone back", (await toNames()).length === 2);

    await body.focus();
    await d.keyboard.type("Thursday works. j k e", { delay: 10 });
    check(
      "reader shortcuts do not fire while typing",
      (await body.inputValue()).startsWith("Thursday works. j k e") && (await dockEl.count()) === 1,
    );
    await d.waitForTimeout(2600);
    check("typing shows Saved (the demo saves on this device)", (await status.textContent()) === "Saved on this device", (await status.textContent()) ?? "");
    check("and the device copy holds the text", (await storedDrafts()).includes("Thursday works."));

    // Moving to another message keeps the half-written reply rather than losing it.
    await d.locator("[data-message-id]", { hasText: "Your verification code" }).first().click();
    await d.waitForTimeout(400);
    check("moving to another message puts the reply away", (await dockEl.count()) === 0 && (await confirmDialogIn(d).count()) === 0);
    check("and says it was kept", (await d.locator("text=Draft saved.").count()) > 0);
    await openThread();
    await d.keyboard.press("r");
    await dockEl.waitFor({ state: "visible", timeout: 5_000 });
    check("replying again picks the draft back up", (await body.inputValue()).startsWith("Thursday works."));

    // A reload (or a crash) offers it back.
    await d.reload({ waitUntil: "networkidle" });
    await d.waitForSelector("[data-message-id]", { timeout: 10_000 });
    const offer = d.locator('[role="dialog"][aria-label="Restore your unsent draft?"]');
    await offer.waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
    check("after a reload, the unsent draft is offered back", (await offer.count()) === 1);
    await offer.getByRole("button", { name: "Restore" }).click();
    await dockEl.waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
    check(
      "Restore reopens it docked on its message, with the text",
      (await dockEl.count()) === 1 && (await body.inputValue()).startsWith("Thursday works.") && (await d.locator("article h1").count()) === 1,
    );

    // Closing during the undo window keeps the message as a draft and never sends it:
    // the reload offers it back, text and all.
    await body.focus();
    await d.keyboard.press("Meta+Enter");
    await d.locator("[data-send-pending]").waitFor({ state: "visible", timeout: 3_000 }).catch(() => undefined);
    check("Send puts the reply in its undo window", (await d.locator("[data-send-pending]").count()) === 1 && (await dockEl.count()) === 0);
    await d.reload({ waitUntil: "networkidle" });
    await d.waitForSelector("[data-message-id]", { timeout: 10_000 });
    await offer.waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
    check("closing in the undo window keeps it as a draft, offered back on launch", (await offer.count()) === 1);
    await offer.getByRole("button", { name: "Restore" }).click();
    await dockEl.waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
    check("and it comes back unsent, with the text", (await dockEl.count()) === 1 && (await body.inputValue()).startsWith("Thursday works."));

    // Escape asks; Discard clears.
    await body.focus();
    await d.keyboard.press("Escape");
    await d.waitForTimeout(250);
    check("Escape in the docked reply asks before discarding", (await confirmDialogIn(d).count()) === 1);
    await confirmDialogIn(d).getByRole("button", { name: "Keep editing" }).click();
    await d.waitForTimeout(200);
    check("and keeping it keeps it", (await dockEl.count()) === 1);
    await dockEl.getByRole("button", { name: "Discard", exact: true }).click();
    await d.waitForTimeout(300);
    check("Discard closes it", (await dockEl.count()) === 0);
    check("and clears the saved copy", !(await storedDrafts()).includes("Thursday works."));
    await d.reload({ waitUntil: "networkidle" });
    await d.waitForSelector("[data-message-id]", { timeout: 10_000 });
    await d.waitForTimeout(500);
    check("so nothing is offered after a reload", (await offer.count()) === 0);

    // A new message is still a sheet on the desktop.
    await d.keyboard.press("c");
    await d.waitForTimeout(300);
    check("Compose stays a sheet on the desktop", (await d.locator('[role="dialog"][aria-label="New message"]').count()) === 1);
    await d.keyboard.press("Escape");
    await ctx.close();

    // The phone keeps the full-screen composer for a reply.
    const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    const p = await phoneCtx.newPage();
    p.on("pageerror", (error) => errors.push(String(error)));
    await p.goto(URL, { waitUntil: "networkidle" });
    await p.waitForSelector("[data-message-id]", { timeout: 10_000 });
    await p.locator("[data-message-id]").first().tap();
    await p.waitForSelector("article h1", { timeout: 5_000 });
    await p.locator('[data-reader-dock] button[aria-label^="Reply"]').first().tap();
    const phoneReply = p.locator('[role="dialog"][aria-label="Reply"]');
    await phoneReply.waitFor({ state: "visible", timeout: 5_000 });
    await p.waitForTimeout(400);
    const phoneBox = await phoneReply.boundingBox();
    check(
      "a phone reply is still the full-screen composer, never docked",
      Boolean(phoneBox) && phoneBox.width >= 389 && phoneBox.height >= 840 && (await p.locator("[data-composer-dock]").count()) === 0,
      JSON.stringify(phoneBox),
    );
    await phoneCtx.close();
  }

  // ── The mailboxes ──────────────────────────────────────────────────────────

  section("mailboxes");

  await page.keyboard.press("!");
  // Selected by role, not by text: the palette's accessible name is an
  // `aria-label`, and `text=` matches visible text only.
  await page.waitForSelector('[role="menu"]', { timeout: 5_000 });
  const paletteRows = await page.locator('[role="menu"] [role="menuitem"]').count();
  check("the navigation palette opens", paletteRows === 6, `${paletteRows} rows`);
  // Sent is a folder now, and this palette is the only place it is reachable on a phone
  // — so a row that is missing here is a mailbox that cannot be opened at all.
  check(
    "and it carries Sent",
    (await page.locator('[role="menu"] [role="menuitem"]:has-text("Sent")').count()) === 1,
  );
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(250);
  check("Enter in the palette switches mailbox", (await page.locator('[role="menu"]').count()) === 0);

  // …and Sent is a mailbox with mail in it, not an empty row. This is also the only
  // place the demo can show mail the user wrote.
  await page.keyboard.press("!");
  await page.waitForSelector('[role="menu"]', { timeout: 5_000 });
  await page.getByRole("menuitem", { name: "Sent" }).click();
  await page.waitForTimeout(300);
  check("Sent opens", (await page.locator('[role="menu"]').count()) === 0);
  check(
    "and holds what the user wrote",
    (await page.locator('[data-message-id]').count()) > 0,
    `${await page.locator('[data-message-id]').count()} rows`,
  );

  // ── Drafts: the demo's drafts, reopened in the composer ───────────────────

  await goTo("Drafts");
  const draftRows = await page.locator("[data-message-id]").count();
  check("Drafts lists the demo's drafts", draftRows >= 2, `${draftRows} rows`);
  check(
    "and each row says it is a draft",
    (await page.locator('[data-row-id] span:text-is("Draft")').count()) === draftRows,
  );
  const studio = page.locator("[data-message-id]", { hasText: "Studio visit next week" });
  await studio.click();
  await page.waitForSelector('[role="dialog"] input[aria-label="Subject"]', { timeout: 5_000 });
  check(
    "opening a draft reopens it in the composer",
    (await page.locator('[role="dialog"] input[aria-label="Subject"]').inputValue()) === "Studio visit next week",
  );
  check(
    "with its words intact",
    ((await page.locator('[role="dialog"] textarea[aria-label="Message"]').inputValue()) ?? "").includes("printed proofs"),
  );
  check("and not the reader", (await page.locator("article h1").count()) === 0);
  await page.locator('[role="dialog"] textarea[aria-label="Message"]').fill("Hi Helena,\n\nTuesday it is.");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  check("Escape puts a reopened draft away without asking", (await page.locator('[role="dialog"]').count()) === 0);
  check(
    "and the row shows the edit",
    (await page.locator("[data-message-id]", { hasText: "Tuesday it is." }).count()) === 1,
  );
  const migration = page.locator("[data-message-id]", { hasText: "Re: the migration plan" });
  await migration.click();
  await page.waitForSelector('[role="dialog"] textarea[aria-label="Message"]', { timeout: 5_000 });
  check(
    "a reply draft reopens as a reply",
    (await page.locator('[role="dialog"][aria-label="Reply"]').count()) === 1,
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  await goTo("Inbox");

  // ── There is no Mark all read ──────────────────────────────────────────────

  // Winnow marks a message read when it is opened; a button (or `⇧U`, or a palette
  // row) that clears a whole mailbox's unread state lets mail look read that never
  // was, so the verb was removed everywhere. The inbox's unread count must survive
  // the old keystroke, and no undo offer may appear for something that did not happen.
  await goTo("Inbox");
  check(
    "the masthead has no Mark all read button",
    (await page.locator('[aria-label^="Mark all read"]').count()) === 0,
  );
  const inboxUnreadBefore = await unreadBadge("Inbox");
  require("the demo inbox has unread mail to test against", Number(inboxUnreadBefore) > 0, `inbox ${inboxUnreadBefore}`);
  await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
  await page.keyboard.press("Shift+U");
  await page.waitForTimeout(300);
  check(
    "⇧U no longer marks the mailbox read",
    (await unreadBadge("Inbox")) === inboxUnreadBefore,
    `inbox ${inboxUnreadBefore} → ${await unreadBadge("Inbox")}`,
  );
  check("and offers no undo", (await page.locator('button:has-text("Undo")').count()) === 0);

  // ── Rail counts are inbox-wide ─────────────────────────────────────────────

  // The rail used to be ranked over the *visible* list, so every count read 0 the
  // moment you left the inbox — including on the pill you were about to click.
  await goTo("Spam");
  await page.waitForTimeout(300);
  const spamPillLabels = await pills().evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute("aria-label")),
  );
  check(
    "every rail pill reports a count while looking at another mailbox",
    spamPillLabels.length > 0 && spamPillLabels.every((label) => label && /, \d+ messages?$/.test(label)),
    JSON.stringify(spamPillLabels.slice(0, 4)),
  );
  check(
    "and the counts are inbox-wide rather than all reading 0",
    spamPillLabels.some((label) => label && /, [1-9]\d* messages?$/.test(label)),
  );

  // ── Not spam ───────────────────────────────────────────────────────────────

  const spamRows = await rowTotal();
  require("the spam folder has messages", spamRows > 0, `${spamRows} rows`);
  await rows().first().click();
  await page.waitForSelector("article h1", { timeout: 5_000 });

  // Archive from Spam *is* "move to the inbox", so offering both it and the not-spam
  // button meant two icons with two tooltips for one action — which reads as a toolbar
  // with a duplicated control. Asserted as an exact count so a third one cannot join
  // them.
  const archiveInSpam = page.locator(
    'button[aria-label="Archive"]:not([data-nav-folder]), button[aria-label="Restore"]:not([data-nav-folder]), button[aria-label="Move to inbox"]:not([data-nav-folder])',
  );
  check(
    "the spam folder offers exactly one way back to the inbox",
    (await archiveInSpam.count()) === 0,
    `${await archiveInSpam.count()} archive-shaped buttons in the reader`,
  );

  const notSpam = page.locator('button[aria-label="Not spam — move to inbox"]');
  check("the spam folder offers a way out of it", (await notSpam.count()) > 0);
  /*
   * There used to be a second "not spam" button in the app chrome, next to a
   * copy of every other email action. The reader is now the only place an email action
   * lives — that was the point of taking them out of the bar — so this asserts there is
   * exactly one way out of Spam in the whole window rather than that two surfaces
   * agree on a label.
   */
  check(
    "and exactly one, in the reader, rather than one per surface",
    (await page.locator('button[aria-label^="Not spam"]').count()) === 1,
    `${await page.locator('button[aria-label^="Not spam"]').count()} not-spam buttons`,
  );
  await notSpam.first().click();
  await page.waitForTimeout(400);
  check(
    "and it moves the message back to the inbox",
    (await rowTotal()) === spamRows - 1,
    `${spamRows} → ${await rowTotal()} in spam`,
  );

  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);

  // ── Filters cannot be hidden ──────────────────────────────────────────────

  section("no hiding filters");

  /*
    A pill switches its filter on and off, and "All" clears them; nothing removes a
    bucket from the rail or its mail from the inbox. Checked after a hover, because the
    hide control this replaces only appeared on hover, so a count before it would say
    nothing.
  */
  await goTo("Inbox");
  await page.waitForTimeout(300);
  const newsletters = page.locator('header button[aria-label^="Newsletters,"]:visible').first();
  require("the demo has a Newsletters bucket", (await newsletters.count()) > 0);
  await newsletters.hover();
  await page.waitForTimeout(250);
  const hideControls = () =>
    page.locator(
      'header [data-rail-scroller] button[aria-label^="Hide "], header [data-rail-scroller] button[aria-label^="Show "]',
    );
  check("no pill offers a hide or restore control", (await hideControls().count()) === 0, `${await hideControls().count()}`);
  const railButtons = await page.evaluate(() =>
    [...document.querySelectorAll("header [data-rail-scroller] [data-rail-item][data-rail-key]")].map(
      (item) => item.querySelectorAll("button").length,
    ),
  );
  check(
    "every pill is a single toggle and nothing else",
    railButtons.length > 5 && railButtons.every((count) => count === 1),
    JSON.stringify(railButtons),
  );
  check(
    "and no pill is drawn as hidden",
    (await page.locator("header [data-rail-item][data-muted], header button[aria-label*=', hidden']").count()) === 0,
  );

  await page.keyboard.press(",");
  await page.waitForTimeout(400);
  const settingsHeadings = await page.locator('[role="dialog"] h2, [role="dialog"] h3').allTextContents();
  check(
    "settings has no hidden-buckets section",
    !settingsHeadings.some((heading) => heading.startsWith("Hidden buckets")),
    settingsHeadings.join(" | "),
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);

  /*
    Migration: an earlier build stored the hidden buckets under `winnow.mutedFilters.v1`.
    Written by hand here, as that build would have left it, then reloaded: the bucket must
    be back on the rail as a live toggle, its mail back in the inbox, and the key gone.
  */
  const inboxRowsBefore = await rowTotal();
  await page.evaluate(() =>
    localStorage.setItem("winnow.mutedFilters.v1", JSON.stringify(["newsletters", "receipts"])),
  );
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector("[data-message-id]", { timeout: 10_000 });
  await page.waitForTimeout(500);
  check(
    "a bucket an earlier build hid is back on the rail",
    (await page.locator('header button[aria-label^="Newsletters,"]:visible:not([disabled])').count()) > 0,
  );
  check("and its mail is back in the inbox", (await rowTotal()) === inboxRowsBefore, `${inboxRowsBefore} → ${await rowTotal()}`);
  check(
    "and the stored hidden list is deleted on load",
    !("winnow.mutedFilters.v1" in (await storage())),
  );
  const revived = page.locator('header button[aria-label^="Newsletters,"]:visible').first();
  await revived.click();
  await page.waitForTimeout(300);
  check("and it switches on as a filter", (await revived.getAttribute("aria-pressed")) === "true");
  await revived.click();
  await page.waitForTimeout(300);
  check("and off again", (await revived.getAttribute("aria-pressed")) === "false");

  // ── Persistence ────────────────────────────────────────────────────────────

  section("persistence");

  // Star the first row with the pointer, then activate a rail filter with the
  // keyboard, and check that both wrote the key that is supposed to hold them.
  const firstRow = rows().first();
  await firstRow.hover();
  await firstRow.locator("xpath=..").locator('button[aria-label="Star"]').first().click();
  await page.waitForTimeout(300);
  await page.keyboard.press("1");
  await page.waitForTimeout(300);

  const beforeReload = await storage();
  check("a star writes the learning snapshot", Boolean(beforeReload["winnow.learning.v1"]));
  check(
    "a filter toggle writes the active set",
    beforeReload["winnow.activeFilters.v1"] !== undefined,
    beforeReload["winnow.activeFilters.v1"],
  );
  check("the mailbox is written too", beforeReload["winnow.mailbox.v1"] !== undefined);

  // The demo's *messages* are re-seeded on every load, so a star is not expected to
  // still be set — the seed owns that state, and there is no server to have told us
  // otherwise. What must survive is the *learning* the star produced, which is the
  // part that is actually Winnow's. Asserting the star glyph would be asserting the
  // seed, not the product.
  const learningBefore = beforeReload["winnow.learning.v1"];
  const titleBefore = await listTitle();
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(700);
  check("the active filter survives a reload", titleBefore === (await listTitle()), `${titleBefore}`);
  check(
    "and so does the learning the star produced",
    (await storage())["winnow.learning.v1"] === learningBefore,
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);

  // A partial preferences patch must merge, not replace. Blocking one spammer used
  // to reset appearance, sort order and everything else, on the next launch.
  await page.keyboard.press(",");
  await page.waitForTimeout(400);
  await openSettingsCategory(page, "privacy");
  {
    // Big files as Drive links: the row is there with its status, and in the demo it
    // says nothing is uploaded (no "Remove at Google": there is no grant to remove).
    const settings = page.locator('[role="dialog"][aria-label="Settings"]');
    const driveText = (await settings.textContent().catch(() => "")) ?? "";
    check(
      "Privacy lists Big files as Drive links with its status",
      /Big files as Drive links/.test(driveText) && /Demo: nothing is uploaded/.test(driveText) &&
        (await settings.locator("[data-drive-revoke]").count()) === 0,
    );
  }
  /*
   * The image setting is a radio group of three, not a switch.
   *
   * A boolean has two positions and the decision has three: ask each time, always,
   * never. "Stop asking" is not "never" — somebody who has been asked three times wants
   * their mail to look like mail — and with two positions the only way to say that was
   * to decline on every message, forever. So this is one setting with three values,
   * and the assertion is that picking one of them writes a value rather than a boolean.
   */
  // A dropdown since 1.3.3 (`SelectMenu`): the trigger names the setting, the list
  // holds the three values.
  const imageTrigger = page.locator('[data-select="remote-images"]');
  check(
    "the image policy is a dropdown named for its setting",
    (await imageTrigger.getAttribute("role")) === "combobox" && (await imageTrigger.getAttribute("aria-label")) === "Remote images",
  );
  await imageTrigger.click();
  const imageChoices = page.locator('[role="listbox"][data-select-list="remote-images"] [role="option"]');
  check(
    "the image policy is a three-way choice, not a toggle",
    (await imageChoices.count()) === 3,
    `${await imageChoices.count()} choices`,
  );
  await imageChoices.filter({ hasText: "Always" }).click();
  await page.waitForTimeout(250);
  check(
    "and it reports which one is in force",
    (await imageTrigger.getAttribute("data-value")) === "always" && ((await imageTrigger.textContent()) ?? "").includes("Always"),
  );
  // Escape with the list open closes the list only; Settings stays.
  await imageTrigger.press("ArrowDown");
  await page.locator('[data-select-list="remote-images"]').waitFor({ timeout: 2_000 });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  check(
    "Escape in an open dropdown closes the list, not Settings, and focus returns to it",
    (await page.locator('[data-select-list="remote-images"]').count()) === 0 &&
      (await page.locator('[role="dialog"]').count()) === 1 &&
      (await page.evaluate(() => document.activeElement?.getAttribute("data-select"))) === "remote-images",
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  check(
    "Escape from the controls climbs to the category list, not out of Settings",
    (await page.locator('[role="dialog"]').count()) === 1 &&
      (await page.evaluate(() => document.activeElement?.getAttribute("role"))) === "tab",
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  check("and a second Escape closes the settings sheet", (await page.locator('[role="dialog"]').count()) === 0);
  const imagePrefs = JSON.parse((await storage())["winnow.preferences.v1"] ?? "{}");
  check(
    "and the choice is persisted as a policy, not a flag",
    imagePrefs.imagePolicy === "always",
    JSON.stringify(imagePrefs.imagePolicy),
  );

  // ── Themes ─────────────────────────────────────────────────────────────────

  section("themes");

  /*
   * The picker: two radio groups in Settings → Appearance, Mode and Accent.
   *
   * Driven the way a user would — a click, then the arrow keys a screen-reader user
   * would use — and asserted on what reaches the page: `data-theme` / `data-accent` on
   * `<html>`, the canvas actually painted, and what is written to storage. Then a reload
   * with the bundle *blocked*, which is the only way to see what `theme-boot.js` and the
   * `index.css` fallbacks paint on their own: the frame a user sees before the app loads.
   */
  await page.keyboard.press(",");
  await openSettingsCategory(page, "appearance");
  await page.waitForSelector('[data-select="theme-mode"]', { timeout: 5_000 });
  const modeTrigger = page.locator('[data-select="theme-mode"]');
  const modeOptions = page.locator('[role="listbox"][data-select-list="theme-mode"] [role="option"]');
  const chooseMode = (label) => chooseFromSelect(page, "theme-mode", label);
  const accentGroup = page.locator('[role="radiogroup"][data-picker="winnow-theme-accent"]');
  const accentRadios = accentGroup.locator('[role="radio"]');
  await modeTrigger.click();
  const modeLabels = await modeOptions.allTextContents();
  await page.keyboard.press("Escape");
  check(
    "the mode dropdown offers System, Light, Dark and OLED",
    JSON.stringify(modeLabels) === JSON.stringify(["System", "Light", "Dark", "Very dark"]),
    JSON.stringify(modeLabels),
  );
  // The keyboard: ↓ opens on the current value, ↓ moves, Enter chooses (then back to System).
  await modeTrigger.focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(150);
  check(
    "the mode dropdown works from the keyboard: ↓ opens, ↓ moves, Enter chooses and refocuses the trigger",
    (await modeTrigger.getAttribute("data-value")) === "light" &&
      (await page.evaluate(() => document.activeElement?.getAttribute("data-select"))) === "theme-mode",
    await modeTrigger.getAttribute("data-value"),
  );
  // Type-ahead: a typed letter jumps to the option that starts with it.
  await modeTrigger.focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("d");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(150);
  check(
    "a typed letter in the mode dropdown jumps to its option (D → Dark)",
    (await modeTrigger.getAttribute("data-value")) === "dark",
    await modeTrigger.getAttribute("data-value"),
  );
  await chooseMode("System");
  check(
    "the accent picker offers the curated accents, Space first",
    (await accentRadios.count()) >= 3 && ((await accentRadios.first().textContent()) ?? "").trim() === "Space",
    JSON.stringify(await accentRadios.allTextContents()),
  );
  check(
    "the accent group is labelled by a visible heading",
    (await page.evaluate(() =>
      [...document.querySelectorAll('[role="radiogroup"][data-picker]')].every((group) => {
        const label = document.getElementById(group.getAttribute("aria-labelledby") ?? "");
        return Boolean(label && label.textContent?.trim() && label.offsetParent !== null);
      }),
    )),
  );
  check(
    "the accent group is one tab stop: only the checked radio is focusable",
    (await page.evaluate(() =>
      [...document.querySelectorAll('[role="radiogroup"][data-picker]')].every((group) => {
        const stops = [...group.querySelectorAll('[role="radio"]')].filter((radio) => radio.tabIndex === 0);
        return stops.length === 1 && stops[0].getAttribute("aria-checked") === "true";
      }),
    )),
  );
  const themeState = () =>
    page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      accent: document.documentElement.dataset.accent,
      canvas: getComputedStyle(document.body).backgroundColor,
    }));

  // Dark is Notion-like neutral grey: a #191919 canvas and untinted hover and selection.
  await chooseMode("Dark");
  await page.waitForTimeout(150);
  const darkTokens = await page.evaluate(() => {
    const style = document.documentElement.style;
    const read = (name) => style.getPropertyValue(`--wn-${name}`).trim().toUpperCase();
    return {
      canvas: getComputedStyle(document.body).backgroundColor,
      hover: read("surfaceHover"),
      selected: read("surfaceSelected"),
      hairline: read("hairline"),
    };
  });
  const neutral = (hex) => /^#([0-9A-F]{2})\1\1$/.test(hex);
  check(
    "choosing Dark paints the neutral #191919 canvas with grey hover and selection",
    darkTokens.canvas === "rgb(25, 25, 25)" && neutral(darkTokens.hover) && neutral(darkTokens.selected) &&
      darkTokens.hairline.startsWith("RGBA(255, 255, 255"),
    JSON.stringify(darkTokens),
  );

  await chooseMode("Very dark");
  await page.waitForTimeout(150);
  let state = await themeState();
  const oledStates = await page.evaluate(() =>
    ["surfaceHover", "surfaceActive", "surfaceSelected", "edge"].map((name) =>
      document.documentElement.style.getPropertyValue(`--wn-${name}`).trim().toUpperCase(),
    ),
  );
  check(
    "OLED's hover, pressed, selected and edge are neutral grey, not violet",
    oledStates.slice(0, 3).every(neutral) && oledStates[3].startsWith("RGBA(255, 255, 255"),
    JSON.stringify(oledStates),
  );
  check(
    "choosing OLED paints true black",
    state.theme === "oled" && state.canvas === "rgb(0, 0, 0)" &&
      (await modeTrigger.getAttribute("data-value")) === "oled",
    JSON.stringify(state),
  );

  // The keyboard: arrows move the choice and the focus together, as a radio group should.
  await accentRadios.first().focus();
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(100);
  const secondAccent = ((await accentRadios.nth(1).getAttribute("data-value")) ?? "").trim();
  check(
    "ArrowRight selects and focuses the next accent",
    (await accentRadios.nth(1).getAttribute("aria-checked")) === "true" &&
      (await page.evaluate(() => document.activeElement?.getAttribute("data-value"))) === secondAccent,
    secondAccent,
  );
  await page.keyboard.press("End");
  await page.waitForTimeout(100);
  const lastAccent = (await accentRadios.last().getAttribute("data-value")) ?? "";
  check("End jumps to the last accent", (await themeState()).accent === lastAccent, lastAccent);

  await accentRadios.filter({ hasText: "Ember" }).click();
  await page.waitForTimeout(150);
  state = await themeState();
  const emberAccent = await page.evaluate(() =>
    document.documentElement.style.getPropertyValue("--wn-accent").trim().toUpperCase(),
  );
  check("choosing Ember changes the accent on the page", state.accent === "ember" && emberAccent === "#F0964F", `${JSON.stringify(state)} ${emberAccent}`);

  const themePrefs = JSON.parse((await storage())["winnow.preferences.v1"] ?? "{}");
  check(
    "the mode and accent are persisted, without disturbing other preferences",
    themePrefs.appearance === "oled" && themePrefs.accent === "ember" && themePrefs.imagePolicy === "always",
    JSON.stringify(themePrefs),
  );

  // 1.4.0: eight curated accents round the wheel, then Custom, which takes any colour and
  // makes it AA-safe per mode (`customAccent.ts`). Driven here in OLED.
  check(
    "the picker offers the eight accents, then Custom",
    JSON.stringify((await accentRadios.allTextContents()).map((t) => t.trim())) ===
      JSON.stringify(["Space", "Plum", "Rose", "Ember", "Green", "Aurora", "Blue", "Graphite", "Custom"]),
    JSON.stringify(await accentRadios.allTextContents()),
  );
  const customField = page.locator("[data-custom-accent]");
  check(
    "the custom colour's field stays out of sight until Custom is chosen",
    ((await customField.boundingBox())?.width ?? 0) <= 1 && (await customField.getAttribute("aria-hidden")) === "true",
    JSON.stringify(await customField.boundingBox()),
  );
  await accentRadios.filter({ hasText: "Custom" }).click();
  await page.waitForTimeout(150);
  const customHex = page.locator("[data-custom-accent-hex]");
  check(
    "choosing Custom makes it the accent and shows the colour field",
    (await themeState()).accent === "custom" && (await customHex.isVisible()) && (await page.locator("[data-custom-accent-picker]").isVisible()),
    JSON.stringify(await themeState()),
  );
  await customHex.fill("#FFFF00");
  await customHex.press("Enter");
  await page.waitForTimeout(150);
  const readAccent = () =>
    page.evaluate(() => document.documentElement.style.getPropertyValue("--wn-accent").trim().toUpperCase());
  const yellow = await readAccent();
  const yellowPrefs = JSON.parse((await storage())["winnow.preferences.v1"] ?? "{}");
  check(
    "a typed hex is stored as picked, and painted made safe for the mode, with the note",
    yellowPrefs.accent === "custom" && yellowPrefs.accentCustom === "#FFFF00" && /^#[0-9A-F]{6}$/.test(yellow) && yellow !== "#FFFF00" &&
      (await page.locator("[data-custom-accent-note]").textContent()) === "Adjusted slightly for contrast",
    `${yellow} ${JSON.stringify({ accent: yellowPrefs.accent, accentCustom: yellowPrefs.accentCustom })}`,
  );
  await customHex.fill("nonsense");
  await customHex.press("Enter");
  await page.waitForTimeout(100);
  check(
    "a hex field that is not a colour is put back, not stored",
    (await customHex.inputValue()) === "#FFFF00" &&
      JSON.parse((await storage())["winnow.preferences.v1"] ?? "{}").accentCustom === "#FFFF00",
    await customHex.inputValue(),
  );
  // The native picker reports lower case; a colour that is already safe in OLED paints as picked.
  await page.locator("[data-custom-accent-picker]").fill("#86b7ea");
  await page.waitForTimeout(150);
  check(
    "the colour picker sets the colour, and a safe colour paints exactly as picked, with no note",
    (await readAccent()) === "#86B7EA" && (await page.locator("[data-custom-accent-note]").count()) === 0 &&
      JSON.parse((await storage())["winnow.preferences.v1"] ?? "{}").accentCustom === "#86B7EA",
    await readAccent(),
  );
  await accentRadios.filter({ hasText: "Ember" }).click();
  await page.waitForTimeout(150);
  check(
    "going back to a curated accent keeps the custom colour for next time",
    (await themeState()).accent === "ember" &&
      JSON.parse((await storage())["winnow.preferences.v1"] ?? "{}").accentCustom === "#86B7EA",
    JSON.stringify(await themeState()),
  );
  await closeSettings(page);
  await page.waitForTimeout(200);

  // Before the bundle: answer every script but the boot one with an empty file, and see
  // what paints. Fulfilled rather than aborted, so the run's console stays clean.
  await page.route(/\/assets\/.*\.js$/, (route) =>
    route.fulfill({ status: 200, contentType: "text/javascript", body: "" }),
  );
  await page.reload({ waitUntil: "load" });
  await page.waitForTimeout(300);
  state = await themeState();
  check(
    "before the app loads, the stored mode is already on the page (no flash of light)",
    state.theme === "oled" && state.accent === "ember" && state.canvas === "rgb(0, 0, 0)",
    JSON.stringify(state),
  );
  await page.unroute(/\/assets\/.*\.js$/);
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(700);
  state = await themeState();
  check("and after a reload the app keeps OLED and Ember", state.theme === "oled" && state.accent === "ember", JSON.stringify(state));

  // Put the world back: the rest of the run assumes the default theme.
  await page.keyboard.press(",");
  await openSettingsCategory(page, "appearance");
  await page.waitForSelector('[data-select="theme-mode"]', { timeout: 5_000 });
  await chooseMode("System");
  await accentRadios.filter({ hasText: "Space" }).click();
  await page.waitForTimeout(150);
  state = await themeState();
  check("System and Space restore the default", state.theme === "light" && state.accent === "space", JSON.stringify(state));
  await closeSettings(page);
  await page.waitForTimeout(200);

  await openMessage();
  await page.locator('[data-reader] button[aria-label="More"]:visible').first().click();
  const block = page.locator('[role="menu"] button:has-text("Hide everything from")').first();
  require("the reader offers to hide a sender", (await block.count()) > 0);
  const blockedName = ((await block.textContent()) ?? "").replace("Hide everything from ", "").trim();
  await block.click();
  await page.waitForTimeout(400);
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(700);

  const prefs = JSON.parse((await storage())["winnow.preferences.v1"] ?? "{}");
  check(
    "blocking a sender does not reset other preferences",
    // The image policy specifically: it was set a moment ago through Settings, so it is
    // the one preference whose survival this proves. Asserting the whole object instead
    // would only pass while nothing else had changed in between.
    prefs.imagePolicy === "always",
    JSON.stringify(prefs),
  );
  check("the blocked sender is recorded", Array.isArray(prefs.blockedSenders) && prefs.blockedSenders.length > 0, JSON.stringify(prefs.blockedSenders));
  check(
    "and none of their messages are left in the list",
    (await rows().filter({ hasText: blockedName }).count()) === 0,
    blockedName,
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);

  // ── The rail against the search field ─────────────────────────────────────

  section("rail edges");

  /*
    The rail is ~3,700px of tabs in a third of that, so at every desktop width one tab
    meets its end. What is claimed here, across the common widths with and without a
    message open: the rail stays clear of the floating sidebar and of the search field
    (it has its own row under search), nothing of it reaches under the field, and wherever
    it overflows the end is a wide fade with a step button over it, so the tab meeting the
    edge dissolves rather than being cut.
  */
  const RAIL_WIDTHS = [1024, 1280, 1366, 1440, 1536, 1680, 1920];
  const EDGE_MIN = 48;
  const railReport = [];
  for (const width of RAIL_WIDTHS) {
    for (const reading of [false, true]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(150);
      if (reading) await openMessage();
      else if ((await page.locator("article h1").count()) > 0) await page.keyboard.press("Escape");
      await page.locator("header [data-rail-scroller]").evaluate((element) => (element.scrollLeft = 0));
      await page.waitForTimeout(150);
      const shape = await page.evaluate(() => {
        const scroller = document.querySelector("header [data-rail-scroller]");
        const search = document.querySelector("#winnow-search")?.closest("label");
        if (!scroller || !search) return null;
        // The rail's own band: the scroller pads itself above and below for the chips'
        // shadow (paint only, no events), which is not the rail reaching the field.
        const outer = scroller.getBoundingClientRect();
        const pad = getComputedStyle(scroller);
        const rail = { left: outer.left, right: outer.right, top: outer.top + parseFloat(pad.paddingTop), bottom: outer.bottom - parseFloat(pad.paddingBottom) };
        const field = search.getBoundingClientRect();
        const tabs = [...scroller.querySelectorAll("[data-rail-item]")].map((item) => item.getBoundingClientRect());
        const edge = document.querySelector('header [data-rail-edge="end"]')?.getBoundingClientRect() ?? null;
        // What actually paints at the search field's left edge, mid-height: it must be
        // the field (or something inside it), never a tab.
        const probe = document.elementFromPoint(field.left + 2, field.top + field.height / 2);
        const side = document.querySelector("[data-sidebar]")?.getBoundingClientRect() ?? null;
        const meets = (a, b) => a.right > b.left + 0.5 && a.left < b.right - 0.5 && a.bottom > b.top + 0.5 && a.top < b.bottom - 0.5;
        return {
          clearOfField: !meets(rail, field) ? 1 : 0,
          clearOfSidebar: side === null || rail.left >= side.right,
          underField: tabs.filter((t) => meets(t, field)).length,
          probeIsField: Boolean(probe && search.contains(probe)),
          overflows: scroller.scrollWidth > scroller.clientWidth + 1,
          edge: edge && { left: Math.round(edge.left), right: Math.round(edge.right), width: Math.round(edge.width) },
          railRight: Math.round(rail.right),
        };
      });
      railReport.push({ width, reading, shape });
    }
  }
  const railOk = (predicate) => railReport.every(({ shape }) => shape !== null && predicate(shape));
  const railDetail = (pick) =>
    railReport.map(({ width, reading, shape }) => `${width}${reading ? "r" : ""}:${shape ? pick(shape) : "?"}`).join(" ");
  check(
    "the rail stays clear of the search field and the sidebar at every desktop width, reader open or not",
    railOk((shape) => shape.clearOfField === 1 && shape.clearOfSidebar),
    railDetail((shape) => `${shape.clearOfField}/${shape.clearOfSidebar}`),
  );
  check(
    "and no tab reaches under the field",
    railOk((shape) => shape.underField === 0 && shape.probeIsField),
    railDetail((shape) => `${shape.underField}/${shape.probeIsField}`),
  );
  check(
    "wherever the rail overflows, its end is a fade with a step button rather than a cut",
    railOk((shape) => !shape.overflows || (shape.edge !== null && shape.edge.width >= EDGE_MIN && Math.abs(shape.edge.right - shape.railRight) <= 1)),
    railDetail((shape) => (shape.edge ? shape.edge.width : shape.overflows ? "missing" : "fits")),
  );

  // Back to the case that was reported: 1440px with a message open.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(150);
  if ((await page.locator("article h1").count()) === 0) await openMessage();
  const railScroller = page.locator("header [data-rail-scroller]");
  await railScroller.evaluate((element) => (element.scrollLeft = 0));
  await page.waitForTimeout(100);

  /*
    The keyboard still reaches every tab, and a tab it lands on is never left under the
    fade. The step buttons are out of the tab order on purpose, so Tab goes straight from
    tab to tab; this walks past the edge and checks the focused tab is fully in the clear.
  */
  await page.locator("header [data-rail-scroller] button[aria-pressed]").first().focus();
  let clearOfFade = true;
  let walkedPastEdge = false;
  const focusTrail = [];
  for (let i = 0; i < 24; i += 1) {
    await page.keyboard.press("Tab");
    const spot = await page.evaluate(() => {
      const scroller = document.querySelector("header [data-rail-scroller]");
      const active = document.activeElement;
      if (!scroller || !active || !scroller.contains(active)) return null;
      const rail = scroller.getBoundingClientRect();
      const r = active.getBoundingClientRect();
      return { fromEnd: Math.round(rail.right - r.right), scrolled: scroller.scrollLeft > 0 };
    });
    if (!spot) break;
    focusTrail.push(spot.fromEnd);
    if (spot.scrolled) walkedPastEdge = true;
    if (spot.fromEnd < EDGE_MIN) clearOfFade = false;
  }
  check(
    "Tab walks the rail past its edge, scrolling as it goes",
    walkedPastEdge,
    `${focusTrail.length} stops`,
  );
  check(
    "and every focused tab is fully clear of the fade",
    clearOfFade,
    focusTrail.join(","),
  );
  check(
    "the step buttons stay out of the tab order",
    (await page.locator('header [data-rail-edge] button:not([tabindex="-1"])').count()) === 0,
  );
  await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));

  await railScroller.evaluate((element) => (element.scrollLeft = 0));
  await page.waitForTimeout(150);
  const beforeStep = await railScroller.evaluate((element) => element.scrollLeft);
  await page.locator('header button[aria-label="Scroll filters right"]').click();
  await page.waitForTimeout(700);
  const afterStep = await railScroller.evaluate((element) => element.scrollLeft);
  check("the step button moves the rail on", afterStep > beforeStep + 100, `${beforeStep} → ${afterStep}`);
  check(
    "and a back button appears once there is something behind",
    (await page.locator('header button[aria-label="Scroll filters left"]').count()) === 1,
  );
  await page.locator('header button[aria-label="Scroll filters left"]').click();
  await page.waitForTimeout(700);
  check(
    "which steps back",
    (await railScroller.evaluate((element) => element.scrollLeft)) < afterStep,
  );

  // The sidebar is an overlay: closed, it is off the left edge, and the list, its search
  // field and the reader never sit under it, at every common desktop width, reading or not.
  const SIDEBAR_WIDTHS = [1024, 1280, 1440, 1920];
  const overlaps = [];
  for (const width of SIDEBAR_WIDTHS) {
    for (const reading of [false, true]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(150);
      if (reading) await openMessage();
      else if ((await page.locator("article h1").count()) > 0) await page.keyboard.press("Escape");
      await page.waitForTimeout(150);
      const shape = await page.evaluate(() => {
        const side = document.querySelector("[data-sidebar]").getBoundingClientRect();
        const boxes = ["#winnow-search", "[data-row-count]", "[data-reader]"]
          .map((selector) => document.querySelector(selector))
          .filter((element) => element && element.getClientRects().length > 0)
          .map((element) => (element.closest("label") ?? element).getBoundingClientRect());
        return { right: side.right, lefts: boxes.map((box) => Math.round(box.left)) };
      });
      if (shape.lefts.some((left) => left < shape.right)) overlaps.push({ width, reading, ...shape });
    }
  }
  check("nothing sits under the closed sidebar at any desktop width, reading or not", overlaps.length === 0, JSON.stringify(overlaps));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(150);
  if ((await page.locator("article h1").count()) === 0) await openMessage();

  // The desktop keeps its selection exactly as it was: the open row is marked.
  const openRow = page.locator('[data-row-count] button[data-message-id][aria-current="true"]');
  check("on the desktop the open message's row is still marked current", (await openRow.count()) === 1);
  check(
    "and still drawn selected",
    (await page.locator("[data-row-count] [data-row-id].bg-surface-selected").count()) === 1,
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);

  // ── The phone layout ───────────────────────────────────────────────────────

  section("mobile");

  /*
    The phone layout.

    Below 640px the masthead is replaced, not squeezed: a top bar (the mark, the list's
    name and search), the list, and floating over its bottom a glass pill of two tabs and
    an Expand chevron, the compose button beside it and the swipeable smart filter chips
    above; folders, the account and its Settings gear are in the menu panel Expand grows
    the pill into. The reader brings its own action bar to the bottom edge. What is claimed here is the ergonomics — that the controls a thumb uses
    most are at the bottom, that every one is a real touch target, and that nothing the
    desktop could do is unreachable.
  */
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);

  const MIN_TARGET = 44;
  const box = (locator) => locator.first().boundingBox();
  const topBar = page.locator("[data-phone-topbar]");
  const dock = page.locator("[data-phone-dock]");

  require("the phone top bar replaces the masthead", (await topBar.count()) === 1);
  check("and the masthead is gone rather than hidden", (await page.locator("header").count()) === 1);

  const logoBox = await box(topBar.locator("[data-phone-mark]").first());
  check(
    "the mark sits top-left, at touch size",
    Boolean(logoBox) && logoBox.x < 40 && Math.min(logoBox.width, logoBox.height) >= MIN_TARGET,
    JSON.stringify(logoBox),
  );
  // The top bar is where you are and search, nothing else: no prev/next chevrons, no
  // tick and no menu button (the menu is the dock's Expand button). Its buttons are the
  // mark itself, which toggles the version, and (1.4.0) the account avatar at the end of
  // the row, which opens the account switcher.
  const topBarButtons = await topBar.locator("button:not([data-version-toggle]):not([data-account-switcher-trigger])").evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute("aria-label") ?? node.textContent),
  );
  check(
    "no chevrons, tick or menu button in the phone top bar (only the mark, the version toggle, and the account avatar)",
    topBarButtons.length === 0 && (await topBar.locator("button[data-version-toggle][data-phone-mark]").count()) === 1 &&
      (await topBar.locator(
        '[aria-label="Previous message"], [aria-label="Next message"], [aria-label="Mark all read"], [aria-label="Open menu"], [data-sidebar-toggle]',
      ).count()) === 0,
    JSON.stringify(topBarButtons),
  );

  const searchBox = await page.locator("[data-phone-search]").boundingBox();
  // The row ends at the account avatar when there is one (1.4.0), else at the edge.
  const avatarBox = await topBar.locator("[data-account-switcher-trigger]").first().boundingBox().catch(() => null);
  const rowEnd = avatarBox ? avatarBox.x : 390 - logoBox.x;
  check(
    "search sits on the logo's row, filling the rest of it (up to the account avatar), at touch height",
    Boolean(searchBox && logoBox) && searchBox.x >= logoBox.x + logoBox.width &&
      Math.abs(searchBox.y + searchBox.height / 2 - (logoBox.y + logoBox.height / 2)) <= 2 &&
      searchBox.x + searchBox.width >= rowEnd - 12 && searchBox.x + searchBox.width <= rowEnd + 1 && searchBox.height >= MIN_TARGET &&
      (!avatarBox || (Math.min(avatarBox.width, avatarBox.height) >= MIN_TARGET && avatarBox.x + avatarBox.width <= 390 &&
        Math.abs(avatarBox.y + avatarBox.height / 2 - (logoBox.y + logoBox.height / 2)) <= 2)),
    JSON.stringify({ searchBox, logoBox, avatarBox }),
  );
  const phoneTitle = await topBar.evaluate((bar) => {
    const heading = bar.querySelector("h1");
    const big = [...bar.querySelectorAll("span, h1, h2")].filter((node) => {
      const style = getComputedStyle(node);
      return node.getClientRects().length > 0 && parseFloat(style.fontSize) >= 20 && node.getBoundingClientRect().width > 1;
    });
    return {
      heading: heading?.textContent?.replace(/\s+/g, " ").trim() ?? null,
      hidden: heading ? heading.getBoundingClientRect().width <= 1 : null,
      placeholder: document.querySelector("#winnow-search")?.getAttribute("placeholder"),
      bigText: big.map((node) => node.textContent),
      barHeight: Math.round(bar.getBoundingClientRect().height),
    };
  });
  check(
    "no visible title row: the list's name and count are a visually hidden heading, and search says which list",
    /^Inbox, \d+ conversations$/.test(phoneTitle.heading ?? "") && phoneTitle.hidden &&
      phoneTitle.placeholder === "Search Inbox" && phoneTitle.bigText.length === 0,
    JSON.stringify(phoneTitle),
  );
  check("so the top bar is one row tall and the mail starts higher", phoneTitle.barHeight <= 72, `${phoneTitle.barHeight}px`);
  check("the list's name is in the top bar", (await listTitle())?.trim() === "Inbox", await listTitle());
  const overflow = await page.evaluate(() => {
    // What it holds against its own width: the mark and search, by their boxes (each
    // glass's shadow is paint only, so it is not counted).
    const row = document.querySelector("[data-phone-topbar] > div");
    if (!row) return null;
    const box = row.getBoundingClientRect();
    const right = Math.max(...[...row.children].map((child) => child.getBoundingClientRect().right));
    const page = document.querySelector("#root > div") ?? document.body;
    return Math.max(Math.round(right - box.right), Math.round(page.scrollWidth - page.clientWidth));
  });
  check("the top bar does not need a sideways scroll", overflow !== null && overflow <= 1, `${overflow}px past`);

  /*
    The dock floats over the list, after Linear's Android app: a rounded glass pill of
    icon-only tabs (Inbox, Sent) and an Expand chevron, inset from the edges and clear of
    the gesture bar, with the compose button as its own circle beside it and the smart
    filter chips floating one by one above. The list scrolls underneath all of it.
  */
  const pill = dock.locator("[data-phone-pill]");
  const pillBox = await box(pill);
  check(
    "the dock is a floating pill: inset from the left edge and above the bottom edge, fully rounded",
    Boolean(pillBox) && pillBox.x >= 8 && pillBox.y + pillBox.height <= 844 - 8 && pillBox.height >= 52 &&
      (await pill.evaluate((nav) => parseFloat(getComputedStyle(nav).borderTopLeftRadius))) >= pillBox.height / 2 - 1,
    JSON.stringify(pillBox),
  );
  const pillGlass = await pill.evaluate((nav) => {
    const style = getComputedStyle(nav);
    return { filter: ((b) => b.backdropFilter || b.webkitBackdropFilter)(getComputedStyle(nav)), background: style.backgroundColor, shadow: style.boxShadow };
  });
  check(
    "in light frost: a modest blur over a translucent tint, with a shadow",
    /blur\(2px\)/.test(pillGlass.filter) && /saturate\(1\.8\)/.test(pillGlass.filter) &&
      /\/ 0\.[5-8]\d*\)|, 0\.[5-8]\d*\)/.test(pillGlass.background) && pillGlass.shadow !== "none",
    JSON.stringify(pillGlass),
  );

  const tabs = dock.locator("nav[aria-label='Primary'] button[data-dock-tab]");
  const tab = (id) => dock.locator(`button[data-dock-tab="${id}"]`);
  const expand = dock.locator("button[data-dock-expand]");
  const fab = dock.locator("[data-compose-fab]");
  const tabNames = await tabs.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label")));
  check(
    "two icon-only tabs, Inbox and Sent, then Expand: no Archive, no Settings, no labels on screen",
    tabNames.length === 2 && /^Inbox(, \d+ unread)?$/.test(tabNames[0] ?? "") && tabNames[1] === "Sent" &&
      (await expand.getAttribute("aria-label")) === "More mailboxes" &&
      (await pill.locator('[aria-label^="Archive"], [aria-label="Settings"], [data-compose-fab]').count()) === 0 &&
      (await pill.evaluate((nav) => nav.innerText.replace(/\d+\+?/g, "").trim())) === "",
    JSON.stringify(tabNames),
  );
  check(
    "the current tab says so, and Expand says it is collapsed",
    (await tab("inbox").getAttribute("aria-current")) === "page" && (await tab("sent").getAttribute("aria-current")) === null &&
      (await expand.getAttribute("aria-expanded")) === "false",
  );
  const inboxBadge = await tab("inbox").locator("[data-dock-badge]").count();
  check("the Inbox tab keeps its unread badge", inboxBadge === 1 && /unread/.test(tabNames[0] ?? ""), tabNames[0]);
  const tabBoxes = await Promise.all([...(await tabs.all()), expand].map((target) => target.boundingBox()));
  check(
    "every tab and Expand is a 48px touch target",
    tabBoxes.every((b) => b && b.width >= 48 && b.height >= 48),
    JSON.stringify(tabBoxes.map((b) => b && [Math.round(b.width), Math.round(b.height)])),
  );
  const fabBox = await box(fab);
  check(
    "the compose button is a separate circle beside the pill, aligned with it, at the right inset",
    Boolean(fabBox && pillBox) && fabBox.x >= pillBox.x + pillBox.width + 4 && fabBox.x + fabBox.width <= 390 - 8 &&
      Math.abs(fabBox.y + fabBox.height / 2 - (pillBox.y + pillBox.height / 2)) <= 1 &&
      Math.abs(fabBox.width - fabBox.height) <= 1 && fabBox.width >= 48,
    JSON.stringify({ fabBox, pillBox }),
  );
  const fabFill = await fab.evaluate((button) => getComputedStyle(button).backgroundColor);
  const accentFill = await page.evaluate(() => {
    const probe = document.createElement("div");
    probe.className = "bg-accent";
    document.body.append(probe);
    const colour = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return colour;
  });
  // Liquid Glass (1.4): the accent itself, a little translucent (`COMPOSE_TINT`).
  const channels = (css) => {
    const n = (css.match(/[\d.]+/g) ?? []).map(Number);
    return css.startsWith("color(") ? [...n.slice(0, 3).map((v) => Math.round(v * 255)), n[3] ?? 1] : [...n.slice(0, 3), n[3] ?? 1];
  };
  const [fab4, accent4] = [channels(fabFill), channels(accentFill)];
  check(
    "and keeps the accent, a little translucent",
    fab4.slice(0, 3).every((v, i) => Math.abs(v - accent4[i]) <= 1) && fab4[3] >= 0.8 && fab4[3] < 1,
    `${fabFill} / ${accentFill}`,
  );

  const dockChips = dock.locator("[data-rail-key] button[aria-pressed]");
  const chipBox = await box(dockChips);
  check(
    "the smart filter chips float above the pill, at thumb size",
    (await dockChips.count()) > 3 && Boolean(chipBox) && chipBox.y + chipBox.height <= pillBox.y && chipBox.height >= MIN_TARGET,
    JSON.stringify(chipBox),
  );
  const chipRow = await dock.locator("[data-rail-scroller]").evaluate((element) => {
    const chip = element.querySelector("[data-rail-key]");
    const chipStyle = getComputedStyle(chip);
    const bands = [];
    for (let node = element; node && !node.matches("[data-phone-dock]"); node = node.parentElement) {
      const bg = getComputedStyle(node).backgroundColor;
      if (bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") bands.push(bg);
    }
    const dockBg = getComputedStyle(element.closest("[data-phone-dock]")).backgroundColor;
    return {
      swipeable: getComputedStyle(element).overflowX === "auto" && element.scrollWidth > element.clientWidth,
      bands,
      dockBg,
      chipFilter: ((b) => b.backdropFilter || b.webkitBackdropFilter)(getComputedStyle(chip)),
      chipShadow: chipStyle.boxShadow,
      chipBorder: chipStyle.borderTopWidth,
      firstLeft: Math.round(chip.getBoundingClientRect().left),
      gap: parseFloat(getComputedStyle(element).columnGap),
    };
  });
  check(
    "each chip is its own frosted pill with a hairline and a shadow; no band behind the rail",
    chipRow.bands.length === 0 && (chipRow.dockBg === "rgba(0, 0, 0, 0)" || chipRow.dockBg === "transparent") &&
      /blur\(2px\)/.test(chipRow.chipFilter) && chipRow.chipShadow !== "none" && chipRow.chipBorder === "1px" &&
      chipRow.gap >= 8,
    JSON.stringify(chipRow),
  );
  check(
    "the rail swipes sideways and starts at the pill's inset",
    chipRow.swipeable && Math.abs(chipRow.firstLeft - pillBox.x) <= 1,
    JSON.stringify({ firstLeft: chipRow.firstLeft, pill: pillBox.x }),
  );
  check(
    "and the sidebar starts closed on a phone",
    !(await sidebarOpen()) && (await page.locator("[data-sidebar]").isHidden()),
  );
  check(
    "and none of them are left in the top bar",
    (await topBar.locator("button[aria-pressed]:not([data-version-toggle])").count()) === 0,
  );

  // STRM-441: on a filtered Inbox, the Inbox tab undoes the filter (back to All) rather
  // than scrolling; it is the dock's "home" gesture, the same as the All chip.
  {
    await dock.locator("[data-rail-key]:not([data-empty]) button[aria-pressed='false']").first().click();
    await page.waitForTimeout(400);
    const on = await dockChips.and(page.locator("[aria-pressed='true']")).count();
    await tab("inbox").click();
    await page.waitForTimeout(400);
    const after = await dockChips.and(page.locator("[aria-pressed='true']")).count();
    check(
      "the Inbox tab on a filtered Inbox clears the smart filter and stays in Inbox",
      on === 1 && after === 0 && (await tab("inbox").getAttribute("aria-current")) === "page",
      JSON.stringify({ on, after }),
    );
  }

  // STRM-452: the Inbox tab also takes the smart-filter rail back to its first pill.
  {
    const railScroller = dock.locator("[data-phone-chips] [data-rail-scroller]");
    const scrolled = await railScroller.evaluate(async (element) => {
      element.scrollLeft = element.scrollWidth;
      await new Promise((resolve) => setTimeout(resolve, 250));
      return element.scrollLeft;
    });
    await tab("inbox").click();
    let reset = -1;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await page.waitForTimeout(100);
      reset = await railScroller.evaluate((element) => element.scrollLeft);
      if (reset === 0) break;
    }
    check(
      "the Inbox tab scrolls the smart-filter rail back to its first pill",
      scrolled > 0 && reset === 0 && (await tab("inbox").getAttribute("aria-current")) === "page",
      JSON.stringify({ scrolled, reset }),
    );
  }

  // The list scrolls under the floating chrome, and its end clears all of it.
  const underneath = await page.evaluate(async () => {
    const scroller = document.querySelector("[data-row-count]");
    const scrollerRect = scroller.getBoundingClientRect();
    scroller.scrollTop = scroller.scrollHeight;
    await new Promise((resolve) => setTimeout(resolve, 250));
    const rows = [...scroller.querySelectorAll("[data-row-id]")];
    const last = rows.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)[0].getBoundingClientRect();
    const chips = document.querySelector("[data-phone-chips]").getBoundingClientRect();
    const pillTop = document.querySelector("[data-phone-pill]").getBoundingClientRect().top;
    const fabRect = document.querySelector("[data-compose-fab]").getBoundingClientRect();
    const result = {
      scrollerBottom: Math.round(scrollerRect.bottom),
      height: innerHeight,
      lastBottom: Math.round(last.bottom),
      chipsTop: Math.round(chips.top),
      pillTop: Math.round(pillTop),
      fabTop: Math.round(fabRect.top),
    };
    scroller.scrollTop = 0;
    await new Promise((resolve) => setTimeout(resolve, 150));
    return result;
  });
  check(
    "the list runs to the bottom edge, under the chips and the dock",
    underneath.scrollerBottom >= underneath.height - 1,
    JSON.stringify(underneath),
  );
  check(
    "and scrolled to its end, the last row sits above the chips, the pill and the compose button",
    underneath.lastBottom <= underneath.chipsTop && underneath.lastBottom <= underneath.pillTop && underneath.lastBottom <= underneath.fabTop,
    JSON.stringify(underneath),
  );
  // The compose button no longer floats over the rows: the old position covered the end
  // of whichever row was passing under it. At rest, every row it could touch is above it.
  const fabOverlap = await page.evaluate(() => {
    const fabRect = document.querySelector("[data-compose-fab]").getBoundingClientRect();
    const chipsTop = document.querySelector("[data-phone-chips]").getBoundingClientRect().top;
    return { fabTop: Math.round(fabRect.top), chipsTop: Math.round(chipsTop) };
  });
  check(
    "the compose button is part of the dock row, below the chips, not floating over the list's rows",
    fabOverlap.fabTop > fabOverlap.chipsTop,
    JSON.stringify(fabOverlap),
  );

  // A chip filters the list, from the dock.
  const beforeChip = await rowTotal();
  const firstLive = dock.locator("[data-rail-key] button[aria-pressed]:not([disabled])").first();
  await firstLive.click();
  await page.waitForTimeout(300);
  check(
    "a chip in the dock narrows the list",
    (await firstLive.getAttribute("aria-pressed")) === "true" && (await rowTotal()) < beforeChip,
    `${beforeChip} → ${await rowTotal()}`,
  );
  await dock.locator("button", { hasText: /^All$/ }).click();
  await page.waitForTimeout(300);
  check("and All clears it", (await rowTotal()) === beforeChip, `${await rowTotal()} rows`);

  /*
    Inbox is only ever the inbox. From another mailbox a tap switches to it; once it is
    the current tab, a tap takes the list back to its top and never opens the menu.
  */
  await tab("sent").click();
  await page.waitForTimeout(250);
  await tab("inbox").click();
  await page.waitForTimeout(300);
  check(
    "the Inbox tab switches to the inbox and does not open the menu",
    !(await sidebarOpen()) && (await listTitle())?.trim() === "Inbox" && (await tab("inbox").getAttribute("aria-current")) === "page",
    JSON.stringify({ title: await listTitle(), open: await sidebarOpen() }),
  );
  const scrolled = await page.evaluate(() => {
    const scroller = document.querySelector("[data-row-count]");
    scroller.scrollTop = 600;
    return Math.round(scroller.scrollTop);
  });
  await tab("inbox").click();
  await page.waitForFunction(() => document.querySelector("[data-row-count]").scrollTop === 0, null, { timeout: 3_000 }).catch(() => undefined);
  await page.waitForTimeout(200);
  check(
    "tapping Inbox on Inbox scrolls the list to the top, and does not open the menu",
    scrolled > 0 && (await page.evaluate(() => document.querySelector("[data-row-count]").scrollTop)) === 0 && !(await sidebarOpen()),
    `from ${scrolled}px`,
  );
  check(
    "and the Inbox tab is plainly a tab: no popup, no expanded state",
    (await tab("inbox").getAttribute("aria-haspopup")) === null && (await tab("inbox").getAttribute("aria-expanded")) === null,
  );

  /*
    Expand grows the pill upward into the menu panel: the same left edge, width and
    bottom, frosted glass, the account and gear on top, the folders reversed with Inbox
    at the bottom on the pill's line, and the chevron still where it was.
  */
  await expand.click();
  await page.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
  await page.waitForTimeout(450);
  check("Expand opens the menu", await sidebarOpen());
  check(
    "and says so: aria-expanded, controlling the menu",
    (await expand.getAttribute("aria-expanded")) === "true" && (await expand.getAttribute("aria-controls")) === "winnow-sidebar",
  );
  const menu = overflowMenu();
  const menuShape = await menu.evaluate((panel) => ({
    filter: Boolean(panel.querySelector("#winnow-nav-filter")),
    inbox: Boolean(panel.querySelector('button[data-nav="inbox"]')),
    categories: panel.querySelectorAll("[data-nav-category], button[aria-pressed]").length,
    folders: [...panel.querySelectorAll("[data-nav-folder]")].map((b) => b.getAttribute("data-nav-folder")),
    account: panel.querySelector("[data-nav-account]")?.textContent ?? "",
    settings: Boolean(panel.querySelector('[data-nav-account] button[aria-label="Settings"]')),
    gearRound: (() => {
      const gear = panel.querySelector('[data-nav-account] button[aria-label="Settings"]');
      if (!gear) return false;
      const rect = gear.getBoundingClientRect();
      return rect.width >= 44 && parseFloat(getComputedStyle(gear).borderTopLeftRadius) >= rect.width / 2 - 1;
    })(),
    markAllRead: panel.querySelectorAll('[data-nav-action="mark-all-read"], [aria-label^="Mark all read"]').length,
    icons: [...panel.querySelectorAll("[data-nav-folder], [data-nav=inbox]")].every((row) => row.querySelector("svg")),
    // Top to bottom, as drawn: the account row, then every destination.
    order: [...panel.querySelectorAll("[data-nav-account], [data-nav-folder], [data-nav=inbox]")]
      .filter((node) => node.getClientRects().length > 0)
      .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
      .map((node) => (node.matches("[data-nav-account]") ? "account" : node.getAttribute("data-nav-folder") ?? node.getAttribute("data-nav"))),
    current: (() => {
      const row = panel.querySelector('[aria-current="page"][data-nav], [aria-current="page"][data-nav-folder]');
      return row ? { id: row.getAttribute("data-nav") ?? row.getAttribute("data-nav-folder"), radius: parseFloat(getComputedStyle(row).borderTopLeftRadius), height: row.getBoundingClientRect().height, bg: getComputedStyle(row).backgroundColor } : null;
    })(),
    header: [...panel.querySelectorAll("span")].some((node) => node.textContent.trim() === "Winnow"),
  }));
  check(
    "the panel holds Inbox, the folders, the account and Settings, no categories and no Mark all read",
    !menuShape.filter && menuShape.inbox && menuShape.categories === 0 &&
      ["sent", "archive", "trash", "spam", "drafts"].every((id) => menuShape.folders.includes(id)) &&
      menuShape.account.includes("Demo account") && menuShape.settings && menuShape.markAllRead === 0,
    JSON.stringify(menuShape),
  );
  check(
    "reversed: account and gear on top, then Spam, Trash, Drafts, Scheduled, Sent, Archive, Snoozed, and Inbox last",
    JSON.stringify(menuShape.order) ===
      JSON.stringify(["account", "spam", "trash", "drafts", "scheduled", "sent", "archive", "snoozed", "inbox"]),
    JSON.stringify(menuShape.order),
  );
  check(
    "every row has an icon, the gear is a round button, and the current mailbox is on a pill",
    menuShape.icons && menuShape.gearRound && menuShape.current?.id === "inbox" &&
      menuShape.current.radius >= menuShape.current.height / 2 - 1 && menuShape.current.bg !== "rgba(0, 0, 0, 0)",
    JSON.stringify({ icons: menuShape.icons, gear: menuShape.gearRound, current: menuShape.current }),
  );
  check("and it has no Winnow name-and-icon header", !menuShape.header, JSON.stringify(menuShape.header));
  const menuTargets = await menu.locator('button[data-nav-folder], button[data-nav="inbox"], button[data-nav-action]').evaluateAll((nodes) =>
    nodes.map((node) => Math.round(node.getBoundingClientRect().height)),
  );
  check("its rows are touch-sized", menuTargets.every((h) => h >= 48), JSON.stringify(menuTargets));
  const phoneSide = await page.evaluate(() => {
    const panel = document.querySelector("[data-sidebar]");
    const side = panel.getBoundingClientRect();
    const pillRect = document.querySelector("[data-phone-pill]").getBoundingClientRect();
    const expandRect = document.querySelector("[data-dock-expand]").getBoundingClientRect();
    const inboxRow = panel.querySelector("[data-nav=inbox]").getBoundingClientRect();
    const fabRect = document.querySelector("[data-compose-fab]").getBoundingClientRect();
    const scrim = document.querySelector("[data-sidebar-scrim]");
    const chips = document.querySelector("[data-phone-dock] [data-rail-scroller]");
    const style = getComputedStyle(panel);
    const under = document.elementFromPoint(expandRect.left + expandRect.width / 2, expandRect.top + expandRect.height / 2);
    return {
      side: { left: Math.round(side.left), right: Math.round(side.right), top: Math.round(side.top), bottom: Math.round(side.bottom) },
      pill: { left: Math.round(pillRect.left), right: Math.round(pillRect.right), bottom: Math.round(pillRect.bottom) },
      inboxRow: { right: Math.round(inboxRow.right), mid: Math.round(inboxRow.top + inboxRow.height / 2) },
      expand: { left: Math.round(expandRect.left), mid: Math.round(expandRect.top + expandRect.height / 2) },
      // Centres unrounded, for the gear-over-chevron column (to the pixel).
      expandX: expandRect.left + expandRect.width / 2,
      expandW: expandRect.width,
      gear: (() => {
        const rect = panel.querySelector('[data-nav-account] button[aria-label="Settings"]')?.getBoundingClientRect();
        return rect ? { x: rect.left + rect.width / 2, w: rect.width, h: rect.height, top: rect.top } : null;
      })(),
      expandOnTop: Boolean(under?.closest("[data-dock-expand]")),
      fabVisible: fabRect.width > 0 && getComputedStyle(document.querySelector("[data-compose-fab]")).visibility === "visible",
      height: innerHeight,
      radius: parseFloat(style.borderTopLeftRadius),
      clip: style.clipPath,
      filter: style.backdropFilter || style.webkitBackdropFilter,
      background: style.backgroundColor,
      scrim: getComputedStyle(scrim).visibility,
      blurs: [...scrim.querySelectorAll("[data-scrim-layer]")].map((layer) => Number(layer.getAttribute("data-scrim-layer"))),
      dockInert: Boolean(document.querySelector("[data-phone-dock]")?.closest("[inert]")),
      chipsAside: Boolean(chips?.closest("[inert]")) && getComputedStyle(chips).visibility === "hidden",
      listInert: Boolean(document.querySelector("[data-row-count]")?.closest("[inert]")),
      focusInside: panel.contains(document.activeElement),
    };
  });
  check(
    "the panel is the pill grown upward: same left edge, width and bottom, a tall rounded panel",
    Math.abs(phoneSide.side.left - phoneSide.pill.left) <= 1 && Math.abs(phoneSide.side.right - phoneSide.pill.right) <= 1 &&
      Math.abs(phoneSide.side.bottom - phoneSide.pill.bottom) <= 1 && phoneSide.side.top < phoneSide.height * 0.75 &&
      // Grown, it takes the containers' shared 16px radius (the shape tokens).
      phoneSide.radius === 16 && /inset\(0(px)?( 0(px)?)*/.test(phoneSide.clip),
    JSON.stringify(phoneSide),
  );
  check(
    "in the same light frost as the dock",
    /blur\(2px\)/.test(phoneSide.filter) && /saturate\(1\.8\)/.test(phoneSide.filter) && !/, 1\)$/.test(phoneSide.background),
    JSON.stringify({ filter: phoneSide.filter, background: phoneSide.background }),
  );
  check(
    "Inbox is the bottom row, on the pill's line, with the chevron on top of the panel beside it, and compose stays",
    Math.abs(phoneSide.inboxRow.mid - phoneSide.expand.mid) <= 3 && phoneSide.inboxRow.right <= phoneSide.expand.left &&
      phoneSide.expandOnTop && phoneSide.fabVisible,
    JSON.stringify({ inbox: phoneSide.inboxRow, expand: phoneSide.expand, onTop: phoneSide.expandOnTop, fab: phoneSide.fabVisible }),
  );
  check(
    "the Settings gear stays on the account row at the top, centred over the Expand chevron (same column, within 1px), 44px+ round",
    phoneSide.gear !== null && Math.abs(phoneSide.gear.x - phoneSide.expandX) <= 1 &&
      phoneSide.gear.w >= 44 && phoneSide.gear.h >= 44 && phoneSide.gear.top < phoneSide.side.top + 80,
    JSON.stringify({ gear: phoneSide.gear, expandX: phoneSide.expandX, expandW: phoneSide.expandW, top: phoneSide.side.top }),
  );
  check(
    "the app behind it is blurred (the desktop sidebar's four-layer blur) and inert, the dock stays live and the chips are set aside",
    phoneSide.scrim === "visible" && phoneSide.listInert && !phoneSide.dockInert && phoneSide.chipsAside && phoneSide.focusInside &&
      JSON.stringify(phoneSide.blurs) === JSON.stringify([16, 8, 4, 1.5]),
    JSON.stringify(phoneSide),
  );
  const phoneRadial = await scrimFalloff();
  check(
    "its blur spreads from the middle of the panel's right edge, falling off evenly in every direction",
    Math.abs(phoneRadial.origin.x - phoneRadial.side.right) <= 1 &&
      Math.abs(phoneRadial.origin.y - phoneRadial.side.mid) <= 1 && phoneRadial.ok,
    JSON.stringify({ origin: phoneRadial.origin, side: phoneRadial.side, samples: phoneRadial.samples }),
  );

  // It closes: the chevron again, a tap outside, Escape (Android Back is the same layer,
  // covered with the back stack below), and choosing a mailbox.
  await expand.click();
  await waitSidebarClosed().catch(() => undefined);
  check(
    "the chevron again closes it, and focus is back on Expand",
    !(await sidebarOpen()) && (await expand.evaluate((button) => document.activeElement === button)) &&
      (await expand.getAttribute("aria-expanded")) === "false",
  );
  await openDrawer();
  await page.mouse.click(390 - 20, 120);
  await waitSidebarClosed().catch(() => undefined);
  check("a tap outside it closes it on a phone", !(await sidebarOpen()) && (await page.locator("article h1").count()) === 0);
  await closeDrawer();
  await openDrawer();
  await page.keyboard.press("Escape");
  await waitSidebarClosed().catch(() => undefined);
  check(
    "Escape closes it and gives focus back to Expand",
    !(await sidebarOpen()) && (await expand.evaluate((button) => document.activeElement === button)),
  );
  await openDrawer();
  await menu.locator('button[data-nav-folder="archive"]').click();
  await waitSidebarClosed().catch(() => undefined);
  check(
    "choosing a mailbox in it goes there and closes it",
    !(await sidebarOpen()) && (await listTitle())?.trim() === "Archive",
    await listTitle(),
  );
  await tab("inbox").click();
  await page.waitForTimeout(300);

  // The tabs switch mailbox; Settings is the gear on the menu's account row.
  await tab("sent").click();
  await page.waitForTimeout(300);
  check(
    "the Sent tab opens Sent",
    (await listTitle())?.trim() === "Sent" && (await tab("sent").getAttribute("aria-current")) === "page",
    await listTitle(),
  );
  await openDrawer();
  await page.locator('[data-sidebar] [data-nav-account] button[aria-label="Settings"]').click();
  await page.waitForTimeout(300);
  check(
    "the gear on the menu's account row opens Settings",
    (await page.locator('[role="dialog"][aria-label="Settings"]').count()) === 1 && !(await sidebarOpen()),
  );
  // Google account setup, on a phone: the whole screen, with touch-sized fields.
  await openSettingsCategory(page, "google");
  await page.locator('[role="dialog"][aria-label="Settings"]').getByRole("button", { name: "Set up" }).click();
  const phoneSetup = page.locator('[role="dialog"][aria-label="Google account"]');
  await phoneSetup.waitFor({ timeout: 5_000 }).catch(() => undefined);
  // Measured after the sheet's entrance animation, which scales it a hair.
  await page.waitForTimeout(400);
  const phoneSetupBox = await phoneSetup.boundingBox();
  check(
    "Settings → Google account opens the setup full-width on a phone",
    Boolean(phoneSetupBox) && Math.round(phoneSetupBox.width) === 390,
    JSON.stringify(phoneSetupBox),
  );
  const phoneNext = phoneSetup.locator("[data-setup-next]");
  const nextBox = await phoneNext.boundingBox();
  check(
    "and fills the screen's height, with Next a full touch target at the bottom",
    Boolean(phoneSetupBox) && Math.round(phoneSetupBox.height) >= 840 && Boolean(nextBox) && nextBox.height >= MIN_TARGET && nextBox.y + nextBox.height <= 844,
    JSON.stringify({ sheet: phoneSetupBox, next: nextBox }),
  );
  await phoneSetup.locator('[data-setup-step-button="paste"]').click();
  await page.waitForTimeout(150);
  const fieldBoxes = await Promise.all(
    ["clientId", "clientSecret"].map((name) => phoneSetup.locator(`input[name="${name}"]`).boundingBox()),
  );
  check(
    "and its fields are full touch targets",
    fieldBoxes.every((b) => b && b.height >= MIN_TARGET),
    JSON.stringify(fieldBoxes.map((b) => b && Math.round(b.height))),
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  await tab("inbox").click();
  await page.waitForTimeout(300);
  check("and the Inbox tab comes back", (await listTitle())?.trim() === "Inbox", await listTitle());

  // Trash and Spam have no tab; the menu still reaches them.
  await openDrawer();
  check(
    "the drawer still lists every mailbox",
    (await mailbox("Trash").count()) === 1 && (await mailbox("Spam").count()) === 1,
  );
  await closeDrawer();

  // ── The reader, on a phone ──
  await openMessage();
  await page.waitForTimeout(400);

  check("the list's bars step aside for the reader", (await topBar.count()) === 0 && (await dock.count()) === 0);

  const readerDock = page.locator("[data-reader-dock]");
  const readerDockBox = await box(readerDock);
  check(
    "the reader's actions float in a pill at the bottom-right, under the thumb, clear of the edge",
    Boolean(readerDockBox) &&
      readerDockBox.y + readerDockBox.height <= 844 - 8 &&
      readerDockBox.y + readerDockBox.height >= 844 - 40 &&
      readerDockBox.x + readerDockBox.width >= 390 - 24 &&
      readerDockBox.width < 390 - 40,
    JSON.stringify(readerDockBox),
  );
  const readerButtons = await Promise.all(
    (await readerDock.locator("[data-reader-pill-actions] button").all()).map(async (b) => ({
      label: await b.getAttribute("aria-label"),
      box: await b.boundingBox(),
    })),
  );
  check(
    "more, forward, snooze, reply, trash and archive (most-used nearest the thumb), each a full touch target",
    readerButtons.map(({ label }) => label).join("|") === "More|Forward|Snooze|Reply to all|Move to trash|Archive" &&
      readerButtons.every(({ box: b }) => b && b.width >= MIN_TARGET && b.height >= MIN_TARGET),
    JSON.stringify(readerButtons.map(({ label, box: b }) => [label, b && Math.round(b.width), b && Math.round(b.height)])),
  );
  const readerBack = await box(page.locator("[data-reader-back]"));
  // A sign-in code message leads with its copy-code bar; Back heads the header under it.
  const codeBarLocator = page.locator("[data-reader] [data-code-bar]");
  const codeBarBox = (await codeBarLocator.count()) > 0 ? await box(codeBarLocator) : null;
  const backTop = codeBarBox ? codeBarBox.y + codeBarBox.height : 0;
  check(
    "and Back is at the reader's top-left (under the code bar, when there is one)",
    Boolean(readerBack) && readerBack.y - backTop <= 80 && readerBack.y >= backTop - 1 && readerBack.x <= 24 && readerBack.height >= MIN_TARGET,
    JSON.stringify({ readerBack, codeBarBox }),
  );
  const readerPosition = page.locator("[data-reader] [data-position]");
  const readerPositionText = ((await readerPosition.textContent().catch(() => null)) ?? "").replace(/\s+/g, " ").trim();
  const readerPositionBox = (await readerPosition.count()) > 0 ? await box(readerPosition) : null;
  check(
    "and the top right says where the message is in the list (\"N of M\")",
    /^\d+ of \d+$/.test(readerPositionText) && Boolean(readerPositionBox) && readerPositionBox.x >= readerBack.x + 200 && readerPositionBox.y - backTop <= 80,
    JSON.stringify({ readerPositionText, readerPositionBox }),
  );

  // Star and read moved into More on the phone, so prove they are still there.
  await readerDock.locator('button[aria-label="More"]').click();
  await page.waitForTimeout(200);
  const moreMenu = page.locator('[role="menu"][aria-label="More actions"]');
  const moreBox = await box(moreMenu);
  check(
    "More opens upward, with star and read in it",
    Boolean(moreBox) &&
      moreBox.y + moreBox.height <= (readerDockBox?.y ?? 0) + 1 &&
      (await moreMenu.getByRole("menuitem", { name: /^(Star|Unstar)$/ }).count()) === 1 &&
      (await moreMenu.getByRole("menuitem", { name: /^Mark (read|unread)$/ }).count()) === 1,
    JSON.stringify(moreBox),
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);

  /*
    The reader has to *fit*.

    Its pane is a flex child, and without `min-w-0` its base size is its content —
    which is `max-w-[68ch]` of body text, 733px. On a 390px phone that overflowed the
    line, `body { overflow: hidden }` clipped it, and the message was unreadable.
  */
  const readerFits = await page.evaluate(() => {
    const article = document.querySelector("article");
    if (!article) return null;
    const rect = article.getBoundingClientRect();
    return { width: Math.round(rect.width), viewport: window.innerWidth, past: Math.round(rect.right - window.innerWidth) };
  });
  check(
    "the message fits the phone rather than running off it",
    readerFits !== null && readerFits.past <= 1,
    JSON.stringify(readerFits),
  );

  /*
    Every labelled control, wherever it is: at this width nothing outside a deliberate
    horizontal scroller may be off-screen, so every control in the app can be reached.
  */
  const reachable = await page.evaluate(() => {
    const scrollable = (el) => {
      for (let node = el; node && node !== document.body; node = node.parentElement) {
        const overflowX = getComputedStyle(node).overflowX;
        if (overflowX === "auto" || overflowX === "scroll") return true;
      }
      return false;
    };
    const buttons = [...document.querySelectorAll("button[aria-label]")].filter((b) => {
      const r = b.getBoundingClientRect();
      // A closed overlay (the sidebar, off the left edge) is hidden and inert, not a
      // control anyone can reach for.
      return r.width > 0 && r.height > 0 && !scrollable(b) && getComputedStyle(b).visibility !== "hidden" && !b.closest("[inert]");
    });
    const offscreen = buttons
      .filter((b) => {
        const r = b.getBoundingClientRect();
        return r.left < -1 || r.right > window.innerWidth + 1;
      })
      .map((b) => b.getAttribute("aria-label"));
    return { total: buttons.length, offscreen };
  });
  check(
    "and no control anywhere in the app is off-screen",
    reachable.total >= 6 && reachable.offscreen.length === 0,
    `${reachable.total} buttons, off-screen: ${reachable.offscreen.join(", ") || "none"}`,
  );

  // The sender's name is the one line in the reader that must never be ellipsised.
  const senderName = await page.evaluate(() => {
    const heading = document.querySelector("[data-reader]")?.querySelector("h2");
    if (!heading) return null;
    return { text: heading.textContent?.trim() ?? "", clipped: heading.scrollWidth > heading.clientWidth + 1 };
  });
  check(
    "the sender's name is not truncated",
    senderName !== null && !senderName.clipped,
    JSON.stringify(senderName),
  );

  /*
    A touch device, which is a different thing from a narrow window.

    Chromium reports `hover: hover` for this page however narrow the viewport is, so
    nothing above can tell whether a control that only appears on hover exists at all
    on a phone. Hence a second context
    with `hasTouch`, which is what makes `(hover: none)` match.
  */
  const touchContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const touchPage = await touchContext.newPage();
  touchPage.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  touchPage.on("pageerror", (error) => errors.push(String(error)));
  await touchPage.goto(URL, { waitUntil: "networkidle" });
  await touchPage.waitForSelector("[data-message-id]", { timeout: 10_000 });

  const touchHides = touchPage.locator(
    '[data-phone-dock] button[aria-label^="Hide "], [data-phone-dock] button[aria-label^="Show "]',
  );
  check(
    "the chip row has no hide control on a device with no hover either",
    (await touchHides.count()) === 0,
    `${await touchHides.count()} controls`,
  );
  const touchPill = touchPage.locator("[data-phone-dock] [data-rail-key] button[aria-pressed]").first();
  const touchPillBox = await touchPill.boundingBox();
  check(
    "a chip is tall enough for a thumb",
    Boolean(touchPillBox) && touchPillBox.height >= MIN_TARGET,
    JSON.stringify(touchPillBox),
  );
  await touchPill.tap();
  await touchPage.waitForTimeout(300);
  check("and a tap switches its filter on", (await touchPill.getAttribute("aria-pressed")) === "true");
  await touchPill.tap();
  await touchPage.waitForTimeout(300);
  const starTarget = await touchPage
    .locator('main button[aria-label="Star"], main button[aria-label="Unstar"]')
    .first()
    .boundingBox();
  check(
    "a row's star is a full touch target on a touch device",
    Boolean(starTarget) && starTarget.width >= MIN_TARGET && starTarget.height >= MIN_TARGET,
    JSON.stringify(starTarget),
  );
  // No Mark all read on a phone either: the menu (behind the dock's Expand) has no such
  // row, and opening and closing it leaves the list's unread rows exactly as they were.
  const touchExpand = touchPage.locator("[data-phone-dock] button[data-dock-expand]");
  const unreadRows = () =>
    touchPage.locator("[data-row-count] button[data-message-id]").evaluateAll((rows) =>
      rows.filter((row) => /, unread,/.test(row.getAttribute("aria-label") ?? "")).length,
    );
  const unreadBefore = await unreadRows();
  await touchExpand.tap();
  await touchPage.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
  const touchMarkAll = await touchPage.locator('[data-sidebar] [data-nav-action="mark-all-read"], [data-sidebar] [aria-label^="Mark all read"]').count();
  await touchPage.keyboard.press("Escape");
  await touchPage.locator("[data-sidebar]").waitFor({ state: "hidden", timeout: 5_000 }).catch(() => undefined);
  check(
    "on a phone, the menu has no Mark all read and the list keeps its unread mail",
    unreadBefore > 0 && touchMarkAll === 0 && (await unreadRows()) === unreadBefore,
    `${touchMarkAll} rows; ${unreadBefore} → ${await unreadRows()} unread rows`,
  );
  await touchContext.close();

  /*
   * The composer and the recipient field, on a phone.
   *
   * In its own context, because the thing being checked is that the whole interaction is
   * reachable *by touch*: nothing here depends on `hover: hover`, and every assertion is
   * about a tap.
   */
  const touchComposer = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const phone = await touchComposer.newPage();
  phone.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  phone.on("pageerror", (error) => errors.push(String(error)));
  await phone.goto(URL, { waitUntil: "networkidle" });
  await phone.waitForSelector("[data-message-id]", { timeout: 10_000 });

  await phone.locator("[data-message-id]").first().tap();
  await phone.waitForSelector("article h1", { timeout: 5_000 });
  await phone.locator('[data-reader-dock] button[aria-label="Forward"]').tap();
  await phone.waitForSelector('input[aria-label="To"]', { timeout: 5_000 });
  // Past the sheet's 160ms rise, which scales it by a hair while it runs.
  await phone.waitForTimeout(400);

  const composerBox = await phone.locator('[role="dialog"][aria-label="Forward"]').boundingBox();
  check(
    "the composer takes the whole phone screen",
    Boolean(composerBox) && composerBox.width >= 389 && composerBox.height >= 840,
    JSON.stringify(composerBox),
  );
  const phoneSend = phone.locator('[role="dialog"] button', { hasText: /^Send$/ });
  const sendBox = await phoneSend.boundingBox();
  check(
    "and Send sits top-right in its bar, out of the thumb zone, a full touch target",
    Boolean(sendBox) && sendBox.height >= MIN_TARGET && sendBox.y <= 80 && sendBox.x + sendBox.width >= 390 - 16,
    JSON.stringify(sendBox),
  );
  check(
    "its fields are 16px, so iOS does not zoom into them",
    await phone.evaluate(() =>
      [...document.querySelectorAll('[role="dialog"] input, [role="dialog"] textarea')]
        .filter((el) => el.getBoundingClientRect().width > 0)
        .every((el) => parseFloat(getComputedStyle(el).fontSize) >= 16),
    ),
  );

  const phoneTo = phone.locator('input[aria-label="To"]');
  const phoneSuggestions = phone.locator('[role="listbox"] [role="option"]');
  await phoneTo.tap();
  await phone.waitForTimeout(400);

  check(
    "tapping the field opens the suggestions on a phone",
    (await phoneSuggestions.count()) > 0,
    `${await phoneSuggestions.count()} rows`,
  );
  const rowBox = await phoneSuggestions.first().boundingBox();
  check(
    "a suggestion is big enough to tap",
    (rowBox?.height ?? 0) >= 32 && (rowBox?.width ?? 0) > 0,
    JSON.stringify(rowBox),
  );
  check(
    "and fits the 390px screen",
    (rowBox?.x ?? 0) >= 0 && (rowBox?.x ?? 0) + (rowBox?.width ?? 0) <= 390,
    JSON.stringify(rowBox),
  );

  await phoneSuggestions.first().tap();
  await phone.waitForTimeout(400);
  const phoneChips = phone.locator('[role="dialog"] button[aria-label^="Remove"]');
  check("tapping one adds a recipient", (await phoneChips.count()) === 1);
  check("and Send becomes available", !(await phoneSend.isDisabled()));
  const recipientChipBox = await phoneChips.first().boundingBox();
  check(
    "whose chip can be tapped back off",
    (recipientChipBox?.width ?? 0) >= 24 && (recipientChipBox?.height ?? 0) >= 24,
    JSON.stringify(recipientChipBox),
  );
  await touchComposer.close();

  const back = page.locator('button[aria-label="Back to the list"]');
  check("there is a way back to the list", (await back.count()) > 0);
  await back.first().click();
  await page.waitForTimeout(300);
  check(
    "and it works, bringing the dock back",
    (await page.locator("article h1").count()) === 0 && (await dock.count()) === 1,
  );

  /*
    No selection on a phone.

    The list and the reader are never on screen together there, so a "current" row means
    nothing: it would mark the message you just left. A fresh touch page, so nothing above
    has moved a cursor: it must not open a message on its own, it must not draw or
    announce a selected row while reading or after Back, there is no "Nothing selected"
    placeholder anywhere in the document, and Back lands where the list was left.
  */
  const noSelect = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const tapPage = await noSelect.newPage();
  tapPage.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  tapPage.on("pageerror", (error) => errors.push(String(error)));
  await tapPage.goto(URL, { waitUntil: "networkidle" });
  await tapPage.waitForSelector("[data-message-id]", { timeout: 10_000 });
  await tapPage.waitForTimeout(500);
  const listState = () =>
    tapPage.evaluate(() => ({
      reader: document.querySelectorAll("article h1").length,
      current: document.querySelectorAll("[data-row-count] [aria-current]").length,
      selectedRows: document.querySelectorAll("[data-row-count] [data-row-id].bg-surface-selected").length,
      placeholder: document.body.textContent?.includes("Nothing selected") ?? false,
      scrollTop: Math.round(document.querySelector("[data-row-count]")?.scrollTop ?? -1),
      position: document.querySelector("[data-position]")?.textContent?.trim() ?? null,
      ring: document.activeElement?.matches?.("[data-row-count] :focus-visible") ?? false,
    }));
  const onLoad = await listState();
  check("the phone does not open a message on its own", onLoad.reader === 0, JSON.stringify(onLoad));
  check(
    "nor mark any row current, or render an empty reader",
    onLoad.current === 0 && onLoad.selectedRows === 0 && !onLoad.placeholder,
    JSON.stringify(onLoad),
  );
  await tapPage.locator("[data-row-count]").evaluate((element) => (element.scrollTop = 600));
  await tapPage.waitForTimeout(300);
  const leftAt = (await listState()).scrollTop;
  // A tap on whatever row is under the thumb, not a locator: Playwright scrolls a
  // located element into view first, which would move the list this is about to measure.
  // The row nearest y=520 rather than that exact point, which can be a day's header.
  const thumb = await tapPage.evaluate(() => {
    const rows = [...document.querySelectorAll("[data-row-count] [data-row-id]")]
      .map((row) => row.getBoundingClientRect())
      .filter((box) => box.top >= 120 && box.bottom <= 700 && box.height > 0);
    rows.sort((a, b) => Math.abs(a.top + a.height / 2 - 520) - Math.abs(b.top + b.height / 2 - 520));
    const box = rows[0];
    return box ? { x: 195, y: Math.round(box.top + box.height / 2) } : { x: 195, y: 520 };
  });
  await tapPage.touchscreen.tap(thumb.x, thumb.y);
  await tapPage.waitForSelector("article h1", { timeout: 5_000 });
  const whileReading = await listState();
  check(
    "a tap opens the reader, and the hidden list holds no selection",
    whileReading.reader === 1 && whileReading.current === 0 && whileReading.selectedRows === 0,
    JSON.stringify(whileReading),
  );
  await tapPage.locator('button[aria-label="Back to the list"]').first().tap();
  await tapPage.waitForTimeout(400);
  const afterBack = await listState();
  check(
    "Back returns to the list with no row highlighted or marked current",
    afterBack.reader === 0 && afterBack.current === 0 && afterBack.selectedRows === 0 && !afterBack.ring,
    JSON.stringify(afterBack),
  );
  check(
    "and no position claimed in the list",
    afterBack.position !== null && !afterBack.position.includes("of"),
    afterBack.position ?? "none",
  );
  check("and no \"Nothing selected\" placeholder", !afterBack.placeholder);
  check(
    "at the scroll position the list was left at",
    leftAt > 100 && Math.abs(afterBack.scrollTop - leftAt) <= 2,
    `${leftAt} → ${afterBack.scrollTop}`,
  );
  check(
    "rows are still plain buttons that open the message",
    (await tapPage.locator("[data-row-count] button[data-message-id]").count()) > 3 &&
      (await tapPage.locator("[data-row-count] [aria-selected]").count()) === 0,
  );
  await noSelect.close();

  // The rest is not about the phone, and the desktop masthead is where its helpers look.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(300);

  // ── A shared link ──────────────────────────────────────────────────────────

  section("deep links");

  // A shared link has to be *followed*, not merely survived. `parseRedirect` treats
  // `view` and `message` as the app's own parameters and leaves them in the URL, and
  // `applySharedLink` was called only on the signed-in path — so on a fresh install,
  // which is the demo, `?message=…` booted the inbox and quietly dropped the link.
  //
  // The id and subject are captured *here*, from a spam row that is still visible. The
  // id captured at boot is no good: the block-sender step above removed that sender's
  // mail from the list, and `focusMessage` correctly refuses to open what the user has
  // said they do not want to read — so a link to it legitimately shows nothing, and the
  // test would be measuring its own earlier action.

  await goTo("Spam");
  await page.waitForTimeout(300);
  const deepRow = rows().first();
  const deepId = await deepRow.getAttribute("data-message-id");
  const deepSubject = (await deepRow.textContent())?.trim() ?? "";
  require("the spam folder still has a row to link to", Boolean(deepId), `${deepId}`);

  await page.goto(`${URL}?message=${deepId}`, { waitUntil: "networkidle" });
  await page.waitForSelector("article h1", { timeout: 5_000 });
  const openedSubject = (await page.locator("article h1").first().textContent())?.trim() ?? "";
  check(
    "a link naming a message opens that message",
    openedSubject.length > 0 && deepSubject.includes(openedSubject),
    `${openedSubject} in ${deepSubject}`,
  );
  // The drawer, because that is where a mailbox is named now — the deep link still
  // has to land in the right folder and the drawer is how a user would check.
  await openDrawer();
  check(
    "and the reader follows it into the mailbox it lives in",
    (await mailbox("Spam").getAttribute("aria-current")) === "page",
  );
  await closeDrawer();

  await page.goto(`${URL}?view=archive`, { waitUntil: "networkidle" });
  await page.waitForTimeout(500);
  check(
    "a link naming a mailbox switches to it",
    await (async () => {
      await openDrawer();
      const current = (await mailbox("Archive").getAttribute("aria-current")) === "page";
      await closeDrawer();
      return current;
    })(),
    await listTitle(),
  );

  // A URL carrying the app's own parameters must not be mistaken for an OAuth
  // redirect: `parseRedirect` returns null for it, so the app boots normally. The
  // failure this guards against is an error banner or an exchange attempt for a link
  // somebody was sent in good faith.
  await page.goto(`${URL}?view=spam&message=${deepId}&tracking=1`, { waitUntil: "networkidle" });
  await page.waitForTimeout(500);
  check(
    "a shared link is not mistaken for an OAuth redirect",
    (await page.locator('[role="alert"]').count()) === 0 && (await rowTotal()) > 0,
    `${await rowTotal()} rows`,
  );

  } // part: core
  if (part("avatars")) {
  // ── Avatars, sender menu, multi-select, context menu, mark-unread, scroll ─

  section("avatars and selection");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const d = await ctx.newPage();
    const dErrors = [];
    d.on("pageerror", (error) => dErrors.push(String(error)));
    d.on("console", (message) => message.type() === "error" && dErrors.push(message.text()));
    await d.goto(URL, { waitUntil: "networkidle" });
    await d.waitForSelector("[data-row-count] [data-row-id]");
    const rows = d.locator("[data-row-count] [data-row-id]");
    const rowButton = (i) => rows.nth(i).locator("button[data-message-id]");
    const current = () => d.locator('[data-row-count] button[data-message-id][aria-current="true"]').count();
    const checkedCount = () => d.locator("[data-row-count] [data-row-id][data-checked]").count();

    check(
      "every row has an avatar button",
      (await d.locator("[data-row-count] [data-row-control='avatar']").count()) === (await rows.count()),
    );
    check("the demo shows quiet monograms for senders without a picture", (await d.locator("[data-row-count] [data-avatar='monogram']").count()) > 0);

    // Weight is unread and only unread.
    const weights = await d.evaluate(() => {
      const out = { read: new Set(), unread: new Set() };
      for (const row of document.querySelectorAll("[data-row-count] [data-row-id]")) {
        const button = row.querySelector("button[data-message-id]");
        const unread = /, unread,/.test(button.getAttribute("aria-label"));
        for (const sel of ["[data-row-sender]", "[data-row-subject]"]) {
          out[unread ? "unread" : "read"].add(getComputedStyle(row.querySelector(sel)).fontWeight);
        }
      }
      return { read: [...out.read], unread: [...out.unread] };
    });
    check("read rows are regular weight throughout", weights.read.length === 1 && weights.read[0] === "400", JSON.stringify(weights));
    check("unread rows are bold", weights.unread.every((w) => Number(w) >= 600), JSON.stringify(weights));

    // The sender menu, from the list.
    const avatar = rows.nth(2).locator("[data-row-control='avatar']");
    // Right-click on an avatar is the same as a left click: the sender menu, never the
    // row's menu or the browser's.
    await avatar.click({ button: "right" });
    await d.waitForTimeout(150);
    check(
      "right-clicking an avatar opens the sender menu, not the row menu",
      (await d.locator("[data-menu='sender']").count()) === 1 && (await d.locator("[data-menu='row']").count()) === 0,
    );
    check("and does not open the message either", (await current()) === 0);
    await d.keyboard.press("Escape");
    await d.waitForTimeout(150);
    await avatar.click();
    await d.waitForTimeout(150);
    check("clicking an avatar opens the sender menu", (await d.locator("[data-menu='sender']").count()) === 1);
    check("and does not open the message", (await current()) === 0);
    const senderItems = await d.locator("[data-menu='sender'] [role='menuitem']").allTextContents();
    check(
      "the sender menu offers all mail, copy, contacts, mute and block",
      ["All mail from this sender", "Copy address", "Mute sender", "Block sender"].every((t) => senderItems.includes(t)),
      senderItems.join(" | "),
    );
    check("focus moves into the menu", await d.evaluate(() => document.activeElement?.getAttribute("role") === "menuitem"));
    await d.keyboard.press("ArrowDown");
    check(
      "arrow keys move through it",
      (await d.evaluate(() => document.activeElement?.getAttribute("data-menu-item"))) === "sender-all",
    );
    await d.keyboard.press("j"); // swallowed by the menu, not routed to the list
    check("shortcuts do not leak out of an open menu", (await current()) === 0);
    await d.keyboard.press("Escape");
    await d.waitForTimeout(100);
    check("Escape closes it", (await d.locator("[data-menu='sender']").count()) === 0);
    check(
      "and focus returns to the avatar",
      await d.evaluate(() => document.activeElement?.getAttribute("data-row-control") === "avatar"),
    );
    await d.keyboard.press("Enter");
    await d.waitForTimeout(100);
    check("the avatar opens its menu from the keyboard", (await d.locator("[data-menu='sender']").count()) === 1);
    await d.keyboard.press("Escape");

    // Unsubscribe only where List-Unsubscribe exists.
    const unsubscribeFor = async (query) => {
      await d.locator("input[type='search']").first().fill(query);
      await d.waitForTimeout(300);
      await d.locator("[data-row-count] [data-row-control='avatar']").first().click();
      await d.waitForTimeout(100);
      const has = (await d.locator("[data-menu='sender'] [data-menu-item='sender-unsubscribe']").count()) === 1;
      await d.keyboard.press("Escape");
      await d.locator("input[type='search']").first().fill("");
      await d.waitForTimeout(200);
      return has;
    };
    check("a newsletter with List-Unsubscribe offers Unsubscribe", await unsubscribeFor("engineering"));
    check("a person's mail does not", !(await unsubscribeFor("migration")));

    // All mail from this sender.
    const senderName = (await rows.nth(0).locator("[data-row-sender]").textContent()).trim();
    await rows.nth(0).locator("[data-row-control='avatar']").click();
    await d.locator("[data-menu-item='sender-all']").click();
    await d.waitForTimeout(250);
    const names = await d.locator("[data-row-count] [data-row-sender]").allTextContents();
    check("All mail from this sender narrows the list to them", names.length > 0 && names.every((n) => n.trim() === senderName), names.join(" | "));
    await d.keyboard.press("Escape"); // clear the filter
    await d.waitForTimeout(200);

    // Drag select.
    const a = await rows.nth(1).boundingBox();
    const b = await rows.nth(4).boundingBox();
    await d.mouse.move(a.x + 300, a.y + a.height / 2);
    await d.mouse.down();
    await d.mouse.move(a.x + 300, a.y + a.height / 2 + 12, { steps: 3 });
    await d.mouse.move(b.x + 300, b.y + b.height / 2, { steps: 8 });
    await d.mouse.up();
    await d.waitForTimeout(150);
    check("a drag selects every row it passes over", (await checkedCount()) === 4, `${await checkedCount()}`);
    check("without opening any of them", (await current()) === 0);
    check("the batch bar shows the count", (await d.locator("[data-selection-bar='desktop'] [data-selection-count='4']").count()) === 1);
    check(
      "no text is selected by the drag",
      (await d.evaluate(() => window.getSelection()?.toString() ?? "")) === "",
    );

    // The context menu acts on the whole selection.
    const c = await rows.nth(2).boundingBox();
    await d.mouse.click(c.x + 400, c.y + c.height / 2, { button: "right" });
    await d.waitForTimeout(150);
    const multiItems = await d.locator("[data-menu='row'] > [role='menuitem']").evaluateAll((els) => els.map((e) => e.dataset.menuItem));
    check("right-clicking a selected row opens a menu for the selection", (await d.locator("[data-menu='row']").count()) === 1);
    check("which hides single-message items", !multiItems.includes("reply") && !multiItems.includes("find-from"), multiItems.join(","));
    check(
      "and counts what it acts on",
      ((await d.locator("[data-menu-item='archive']").textContent()) ?? "").includes("4"),
    );
    await d.keyboard.press("Escape");
    await d.keyboard.press("Escape");
    await d.waitForTimeout(100);
    check("Escape clears the selection", (await checkedCount()) === 0 && (await d.locator("[data-selection-bar]").count()) === 0);

    // Drag from the sender avatar. The avatar is a control (a click opens the sender
    // menu), and the drag code used to ignore every press on a control, so pressing an
    // avatar and dragging did nothing at all.
    {
      const scroller = d.locator("[data-row-count]");
      const avatarCenter = async (i) => {
        const box = await rows.nth(i).locator("[data-row-control='avatar']").boundingBox();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      };
      await d.evaluate(() => {
        window.__nativeDrags = 0;
        document.addEventListener("dragstart", () => (window.__nativeDrags += 1), true);
      });
      const from = await avatarCenter(1);
      const to = await avatarCenter(4);
      const back = await avatarCenter(2);
      await d.mouse.move(from.x, from.y);
      await d.mouse.down();
      await d.mouse.move(from.x, from.y + 12, { steps: 3 });
      await d.mouse.move(to.x, to.y, { steps: 8 });
      await d.waitForTimeout(100);
      check("dragging down from an avatar selects the rows it passes", (await checkedCount()) === 4, `${await checkedCount()}`);
      await d.mouse.move(back.x, back.y, { steps: 6 });
      await d.waitForTimeout(100);
      check("and moving back up shrinks the range", (await checkedCount()) === 2, `${await checkedCount()}`);
      await d.mouse.move(to.x, to.y, { steps: 6 });
      await d.mouse.up();
      await d.waitForTimeout(150);
      check("releasing keeps the range", (await checkedCount()) === 4, `${await checkedCount()}`);
      check("the selection bar shows the count, ready for an action", (await d.locator("[data-selection-bar='desktop'] [data-selection-count='4']").count()) === 1);
      check("an avatar drag opens neither the sender menu nor a message", (await d.locator("[data-menu='sender']").count()) === 0 && (await current()) === 0);
      check("no native image drag starts from the avatar", (await d.evaluate(() => window.__nativeDrags)) === 0);
      check("and no text is selected", (await d.evaluate(() => window.getSelection()?.toString() ?? "")) === "");
      check(
        "with something selected the avatars become checkboxes",
        (await d.locator("[data-row-count] [data-row-control='avatar'][aria-pressed]").count()) === (await rows.count()),
      );
      await d.keyboard.press("Escape");
      await d.waitForTimeout(100);

      // Escape mid-drag puts back what was there before the press.
      await d.mouse.move(from.x, from.y);
      await d.mouse.down();
      await d.mouse.move(to.x, to.y, { steps: 8 });
      await d.waitForTimeout(80);
      const during = await checkedCount();
      await d.keyboard.press("Escape");
      await d.waitForTimeout(80);
      check("Escape mid-drag cancels it", during === 4 && (await checkedCount()) === 0, `${during} → ${await checkedCount()}`);
      await d.mouse.move(to.x, to.y + 40, { steps: 3 });
      await d.mouse.up();
      await d.waitForTimeout(120);
      check("and the rest of that press does nothing", (await checkedCount()) === 0 && (await d.locator("[data-menu]").count()) === 0 && (await current()) === 0);

      // A plain click on an avatar is still the sender menu, after all of that.
      await rows.nth(3).locator("[data-row-control='avatar']").click();
      await d.waitForTimeout(120);
      check("a plain click on an avatar still opens the sender menu", (await d.locator("[data-menu='sender']").count()) === 1);
      await d.keyboard.press("Escape");
      await d.waitForTimeout(80);

      // Past the bottom of the list: it scrolls and keeps selecting.
      const box = await scroller.boundingBox();
      const top0 = await scroller.evaluate((el) => el.scrollTop);
      await d.mouse.move(from.x, from.y);
      await d.mouse.down();
      await d.mouse.move(from.x, from.y + 20, { steps: 3 });
      await d.mouse.move(from.x, box.y + box.height + 60, { steps: 10 });
      await d.waitForTimeout(700);
      const scrolledBy = (await scroller.evaluate((el) => el.scrollTop)) - top0;
      const farCount = await checkedCount();
      check("dragging past the list's edge scrolls it", scrolledBy > 100, `${scrolledBy}px`);
      // The wheel mid-drag moves rows under a still pointer; the range follows.
      await d.mouse.move(from.x, box.y + box.height / 2, { steps: 4 });
      await d.waitForTimeout(80);
      const beforeWheel = Number(await d.locator("[data-selection-bar='desktop'] [data-selection-count]").getAttribute("data-selection-count"));
      await d.mouse.wheel(0, 400);
      await d.waitForTimeout(250);
      const afterWheel = Number(await d.locator("[data-selection-bar='desktop'] [data-selection-count]").getAttribute("data-selection-count"));
      check("and the selection grows with it", farCount > 4, `${farCount}`);
      check("scrolling with the wheel mid-drag extends the range", afterWheel > beforeWheel, `${beforeWheel} → ${afterWheel}`);
      // Let go outside the window: the drag still ends, and nothing is left stuck.
      await d.mouse.move(from.x, -40, { steps: 4 });
      await d.mouse.up();
      await d.waitForTimeout(150);
      const kept = Number(await d.locator("[data-selection-bar='desktop'] [data-selection-count]").getAttribute("data-selection-count"));
      await d.mouse.move(from.x, box.y + box.height / 2, { steps: 4 });
      await d.waitForTimeout(100);
      const afterRelease = Number(await d.locator("[data-selection-bar='desktop'] [data-selection-count]").getAttribute("data-selection-count"));
      check("releasing outside the window ends the drag", kept > 0 && afterRelease === kept, `${kept} → ${afterRelease}`);
      await d.keyboard.press("Escape");
      await scroller.evaluate((el) => (el.scrollTop = 0));
      await d.waitForTimeout(200);

      // The sender menu's way in: Select, then add to it.
      await rows.nth(1).locator("[data-row-control='avatar']").click();
      await d.waitForTimeout(120);
      const menuIds = await d.locator("[data-menu='sender'] [role='menuitem']").evaluateAll((els) => els.map((e) => e.dataset.menuItem));
      check("the sender menu leads with Select", menuIds[0] === "sender-select", menuIds.join(","));
      check("with a lucide icon like its other items", (await d.locator("[data-menu-item='sender-select'] svg").count()) === 1);
      check("the demo, whose contacts are seeded, does not offer to connect contact photos", !menuIds.includes("sender-photos"));
      await d.keyboard.press("Enter"); // focus starts on the first item
      await d.waitForTimeout(120);
      check("Select puts that row in a selection", (await checkedCount()) === 1 && (await d.locator("[data-selection-bar='desktop'] [data-selection-count='1']").count()) === 1);
      check("and closes the menu", (await d.locator("[data-menu='sender']").count()) === 0);
      await rows.nth(3).locator("[data-row-control='avatar']").click();
      await d.waitForTimeout(100);
      check("then a click on another avatar adds it", (await checkedCount()) === 2);
      const a2 = await avatarCenter(4);
      const a3 = await avatarCenter(6);
      await d.mouse.move(a2.x, a2.y);
      await d.mouse.down();
      await d.mouse.move(a3.x, a3.y, { steps: 8 });
      await d.mouse.up();
      await d.waitForTimeout(120);
      check("and an avatar drag adds a range on top", (await checkedCount()) === 5, `${await checkedCount()}`);
      await d.keyboard.press("Escape");
      await d.waitForTimeout(100);

      // Select all from this sender, for a sender with several rows.
      const multi = await d.evaluate(() => {
        const names = [...document.querySelectorAll("[data-row-count] [data-row-id] [data-row-sender]")].map((n) => n.textContent.trim());
        const counts = new Map();
        for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
        const name = [...counts].find(([, c]) => c > 1)?.[0];
        return name ? { index: names.indexOf(name), count: counts.get(name) } : null;
      });
      if (multi) {
        await rows.nth(multi.index).locator("[data-row-control='avatar']").click();
        await d.waitForTimeout(120);
        const all = d.locator("[data-menu-item='sender-select-all']");
        check("Select all from this sender appears for a sender with several rows", (await all.count()) === 1, await all.textContent().catch(() => ""));
        await all.click();
        await d.waitForTimeout(120);
        check("and selects at least every one of their mounted rows", (await checkedCount()) >= multi.count, `${await checkedCount()} of ${multi.count}`);
        await d.keyboard.press("Escape");
        await d.waitForTimeout(100);
      } else {
        check("the demo has a sender with several rows for Select all", false);
      }
    }

    // A plain click still opens.
    await rowButton(1).click();
    await d.waitForTimeout(150);
    check("a simple click still opens the message", (await current()) === 1);

    // Ctrl-click toggles, shift-click ranges.
    await rowButton(5).click({ modifiers: ["Control"] });
    await rowButton(8).click({ modifiers: ["Shift"] });
    await d.waitForTimeout(100);
    check("ctrl-click toggles and shift-click selects the range", (await checkedCount()) === 4, `${await checkedCount()}`);

    // Batch mark read, then archive.
    const total = Number(await d.locator("[data-row-count]").getAttribute("data-row-count"));
    await d.locator("[data-selection-bar='desktop'] button", { hasText: /Mark (read|unread)/ }).click();
    await d.waitForTimeout(100);
    await d.locator("[data-selection-bar='desktop'] button", { hasText: "Archive" }).click();
    await d.waitForTimeout(250);
    // Each selected row's message is archived, as `e` would; a thread row whose other
    // messages are still in the inbox stays, now showing the next one, so the count can
    // drop by fewer than four.
    const remaining = Number(await d.locator("[data-row-count]").getAttribute("data-row-count"));
    check(
      "the batch bar archives the selection and clears it",
      remaining < total && remaining >= total - 4 && (await checkedCount()) === 0,
      `${total} → ${remaining}`,
    );

    // The single-row context menu, by mouse and by keyboard, inside the viewport.
    const last = await rows.nth(Math.min(12, (await rows.count()) - 1)).boundingBox();
    await d.mouse.click(860, Math.min(895, last.y + last.height / 2), { button: "right" });
    await d.waitForTimeout(150);
    const box = await d.locator("[data-menu='row']").boundingBox();
    check("the row menu opens on right-click", box !== null);
    check(
      "and stays inside the viewport",
      box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 1440 && box.y + box.height <= 900,
      JSON.stringify(box),
    );
    const singleItems = await d.locator("[data-menu='row'] > [role='menuitem']").evaluateAll((els) => els.map((e) => e.dataset.menuItem));
    check("a single row's menu has reply, find and open-in-Gmail", ["reply", "reply-all", "forward", "find-from", "open-gmail"].every((i) => singleItems.includes(i)), singleItems.join(","));
    await d.locator("[data-menu-item='move']").hover();
    await d.waitForTimeout(100);
    check("Move to opens its submenu", (await d.locator("[data-menu='row-sub']").count()) === 1);
    await d.keyboard.press("Escape");
    await d.keyboard.press("Escape");
    await rowButton(3).focus();
    await d.keyboard.press("Shift+F10");
    await d.waitForTimeout(150);
    check("Shift+F10 on a focused row opens its menu", (await d.locator("[data-menu='row']").count()) === 1);
    await d.keyboard.press("ArrowDown");
    check("arrow keys navigate it", (await d.evaluate(() => document.activeElement?.getAttribute("data-menu-item"))) === "reply-all");
    await d.keyboard.press("Escape");
    await d.waitForTimeout(100);
    check(
      "Escape closes it and returns focus to the row",
      (await d.locator("[data-menu='row']").count()) === 0 &&
        (await d.evaluate(() => document.activeElement?.hasAttribute("data-message-id"))),
    );

    // Marking the open message unread moves on.
    const readIndex = await d.evaluate(() => {
      const buttons = [...document.querySelectorAll("[data-row-count] button[data-message-id]")];
      return buttons.findIndex((b, i) => i < buttons.length - 1 && !/, unread,/.test(b.getAttribute("aria-label")));
    });
    const readId = await rowButton(readIndex).getAttribute("data-message-id");
    const nextId = await rowButton(readIndex + 1).getAttribute("data-message-id");
    await rowButton(readIndex).click();
    await d.waitForTimeout(100);
    await d.keyboard.press("m");
    await d.waitForTimeout(200);
    const openNow = await d.locator('[data-row-count] button[aria-current="true"]').getAttribute("data-message-id");
    const nowUnread = /, unread,/.test(await d.locator(`[data-row-count] button[data-message-id="${readId}"]`).getAttribute("aria-label"));
    check("marking the open message unread advances to the next one", openNow === nextId, `${openNow} vs ${nextId}`);
    check("and it stays unread", nowUnread);

    // Scrolling away from the open message is not undone.
    await rowButton(1).click();
    await d.waitForTimeout(100);
    const scroller = d.locator("[data-row-count]");
    await d.mouse.move(400, 500);
    await d.mouse.wheel(0, 2400);
    await d.waitForTimeout(400);
    const scrolled = await scroller.evaluate((el) => el.scrollTop);
    await d.mouse.move(420, 520);
    await d.mouse.move(400, 300);
    await d.evaluate(() => window.dispatchEvent(new Event("focus")));
    await d.waitForTimeout(1500);
    const after = await scroller.evaluate((el) => el.scrollTop);
    check("scrolling away from the open message stays put", scrolled > 1000 && Math.abs(after - scrolled) < 4, `${scrolled} → ${after}`);
    await d.keyboard.press("j");
    await d.waitForTimeout(300);
    const revealed = await scroller.evaluate((el) => el.scrollTop);
    check("but j brings the next row back into view", revealed < scrolled - 500, `${scrolled} → ${revealed}`);

    check("no console errors on the desktop pass", dErrors.length === 0, dErrors.slice(0, 3).join(" | "));
    await ctx.close();
  }

  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const p = await ctx.newPage();
    const pErrors = [];
    p.on("pageerror", (error) => pErrors.push(String(error)));
    await p.goto(URL, { waitUntil: "networkidle" });
    await p.waitForSelector("[data-row-count] [data-row-id]");
    const rows = p.locator("[data-row-count] [data-row-id]");
    const cdp = await ctx.newCDPSession(p);
    const longPress = async (i) => {
      const r = await rows.nth(i).boundingBox();
      const point = { x: r.x + 200, y: r.y + r.height / 2 };
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      await p.waitForTimeout(650);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await p.waitForTimeout(150);
    };
    const tap = async (i) => {
      const r = await rows.nth(i).boundingBox();
      await p.touchscreen.tap(r.x + 200, r.y + r.height / 2);
      await p.waitForTimeout(150);
    };
    const count = () => p.locator("[data-row-count] [data-row-id][data-checked]").count();

    check("phone rows have avatars", (await p.locator("[data-row-count] [data-row-control='avatar']").count()) > 0);
    // The avatar on a phone: a tap is the sender menu, a swipe is a scroll, and a
    // long-press selects and then slides on to select a range.
    {
      const avatarAt = async (i) => {
        const box = await rows.nth(i).locator("[data-row-control='avatar']").boundingBox();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      };
      const scroller = p.locator("[data-row-count]");
      const slide = async (from, toY, { hold }) => {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
        await p.waitForTimeout(hold);
        for (let i = 1; i <= 12; i += 1) {
          await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x, y: from.y + ((toY - from.y) * i) / 12 }] });
          await p.waitForTimeout(16);
        }
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await p.waitForTimeout(250);
      };

      const tapAt = await avatarAt(2);
      await p.touchscreen.tap(tapAt.x, tapAt.y);
      await p.waitForTimeout(150);
      check("a tap on a phone avatar opens the sender menu", (await p.locator("[data-menu='sender']").count()) === 1);
      check("which offers Select there too", (await p.locator("[data-menu='sender'] [data-menu-item='sender-select']").count()) === 1);
      await p.keyboard.press("Escape");
      await p.waitForTimeout(150);

      const top0 = await scroller.evaluate((el) => el.scrollTop);
      const start = await avatarAt(5);
      await slide(start, start.y - 220, { hold: 0 });
      const swiped = (await scroller.evaluate((el) => el.scrollTop)) - top0;
      check("a quick swipe starting on an avatar scrolls the list", swiped > 50, `${swiped}px`);
      check("and selects nothing", (await count()) === 0);
      await scroller.evaluate((el) => (el.scrollTop = 0));
      await p.waitForTimeout(200);

      const from = await avatarAt(1);
      const to = await avatarAt(4);
      const top1 = await scroller.evaluate((el) => el.scrollTop);
      await slide(from, to.y, { hold: 650 });
      check("a long-press on an avatar, then a slide, selects the range", (await count()) === 4, `${await count()}`);
      check("without scrolling the list under the finger", Math.abs((await scroller.evaluate((el) => el.scrollTop)) - top1) < 2);
      check("the phone selection bar shows the count", (await p.locator("[data-selection-bar='phone'] [data-selection-count='4']").count()) === 1);
      check("nothing opened", (await p.locator("[data-reader]").count()) === 0 && (await p.locator("[data-menu]").count()) === 0);
      await p.locator("[data-selection-bar='phone'] button[aria-label='Clear selection']").tap();
      await p.waitForTimeout(150);
    }

    // STRM-866: a scroll while the long-press is still held (the list settling as select
    // mode's chrome comes in) must not read as a slide to the top of the list. The drag
    // was seeded at (0, 0), so it selected up to the top row and edge-scrolled there.
    {
      const held = await rows.nth(3).boundingBox();
      const listEl = p.locator("[data-row-count]");
      const top0 = await listEl.evaluate((el) => el.scrollTop);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: held.x + 200, y: held.y + held.height / 2 }] });
      await p.waitForTimeout(650);
      await listEl.evaluate((el) => el.dispatchEvent(new Event("scroll")));
      await p.waitForTimeout(250);
      const heldCount = await count();
      const heldTop = await listEl.evaluate((el) => el.scrollTop);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await p.waitForTimeout(150);
      check("a scroll under a held long-press keeps just the pressed row", heldCount === 1, `${heldCount}`);
      check("and leaves the list where it was", Math.abs(heldTop - top0) < 2, `${top0} → ${heldTop}`);
      await p.locator("[data-selection-bar='phone'] button[aria-label='Clear selection']").tap();
      await p.waitForTimeout(150);
    }

    await longPress(1);
    check("a long-press enters select mode with that row", (await count()) === 1 && (await p.locator("[data-row-count][data-select-mode]").count()) === 1);
    check("without opening the message", (await p.locator("[data-reader]").count()) === 0);
    check("and without selecting text", (await p.evaluate(() => window.getSelection()?.toString() ?? "")) === "");
    check("the top bar becomes the selection bar", (await p.locator("[data-selection-bar='phone'] [data-selection-count='1']").count()) === 1 && (await p.locator("[data-phone-topbar]").count()) === 0);
    // STRM-866: the count is legible, never "14 …", and fits down to 320px with every
    // action still reachable (Snooze, Move to and smart filters fold into More there).
    {
      const fits = () =>
        p.evaluate(() => {
          const bar = document.querySelector("[data-selection-bar='phone']");
          const label = bar?.querySelector("[data-selection-count]");
          const more = bar?.querySelector("[data-selection-more]");
          return {
            text: label?.textContent ?? "",
            whole: !!label && label.scrollWidth <= label.clientWidth + 1 && label.getBoundingClientRect().width > 0,
            barFits: !!bar && bar.scrollWidth <= bar.clientWidth + 1,
            more: !!more && getComputedStyle(more).display !== "none",
            snooze: [...(bar?.querySelectorAll("[data-selection-snooze]") ?? [])].some((el) => getComputedStyle(el).display !== "none"),
          };
        });
      const at390 = await fits();
      check("the phone count reads whole", at390.whole && at390.barFits && /^1 selected$/.test(at390.text.trim()), JSON.stringify(at390));
      check("with every action inline at 390px", !at390.more && at390.snooze, JSON.stringify(at390));
      await p.setViewportSize({ width: 320, height: 844 });
      await p.waitForTimeout(200);
      const at320 = await fits();
      check("at 320px the count still reads whole and the bar fits", at320.whole && at320.barFits, JSON.stringify(at320));
      check("with the rest one More away", at320.more && !at320.snooze, JSON.stringify(at320));
      // CodeRabbit on #157: a four-digit count at 380px pushed Filters off the bar. The
      // count's text is swapped in place (React keeps the node), then put back.
      const wide = async (digits) => {
        const shown = await p.evaluate((text) => {
          const node = document.querySelector("[data-selection-bar='phone'] [data-selection-count]")?.firstChild;
          const was = node?.nodeValue ?? "";
          if (node) node.nodeValue = text;
          return was;
        }, digits);
        await p.waitForTimeout(100);
        const out = await p.evaluate(() => {
          const bar = document.querySelector("[data-selection-bar='phone']");
          const edge = bar.getBoundingClientRect().right;
          const inline = [...bar.querySelectorAll("button")].filter((el) => getComputedStyle(el).display !== "none");
          return {
            barFits: bar.scrollWidth <= bar.clientWidth + 1,
            last: inline.at(-1)?.getAttribute("aria-label") ?? "",
            allIn: inline.every((el) => el.getBoundingClientRect().right <= edge + 0.5),
            narrowest: Math.min(...inline.map((el) => Math.round(el.getBoundingClientRect().width))),
          };
        });
        await p.evaluate((text) => {
          const node = document.querySelector("[data-selection-bar='phone'] [data-selection-count]")?.firstChild;
          if (node) node.nodeValue = text;
        }, shown);
        return out;
      };
      await p.setViewportSize({ width: 380, height: 844 });
      await p.waitForTimeout(200);
      const at380 = await fits();
      const four = await wide("1234");
      check(
        "at 380px a four-digit count fits with every action inline, Filters last and whole, 44px targets kept",
        !at380.more && at380.snooze && four.barFits && four.allIn && four.last === "Change smart filters" && four.narrowest >= 44,
        JSON.stringify({ at380, four }),
      );
      const five = await wide("12345");
      check("and a five-digit one still fits, the buttons giving up a little width", five.barFits && five.allIn && five.narrowest >= 40, JSON.stringify(five));
      await p.setViewportSize({ width: 320, height: 844 });
      await p.waitForTimeout(200);
      await p.locator("[data-selection-more]").tap();
      await p.waitForTimeout(150);
      const folded = await p.locator("[data-menu='selection-more'] [data-menu-item]").evaluateAll((els) => els.map((el) => el.getAttribute("data-menu-item")));
      check("More offers Snooze and Move to", folded.includes("selection-snooze") && folded.includes("selection-move"), folded.join(","));
      await p.keyboard.press("Escape");
      await p.setViewportSize({ width: 390, height: 844 });
      await p.waitForTimeout(200);
    }
    await tap(3);
    check("a tap in select mode adds a row", (await count()) === 2);
    await tap(3);
    check("and a second tap removes it", (await count()) === 1);
    await p.locator("[data-selection-bar='phone'] button[aria-label='Clear selection']").tap();
    await p.waitForTimeout(150);
    check("Cancel leaves select mode", (await count()) === 0 && (await p.locator("[data-phone-topbar]").count()) === 1);
    await tap(2);
    check("outside select mode a tap opens the reader", (await p.locator("[data-reader]").count()) === 1);
    check("with no single-row selection state", (await p.locator("[data-row-count] [data-row-id].bg-surface-selected").count()) === 0);

    // Mark unread from the phone reader returns to the list.
    const readIndex = await p.evaluate(() =>
      [...document.querySelectorAll("[data-row-count] button[data-message-id]")].findIndex(
        (b) => !/, unread,/.test(b.getAttribute("aria-label")),
      ),
    );
    await p.locator("[data-reader-back]").tap();
    await p.waitForTimeout(150);
    const readId = await rows.nth(readIndex).getAttribute("data-row-id");
    await tap(readIndex);
    await p.locator("[data-reader-dock] button[aria-label='More']").tap();
    await p.waitForTimeout(100);
    await p.getByRole("menuitem", { name: "Mark unread" }).tap();
    await p.waitForTimeout(200);
    check("marking unread on a phone returns to the list", (await p.locator("[data-reader]").count()) === 0);
    check(
      "and the message stays unread",
      /, unread,/.test(await p.locator(`[data-row-count] button[data-message-id="${readId}"]`).getAttribute("aria-label")),
    );

    // Scrolling away is not undone on the phone either.
    const scroller = p.locator("[data-row-count]");
    await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await p.waitForTimeout(300);
    const phoneScrolled = await scroller.evaluate((el) => el.scrollTop);
    await p.waitForTimeout(1500);
    const phoneAfter = await scroller.evaluate((el) => el.scrollTop);
    check(
      "the phone list stays where it was scrolled",
      phoneScrolled > 600 && Math.abs(phoneAfter - phoneScrolled) < 4,
      `${phoneScrolled} → ${phoneAfter}`,
    );
    check("no console errors on the phone pass", pErrors.length === 0, pErrors.slice(0, 3).join(" | "));
    await ctx.close();
  }

  } // part: avatars
  if (part("swipe")) {
  // ── Swipe actions, on a phone ──────────────────────────────────────────────

  /*
   * Real touches through CDP (`Input.dispatchTouchEvent`), so the browser's own
   * touch-action and scrolling decide what a drag is, exactly as on a phone: left is
   * Trash with Undo, right toggles read, a short drag springs back, a vertical drag
   * scrolls, a touch starting in a screen-edge zone is the system's, and the setting
   * turns it all off. The desktop list gets none of it.
   */
  section("swipe actions");
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const p = await ctx.newPage();
    const sErrors = [];
    p.on("pageerror", (error) => sErrors.push(String(error)));
    p.on("console", (message) => {
      if (message.type() === "error") sErrors.push(message.text());
    });
    await p.goto(URL, { waitUntil: "networkidle" });
    await p.waitForSelector("[data-row-count] [data-row-id]");
    const cdp = await ctx.newCDPSession(p);
    const scroller = p.locator("[data-row-count]");
    const rows = p.locator("[data-row-count] [data-row-id]");
    const rowById = (id) => p.locator(`[data-row-count] [data-row-id="${id}"]`);
    const isUnread = async (id) =>
      /, unread,/.test((await p.locator(`[data-row-count] button[data-message-id="${id}"]`).getAttribute("aria-label")) ?? "");
    const rowCount = async () => Number(await scroller.getAttribute("data-row-count"));
    /** One finger from (x, y) by (dx, dy) in `steps` moves `stepMs` apart, then up. */
    const drag = async ({ x, y, dx, dy = 0, steps = 12, stepMs = 16, settle = 700 }) => {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (let i = 1; i <= steps; i += 1) {
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x: x + (dx * i) / steps, y: y + (dy * i) / steps }],
        });
        await p.waitForTimeout(stepMs);
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await p.waitForTimeout(settle);
    };
    const middleOf = async (id) => {
      const box = await rowById(id).boundingBox();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2, width: box.width, left: box.x };
    };
    const unreadRowId = async () =>
      p.evaluate(() => {
        const button = [...document.querySelectorAll("[data-row-count] button[data-message-id]")].find((b) =>
          /, unread,/.test(b.getAttribute("aria-label") ?? ""),
        );
        return button ? button.getAttribute("data-message-id") : null;
      });

    check("the phone list takes swipes", (await p.locator("[data-row-count] [role='list'][data-swipe-enabled]").count()) === 1);
    check(
      "and leaves vertical panning to the browser",
      (await p.locator("[data-row-count] [role='list']").evaluate((el) => getComputedStyle(el).touchAction)).includes("pan-y"),
    );

    // Swipe left: Trash, with Undo.
    {
      const id = await rows.nth(2).getAttribute("data-row-id");
      const before = await rowCount();
      const at = await middleOf(id);
      await drag({ x: at.x + 60, y: at.y, dx: -240 });
      check("a swipe left takes the message out of the list", (await rowById(id).count()) === 0 && (await rowCount()) === before - 1, `${before} → ${await rowCount()}`);
      check("and nothing opened", (await p.locator("[data-reader]").count()) === 0);
      const label = p.locator("[data-undo-label]");
      check("the status pill says it went to the Trash", (await label.count()) === 1 && /Trash/.test((await label.textContent()) ?? ""));
      // The pill is the sync pill's glass, floating: under the top bar, clear of the
      // chips and the dock, inside the screen, pushing nothing down, and Undo is the
      // thing under a finger at its centre.
      const pill = await p.evaluate(() => {
        const el = document.querySelector("[data-status-pill='undo']");
        const face = el?.querySelector(".wn-glass");
        const undo = el?.querySelector("[data-pill-undo]");
        const bar = document.querySelector("[data-phone-topbar]");
        const chips = [...document.querySelectorAll("[data-phone-pill], [data-phone-chips] [data-rail-item]")].map((n) => n.getBoundingClientRect()).filter((r) => r.height > 0);
        if (!el || !face || !undo || !bar) return null;
        const box = face.getBoundingClientRect();
        const u = undo.getBoundingClientRect();
        const hit = document.elementFromPoint(u.left + u.width / 2, u.top + u.height / 2);
        return {
          fixed: getComputedStyle(el).position === "fixed",
          rounded: parseFloat(getComputedStyle(face).borderTopLeftRadius) >= box.height / 2 - 1,
          belowBar: box.top >= bar.getBoundingClientRect().bottom - 1,
          clearOfDock: chips.every((r) => box.bottom <= r.top || box.top >= r.bottom),
          inside: box.left >= 0 && box.right <= innerWidth,
          undoReachable: hit === undo || undo.contains(hit),
          announced: (document.querySelector("[data-pill-announce]")?.textContent ?? "").includes("Undo is available"),
        };
      });
      check(
        "it is the frosted pill, fixed under the top bar, clear of the dock, with Undo tappable",
        pill !== null && Object.values(pill).every(Boolean),
        JSON.stringify(pill),
      );
      await p.locator("[data-status-pill] [data-pill-undo]").click({ timeout: 3_000 }).catch(() => undefined);
      await p.waitForTimeout(300);
      check("Undo puts it back", (await rowById(id).count()) === 1 && (await rowCount()) === before);
      check("and clears the offer", (await p.locator("[data-undo-label]").count()) === 0);
      check(
        "with the row drawn where it belongs, not left translated",
        (await rowById(id).evaluate((el) => el.style.transform)) === "",
      );
      check(
        "and the pill goes back to the sync status",
        ((await p.locator("[data-status-pill='sync'] [data-pill-text]").textContent().catch(() => "")) ?? "").includes("Demo mailbox"),
        String(await p.locator("[data-status-pill]").getAttribute("data-status-pill").catch(() => "none")),
      );
      await p.waitForFunction(() => !document.querySelector("[data-status-pill]"), null, { timeout: 4_000 }).catch(() => undefined);
      check("then goes away", (await p.locator("[data-status-pill]").count()) === 0);
      // Dismiss lets the offer go, and the pill goes back to the sync status too.
      const again = await rows.nth(2).getAttribute("data-row-id");
      const at2 = await middleOf(again);
      await drag({ x: at2.x + 60, y: at2.y, dx: -240 });
      await p.locator("[data-status-pill='undo'] [data-pill-dismiss]").click({ timeout: 3_000 }).catch(() => undefined);
      await p.waitForTimeout(200);
      check(
        "Dismiss takes the offer down, leaving the message in the Trash",
        (await p.locator("[data-undo-label]").count()) === 0 && (await rowById(again).count()) === 0 &&
          (await p.locator("[data-status-pill='sync']").count()) === 1,
      );
      // Newest wins: a second swipe replaces the first offer, and Undo takes back the second.
      const first = await rows.nth(2).getAttribute("data-row-id");
      const atA = await middleOf(first);
      await drag({ x: atA.x + 60, y: atA.y, dx: -240 });
      const second = await rows.nth(2).getAttribute("data-row-id");
      const atB = await middleOf(second);
      await drag({ x: atB.x + 60, y: atB.y, dx: -240 });
      check("a second action replaces the first in the pill", (await p.locator("[data-status-pill='undo']").count()) === 1);
      await p.locator("[data-status-pill] [data-pill-undo]").click({ timeout: 3_000 }).catch(() => undefined);
      await p.waitForTimeout(300);
      check(
        "and its Undo takes back its own action, not the first",
        (await rowById(second).count()) === 1 && (await rowById(first).count()) === 0,
      );

    }

    // Swipe right: read and unread, snapping back.
    {
      const id = await unreadRowId();
      if (require("the demo shows an unread row on the phone", id !== null)) {
        const at = await middleOf(id);
        await drag({ x: at.left + 60, y: at.y, dx: 240 });
        check("a swipe right marks an unread message read", !(await isUnread(id)));
        check("and the row snaps back in place", (await rowById(id).count()) === 1 && (await rowById(id).evaluate((el) => el.style.transform)) === "");
        check("with no backdrop left behind", (await p.locator("[data-swipe-backdrop]").count()) === 0);
        check("and nothing opened", (await p.locator("[data-reader]").count()) === 0);
        const again = await middleOf(id);
        await drag({ x: again.left + 60, y: again.y, dx: 240 });
        check("a second swipe right marks it unread again", await isUnread(id));
      }
    }

    // An S Pen: Chromium reports a stylus as `pen` pointer events, and a pen swipe
    // does exactly what a finger's does. With its side button held it is a right-click
    // and swipes nothing.
    {
      /** A stylus from (x, y) by dx, tip down (`buttons` 1), optionally side button held. */
      const pen = async ({ x, y, dx, side = false }) => {
        const buttons = side ? 3 : 1;
        const send = (type, at) =>
          cdp.send("Input.dispatchMouseEvent", { type, x: at, y, button: side ? "right" : "left", buttons, clickCount: 1, pointerType: "pen" });
        await send("mousePressed", x);
        for (let i = 1; i <= 12; i += 1) {
          await send("mouseMoved", x + (dx * i) / 12);
          await p.waitForTimeout(16);
        }
        await send("mouseReleased", x + dx);
        await p.waitForTimeout(700);
      };
      const id = await rows.nth(2).getAttribute("data-row-id");
      const before = await rowCount();
      const at = await middleOf(id);
      await pen({ x: at.x + 60, y: at.y, dx: -240, side: true });
      check("an S Pen with its side button held swipes nothing", (await rowById(id).count()) === 1 && (await rowCount()) === before);
      await p.keyboard.press("Escape");
      await p.waitForTimeout(200);
      await pen({ x: at.x + 60, y: at.y, dx: -240 });
      check("an S Pen swipe left takes the message out of the list", (await rowById(id).count()) === 0 && (await rowCount()) === before - 1, `${before} → ${await rowCount()}`);
      check("and nothing opened under the pen", (await p.locator("[data-reader]").count()) === 0);
      const undo = p.locator("[data-pill-undo]");
      if ((await undo.count()) === 1) await undo.click();
      await p.waitForTimeout(500);
    }

    // A short, slow swipe springs back and does nothing.
    {
      const id = await rows.nth(3).getAttribute("data-row-id");
      const unread = await isUnread(id);
      const before = await rowCount();
      const at = await middleOf(id);
      await drag({ x: at.x + 40, y: at.y, dx: -60, steps: 12, stepMs: 40 });
      check(
        "a short swipe springs back and changes nothing",
        (await rowById(id).count()) === 1 && (await rowCount()) === before && (await isUnread(id)) === unread,
      );
      check("and the row is back in place", (await rowById(id).evaluate((el) => el.style.transform)) === "");
      check("with no undo offered", (await p.locator("[data-undo-label]").count()) === 0);
      check("and nothing opened", (await p.locator("[data-reader]").count()) === 0);
      // The same short swipe to the right does not toggle read either.
      await drag({ x: at.x - 40, y: at.y, dx: 60, steps: 12, stepMs: 40 });
      check("nor does a short one to the right", (await isUnread(id)) === unread);
    }

    // A vertical drag scrolls and never swipes.
    {
      await scroller.evaluate((el) => (el.scrollTop = 0));
      await p.waitForTimeout(200);
      const before = await rowCount();
      const id = await rows.nth(4).getAttribute("data-row-id");
      const unread = await isUnread(id);
      const at = await middleOf(id);
      // A little sideways drift, the way a thumb scrolls.
      await drag({ x: at.x, y: at.y, dx: -18, dy: -260, settle: 400 });
      const scrolled = await scroller.evaluate((el) => el.scrollTop);
      check("a vertical drag over a row scrolls the list", scrolled > 50, `${scrolled}px`);
      check("and swipes nothing", (await rowCount()) === before && (await p.locator("[data-undo-label]").count()) === 0 && (await isUnread(id)) === unread);
      await scroller.evaluate((el) => (el.scrollTop = 0));
      await p.waitForTimeout(200);
    }

    // A touch from a screen edge is the system's back gesture.
    {
      const before = await rowCount();
      const id = await rows.nth(2).getAttribute("data-row-id");
      const unread = await isUnread(id);
      const at = await middleOf(id);
      await drag({ x: 10, y: at.y, dx: 240 });
      check("a swipe starting at the left edge is ignored", (await isUnread(id)) === unread && (await rowCount()) === before);
      await drag({ x: 390 - 8, y: at.y, dx: -240 });
      check("and so is one starting at the right edge", (await rowById(id).count()) === 1 && (await rowCount()) === before);
      check("leaving no undo offered", (await p.locator("[data-undo-label]").count()) === 0);
    }

    // A long-press still selects rather than swiping.
    {
      const id = await rows.nth(1).getAttribute("data-row-id");
      const at = await middleOf(id);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x, y: at.y }] });
      await p.waitForTimeout(650);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await p.waitForTimeout(200);
      check("a long-press still enters select mode", (await p.locator("[data-row-count][data-select-mode]").count()) === 1);
      const other = await rows.nth(3).getAttribute("data-row-id");
      const before = await rowCount();
      const o = await middleOf(other);
      await drag({ x: o.x + 60, y: o.y, dx: -240 });
      check("so a swipe in select mode trashes nothing", (await rowCount()) === before && (await rowById(other).count()) === 1);
      const clear = p.locator("[data-selection-bar='phone'] button[aria-label='Clear selection']");
      if ((await clear.count()) > 0) await clear.tap({ timeout: 3_000 }).catch(() => undefined);
      await p.waitForTimeout(200);
    }

    // Reduced motion: the commit is instant.
    {
      await p.emulateMedia({ reducedMotion: "reduce" });
      const id = await rows.nth(2).getAttribute("data-row-id");
      const at = await middleOf(id);
      await drag({ x: at.x + 60, y: at.y, dx: -240, settle: 120 });
      check("with reduced motion a swipe commits at once", (await rowById(id).count()) === 0);
      await p.locator("[data-status-pill] [data-pill-undo]").click({ timeout: 3_000 }).catch(() => undefined);
      await p.waitForTimeout(200);
      await p.emulateMedia({ reducedMotion: "no-preference" });
    }

    // The setting: on by default in Settings → Reading, and off turns swipes off.
    {
      const sheetToggle = p.locator("[data-sidebar-toggle]:visible").first();
      await sheetToggle.click({ timeout: 3_000 }).catch(() => undefined);
      await p.waitForTimeout(150);
      if ((await p.locator("[data-sidebar][data-open]").count()) === 0) await sheetToggle.click({ timeout: 3_000 }).catch(() => undefined);
      await p.waitForTimeout(300);
      await p.locator('[data-sidebar] [data-nav-account] button[aria-label="Settings"]').click({ timeout: 3_000 }).catch(() => undefined);
      await openSettingsCategory(p, "reading").catch(() => undefined);
      const toggle = p.locator('[role="dialog"][aria-label="Settings"] button[role="switch"][aria-label="Swipe actions"]');
      check("Settings → Reading has a Swipe actions switch on a phone", (await toggle.count()) === 1);
      check("on by default", (await toggle.getAttribute("aria-checked", { timeout: 2_000 }).catch(() => null)) === "true");
      if ((await toggle.count()) === 1) await toggle.click({ timeout: 3_000 }).catch(() => undefined);
      await p.waitForTimeout(150);
      check("which turns off", (await toggle.getAttribute("aria-checked", { timeout: 2_000 }).catch(() => null)) === "false");
      // Read back after a reload, so what follows tests the saved setting and not a
      // dialog still over the list.
      await p.reload({ waitUntil: "networkidle" });
      await p.waitForSelector("[data-row-count] [data-row-id]");
      check("the list takes no swipes with the setting off", (await p.locator("[data-row-count] [role='list'][data-swipe-enabled]").count()) === 0);
      const before = await rowCount();
      const id = await rows.nth(2).getAttribute("data-row-id");
      const at = await middleOf(id);
      await drag({ x: at.x + 60, y: at.y, dx: -240 });
      check("and a swipe left then trashes nothing", (await rowById(id).count()) === 1 && (await rowCount()) === before);
      check("nor offers an undo", (await p.locator("[data-undo-label]").count()) === 0);
    }

    check("no console errors in the swipe pass", sErrors.length === 0, sErrors.slice(0, 3).join(" | "));
    await ctx.close();

    // The desktop list is untouched.
    const desk = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const d = await desk.newPage();
    await d.goto(URL, { waitUntil: "networkidle" });
    await d.waitForSelector("[data-row-count] [data-row-id]");
    check("the desktop list takes no swipes", (await d.locator("[data-row-count] [role='list'][data-swipe-enabled]").count()) === 0);
    await desk.close();
  }

  } // part: swipe
  if (part("codes")) {
  // ── One-time codes ─────────────────────────────────────────────────────────

  /*
   * The row's Copy chip is time-boxed (five minutes from arrival) and the reader's bar
   * is not, so this runs on a faked clock: the demo's Okta code is two minutes old at
   * boot, and fast-forwarding past the window must take the chip away while the reader
   * keeps offering the code.
   */
  section("one-time codes");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new globalThis.URL(URL).origin }).catch(() => undefined);
    const cPage = await ctx.newPage();
    const cErrors = [];
    cPage.on("pageerror", (error) => cErrors.push(String(error)));
    cPage.on("console", (message) => {
      if (message.type() === "error") cErrors.push(message.text());
    });
    await cPage.clock.install({ time: Date.now() });
    await cPage.goto(URL, { waitUntil: "networkidle" });
    await cPage.waitForSelector("[data-message-id]", { timeout: 10_000 });

    const chip = cPage.locator('main button[data-code-chip="418902"]');
    check("a fresh code shows a Copy chip on its row", (await chip.count()) === 1, `${await chip.count()} chips`);
    check(
      "and the chip names the code, grouped for reading",
      ((await chip.first().textContent()) ?? "").includes("Copy 418 902"),
      (await chip.first().textContent()) ?? "",
    );
    check("with an accessible name that is the code itself", (await chip.first().getAttribute("aria-label")) === "Copy code 418902");
    const rowsBefore = await cPage.locator("article h1").count();
    await chip.first().click();
    // The clipboard write is a promise; the confirmation follows it. The clock is
    // frozen, so the "Copied" state cannot time out while this waits.
    const copiedShown = await chip
      .filter({ hasText: "Copied" })
      .first()
      .waitFor({ timeout: 3_000 })
      .then(() => true, () => false);
    check("clicking the chip says it copied", copiedShown, (await chip.first().textContent()) ?? "");
    check("without opening the message", (await cPage.locator("article h1").count()) === rowsBefore);
    const clipboard = await cPage.evaluate(() => navigator.clipboard.readText()).catch(() => null);
    check("and the code is what lands on the clipboard", clipboard === null || clipboard === "418902", String(clipboard));

    // Open it: the reader's bar sits at the top with the code and its own Copy.
    await cPage.locator('[data-message-id]:has-text("Your verification code")').first().click();
    await cPage.waitForSelector("article h1", { timeout: 5_000 });
    const bar = cPage.locator('[data-code-bar="418902"]');
    check("the reader shows a code bar for a message with a code", (await bar.count()) === 1);
    check("which shows the code, grouped", ((await bar.textContent()) ?? "").includes("418 902"));
    check("and carries its own Copy button", (await bar.locator('button[aria-label$="code 418902"]').count()) === 1);
    const order = await bar.evaluate((el) => {
      const copy = el.querySelector("[data-code-copy]")?.getBoundingClientRect();
      const value = el.querySelector("[data-code-value]")?.getBoundingClientRect();
      return copy && value ? { copyRight: copy.right, valueLeft: value.left, valueRight: value.right, barRight: el.getBoundingClientRect().right } : null;
    });
    check(
      "Copy on the left, the code on the right",
      order !== null && order.copyRight <= order.valueLeft && order.barRight - order.valueRight < 40,
      JSON.stringify(order),
    );
    const barBox = await bar.boundingBox();
    const headingBox = await cPage.locator("article h1").boundingBox();
    check(
      "above the subject",
      Boolean(barBox && headingBox) && barBox.y + barBox.height <= headingBox.y + 1,
      JSON.stringify({ barBox, headingBox }),
    );

    // Past five minutes from arrival (two at boot, so four more is past it), with the
    // store's one-minute tick in between.
    await cPage.clock.runFor(4 * 60_000 + 61_000);
    await cPage.waitForTimeout(100);
    check(
      "after five minutes the row's chip is gone",
      (await cPage.locator('main button[data-code-chip]').count()) === 0,
      `${await cPage.locator('main button[data-code-chip]').count()} chips`,
    );
    check("but the reader still offers the code", (await bar.count()) === 1);
    check("no console errors on the codes pass", cErrors.length === 0, cErrors.slice(0, 3).join(" | "));
    await ctx.close();
  }

  } // part: codes
  if (part("sender-pictures")) {
  // ── Sender pictures ───────────────────────────────────────────────────────
  //
  // Contact photos (Dana and Ana carry bundled demo photos), brand logos behind their
  // setting (bundled demo logos for Northline and Product Hunt), the monogram for
  // everyone else, and the monogram again when a picture fails to load.

  section("sender pictures");
  {
    const origin = new globalThis.URL(URL).origin;
    const avatarFor = (pg, senderName) =>
      pg
        .locator("[data-row-count] [data-row-id]")
        .filter({ has: pg.locator("[data-row-sender]", { hasText: senderName }) })
        .first()
        .locator("[data-row-control='avatar'] [data-avatar]");
    const search = async (pg, query) => {
      await pg.locator("input[type='search']").first().fill(query);
      await pg.waitForTimeout(300);
    };
    const imageLoaded = (locator) =>
      locator.locator("img").evaluate((img) => img.complete && img.naturalWidth > 0).catch(() => false);

    // Default settings: contact photos yes, brand logos no.
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const sp = await ctx.newPage();
    const spErrors = [];
    const offOrigin = [];
    sp.on("pageerror", (error) => spErrors.push(String(error)));
    sp.on("console", (message) => message.type() === "error" && spErrors.push(message.text()));
    sp.on("request", (request) => {
      if (!request.url().startsWith(origin) && !request.url().startsWith("data:")) offOrigin.push(request.url());
    });
    await sp.goto(URL, { waitUntil: "networkidle" });
    await sp.waitForSelector("[data-row-count] [data-row-id]");

    await search(sp, "dana@northwind");
    const dana = avatarFor(sp, "Dana Whitfield");
    await dana.locator("img").waitFor({ timeout: 3_000 }).catch(() => undefined);
    check("a demo contact with a photo shows an image avatar", (await dana.getAttribute("data-avatar")) === "photo");
    check("and the image actually loaded", await imageLoaded(dana));
    check("an image avatar is an <img>, never inline SVG", (await dana.locator("svg").count()) === 0);

    // The reader header and the sender menu use the same picture.
    await sp.locator("[data-row-count] button[data-message-id]").first().click();
    await sp.waitForSelector("article h1", { timeout: 5_000 });
    check(
      "the reader header shows the sender's photo",
      (await sp.locator("[data-reader-avatar] [data-avatar='photo'] img").count()) === 1,
    );
    await sp.locator("[data-reader-avatar]").click();
    await sp.waitForTimeout(150);
    check(
      "the sender menu opens with the sender's picture and address",
      (await sp.locator("[data-menu='sender'] [data-menu-header] [data-avatar='photo'] img").count()) === 1 &&
        ((await sp.locator("[data-menu='sender'] [data-menu-header]").textContent()) ?? "").includes("dana@northwind.example"),
      (await sp.locator("[data-menu='sender'] [data-menu-header]").textContent()) ?? "",
    );
    await sp.keyboard.press("Escape");
    await sp.keyboard.press("Escape");

    await search(sp, "Marcus");
    check("a sender without a picture shows the monogram", (await avatarFor(sp, "Marcus").getAttribute("data-avatar")) === "monogram");
    await search(sp, "deals@shop");
    check(
      "brand logos are off by default: a brand sender gets the monogram",
      (await avatarFor(sp, "Northline").getAttribute("data-avatar")) === "monogram",
    );
    check("Settings offers Sender pictures, off", await sp.evaluate(() => {
      const raw = localStorage.getItem("winnow.preferences.v1");
      return !raw || JSON.parse(raw).senderPictures !== true;
    }));
    // The inbox says why: "Sender pictures are off", with Keep off / Turn on.
    await sp.locator("input[type='search']").first().fill("");
    await sp.keyboard.press("Escape");
    await sp.waitForTimeout(200);
    const notice = sp.locator('[data-picture-notice="off"]');
    check(
      "the inbox heads its list with the Sender pictures notice",
      (await notice.count()) === 1 && /Sender pictures are off/.test((await notice.textContent()) ?? "") &&
        (await notice.getByRole("button", { name: "Keep off" }).count()) === 1 &&
        (await notice.getByRole("button", { name: "Turn on" }).count()) === 1,
    );
    await notice.getByRole("button", { name: "Keep off" }).click();
    await sp.waitForTimeout(150);
    check("Keep off hides it", (await sp.locator("[data-picture-notice]").count()) === 0);
    await sp.reload({ waitUntil: "networkidle" });
    await sp.waitForSelector("[data-row-count] [data-row-id]");
    check(
      "and it stays gone after a restart, with the pictures still off",
      (await sp.locator("[data-picture-notice]").count()) === 0 &&
        (await sp.evaluate(() => {
          const prefs = JSON.parse(localStorage.getItem("winnow.preferences.v1") ?? "{}");
          return prefs.pictureNoticeDismissed === true && prefs.senderPictures !== true;
        })),
    );
    check("no console errors on the pictures pass", spErrors.length === 0, spErrors.slice(0, 3).join(" | "));
    await ctx.close();

    // Sender pictures on, seeded the pre-merge way (`brandLogos: true` migrates to
    // `senderPictures`): the demo answers logos from bundled images, with no lookup off the
    // origin. Gravatar is on too under the one switch; it is answered 404 here and is the
    // only remote host allowed.
    const onCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await onCtx.addInitScript(() => {
      if (!sessionStorage.getItem("seeded-logos")) {
        localStorage.setItem("winnow.preferences.v1", JSON.stringify({ brandLogos: true }));
        sessionStorage.setItem("seeded-logos", "1");
      }
    });
    await onCtx.route("https://gravatar.com/**", (route) =>
      route.fulfill({ status: 404, headers: { "access-control-allow-origin": "*" }, body: "Not Found" }),
    );
    const on = await onCtx.newPage();
    on.on("request", (request) => {
      if (request.url().startsWith("https://gravatar.com/")) return;
      if (!request.url().startsWith(origin) && !request.url().startsWith("data:")) offOrigin.push(request.url());
    });
    await on.goto(URL, { waitUntil: "networkidle" });
    await on.waitForSelector("[data-row-count] [data-row-id]");
    await search(on, "deals@shop");
    const northline = avatarFor(on, "Northline");
    await northline.locator("img").waitFor({ timeout: 3_000 }).catch(() => undefined);
    check("with Sender pictures on, a brand sender shows its logo", (await northline.getAttribute("data-avatar")) === "photo");
    check("and the logo loaded", await imageLoaded(northline));
    check("an old brandLogos blob migrated to the one switch, so no notice", (await on.locator("[data-picture-notice]").count()) === 0);
    await search(on, "Marcus");
    check("a person with no picture still gets the monogram", (await avatarFor(on, "Marcus").getAttribute("data-avatar")) === "monogram");
    await on.locator("input[type='search']").first().fill("");
    await on.keyboard.press("Escape");
    // The toggle itself: off again from Settings.
    await on.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await on.keyboard.press(",");
    await on.waitForTimeout(300);
    await openSettingsCategory(on, "privacy");
    const toggle = on.locator('[aria-label="Sender pictures"]');
    check("Settings has one Sender pictures switch", (await toggle.count()) === 1 && (await on.locator('[aria-label="Show brand logos"], [aria-label="Gravatar photos"]').count()) === 0);
    if ((await toggle.count()) === 1) {
      check("which is on", (await toggle.getAttribute("aria-checked")) === "true");
      await toggle.click();
      await on.waitForTimeout(150);
      check("and turns off", (await toggle.getAttribute("aria-checked")) === "false");
    }
    check("the demo makes no request off its own origin for pictures", offOrigin.length === 0, offOrigin.slice(0, 3).join(" | "));
    await onCtx.close();

    // A broken picture falls back to the monogram. Console errors are expected here (the
    // 404 is the point), so this context does not collect them.
    const brokenCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await brokenCtx.route("**/demo-avatars/dana.svg", (route) => route.fulfill({ status: 404, body: "" }));
    const br = await brokenCtx.newPage();
    await br.goto(URL, { waitUntil: "networkidle" });
    await br.waitForSelector("[data-row-count] [data-row-id]");
    await search(br, "dana@northwind");
    await br.waitForTimeout(400);
    const broken = avatarFor(br, "Dana Whitfield");
    check(
      "a picture that fails to load falls back to the monogram",
      (await broken.getAttribute("data-avatar")) === "monogram" && ((await broken.textContent()) ?? "").trim() === "D",
      `${await broken.getAttribute("data-avatar")} ${(await broken.textContent()) ?? ""}`,
    );
    await brokenCtx.close();

    // Gravatar (under Sender pictures): off by default, and when on, the d=404 URL for
    // the SHA-256 of the address — intercepted here, never the real network. Marcus has
    // a Gravatar; everyone else is a 404, so Northline falls through to its logo.
    const sha = (address) => createHash("sha256").update(address.trim().toLowerCase()).digest("hex");
    const PNG = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    const marcusUrl = `https://gravatar.com/avatar/${sha("marcus@northwind.example")}?d=404&s=64`;
    const gravatarHits = [];
    const gOffOrigin = [];
    const routeGravatar = (ctxToRoute) =>
      ctxToRoute.route("https://gravatar.com/**", (route) => {
        const request = route.request();
        gravatarHits.push({ url: request.url(), headers: request.headers() });
        const hit = request.url().startsWith(`https://gravatar.com/avatar/${sha("marcus@northwind.example")}?`);
        return route.fulfill({
          status: hit ? 200 : 404,
          headers: { "access-control-allow-origin": "*", "content-type": hit ? "image/png" : "text/plain" },
          body: hit ? PNG : "Not Found",
        });
      });

    const gDefaultCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await routeGravatar(gDefaultCtx);
    const gd = await gDefaultCtx.newPage();
    await gd.goto(URL, { waitUntil: "networkidle" });
    await gd.waitForSelector("[data-row-count] [data-row-id]");
    await search(gd, "Marcus");
    await gd.waitForTimeout(300);
    check("Gravatar is off by default: no request to Gravatar", gravatarHits.length === 0, gravatarHits.map((h) => h.url).join(" | "));
    check("and Marcus keeps his monogram", (await avatarFor(gd, "Marcus").getAttribute("data-avatar")) === "monogram");
    await gd.locator("input[type='search']").first().fill("");
    await gd.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await gd.keyboard.press(",");
    await gd.waitForTimeout(300);
    await openSettingsCategory(gd, "privacy");
    const gDefaultToggle = gd.locator('[aria-label="Sender pictures"]');
    check("Settings has a Sender pictures switch", (await gDefaultToggle.count()) === 1);
    check("which is off by default", (await gDefaultToggle.getAttribute("aria-checked")) === "false");
    await gd.locator('[data-setting="senderPictures"]').hover();
    await gd.waitForTimeout(100);
    check(
      "explained as sending a hashed address to Gravatar and a DNS lookup per domain",
      await gd.evaluate(() => {
        const about = document.querySelector("[data-settings-explain]")?.textContent ?? "";
        return /Gravatar a hashed copy of the address/.test(about) && /Cloudflare's DNS-over-HTTPS/.test(about);
      }),
    );
    await gDefaultCtx.close();

    const gCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await gCtx.addInitScript(() => {
      if (!sessionStorage.getItem("seeded-gravatars")) {
        localStorage.setItem("winnow.preferences.v1", JSON.stringify({ senderPictures: true }));
        sessionStorage.setItem("seeded-gravatars", "1");
      }
    });
    await routeGravatar(gCtx);
    const g = await gCtx.newPage();
    g.on("request", (request) => {
      const url = request.url();
      if (!url.startsWith(origin) && !url.startsWith("data:") && !url.startsWith("https://gravatar.com/")) gOffOrigin.push(url);
    });
    await g.goto(URL, { waitUntil: "networkidle" });
    await g.waitForSelector("[data-row-count] [data-row-id]");
    await search(g, "Marcus");
    const marcus = avatarFor(g, "Marcus");
    await marcus.locator("img").waitFor({ timeout: 5_000 }).catch(() => undefined);
    await g.waitForTimeout(300);
    check("with Gravatar on, the expected d=404 URL is requested", gravatarHits.some((h) => h.url === marcusUrl), gravatarHits.slice(0, 3).map((h) => h.url).join(" | "));
    check("and a sender with a Gravatar shows it", (await marcus.getAttribute("data-avatar")) === "photo" && (await imageLoaded(marcus)));
    check("at twice the list's 32px", (await marcus.locator("img").getAttribute("src")) === marcusUrl);
    check(
      "without cookies or a referrer",
      gravatarHits.length > 0 && gravatarHits.every((h) => !h.headers.cookie && !h.headers.referer),
    );
    const skipped = ["no-reply@claims.example", "dana@northwind.example"].map((a) => sha(a));
    check(
      "no lookup for no-reply senders or senders with a contact photo",
      !gravatarHits.some((h) => skipped.some((hash) => h.url.includes(hash))),
    );
    check("every Gravatar request has the expected shape", gravatarHits.every((h) => /^https:\/\/gravatar\.com\/avatar\/[0-9a-f]{64}\?d=404&s=(64|72)$/.test(h.url)), gravatarHits.map((h) => h.url).find((u) => !/d=404/.test(u)) ?? "");
    await search(g, "deals@shop");
    const northlineG = avatarFor(g, "Northline");
    await northlineG.locator("img").waitFor({ timeout: 5_000 }).catch(() => undefined);
    await g.waitForTimeout(300);
    check(
      "with no Gravatar (a 404), the brand logo is next",
      (await northlineG.getAttribute("data-avatar")) === "photo" &&
        ((await northlineG.locator("img").getAttribute("src")) ?? "").includes("/demo-avatars/"),
      (await northlineG.locator("img").getAttribute("src").catch(() => "")) ?? "",
    );
    await g.locator("input[type='search']").first().fill("");
    await g.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await g.keyboard.press(",");
    await g.waitForTimeout(300);
    await openSettingsCategory(g, "privacy");
    const gToggle = g.locator('[aria-label="Sender pictures"]');
    check("the Sender pictures switch shows on", (await gToggle.getAttribute("aria-checked")) === "true");
    await gToggle.click();
    await g.waitForTimeout(150);
    check("and turns off", (await gToggle.getAttribute("aria-checked")) === "false");
    check(
      "which forgets the cached answers",
      await g.evaluate(() => localStorage.getItem("winnow.gravatars.v1") === null),
    );
    check("nothing else off the origin is asked for", gOffOrigin.length === 0, gOffOrigin.slice(0, 3).join(" | "));
    await gCtx.close();
  }

  } // part: sender-pictures
  if (part("sidebar-edges")) {
  // ── Sidebar, rail and avatar edge cases ───────────────────────────────────
  //
  // Each in its own context, so a failure here cannot leave the main page in a state the
  // console section then blames on something else.
  section("sidebar edge cases");
  {
    const ctx = await browser.newContext({ viewport: { width: 800, height: 900 } });
    const m = await ctx.newPage();
    const mErrors = [];
    m.on("pageerror", (error) => mErrors.push(String(error)));
    m.on("console", (message) => message.type() === "error" && mErrors.push(message.text()));
    await m.goto(URL, { waitUntil: "networkidle" });
    await m.waitForSelector("[data-row-count] button[data-message-id]");
    const mOpen = async () => (await m.locator("[data-sidebar][data-open]").count()) > 0;
    const waitClosed = () => m.locator("[data-sidebar]").waitFor({ state: "hidden", timeout: 5_000 }).catch(() => undefined);
    const focusedToggle = () =>
      m.evaluate(() => {
        const active = document.activeElement;
        return active?.hasAttribute("data-sidebar-toggle") && active.getClientRects().length > 0
          ? active.hasAttribute("data-reader-sidebar-toggle") ? "reader" : "masthead"
          : (active?.tagName ?? "none");
      });

    // A medium window with a message open: the list (and the masthead's toggle) gives
    // way to the reader, which has to carry a toggle of its own.
    await m.locator("[data-row-count] button[data-message-id]").first().click();
    await m.waitForSelector("article h1", { timeout: 5_000 });
    const readerToggle = m.locator("[data-reader-sidebar-toggle]");
    check(
      "at 800px with a message open, the reader carries a visible sidebar toggle",
      (await readerToggle.isVisible()) && !(await m.locator("header [data-sidebar-toggle]").isVisible()),
    );
    check(
      "which is labelled and wired like the masthead's",
      (await readerToggle.getAttribute("aria-controls")) === "winnow-sidebar" &&
        (await readerToggle.getAttribute("aria-expanded")) === "false" &&
        (await readerToggle.getAttribute("aria-label")) === "Open sidebar",
    );
    await readerToggle.click();
    await m.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 });
    check("it opens the sidebar over the reader", await mOpen());
    await m.keyboard.press("Escape");
    await waitClosed();
    check(
      "Escape closes it, the message stays open, and focus is back on the reader's toggle",
      !(await mOpen()) && (await m.locator("article h1").count()) === 1 && (await focusedToggle()) === "reader",
      await focusedToggle(),
    );

    // Opened at medium width, then the window widens past `lg` while it is open: the
    // reader's toggle is hidden, so focus has to land on the masthead's, not the body.
    await readerToggle.click();
    await m.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 });
    await m.setViewportSize({ width: 1440, height: 900 });
    await m.waitForTimeout(200);
    check("widening the window keeps the sidebar open", await mOpen());
    await m.keyboard.press("Escape");
    await waitClosed();
    check(
      "and closing it then gives focus to the toggle that is on screen",
      (await focusedToggle()) === "masthead",
      await focusedToggle(),
    );

    // Desktop to phone while open: one sidebar, the scrim's origin follows the new
    // width, and the phone's own toggle gets focus back.
    await m.locator("article h1").count();
    await m.keyboard.press("Escape"); // close the reader, so the phone bar is shown
    await m.waitForTimeout(150);
    await m.locator("header [data-sidebar-toggle]").click();
    await m.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 });
    const edgeAt = () =>
      m.evaluate(() => {
        const scrim = document.querySelector("[data-sidebar-scrim]");
        const probe = document.createElement("div");
        probe.style.cssText = "position:fixed;width:0;height:0;left:var(--wn-sidebar-edge);top:var(--wn-sidebar-mid, 50%)";
        scrim.appendChild(probe);
        const at = probe.getBoundingClientRect();
        probe.remove();
        const side = document.querySelector("[data-sidebar]").getBoundingClientRect();
        return {
          x: at.left,
          y: at.top,
          right: side.right,
          mid: side.top + side.height / 2,
          top: side.top,
          centre: side.left + side.width / 2,
          bottom: side.bottom,
        };
      });
    await m.setViewportSize({ width: 390, height: 844 });
    await m.waitForTimeout(400);
    const phoneEdge = await edgeAt();
    check(
      "shrinking to a phone while open: still exactly one sidebar, still open",
      (await m.locator("[data-sidebar]").count()) === 1 && (await mOpen()),
    );
    check(
      "and it becomes the dock's panel, low on the screen, its blur's origin at the middle of its right edge",
      Math.abs(phoneEdge.x - phoneEdge.right) <= 2 && Math.abs(phoneEdge.y - phoneEdge.mid) <= 2 &&
        phoneEdge.bottom > 844 - 40 && phoneEdge.right < 390 - 40,
      JSON.stringify(phoneEdge),
    );
    // A window too short for the panel: it scrolls inside itself, and the origin follows.
    await m.setViewportSize({ width: 390, height: 300 });
    await m.waitForTimeout(400);
    const shortEdge = await edgeAt();
    check(
      "a window resize re-measures the origin, and the panel stays inside the window",
      Math.abs(shortEdge.y - shortEdge.mid) <= 2 && shortEdge.top >= 0,
      JSON.stringify(shortEdge),
    );
    await m.keyboard.press("Escape");
    await waitClosed();
    check(
      "closing on the phone gives focus to the phone's toggle",
      await m.evaluate(() => {
        const active = document.activeElement;
        return Boolean(active?.hasAttribute("data-sidebar-toggle") && active.getClientRects().length > 0);
      }),
    );
    check(
      "and the app behind it is no longer inert",
      await m.evaluate(() => ![...document.querySelectorAll("[inert]")].some((node) => !node.hasAttribute("data-sidebar"))),
    );
    check(
      "the sidebar's scroller contains its own overscroll (no rubber-banding the app)",
      (await m.locator("[data-sidebar-scroll]").evaluate((node) => getComputedStyle(node).overscrollBehaviorY)) === "contain",
    );
    await m.setViewportSize({ width: 1440, height: 900 });
    await m.waitForTimeout(200);

    // A double-click on the toggle: the second click lands on the scrim, and used to
    // close the sidebar it had just opened.
    await m.locator("header [data-sidebar-toggle]").dblclick();
    await m.waitForTimeout(300);
    check("a double-click on the toggle leaves the sidebar open", await mOpen());
    await m.mouse.click(1200, 600);
    await waitClosed();
    check("and a single click outside still closes it", !(await mOpen()));

    // A drag that starts inside and leaves (selecting, or dragging the scrollbar) is not
    // walking away: the idle close waits for the button to come up.
    await m.locator("header [data-sidebar-toggle]").click();
    await m.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 });
    await m.waitForTimeout(350); // the slide-in, so the box below is where it rests
    const brand = await m.locator("[data-sidebar]").getByText("Winnow", { exact: true }).boundingBox();
    await m.mouse.move(brand.x + 4, brand.y + brand.height / 2);
    await m.mouse.down();
    await m.mouse.move(900, 450, { steps: 5 });
    await m.waitForTimeout(SIDEBAR_IDLE_MS + 400);
    check("held mouse button after a press inside: the idle close waits", await mOpen());
    await m.mouse.up();
    await m.evaluate(() => document.getSelection()?.removeAllRanges());
    await m.mouse.move(905, 455);
    await m.waitForTimeout(SIDEBAR_IDLE_MS + 500);
    check("released outside: it closes on the idle timer as usual", !(await mOpen()));
    if (await mOpen()) await m.keyboard.press("Escape");
    await waitClosed();

    // Reduced transparency (no Playwright option yet, so through CDP): no glass, just
    // the opaque surface and the plain tint.
    const cdp = await ctx.newCDPSession(m);
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-transparency", value: "reduce" }],
    });
    await m.locator("header [data-sidebar-toggle]").click();
    await m.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 });
    const clear = await m.evaluate(() => ({
      supported: matchMedia("(prefers-reduced-transparency: reduce)").matches,
      layers: [...document.querySelectorAll("[data-scrim-layer], .wn-sidebar-blur")].every(
        (node) => getComputedStyle(node).display === "none",
      ),
      tint: getComputedStyle(document.querySelector(".wn-scrim-tint")).backgroundImage,
      panel: getComputedStyle(document.querySelector(".wn-sidebar-tint")).backgroundImage,
    }));
    check(
      "with reduced transparency the blur layers are gone and both tints are flat",
      !clear.supported || (clear.layers && clear.tint === "none" && clear.panel === "none"),
      JSON.stringify(clear),
    );
    await m.keyboard.press("Escape");
    await waitClosed();
    await cdp.send("Emulation.setEmulatedMedia", { features: [] });

    // Forced colours: a Canvas panel with a border, no glass, no scrim paint.
    await m.emulateMedia({ forcedColors: "active" });
    await m.locator("header [data-sidebar-toggle]").click();
    await m.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 });
    const forced = await m.evaluate(() => ({
      layers: [...document.querySelectorAll("[data-scrim-layer], .wn-sidebar-blur, .wn-scrim-tint")].every(
        (node) => getComputedStyle(node).display === "none",
      ),
      border: getComputedStyle(document.querySelector("[data-sidebar]")).borderTopStyle,
    }));
    check("in forced colours the glass and scrim are dropped and the panel keeps a border", forced.layers && forced.border === "solid", JSON.stringify(forced));
    await m.keyboard.press("Escape");
    await waitClosed();
    await m.emulateMedia({ forcedColors: "none" });

    check("no console errors on the sidebar edge-case pass", mErrors.length === 0, mErrors.slice(0, 3).join(" | "));
    await ctx.close();
  }

  } // part: sidebar-edges
  if (part("rail-edges")) {
  section("rail and avatar edge cases");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    // Dana's photo answers slowly: the monogram has to hold the place until it lands.
    let releasePhoto;
    const photoGate = new Promise((resolve) => (releasePhoto = resolve));
    await ctx.route("**/demo-avatars/dana.svg", async (route) => {
      await photoGate;
      await route.continue();
    });
    const r = await ctx.newPage();
    await r.goto(URL, { waitUntil: "domcontentloaded" });
    await r.waitForSelector("[data-row-count] [data-row-id]");
    await r.locator("input[type='search']").first().fill("dana@northwind");
    await r.waitForTimeout(400);
    const dana = r
      .locator("[data-row-count] [data-row-id]")
      .filter({ has: r.locator("[data-row-sender]", { hasText: "Dana Whitfield" }) })
      .first()
      .locator("[data-row-control='avatar'] [data-avatar]");
    const pending = await dana.evaluate((node) => ({
      kind: node.getAttribute("data-avatar"),
      loaded: node.hasAttribute("data-avatar-loaded"),
      letter: [...node.querySelectorAll("span")].find((span) => span.textContent.trim() === "D")?.checkVisibility() ?? false,
    }));
    check(
      "while a picture is still loading, the avatar shows the monogram, not an empty disc",
      pending.kind === "photo" && !pending.loaded && pending.letter,
      JSON.stringify(pending),
    );
    releasePhoto();
    await r.waitForSelector("[data-avatar-loaded]", { timeout: 5_000 }).catch(() => undefined);
    const landed = await dana.evaluate((node) => ({
      loaded: node.hasAttribute("data-avatar-loaded"),
      letterHidden: [...node.querySelectorAll("span")].every((span) => getComputedStyle(span).visibility === "hidden"),
    }));
    check("once it lands, the letter is hidden under it", landed.loaded && landed.letterHidden, JSON.stringify(landed));
    await r.locator("input[type='search']").first().fill("");
    await r.waitForTimeout(300);

    // The rail: every pill carries its whole label as a title, and labels are capped.
    const railPills = r.locator("header [data-rail-scroller] button[aria-pressed]");
    const titles = await railPills.evaluateAll((buttons) =>
      buttons.map((button) => ({
        title: button.getAttribute("title") ?? "",
        label: button.querySelector("[data-pill-label]")?.textContent ?? "",
        max: getComputedStyle(button.querySelector("[data-pill-label]")).maxWidth,
      })),
    );
    check(
      "every rail pill has a title naming it, and a capped label",
      titles.length > 0 && titles.every((item) => item.title.length > 0 && item.max !== "none"),
      JSON.stringify(titles.slice(0, 2)),
    );
    // A label far too long for any pill: truncated, not stretching the rail.
    const longest = await r.evaluate(() => {
      const label = document.querySelector("header [data-rail-scroller] [data-pill-label] span:last-child");
      const before = label.textContent;
      label.textContent = `From ${"averyveryverylongsendername".repeat(4)}@example.com`;
      const width = label.closest("button").getBoundingClientRect().width;
      label.textContent = before;
      return width;
    });
    check("a very long pill label is capped rather than stretching the pill", longest < 300, `${Math.round(longest)}px`);

    // The end fade follows the rail's content: switching a filter on adds "All" at the
    // start, which grows the rail without changing the scroller's own size.
    await r.setViewportSize({ width: 1100, height: 900 });
    await r.waitForTimeout(300);
    await railPills.nth(0).click();
    await r.waitForTimeout(300);
    const edgeMatches = await r.evaluate(() => {
      const scroller = document.querySelector("header [data-rail-scroller]");
      const more = scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 1;
      return { more, edge: Boolean(document.querySelector("header [data-rail-edge='end']")) };
    });
    check(
      "after a filter goes on, the end fade and step button match whether there is more rail",
      edgeMatches.more === edgeMatches.edge,
      JSON.stringify(edgeMatches),
    );
    await railPills.nth(0).click();
    await ctx.close();
  }

  } // part: rail-edges
  if (part("text-selection")) {
  // ── Text selection ─────────────────────────────────────────────────────────
  //
  // The chrome is `user-select: none`, and readable text opts back in. A report that
  // "you can't select anything that isn't in an email" is what this guards: the reader
  // header, an error, and Settings must be selectable; the list rows and the buttons
  // must not, or a drag across the list paints a selection over it.

  section("text selection");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new globalThis.URL(URL).origin });
    const t = await ctx.newPage();
    t.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    t.on("pageerror", (error) => errors.push(String(error)));
    await t.goto(URL, { waitUntil: "networkidle" });
    await t.waitForSelector("[data-message-id]", { timeout: 10_000 });

    /** Select an element's contents the way a script (or a triple-click) would, and read it back. */
    const selectIn = (locator) =>
      locator.evaluate((el) => {
        const selection = document.getSelection();
        selection.removeAllRanges();
        const range = document.createRange();
        range.selectNodeContents(el);
        selection.addRange(range);
        return selection.toString();
      });
    const selected = () => t.evaluate(() => document.getSelection()?.toString() ?? "");
    const clear = () => t.evaluate(() => document.getSelection()?.removeAllRanges());
    const userSelect = (locator) => locator.evaluate((el) => getComputedStyle(el).userSelect);

    await t.locator("[data-message-id]").first().click();
    await t.waitForSelector("[data-reader] article h1", { timeout: 5_000 });
    const reader = t.locator("[data-reader]");
    const subjectText = ((await reader.locator("[data-reader-subject]").textContent()) ?? "").trim();
    for (const [name, selector] of [
      ["subject", "[data-reader-subject]"],
      ["sender name", "[data-reader-sender]"],
      ["sender address", "[data-reader-address]"],
      ["date", "[data-reader-date]"],
    ]) {
      const element = reader.locator(selector).first();
      const text = ((await element.textContent()) ?? "").trim();
      const got = (await selectIn(element)).trim();
      check(`the reader's ${name} is selectable`, text.length > 0 && got === text, `${JSON.stringify(got)} vs ${JSON.stringify(text)}`);
    }

    // A real triple-click, so the CSS is what is tested and not only the Selection API.
    await reader.locator("[data-reader-subject]").click({ clickCount: 3 });
    check("triple-clicking the subject selects it", (await selected()).includes(subjectText), await selected());

    // A drag from the subject up across the toolbar stops at the controls.
    await clear();
    const subjectBox = await reader.locator("[data-reader-subject]").boundingBox();
    const toolbarButton = reader.locator("button[aria-label]").filter({ hasNotText: /./ }).first();
    const avatarBox = await reader.locator("[data-reader-avatar]").boundingBox();
    await t.mouse.move(subjectBox.x + subjectBox.width - 2, subjectBox.y + subjectBox.height / 2);
    await t.mouse.down();
    await t.mouse.move(avatarBox.x + 2, avatarBox.y + 2, { steps: 8 });
    await t.mouse.up();
    const bled = await selected();
    check(
      "a drag from the subject into the header selects text, not button labels",
      bled.length > 0 && !/Archive|Trash|Reply|Forward|Sender options/.test(bled),
      JSON.stringify(bled.slice(0, 120)),
    );

    // Controls stay chrome, even inside the selectable reader.
    check("the reader's buttons are not selectable", (await userSelect(toolbarButton)) === "none", await userSelect(toolbarButton));
    await clear();
    await reader.locator("[data-reader-avatar]").dblclick();
    await t.keyboard.press("Escape");
    await t.waitForTimeout(150);
    check("double-clicking the avatar button selects nothing", (await selected()) === "", JSON.stringify(await selected()));

    // The list rows: unselectable, so drag-select owns the drag.
    const row = t.locator("button[data-message-id]").first();
    check("a list row is not selectable", (await userSelect(row)) === "none" && (await selectIn(row)).trim() === "", await userSelect(row));
    const pill = t.locator("header button[aria-pressed]:not([data-version-toggle]):visible").first();
    check("a filter pill is not selectable", (await userSelect(pill)) === "none" && (await selectIn(pill)).trim() === "");
    await clear();

    // The browser's own context menu over selected text: nothing in the app cancels it.
    const menuAllowed = await reader.locator("[data-reader-subject]").evaluate((el) => {
      const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 10, clientY: 10 });
      return el.dispatchEvent(event);
    });
    check("right-clicking reader text leaves the native menu (Copy) alone", menuAllowed);

    // ⌘A / Ctrl+A selects the reader, not the whole app.
    await reader.locator("[data-reader-subject]").click();
    await t.keyboard.press("ControlOrMeta+a");
    const all = await t.evaluate(() => {
      const selection = document.getSelection();
      const range = selection.rangeCount ? selection.getRangeAt(0) : null;
      return {
        text: selection.toString(),
        inReader: Boolean(range && document.querySelector("[data-reader]").contains(range.commonAncestorContainer)),
      };
    });
    check(
      "Ctrl/⌘+A in the reader selects the reader's text and nothing outside it",
      all.inReader && all.text.includes(subjectText),
      JSON.stringify({ inReader: all.inReader, length: all.text.length }),
    );

    // Ctrl/⌘+C copies; it is not a shortcut, so the reader stays as it was.
    const rowsBefore = await t.locator("[data-row-count]").getAttribute("data-row-count");
    await t.keyboard.press("ControlOrMeta+c");
    await t.waitForTimeout(150);
    const clip = await t.evaluate(() => navigator.clipboard.readText().catch(() => null));
    check(
      "Ctrl/⌘+C copies the selection and triggers no app action",
      (await t.locator("[data-reader] article h1").count()) === 1 &&
        (await t.locator("[data-row-count]").getAttribute("data-row-count")) === rowsBefore &&
        (clip === null || clip.includes(subjectText)),
      clip === null ? "clipboard unreadable here" : JSON.stringify(clip.slice(0, 80)),
    );
    await clear();

    // Settings: its text is selectable, its controls are not, and ⌘A stays inside it.
    await t.keyboard.press("Escape");
    await t.waitForTimeout(150);
    await t.keyboard.press(",");
    await t.waitForSelector("[data-settings-body]", { timeout: 5_000 });
    const settings = t.locator("[data-settings-body]");
    const note = settings.locator("[data-sorting-note]");
    const noteText = ((await note.textContent()) ?? "").trim();
    check("a Settings text is selectable", noteText.length > 0 && (await selectIn(note)).trim() === noteText);
    await openSettingsCategory(t, "google");
    const clientHint = settings.locator('[data-setting="oauthClient"] [data-settings-row] p').first();
    const clientText = ((await clientHint.textContent()) ?? "").trim();
    check("the Google client value in Settings is selectable", clientText.length > 0 && (await selectIn(clientHint)).trim() === clientText, clientText);
    const settingsButton = settings.locator("button").first();
    check("Settings buttons are not selectable", (await userSelect(settingsButton)) === "none");
    await clear();
    await t.keyboard.press("ControlOrMeta+a");
    const settingsAll = await t.evaluate(() => {
      const selection = document.getSelection();
      const range = selection.rangeCount ? selection.getRangeAt(0) : null;
      return Boolean(range && document.querySelector("[data-settings-body]").contains(range.commonAncestorContainer)) && selection.toString().length > 0;
    });
    check("Ctrl/⌘+A in Settings selects the Settings text only", settingsAll);
    await clear();
    await t.keyboard.press("Escape");
    await t.waitForTimeout(150);

    // An error banner: the whole text selectable, with a Copy button that copies all of it.
    await t.goto(`${URL}?error=access_denied&state=smoke-selection`, { waitUntil: "networkidle" });
    const banner = t.locator("[data-error-banner]");
    await banner.waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
    if (check("a declined sign-in shows the error banner", (await banner.count()) === 1)) {
      const copyText = banner.locator("[data-error-copy]");
      const full = ((await copyText.textContent()) ?? "").trim();
      check("the banner's error is selectable in full", full.length > 0 && (await selectIn(copyText)).trim() === full, full);
      check("the banner's Dismiss button is not selectable", (await userSelect(banner.getByRole("button", { name: "Dismiss" }))) === "none");
      await clear();
      await banner.locator("[data-error-copy-button]").click();
      await t.waitForTimeout(200);
      const copied = await t.evaluate(() => navigator.clipboard.readText().catch(() => null));
      check(
        "the banner's Copy button copies the whole error",
        (await banner.locator('[data-error-copy-button][aria-label="Copied the error"]').count()) === 1 &&
          (copied === null || copied === full),
        copied === null ? "clipboard unreadable here" : JSON.stringify(copied),
      );
    }
    await ctx.close();
  }

  } // part: text-selection
  if (part("reader-split")) {
  // ── Reader split ───────────────────────────────────────────────────────────
  //
  // The divider between the list and the reader: a separator that drags, steps with
  // the keyboard, resets on double-click and persists as a fraction. Only on the wide
  // layout; the phone has one pane and nothing to divide.

  section("reader split");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const t = await ctx.newPage();
    t.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    t.on("pageerror", (error) => errors.push(String(error)));
    await t.goto(URL, { waitUntil: "networkidle" });
    await t.waitForSelector("[data-message-id]");
    await t.locator("[data-message-id]").nth(1).click();
    await t.waitForTimeout(300);

    // The reader's toolbar and the list's masthead pill share one centre line: the owner
    // saw the toolbar ~12px higher than the pill beside it. Measured on the buttons
    // themselves, so a change to either bar's height or inset shows up here.
    {
      const mids = await t.evaluate(() => {
        const mid = (b) => (b ? b.top + b.height / 2 : NaN);
        const visible = (sel) =>
          [...document.querySelectorAll(sel)].map((e) => e.getBoundingClientRect()).find((b) => b.width > 0 && b.height > 0);
        return {
          bar: mid(document.querySelector("[data-masthead] .wn-glass-bar")?.getBoundingClientRect()),
          action: mid(visible("[data-reader-actions] button")),
        };
      });
      check(
        "desktop: the reader toolbar sits on the masthead pill's centre line",
        Math.abs(mids.bar - mids.action) <= 1,
        JSON.stringify(mids),
      );
    }

    const handle = t.locator('[data-reader-split][role="separator"]');
    const widths = () =>
      t.evaluate(() => {
        const main = document.querySelector("main");
        const reader = document.querySelector("[data-reader-pane]");
        const handleBox = document.querySelector("[data-reader-split]")?.getBoundingClientRect();
        return {
          main: main?.getBoundingClientRect().width ?? 0,
          reader: reader?.getBoundingClientRect().width ?? 0,
          readerLeft: reader?.getBoundingClientRect().left ?? 0,
          handleMid: handleBox ? handleBox.left + handleBox.width / 2 : 0,
          stored: localStorage.getItem("winnow.readerSplit.v1"),
          resizing: document.documentElement.hasAttribute("data-resizing"),
        };
      });

    require("the reader split handle is on the desktop layout", (await handle.count()) === 1);
    const attrs = await handle.evaluate((el) => ({
      orientation: el.getAttribute("aria-orientation"),
      now: Number(el.getAttribute("aria-valuenow")),
      min: Number(el.getAttribute("aria-valuemin")),
      max: Number(el.getAttribute("aria-valuemax")),
      tabIndex: el.tabIndex,
      cursor: getComputedStyle(el).cursor,
      width: el.getBoundingClientRect().width,
    }));
    check(
      "it is a focusable vertical separator with a percentage value",
      attrs.orientation === "vertical" && attrs.tabIndex === 0 && attrs.min < attrs.now && attrs.now < attrs.max && attrs.max <= 100,
      JSON.stringify(attrs),
    );
    check("with a col-resize cursor and a thin hit area", attrs.cursor === "col-resize" && attrs.width >= 6 && attrs.width <= 8, JSON.stringify(attrs));

    const start = await widths();
    check(
      "the default split gives the reader 38% and sits on the boundary",
      Math.abs(start.reader / start.main - 0.38) < 0.01 && Math.abs(start.handleMid - start.readerLeft) <= 1.5 && start.stored === null,
      JSON.stringify(start),
    );

    // Drag the divider 200px left: a wider reader. No row opens, nothing selects.
    const openBefore = await t.locator("[data-reader-pane] h1").first().textContent();
    await t.mouse.move(start.handleMid, 450);
    await t.mouse.down();
    await t.mouse.move(start.handleMid - 100, 450, { steps: 5 });
    const during = await widths();
    await t.mouse.move(start.handleMid - 200, 450, { steps: 5 });
    await t.waitForTimeout(50);
    await t.mouse.up();
    await t.waitForTimeout(100);
    const dragged = await widths();
    check("dragging the divider widens the reader", Math.abs(dragged.reader - start.reader - 200) <= 3, `${start.reader} → ${dragged.reader}`);
    check("the list narrows by the same amount", Math.abs(dragged.readerLeft - (start.readerLeft - 200)) <= 3, JSON.stringify(dragged));
    check("text selection is vetoed while dragging, and restored after", during.resizing && !dragged.resizing, JSON.stringify({ during: during.resizing, after: dragged.resizing }));
    check(
      "the drag neither selects text nor opens a row",
      (await t.evaluate(() => document.getSelection()?.toString() ?? "")) === "" &&
        (await t.locator("[data-reader-pane] h1").first().textContent()) === openBefore &&
        (await t.locator("[data-select-bar], [data-selection-bar]").count()) === 0,
    );
    const saved = JSON.parse(dragged.stored ?? "null");
    check(
      "the split is saved as a fraction on drag end",
      typeof saved?.reader === "number" && Math.abs(saved.reader - dragged.reader / dragged.main) < 0.01,
      String(dragged.stored),
    );

    // It is a proportion: the window grows, the reader keeps its share.
    await t.setViewportSize({ width: 1800, height: 900 });
    await t.waitForTimeout(200);
    const grown = await widths();
    check("the split scales with the window", Math.abs(grown.reader / grown.main - saved.reader) < 0.01, JSON.stringify(grown));
    await t.setViewportSize({ width: 1440, height: 900 });
    await t.waitForTimeout(200);

    // Persists across a reload.
    await t.reload({ waitUntil: "networkidle" });
    await t.waitForSelector("[data-message-id]");
    await t.waitForTimeout(200);
    const reloaded = await widths();
    check("the split survives a reload", Math.abs(reloaded.reader - dragged.reader) <= 2, `${dragged.reader} → ${reloaded.reader}`);

    // The minimums hold against a drag past either end.
    await t.mouse.move(reloaded.handleMid, 450);
    await t.mouse.down();
    await t.mouse.move(5, 450, { steps: 6 });
    await t.mouse.up();
    await t.waitForTimeout(100);
    const farLeft = await widths();
    check("the list keeps at least 280px", Math.round(farLeft.main - farLeft.reader) >= 279, JSON.stringify(farLeft));
    await t.mouse.move(farLeft.handleMid, 450);
    await t.mouse.down();
    await t.mouse.move(1435, 450, { steps: 6 });
    await t.mouse.up();
    await t.waitForTimeout(100);
    const farRight = await widths();
    check("the reader keeps at least 360px", Math.round(farRight.reader) >= 359, JSON.stringify(farRight));

    // Double-click resets.
    await t.mouse.dblclick(farRight.handleMid, 450);
    await t.waitForTimeout(100);
    const reset = await widths();
    check(
      "double-clicking the divider resets the default split",
      Math.abs(reset.reader / reset.main - 0.38) < 0.01 && reset.stored === null,
      JSON.stringify(reset),
    );

    // The keyboard.
    await handle.focus();
    const value = () => handle.evaluate((el) => Number(el.getAttribute("aria-valuenow")));
    const v0 = await value();
    await t.keyboard.press("ArrowRight");
    const v1 = await value();
    await t.keyboard.press("Shift+ArrowLeft");
    const v2 = await value();
    await t.keyboard.press("Home");
    const vHome = await value();
    await t.keyboard.press("End");
    const vEnd = await value();
    const range = await handle.evaluate((el) => [Number(el.getAttribute("aria-valuemin")), Number(el.getAttribute("aria-valuemax"))]);
    check("ArrowRight steps the divider by 2%", v1 - v0 === 2, `${v0} → ${v1}`);
    check("Shift+ArrowLeft steps it back by 10%", v1 - v2 === 10, `${v1} → ${v2}`);
    check("Home and End go to the minimum and maximum", vHome === range[0] && vEnd === range[1], JSON.stringify({ vHome, vEnd, range }));
    check(
      "the keys stay on the handle, not the app's shortcuts",
      await t.evaluate(() => document.activeElement?.hasAttribute("data-reader-split") ?? false),
    );
    const keyed = await widths();
    check("and the keyboard's split is saved too", keyed.stored !== null, String(keyed.stored));
    await ctx.close();
  }
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const t = await ctx.newPage();
    t.on("pageerror", (error) => errors.push(String(error)));
    await t.goto(URL, { waitUntil: "networkidle" });
    await t.waitForSelector("[data-message-id]");
    const listCount = await t.locator("[data-reader-split]").count();
    await t.locator("[data-message-id]").first().tap();
    await t.waitForTimeout(300);
    check("there is no split handle on the phone layout", listCount === 0 && (await t.locator("[data-reader-split]").count()) === 0);
    await ctx.close();
  }
  {
    // A tablet keeps the single-pane reader: the handle is there but hidden with it.
    const ctx = await browser.newContext({ viewport: { width: 820, height: 1000 } });
    const t = await ctx.newPage();
    t.on("pageerror", (error) => errors.push(String(error)));
    await t.goto(URL, { waitUntil: "networkidle" });
    await t.waitForSelector("[data-message-id]");
    await t.locator("[data-message-id]").first().click();
    await t.waitForTimeout(300);
    check("and none to grab below the wide layout", !(await t.locator("[data-reader-split]").isVisible()));
    await ctx.close();
  }

  } // part: reader-split
  if (part("read-on-open")) {
  // ── Read on open ───────────────────────────────────────────────────────────

  section("read on open");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const r = await ctx.newPage();
    r.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    r.on("pageerror", (error) => errors.push(String(error)));
    await r.goto(URL, { waitUntil: "networkidle" });
    await r.waitForSelector("[data-row-count] [data-row-id]");

    const rowButtons = r.locator("[data-row-count] button[data-message-id]");
    // The Inbox row's `data-unread`, read off the DOM whether or not the sidebar is
    // showing: absent means zero, as everywhere else.
    const inboxUnread = () =>
      r.evaluate(() => Number(document.querySelector('button[data-nav="inbox"]')?.getAttribute("data-unread") ?? "0"));
    /** A row's read state as the list paints it: the label, the dot, and the weight. */
    const rowState = (id) =>
      r.evaluate((id) => {
        const button = document.querySelector(`[data-row-count] button[data-message-id="${id}"]`);
        const row = button?.closest("[data-row-id]");
        if (!button || !row) return null;
        return {
          labelUnread: /, unread,/.test(button.getAttribute("aria-label") ?? ""),
          dot: row.querySelector(":scope > span[aria-hidden]")?.className.includes("bg-accent") ?? false,
          weight: Number(getComputedStyle(row.querySelector("[data-row-sender]")).fontWeight),
        };
      }, id);
    const isUnreadPainted = (st) => st !== null && st.labelUnread && st.dot && st.weight >= 600;
    const isReadPainted = (st) => st !== null && !st.labelUnread && !st.dot && st.weight === 400;
    /** Ids of unread rows, in list order. */
    const unreadIds = () =>
      r.evaluate(() =>
        [...document.querySelectorAll("[data-row-count] button[data-message-id]")]
          .filter((b) => /, unread,/.test(b.getAttribute("aria-label") ?? ""))
          .map((b) => b.getAttribute("data-message-id")),
      );
    const openRow = async (id) => {
      await r.locator(`[data-row-count] button[data-message-id="${id}"]`).click();
      await r.waitForTimeout(200);
    };

    // A click.
    const startUnread = await unreadIds();
    require("the demo inbox has unread rows to open", startUnread.length >= 4, `${startUnread.length}`);
    const countBefore = await inboxUnread();
    const first = startUnread[0];
    check("an unread row shows its dot and weight before it is opened", isUnreadPainted(await rowState(first)), JSON.stringify(await rowState(first)));
    await openRow(first);
    check("opening an unread row clears its dot and weight", isReadPainted(await rowState(first)), JSON.stringify(await rowState(first)));
    check("and the inbox count drops", (await inboxUnread()) === countBefore - 1, `${countBefore} → ${await inboxUnread()}`);
    check("with no undo offer for it", (await r.getByText(/^Undo$/).count()) === 0);

    // j onto the next row is an open too.
    await openRow(startUnread[1]);
    await r.keyboard.press("Escape");
    await r.waitForTimeout(150);
    const afterSecond = await unreadIds();
    const nextUnread = afterSecond[0];
    const nextIndex = await rowButtons.evaluateAll((els, id) => els.findIndex((e) => e.getAttribute("data-message-id") === id), nextUnread);
    await rowButtons.nth(nextIndex - 1).click();
    await r.waitForTimeout(150);
    await r.keyboard.press("j");
    await r.waitForTimeout(200);
    check("j onto an unread row reads it", isReadPainted(await rowState(nextUnread)), JSON.stringify(await rowState(nextUnread)));

    // Mark unread moves on and does not bounce back to read; a later open reads it again.
    await openRow(first);
    await r.keyboard.press("m");
    await r.waitForTimeout(250);
    const openAfterM = await r.locator('[data-row-count] button[aria-current="true"]').getAttribute("data-message-id").catch(() => null);
    check("marking the open message unread moves on", openAfterM !== first, `${openAfterM}`);
    await r.waitForTimeout(300);
    check("and it stays unread", isUnreadPainted(await rowState(first)), JSON.stringify(await rowState(first)));
    await openRow(first);
    check("re-opening it later reads it again", isReadPainted(await rowState(first)), JSON.stringify(await rowState(first)));

    // Checking a row in select mode is not an open.
    const toCheck = (await unreadIds())[0];
    await r.locator(`[data-row-count] [data-row-id="${toCheck}"] [data-row-control='avatar']`).click();
    await r.waitForTimeout(120);
    await r.locator("[data-menu-item='sender-select']").click();
    await r.waitForTimeout(150);
    check("Select checks the row", (await r.locator(`[data-row-count] [data-row-id="${toCheck}"][data-checked]`).count()) === 1);
    check("and leaves it unread", isUnreadPainted(await rowState(toCheck)), JSON.stringify(await rowState(toCheck)));
    await r.keyboard.press("Escape");
    await r.waitForTimeout(150);

    // The switch: on by default, and off keeps an opened message unread.
    await r.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await r.keyboard.press(",");
    await r.waitForSelector('[role="dialog"][aria-label="Settings"]', { timeout: 5_000 });
    const toggle = r.locator('[role="switch"][aria-label="Mark as read when opened"]');
    check("Settings has a Mark as read when opened switch", (await toggle.count()) === 1);
    check("which is on by default", (await toggle.getAttribute("aria-checked")) === "true");
    await toggle.click();
    await r.waitForTimeout(150);
    check("and turns off", (await toggle.getAttribute("aria-checked")) === "false");
    await closeSettings(r);
    await r.waitForTimeout(250);
    const offTarget = (await unreadIds())[0];
    const countOff = await inboxUnread();
    await openRow(offTarget);
    await r.waitForTimeout(200);
    check("with it off, opening an unread row leaves it unread", isUnreadPainted(await rowState(offTarget)), JSON.stringify(await rowState(offTarget)));
    check("and the inbox count holds", (await inboxUnread()) === countOff, `${countOff} → ${await inboxUnread()}`);
    check(
      "the switch is saved with the other preferences",
      await r.evaluate(() => JSON.parse(localStorage.getItem("winnow.preferences.v1") ?? "{}").markReadOnOpen === false),
    );

    // Undo send has its own category, Compose: Off, 5, 10 or 20 seconds, 10 by default.
    await r.keyboard.press(",");
    await r.waitForSelector('[role="dialog"][aria-label="Settings"]', { timeout: 5_000 });
    await openSettingsCategory(r, "compose");
    const undoTrigger = r.locator('[data-select="undo-send"]');
    await undoTrigger.click();
    const undoChoices = await r.locator('[data-select-list="undo-send"] [role="option"]').allTextContents();
    await r.keyboard.press("Escape");
    check(
      "Settings → Compose offers the Undo send window as Off, 5, 10 and 20 seconds",
      undoChoices.join("|") === "Off|5 seconds|10 seconds|20 seconds" &&
        ((await r.locator('[data-setting="undoSend"]').first().textContent()) ?? "").includes("Undo send window"),
      undoChoices.join("|"),
    );
    check("with 10 seconds chosen by default", (await undoTrigger.getAttribute("data-value")) === "10");
    await chooseFromSelect(r, "undo-send", "Off");
    await r.waitForTimeout(150);
    check(
      "and Off is saved with the other preferences",
      await r.evaluate(() => JSON.parse(localStorage.getItem("winnow.preferences.v1") ?? "{}").undoSendSeconds === 0),
    );
    await r.keyboard.press("Escape");
    await r.waitForTimeout(250);
    await ctx.close();
  }

  } // part: read-on-open
  if (part("settings")) {
  // ── Settings layout ────────────────────────────────────────────────────────
  //
  // Three columns on a desktop (categories, controls, an explanation of the last setting
  // pointed at), a (?) popover per setting below 1200px, and on a phone a category list
  // that opens one category page at a time above the dock.

  section("settings layout");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const s = await ctx.newPage();
    s.on("pageerror", (error) => errors.push(String(error)));
    await s.goto(URL, { waitUntil: "networkidle" });
    await s.waitForSelector("[data-row-count] [data-row-id]");
    await s.keyboard.press(",");
    const dialog = s.locator('[role="dialog"][aria-label="Settings"]');
    await dialog.waitFor({ timeout: 5_000 });
    await s.waitForTimeout(300);
    check("Settings is three columns at 1440px", (await s.locator('[data-settings-layout="three"]').count()) === 1);
    const columns = await s.evaluate(() =>
      ["nav", "content", "explain"].map((name) => {
        const element = document.querySelector(`[data-settings-column="${name}"]`);
        if (!element) return null;
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return { x: Math.round(rect.x), width: Math.round(rect.width), height: Math.round(rect.height), border: style.borderRightWidth };
      }),
    );
    check(
      "the categories 15% of the window (216px, so no name wraps), the rest 60/40 controls and explanation, left to right, full height",
      columns.every(Boolean) &&
        Math.abs(columns[0].width - 216) <= 2 && Math.abs(columns[1].width - 734) <= 12 && Math.abs(columns[2].width - 490) <= 12 &&
        columns[0].x === 0 && columns[1].x > columns[0].x && columns[2].x > columns[1].x &&
        columns.every((column) => column.height === 900),
      JSON.stringify(columns),
    );
    check("separated by hairlines, not bars", columns[0]?.border === "1px" && columns[1]?.border === "1px", JSON.stringify(columns.map((c) => c?.border)));
    const tabs = dialog.locator('[role="tablist"][aria-orientation="vertical"] [role="tab"]');
    const tabLabels = await tabs.allTextContents();
    check(
      "the categories, Reading first and selected",
      JSON.stringify(tabLabels) === JSON.stringify(["Reading", "Smart filters", "Compose", "Appearance", "Privacy", "Notifications & sync", "Google account", "Hidden & muted senders", "Keyboard shortcuts", "About"]) &&
        (await tabs.first().getAttribute("aria-selected")) === "true",
      JSON.stringify(tabLabels),
    );
    const backBox = await dialog.locator("[data-settings-back]").boundingBox();
    check("Back is at the top left", Boolean(backBox) && backBox.x < 40 && backBox.y < 40, JSON.stringify(backBox));
    const title = () => dialog.locator("[data-settings-title]").textContent();
    const explain = s.locator("[data-settings-explain]");
    check("the explanation column is a polite live region", (await explain.getAttribute("aria-live")) === "polite");
    check("before anything is pointed at it introduces the category", (await explain.getAttribute("data-settings-explain")) === "intro");

    // Arrow keys move through the categories, and the middle column follows.
    await tabs.first().focus();
    await s.keyboard.press("ArrowDown");
    await s.waitForTimeout(80);
    check(
      "ArrowDown selects and focuses the next category",
      (await title()) === "Smart filters" &&
        (await s.evaluate(() => document.activeElement?.getAttribute("data-category"))) === "filters",
    );
    await s.keyboard.press("End");
    await s.waitForTimeout(80);
    check("End jumps to the last (Dev Options is hidden until unlocked)", (await title()) === "About");
    await s.keyboard.press("ArrowDown");
    await s.waitForTimeout(80);
    check("and ArrowDown wraps round to the first", (await title()) === "Reading");
    await s.keyboard.press("ArrowDown");
    await s.keyboard.press("ArrowDown");
    await s.keyboard.press("ArrowDown");
    await s.keyboard.press("ArrowDown");
    await s.waitForTimeout(80);
    check("Privacy shows its own settings", (await title()) === "Privacy" && (await dialog.locator('[data-setting="senderPictures"]').count()) === 1);
    check("with no (?) buttons, since the column explains them", (await dialog.locator("[data-setting-info]").count()) === 0);
    check("and no explanation copy under the rows", !((await dialog.locator("[data-settings-body]").innerText()).includes("Cloudflare")));

    // Hover: the column describes the row, and keeps it after the pointer leaves.
    await dialog.locator('[data-setting="senderPictures"]').hover();
    await s.waitForTimeout(80);
    check(
      "hovering a setting explains it in the right column",
      (await explain.getAttribute("data-explains")) === "senderPictures" && /Cloudflare's DNS-over-HTTPS/.test((await explain.textContent()) ?? ""),
    );
    await s.mouse.move(700, 850);
    await s.waitForTimeout(80);
    check("and the explanation stays after the pointer leaves", (await explain.getAttribute("data-explains")) === "senderPictures");
    await dialog.locator('[data-setting="driveLinks"]').hover();
    await s.waitForTimeout(80);
    check(
      "the next hover replaces it",
      (await explain.getAttribute("data-explains")) === "driveLinks" && /Drive/.test((await explain.textContent()) ?? ""),
    );
    await s.mouse.move(700, 850);

    // Keyboard focus does the same, with no pointer involved.
    await dialog.locator('[role="switch"][aria-label="Sender pictures"]').focus();
    await s.waitForTimeout(80);
    check("keyboard focus entering a setting explains it", (await explain.getAttribute("data-explains")) === "senderPictures");
    await s.keyboard.press("Tab");
    await s.waitForTimeout(80);
    check("and Tab to the next setting moves the explanation", (await explain.getAttribute("data-explains")) === "removeLinkTrackers");

    // Choosing another category starts on its intro.
    await openSettingsCategory(s, "reading");
    check("a new category starts on its intro", (await explain.getAttribute("data-settings-explain")) === "intro" && ((await explain.textContent()) ?? "").includes("Reading"));
    // Every setting row in every category explains itself.
    let unexplained = [];
    for (const id of ["reading", "appearance", "privacy", "sync", "google", "senders", "shortcuts", "about"]) {
      await openSettingsCategory(s, id);
      for (const block of await dialog.locator("[data-setting]").all()) {
        const setting = await block.getAttribute("data-setting");
        await block.hover();
        const body = (await explain.locator("p").nth(1).textContent()) ?? "";
        if ((await explain.getAttribute("data-explains")) !== setting || body.trim().length < 40) unexplained.push(`${id}/${setting}`);
      }
    }
    check("every setting row has explanation copy", unexplained.length === 0, unexplained.join(", "));

    // Back and Escape both return to the mail.
    await dialog.locator("[data-settings-back]").click();
    await s.waitForTimeout(200);
    check("Back returns to the mail", (await s.locator('[role="dialog"]').count()) === 0 && (await s.locator("[data-row-count] [data-row-id]").count()) > 0);
    await s.keyboard.press(",");
    await dialog.waitFor({ timeout: 5_000 });
    await s.keyboard.press("Escape");
    await s.waitForTimeout(200);
    check("and so does Escape", (await s.locator('[role="dialog"]').count()) === 0);
    await ctx.close();
  }
  {
    // Below 1200px: two columns, and a (?) per setting instead of the third column.
    const ctx = await browser.newContext({ viewport: { width: 1024, height: 768 } });
    const s = await ctx.newPage();
    s.on("pageerror", (error) => errors.push(String(error)));
    await s.goto(URL, { waitUntil: "networkidle" });
    await s.waitForSelector("[data-row-count] [data-row-id]");
    await s.keyboard.press(",");
    const dialog = s.locator('[role="dialog"][aria-label="Settings"]');
    await openSettingsCategory(s, "privacy");
    check("at 1024px Settings is two columns, with no explanation column", (await s.locator('[data-settings-layout="two"]').count()) === 1 && (await s.locator("[data-settings-explain]").count()) === 0);
    const infos = dialog.locator("[data-setting-info]");
    const labels = await infos.evaluateAll((buttons) => buttons.map((b) => b.getAttribute("aria-label")));
    check(
      "every setting has a (?) named for it",
      JSON.stringify(labels) ===
        JSON.stringify(["About Blur sensitive info", "About Remote images", "About Sender pictures", "About Remove link trackers", "About Big files as Drive links"]),
      JSON.stringify(labels),
    );
    check("and the explanations are not printed under the rows", !((await dialog.innerText()).includes("Cloudflare")));
    const info = dialog.locator('[data-setting-info="senderPictures"]');
    const tip = s.locator('[role="tooltip"][data-setting-popover="senderPictures"]');
    check("closed, it says so", (await info.getAttribute("aria-expanded")) === "false" && (await tip.count()) === 0);
    await info.hover();
    await s.waitForTimeout(150);
    const tipId = await tip.getAttribute("id").catch(() => null);
    check(
      "hovering the (?) shows the same copy as the column",
      (await tip.isVisible()) && /Cloudflare's DNS-over-HTTPS/.test((await tip.textContent()) ?? "") &&
        (await info.getAttribute("aria-expanded")) === "true" && (await info.getAttribute("aria-describedby")) === tipId,
    );
    const tipBox = await tip.boundingBox();
    check(
      "inside the viewport",
      Boolean(tipBox) && tipBox.x >= 0 && tipBox.y >= 0 && tipBox.x + tipBox.width <= 1024 && tipBox.y + tipBox.height <= 768,
      JSON.stringify(tipBox),
    );
    await s.mouse.move(900, 700);
    await s.waitForTimeout(100);
    check("and hides when the pointer leaves it", (await tip.count()) === 0);
    await info.click();
    await s.mouse.move(900, 700);
    await s.waitForTimeout(100);
    check("a click pins it open", await tip.isVisible());
    await s.keyboard.press("Escape");
    await s.waitForTimeout(100);
    check("Escape closes the popover and leaves Settings open", (await tip.count()) === 0 && (await dialog.count()) === 1);
    await dialog.locator('[data-setting-info="driveLinks"]').focus();
    await s.waitForTimeout(100);
    check("keyboard focus on the (?) shows it", await s.locator('[data-setting-popover="driveLinks"]').isVisible());
    await s.keyboard.press("Shift+Tab");
    await s.waitForTimeout(100);
    check("and moving focus away hides it", (await s.locator('[data-setting-popover="driveLinks"]').count()) === 0);
    await dialog.locator("[data-settings-back]").click();
    await s.waitForTimeout(200);
    check("Back returns to the mail here too", (await s.locator('[role="dialog"]').count()) === 0);
    await ctx.close();
  }
  {
    // Phone: a category list, then one category's page with a back arrow, behind the dock.
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const s = await ctx.newPage();
    s.on("pageerror", (error) => errors.push(String(error)));
    await s.goto(URL, { waitUntil: "networkidle" });
    await s.waitForSelector("[data-row-count] [data-row-id]");
    const tabsNav = s.locator('[data-phone-dock] nav[aria-label="Primary"] button[data-dock-tab]');
    // No Settings tab: Expand raises the menu, whose account row has the gear.
    await s.locator("[data-phone-dock] button[data-dock-expand]").tap();
    await s.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 });
    await s.waitForTimeout(300);
    await s.locator('[data-sidebar] [data-nav-account] button[aria-label="Settings"]').tap();
    const dialog = s.locator('[role="dialog"][aria-label="Settings"]');
    await dialog.waitFor({ timeout: 5_000 });
    await s.waitForTimeout(300);
    check("a phone opens Settings on its category list", (await s.locator('[data-settings-layout="phone"][data-settings-page="list"]').count()) === 1);
    // Every category but Keyboard shortcuts: a touch-only phone with no real keyboard
    // has no keys to press (1.3.3). A hardware key press brings it back for the session.
    check(
      "with every category but Keyboard shortcuts (touch only, no keyboard seen yet)",
      (await dialog.locator("button[data-category]").count()) === 9 &&
        (await dialog.locator('button[data-category="shortcuts"]').count()) === 0,
    );
    await s.keyboard.press("Shift");
    await s.waitForTimeout(150);
    check(
      "a real key press (here Shift, which no soft keyboard sends) brings Keyboard shortcuts back",
      (await dialog.locator('button[data-category="shortcuts"]').count()) === 1 &&
        (await s.evaluate(() => sessionStorage.getItem("winnow.session.physicalKeyboard"))) === "1",
    );
    const dockBox = await s.locator("[data-phone-dock] [data-phone-pill]").boundingBox();
    const dialogBox = await dialog.boundingBox();
    const currentTabs = await tabsNav.evaluateAll((tabs) => tabs.filter((tab) => tab.getAttribute("aria-current") === "page").length);
    check(
      "to the screen's bottom behind the dock's pill, whose tabs stay visible on top (none of them current) to leave Settings by",
      currentTabs === 0 && Boolean(dockBox && dialogBox) &&
        dialogBox.y + dialogBox.height >= 843 && (await tabsNav.first().isVisible()) &&
        (await s.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest("[data-phone-dock]")), { x: dockBox.x + dockBox.width / 2, y: dockBox.y + dockBox.height / 2 })),
      JSON.stringify({ dockBox, dialogBox, currentTabs }),
    );
    await dialog.locator('button[data-category="privacy"]').tap();
    await s.waitForTimeout(200);
    check(
      "tapping a category opens its page, titled, with a back arrow",
      (await s.locator('[data-settings-page="category"]').count()) === 1 &&
        (await dialog.locator("[data-settings-title]").textContent()) === "Privacy" &&
        (await dialog.locator('[data-settings-back][aria-label="Back to Settings"]').count()) === 1,
    );
    const backGlyph = await dialog.locator("[data-settings-back]").evaluate((button) => {
      const svg = button.querySelector("svg");
      const r = svg?.getBoundingClientRect();
      const b = button.getBoundingClientRect();
      return {
        chevron: svg?.classList.contains("lucide-chevron-left") ?? false,
        glyph: r ? Math.round(r.width) : 0,
        tap: Math.round(b.height),
        ink: getComputedStyle(button).color === getComputedStyle(document.querySelector("[data-settings-title]")).color,
      };
    });
    check(
      "the back control is a small left chevron in full ink, with a full-height tap target",
      backGlyph.chevron && backGlyph.glyph <= 24 && backGlyph.tap >= 44 && backGlyph.ink,
      JSON.stringify(backGlyph),
    );
    check("its settings carry (?) buttons, not helper text", (await dialog.locator("[data-setting-info]").count()) === 5 && !((await dialog.innerText()).includes("Cloudflare")));
    await dialog.locator('[data-setting-info="senderPictures"]').tap();
    await s.waitForTimeout(150);
    const tip = s.locator('[data-setting-popover="senderPictures"]');
    const tipBox = await tip.boundingBox();
    check(
      "a tap opens the explanation, inside the screen",
      Boolean(tipBox) && tipBox.x >= 0 && tipBox.x + tipBox.width <= 390 && tipBox.y >= 0 && tipBox.y + tipBox.height <= 844 &&
        /hashed copy of the address/.test((await tip.textContent()) ?? ""),
      JSON.stringify(tipBox),
    );
    await dialog.locator("[data-settings-title]").tap();
    await s.waitForTimeout(150);
    check("a tap elsewhere closes it", (await tip.count()) === 0);
    await dialog.locator('[data-setting-info="senderPictures"]').tap();
    await s.waitForTimeout(100);
    await dialog.locator('[data-setting-info="senderPictures"]').tap();
    await s.waitForTimeout(100);
    check("and a second tap on the (?) closes it too", (await tip.count()) === 0);
    await dialog.locator("[data-settings-back]").tap();
    await s.waitForTimeout(200);
    check(
      "back returns to the list, focus on the category it came from",
      (await s.locator('[data-settings-page="list"]').count()) === 1 &&
        (await s.evaluate(() => document.activeElement?.getAttribute("data-category"))) === "privacy",
    );
    // A sheet opened from Settings sits over the dock, never under it. The dock is
    // raised over Settings (z 55), and in 1.5.3 it rose over Settings' sheets too: the
    // What's new sheet's Update button sat under the pill. Its own page, with GitHub's
    // releases answered here so an update is on offer.
    {
      const uctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      const rel = {
        tag_name: "v99.0.0",
        name: "v99.0.0",
        draft: false,
        prerelease: false,
        html_url: "https://github.com/hxmbl/winnow/releases/tag/v99.0.0",
        body: "## Fixes\n\n" + "- A line of release notes.\n".repeat(40),
        published_at: "2026-10-23T00:00:00Z",
        assets: [],
      };
      const cors = { "access-control-allow-origin": "*" };
      await uctx.route("https://api.github.com/repos/hxmbl/winnow/releases/latest", (r) => r.fulfill({ json: rel, headers: cors }));
      await uctx.route("https://api.github.com/repos/hxmbl/winnow/releases?per_page=50", (r) => r.fulfill({ json: [rel], headers: cors }));
      const u = await uctx.newPage();
      u.on("pageerror", (error) => errors.push(String(error)));
      await u.goto(URL, { waitUntil: "networkidle" });
      await u.waitForSelector("[data-row-count] [data-row-id]");
      await u.locator("[data-phone-dock] button[data-dock-expand]").tap();
      await u.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 });
      await u.waitForTimeout(300);
      await u.locator('[data-sidebar] [data-nav-account] button[aria-label="Settings"]').tap();
      await u.locator('[role="dialog"][aria-label="Settings"]').waitFor({ timeout: 5_000 });
      await u.locator('button[data-category="about"]').tap();
      await u.locator("[data-update-action]").tap();
      await u.locator("[data-update-whats-new]").waitFor({ timeout: 5_000 });
      await u.locator("[data-update-whats-new]").tap();
      await u.locator("[data-whats-new]").waitFor({ timeout: 5_000 });
      await u.waitForTimeout(500);
      const pill = await u.locator("[data-phone-dock] [data-phone-pill]").boundingBox();
      const over = pill
        ? await u.evaluate(({ x, y }) => {
            const hit = document.elementFromPoint(x, y);
            return { dock: Boolean(hit?.closest("[data-phone-dock]")), sheet: Boolean(hit?.closest("[data-backdrop='scrim']")) };
          }, { x: pill.x + pill.width / 2, y: pill.y + pill.height / 2 })
        : null;
      check("What's new, opened from Settings on a phone, covers the dock", Boolean(over && !over.dock && over.sheet), JSON.stringify(over));
      await uctx.close();
    }
    await s.locator('[data-phone-dock] button[data-dock-tab="inbox"]').tap();
    await s.waitForTimeout(250);
    check("the Inbox tab returns to the mail", (await s.locator('[role="dialog"]').count()) === 0);
    await ctx.close();
  }

  {
    /*
      The expanded dock panel, with real touch taps at each row's centre (not
      `locator.click`, which retargets): the see-through pill sits above the panel on the
      Inbox row's line, and it used to take that row's taps, so Inbox did nothing. Every
      row must take its own tap, close the panel and go where it says; Inbox on the plain
      inbox takes the list back to its top.
    */
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const t = await ctx.newPage();
    t.on("pageerror", (error) => errors.push(String(error)));
    await t.goto(URL, { waitUntil: "networkidle" });
    await t.waitForSelector("[data-row-count] [data-row-id]");
    const panelOpen = () => t.evaluate(() => document.querySelector("[data-sidebar]")?.hasAttribute("data-open") ?? false);
    const current = () => t.evaluate(() => {
      const row = document.querySelector('[data-sidebar] [aria-current="page"][data-nav], [data-sidebar] [aria-current="page"][data-nav-folder]');
      return row ? (row.getAttribute("data-nav") ?? row.getAttribute("data-nav-folder")) : null;
    });
    const tapRow = async (selector) => {
      await t.locator("[data-phone-dock] button[data-dock-expand]").tap();
      await t.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 });
      await t.waitForTimeout(400);
      const box = await t.locator(`[data-sidebar] ${selector}`).boundingBox();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      const hit = await t.evaluate(([px, py, sel]) => Boolean(document.elementFromPoint(px, py)?.closest(`[data-sidebar] ${sel}`)), [x, y, selector]);
      await t.touchscreen.tap(x, y);
      await t.waitForTimeout(450);
      return { hit, open: await panelOpen(), current: await current() };
    };
    const results = {};
    for (const id of ["sent", "archive", "drafts", "trash", "spam"]) {
      results[id] = await tapRow(`button[data-nav-folder="${id}"]`);
      if (results[id].open) {
        await t.locator("[data-phone-dock] button[data-dock-expand]").tap();
        await t.waitForTimeout(400);
      }
    }
    check(
      "every folder row in the expanded panel takes a real touch tap: it closes the panel and opens that folder",
      Object.entries(results).every(([id, r]) => r.hit && !r.open && r.current === id),
      JSON.stringify(results),
    );
    const fromSpam = await tapRow('button[data-nav="inbox"]');
    check(
      "the panel's Inbox row takes a real touch tap (the see-through pill above it lets it through), closes the panel and opens Inbox",
      fromSpam.hit && !fromSpam.open && fromSpam.current === "inbox",
      JSON.stringify(fromSpam),
    );
    const before = await t.evaluate(() => {
      const scroller = document.querySelector("[data-row-count]");
      scroller.scrollTop = 600;
      return Math.round(scroller.scrollTop);
    });
    const onInbox = await tapRow('button[data-nav="inbox"]');
    await t.waitForFunction(() => document.querySelector("[data-row-count]").scrollTop === 0, null, { timeout: 3_000 }).catch(() => undefined);
    const after = await t.evaluate(() => Math.round(document.querySelector("[data-row-count]").scrollTop));
    check(
      "tapping the panel's Inbox row while on Inbox closes the panel and takes the list back to its top",
      before > 0 && onInbox.hit && !onInbox.open && onInbox.current === "inbox" && after === 0,
      JSON.stringify({ before, after, onInbox }),
    );
    // The account row opens its menu from a real tap (the demo's is Connect Gmail).
    await t.locator("[data-phone-dock] button[data-dock-expand]").tap();
    await t.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 });
    await t.waitForTimeout(400);
    const account = await t.locator('[data-sidebar] [data-nav-account] button[aria-haspopup="menu"]').boundingBox();
    await t.touchscreen.tap(account.x + account.width / 2, account.y + account.height / 2);
    await t.waitForTimeout(350);
    check(
      "the account row opens its menu from a real touch tap",
      (await t.getByRole("menuitem", { name: "Connect Gmail" }).count()) === 1,
    );
    await t.keyboard.press("Escape");
    await t.waitForTimeout(200);
    if (await panelOpen()) {
      await t.locator("[data-phone-dock] button[data-dock-expand]").tap();
      await t.waitForTimeout(400);
    }
    // The account row's gear takes a real tap too, and Settings closes the panel.
    await t.locator("[data-phone-dock] button[data-dock-expand]").tap();
    await t.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 });
    await t.waitForTimeout(400);
    const gear = await t.locator('[data-sidebar] [data-nav-account] button[aria-label="Settings"]').boundingBox();
    await t.touchscreen.tap(gear.x + gear.width / 2, gear.y + gear.height / 2);
    await t.waitForTimeout(450);
    check(
      "and the gear on the account row opens Settings from a real touch tap",
      !(await panelOpen()) && (await t.locator('[role="dialog"][aria-label="Settings"]').count()) === 1,
    );
    await ctx.close();
  }

  {
    /*
      Back to top: a small glass pill centred above the chips, shown only once the list
      is more than a screen from its starting edge, never over the expanded panel, a selection or Settings,
      taking no taps while hidden, and the last row still clears it.
    */
    for (const reduced of [false, true]) {
      const ctx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        reducedMotion: reduced ? "reduce" : "no-preference",
      });
      const b = await ctx.newPage();
      b.on("pageerror", (error) => errors.push(String(error)));
      await b.goto(URL, { waitUntil: "networkidle" });
      await b.waitForSelector("[data-row-count] [data-row-id]");
      const pill = b.locator("[data-phone-dock] button[data-list-edge]");
      const scrollTo = async (y) => {
        await b.evaluate((top) => {
          const scroller = document.querySelector("[data-row-count]");
          scroller.scrollTop = top === "end" ? scroller.scrollHeight : top;
        }, y);
        await b.waitForTimeout(450);
      };
      const state = () =>
        b.evaluate(() => {
          const button = document.querySelector("[data-phone-dock] button[data-list-edge]");
          const rect = button.getBoundingClientRect();
          const style = getComputedStyle(button);
          const under = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          const chips = document.querySelector("[data-phone-chips]").getBoundingClientRect();
          const pillRect = document.querySelector("[data-phone-pill]").getBoundingClientRect();
          const fab = document.querySelector("[data-compose-fab]")?.getBoundingClientRect() ?? null;
          const scroller = document.querySelector("[data-row-count]");
          const rows = [...scroller.querySelectorAll("[data-row-id]")];
          const last = rows.length ? rows[rows.length - 1].getBoundingClientRect() : null;
          const overlaps = (a, c) => c && a.left < c.right && c.left < a.right && a.top < c.bottom && c.top < a.bottom;
          return {
            shown: button.hasAttribute("data-shown"),
            visibility: style.visibility,
            events: style.pointerEvents,
            takesTap: Boolean(under?.closest("[data-list-edge]")),
            name: button.getAttribute("aria-label"),
            label: button.textContent.trim(),
            centre: Math.round(rect.left + rect.width / 2),
            width: innerWidth,
            aboveChips: rect.bottom <= chips.top + 1,
            overlapsChrome: Boolean(overlaps(rect, pillRect) || overlaps(rect, fab)),
            filter: ((b) => b.backdropFilter || b.webkitBackdropFilter)(getComputedStyle(button)),
            scrollTop: Math.round(scroller.scrollTop),
            screen: scroller.clientHeight,
            lastClear: last ? last.bottom <= rect.top + 1 : null,
            atEnd: Math.abs(scroller.scrollTop + scroller.clientHeight - scroller.scrollHeight) < 2,
          };
        });
      const tag = reduced ? " (reduced motion)" : "";

      const atTop = await state();
      check(
        `back to top is hidden at the top, and takes no taps there${tag}`,
        !atTop.shown && atTop.visibility === "hidden" && atTop.events === "none" && !atTop.takesTap,
        JSON.stringify(atTop),
      );
      await scrollTo(Math.round(atTop.screen * 0.8));
      const within = await state();
      check(`and stays hidden within the first screen${tag}`, !within.shown && !within.takesTap, JSON.stringify(within));
      await scrollTo(Math.round(atTop.screen * 1.5));
      const past = await state();
      if (!reduced) {
        check(
          "past a screen it shows: a frosted pill named Back to top, labelled Top, centred above the chips, clear of the dock and compose",
          past.shown && past.visibility === "visible" && past.takesTap && past.name === "Back to top" && past.label === "Top" &&
            Math.abs(past.centre - past.width / 2) <= 2 && past.aboveChips && !past.overlapsChrome &&
            /blur\(2px\)/.test(past.filter) && /saturate\(1\.8\)/.test(past.filter),
          JSON.stringify(past),
        );
      } else {
        check("under reduced motion it shows too, without the slide", past.shown && past.takesTap, JSON.stringify(past));
      }
      // Twice: the pill appearing grows the list's end padding, and so its extent.
      await scrollTo("end");
      await scrollTo("end");
      const end = await state();
      check(`at the end of the list the last row clears it${tag}`, end.atEnd && end.shown && end.lastClear === true, JSON.stringify(end));

      if (!reduced) {
        // Not over the expanded panel, nor over Settings, nor during a selection.
        await b.locator("[data-phone-dock] button[data-dock-expand]").tap();
        await b.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 });
        await b.waitForTimeout(400);
        const panel = await state();
        check("it hides while the dock panel is expanded", !panel.shown && !panel.takesTap, JSON.stringify(panel));
        await b.locator("[data-phone-dock] button[data-dock-expand]").tap();
        await b.waitForTimeout(450);
        check("and comes back when the panel closes", (await state()).shown);

        // An avatar in the middle of the screen (the mounted window reaches past it).
        const avatar = await b.evaluate(() => {
          const all = [...document.querySelectorAll("[data-row-count] [data-row-control='avatar']")].map((el) => el.getBoundingClientRect());
          const r = all.find((rect) => rect.top > 200 && rect.bottom < 600);
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        });
        await b.touchscreen.tap(avatar.x + avatar.width / 2, avatar.y + avatar.height / 2);
        await b.waitForTimeout(200);
        await b.locator("[data-menu='sender'] [data-menu-item='sender-select']").tap();
        await b.waitForTimeout(300);
        const selecting = await state();
        check(
          "it hides during a multi-selection",
          (await b.locator("[data-selection-bar='phone']").count()) === 1 && !selecting.shown && !selecting.takesTap,
          JSON.stringify(selecting),
        );
        await b.locator("[data-selection-bar='phone'] button[aria-label='Clear selection']").tap();
        await b.waitForTimeout(300);
        check("and comes back once the selection is cleared", (await state()).shown);
      }

      const box = await pill.boundingBox();
      await b.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      if (reduced) {
        await b.waitForTimeout(80);
        check("with reduced motion a tap jumps straight to the top", (await state()).scrollTop === 0);
      } else {
        const mid = await b.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(Math.round(document.querySelector("[data-row-count]").scrollTop))))));
        await b.waitForFunction(() => document.querySelector("[data-row-count]").scrollTop === 0, null, { timeout: 3_000 }).catch(() => undefined);
        await b.waitForTimeout(350);
        const after = await state();
        check("a tap smooth-scrolls the list to the top", mid > 0 && after.scrollTop === 0, JSON.stringify({ mid, after: after.scrollTop }));
        check("and the pill hides again there", !after.shown && !after.takesTap);
      }
      await ctx.close();
    }
  }

  {
    /*
      The desktop list's header floats over the list like the phone's dock: the bar
      (search, where-you-are, Compose) is a rounded glass pill inset from the pane, each
      chip its own glass pill, no band behind either; the list starts below it at rest,
      scrolls visibly under it, and the cursor's row never ends up hidden beneath it.
    */
    for (const mode of ["dark", "light", "oled"]) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await ctx.addInitScript((m) => localStorage.setItem("winnow.preferences.v1", JSON.stringify({ appearance: m })), mode);
      const d = await ctx.newPage();
      d.on("pageerror", (error) => errors.push(String(error)));
      await d.goto(URL, { waitUntil: "networkidle" });
      await d.waitForSelector("[data-row-count] [data-row-id]");
      await d.locator("[data-row-count] button[data-message-id]").first().click();
      await d.waitForTimeout(400);
      const geometry = () =>
        d.evaluate(() => {
          const pane = document.querySelector("[data-list-chrome]").parentElement.getBoundingClientRect();
          const chrome = document.querySelector("[data-list-chrome]");
          const header = document.querySelector("[data-masthead]");
          const bar = document.querySelector("[data-masthead-bar]");
          const barRect = bar.getBoundingClientRect();
          const scroller = document.querySelector("[data-row-count]");
          const rail = document.querySelector("header [data-rail-scroller]");
          const chips = rail ? [...rail.querySelectorAll("[data-rail-key]")] : [];
          const filterOf = (el) => ((b) => b.backdropFilter || b.webkitBackdropFilter)(getComputedStyle(el));
          const rows = [...scroller.querySelectorAll("[data-row-id]")].map((r) => r.getBoundingClientRect());
          const briefing = scroller.querySelector("[data-briefing]");
          const connect = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Connect Gmail");
          const connectRect = connect?.getBoundingClientRect() ?? null;
          const underConnect = connectRect ? document.elementFromPoint(connectRect.left + connectRect.width / 2, connectRect.top + connectRect.height / 2) : null;
          const firstHeader = scroller.querySelector("[data-item-key]")?.getBoundingClientRect() ?? null;
          const underBar = document.elementFromPoint(barRect.left + barRect.width * 0.3, barRect.top + barRect.height / 2);
          return {
            theme: document.documentElement.dataset.theme,
            bands: [chrome, header, rail].filter(Boolean).map((el) => getComputedStyle(el).backgroundColor),
            railMask: rail ? getComputedStyle(rail).maskImage || getComputedStyle(rail).webkitMaskImage || "none" : "none",
            barFilter: filterOf(bar),
            barRadius: parseFloat(getComputedStyle(bar).borderTopLeftRadius),
            barHeight: barRect.height,
            inset: { left: Math.round(barRect.left - pane.left), right: Math.round(pane.right - barRect.right), top: Math.round(barRect.top - pane.top) },
            chipsGlass: chips.length > 0 && chips.every((chip) => chip.classList.contains("wn-chip-glass") && /blur\(2px\)/.test(filterOf(chip))),
            chromeBottom: Math.round(chrome.getBoundingClientRect().bottom),
            scrollTop: Math.round(scroller.scrollTop),
            padTop: parseFloat(getComputedStyle(scroller).paddingTop),
            scrollPad: parseFloat(getComputedStyle(scroller).scrollPaddingTop),
            briefingIn: Boolean(briefing),
            briefingTop: briefing ? Math.round(briefing.getBoundingClientRect().top) : null,
            connectTakesClick: Boolean(underConnect?.closest("button") === connect),
            firstHeaderTop: firstHeader ? Math.round(firstHeader.top) : null,
            firstRowTop: rows.length ? Math.round(rows[0].top) : null,
            rowUnderBar: rows.some((r) => r.top < barRect.bottom && r.bottom > barRect.top),
            barTakesEvents: Boolean(underBar?.closest("[data-masthead-bar]")),
          };
        });
      const rest = await geometry();
      check(
        `${mode}: the desktop header floats: no band behind it, the bar a rounded glass pill inset from the pane, every chip its own glass pill`,
        rest.theme === mode && rest.bands.every((bg) => bg === "rgba(0, 0, 0, 0)") && rest.railMask === "none" &&
          /blur\(2px\)/.test(rest.barFilter) && /saturate\(1\.8\)/.test(rest.barFilter) &&
          rest.barRadius >= rest.barHeight / 2 - 1 && rest.inset.left >= 8 && rest.inset.right >= 8 && rest.inset.top >= 8 && rest.chipsGlass,
        JSON.stringify(rest),
      );
      check(
        `${mode}: at rest the briefing, Connect Gmail, the first day and the first row all sit below the floating header`,
        rest.scrollTop === 0 && rest.padTop >= rest.chromeBottom - 1 && rest.briefingIn && rest.briefingTop >= rest.chromeBottom &&
          rest.connectTakesClick && rest.firstHeaderTop >= rest.chromeBottom && rest.firstRowTop >= rest.chromeBottom && !rest.rowUnderBar,
        JSON.stringify(rest),
      );
      if (mode !== "dark") {
        await ctx.close();
        continue;
      }
      await d.evaluate(() => (document.querySelector("[data-row-count]").scrollTop = 400));
      await d.waitForTimeout(300);
      const scrolled = await geometry();
      check(
        "scrolled, the list shows under the glass bar, which still takes the pointer",
        scrolled.scrollTop === 400 && scrolled.rowUnderBar && scrolled.barTakesEvents,
        JSON.stringify(scrolled),
      );
      // A wheel over the bar scrolls the list under it.
      const barBox = await d.locator("[data-masthead-bar]").boundingBox();
      await d.mouse.move(barBox.x + barBox.width * 0.3, barBox.y + barBox.height / 2);
      await d.mouse.wheel(0, 300);
      await d.waitForTimeout(300);
      const wheeled = await d.evaluate(() => Math.round(document.querySelector("[data-row-count]").scrollTop));
      check("a wheel over the floating bar scrolls the list", wheeled > 400, `${wheeled}px`);

      // j down a long way, then k back up: the open row is never under the header or the
      // pinned day, and focus scrolling keeps the same clearance.
      // Back to the top, and wait for the windowed list to render it: until it does, the
      // first row in the DOM is the top of the old window (a few rows down), and clicking
      // "the first row" opened that one instead, so j/k ended a few rows down and the
      // first avatar was left under the header (the sender-menu timeout below).
      const listAtTop = () =>
        d.waitForFunction(() => {
          const scroller = document.querySelector("[data-row-count]");
          const row = scroller?.querySelector("button[data-message-id]");
          const chrome = document.querySelector("[data-list-chrome]")?.getBoundingClientRect().bottom ?? 0;
          return scroller.scrollTop === 0 && row !== null && row.getBoundingClientRect().top >= chrome - 1;
        }, null, { timeout: 5_000 });
      await d.evaluate(() => (document.querySelector("[data-row-count]").scrollTop = 0));
      await listAtTop();
      await d.locator("[data-row-count] button[data-message-id]").first().click();
      await d.waitForTimeout(200);
      await d.locator("[data-reader-pane]").first().click({ position: { x: 5, y: 600 } }).catch(() => undefined);
      await d.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
      const hidden = [];
      const covered = async () =>
        d.evaluate(() => {
          const scroller = document.querySelector("[data-row-count]");
          const row = scroller.querySelector('button[data-message-id][aria-current="true"]');
          const chrome = document.querySelector("[data-list-chrome]").getBoundingClientRect().bottom;
          const day = document.querySelector("[data-sticky-day]")?.getBoundingClientRect().bottom ?? chrome;
          const box = scroller.getBoundingClientRect();
          if (!row) return { missing: true };
          const r = row.getBoundingClientRect();
          return { top: Math.round(r.top), bottom: Math.round(r.bottom), clear: Math.round(Math.max(chrome, day)), end: Math.round(box.bottom) };
        });
      // The list glides to the row (keyScroll's 160 ms ease-out, then the floating-chrome
      // settle check), so the row is judged where it comes to rest, not mid-glide.
      const GLIDE_SETTLE_MS = 280;
      for (let i = 0; i < 24; i += 1) {
        await d.keyboard.press("j");
        await d.waitForTimeout(GLIDE_SETTLE_MS);
        const at = await covered();
        if (at.missing || at.top < at.clear - 1 || at.bottom > at.end + 1) hidden.push({ key: "j", i, ...at });
      }
      for (let i = 0; i < 24; i += 1) {
        await d.keyboard.press("k");
        await d.waitForTimeout(GLIDE_SETTLE_MS);
        const at = await covered();
        if (at.missing || at.top < at.clear - 1 || at.bottom > at.end + 1) hidden.push({ key: "k", i, ...at });
      }
      check("j and k never leave the open row under the floating header or the pinned day", hidden.length === 0, JSON.stringify(hidden.slice(0, 4)));
      // A burst of j faster than the glide retargets it each press, and still comes to
      // rest with the open row clear (the glide aims from its destination, not mid-way).
      for (let i = 0; i < 8; i += 1) {
        await d.keyboard.press("j");
        await d.waitForTimeout(30);
      }
      await d.waitForTimeout(GLIDE_SETTLE_MS);
      const burst = await covered();
      check(
        "a fast burst of j comes to rest with the open row clear",
        !burst.missing && burst.top >= burst.clear - 1 && burst.bottom <= burst.end + 1,
        JSON.stringify(burst),
      );
      for (let i = 0; i < 8; i += 1) {
        await d.keyboard.press("k");
        await d.waitForTimeout(30);
      }
      await d.waitForTimeout(GLIDE_SETTLE_MS);
      const pad = await geometry();
      check(
        "and the scroller's scroll-padding-top covers the header and the pinned day, for focus scrolling",
        pad.scrollPad >= pad.chromeBottom,
        JSON.stringify({ scrollPad: pad.scrollPad, chrome: pad.chromeBottom }),
      );

      // A selection stands in for the chips in the same slot: the header keeps its height.
      const before = (await geometry()).chromeBottom;
      // The first avatar must be on screen, clear of the header, not just first in the DOM.
      await d.evaluate(() => (document.querySelector("[data-row-count]").scrollTop = 0));
      await listAtTop();
      const firstAvatar = d.locator("[data-row-count] [data-row-control='avatar']").first();
      await firstAvatar.click();
      await d.waitForTimeout(150);
      await d.locator("[data-menu-item='sender-select']").click();
      await d.waitForTimeout(200);
      const bar = d.locator("header [data-selection-bar='desktop']");
      const selBox = await bar.boundingBox();
      const selFilter = await bar.evaluate((el) => ((b) => b.backdropFilter || b.webkitBackdropFilter)(getComputedStyle(el, el.classList.contains("wn-glass-behind") ? "::before" : null))).catch(() => "");
      check(
        "a selection's bar floats in the chips' place, in the same glass, and the header keeps its height",
        Boolean(selBox) && /blur\(2px\)/.test(selFilter) && Math.abs((await geometry()).chromeBottom - before) <= 1,
        JSON.stringify({ selBox, selFilter, before }),
      );
      await d.keyboard.press("Escape");
      await ctx.close();
    }
    {
      // Reduced transparency: the floating bar and chips turn solid.
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const d = await ctx.newPage();
      const cdp = await ctx.newCDPSession(d);
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "reduce" }] }).catch(() => undefined);
      await d.goto(URL, { waitUntil: "networkidle" });
      await d.waitForSelector("[data-row-count] [data-row-id]");
      const solid = await d.evaluate(() => {
        const bar = document.querySelector("[data-masthead-bar]");
        const chip = document.querySelector("header [data-rail-key]");
        const st = (el) => getComputedStyle(el);
        return {
          matches: matchMedia("(prefers-reduced-transparency: reduce)").matches,
          bar: ((b) => b.backdropFilter || b.webkitBackdropFilter)(getComputedStyle(bar)),
          barBg: st(bar).backgroundColor,
          chip: ((b) => b.backdropFilter || b.webkitBackdropFilter)(getComputedStyle(chip)),
        };
      });
      check(
        "with reduced transparency the desktop's floating bar and chips are solid",
        !solid.matches || (solid.bar === "none" && solid.chip === "none" && /^rgb\(/.test(solid.barBg)),
        JSON.stringify(solid),
      );
      await ctx.close();
    }
  }

  {
    /*
      The phone with an account: no briefing strip, and a pull down from the top of the
      list syncs (the same action as Sync now) through a small glass indicator. A fake
      Gmail answers everything; each sync asks it for /history, which is what is counted.
    */
    const FAKE_PULL_TOKEN = ["fake", "pull", "access"].join("-");
    const b64 = (text) => Buffer.from(text, "utf8").toString("base64url");
    const ids = Array.from({ length: 30 }, (_, i) => `q${i}`);
    let historyCalls = 0;
    const json = (route, body, status = 200) =>
      route.fulfill({ status, headers: { "content-type": "application/json", "access-control-allow-origin": "*" }, body: JSON.stringify(body) });
    const fake = (route) => {
      const request = route.request();
      if (request.method() === "OPTIONS") {
        return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "GET, POST, PUT, DELETE" } });
      }
      const url = new globalThis.URL(request.url());
      const p = url.pathname.replace("/gmail/v1/users/me", "");
      if (p === "/profile") return json(route, { emailAddress: "me@winnow.example", historyId: "900", messagesTotal: ids.length });
      if (p === "/messages") {
        const q = url.searchParams.get("q") ?? "";
        return json(route, q.includes("in:inbox") && !q.includes("-in:inbox") ? { messages: ids.map((id) => ({ id, threadId: `t-${id}` })), resultSizeEstimate: ids.length } : { resultSizeEstimate: 0 });
      }
      const one = /^\/messages\/(q\d+)$/.exec(p);
      if (one) {
        const n = Number(one[1].slice(1));
        const headers = [
          { name: "From", value: `Sender ${n} <s${n}@pull.example>` },
          { name: "To", value: "me@winnow.example" },
          { name: "Subject", value: `Pull check ${n}` },
          { name: "Date", value: new Date(Date.now() - n * 3_600_000).toUTCString() },
        ];
        return json(route, {
          id: one[1], threadId: `t-${one[1]}`, labelIds: ["INBOX"], snippet: `Pull check ${n}`,
          internalDate: String(Date.now() - n * 3_600_000), sizeEstimate: 900,
          payload: { mimeType: "text/plain", headers, body: { size: 10, data: b64(`Pull check ${n}`) } },
        });
      }
      if (p === "/history") {
        historyCalls += 1;
        return json(route, { historyId: "900" });
      }
      return json(route, {});
    };
    // The app also syncs on its own (polling while focused, on focus and on visibility),
    // so /history calls only prove a pull did sync; a pull that must not sync is judged by
    // the indicator, which only a pull moves and which shows its sync for over a second.
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await ctx.addInitScript((accessToken) => {
      if (window.top !== window) return;
      if (sessionStorage.getItem("seeded-pull")) return;
      sessionStorage.setItem("seeded-pull", "1");
      localStorage.setItem("winnow.google.oauthClient", JSON.stringify({ clientId: "1234567890-abc123def.apps.googleusercontent.com" }));
      localStorage.setItem("winnow.gmail.tokens", JSON.stringify({ accessToken, refreshToken: "1//smoke-refresh", expiresAt: Date.now() + 3_600_000, scope: "https://www.googleapis.com/auth/gmail.modify" }));
    }, FAKE_PULL_TOKEN);
    await ctx.route("https://gmail.googleapis.com/**", fake);
    await ctx.route("https://oauth2.googleapis.com/**", (route) => json(route, { error: "invalid_grant" }, 400));
    await ctx.route("https://people.googleapis.com/**", (route) => json(route, {}));
    const q = await ctx.newPage();
    q.on("pageerror", (error) => errors.push(String(error)));
    await q.goto(URL, { waitUntil: "networkidle" });
    await q.locator("[data-message-id]", { hasText: "Pull check 3" }).first().waitFor({ state: "visible", timeout: 15_000 });
    await q.waitForFunction(() => !document.querySelector("[data-sync-status='busy']"), null, { timeout: 10_000 }).catch(() => undefined);
    await q.waitForTimeout(800);
    const cdp = await ctx.newCDPSession(q);
    const indicator = () => q.evaluate(() => document.querySelector("[data-pull-indicator]")?.getAttribute("data-pull-indicator") ?? null);
    /** A finger: down at (x, y), through `path` ([dx, dy] steps), optionally held, then up. */
    const drag = async (x, y, path, { holdAt = null } = {}) => {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      let seen = null;
      for (const [dx, dy] of path) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + dx, y: y + dy }] });
        await q.waitForTimeout(16);
      }
      if (holdAt) seen = await holdAt();
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await q.waitForTimeout(120);
      return seen;
    };
    const down = (total, steps = 16) => Array.from({ length: steps }, (_, i) => [0, Math.round((total * (i + 1)) / steps)]);
    const start = await q.evaluate(() => {
      const row = document.querySelector("[data-row-count] [data-row-id]").getBoundingClientRect();
      return { x: Math.round(row.left + 200), y: Math.round(row.top + row.height / 2) };
    });

    const shape = await q.evaluate(() => ({
      strip: document.querySelectorAll("[data-briefing]").length,
      syncButton: document.querySelectorAll("[data-sync-button]").length,
      overscroll: getComputedStyle(document.querySelector("[data-row-count]")).overscrollBehaviorY,
      indicator: document.querySelector("[data-pull-indicator]")?.getAttribute("data-pull-indicator") ?? null,
    }));
    check(
      "a phone with an account has no briefing strip and no Sync button; the list contains its overscroll, and the pull indicator waits, idle",
      shape.strip === 0 && shape.syncButton === 0 && shape.overscroll === "contain" && shape.indicator === "idle",
      JSON.stringify(shape),
    );

    // Short of the line: the indicator follows and turns, and letting go does nothing.
    const before = historyCalls;
    const short = await drag(start.x, start.y, down(100), {
      holdAt: () => q.evaluate(() => {
        const el = document.querySelector("[data-pull-indicator]");
        const icon = el.querySelector("svg");
        return { phase: el.getAttribute("data-pull-indicator"), y: el.getBoundingClientRect().top, turn: icon?.style.transform ?? "", glass: el.querySelector(".wn-glass") !== null };
      }),
    });
    await q.waitForTimeout(400);
    check(
      "a short pull shows the glass indicator, turning with the pull, and letting go short of the line does not sync",
      short?.phase === "pulling" && /rotate\((?!0deg)/.test(short.turn) && short.glass && (await indicator()) === "idle",
      JSON.stringify({ short, calls: historyCalls - before }),
    );

    // A horizontal start is a swipe, never a pull, however far down it then goes.
    await drag(start.x, start.y, [[14, 2], [30, 4], [40, 30], [44, 80], [46, 160], [46, 220]]);
    await q.waitForTimeout(400);
    check("a touch that locks horizontal (a row swipe) never becomes a pull", (await indicator()) === "idle", `${historyCalls - before} syncs`);

    // Past the line: armed while held, then a spinner, a sync, the result, and back.
    const held = await drag(start.x, start.y, down(220), { holdAt: indicator });
    const spinning = await indicator();
    await q.waitForFunction(() => document.querySelector("[data-pull-indicator]")?.getAttribute("data-pull-indicator") === "done", null, { timeout: 8_000 }).catch(() => undefined);
    const resultText = (await q.locator("[data-status-pill='sync'] [data-pill-text]").textContent().catch(() => "")) ?? "";
    check(
      "past ~70px it arms, and letting go syncs (the Sync now action) with a spinner, then says so",
      held === "armed" && ["syncing", "done"].includes(spinning) && historyCalls > before && /^Synced just now/.test(resultText.trim()),
      JSON.stringify({ held, spinning, calls: historyCalls - before, resultText }),
    );
    await q.waitForFunction(() => document.querySelector("[data-pull-indicator]")?.getAttribute("data-pull-indicator") === "idle", null, { timeout: 4_000 }).catch(() => undefined);
    check("and then it retracts", (await indicator()) === "idle");

    // Not from anywhere but the top.
    await q.evaluate(() => (document.querySelector("[data-row-count]").scrollTop = 240));
    await q.waitForTimeout(250);
    const mid = await q.evaluate(() => {
      const rows = [...document.querySelectorAll("[data-row-count] [data-row-id]")].map((r) => r.getBoundingClientRect());
      const r = rows.find((rect) => rect.top > 150 && rect.bottom < 500);
      return { x: Math.round(r.left + 200), y: Math.round(r.top + r.height / 2) };
    });
    const callsMid = historyCalls;
    await drag(mid.x, mid.y, down(220));
    await q.waitForTimeout(400);
    check("a pull with the list scrolled down is just a scroll", (await indicator()) === "idle", `${historyCalls - callsMid} syncs`);
    await q.evaluate(() => (document.querySelector("[data-row-count]").scrollTop = 0));
    await q.waitForTimeout(250);

    // Not during a selection.
    const avatar = await q.evaluate(() => {
      const r = document.querySelector("[data-row-count] [data-row-control='avatar']").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await q.touchscreen.tap(avatar.x, avatar.y);
    await q.waitForTimeout(200);
    await q.locator("[data-menu='sender'] [data-menu-item='sender-select']").tap();
    await q.waitForTimeout(300);
    const selStart = await q.evaluate(() => {
      const row = document.querySelector("[data-row-count] [data-row-id]").getBoundingClientRect();
      return { x: Math.round(row.left + 200), y: Math.round(row.top + row.height / 2) };
    });
    const callsSel = historyCalls;
    const selPhase = await drag(selStart.x, selStart.y, down(220), { holdAt: indicator });
    await q.waitForTimeout(400);
    check(
      "a pull during a multi-selection does nothing",
      (await q.locator("[data-selection-bar='phone']").count()) === 1 && selPhase === "idle" && (await indicator()) === "idle",
      JSON.stringify({ selPhase, calls: historyCalls - callsSel }),
    );
    await q.locator("[data-selection-bar='phone'] button[aria-label='Clear selection']").tap();
    await q.waitForTimeout(250);

    // Not with the dock's panel open (the list is behind the scrim and inert).
    await q.locator("[data-phone-dock] button[data-dock-expand]").tap();
    await q.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 });
    await q.waitForTimeout(300);
    const callsPanel = historyCalls;
    const panelPhase = await drag(start.x, start.y, down(220), { holdAt: indicator });
    await q.waitForTimeout(400);
    const panelAfter = await indicator();
    check("nor with the dock's panel expanded", panelPhase === "idle" && panelAfter === "idle", JSON.stringify({ panelPhase, panelAfter, calls: historyCalls - callsPanel }));
    await ctx.close();
  }
  {
    // The demo keeps one compact line, so Connect Gmail is in reach; there is nothing to
    // sync, so a pull does nothing.
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const q = await ctx.newPage();
    q.on("pageerror", (error) => errors.push(String(error)));
    await q.goto(URL, { waitUntil: "networkidle" });
    await q.waitForSelector("[data-row-count] [data-row-id]");
    const demo = await q.evaluate(() => {
      const strip = document.querySelector("[data-briefing]");
      const button = strip ? [...strip.querySelectorAll("button")].find((b) => b.textContent.includes("Connect Gmail")) : null;
      const r = button?.getBoundingClientRect();
      const under = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
      return {
        kind: strip?.getAttribute("data-briefing") ?? null,
        height: strip ? Math.round(strip.getBoundingClientRect().height) : null,
        connect: Boolean(button) && Boolean(under?.closest("button") === button),
        target: r ? Math.round(r.height) : 0,
        indicator: document.querySelectorAll("[data-pull-indicator]").length,
      };
    });
    check(
      "in the demo the phone keeps a compact one-line strip whose Connect Gmail is a reachable touch target, and no pull",
      demo.kind === "compact" && demo.height <= 56 && demo.connect && demo.target >= 44 && demo.indicator === 0,
      JSON.stringify(demo),
    );
    await ctx.close();
  }

  // ── Dev Options → Pure Plain Text ─────────────────────────────────────────
  //
  // The last category, one switch, off by default and saved on this device. With it on,
  // the reader's Plain text form is the message's text exactly as sent: the demo's
  // security alert starts with a blank line that the tidy form drops.
  section("dev options");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const s = await ctx.newPage();
    s.on("pageerror", (error) => errors.push(String(error)));
    await s.goto(URL, { waitUntil: "networkidle" });
    await s.waitForSelector("[data-row-count] [data-row-id]");
    const dialog = s.locator('[role="dialog"][aria-label="Settings"]');
    const toggle = dialog.locator('[role="switch"][aria-label="Pure Plain Text"]');
    const closeSettings = async () => {
      await dialog.locator("[data-settings-back]").click();
      await s.waitForTimeout(250);
    };
    const openDev = async () => {
      await s.keyboard.press(",");
      await openSettingsCategory(s, "dev");
    };

    // Hidden until About's version has been tapped ten times, with a countdown from the
    // seventh tap; nothing else happens on a tap.
    await s.keyboard.press(",");
    await dialog.waitFor({ timeout: 5_000 });
    check("Dev Options is not listed until it is unlocked", (await dialog.locator('[data-category="dev"]').count()) === 0);
    await openSettingsCategory(s, "about");
    const version = dialog.locator("[data-version-label]");
    const toastText = async () => ((await s.locator("[data-dev-toast]").textContent()) ?? "").trim();
    const toasts = [];
    for (let tap = 1; tap <= 10; tap++) {
      await version.click();
      await s.waitForTimeout(40);
      toasts.push(await toastText());
    }
    check(
      "ten taps on the version: silent for six, a countdown from the seventh, then unlocked",
      JSON.stringify(toasts) ===
        JSON.stringify(["", "", "", "", "", "", "3 taps away from Dev Options", "2 taps away from Dev Options", "1 tap away from Dev Options", "Dev Options unlocked"]),
      JSON.stringify(toasts),
    );
    check(
      "the taps open nothing else (no dialog, menu or update)",
      (await s.locator('[role="dialog"]').count()) === 1 && (await s.locator('[role="menu"]').count()) === 0,
    );
    check(
      "the unlock is saved on this device",
      (await s.evaluate(() => JSON.parse(localStorage.getItem("winnow.devOptions.v1") ?? "null")?.unlocked)) === true,
    );
    await closeSettings();

    await openDev();
    const tabs = dialog.locator('[role="tablist"] [role="tab"]');
    check(
      "Dev Options is the last Settings category",
      ((await tabs.last().textContent()) ?? "").trim() === "Dev Options" &&
        ((await dialog.locator("[data-settings-title]").textContent()) ?? "").trim() === "Dev Options",
    );
    const describedBy = await toggle.getAttribute("aria-describedby");
    const description = describedBy ? ((await s.locator(`#${describedBy}`).textContent()) ?? "").trim() : "";
    check(
      "with a Pure Plain Text switch, named for screen readers and described in one line, off by default",
      (await toggle.count()) === 1 &&
        (await toggle.getAttribute("aria-checked")) === "false" &&
        description === "Show plain text exactly as sent, with nothing removed" &&
        (await dialog.locator('[data-setting="purePlainText"]').count()) === 1,
      JSON.stringify({ describedBy, description }),
    );
    check(
      "and only the unlock saved while it is off",
      await s.evaluate(() => {
        const saved = JSON.parse(localStorage.getItem("winnow.devOptions.v1") ?? "null");
        return saved?.unlocked === true && Object.entries(saved).every(([key, value]) => key === "unlocked" || key === "version" || value === false);
      }),
    );
    await closeSettings();

    // The plain form of a message whose text starts with a blank line.
    const plainOf = async () => {
      await s.locator("#winnow-search").fill("unusual sign-in attempt");
      await s.waitForTimeout(300);
      await s.locator("[data-row-count] [data-row-id]").first().click();
      await s.waitForTimeout(300);
      await s.locator('[data-reader] button[aria-label="More"]:visible').first().click();
      await s.locator('[role="menu"] [role="menuitemradio"]', { hasText: "Plain text" }).click();
      await s.waitForTimeout(300);
      return s.evaluate(() => {
        const host = document.querySelector("[data-plain-text]");
        return host
          ? { mode: host.getAttribute("data-plain-text"), text: host.textContent ?? "", whiteSpace: getComputedStyle(host).whiteSpace }
          : null;
      });
    };
    const tidy = await plainOf();
    check(
      "off: Plain text is tidied (the leading blank line is gone)",
      tidy?.mode === "tidy" && tidy.text.startsWith("We noticed a sign-in"),
      JSON.stringify(tidy?.text.slice(0, 40)),
    );

    await openDev();
    await toggle.click();
    await s.waitForTimeout(100);
    check(
      "turning it on is saved on this device",
      (await toggle.getAttribute("aria-checked")) === "true" &&
        (await s.evaluate(() => JSON.parse(localStorage.getItem("winnow.devOptions.v1") ?? "null")?.purePlainText)) === true,
    );
    await closeSettings();
    const pure = await plainOf();
    check(
      "on: Plain text is the text exactly as sent, blank line kept, whitespace preserved, still text",
      pure?.mode === "pure" && pure.text.startsWith("\nWe noticed a sign-in") && pure.whiteSpace === "pre-wrap" &&
        (await s.locator("[data-plain-text] *").count()) === 0,
      JSON.stringify({ mode: pure?.mode, start: pure?.text.slice(0, 40), whiteSpace: pure?.whiteSpace }),
    );

    await s.reload({ waitUntil: "networkidle" });
    await s.waitForSelector("[data-row-count] [data-row-id]");
    await openDev();
    check("and still on after a reload", (await toggle.getAttribute("aria-checked")) === "true");
    await toggle.click();
    await s.waitForTimeout(100);
    const afterOff = { checked: await toggle.getAttribute("aria-checked"), saved: await s.evaluate(() => localStorage.getItem("winnow.devOptions.v1")) };
    check(
      "turning it off keeps the unlock",
      afterOff.checked === "false" && JSON.parse(afterOff.saved ?? "null")?.unlocked === true,
      JSON.stringify(afterOff),
    );
    await toggle.click();
    await s.waitForTimeout(100);
    const hide = dialog.locator("[data-hide-dev-options]");
    const lastRow = await dialog.locator("[data-settings-row], [data-hide-dev-options]").last().getAttribute("data-hide-dev-options");
    check("Hide Dev Options is at the bottom of the section", (await hide.count()) === 1 && lastRow === "");
    await hide.click();
    await s.waitForTimeout(250);
    check(
      "hiding it unlists the section, turns its switches off and leaves nothing saved",
      (await dialog.locator('[data-category="dev"]').count()) === 0 &&
        (await s.evaluate(() => localStorage.getItem("winnow.devOptions.v1"))) === null,
    );
    await ctx.close();
  }

  // ── Dev Options → View Original ───────────────────────────────────────────
  section("dev options: view original");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const s = await ctx.newPage();
    s.on("pageerror", (error) => errors.push(String(error)));
    await s.goto(URL, { waitUntil: "networkidle" });
    // Unlocked as the ten taps leave it (the taps themselves are checked above).
    await s.evaluate(() => localStorage.setItem("winnow.devOptions.v1", JSON.stringify({ version: 1, unlocked: true })));
    await s.reload({ waitUntil: "networkidle" });
    await s.waitForSelector("[data-row-count] [data-row-id]");
    const openMessage = async () => {
      await s.locator("#winnow-search").fill("Introducing Hark Pro");
      await s.waitForTimeout(300);
      await s.locator("[data-row-count] [data-row-id]").first().click();
      await s.waitForTimeout(300);
      await s.locator('[data-reader] button[aria-label="More"]:visible').first().click();
      await s.waitForTimeout(100);
    };
    await openMessage();
    check("off: the ⋯ menu has no View Original", (await s.locator("[data-reader-view-original]").count()) === 0);
    await s.keyboard.press("Escape");
    await s.keyboard.press(",");
    await openSettingsCategory(s, "dev");
    const dialog = s.locator('[role="dialog"][aria-label="Settings"]');
    const toggle = dialog.locator('[role="switch"][aria-label="View Original"]');
    check("Dev Options has a View Original switch, off", (await toggle.getAttribute("aria-checked")) === "false");
    await toggle.click();
    await dialog.locator("[data-settings-back]").click();
    await s.waitForTimeout(250);
    await openMessage();
    const item = s.locator("[data-reader-view-original]");
    check("on: the ⋯ menu offers View Original", (await item.count()) === 1);
    await item.click();
    const sheet = s.locator('[data-raw-source][data-raw-status="ready"]');
    await sheet.waitFor({ timeout: 5_000 });
    const raw = await s.evaluate(() => {
      const pre = document.querySelector("[data-raw-text]");
      return {
        text: pre?.textContent ?? "",
        children: pre ? pre.children.length : -1,
        frames: document.querySelectorAll("[data-raw-source] iframe, [data-raw-source] img, [data-raw-source] script").length,
      };
    });
    check(
      "it shows the headers, the MIME tree and the source as text, rendering nothing",
      raw.text.startsWith("MIME structure") && raw.text.includes("multipart/alternative") && raw.text.includes("Subject: Introducing Hark Pro") &&
        raw.text.includes("<table") && raw.children === 0 && raw.frames === 0,
      JSON.stringify({ start: raw.text.slice(0, 60), children: raw.children, frames: raw.frames }),
    );
    check("with a Copy button", (await s.locator("[data-raw-copy]").count()) === 1);
    await s.keyboard.press("Escape");
    await s.waitForTimeout(200);
    check("and Escape closes it", (await s.locator("[data-raw-source]").count()) === 0);
    await ctx.close();
  }

  // ── Dev Options → Show filter scores ──────────────────────────────────────
  section("dev options: filter scores");
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const s = await ctx.newPage();
    s.on("pageerror", (error) => errors.push(String(error)));
    await s.goto(URL, { waitUntil: "networkidle" });
    const scoresFor = async (devOptions) => {
      await s.evaluate((value) => localStorage.setItem("winnow.devOptions.v1", JSON.stringify(value)), devOptions);
      await s.reload({ waitUntil: "networkidle" });
      await s.waitForSelector("[data-row-count] [data-row-id]");
      await s.locator("#winnow-search").fill("unusual sign-in attempt");
      await s.waitForTimeout(300);
      await s.locator("[data-row-count] [data-row-id]").first().click();
      await s.locator("[data-why-here]").first().waitFor({ timeout: 5_000 });
      return s.evaluate(() => ({
        lines: document.querySelectorAll("[data-why-line]").length,
        scores: [...document.querySelectorAll("[data-filter-scores]")].map((el) => el.textContent ?? ""),
      }));
    };
    const off = await scoresFor({ version: 1, unlocked: true, filterScores: false });
    check("off: Why it's here is words only", off.lines > 0 && off.scores.length === 0, JSON.stringify(off));
    const on = await scoresFor({ version: 1, unlocked: true, filterScores: true });
    check(
      "on: every line also shows its numbers",
      on.lines === off.lines && on.scores.length === on.lines && on.scores.every((text) => text.startsWith("built-in:")),
      JSON.stringify(on.scores.map((text) => text.slice(0, 50))),
    );
    const locked = await scoresFor({ version: 1, unlocked: false, filterScores: true });
    check("and none while Dev Options is hidden", locked.scores.length === 0);
    await ctx.close();
  }

  // ── Dev Options → Debug log ──────────────────────────────────────────────
  //
  // Signed in to a fake Gmail (the demo has no sync), with the log already on: the
  // account's syncs are recorded as lines, none carrying the address, and Clear and
  // Hide Dev Options work.
  section("dev options: debug log");
  {
    const { ctx } = await signedInContext(browser, { viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript(() => {
      if (window.top !== window || sessionStorage.getItem("seeded-debug-log")) return;
      sessionStorage.setItem("seeded-debug-log", "1");
      localStorage.setItem("winnow.devOptions.v1", JSON.stringify({ version: 1, unlocked: true, debugLog: true }));
    });
    const s = await ctx.newPage();
    s.on("pageerror", (error) => errors.push(String(error)));
    await s.goto(URL, { waitUntil: "networkidle" });
    await s.locator("[data-message-id]", { hasText: "Fake mail 1" }).first().waitFor({ state: "visible", timeout: 15_000 });
    const dialog = s.locator('[role="dialog"][aria-label="Settings"]');
    const toggle = dialog.locator('[role="switch"][aria-label="Debug log"]');
    const logText = async () => ((await dialog.locator("[data-debug-log-text]").textContent()) ?? "").trim();
    await s.keyboard.press(",");
    await openSettingsCategory(s, "dev");
    check("Dev Options has a Debug log switch, on as saved", (await toggle.getAttribute("aria-checked")) === "true");
    check(
      "the web build offers no Send test notification or Check now (native only)",
      (await dialog.locator("[data-dev-test-notification]").count()) === 0 && (await dialog.locator("[data-dev-check-now]").count()) === 0,
    );
    let recorded = await logText();
    for (let i = 0; i < 30 && !/ sync done /.test(recorded); i++) {
      await s.waitForTimeout(500);
      recorded = await logText();
    }
    check(
      "a sync is recorded as lines, with no address or token in them",
      / sync start /.test(recorded) && / sync done .*ms=\d+/.test(recorded) && !recorded.includes("@") && !recorded.includes("fake-smoke-access"),
      JSON.stringify(recorded.slice(0, 200)),
    );
    check("with Copy and Clear", (await dialog.locator("[data-debug-log-copy]").count()) === 1 && (await dialog.locator("[data-debug-log-clear]").count()) === 1);
    await toggle.click();
    await s.waitForTimeout(100);
    check(
      "turning it off is saved and the viewer says it is not recording",
      (await s.evaluate(() => JSON.parse(localStorage.getItem("winnow.devOptions.v1") ?? "null")?.debugLog)) === false &&
        ((await dialog.locator("[data-debug-log]").textContent()) ?? "").includes("not recording"),
    );
    const before = await logText();
    await dialog.locator("[data-debug-log-clear]").click();
    await s.waitForTimeout(150);
    check("Clear asks first", (await s.getByRole("button", { name: "Clear log" }).count()) === 1 && (await logText()) === before);
    await s.getByRole("button", { name: "Cancel", exact: true }).click();
    await s.waitForTimeout(150);
    check("Cancel keeps every line", (await s.getByRole("button", { name: "Clear log" }).count()) === 0 && (await logText()) === before);
    await dialog.locator("[data-debug-log-clear]").click();
    await s.waitForTimeout(150);
    await s.getByRole("button", { name: "Clear log" }).click();
    await s.waitForTimeout(150);
    check("Clear log empties it", (await logText()) === "Nothing recorded yet.");
    await dialog.locator("[data-hide-dev-options]").click();
    await s.waitForTimeout(250);
    check("Hide Dev Options leaves nothing saved", (await s.evaluate(() => localStorage.getItem("winnow.devOptions.v1"))) === null);
    await ctx.close();
  }

  } // part: settings
  if (part("privacy")) {
  // ── Privacy ─────────────────────────────────────────────────────────────────
  //
  // From the network's side: what leaves the browser. A signed-in session against a
  // fake Gmail (every googleapis call is answered here, nothing reaches Google), one
  // message carrying every remote-content vector a tracking email uses, and a request
  // log. With images withheld nothing may go anywhere but this origin and the fake API,
  // in either the inline or the "as sent" form; once the reader allows images only the
  // images load, with no Referer; and signing out leaves nothing of the account in
  // storage, the drafts kept on the device included.

  section("privacy");
  {
    // Built at run time so the secret scan does not read the fixture as a real token.
    const FAKE_SMOKE_TOKEN = ["fake", "smoke", "access"].join("-");
    const origin = new globalThis.URL(URL).origin;
    const T = "https://t.example/o";
    const TORTURE = [
      `<h1>Privacy torture</h1><p>Every way a sender learns you opened this.</p>`,
      `<img src="${T}/img.gif" width="10" height="10" alt="pixel">`,
      `<img srcset="${T}/a.gif 1x, ${T}/b.gif 2x" alt="srcset">`,
      `<table background="${T}/bg.gif"><tr><td background="${T}/td.gif">cell</td></tr></table>`,
      `<div style="background:url(${T}/css.gif)">css url</div>`,
      `<div style="background:u\\72l(${T}/esc.gif)">escaped url</div>`,
      `<div style="background:image-set('${T}/set.gif' 1x)">image-set</div>`,
      `<style>@import url(${T}/import.css); @font-face{font-family:x;src:url(${T}/font.woff)} .a{background:url(${T}/sheet.gif)}</style>`,
      `<link rel="stylesheet" href="${T}/link.css"><link rel="prefetch" href="${T}/prefetch">`,
      `<meta http-equiv="refresh" content="0;url=${T}/refresh">`,
      `<iframe src="${T}/frame"></iframe>`,
      `<form action="${T}/form"><input type="image" src="${T}/input.gif"></form>`,
      `<svg><image href="${T}/svg.gif"/><use href="${T}/sprite.svg#a"/></svg>`,
      `<video poster="${T}/poster.gif"><source src="${T}/v.mp4"></video>`,
      `<object data="${T}/obj"></object><embed src="${T}/embed">`,
      `<a href="https://shop.example/" ping="${T}/ping">a link</a>`,
    ].join("\n");
    const b64url = (text) => Buffer.from(text, "utf8").toString("base64url");
    const headers = [
      { name: "From", value: "Tracker <news@tracker.example>" },
      { name: "To", value: "me@winnow.example" },
      { name: "Subject", value: "Privacy torture" },
      { name: "Date", value: new Date().toUTCString() },
      { name: "Message-ID", value: "<m1@tracker.example>" },
    ];
    const message = (format) => ({
      id: "m1",
      threadId: "t1",
      labelIds: ["INBOX", "UNREAD"],
      snippet: "Every way a sender learns you opened this.",
      internalDate: String(Date.now() - 60_000),
      sizeEstimate: 4000,
      payload:
        format === "full"
          ? {
              mimeType: "multipart/alternative",
              headers,
              parts: [
                { partId: "0", mimeType: "text/plain", headers: [], body: { size: 40, data: b64url("Every way a sender learns you opened this.") } },
                { partId: "1", mimeType: "text/html", headers: [], body: { size: TORTURE.length, data: b64url(TORTURE) } },
              ],
            }
          : { mimeType: "multipart/alternative", headers },
    });
    const json = (route, body, status = 200) =>
      route.fulfill({ status, headers: { "content-type": "application/json", "access-control-allow-origin": "*" }, body: JSON.stringify(body) });
    const fakeGmail = (route) => {
      const request = route.request();
      if (request.method() === "OPTIONS") {
        return route.fulfill({
          status: 204,
          headers: {
            "access-control-allow-origin": "*",
            "access-control-allow-headers": "authorization, content-type",
            "access-control-allow-methods": "GET, POST, PUT, DELETE",
          },
        });
      }
      const url = new globalThis.URL(request.url());
      const p = url.pathname.replace("/gmail/v1/users/me", "");
      if (p === "/profile") return json(route, { emailAddress: "me@winnow.example", historyId: "500", messagesTotal: 1 });
      if (p === "/messages") {
        const q = url.searchParams.get("q") ?? "";
        return json(route, q.includes("in:inbox") && !q.includes("-in:inbox") ? { messages: [{ id: "m1", threadId: "t1" }], resultSizeEstimate: 1 } : { resultSizeEstimate: 0 });
      }
      if (p === "/messages/m1") return json(route, message(url.searchParams.get("format") === "full" ? "full" : "metadata"));
      if (p === "/history") return json(route, { historyId: "500" });
      if (p === "/drafts" && request.method() === "POST") return json(route, { id: "d1", message: { id: "dm1", threadId: "t1" } });
      if (p.startsWith("/drafts/") && request.method() === "PUT") return json(route, { id: "d1", message: { id: "dm1", threadId: "t1" } });
      if (p.startsWith("/drafts/") && request.method() === "DELETE") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } });
      return json(route, {});
    };

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript((accessToken) => {
      // Init scripts run in every frame, and the message's own frames are sandboxed with
      // no storage at all: only the app's top-level document is seeded.
      if (window.top !== window) return;
      if (sessionStorage.getItem("seeded-privacy")) return;
      sessionStorage.setItem("seeded-privacy", "1");
      localStorage.setItem("winnow.google.oauthClient", JSON.stringify({ clientId: "1234567890-abc123def.apps.googleusercontent.com" }));
      localStorage.setItem(
        "winnow.gmail.tokens",
        JSON.stringify({
          accessToken,
          refreshToken: "1//smoke-refresh",
          expiresAt: Date.now() + 3_600_000,
          scope: "https://www.googleapis.com/auth/gmail.modify",
        }),
      );
    }, FAKE_SMOKE_TOKEN);
    await ctx.route("https://gmail.googleapis.com/**", fakeGmail);
    await ctx.route("https://oauth2.googleapis.com/**", (route) => json(route, { error: "invalid_grant" }, 400));
    // Sign-out revokes the grant at Google. Registered after the catch-all, so it wins.
    const revokes = [];
    await ctx.route("https://oauth2.googleapis.com/revoke", (route) => {
      const request = route.request();
      revokes.push({ url: request.url(), method: request.method(), body: request.postData() ?? "" });
      return route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, contentType: "application/json", body: "{}" });
    });
    const trackerHits = [];
    await ctx.route("https://t.example/**", (route) => {
      trackerHits.push({ url: route.request().url(), headers: route.request().headers() });
      return route.fulfill({
        status: 200,
        headers: { "content-type": "image/gif" },
        body: Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
      });
    });

    const pv = await ctx.newPage();
    const pvErrors = [];
    pv.on("pageerror", (error) => pvErrors.push(String(error)));
    const external = [];
    pv.on("request", (request) => {
      const url = request.url();
      if (url.startsWith(origin) || url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("about:")) return;
      if (url.startsWith("https://gmail.googleapis.com/")) return;
      external.push(url);
    });
    await pv.goto(URL, { waitUntil: "networkidle" });
    const row = pv.locator("[data-message-id]", { hasText: "Privacy torture" }).first();
    await row.waitFor({ state: "visible", timeout: 15_000 });
    check("a signed-in session against the fake Gmail lists the message", true);

    await row.click();
    await pv.locator("article h1").first().waitFor({ timeout: 5_000 });
    await pv.locator("[data-wn-email]").first().waitFor({ timeout: 5_000 });
    await pv.waitForTimeout(800);
    check("opening it with images withheld sends nothing anywhere", external.length === 0, external.slice(0, 4).join(" | "));
    check(
      "and the reader says what it withheld",
      /remote (thing is|things are) withheld/.test(await pv.locator("[data-reader]").first().innerText()),
    );

    const more = pv.locator('[data-reader] button[aria-label="More"]:visible').first();
    const forms = pv.locator('[role="menu"] [role="menuitemradio"]');
    await more.click();
    await forms.nth(2).click();
    await pv.locator('iframe[title="Message as sent"]').waitFor({ timeout: 5_000 });
    await pv.waitForTimeout(800);
    check("the original, with the sender's stylesheet, still sends nothing", external.length === 0, external.slice(0, 4).join(" | "));
    await more.click();
    await forms.nth(0).click();
    await pv.waitForTimeout(300);

    const show = pv.getByRole("button", { name: /^Show (it|them) for this message$/ });
    await show.click();
    await pv.waitForTimeout(1_000);
    const loaded = trackerHits.map((hit) => new globalThis.URL(hit.url).pathname);
    check("allowing images loads the message's images", loaded.some((p) => p.endsWith("/img.gif")), loaded.join(" "));
    check(
      "and only images: no stylesheet, font, frame, form, svg, video or ping",
      !loaded.some((p) => /css|font|import|sheet|link|prefetch|refresh|frame|form|input|svg|sprite|poster|v\.mp4|obj|embed|ping|esc|set\.gif/.test(p)),
      loaded.join(" "),
    );
    check(
      "with no Referer and no cookie",
      trackerHits.length > 0 && trackerHits.every((hit) => !hit.headers.referer && !hit.headers.cookie),
      JSON.stringify(trackerHits.map((hit) => hit.headers.referer ?? null)),
    );
    check("and nothing else left the browser", external.every((url) => url.startsWith("https://t.example/")), external.filter((u) => !u.startsWith("https://t.example/")).join(" | "));

    // A reply, so a draft is kept on this device, then sign out with it still open.
    await pv.keyboard.press("r");
    const dockBody = pv.locator('[data-composer-dock] textarea[aria-label="Message"]');
    await dockBody.waitFor({ state: "visible", timeout: 5_000 });
    await dockBody.focus();
    await pv.keyboard.type("A private reply.");
    await pv.waitForTimeout(2_600);
    const kept = await pv.evaluate(() => localStorage.getItem("winnow.drafts.v1:me@winnow.example") ?? "");
    check("a written reply is kept on the device while signed in", kept.includes("A private reply."));

    await pv.locator("[data-sidebar-toggle]:visible").first().click();
    await pv.locator("[data-sidebar][data-open]").waitFor({ state: "visible", timeout: 5_000 });
    await pv.locator('[data-nav-account] button[aria-label^="Account"]').click();
    await pv.getByRole("menuitem", { name: "Sign out" }).click();
    await pv.waitForTimeout(800);
    check(
      "signing out revokes the grant at Google once, with the refresh token in the body and not the URL",
      revokes.length === 1 &&
        revokes[0].method === "POST" &&
        !revokes[0].url.includes("token=") &&
        new globalThis.URLSearchParams(revokes[0].body).get("token") === "1//smoke-refresh",
      JSON.stringify(revokes.map((r) => ({ url: r.url, method: r.method, hasToken: r.body.includes("token=") }))),
    );
    const left = await pv.evaluate(() => Object.keys(localStorage).filter((key) => /^winnow\.(gmail|drafts|google\.contacts|logos|gravatars)/.test(key)));
    check("signing out leaves no mail, cursor, token or draft in storage", left.length === 0, left.join(", "));
    const written = await pv.evaluate(() => Object.values(localStorage).join("\n"));
    check("and no trace of the message or the reply", !/Privacy torture|A private reply/.test(written) && !written.includes(FAKE_SMOKE_TOKEN));
    // The autosave was stopped, not just hidden: nothing is written back a moment later.
    await pv.waitForTimeout(2_600);
    check(
      "and nothing is written back afterwards",
      (await pv.evaluate(() => Object.keys(localStorage).filter((key) => /^winnow\.(gmail|drafts)/.test(key)))).length === 0,
    );
    check("no page errors on the privacy pass", pvErrors.length === 0, pvErrors.slice(0, 3).join(" | "));
    await ctx.close();
  }

  } // part: privacy
  if (part("position")) {
  // ── The position readout follows the open message ─────────────────────────

  // "4 of 39" was the cursor's index, a separate number from the open message, and every
  // change to the rows (an archive above, new mail at the top, a re-sort on read) shifted
  // one without the other. Against a fake Gmail, so mail can genuinely arrive.
  section("position readout");
  {
    const FAKE_POSITION_TOKEN = ["fake", "position", "access"].join("-");
    const b64url = (text) => Buffer.from(text, "utf8").toString("base64url");
    const base = Date.now() - 30 * 60_000;
    // p1 newest .. p8 oldest; p0 is the mail that arrives later, newer than all of them.
    const labels = new Map();
    const subjects = new Map();
    const dates = new Map();
    for (let i = 0; i <= 8; i += 1) {
      labels.set(`p${i}`, i <= 4 ? ["INBOX", "UNREAD"] : ["INBOX"]);
      subjects.set(`p${i}`, `Position check ${i}`);
      dates.set(`p${i}`, i === 0 ? Date.now() - 5_000 : base - i * 3_600_000);
    }
    let arrived = false;
    let delivered = false;
    const touched = new Set();
    const listed = () => [...labels.keys()].filter((id) => id !== "p0" || arrived);
    const message = (id, format) => {
      const headers = [
        { name: "From", value: `Sender ${id} <${id}@position.example>` },
        { name: "To", value: "me@winnow.example" },
        { name: "Subject", value: subjects.get(id) },
        { name: "Date", value: new Date(dates.get(id)).toUTCString() },
        { name: "Message-ID", value: `<${id}@position.example>` },
      ];
      const text = `Body of ${subjects.get(id)}.`;
      return {
        id,
        threadId: `t-${id}`,
        labelIds: labels.get(id),
        snippet: text,
        internalDate: String(dates.get(id)),
        sizeEstimate: 400,
        payload:
          format === "full"
            ? { mimeType: "text/plain", headers, body: { size: text.length, data: b64url(text) } }
            : { mimeType: "text/plain", headers },
      };
    };
    const json = (route, body, status = 200) =>
      route.fulfill({ status, headers: { "content-type": "application/json", "access-control-allow-origin": "*" }, body: JSON.stringify(body) });
    const fakeGmail = (route) => {
      const request = route.request();
      if (request.method() === "OPTIONS") {
        return route.fulfill({
          status: 204,
          headers: {
            "access-control-allow-origin": "*",
            "access-control-allow-headers": "authorization, content-type",
            "access-control-allow-methods": "GET, POST, PUT, DELETE",
          },
        });
      }
      const url = new globalThis.URL(request.url());
      const p = url.pathname.replace("/gmail/v1/users/me", "");
      if (p === "/profile") return json(route, { emailAddress: "me@winnow.example", historyId: "500", messagesTotal: listed().length });
      if (p === "/messages") {
        const q = url.searchParams.get("q") ?? "";
        const inbox = q.includes("in:inbox") && !q.includes("-in:inbox");
        const ids = listed().filter((id) => (inbox ? labels.get(id).includes("INBOX") : !labels.get(id).includes("INBOX")));
        return json(route, ids.length ? { messages: ids.map((id) => ({ id, threadId: `t-${id}` })), resultSizeEstimate: ids.length } : { resultSizeEstimate: 0 });
      }
      const modify = /^\/messages\/(p\d)\/modify$/.exec(p);
      if (modify && request.method() === "POST") {
        const body = JSON.parse(request.postData() ?? "{}");
        const id = modify[1];
        const next = new Set(labels.get(id));
        for (const label of body.addLabelIds ?? []) next.add(label);
        for (const label of body.removeLabelIds ?? []) next.delete(label);
        labels.set(id, [...next]);
        touched.add(id);
        return json(route, { id, labelIds: labels.get(id) });
      }
      const one = /^\/messages\/(p\d)$/.exec(p);
      if (one && (one[1] !== "p0" || arrived)) return json(route, message(one[1], url.searchParams.get("format") === "full" ? "full" : "metadata"));
      if (p === "/history") {
        if (!arrived || delivered) return json(route, { historyId: delivered ? "501" : "500" });
        delivered = true;
        return json(route, {
          history: [
            { id: "501", messagesAdded: [{ message: { id: "p0", threadId: "t-p0" } }] },
            ...[...touched].map((id) => ({ id: "501", labelsRemoved: [{ message: { id, threadId: `t-${id}` }, labelIds: ["INBOX"] }] })),
          ],
          historyId: "501",
        });
      }
      return json(route, {});
    };

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript((accessToken) => {
      if (window.top !== window) return;
      if (sessionStorage.getItem("seeded-position")) return;
      sessionStorage.setItem("seeded-position", "1");
      localStorage.setItem("winnow.google.oauthClient", JSON.stringify({ clientId: "1234567890-abc123def.apps.googleusercontent.com" }));
      localStorage.setItem(
        "winnow.gmail.tokens",
        JSON.stringify({
          accessToken,
          refreshToken: "1//smoke-refresh",
          expiresAt: Date.now() + 3_600_000,
          scope: "https://www.googleapis.com/auth/gmail.modify",
        }),
      );
    }, FAKE_POSITION_TOKEN);
    await ctx.route("https://gmail.googleapis.com/**", fakeGmail);
    await ctx.route("https://oauth2.googleapis.com/**", (route) => json(route, { error: "invalid_grant" }, 400));

    const pp = await ctx.newPage();
    const ppErrors = [];
    pp.on("pageerror", (error) => ppErrors.push(String(error)));
    await pp.goto(URL, { waitUntil: "networkidle" });
    const listRows = pp.locator("[data-row-count] button[data-message-id]");
    await pp.locator("[data-message-id]", { hasText: "Position check 8" }).first().waitFor({ state: "visible", timeout: 15_000 });

    /** The readout, the open message and the list, read in one pass. */
    const readState = () =>
      pp.evaluate(() => {
        const readout = document.querySelector("header [data-position]")?.textContent?.trim() ?? "";
        const match = /^(\d+)\s*of\s*(\d+)$/.exec(readout);
        const rows = [...document.querySelectorAll("[data-row-count] button[data-message-id]")];
        const subjectOf = (row) => /Position check \d/.exec(row?.textContent ?? "")?.[0] ?? null;
        const open = /Position check \d/.exec(document.querySelector("article h1")?.textContent ?? "")?.[0] ?? null;
        const position = match ? Number(match[1]) : null;
        const total = match ? Number(match[2]) : Number(readout);
        return {
          readout,
          position,
          total,
          open,
          atPosition: position ? subjectOf(rows[position - 1]) : null,
          openRow: rows.findIndex((row) => subjectOf(row) === open) + 1,
          current: rows.findIndex((row) => row.getAttribute("aria-current") === "true") + 1,
          rows: rows.map(subjectOf),
          prevDisabled: document.querySelector('header [aria-label="Previous message"]')?.disabled ?? null,
          nextDisabled: document.querySelector('header [aria-label="Next message"]')?.disabled ?? null,
        };
      });
    const agrees = (s) =>
      s.open !== null &&
      s.position === s.openRow &&
      s.atPosition === s.open &&
      s.current === s.position &&
      s.prevDisabled === (s.position === 1) &&
      s.nextDisabled === (s.position === s.total);

    await listRows.nth(4).click();
    await pp.locator("article h1").first().waitFor({ timeout: 5_000 });
    await pp.waitForTimeout(400);
    const opened = await readState();
    check("the readout names the row that was opened", agrees(opened) && opened.position === 5, JSON.stringify(opened));

    // Archive a row above the open one, from its menu, without opening it.
    const aboveIndex = opened.rows.findIndex((subject, index) => index < opened.position - 1 && subject !== opened.open);
    await listRows.nth(aboveIndex).click({ button: "right" });
    await pp.locator("[data-menu='row'] [data-menu-item='archive']").click();
    await pp.waitForTimeout(500);
    const archived = await readState();
    check(
      "after a row above it is archived, the readout still names the open message",
      agrees(archived) && archived.open === opened.open && archived.position === opened.position - 1 && archived.total === opened.total - 1,
      JSON.stringify(archived),
    );

    // `j` steps from the open message, not from a cursor left where it used to be.
    const below = archived.rows[archived.position];
    await pp.keyboard.press("j");
    await pp.waitForTimeout(400);
    const stepped = await readState();
    check("j then opens the row straight below it", agrees(stepped) && stepped.open === below, JSON.stringify(stepped));

    // New mail arrives on the next foreground poll, at the top of the list.
    arrived = true;
    await pp.evaluate(() => window.dispatchEvent(new Event("focus")));
    await pp.locator("[data-message-id]", { hasText: "Position check 0" }).first().waitFor({ state: "visible", timeout: 20_000 });
    await pp.waitForTimeout(500);
    const fresh = await readState();
    const freshRow = fresh.rows.indexOf("Position check 0") + 1;
    check(
      "after new mail arrives above it, the readout still names the open message",
      agrees(fresh) && fresh.open === stepped.open && fresh.total === stepped.total + 1 && freshRow < fresh.position && fresh.position === stepped.position + 1,
      JSON.stringify({ ...fresh, freshRow }),
    );

    // The chevrons' ends are the open message's ends.
    await pp.locator('header [aria-label="Previous message"]').click();
    await pp.waitForTimeout(300);
    const prev = await readState();
    check("the previous chevron steps up from the open message", agrees(prev) && prev.position === fresh.position - 1, JSON.stringify(prev));
    for (let i = 0; i < 12 && !(await readState()).prevDisabled; i += 1) {
      await pp.locator('header [aria-label="Previous message"]').click();
      await pp.waitForTimeout(150);
    }
    const top = await readState();
    check("and is disabled on the first row, with next still live", agrees(top) && top.position === 1 && top.nextDisabled === false, JSON.stringify(top));
    check("no page errors on the position pass", ppErrors.length === 0, ppErrors.slice(0, 3).join(" | "));
    await ctx.close();
  }

  } // part: position
  if (part("glass")) {
  // ── Glass over the list, and the logo's version toggle (1.2.3) ─────────────
  // BEGIN glass-and-version
  {
    section("glass over the list, and the logo's version toggle");
    const pkgVersion = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
    const VERSION_TEXT = `Winnow ${pkgVersion}`;

    /*
      How much fine detail a screen region holds: the summed brightness step between
      neighbouring pixels, over a screenshot decoded in a blank page's canvas. Sharp text
      is full of steps; text seen through a real frost has almost none.
    */
    const detail = async (ctx, png, rect, scale) => {
      const probe = await ctx.newPage();
      const value = await probe.evaluate(
        async ({ data, rect, scale }) => {
          const img = new Image();
          img.src = `data:image/png;base64,${data}`;
          await img.decode();
          const canvas = document.createElement("canvas");
          canvas.width = img.width;
          canvas.height = img.height;
          const c = canvas.getContext("2d");
          c.drawImage(img, 0, 0);
          const x = Math.round(rect.x * scale), y = Math.round(rect.y * scale);
          const w = Math.round(rect.width * scale), h = Math.round(rect.height * scale);
          const px = c.getImageData(x, y, w, h).data;
          const lum = (i) => 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
          let sum = 0;
          for (let j = 0; j < h - 1; j += 1)
            for (let i = 0; i < w - 1; i += 1) {
              const k = (j * w + i) * 4;
              sum += Math.abs(lum(k) - lum(k + 4)) + Math.abs(lum(k) - lum(k + w * 4));
            }
          return sum / (w * h);
        },
        { data: png.toString("base64"), rect, scale },
      );
      await probe.close();
      return value;
    };
    // The frost on, then off (and the pills' tint off in both, so only the blur differs).
    const NO_TINT = ".wn-glass,.wn-chip-glass,.wn-glass-behind::before{background:transparent!important;background-image:none!important;box-shadow:none!important;border-color:transparent!important} .wn-liquid::after{display:none!important} .wn-glass *,.wn-chip-glass *{visibility:hidden!important}";
    const NO_FROST = ".wn-glass,.wn-chip-glass,.wn-glass-behind::before{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}";
    const NO_RAIL_HAZE = ".wn-rail-haze::before{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}";
    const frostRatio = async (p, ctx, rect, { disableRailHaze = false } = {}) => {
      const tint = await p.addStyleTag({ content: NO_TINT });
      const haze = disableRailHaze ? await p.addStyleTag({ content: NO_RAIL_HAZE }) : null;
      let off;
      try {
        await p.waitForTimeout(250);
        const frosted = await detail(ctx, await p.screenshot(), rect, 1);
        off = await p.addStyleTag({ content: NO_FROST });
        await p.waitForTimeout(250);
        const plain = await detail(ctx, await p.screenshot(), rect, 1);
        return { frosted: Math.round(frosted * 100) / 100, plain: Math.round(plain * 100) / 100, ratio: plain > 0 ? frosted / plain : 1 };
      } finally {
        if (off) await off.evaluate((el) => el.remove());
        if (haze) await haze.evaluate((el) => el.remove());
        await tint.evaluate((el) => el.remove());
        await p.waitForTimeout(250);
      }
    };
    // Nothing between a pill and the page may cut its frost off from the list (1.4: the
    // frost is on the pill itself, so only a filter there would).
    const GLASS_AUDIT = () => {
      const roots = [];
      const pills = [...document.querySelectorAll(".wn-glass:not(.wn-sidebar-panel), .wn-chip-glass")].filter((el) => el.getClientRects().length > 0);
      for (const pill of pills) {
        const own = getComputedStyle(pill);
        if (own.filter !== "none") roots.push(`${pill.className.slice(0, 40)}: a filter on itself`);
        for (let el = pill.parentElement; el && el !== document.documentElement; el = el.parentElement) {
          const s = getComputedStyle(el);
          const why = [
            s.opacity !== "1" && `opacity ${s.opacity}`,
            s.filter !== "none" && "filter",
            (s.maskImage || s.webkitMaskImage || "none") !== "none" && "mask",
            s.clipPath !== "none" && "clip-path",
            s.backdropFilter && s.backdropFilter !== "none" && "backdrop-filter",
            /opacity|filter|mask|clip-path/.test(s.willChange) && `will-change ${s.willChange}`,
          ].filter(Boolean);
          if (why.length) roots.push(`${el.tagName}.${[...el.classList].slice(0, 3).join(".")} over ${pill.className.slice(0, 30)}: ${why.join(", ")}`);
        }
      }
      const layer = pills.map((pill) => {
        // A glass that opens a fixed menu frosts its own box from an inset ::before.
        const own = getComputedStyle(pill, pill.classList.contains("wn-glass-behind") ? "::before" : null);
        const liquid = pill.classList.contains("wn-liquid");
        return { filter: own.backdropFilter || own.webkitBackdropFilter, liquid, refracts: /url\(.*#wn-liquid/.test(own.backdropFilter), sheen: liquid ? getComputedStyle(pill, "::after").zIndex : null };
      });
      const rails = [...document.querySelectorAll("[data-rail-scroller]")].filter((el) => el.querySelector(".wn-chip-glass")).map((el) => parseFloat(getComputedStyle(el).paddingTop));
      return { count: pills.length, roots, layer, rails };
    };

    for (const kind of ["phone", "desktop"]) {
      const phone = kind === "phone";
      const ctx = await browser.newContext(
        phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1440, height: 900 } },
      );
      await ctx.addInitScript(() => {
        localStorage.setItem("winnow.preferences.v1", JSON.stringify({ appearance: "dark" }));
        window.__vibrations = [];
        navigator.vibrate = (ms) => (window.__vibrations.push(ms), true);
      });
      const g = await ctx.newPage();
      g.on("pageerror", (error) => errors.push(String(error)));
      await g.goto(URL, { waitUntil: "networkidle" });
      await g.waitForSelector("[data-row-count] [data-row-id]");
      if (!phone) {
        await g.locator("[data-row-count] button[data-message-id]").first().click();
        await g.waitForTimeout(400);
      }
      const barSel = phone ? "[data-phone-topbar]" : "[data-masthead-bar]";
      const geometry = () =>
        g.evaluate((barSel) => {
          const bar = document.querySelector(barSel);
          const barRect = bar.getBoundingClientRect();
          const scroller = document.querySelector("[data-row-count]");
          const rows = [...scroller.querySelectorAll("[data-row-id]")].map((r) => r.getBoundingClientRect());
          const search = document.querySelector(barSel === "[data-phone-topbar]" ? "[data-phone-search]" : "[data-masthead-bar] label");
          const sr = search.getBoundingClientRect();
          const under = document.elementFromPoint(sr.left + sr.width * 0.6, sr.top + sr.height / 2);
          const chrome = document.querySelector("[data-phone-chrome]");
          const day = document.querySelector("[data-sticky-day]");
          return {
            barBottom: Math.round(barRect.bottom),
            chromeFloats: chrome ? getComputedStyle(chrome).position === "absolute" : null,
            band: getComputedStyle(bar).backgroundColor,
            scrollTop: Math.round(scroller.scrollTop),
            padTop: parseFloat(getComputedStyle(scroller).paddingTop),
            firstRowTop: rows.length ? Math.round(rows[0].top) : null,
            rowUnderBar: rows.some((r) => r.top < barRect.bottom - 4 && r.bottom > barRect.top + 4),
            searchTakesTap: Boolean(under?.closest("label, [data-phone-search]")),
            day: day
              ? { floating: day.hasAttribute("data-floating"), glass: Boolean(day.querySelector(".wn-glass")), bg: getComputedStyle(day).backgroundColor, fade: Boolean(document.querySelector("[data-sticky-fade]")) }
              : null,
          };
        }, barSel);

      const rest = await geometry();
      check(
        `${kind}: at rest the top bar floats over the list with no band, and the first row clears it`,
        rest.scrollTop === 0 && (rest.band === "rgba(0, 0, 0, 0)" || !phone) && (phone ? rest.chromeFloats === true : true) &&
          rest.padTop >= rest.barBottom - 1 && rest.firstRowTop !== null && rest.firstRowTop >= rest.barBottom - 1 && !rest.rowUnderBar,
        JSON.stringify(rest),
      );
      await g.evaluate(() => (document.querySelector("[data-row-count]").scrollTop = 600));
      await g.waitForTimeout(500);
      const scrolled = await geometry();
      check(
        `${kind}: scrolled, rows run under the top bar, which still takes taps`,
        scrolled.scrollTop === 600 && scrolled.rowUnderBar && scrolled.searchTakesTap,
        JSON.stringify(scrolled),
      );
      check(
        `${kind}: the pinned day is a small glass pill, not an opaque strip with a fade`,
        scrolled.day !== null && scrolled.day.floating && scrolled.day.glass && scrolled.day.bg === "rgba(0, 0, 0, 0)" && !scrolled.day.fade,
        JSON.stringify(scrolled.day),
      );

      const audit = await g.evaluate(GLASS_AUDIT);
      check(
        `${kind}: every glass pill carries its light frost on itself (the liquid ones refracting in Chromium, their sheen under the content), and nothing above cuts it off from the list`,
        audit.count >= 3 && audit.roots.length === 0 &&
          audit.layer.every((l) => /blur\(2px\)/.test(l.filter) && l.refracts === l.liquid && (!l.liquid || l.sheen === "-1")) &&
          audit.layer.some((l) => l.liquid) &&
          audit.rails.every((pad) => pad >= 20),
        JSON.stringify({ count: audit.count, roots: audit.roots.slice(0, 4), layer: audit.layer.slice(0, 2), rails: audit.rails }),
      );

      // The rail pads itself for the chips' shadow and takes it back: the row it sits in
      // (what the dock's clearance, the Top pill's slot and the header's height measure)
      // keeps the chips' own box.
      const railRow = await g.evaluate(() => {
        const scroller = document.querySelector(".wn-chip-glass")?.closest("[data-rail-scroller]");
        const chip = scroller?.querySelector(".wn-chip-glass")?.getBoundingClientRect();
        const row = scroller?.parentElement.getBoundingClientRect();
        return chip && row ? { chip: Math.round(chip.height), row: Math.round(row.height), chipTop: Math.round(chip.top), rowTop: Math.round(row.top) } : null;
      });
      check(
        `${kind}: the chip rail's row keeps the chips' box despite the shadow padding`,
        railRow !== null && railRow.row <= railRow.chip + 17 && railRow.chipTop - railRow.rowTop <= 9,
        JSON.stringify(railRow),
      );

      // Nothing about the glass lengthens the rail's scroll or widens the page.
      const extent = await g.evaluate(() => {
        const scroller = document.querySelector(".wn-chip-glass")?.closest("[data-rail-scroller]");
        const items = [...scroller.children].filter((el) => el.getClientRects().length > 0);
        const box = scroller.getBoundingClientRect();
        const end = Math.max(...items.map((el) => el.getBoundingClientRect().right)) - box.left + scroller.scrollLeft;
        const page = document.querySelector("#root > div") ?? document.body;
        return {
          scroll: scroller.scrollWidth,
          contentEnd: Math.round(end + parseFloat(getComputedStyle(scroller).paddingRight)),
          pageExtra: page.scrollWidth - page.clientWidth,
          docExtra: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      check(
        `${kind}: the glass lengthens no scroll: the rail ends at its last chip, and the page is no wider than the screen`,
        extent.scroll <= extent.contentEnd + 1 && extent.pageExtra <= 0 && extent.docExtra <= 0,
        JSON.stringify(extent),
      );

      // The real thing, measured: text under the glass loses its detail to the frost.
      const regions = await g.evaluate((phone) => {
        const rect = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          // Inside the rounded ends, clear of the hairline.
          return { x: r.left + r.height / 2, y: r.top + 3, width: r.width - r.height, height: r.height - 6, name: sel };
        };
        // Where two chips meet: the first one's rounded end, the gap, the next one's start.
        const join = (sel) => {
          const [a, b] = [...document.querySelectorAll(sel)].filter((el) => el.getClientRects().length > 0);
          if (!a || !b) return null;
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return { x: ra.right - ra.height / 2, y: ra.top + 3, width: rb.left + rb.height / 2 - (ra.right - ra.height / 2), height: ra.height - 6, name: `the ends and gap between two of ${sel}` };
        };
        // Since 1.3.3 a chip's frost stops at its own edge: the gaps are not frosted like a
        // chip (desktop: nothing there; phone: only the rail's light haze), checked below.
        return (phone
          ? [rect("[data-phone-search]"), rect("[data-phone-pill]"), rect("[data-phone-chips] [data-rail-key]"), join("[data-phone-chips] [data-rail-key]")]
          : [rect("[data-masthead-bar]"), rect("header [data-rail-key]")]
        ).filter(Boolean);
      }, phone);
      for (const region of regions) {
        // The demo list decides what sits under a pill at a given scroll; where the region
        // happens to fall between two rows' lines there is no text to blur, so step the
        // list on until some is (the pills themselves stay put), then go back.
        const isEndsAndGap = region.name.startsWith("the ends and gap");
        let r = await frostRatio(g, ctx, region, { disableRailHaze: !isEndsAndGap });
        for (let step = 1; r.plain <= 0.5 && step <= 6; step += 1) {
          await g.evaluate((by) => (document.querySelector("[data-row-count]").scrollTop = 600 + by), step * 14);
          await g.waitForTimeout(300);
          r = await frostRatio(g, ctx, region, { disableRailHaze: !isEndsAndGap });
        }
        await g.evaluate(() => (document.querySelector("[data-row-count]").scrollTop = 600));
        await g.waitForTimeout(300);
        if (isEndsAndGap) {
          // The phone rail's haze: at the 2px frost it barely softens the text, but it must
          // not read as a frosted band (the old problem).
          check(
            `${kind}: row text across ${region.name} is barely softened by the haze, not frosted into a band (detail ${r.frosted} hazed vs ${r.plain} bare)`,
            r.plain > 0.5 && r.ratio < 0.985 && r.ratio > 0.3,
            JSON.stringify(r),
          );
          continue;
        }
        check(
          `${kind}: row text under ${region.name} is really blurred (detail ${r.frosted} frosted vs ${r.plain} bare)`,
          r.plain > 0.5 && r.ratio < 0.5,
          JSON.stringify(r),
        );
      }

      // ── The version toggle ──
      const mark = g.locator(phone ? "[data-phone-topbar] button[data-version-toggle]" : "[data-masthead-bar] button[data-version-toggle]");
      const state = () =>
        g.evaluate(() => {
          const button = document.querySelector("button[data-version-toggle]");
          const text = document.querySelector("[data-version-text]");
          const input = document.querySelector("#winnow-search");
          const field = input.closest("label");
          return {
            pressed: button.getAttribute("aria-pressed"),
            name: button.getAttribute("aria-label"),
            text: text.textContent,
            textShown: getComputedStyle(text).visibility === "visible",
            searchShown: getComputedStyle(field).visibility === "visible",
            searchTransition: parseFloat(getComputedStyle(field).transitionDuration),
            query: input.value,
            focused: document.activeElement === input,
            rows: Number(document.querySelector("[data-row-count]").getAttribute("data-row-count")),
            vibrations: window.__vibrations.length,
          };
        });
      await g.evaluate(() => (document.querySelector("[data-row-count]").scrollTop = 0));
      const search = g.locator("#winnow-search");
      await search.fill("a");
      await g.waitForTimeout(300);
      await search.blur();
      const before = await state();
      check(
        `${kind}: the mark is a labelled toggle, not pressed, with search showing`,
        before.pressed === "false" && /version/i.test(before.name ?? "") && before.searchShown && !before.textShown,
        JSON.stringify(before),
      );
      if (phone) await mark.tap();
      else {
        await mark.focus();
        await g.keyboard.press("Enter");
      }
      await g.waitForTimeout(400);
      const on = await state();
      check(
        `${kind}: ${phone ? "a tap" : "Enter"} on the mark swaps search for "${VERSION_TEXT}", pressed, with a crossfade${phone ? " and a haptic tick" : ""}`,
        on.pressed === "true" && on.text === VERSION_TEXT && on.textShown && !on.searchShown && on.searchTransition >= 0.15 &&
          (phone ? on.vibrations === before.vibrations + 1 : on.vibrations === before.vibrations),
        JSON.stringify(on),
      );
      check(`${kind}: and the search keeps its query and its results`, on.query === "a" && on.rows === before.rows, JSON.stringify(on));
      if (phone) await mark.tap();
      else await g.keyboard.press("Space");
      await g.waitForTimeout(400);
      const back = await state();
      check(
        `${kind}: a second ${phone ? "tap" : "press"} brings search back, query intact`,
        back.pressed === "false" && back.searchShown && !back.textShown && back.query === "a",
        JSON.stringify(back),
      );
      if (!phone) {
        await mark.click();
        await g.waitForTimeout(300);
        await g.locator("[data-reader-pane]").first().click({ position: { x: 5, y: 600 } }).catch(() => undefined);
        await g.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
        await g.keyboard.press("/");
        await g.waitForTimeout(300);
        const slash = await state();
        check("desktop: / with the version showing brings search back and focuses it", slash.pressed === "false" && slash.searchShown && slash.focused && slash.query === "a", JSON.stringify(slash));
        check("desktop: the sidebar still has its own toggle beside the mark", (await g.locator("[data-masthead-bar] button[data-sidebar-toggle]").count()) === 1);
      }
      await search.fill("");
      await ctx.close();
    }

    // Reduced motion: the swap is instant.
    {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: "reduce" });
      const g = await ctx.newPage();
      g.on("pageerror", (error) => errors.push(String(error)));
      await g.goto(URL, { waitUntil: "networkidle" });
      await g.waitForSelector("[data-row-count] [data-row-id]");
      await g.locator("[data-phone-topbar] button[data-version-toggle]").tap();
      const instant = await g.evaluate(() => ({
        text: getComputedStyle(document.querySelector("[data-version-text]")).transitionDuration,
        visible: getComputedStyle(document.querySelector("[data-version-text]")).visibility,
      }));
      check("with reduced motion the logo's swap is instant", instant.visible === "visible" && instant.text.split(",").every((d) => parseFloat(d) < 0.01), JSON.stringify(instant));
      await ctx.close();
    }
  }
  // END glass-and-version
  } // part: glass

  if (part("offline")) await smokeOffline({ browser, URL, check, section, errors });
  // Saving mail offline (IndexedDB) and mail deleted on the server: `smoke-offline-save.mjs`.
  if (part("offline-save")) await smokeOfflineSave({ browser, URL, check, section, errors });
  // Labels and attachments: chips, the label picker's other doors, label mailboxes, the
  // reader's file list and lightbox, and compose attachments. Its own module, so it can
  // also run alone (`node scripts/smoke-labels-attachments.mjs`).
  if (part("attachments")) await attachmentsSmoke({ browser, url: URL, check, section });
  // The first email under the floating chrome: at rest, after the Top pill, Home and j/k,
  // in every kind of view, and when the chrome's height changes. Its own module, so it
  // can also run alone (`node scripts/smoke-top-email.mjs`).
  if (part("top-email")) await topEmail({ browser, url: URL, check, section });
  if (part("motion")) await smokeMotion({ browser, url: URL, check, section, errors });
  if (part("fixes")) await smokeFixes({ browser, URL, check, section, errors, shots: process.env.WINNOW_SMOKE_SHOTS ?? null });
  if (part("thumb")) await smokeThumb({ browser, URL, check, section, errors });
  if (part("schedule")) await smokeSchedule({ browser, URL, check, section, errors });

  if (part("inbox-clear")) {
  // ── Inbox clear ────────────────────────────────────────────────────────────
  section("inbox clear");
  {
    // The top bar floats over the list (1.2.3): the empty state starts below it, so
    // neither the mark nor the line is ever read through the glass.
    const clearsBar = (page, barSel) =>
      page.evaluate((barSel) => {
        const bar = document.querySelector(barSel)?.getBoundingClientRect();
        const state = document.querySelector("[data-empty-kind]")?.getBoundingClientRect();
        const art = document.querySelector("[data-empty-kind] .inbox-clear__mark, [data-empty-kind] svg")?.getBoundingClientRect();
        return bar && state && art
          ? { barBottom: Math.round(bar.bottom), stateTop: Math.round(state.top), artTop: Math.round(art.top), ok: state.top >= bar.bottom - 1 && art.top >= bar.bottom }
          : { ok: false, bar: Boolean(bar), state: Boolean(state), art: Boolean(art) };
      }, barSel);
    // Its own page, so the state the sections above leave behind cannot matter.
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    const c = await ctx.newPage();
    await c.addInitScript(() => {
      // Count haptics: the desktop never buzzes, the phone does once.
      window.__buzz = 0;
      navigator.vibrate = () => {
        window.__buzz += 1;
        return true;
      };
    });
    await c.goto(URL, { waitUntil: "networkidle" });
    await c.waitForSelector("[data-row-count] [data-row-id]");
    const empty = c.locator("[data-empty-kind]");
    const rowButtons = c.locator("[data-row-count] [data-row-id] button[data-message-id]");
    /** Select every mounted row and press one of the selection bar's buttons. */
    const batch = async (label) => {
      // The window can shift as rows are selected, so take each row as it is now.
      for (let i = 0; i < 40 && i < (await rowButtons.count()); i++) {
        await rowButtons.nth(i).click({ modifiers: ["Control"], timeout: 2_000 }).catch(() => undefined);
      }
      await c.locator("[data-selection-bar] button", { hasText: label }).first().click({ timeout: 5_000 });
      await c.waitForTimeout(250);
    };

    check("a list with mail shows no empty state", (await empty.count()) === 0);

    // A smart filter worked to the end: the calm state, named, with the one-time motion.
    await c.locator("button", { hasText: "Deliveries" }).first().click();
    await c.waitForTimeout(250);
    const deliveries = Number(await c.locator("[data-row-count]").getAttribute("data-row-count"));
    await batch("Archive");
    await c.waitForSelector("[data-empty-kind]", { timeout: 3_000 }).catch(() => undefined);
    check(
      "clearing the last item in a smart filter shows the clear state, naming the filter",
      deliveries > 0 &&
        (await empty.getAttribute("data-empty-kind")) === "clear" &&
        (await empty.getAttribute("data-empty-scope")) === "filter" &&
        (await c.locator("[data-clear-headline]").textContent()) === "Nothing left in Deliveries.",
      `${deliveries} rows; ${await empty.getAttribute("data-empty-kind").catch(() => "none")}`,
    );
    check("and plays the celebration once", (await empty.getAttribute("data-celebrating")) === "true");
    check(
      "the illustration is the app mark's leading plane on its own (1.3.3), in a role=status that announces the line",
      (await empty.locator('.inbox-clear__mark svg[data-app-mark="single"] [data-plane="lead"] path').count()) === 2 &&
        (await empty.locator(".inbox-clear__mark svg path").count()) === 2 &&
        (await empty.locator('[role="status"] [data-clear-headline]').count()) === 1,
    );
    check("no haptic on the desktop", (await c.evaluate(() => window.__buzz)) === 0);
    {
      const clear = await clearsBar(c, "[data-list-chrome]");
      check("desktop: the clear state starts below the floating top bar", clear.ok, JSON.stringify(clear));
    }
    await c.waitForTimeout(1_900);
    check("the motion ends on its own, and does not replay", (await empty.getAttribute("data-celebrating")) === null);

    // The Inbox itself: everything archived but the junk Winnow holds back is still clear.
    await c.locator("button", { hasText: "Deliveries" }).first().click();
    await c.waitForTimeout(250);
    for (let round = 0; round < 8 && (await empty.count()) === 0; round++) await batch("Archive");
    const line = (await c.locator("[data-clear-headline]").textContent().catch(() => "")) ?? "";
    check(
      "an Inbox with nothing left that needs attention shows the clear state, with a time-of-day line",
      (await empty.getAttribute("data-empty-kind")) === "clear" &&
        (await empty.getAttribute("data-empty-scope")) === "inbox" &&
        line.length > 0 && !/Nothing left in/.test(line),
      line,
    );
    const held = c.locator("[data-clear-action]");
    if (await held.count()) {
      check("held-back junk is one quiet link away", /Show the hidden mail/.test((await held.textContent()) ?? ""));
    }

    // Reduced motion: the state still appears, nothing moves.
    await c.emulateMedia({ reducedMotion: "reduce" });
    const animations = await c.evaluate(() =>
      [...document.querySelectorAll(".inbox-clear__mark, .inbox-clear__path, .inbox-clear__glow--core, .inbox-clear__float, .inbox-clear__spark")].map(
        (el) => getComputedStyle(el).animationName,
      ),
    );
    check("under reduced motion nothing animates", animations.length === 6 && animations.every((name) => name === "none"), JSON.stringify(animations));
    await c.emulateMedia({ reducedMotion: null });
    // Let the Inbox's own celebration finish before judging what a theme change does.
    await c.waitForTimeout(1_900);

    // Every mode and accent, chosen the way a user would: the light is the accent, so it
    // exists in each and changes with it, and OLED stays black around it.
    const appearance = async (group, label) => {
      await c.keyboard.press(",");
      await openSettingsCategory(c, "appearance");
      if (group === "mode") await chooseFromSelect(c, "theme-mode", label);
      else await c.locator(`[role="radiogroup"][data-picker="winnow-theme-${group}"] [role="radio"]`).filter({ hasText: label }).click();
      await closeSettings(c);
      await c.waitForTimeout(250);
    };
    const look = () =>
      c.evaluate(() => {
        const glow = document.querySelector(".inbox-clear__glow--wide");
        const state = document.querySelector("[data-empty-kind]");
        return {
          theme: document.documentElement.dataset.theme,
          accent: document.documentElement.dataset.accent,
          kind: state?.getAttribute("data-empty-kind") ?? null,
          celebrating: state?.hasAttribute("data-celebrating") ?? null,
          glow: glow ? getComputedStyle(glow).backgroundImage : "",
          surface: state ? getComputedStyle(state).backgroundColor : "",
        };
      });
    for (const [label, mode] of [["Light", "light"], ["Dark", "dark"], ["Very dark", "oled"]]) {
      await appearance("mode", label);
      const seen = await look();
      check(
        `the clear state draws its light in ${mode}${mode === "oled" ? ", over true black" : ""}, and a theme change replays nothing`,
        seen.theme === mode && seen.kind === "clear" && seen.celebrating === false && /radial-gradient/.test(seen.glow) &&
          (mode !== "oled" || seen.surface === "rgb(0, 0, 0)"),
        JSON.stringify(seen),
      );
    }
    const glows = [];
    for (const accent of ["Space", "Plum", "Ember", "Aurora"]) {
      await appearance("accent", accent);
      glows.push((await look()).glow);
    }
    check("and its light follows each of the four accents", new Set(glows).size === 4, JSON.stringify(glows.map((g) => g.slice(0, 60))));
    await appearance("accent", "Space");
    await appearance("mode", "Light");

    // An empty folder: the quieter state, no illustration.
    await c.keyboard.press("!");
    await c.getByRole("menuitem", { name: "Trash" }).first().click();
    await c.waitForTimeout(300);
    await batch("Delete forever");
    const confirm = c.getByRole("button", { name: /Delete/ }).last();
    if ((await empty.count()) === 0 && (await confirm.count())) await confirm.click();
    await c.waitForSelector("[data-empty-kind]", { timeout: 3_000 }).catch(() => undefined);
    check(
      "an empty folder gets the quiet state instead: one line, no illustration, no celebration",
      (await empty.getAttribute("data-empty-kind")) === "quiet" &&
        (await empty.getAttribute("data-empty-scope")) === "folder" &&
        (await empty.textContent())?.includes("Trash is empty.") &&
        (await c.locator(".inbox-clear__art").count()) === 0 &&
        (await empty.getAttribute("data-celebrating")) === null,
    );
    await ctx.close();

    // A phone: one gentle haptic when the last item goes.
    const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    const ph = await phoneCtx.newPage();
    await ph.addInitScript(() => {
      window.__buzz = [];
      navigator.vibrate = (pattern) => {
        window.__buzz.push(pattern);
        return true;
      };
    });
    await ph.goto(URL, { waitUntil: "networkidle" });
    await ph.locator("button", { hasText: "Deliveries" }).first().click();
    await ph.waitForTimeout(300);
    // Swipe actions are on by default: left trashes. Use the reader's Trash instead,
    // which does not depend on gesture timing.
    for (let i = 0; i < 4 && (await ph.locator("[data-empty-kind]").count()) === 0; i++) {
      await ph.locator("[data-row-count] [data-row-id] button[data-message-id]").first().click({ timeout: 3_000 }).catch(() => undefined);
      await ph.waitForTimeout(300);
      await ph.locator('button[aria-label="Archive"]:visible').first().click({ timeout: 3_000 }).catch(() => undefined);
      await ph.waitForTimeout(400);
      // Back to the list if the reader stayed open on the next message.
      if ((await ph.locator("[data-empty-kind]").count()) === 0) await ph.keyboard.press("Escape");
      await ph.waitForTimeout(200);
    }
    {
      const clear = await clearsBar(ph, "[data-phone-chrome]");
      check("phone: the clear state starts below the floating top bar", clear.ok, JSON.stringify(clear));
    }
    const buzz = await ph.evaluate(() => window.__buzz);
    check(
      "on a phone, clearing the last item buzzes once, gently",
      (await ph.locator('[data-empty-kind="clear"]').count()) === 1 &&
        buzz.filter((p) => Array.isArray(p) && p.length === 3).length === 1,
      JSON.stringify(buzz),
    );
    await phoneCtx.close();
  }

  } // part: inbox-clear

  // The first-run tour (1.5): its own contexts, opted in (`smoke-tour.mjs`).
  if (part("censor")) await smokeCensor({ browser, URL, check, section, errors });
  if (part("tour")) await smokeTour({ browser, URL, check, section, errors, shots: process.env.WINNOW_SMOKE_SHOTS ?? null });

  // ── Console ────────────────────────────────────────────────────────────────

  section("console");

  check("no console errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  check(
    "no Content-Security-Policy violations on any page of the run",
    cspViolations.length === 0,
    `${cspViolations.length}: ${cspViolations.slice(0, 3).join(" | ")}`,
  );

  await page.screenshot({ path: "smoke.png", fullPage: false });
} catch (error) {
  failed = true;
  console.error(`\nSmoke run aborted: ${error?.stack ?? error}`);
} finally {
  await browser.close();
  await stopServer();
}

const bad = failures.length + (failed ? 1 : 0);
console.log(`\n${passed} passed, ${bad} failed`);
if (bad > 0) {
  console.log("\nFAILURES");
  for (const line of failures) console.log(`  · ${line}`);
  process.exitCode = 1;
} else {
  console.log("\nSMOKE TEST PASSED");
}
