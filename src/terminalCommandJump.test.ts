import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./platform", () => ({ HAS_TRAY: true, IS_MAC: false, IS_WINDOWS: true }));

import { TerminalController } from "./terminal";

// Command starts are recorded as 0-based buffer rows (the gutter marks them by
// buffer row), while `scrollToLine` and the gutter's numbering speak display
// lines, which count the rows xterm has trimmed off the top. The jump used to
// pass the buffer row straight through, so once the scrollback had trimmed the
// landing was `firstLineNumber` rows too high - at the very top of the buffer
// for a command near the live end.
const controllers: TerminalController[] = [];

function createController(scrollback: number, onDispose?: () => void) {
  const controller = new TerminalController(
    "command-jump-test",
    {
      onDispose,
      onData() {},
      onResize() {},
      onStatus() {},
      onCommand() {},
      onCommandState() {},
      suggest: () => [],
      forgetSuggestion() {},
    },
    13,
    scrollback,
  );
  controllers.push(controller);
  return controller;
}

const write = (controller: TerminalController, text: string) =>
  new Promise<void>((resolve) => controller.term.write(text, resolve));

const failingCommand = async (controller: TerminalController) => {
  await write(controller, "\x1b]133;C\x07");
  await write(controller, "false\r\n");
  await write(controller, "\x1b]133;D;7\x07");
};

const visible = (controller: TerminalController, row: number) => {
  const buffer = controller.term.buffer.active;
  return row >= buffer.viewportY && row < buffer.viewportY + controller.term.rows;
};

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
});

describe("command jumps", () => {
  it("cancels replaced and pending highlights, including on repeated disposal", async () => {
    const onDispose = vi.fn();
    const controller = createController(200, onDispose);
    await write(controller, "warning first\r\nwarning second\r\n$ ");
    const scheduled = vi.spyOn(window, "setTimeout");
    const cancelled = vi.spyOn(window, "clearTimeout");
    try {
      const jump = () => {
        scheduled.mockClear();
        expect(controller.jumpToWatchMark(-1)).toBe(true);
        const index = scheduled.mock.calls.findIndex(([, delay]) => delay === 1200);
        expect(index).toBeGreaterThanOrEqual(0);
        return scheduled.mock.results[index].value;
      };
      const first = jump();
      const second = jump();
      expect(cancelled).toHaveBeenCalledWith(first);
      expect(cancelled).not.toHaveBeenCalledWith(second);
      controller.dispose();
      controller.dispose();
      expect(cancelled).toHaveBeenCalledWith(second);
      expect(onDispose).toHaveBeenCalledTimes(1);
    } finally {
      scheduled.mockRestore();
      cancelled.mockRestore();
    }
  });

  it("lands on the failed command after the scrollback trimmed", async () => {
    const controller = createController(200);
    // Fill the scrollback so the numbering has moved away from 1.
    await write(controller, "filler\r\n".repeat(400));
    await failingCommand(controller);
    // Push the command up from the live end, which is where the reader jumps
    // from.
    await write(controller, "tail\r\n".repeat(30));

    const buffer = controller.term.buffer.active;
    const [failed] = controller.failedCommandLines();
    expect(failed, "one failing command").toBeGreaterThan(controller.term.rows);
    expect(buffer.baseY, "the buffer is scrolled up").toBeGreaterThan(0);

    expect(controller.jumpToFailedCommand(-1)).toBe(true);

    expect(buffer.viewportY).toBe(Math.min(failed, buffer.baseY));
    expect(visible(controller, failed), "the failed command is on screen").toBe(true);
  });

  it("starts a new walk after the reader has moved or typed", async () => {
    const controller = createController(300);
    await write(controller, "first\r\n".repeat(40));
    await failingCommand(controller);
    await write(controller, "middle\r\n".repeat(40));
    await failingCommand(controller);
    await write(controller, "last\r\n".repeat(40));

    const failures = controller.failedCommandLines();
    expect(failures.length).toBe(2);
    const later = failures[1];
    const buffer = controller.term.buffer.active;

    // "Previous" from the bottom lands on the later failure.
    expect(controller.jumpToFailedCommand(-1)).toBe(true);
    expect(buffer.viewportY).toBe(Math.min(later, buffer.baseY));

    // Back to the live end: the next walk starts from the cursor again, not
    // from the stale landing, or it skips back to the earlier failure.
    controller.scrollToBottom();
    expect(controller.jumpToFailedCommand(-1)).toBe(true);
    expect(buffer.viewportY).toBe(Math.min(later, buffer.baseY));

    // Typing a new command line ends the walk the same way.
    controller.term.input("\r");
    expect(controller.jumpToFailedCommand(-1)).toBe(true);
    expect(buffer.viewportY).toBe(Math.min(later, buffer.baseY));
  });

  it("starts a new walk from the view the reader scrolled to", async () => {
    // A wheel, a scrollbar drag and Shift+PageUp all reach `onScroll`, not the
    // typing path: only the scroll hook can tell the walk the reader moved.
    // Without it, `commandJumpLine` kept pointing at the old landing and the
    // next walk continued from there, skipping everything scrolled past.
    const controller = createController(300);
    await write(controller, "first\r\n".repeat(40));
    await failingCommand(controller);
    await write(controller, "middle\r\n".repeat(40));
    await failingCommand(controller);
    await write(controller, "last\r\n".repeat(40));

    const failures = controller.failedCommandLines();
    expect(failures.length).toBe(2);
    const [earlier, later] = failures;
    const buffer = controller.term.buffer.active;

    // The jump lands on the later failure, with the viewport on it.
    expect(controller.jumpToFailedCommand(-1)).toBe(true);
    expect(buffer.viewportY).toBe(Math.min(later, buffer.baseY));

    // A second jump without any scrolling continues from the landing: the
    // jump's own scroll must not be mistaken for the reader moving.
    expect(controller.jumpToFailedCommand(-1)).toBe(true);
    expect(buffer.viewportY).toBe(Math.min(earlier, buffer.baseY));

    // Scrolled back to a place between the two failures: the walk restarts
    // from what is on screen, so "next" is the later failure again. The stale
    // landing (that same later failure) would answer "nothing after it".
    controller.term.scrollToLine(earlier + 5);
    expect(buffer.viewportY, "the reader scrolled between the failures").toBe(earlier + 5);
    expect(controller.jumpToFailedCommand(1)).toBe(true);
    expect(buffer.viewportY).toBe(Math.min(later, buffer.baseY));

    // Scrolled down to the live end: "previous" is the newest failure again,
    // exactly as the cursor walk starts when output has pushed the view.
    controller.term.scrollToLine(buffer.baseY);
    expect(buffer.viewportY).toBe(buffer.baseY);
    expect(controller.jumpToFailedCommand(-1)).toBe(true);
    expect(buffer.viewportY).toBe(Math.min(later, buffer.baseY));
  });
});
