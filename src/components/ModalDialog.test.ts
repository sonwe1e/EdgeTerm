import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";

import { ModalDialog } from "./ModalDialog";

// jsdom has no showModal, so this exercises ModalDialog's documented fallback
// path (the one WebView2-era fallbacks use); focus ownership and the opener
// hand-back are the primitive's own code, not the native dialog's.

let host: HTMLDivElement;
let root: Root;
let opener: HTMLButtonElement;

function mount(open: boolean) {
  act(() =>
    root.render(
      h(
        ModalDialog,
        { open, onClose: () => {} },
        h("button", { id: "inside", type: "button" }, "Inside"),
      ),
    ),
  );
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  opener = document.createElement("button");
  opener.textContent = "Open";
  document.body.append(host, opener);
  root = createRoot(host);
  // Open once with no opener focus: the element ref callback records <body>
  // for this cycle, which is exactly the stale value the fix must replace.
  mount(false);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  opener.remove();
});

it("re-captures the opener on every open, not only the first mount", () => {
  // The palette stays mounted for the window's life, so its dialog element is
  // never re-created: the ref callback that records the opener runs once.
  // Without a capture on each open, closing handed focus to <body> instead of
  // the control the reader used to open the palette.
  act(() => opener.focus());
  expect(document.activeElement).toBe(opener);

  mount(true);
  expect(document.activeElement).not.toBe(opener);

  mount(false);
  expect(document.activeElement).toBe(opener);
});

it("keeps the opener current across a second open with a different one", () => {
  const second = document.createElement("button");
  second.textContent = "Another";
  document.body.append(second);
  try {
    act(() => opener.focus());
    mount(true);
    mount(false);
    expect(document.activeElement).toBe(opener);

    // A later open from another control must come back to that control, not
    // to the one from the previous cycle.
    act(() => second.focus());
    mount(true);
    mount(false);
    expect(document.activeElement).toBe(second);
  } finally {
    second.remove();
  }
});
