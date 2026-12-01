import { describe, expect, it } from "vitest";

import type { SplitterRect } from "../layout";
import { boundaryOffsetPx, boundaryPercent } from "./Workspace";

// layoutRects reports the tree in fractions of the workspace (layout.ts).
// Workspace used to divide that fraction by the measured pixel size again, so
// aria-valuenow was always 0 and the drag readout always 0px/1px.
const row: SplitterRect = {
  path: [],
  index: 0,
  direction: "row",
  rect: { x: 0.5, y: 0, w: 0, h: 1 },
  extent: 1,
};
const column: SplitterRect = {
  path: [],
  index: 0,
  direction: "column",
  rect: { x: 0, y: 0.25, w: 1, h: 0 },
  extent: 1,
};

describe("pane splitter values", () => {
  it("announces the boundary's share straight from the fraction", () => {
    expect(boundaryPercent(row)).toBe(50);
    expect(boundaryPercent(column)).toBe(25);
  });

  it("turns the boundary into pixels of the measured workspace for the readout", () => {
    expect(boundaryOffsetPx(row, { width: 900, height: 600 })).toBe(450);
    expect(boundaryOffsetPx(column, { width: 900, height: 600 })).toBe(150);
  });

  it("reads a nested boundary in workspace coordinates", () => {
    const nested: SplitterRect = {
      ...row,
      rect: { x: 0.75, y: 0.5, w: 0, h: 0.5 },
    };
    expect(boundaryPercent(nested)).toBe(75);
    expect(boundaryOffsetPx(nested, { width: 800, height: 600 })).toBe(600);
  });
});
