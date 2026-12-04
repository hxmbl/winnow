/**
 * `j` and `k` as the down and up arrows (STRM-787), for every list the keyboard walks
 * with arrows: the sidebar's rows, the popover menus, the Settings category list, its
 * option cards and its dropdowns. Pure, so the mapping is tested without a DOM.
 *
 * Lowercase and unmodified only, like the app's `j`/`k` list keys: Shift+J, ⌘J and the
 * rest keep meaning what they meant. Any other key comes back unchanged.
 */

export type KeyLike = {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
};

export function jkArrow(event: KeyLike): string {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return event.key;
  if (event.key === "j") return "ArrowDown";
  if (event.key === "k") return "ArrowUp";
  return event.key;
}

/** The index after moving one row down (`+1`) or up (`-1`), wrapping; -1 when there are none. */
export function stepIndex(count: number, current: number, step: 1 | -1): number {
  if (count <= 0) return -1;
  if (current < 0) return step === 1 ? 0 : count - 1;
  return (current + step + count) % count;
}
