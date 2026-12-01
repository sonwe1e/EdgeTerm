import { afterEach, expect, it, vi } from "vitest";

vi.mock("./platform", () => ({ HAS_TRAY: true, IS_MAC: false, IS_WINDOWS: true }));

import { TerminalController } from "./terminal";

// Line spacing is a display preference from the store, applied by an effect in
// TerminalPane. On first mount that effect runs before `setVisible(true)`,
// which stages font changes until the renderer can measure them. The staging
// area dropped `lineHeight`, so every persisted line height fell back to the
// constructor's 1.25 on any tab that was created hidden (all but the first).
const controllers: TerminalController[] = [];

function createController() {
  const controller = new TerminalController(
    "line-height-test",
    {
      onData() {},
      onResize() {},
      onStatus() {},
      onCommand() {},
      onCommandState() {},
      suggest: () => [],
      forgetSuggestion() {},
    },
    13,
    100,
  );
  controllers.push(controller);
  return controller;
}

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
});

it("applies a line height staged while the terminal was hidden", () => {
  const controller = createController();
  expect(controller.term.options.lineHeight, "the constructor default").toBe(1.25);

  controller.setLineHeight(1.4);
  expect(controller.term.options.lineHeight, "not applied before showing").toBe(1.25);

  controller.setVisible(true);
  expect(controller.term.options.lineHeight).toBe(1.4);
});

it("applies size, family and line height staged together", () => {
  const controller = createController();

  controller.setFontSize(15);
  controller.setLineHeight(1);
  controller.setFontFamily("monospace");
  controller.setVisible(true);

  expect(controller.term.options.fontSize).toBe(15);
  expect(controller.term.options.fontFamily).toBe("monospace");
  expect(controller.term.options.lineHeight).toBe(1);
});

it("applies a later line height while visible without a show boundary", () => {
  const controller = createController();
  controller.setVisible(true);

  controller.setLineHeight(1.55);

  expect(controller.term.options.lineHeight).toBe(1.55);
});
