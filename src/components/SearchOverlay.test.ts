import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { useStore, type Tab } from "../store";
import { SearchOverlay } from "./SearchOverlay";

// The find box is one surface shared by every tab. It used to outlive the
// terminal it was opened over: with no terminal (or a file-only tab) it stayed
// "open" invisibly, so the next terminal tab showed a box nobody had asked
// for; and a tab switch re-focused its query, taking the keyboard from the
// terminal the reader had just switched to.
const initialState = useStore.getState();
let root: Root | null = null;

const tab = (id: string, kind: "ssh" | "sftp" = "ssh") =>
  ({
    info: { id, kind, name: id, protocol: kind, address: "host:22" },
    profile: { id, name: id, kind },
    number: 1,
    ordinal: 0,
    state: "connected",
    commandActivity: "idle",
    activityKind: "command",
    paneId: "pane-1",
    directories: { terminal: "/srv", filer: "/data" },
  }) as unknown as Tab;

const mount = (onClose: () => void) => {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(h(SearchOverlay, { onClose }));
  });
};

const queryInput = () => document.querySelector<HTMLInputElement>(".terminal-search input");

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  useStore.setState({ ...initialState, language: "en", tabs: [], activeId: null }, true);
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  document.body.textContent = "";
  useStore.setState(initialState, true);
});

it("closes itself when there is no terminal to search", () => {
  const onClose = vi.fn();

  mount(onClose);

  // Pressing the find shortcut on an empty workspace must not leave the box
  // open in state for the next opened terminal to reveal.
  expect(onClose).toHaveBeenCalled();
});

it("closes itself when the active tab has no terminal", () => {
  const onClose = vi.fn();
  useStore.setState({ tabs: [tab("ftp", "sftp")], activeId: "ftp" });

  mount(onClose);

  expect(onClose).toHaveBeenCalled();
});

it("focuses the query when it opens over a terminal", () => {
  const onClose = vi.fn();
  useStore.setState({ tabs: [tab("a")], activeId: "a" });

  mount(onClose);

  expect(onClose).not.toHaveBeenCalled();
  expect(queryInput()).not.toBeNull();
  expect(document.activeElement).toBe(queryInput());
});

it("leaves the keyboard to the terminal after a tab switch", () => {
  const onClose = vi.fn();
  useStore.setState({ tabs: [tab("a"), tab("b")], activeId: "a" });
  mount(onClose);
  expect(onClose).not.toHaveBeenCalled();

  // The reader switched tabs: the keyboard now belongs to whatever they moved
  // to (here, another field), and the find box must not reclaim it.
  const elsewhere = document.createElement("input");
  document.body.append(elsewhere);
  act(() => elsewhere.focus());
  act(() => useStore.setState({ activeId: "b" }));

  expect(onClose).toHaveBeenCalled();
  expect(document.activeElement).toBe(elsewhere);
});
