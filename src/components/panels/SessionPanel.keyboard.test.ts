// IX-02 — the session tree is a keyboard-driven composite widget (role="tree",
// one Tab stop, aria-activedescendant), but its inline edit/delete buttons
// only answered onMouseDown and the tree had no menu key, so a keyboard user
// could connect a saved session yet never edit, duplicate, move or delete one.
// The regression: the menu key (and Shift+F10) opens the row menu, and the
// inline buttons answer a click while staying out of the Tab order.
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../platform", () => ({ HAS_TRAY: true, IS_MAC: false, IS_WINDOWS: true }));
vi.mock("../../nativeDialog", () => ({
  ask: vi.fn(async () => true),
  open: vi.fn(),
  save: vi.fn(),
}));
vi.mock("../../api", async (original) => ({
  ...(await original<typeof import("../../api")>()),
  closeSession: vi.fn(async () => {}),
  listSenderCommands: vi.fn(async () => []),
  deleteProfile: vi.fn(async () => {}),
}));

import * as api from "../../api";
import { useStore } from "../../store";
import type { SessionProfile } from "../../types";
import { SessionPanel, listConjunction } from "./SessionPanel";

const initialState = useStore.getState();
let host: HTMLDivElement;
let root: Root;

const profile = (id: string, name: string): SessionProfile => ({
  id,
  name,
  kind: "ssh",
  host: "10.0.1.11",
  port: 22,
  username: "deploy",
});

const profiles = [profile("p1", "web-prod-01"), profile("p2", "db-prod-01")];
const rowId = (id: string) => `session-row-${encodeURIComponent(id)}`;

const mount = (onEditProfile = vi.fn()) => {
  act(() => {
    root.render(h(SessionPanel, { onEditProfile, onNewSession: vi.fn() }));
  });
  return onEditProfile;
};

const tree = () => host.querySelector<HTMLDivElement>('.panel-body[role="tree"]')!;
const profileRow = (id: string) => host.querySelector<HTMLElement>(`#${rowId(id)}`)!;
const menuItems = () =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map(
    (element) => element.textContent?.trim() ?? "",
  );

/** A pointer press on a row marks it active and keeps the tree focused. */
const pressRow = (id: string) =>
  act(() => {
    profileRow(id).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  });
/** A key pressed while the tree itself holds focus, the way a user's is. */
const treeKey = (init: KeyboardEventInit) =>
  act(() => {
    tree().dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
    );
  });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  localStorage.clear();
  // jsdom implements neither of these; the tree scrolls the active row into
  // view and the panel measures nothing, so both are stubbed.
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  useStore.setState(
    { ...initialState, language: "en", profiles, groups: [], tabs: [], activeId: null },
    true,
  );
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("Session tree keyboard equivalence (IX-02)", () => {
  it("opens the row menu on the menu key and on Shift+F10", () => {
    mount();
    pressRow("p1");
    expect(tree().getAttribute("aria-activedescendant")).toBe(rowId("p1"));

    treeKey({ key: "ContextMenu" });
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(menuItems().some((label) => /Edit/.test(label))).toBe(true);
    expect(menuItems().some((label) => /Delete/.test(label))).toBe(true);

    // Dismiss and reach the same menu through Shift+F10.
    treeKey({ key: "Escape" });
    treeKey({ key: "F10", shiftKey: true });
    expect(menuItems().some((label) => /Edit/.test(label))).toBe(true);
  });

  it("activates the inline edit button on a click, keeping it out of the Tab order", () => {
    const onEditProfile = mount();
    pressRow("p1");

    const buttons = [
      ...profileRow("p1").querySelectorAll<HTMLButtonElement>("button.panel-action"),
    ];
    expect(buttons).toHaveLength(2);
    for (const button of buttons) expect(button.tabIndex).toBe(-1);

    const edit = buttons.find((button) => button.getAttribute("aria-label") === "Edit")!;
    act(() => {
      edit.click();
    });
    expect(onEditProfile).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }));
  });

  it("explains why public-key setup is disabled before the session is connected", () => {
    // The entry waits for the profile's own live SSH session. It is disabled
    // rather than hidden, and a disabled entry cannot be focused, so the
    // reason rides on its tooltip instead of a status line.
    mount();
    pressRow("p1");
    treeKey({ key: "ContextMenu" });
    const disabled = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:disabled'),
    ];
    expect(disabled).toHaveLength(1);
    expect(disabled[0].textContent).toContain("Set Up Public-Key Login");
    expect(disabled[0].getAttribute("title"), "the disabled entry says why").toBeTruthy();
  });

  it("reaches delete from the keyboard through the row menu, not only the mouse", async () => {
    mount();
    pressRow("p1");
    treeKey({ key: "ContextMenu" });

    const deleteItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (element) => /Delete/.test(element.textContent?.trim() ?? ""),
    )!;
    await act(async () => {
      deleteItem.click();
    });

    // The confirmation path starts: the scoped-command lookup runs and the
    // delete confirmation dialog takes over.
    expect(api.listSenderCommands).toHaveBeenCalled();
  });
});

describe("session filter keyboard hand-off", () => {
  const filterInput = () => host.querySelector<HTMLInputElement>(".panel-filter input")!;

  it.each(["ArrowDown", "Enter"] as const)("moves from the filter into the tree on %s", (key) => {
    mount();
    act(() => filterInput().focus());
    act(() =>
      filterInput().dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      ),
    );
    // The query stays, but the keyboard is now on the tree it filters; the
    // field used to swallow both keys, leaving Tab as the only way in.
    expect(document.activeElement).toBe(tree());
    expect(tree().getAttribute("aria-activedescendant")).toBeTruthy();
  });

  it("leaves an IME's Enter to the input method", () => {
    mount();
    act(() => filterInput().focus());
    act(() =>
      filterInput().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
          isComposing: true,
        }),
      ),
    );
    expect(document.activeElement).toBe(filterInput());
  });
});

describe("deletion summary conjunction", () => {
  it("uses the interface language's own list conjunction", () => {
    // The prompt used to join with a literal " and " even in Chinese, where it
    // glued 中文 fragments with an English word.
    expect(listConjunction("zh-CN", ["2 个会话", "1 个分组"])).not.toContain(" and ");
    expect(listConjunction("en", ["2 sessions", "1 subgroup"])).toContain(" and ");
    expect(listConjunction("en", ["only one"])).toBe("only one");
    expect(listConjunction("en", [])).toBe("");
  });
});
