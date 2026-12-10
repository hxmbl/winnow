/**
 * The keyboard layer.
 *
 * A mail client is a keyboard application, so the mapping is *data*, not a
 * `switch` buried in a component: `BINDINGS` is walked in order and the first row
 * whose `matches` and `when` both hold wins. What is left imperative is only what
 * is not a flat lookup:
 *
 *   1. **Not ready** — nothing is routed before sign-in.
 *   2. **System modifiers** — ⌘/⌃/⌥ belong to the system and the browser.
 *   3. **Text editing** — a hard stop, except Escape, which either leaves the
 *      field or closes the composer.
 *   4. **Modal grammars** — the shortcut sheet and the mailbox palette each get
 *      their own small table, because both must swallow the canvas.
 *
 * `Masthead` prints its toolbar hints from this same table, so a button's `title`
 * cannot advertise a shortcut the router will not take.
 *
 * Ported from `legacy/swift-native/Sources/winnow/Support/KeybindEngine.swift`.
 */

/** Everything the keyboard can trigger. */
export type Command =
  | { type: "moveSelection"; delta: number }
  | { type: "scrollReader"; delta: number }
  | { type: "openSelected" }
  | { type: "listTop" }
  | { type: "selectFirst" }
  | { type: "selectLast" }
  | { type: "extendSelection"; delta: number }
  | { type: "closeViewer" }
  | { type: "closeComposer" }
  | { type: "dismissOverlay" }
  | { type: "dismissNavigation" }
  | { type: "toggleStar" }
  | { type: "copyCode" }
  | { type: "archive" }
  | { type: "snooze" }
  | { type: "trash" }
  | { type: "toggleRead" }
  | { type: "focusReply" }
  | { type: "forward" }
  | { type: "compose" }
  | { type: "focusSearch" }
  | { type: "toggleFilter"; railIndex: number }
  | { type: "clearFilters" }
  | { type: "clearSearch" }
  | { type: "toggleNavigation" }
  | { type: "startNavigationChord" }
  | { type: "moveNavigation"; delta: number }
  | { type: "activateNavigation" }
  | { type: "blurText" }
  | { type: "toggleShortcutsOverlay" }
  | { type: "openSettings" }
  | { type: "toggleSidebar" }
  | { type: "undo" }
  | { type: "redo" };

/** The modifiers as the router sees them, plus the key itself. */
export type KeyModifiers = {
  /** `KeyboardEvent.key`, when the caller has the real event rather than a fixture. */
  key?: string;
  /** `KeyboardEvent.code`, the physical key, for bindings with a `codes` fallback. */
  code?: string;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
};

/**
 * A key as the router sees it. `keys` holds the expected `KeyboardEvent.key`
 * values on a US layout; `chars` holds the alternates other layouts produce for
 * the same binding.
 */
export type KeySpec = {
  /** Any of these matches. */
  keys: readonly string[];
  /** Additional `key` values for the same binding on other layouts. */
  chars?: readonly string[];
  /**
   * Physical keys (`KeyboardEvent.code`) that also match, but only when the pressed
   * `key` matched no binding at all: a layout fallback for punctuation that other
   * layouts move behind AltGr or replace with a letter (`[` is `ü` on German).
   */
  codes?: readonly string[];
  /** Require (`true`) or forbid (`false`) a modifier. Unset means "don't care". */
  shift?: boolean;
  alt?: boolean;
  ctrl?: boolean;
  meta?: boolean;
};

/** The one context object the router reads. */
export type KeyContext = {
  /** No routing at all before the app is ready. */
  ready: boolean;
  /** A text field owns the keyboard: hands off everything but Esc. */
  textEditing: boolean;
  /** The composer is up. A modal world that happens to contain a text field. */
  composerOpen: boolean;
  viewerOpen: boolean;
  /**
   * The open message carries a one-time code, so `c` copies it instead of composing.
   * Optional so a caller that never shows codes need not say so.
   */
  codeAvailable?: boolean;
  /** A modal sheet — settings, the shortcut list — is up. */
  overlayVisible: boolean;
  navigationVisible: boolean;
  filtersActive: boolean;
  /**
   * A search is running, so Escape has something to clear. Optional so a caller
   * that never searches need not say so.
   */
  searchActive?: boolean;
  /** The search field owns the keyboard, where Escape clears before it blurs. */
  searchEditing?: boolean;
  /** Something is selected, or there is a cursor to act on. */
  hasActionTarget: boolean;
  /** How many pills are in the rail, so `1`–`9` can be bounds-checked. */
  railCount: number;
  /**
   * The status pill is offering an Undo, so `u` (and `z`, Ctrl+Z / ⌘Z) can take it.
   * Optional so a caller with no undo need not say so; unset means none is on offer.
   */
  undoAvailable?: boolean;
  /**
   * An action was just undone, so `Shift+U` can put it back. Optional for the same
   * reason as `undoAvailable`; unset means there is nothing to redo.
   */
  redoAvailable?: boolean;
};

export const DEFAULT_CONTEXT: KeyContext = {
  ready: true,
  textEditing: false,
  composerOpen: false,
  viewerOpen: false,
  overlayVisible: false,
  navigationVisible: false,
  filtersActive: false,
  hasActionTarget: false,
  railCount: 0,
};

/** A binding, and the row of the cheat sheet that documents it. */
export type Binding = {
  /** How the key is written on the key cap: `j`, `↑ / ↓`, `1–9`. */
  keys: string;
  help: string;
  matches: KeySpec;
  /**
   * Anything beyond "the key matches", for relational conditions like "only while
   * the reader is open".
   */
  when?: (pressed: Pressed) => boolean;
  /**
   * The command, or one computed from what was pressed — for keys whose meaning
   * depends on context. Returning `null` falls through to the next row.
   */
  command: Command | ((pressed: Pressed) => Command | null);
};

/** What the router matched, handed to a computed command. */
export type Pressed = {
  key: string;
  event: KeyModifiers;
  context: KeyContext;
};

/** True when `key` (with its modifiers) satisfies `spec`. */
export function specMatches(
  key: string,
  spec: KeySpec,
  event: KeyModifiers = {},
): boolean {
  if (![...spec.keys, ...(spec.chars ?? [])].includes(key)) return false;
  if (spec.shift !== undefined && (event.shiftKey ?? false) !== spec.shift) return false;
  if (spec.alt !== undefined && (event.altKey ?? false) !== spec.alt) return false;
  if (spec.ctrl !== undefined && (event.ctrlKey ?? false) !== spec.ctrl) return false;
  if (spec.meta !== undefined && (event.metaKey ?? false) !== spec.meta) return false;
  return true;
}

/** First match wins, in table order. */
function lookup(
  bindings: readonly Binding[],
  key: string,
  context: KeyContext,
  event: KeyModifiers,
): Command | null {
  const pressed: Pressed = { key, event, context };
  for (const binding of bindings) {
    if (!specMatches(key, binding.matches, event)) continue;
    if (binding.when && !binding.when(pressed)) continue;
    const command =
      typeof binding.command === "function" ? binding.command(pressed) : binding.command;
    if (command) return command;
  }
  // The layout fallback: the key itself bound nothing, so try the physical key.
  if (event.code) {
    for (const binding of bindings) {
      if (!binding.matches.codes?.includes(event.code)) continue;
      const spec = { ...binding.matches, keys: [key], chars: [] };
      if (!specMatches(key, spec, event)) continue;
      if (binding.when && !binding.when(pressed)) continue;
      const command =
        typeof binding.command === "function" ? binding.command(pressed) : binding.command;
      if (command) return command;
    }
  }
  return null;
}

/**
 * The zero-based rail position for a digit, or `null`. `shift` is rejected so `!`
 * (shift-`1`) does not also toggle filter `1`.
 */
function digitIndex(key: string, shift: boolean): number | null {
  if (shift) return null;
  if (key.length !== 1 || key < "1" || key > "9") return null;
  return Number(key) - 1;
}

// ── The canvas ──────────────────────────────────────────────────────────────

/**
 * The canvas bindings, in the order the sheet shows them and the router tries
 * them. Order is load-bearing: grouped by intent, most specific row first — which
 * is why Escape's five outcomes are one row that reads the context.
 */
export const BINDINGS: readonly Binding[] = [
  {
    keys: "j",
    help: "Next message",
    matches: { keys: ["j"] },
    command: { type: "moveSelection", delta: 1 },
  },
  {
    keys: "k",
    help: "Previous message",
    matches: { keys: ["k"] },
    command: { type: "moveSelection", delta: -1 },
  },
  {
    // Arrows scroll the open reader, otherwise walk the list.
    keys: "↓ / ↑",
    help: "Move through the list, or scroll the open message",
    matches: { keys: ["ArrowDown", "ArrowUp"] },
    command: ({ key, context }) => {
      const delta = key === "ArrowUp" ? -1 : 1;
      return context.viewerOpen
        ? { type: "scrollReader", delta }
        : { type: "moveSelection", delta };
    },
  },
  {
    // Back to the start of the list, the first email clear of the chrome: the top, or the
    // bottom when sorting from bottom. Scrolls only: the cursor and the open message stay
    // where they are.
    keys: "Home",
    help: "Back to the start of the list",
    matches: { keys: ["Home"] },
    command: { type: "listTop" },
  },
  {
    keys: "⇧K",
    help: "Extend selection up",
    matches: { keys: ["K"], shift: true },
    command: { type: "extendSelection", delta: -1 },
  },
  {
    keys: "⇧J",
    help: "Extend selection down",
    matches: { keys: ["J"], shift: true },
    command: { type: "extendSelection", delta: 1 },
  },
  {
    keys: "o / ⏎",
    help: "Open the highlighted message",
    matches: { keys: ["o", "Enter"] },
    // With the reader open, Enter belongs to it; declining lets the next row match.
    when: ({ context }) => !context.viewerOpen,
    command: { type: "openSelected" },
  },
  {
    keys: "Esc",
    help: "Close the message, a sheet, the filters, or the search",
    matches: { keys: ["Escape"] },
    when: ({ context }) =>
      context.overlayVisible ||
      context.navigationVisible ||
      context.viewerOpen ||
      context.filtersActive ||
      context.searchActive === true,
    command: ({ context }) => {
      if (context.overlayVisible) return { type: "dismissOverlay" };
      if (context.navigationVisible) return { type: "dismissNavigation" };
      if (context.viewerOpen) return { type: "closeViewer" };
      if (context.filtersActive) return { type: "clearFilters" };
      return { type: "clearSearch" };
    },
  },
  {
    keys: "s",
    help: "Star or unstar",
    matches: { keys: ["s"] },
    when: ({ context }) => context.hasActionTarget,
    command: { type: "toggleStar" },
  },
  {
    /*
      One row, two meanings, because one key: `c` is Gmail's compose, and it also copies
      the code of an open message that has one. A message with a code is the only place
      the copy is wanted, and there a new message is a button away — so the code wins
      there and compose wins everywhere else.
    */
    keys: "c",
    help: "Compose a new message (copies the code when the open message has one)",
    matches: { keys: ["c"] },
    when: ({ event }) => event.shiftKey !== true,
    command: ({ context }) =>
      context.viewerOpen && context.codeAvailable === true
        ? { type: "copyCode" }
        : { type: "compose" },
  },
  {
    // `e` is context-sensitive: archive, move back, or restore, following
    // `store.archive`.
    keys: "e",
    help: "Archive, unarchive, or restore — whichever this mailbox implies",
    matches: { keys: ["e"] },
    when: ({ context }) => context.hasActionTarget,
    command: { type: "archive" },
  },
  {
    // Gmail's `b`: opens the snooze choices for the open message, or the selection.
    keys: "b",
    help: "Snooze until a time you pick",
    matches: { keys: ["b"] },
    when: ({ event, context }) => event.shiftKey !== true && context.hasActionTarget,
    command: { type: "snooze" },
  },
  {
    keys: "# / ⌫",
    help: "Move to trash, or delete permanently from Trash",
    matches: { keys: ["#", "Backspace", "Delete"] },
    when: ({ context }) => context.hasActionTarget,
    command: { type: "trash" },
  },
  {
    // The action verbs' undo/redo pair. `u` takes the pill's newest offer, `⇧U` puts
    // back what it took; a new action clears the redo, so the pair always describes one
    // action and its inverse. `z` stays as Gmail's Undo, and Ctrl+Z / ⌘Z do the same
    // outside a text field (see `commandForKey`).
    keys: "u",
    help: "Undo the last action (also z, Ctrl+Z / ⌘Z)",
    matches: { keys: ["u"] },
    when: ({ event, context }) => event.shiftKey !== true && context.undoAvailable === true,
    command: { type: "undo" },
  },
  {
    keys: "⇧U",
    help: "Redo the action you undid",
    matches: { keys: ["U"], shift: true },
    when: ({ context }) => context.redoAvailable === true,
    command: { type: "redo" },
  },
  {
    keys: "z",
    help: "Undo the last action",
    matches: { keys: ["z"] },
    when: ({ event, context }) => event.shiftKey !== true && context.undoAvailable === true,
    command: { type: "undo" },
  },
  {
    keys: "m",
    help: "Mark read or unread",
    matches: { keys: ["m"] },
    when: ({ context }) => context.hasActionTarget,
    command: { type: "toggleRead" },
  },
  {
    keys: "f",
    help: "Forward the open message",
    matches: { keys: ["f"] },
    when: ({ context }) => context.viewerOpen,
    command: { type: "forward" },
  },
  {
    keys: "r",
    help: "Reply to the open message",
    matches: { keys: ["r"] },
    when: ({ context }) => context.viewerOpen,
    command: { type: "focusReply" },
  },
  {
    // Bare `/` searches; shift-`/` is `?` on German and Nordic layouts, hence
    // both rows.
    keys: "/",
    help: "Search",
    matches: { keys: ["/"] },
    when: ({ event }) => event.shiftKey !== true,
    command: { type: "focusSearch" },
  },
  {
    keys: "1–9",
    help: "Toggle the filter pill in that position",
    matches: { keys: ["1", "2", "3", "4", "5", "6", "7", "8", "9"] },
    command: ({ key, event, context }) => {
      // The rail length is only known at runtime, so bounds-check here.
      const index = digitIndex(key, event.shiftKey ?? false);
      return index !== null && index < context.railCount
        ? { type: "toggleFilter", railIndex: index }
        : null;
    },
  },
  {
    // `!` is Shift+1 on US and a bare character on French, so the bare `1` is
    // accepted only with shift held.
    keys: "!",
    help: "Switch mailbox, or open Settings",
    matches: { keys: ["!", "&", "1"] },
    when: ({ key, event }) => key !== "1" || event.shiftKey === true,
    command: { type: "toggleNavigation" },
  },
  {
    keys: "g …",
    help: "Go to Inbox, Archive, Settings, or Trash",
    matches: { keys: ["g"] },
    command: { type: "startNavigationChord" },
  },
  {
    keys: "?",
    help: "Show or hide this list",
    matches: { keys: ["?", "/"] },
    // Only when shift was really held: German `?` arrives as `/` with shift.
    when: ({ key, event }) => key === "?" || event.shiftKey === true,
    command: { type: "toggleShortcutsOverlay" },
  },
  {
    // `[`, as in Linear and Notion: the bracket on the sidebar's side of the keyboard.
    // Unshifted only (`{` is a different key to a user), and like every canvas key it
    // never fires while a text field has focus.
    keys: "[",
    help: "Open or close the sidebar",
    // `codes`: where `[` is not on its own key (`ü` on German, a dead `^` on French),
    // the same physical key still toggles it.
    matches: { keys: ["["], codes: ["BracketLeft"] },
    when: ({ event }) => event.shiftKey !== true,
    command: { type: "toggleSidebar" },
  },
  {
    keys: ",",
    help: "Settings",
    matches: { keys: [","] },
    command: { type: "openSettings" },
  },
] as const;

// ── Routing ─────────────────────────────────────────────────────────────────

/** Modifiers that mean the app must keep its hands off. */
const SYSTEM_MODIFIERS = ["altKey", "ctrlKey", "metaKey"] as const;

/**
 * Keys the platform owns outright, which the app therefore never consumes. Tab is
 * the one that mattered: swallowing it `preventDefault`ed focus movement and made
 * every `focus-visible` control unreachable (WCAG SC 2.1.1). Shift is not exempt —
 * `⇧1` and `⇧?` need it — and does not need to be, since `Shift+Tab` arrives with
 * `key === "Tab"` and is excluded by the same test.
 */
const PLATFORM_KEYS = ["Tab"] as const;

/**
 * The shortcut sheet is modal and answers only its own toggle and Escape; anything
 * else is swallowed rather than acted on.
 */
const SHEET_BINDINGS: readonly Binding[] = [
  {
    keys: "?",
    help: "",
    // The German `?` arrives as `/` with shift, with the same shift guard as the
    // canvas row.
    matches: { keys: ["?", "/"] },
    when: ({ key, event }) => key === "?" || event.shiftKey === true,
    command: { type: "toggleShortcutsOverlay" },
  },
  { keys: "Esc", help: "", matches: { keys: ["Escape"] }, command: { type: "dismissOverlay" } },
];

/**
 * The palette's own modal grammar: `j`/`k` walk the palette here and move the list
 * everywhere else, and one flat table cannot hold both.
 */
const PALETTE_BINDINGS: readonly Binding[] = [
  { keys: "↓ / j", help: "", matches: { keys: ["ArrowDown", "j"] }, command: { type: "moveNavigation", delta: 1 } },
  { keys: "↑ / k", help: "", matches: { keys: ["ArrowUp", "k"] }, command: { type: "moveNavigation", delta: -1 } },
  { keys: "⏎ / o", help: "", matches: { keys: ["Enter", "o"] }, command: { type: "activateNavigation" } },
  { keys: "Esc", help: "", matches: { keys: ["Escape"] }, command: { type: "dismissNavigation" } },
  {
    // Digits reach the rail from inside the palette. Sitting above the `!` row
    // lets a shifted digit fall through to it, so Shift+1 still opens the palette.
    keys: "1–9",
    help: "",
    matches: { keys: ["1", "2", "3", "4", "5", "6", "7", "8", "9"] },
    command: ({ key, event, context }) => {
      const index = digitIndex(key, event.shiftKey ?? false);
      return index !== null && index < context.railCount
        ? { type: "toggleFilter", railIndex: index }
        : null;
    },
  },
  {
    keys: "!",
    help: "",
    matches: { keys: ["!", "&"], chars: ["1"] },
    command: { type: "toggleNavigation" },
  },
];

/** Ctrl+Z or ⌘Z alone: one of the two, no Shift (redo) and no Alt. */
function isUndoChord(key: string, event: KeyModifiers): boolean {
  if (key !== "z" && key !== "Z") return false;
  if (event.shiftKey || event.altKey) return false;
  return (event.ctrlKey ?? false) !== (event.metaKey ?? false);
}

/**
 * Cmd+J/K on macOS or Ctrl+J/K elsewhere: jump to the last or first message.
 * Requires exactly one of Ctrl/Meta, with no Shift or Alt, so it reads as
 * "cmd/ctrl" and never collides with plain j/k, Shift+J/K, or system chords.
 */
function jumpChordCommand(key: string, event: KeyModifiers): Command | null {
  if (event.shiftKey || event.altKey) return null;
  if ((event.ctrlKey ?? false) === (event.metaKey ?? false)) return null;
  if (key === "j" || key === "J") return { type: "selectLast" };
  if (key === "k" || key === "K") return { type: "selectFirst" };
  return null;
}

/**
 * Resolve a key event to a command, or `null` to let it through. Every table
 * lives in this file, so the cheat sheet, toolbar hints and router cannot drift.
 */
export function commandForKey(
  key: string,
  context: KeyContext,
  event: KeyModifiers = {},
): Command | null {
  // 1. Nothing is routed before the app is ready.
  if (!context.ready) return null;

  // 2. Never intercept a system shortcut — with exceptions for app chords that own
  //    Ctrl/⌘: Ctrl+Z / ⌘Z takes Undo when offered, and Ctrl/Cmd+J/K jump to the
  //    first/last message, but only outside every text field, the composer and the
  //    modals. Anywhere else they are left to the platform or the field.
  if (isUndoChord(key, event)) {
    const free =
      !context.composerOpen && !context.textEditing && !context.overlayVisible && !context.navigationVisible;
    return free && context.undoAvailable === true ? { type: "undo" } : null;
  }
  const jump = jumpChordCommand(key, event);
  if (jump) {
    const free =
      !context.composerOpen && !context.textEditing && !context.overlayVisible && !context.navigationVisible;
    return free ? jump : null;
  }
  if (event.ctrlKey || event.altKey || event.metaKey) return null;

  // 3. A text field owns the keyboard — except Escape, which leaves it. The
  //    composer is a text field *and* a modal world, so Escape closes it.
  if (context.composerOpen) {
    // Checked before `textEditing`: the composer's Escape closes the sheet, a plain
    // field's returns the keyboard to the list.
    if (key === "Escape") return { type: "closeComposer" };
    return null;
  }

  if (context.textEditing) {
    if (key !== "Escape") return null;
    // With no filter claiming the key, the search field clears on the first Escape
    // and lets go on the next, so a typed query does not survive the key that means
    // "never mind".
    if (context.searchEditing && !context.filtersActive && context.searchActive) {
      return { type: "clearSearch" };
    }
    return { type: "blurText" };
  }

  // 4. Modals.
  if (context.overlayVisible) return lookup(SHEET_BINDINGS, key, context, event);
  if (context.navigationVisible) return lookup(PALETTE_BINDINGS, key, context, event);

  // 5. The canvas.
  return lookup(BINDINGS, key, context, event);
}

/**
 * Whether an unhandled key should be swallowed. Outside a text field and a modal,
 * unmatched keys are consumed (an unbound key otherwise beeps on macOS), except
 * with a system modifier held and except for `PLATFORM_KEYS`.
 */
export function shouldSwallow(context: KeyContext, event: KeyModifiers = {}): boolean {
  if (!context.ready) return false;
  if (context.textEditing || context.composerOpen) return false;
  if (event.key && PLATFORM_KEYS.includes(event.key as (typeof PLATFORM_KEYS)[number])) {
    return false;
  }
  if (SYSTEM_MODIFIERS.some((modifier) => event[modifier])) return false;
  return true;
}

/**
 * The keys a command is bound to, as the toolbar prints them. Returns the first
 * binding that produces the command, or `null` when no button should show one.
 */
export function shortcutFor(command: Command["type"]): string | null {
  const binding = BINDINGS.find((candidate) => {
    if (typeof candidate.command === "function") {
      // A computed command may produce this type in some context; assume yes.
      return PROBE.some((context) => resolveType(candidate.command, context) === command);
    }
    return candidate.command.type === command;
  });
  return binding?.keys ?? null;
}

/**
 * A tooltip of the form `Label (s)`, or just `Label` when the command has no key.
 * The *key* comes from the table, which is the part that can drift.
 */
export function shortcutHint(label: string, command: Command["type"]): string {
  const keys = shortcutFor(command);
  return keys ? `${label} (${keys})` : label;
}

/** A few contexts, chosen to cover the branches a computed command can take. */
const PROBE: readonly KeyContext[] = [
  DEFAULT_CONTEXT,
  { ...DEFAULT_CONTEXT, viewerOpen: true, hasActionTarget: true, railCount: 9 },
  { ...DEFAULT_CONTEXT, viewerOpen: true, hasActionTarget: true, codeAvailable: true },
  { ...DEFAULT_CONTEXT, overlayVisible: true, filtersActive: true },
  { ...DEFAULT_CONTEXT, hasActionTarget: true, undoAvailable: true, redoAvailable: true },
];

function resolveType(
  command: Binding["command"],
  context: KeyContext,
): Command["type"] | null {
  const resolved =
    typeof command === "function"
      ? command({ key: "?", event: {}, context })
      : command;
  return resolved?.type ?? null;
}
