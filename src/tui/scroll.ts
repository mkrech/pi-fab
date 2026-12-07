// Scroll keys shared by the views. PgUp/PgDn are missing on many laptop keyboards (on a MacBook
// fn+↑/↓, which some terminals keep for their own scrollback), so every view that scrolls also
// takes shift+↑/↓ and, where no text field needs them, ctrl+u/ctrl+d (as in less and vim).

import { matchesKey } from "@earendil-works/pi-tui";

/** -1 = up, 1 = down; page = a full page, half = half a page */
export interface ScrollStep {
  dir: -1 | 1;
  size: "page" | "half";
}

/**
 * The scroll step for a key, if it is one. `ctrl`: also ctrl+u/ctrl+d; leave it off while a text
 * field has the focus, where they delete text.
 */
export function scrollKey(data: string, options: { ctrl?: boolean } = {}): ScrollStep | undefined {
  if (matchesKey(data, "pageUp")) return { dir: -1, size: "page" };
  if (matchesKey(data, "pageDown")) return { dir: 1, size: "page" };
  if (matchesKey(data, "shift+up")) return { dir: -1, size: "half" };
  if (matchesKey(data, "shift+down")) return { dir: 1, size: "half" };
  if (options.ctrl !== false) {
    if (matchesKey(data, "ctrl+u")) return { dir: -1, size: "half" };
    if (matchesKey(data, "ctrl+d")) return { dir: 1, size: "half" };
  }
  return undefined;
}

/** Lines to move for a step, given the page height */
export function scrollLines(step: ScrollStep, page: number): number {
  const p = Math.max(1, page);
  return step.dir * (step.size === "page" ? p : Math.max(1, Math.ceil(p / 2)));
}

/** Hint for the footers */
export const SCROLL_HINT = "⇧↑↓ ctrl+u/d PgUp/PgDn";
