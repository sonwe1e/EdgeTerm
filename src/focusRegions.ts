/**
 * Keyboard region cycling (F6 / Shift+F6).
 *
 * A terminal owns every key it is given, Tab included: xterm turns Tab into
 * HT for the shell, so once focus is inside a session there is no way back
 * out to the tabs, the panels or the status bar. F6 is the desktop
 * convention for exactly this (browsers, IDEs, Windows panes), and it is the
 * one key the terminal leaves to the window.
 *
 * Regions declare themselves with `data-focus-region`; DOM order is the
 * cycle order. A region focuses its first useful control rather than the
 * wrapper where it can (the terminal's hidden textarea, a listbox).
 */

const REGION_SELECTOR = "[data-focus-region]";

function isVisible(element: HTMLElement): boolean {
  return element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";
}

/**
 * What inside a region should actually take focus. A region wrapper is only a
 * container: focusing it stops the cycle on an element with no keyboard model
 * (the tab strip's own keys, the session tree's arrows, the Sender's field),
 * so each region names its real control. First match wins.
 */
const FOCUS_TARGETS = [
  ".xterm-helper-textarea",
  // The strip's roving Tab stop: the active tab, not the tablist wrapper.
  ".tab[tabindex='0']",
  // A docked panel's own composite surface: the session tree, the Filer's list.
  "[role='tree']",
  "[role='listbox']",
  // The Sender's command field, which is its keyboard entry point.
  ".sender-command-input",
];

/** What inside a region should actually take focus. */
function focusTarget(region: HTMLElement): HTMLElement {
  for (const selector of FOCUS_TARGETS) {
    const target = region.querySelector<HTMLElement>(selector);
    if (target) return target;
  }
  return region;
}

/**
 * Move focus to the next (step 1) or previous (step -1) region, wrapping at
 * the ends. From outside the visible cycle, enter at its first or last region
 * according to the direction. Returns false when there are no visible regions.
 */
export function focusNextRegion(step: 1 | -1): boolean {
  const regions = Array.from(document.querySelectorAll<HTMLElement>(REGION_SELECTOR)).filter(
    isVisible,
  );
  if (regions.length === 0) return false;
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const owner = active?.closest<HTMLElement>(REGION_SELECTOR) ?? null;
  const start = owner ? regions.indexOf(owner) : -1;
  const nextIndex =
    start < 0
      ? step === 1
        ? 0
        : regions.length - 1
      : (start + step + regions.length) % regions.length;
  const next = regions[nextIndex];
  if (!next) return false;
  focusTarget(next).focus({ preventScroll: true });
  return true;
}
