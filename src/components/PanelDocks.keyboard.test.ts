import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";

import { DOCK_SPLITS_KEY } from "../persistKeys";
import { DockArea } from "./PanelDocks";

// A keyboard user resizes a dock boundary with the arrow keys (Splitter.tsx).
// DockArea's split frame used to depend on `splitDrag`, which only a pointer
// drag creates, so the arrows moved nothing and the arrangement never changed.

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("commits a dock split step from the keyboard without a pointer drag", () => {
  act(() =>
    root.render(
      h(DockArea, {
        dock: "bottom",
        panels: ["sessions", "sender"],
        size: 240,
        render: () => null,
      }),
    ),
  );
  const dock = host.querySelector<HTMLElement>('[data-dock="bottom"]')!;
  // jsdom has no layout: the dock has no measured extent unless it is stubbed,
  // and the keyboard step is in pixels of that extent.
  Object.defineProperty(dock, "clientWidth", { configurable: true, value: 400 });
  const splitter = host.querySelector<HTMLElement>(".splitter")!;
  act(() =>
    splitter.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
    ),
  );

  const stored = JSON.parse(localStorage.getItem(DOCK_SPLITS_KEY) ?? "null") as {
    bottom?: Record<string, number>;
  } | null;
  expect(stored?.bottom, "the keyboard step changed the dock's split").toBeTruthy();
  // ArrowRight moves the boundary towards the panel after it: the first panel
  // grows and the second shrinks by the same step.
  expect(stored!.bottom!.sessions).toBeGreaterThan(stored!.bottom!.sender);
  expect(stored!.bottom!.sessions + stored!.bottom!.sender).toBeCloseTo(2);
});

it("does not stretch a dock beyond the minimum slot size from the keyboard", () => {
  act(() =>
    root.render(
      h(DockArea, {
        dock: "bottom",
        panels: ["sessions", "sender"],
        size: 240,
        render: () => null,
      }),
    ),
  );
  const dock = host.querySelector<HTMLElement>('[data-dock="bottom"]')!;
  Object.defineProperty(dock, "clientWidth", { configurable: true, value: 160 });
  const splitter = host.querySelector<HTMLElement>(".splitter")!;
  const press = (key: string) =>
    act(() =>
      splitter.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      ),
    );
  // 160px split two ways leaves 80px per panel; MIN_SLOT_PX is 72, so only one
  // 8px step fits before the clamp. The extra presses must not cross it.
  for (let i = 0; i < 6; i += 1) press("ArrowRight");
  const stored = JSON.parse(localStorage.getItem(DOCK_SPLITS_KEY) ?? "null") as {
    bottom?: Record<string, number>;
  } | null;
  const weights = stored!.bottom!;
  const share = (weights.sessions / (weights.sessions + weights.sender)) * 160;
  // The clamp stops the growing panel at 160 - MIN_SLOT_PX (88px); six further
  // presses must not cross it.
  expect(share).toBeCloseTo(160 - 72, 1);
  expect(share).toBeGreaterThanOrEqual(72);
});
