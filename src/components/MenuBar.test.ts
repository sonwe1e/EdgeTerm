import { act, createElement as h, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IS_MAC } from "../platform";
import { useStore } from "../store";
import { ContextMenu } from "./ContextMenu";
import { MenuBar } from "./MenuBar";

// The system opener is the only outside boundary the Help menu crosses; a
// failing one has to reach the user instead of the console.
const openUrl = vi.fn<(url: string) => Promise<void>>();
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: (url: string) => openUrl(url) }));

// Only the native window boundary is replaced. Alt tracking, document
// capture/bubble ordering, menu focus and menu dismissal are production code.
// The close control rejects with the structured AppError shape Tauri sends.
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    isFullscreen: async () => false,
    isMaximized: async () => false,
    onResized: async () => () => {},
    setTitle: async () => {},
    close: async () => {
      throw { code: "io", message: "window is busy" };
    },
  }),
}));

const initial = useStore.getState();
let host: HTMLDivElement;
let root: Root;
const noop = () => {};

function Fixture() {
  const [contextOpen, setContextOpen] = useState(false);
  return h(
    "div",
    null,
    h(MenuBar, {
      onNewSession: noop,
      onFind: noop,
      onFindNext: noop,
      onCommandPalette: noop,
      onSwitchSession: noop,
      onSnippets: noop,
      broadcast: false,
      onBroadcast: noop,
      onReviewBroadcast: noop,
      onFontSettings: noop,
      onSettings: noop,
      onKeyboardShortcuts: noop,
      onCheckForUpdates: noop,
      onAbout: noop,
    }),
    h("textarea", {
      "aria-label": "Terminal input",
      onKeyDown: (event) => {
        // A terminal/application that already owns its function key.
        if (event.key === "F10") event.preventDefault();
      },
      onContextMenu: (event) => {
        event.preventDefault();
        setContextOpen(true);
      },
    }),
    h("button", { id: "outside" }, "Outside"),
    contextOpen &&
      h(ContextMenu, {
        x: 100,
        y: 100,
        items: [{ label: "Copy" }],
        onClose: () => setContextOpen(false),
      }),
  );
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  useStore.setState({ ...initial, language: "en", tabs: [], activeId: null }, true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(h(Fixture)));
  act(() => host.querySelector("textarea")!.focus());
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useStore.setState(initial, true);
  vi.clearAllTimers();
  vi.useRealTimers();
});

function key(type: "keydown" | "keyup", value: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent(type, {
    bubbles: true,
    cancelable: true,
    key: value,
    ...options,
  });
  act(() => {
    document.activeElement!.dispatchEvent(event);
    vi.advanceTimersByTime(20);
  });
  return event;
}

function plainAlt() {
  key("keydown", "Alt", { altKey: true });
  key("keyup", "Alt");
}

/** Opens a top-level menu by name, the way a keyboard user reaches it. */
function openMenuNamed(name: string) {
  plainAlt();
  const title = [...host.querySelectorAll<HTMLElement>('[id^="menu-title-"]')].find(
    (element) => element.textContent?.trim() === name,
  );
  expect(title, `the menubar has a ${name} menu`).toBeTruthy();
  // Arrow navigation only steps between titles while a title has focus;
  // after Alt the focus sits inside the first dropdown.
  act(() => title!.focus());
  key("keydown", "ArrowDown");
  return title!;
}

function openContext() {
  act(() => {
    host.querySelector("textarea")!.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: 2,
      }),
    );
  });
  act(() => vi.advanceTimersByTime(20));
  expect(document.activeElement?.closest(".context-menu")).not.toBeNull();
}

it("reports a Help link the system could not open", async () => {
  openUrl.mockRejectedValue(new Error("no default browser"));
  openMenuNamed("Help");
  const entry = [...host.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (element) => element.textContent?.trim() === "Tutorial",
  );
  expect(entry, "the Help menu lists Tutorial").toBeTruthy();
  await act(async () => {
    entry!.click();
    await Promise.resolve();
  });
  // The status bar's error, not a console line the user never sees.
  expect(useStore.getState().error).toContain("no default browser");
  expect(openUrl).toHaveBeenCalledTimes(1);
});

const menubarOpen = () =>
  host.querySelector("#menu-title-0")?.getAttribute("aria-expanded") === "true";

it.each(["Escape", "outside pointer"] as const)(
  "lets the first plain Alt open the menubar after context-menu Alt and %s dismissal",
  (dismiss) => {
    openContext();
    plainAlt();
    expect(host.querySelector(".context-menu")).not.toBeNull();
    expect(menubarOpen()).toBe(false);

    if (dismiss === "Escape") key("keydown", "Escape");
    else
      act(() => {
        const outside = host.querySelector<HTMLButtonElement>("#outside")!;
        outside.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
        outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
        outside.focus();
      });
    expect(host.querySelector(".context-menu")).toBeNull();
    plainAlt();
    expect(menubarOpen()).toBe(true);
    expect(document.activeElement?.closest(".menubar .menu-dropdown")).not.toBeNull();
  },
);

it("keeps an Alt pointer gesture in the terminal and still accepts the next plain Alt", () => {
  key("keydown", "Alt", { altKey: true });
  act(() =>
    host
      .querySelector("textarea")!
      .dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, altKey: true })),
  );
  key("keyup", "Alt");
  expect(menubarOpen()).toBe(false);
  plainAlt();
  expect(menubarOpen()).toBe(true);
});

it("clears an Alt hold begun outside but released inside the context menu", () => {
  key("keydown", "Alt", { altKey: true });
  openContext();
  key("keyup", "Alt");
  act(() => {
    const outside = host.querySelector<HTMLButtonElement>("#outside")!;
    outside.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    outside.focus();
  });
  expect(host.querySelector(".context-menu")).toBeNull();
  plainAlt();
  expect(menubarOpen()).toBe(true);
});

it("leaves F10 to an open context menu or an application that prevented it", () => {
  openContext();
  key("keydown", "F10");
  expect(menubarOpen()).toBe(false);
  expect(host.querySelector(".context-menu")).not.toBeNull();
  key("keydown", "Escape");
  const claimed = key("keydown", "F10");
  expect(claimed.defaultPrevented).toBe(true);
  expect(menubarOpen()).toBe(false);
});

it("toggles an open menubar closed on Alt and displays the Saved Commands shortcut", () => {
  openMenuNamed("View");
  const snippetsRow = [...host.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((element) =>
    element.textContent?.includes("Saved Commands"),
  );
  expect(snippetsRow, "View menu lists Saved Commands").toBeTruthy();
  expect(snippetsRow!.querySelector(".menu-shortcut")?.textContent?.trim()).toBeTruthy();
  plainAlt();
  expect(host.querySelector(".menubar .menu-dropdown")).toBeNull();
});

it("steps to the neighbouring menu with Left/Right from inside an open dropdown", () => {
  plainAlt();
  const titles = [...host.querySelectorAll<HTMLButtonElement>('[id^="menu-title-"]')];
  expect(titles[0].getAttribute("aria-expanded")).toBe("true");
  // Focus starts on the first entry of the open menu.
  expect(document.activeElement?.closest(".menubar .menu-dropdown")).not.toBeNull();

  // Right used to fall out of the key switch and do nothing at the top level,
  // leaving a keyboard reader inside one menu with no way across.
  key("keydown", "ArrowRight");
  expect(titles[1].getAttribute("aria-expanded")).toBe("true");
  expect(titles[0].getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(titles[1]);

  // Down enters the new panel; Left then steps back to the first menu.
  key("keydown", "ArrowDown");
  expect(document.activeElement?.closest(".menubar .menu-dropdown")).not.toBeNull();
  key("keydown", "ArrowLeft");
  expect(titles[0].getAttribute("aria-expanded")).toBe("true");
  expect(titles[1].getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(titles[0]);
});

it("returns focus to where the bar was entered, not to the previous menu title", () => {
  const textarea = host.querySelector("textarea")!;
  plainAlt();
  const [firstTitle, secondTitle] = [
    ...host.querySelectorAll<HTMLButtonElement>('[id^="menu-title-"]'),
  ];
  // Stand on the open menu's title, which is where Escape leaves the keyboard.
  act(() => firstTitle.focus());
  expect(document.activeElement).toBe(firstTitle);

  // Arrow-stepping along the bar must not replace the place a command sends
  // focus back to: before the fix it recorded the *menu title* as the return
  // target, so running a command afterwards did not return to the terminal.
  key("keydown", "ArrowRight");
  expect(secondTitle.getAttribute("aria-expanded")).toBe("true");
  key("keydown", "ArrowDown");
  key("keydown", "Enter");
  expect(document.activeElement).toBe(textarea);
});

it.skipIf(IS_MAC)("reports a structured window failure instead of an object string", async () => {
  // The close control rejects with Tauri's AppError object, which is not an
  // Error instance; `String(error)` used to show "[object Object]".
  const icon = host.querySelector<HTMLElement>(".menubar-icon")!;
  await act(async () => {
    icon.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 2 }),
    );
    await Promise.resolve();
  });
  expect(useStore.getState().error).toContain("window is busy");
  expect(useStore.getState().error).not.toContain("[object Object]");
});
