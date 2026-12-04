/**
 * Walking a panel's controls with the keyboard (STRM-787), where the panel is a mixed
 * run of controls rather than one widget: the Settings body, the account switcher.
 *
 * `jkKeys.ts` is the pure half of this — the `j`/`k` mapping and the wrap-around step.
 * This file is the DOM half: which elements can take focus, and moving focus along them.
 * It stays thin so the decisions stay in the pure modules the tests can drive.
 */

import type { KeyboardEvent } from "react";
import { jkArrow, stepIndex } from "./jkKeys";

/** Elements that can hold focus, for both the walk below and the Sheet's Tab trap. */
export const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * The root's focusable elements that are actually on screen.
 *
 * `getClientRects()` rather than `offsetParent !== null`, which is wrong in both
 * directions: `offsetParent` is null for a `position: fixed` element, so fixed content
 * inside a sheet was dropped from the tab order while on screen; and it is the wrong
 * instrument for a hidden control that is still in the tab order. A rect list answers
 * the actual question — does this box exist on screen — for fixed and static
 * positioning alike.
 *
 * `getBoundingClientRect()` would do the same thing for a zero-size box, but a control
 * with no area is not one anybody can click either.
 */
export function focusablesWithin(root: Element | null): HTMLElement[] {
  if (!root) return [];
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (element) => element.getClientRects().length > 0 || element === document.activeElement,
  );
}

/** Whether a key event's target wants the characters itself: a field you type in. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

/** Focus the first focusable inside root (Enter from the category list into its panel). */
export function focusFirstWithin(root: Element | null): boolean {
  const [first] = focusablesWithin(root);
  if (!first) return false;
  first.focus();
  return true;
}

/** Move focus one row down (`1`) or up (`-1`) within root, wrapping; false when empty. */
export function walkFocus(root: Element | null, step: 1 | -1): boolean {
  const items = focusablesWithin(root);
  const current = items.indexOf(document.activeElement as HTMLElement);
  const next = stepIndex(items.length, current, step);
  if (next < 0) return false;
  items[next].focus();
  return true;
}

/**
 * The `onKeyDown` handler for a panel whose rows `j` and `k` walk (STRM-787):
 * ArrowDown/ArrowUp — plain `j`/`k` included, real arrows too — move focus between the
 * panel's focusable controls, wrapping; Escape hands the event to `onEscape` instead of
 * letting it close the whole sheet, so a nested surface can return to its parent first.
 *
 * Keys a control has already answered (`event.defaultPrevented` — the radio cards move
 * within their group) are left alone, as are typing targets. An open dropdown's list is
 * portalled outside the panel, so its keys never reach here. Everything else bubbles,
 * which keeps Enter and Space pressing the focused button and lets an Escape with no
 * `onEscape` fall through to the Sheet.
 */
export function jkWalk(onEscape?: () => void) {
  return (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || isTypingTarget(event.target)) return;
    if (event.key === "Escape") {
      if (!onEscape) return;
      event.preventDefault();
      event.stopPropagation();
      onEscape();
      return;
    }
    const arrow = jkArrow(event);
    if (arrow !== "ArrowDown" && arrow !== "ArrowUp") return;
    if (walkFocus(event.currentTarget, arrow === "ArrowDown" ? 1 : -1)) event.preventDefault();
  };
}
