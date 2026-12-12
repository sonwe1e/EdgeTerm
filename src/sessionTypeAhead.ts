import { findByPrefix } from "./fileTypeSelect";

/** Search in display order, skipping section and group rows. */
export function nextTypeAheadRow(
  rows: readonly ({ name: string } | null)[],
  fromIndex: number,
  query: string,
): number | null {
  const needle = query.trim();
  const hit = needle ? findByPrefix(rows, needle, fromIndex + 1) : -1;
  return hit < 0 ? null : hit;
}

/** How long a half-typed search lives: a longer pause starts a new one. */
export const TYPE_AHEAD_PAUSE_MS = 600;

/** The search so far, and when its last key arrived. */
export interface TypeAheadBuffer {
  text: string;
  at: number;
}

interface TypeAheadKey {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  /** A key that belongs to an input-method composition is not type-ahead. */
  isComposing?: boolean;
}

/**
 * What one key press does to the buffer.
 *
 * - a plain printable character extends the search (a pause starts a new one);
 * - Backspace shortens it, which is how a typo is corrected without starting
 *   over — an empty buffer leaves the key alone, so it keeps whatever meaning
 *   the list gave it;
 * - Escape forgets the search **only when there is one**, so the same key can
 *   still close a menu or leave a filter;
 * - space and anything with Ctrl, ⌘ or Alt is none of type-ahead's business.
 */
export function nextTypeAheadBuffer(
  buffer: TypeAheadBuffer,
  key: TypeAheadKey,
  now: number,
  pauseMs: number = TYPE_AHEAD_PAUSE_MS,
): { buffer: TypeAheadBuffer; action: "search" | "clear" | "none" } {
  const fresh = now - buffer.at <= pauseMs;
  const text = fresh ? buffer.text : "";
  if (key.key === "Escape") {
    return text === ""
      ? { buffer, action: "none" }
      : { buffer: { text: "", at: now }, action: "clear" };
  }
  if (key.key === "Backspace") {
    if (text === "") return { buffer, action: "none" };
    return { buffer: { text: text.slice(0, -1), at: now }, action: "search" };
  }
  if (key.ctrlKey || key.metaKey || key.altKey || key.isComposing) {
    return { buffer, action: "none" };
  }
  if (key.key.length !== 1 || key.key === " ") return { buffer, action: "none" };
  return { buffer: { text: text + key.key, at: now }, action: "search" };
}
