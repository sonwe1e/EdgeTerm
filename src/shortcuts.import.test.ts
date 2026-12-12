import { expect, it } from "vitest";

import {
  DEFAULT_SHORTCUTS,
  parseShortcuts,
  sameChord,
  SHORTCUT_COMMANDS,
  shortcutOverrides,
  type KeyChord,
} from "./shortcuts";
import { IS_MAC } from "./platform";

// Regression 50191ee bd264ea e52a3d0
it("gives every usable explicit chord one owner, independent of object key order", () => {
  for (const { id } of SHORTCUT_COMMANDS) {
    const chord = DEFAULT_SHORTCUTS[id];
    if (!chord || id === "focusRegion") continue;
    for (const broken of [null, {}, { code: "broken" }, chord]) {
      const raw = { find: broken, findNext: { ...chord } };
      const parsed = parseShortcuts(raw, DEFAULT_SHORTCUTS)!;
      expect(parseShortcuts({ findNext: chord, find: broken }, DEFAULT_SHORTCUTS)).toEqual(parsed);
      const owners = SHORTCUT_COMMANDS.filter(({ id }) => sameChord(parsed[id], chord));
      expect(owners.map((item) => item.id)).toEqual([broken === chord ? "find" : "findNext"]);
      for (const { id: other } of SHORTCUT_COMMANDS) {
        if (other !== id && other !== "find" && other !== "findNext") {
          expect(parsed[other]).toEqual(DEFAULT_SHORTCUTS[other]);
        }
      }
      expect(parseShortcuts(shortcutOverrides(parsed), DEFAULT_SHORTCUTS)).toEqual(parsed);
    }
  }
});

// Regression 057c369 26d6e5e 883e6ea 412eb83 97c214b
it("rejects reserved imports for every command and modifier combination", () => {
  const key = (code: string, mask = 0): KeyChord => ({
    code,
    ctrl: !!(mask & 1),
    alt: !!(mask & 2),
    shift: !!(mask & 4),
    meta: !!(mask & 8),
  });
  const reserved = IS_MAC
    ? ["KeyX", "KeyQ", "KeyH", "KeyM"].map((code) => key(code, 8))
    : [
        key("Tab", 2),
        key("F4", 2),
        key("Space", 2),
        key("Escape", 1),
        key("Delete", 3),
        key("KeyR", 8),
      ];
  for (let mask = 0; mask < 16; mask++) {
    reserved.push(key("ContextMenu", mask), key("F10", mask | 4));
  }
  for (const chord of [...reserved, key("F6"), key("F6", 4)]) {
    const all = Object.fromEntries(SHORTCUT_COMMANDS.map(({ id }) => [id, chord]));
    expect(parseShortcuts(all, DEFAULT_SHORTCUTS)).toEqual(
      chord.code === "F6" ? { ...DEFAULT_SHORTCUTS, focusRegion: chord } : DEFAULT_SHORTCUTS,
    );
  }
});

it("drops a stored binding the dialog would have refused", () => {
  const menuKey = { ctrl: false, alt: false, shift: true, meta: false, code: "F10" };
  const imported = parseShortcuts(
    {
      find: menuKey,
      findNext: { ctrl: false, alt: false, shift: false, meta: false, code: "KeyJ" },
    },
    DEFAULT_SHORTCUTS,
  )!;

  // Both are refused in the dialog: the menu key and a bare key. The refused
  // entries are dropped, and the commands keep the bindings they already had.
  expect(imported.find).toEqual(DEFAULT_SHORTCUTS.find);
  expect(imported.findNext).toEqual(DEFAULT_SHORTCUTS.findNext);
});

it.each([false, true])("reserves F6 for focus cycling in stored bindings (shift: %s)", (shift) => {
  const focusChord = { ...DEFAULT_SHORTCUTS.focusRegion!, shift };
  const imported = parseShortcuts({ find: focusChord }, DEFAULT_SHORTCUTS)!;
  expect(imported.find).toEqual(DEFAULT_SHORTCUTS.find);
  expect(imported.focusRegion).toEqual(DEFAULT_SHORTCUTS.focusRegion);

  const modified = { ...focusChord, ctrl: true };
  expect(parseShortcuts({ find: modified }, DEFAULT_SHORTCUTS)?.find).toEqual(modified);
  expect(parseShortcuts({ focusRegion: focusChord }, DEFAULT_SHORTCUTS)?.focusRegion).toEqual(
    focusChord,
  );
});
