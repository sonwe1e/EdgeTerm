import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./platform", () => ({ HAS_TRAY: true, IS_MAC: true, IS_WINDOWS: false }));

import { TerminalController } from "./terminal";

const controllers: TerminalController[] = [];

function createController(scrollback: number) {
  const controller = new TerminalController(
    "gutter-test",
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
    scrollback,
  );
  controllers.push(controller);
  return controller;
}

function write(controller: TerminalController, text: string): Promise<void> {
  return new Promise((resolve) => controller.term.write(text, resolve));
}

function row(controller: TerminalController, index: number): string {
  return controller.term.buffer.active.getLine(index)?.translateToString(true) ?? "";
}

/** Paint the private DOM gutter without opening a renderer in jsdom. */
function gutterRows(controller: TerminalController): HTMLElement[] {
  const internals = controller as unknown as {
    gutter: HTMLElement | null;
    host: HTMLElement | null;
    lineGutter: { cellHeight: number; syncGutter: () => void };
  };
  internals.gutter ??= document.createElement("div");
  internals.host ??= document.createElement("div");
  internals.lineGutter.cellHeight = 16;
  internals.lineGutter.syncGutter();
  return Array.from(internals.gutter.querySelectorAll<HTMLElement>(".gutter-row"));
}

function gutterLine(rows: HTMLElement[], index: number): string {
  return rows[index]?.querySelector(".gutter-line")?.textContent ?? "";
}

function expectGutterContentHidden(rows: HTMLElement[]) {
  for (const row of rows) {
    expect(row.querySelector(".gutter-line")?.textContent).toBe("");
    expect(row.querySelector(".gutter-time")?.textContent).toBe("");
  }
}

/** `line 1` … `line n`, one per row, as a single chunk of output. */
function lines(from: number, to: number): string {
  let out = "";
  for (let i = from; i <= to; i += 1) out += `line ${i}\r\n`;
  return out;
}

/** The gutter's line metadata (private). */
function metadata(controller: TerminalController) {
  const internals = (controller as unknown as { lineGutter: unknown }).lineGutter as {
    firstLineNumber: number;
    lineTimes: number[];
    lineTimesStart: number;
  };
  return {
    first: internals.firstLineNumber,
    start: internals.lineTimesStart,
    held: internals.lineTimes.length,
    times: internals.lineTimes,
  };
}

/** The time recorded for each non-blank row, by the row's text. */
function recordedTimes(controller: TerminalController): Map<string, number> {
  const { start, times } = metadata(controller);
  const found = new Map<string, number>();
  for (let i = 0; i < controller.term.buffer.active.length; i += 1) {
    const text = row(controller, i);
    if (text) found.set(text, times[start + i]);
  }
  return found;
}

/** Every row still in the buffer carries the number it was written under. */
function expectNumbering(controller: TerminalController) {
  const { first } = metadata(controller);
  const buf = controller.term.buffer.active;
  for (let i = 0; i < buf.length; i += 1) {
    const text = row(controller, i);
    if (text) expect(text).toBe(`line ${first + i}`);
  }
}

afterEach(() => {
  vi.useRealTimers();
  for (const controller of controllers.splice(0)) controller.dispose();
});

it("tells the find box and the gutter when older history is re-inserted", async () => {
  const controller = createController(100);
  await write(controller, "one\r\ntwo\r\n");
  const internals = controller as unknown as {
    lineGutter: { firstLineNumber: number; invalidateGutter: () => void };
    searchController: { bufferChanged: () => void };
    noteColdHistoryPrepended: (rows: number) => void;
  };
  const before = internals.lineGutter.firstLineNumber;
  let invalidated = 0;
  internals.searchController.bufferChanged = () => {
    invalidated += 1;
  };

  internals.noteColdHistoryPrepended(4);

  // The re-inserted rows predate the current first line number, and they
  // arrived without a parse: without the invalidation the find box's
  // highlights would paint one line off and the new rows would never be
  // counted, while its own hint says to scroll up for more matches.
  expect(internals.lineGutter.firstLineNumber).toBe(before - 4);
  expect(invalidated, "the find box was told the buffer changed").toBe(1);
});
describe("gutter line numbering", () => {
  it("does not match a produced blank line with unused screen padding during reflow", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(5000);
    const controller = createController(100);
    controller.term.resize(20, 10);
    vi.setSystemTime(10000);
    await write(controller, "abcdefghijklmnop\r\n\r\nprompt>");
    const blankTime = metadata(controller).times[1];
    vi.setSystemTime(20000);
    controller.term.resize(10, 10);
    expect(metadata(controller).times[2]).toBe(blankTime);
  });
  it("keeps history warning jumps on the same message across width changes", async () => {
    const c = createController(100);
    c.term.resize(32, 4);
    await write(c, "abcdefghijklmnop\r\nwarning!\r\n");
    await write(c, "ok\r\n".repeat(12));
    expect(c.watchMarkLines()).toEqual([2]);
    c.term.resize(10, 4);
    expect(c.watchMarkLines()).toEqual([3]);
    expect(row(c, 2)).toBe("warning!");
    c.term.resize(32, 4);
    expect(c.watchMarkLines()).toEqual([2]);
  });

  it("dates new blank rows skipped by cursor-addressed ConPTY output", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(10000);
    const controller = createController(100);
    await write(controller, "old\r\nprompt>");
    controller.term.resize(40, 20);
    vi.setSystemTime(15000);
    await write(controller, "\x1b[12;1H\n\x1b[1;1Hold\r\nprompt>");
    vi.setSystemTime(20000);
    await write(controller, "\x1b[3;1Hnew\x1b[5;1Hprompt>");
    expect(metadata(controller).times[3]).toBe(20000);
    expect(recordedTimes(controller).get("old")).toBe(10000);
  });
  it("moves the first line number when a reflow trims the oldest rows", async () => {
    const controller = createController(6);
    controller.term.resize(40, 3);
    const long = "x".repeat(38);
    const NEWLINE = String.fromCharCode(13, 10);
    for (let i = 0; i < 12; i++) await write(controller, long + NEWLINE);
    const before = metadata(controller).first;

    // Every 38-column line needs two rows at 20 columns, so xterm reflows and
    // pushes older rows off the top. Nothing reports that, so the numbering
    // has to notice: a stale number also mis-attributes OSC 7 cwd records.
    controller.term.resize(20, 3);
    expect(metadata(controller).first).toBeGreaterThan(before);
  });

  it("keeps the numbering still when a reflow fits the whole buffer", async () => {
    const controller = createController(200);
    controller.term.resize(40, 3);
    await write(controller, "short line\r\n");
    const before = metadata(controller).first;
    // Nothing is trimmed, so the top row keeps its number.
    controller.term.resize(20, 3);
    expect(metadata(controller).first).toBe(before);
  });
  it("keeps the newest occurrence of repeated lines when reflow trims old history", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(10000);
    const controller = createController(5);
    controller.term.resize(20, 3);
    for (let i = 1; i <= 12; i++) {
      vi.setSystemTime(10000 + i * 1000);
      await write(controller, "abcdefghijklmnop\r\n");
    }
    const latest = recordedTimes(controller).get("abcdefghijklmnop");
    controller.term.resize(10, 3);
    expect(recordedTimes(controller).get("klmnop")).toBe(latest);
  });
  it("does not date normal history from alternate-screen output or resize", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(10000);
    const controller = createController(100);
    controller.term.resize(20, 10);
    await write(controller, "abcdefghijklmnop\r\nsecond\r\n");
    const before = recordedTimes(controller);
    await write(controller, "\x1b[?1049h");
    vi.setSystemTime(20000);
    await write(controller, "app\r\nframe\r\n");
    controller.term.resize(10, 10);
    await write(controller, "\x1b[?1049l");
    expect(recordedTimes(controller).get("second")).toBe(before.get("second"));
    expect(recordedTimes(controller).get("klmnop")).toBe(before.get("abcdefghijklmnop"));
  });
  it("keeps timestamps when existing rows are repainted, while new output gets a new time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T10:00:00Z"));
    const controller = createController(100);
    await write(controller, "alpha\r\nbeta\r\nprompt>");
    const before = recordedTimes(controller);
    vi.setSystemTime(new Date("2026-01-01T11:00:00Z"));
    controller.term.resize(50, 20);
    await write(controller, "\x1b[Halpha\r\nbeta\r\nprompt>");
    expect(recordedTimes(controller).get("beta")).toBe(before.get("beta"));
    await write(controller, "\r\nnew output\r\n\r\n");
    expect(recordedTimes(controller).get("new output")).toBe(Date.now());
    expect(metadata(controller).times[4]).toBe(Date.now());
  });

  it("keeps the timestamp of a logical line when width changes reflow it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const controller = createController(100);
    controller.term.resize(20, 10);
    vi.setSystemTime(10000);
    await write(controller, "abcdefghijklmnop\r\n");
    vi.setSystemTime(20000);
    await write(controller, "second\r\n");
    const before = recordedTimes(controller);
    controller.term.resize(10, 10);
    expect(recordedTimes(controller).get("klmnop")).toBe(before.get("abcdefghijklmnop"));
    expect(recordedTimes(controller).get("second")).toBe(before.get("second"));
  });
  it("hides blank tail rows visited before the cursor moved up", async () => {
    const controller = createController(100);
    await write(controller, "\x1b[12;1H\n\x1b[5;1Hprompt>");
    expect(metadata(controller).held).toBeGreaterThan(12);

    let rows = gutterRows(controller);
    expect(gutterLine(rows, 1)).toBe("2"); // blank inside the produced span
    expect(gutterLine(rows, 4)).toBe("5"); // current cursor row
    expect(gutterLine(rows, 5)).toBe("");
    expect(gutterLine(rows, 12)).toBe("");
    expect(rows[4].classList.contains("is-cursor")).toBe(true);

    // Text below the cursor is still meaningful, even before it moves there.
    await write(controller, "\x1b[9;1Hkept\x1b[5;1H");
    rows = gutterRows(controller);
    expect(gutterLine(rows, 8)).toBe("9");
    expect(gutterLine(rows, 9)).toBe("");

    // Erasing that text, without a line feed or cursor movement, hides it.
    await write(controller, "\x1b[9;1H\x1b[2K\x1b[5;1H");
    rows = gutterRows(controller);
    expect(gutterLine(rows, 8)).toBe("");

    controller.term.resize(80, 30);
    rows = gutterRows(controller);
    expect(gutterLine(rows, 4)).toBe("5");
    expect(gutterLine(rows, 29)).toBe("");
  });

  it("hides interactive Agent rows without losing normal-buffer metadata", async () => {
    const controller = createController(100);
    await write(controller, "shell output\r\nagent output\r\n");
    const before = recordedTimes(controller);
    let rows = gutterRows(controller);
    expect(gutterLine(rows, 0)).toBe("1");
    const internals = controller as unknown as { commands: { aiTool: string | null } };

    // Agent TUIs may repaint in the normal buffer. The current viewport
    // doesn't move, so switching to and from Agent mode must bypass its
    // cached gutter view without relying on a manual invalidation.
    internals.commands.aiTool = "omp";
    rows = gutterRows(controller);
    expectGutterContentHidden(rows);
    expect(rows[0].classList.contains("is-empty")).toBe(true);

    await write(controller, "more agent output\r\n");
    rows = gutterRows(controller);
    expectGutterContentHidden(rows);

    internals.commands.aiTool = null;
    rows = gutterRows(controller);
    expect(gutterLine(rows, 0)).toBe("1");
    expect(gutterLine(rows, 1)).toBe("2");
    expect(recordedTimes(controller).get("shell output")).toBe(before.get("shell output"));
  });

  it("does not show alternate-screen rows after an interactive session ends", async () => {
    const controller = createController(100);
    await write(controller, "history\r\n");
    expect(gutterLine(gutterRows(controller), 0)).toBe("1");
    const internals = controller as unknown as { commands: { aiTool: string | null } };

    internals.commands.aiTool = "omp";
    await write(controller, "\x1b[?1049hfull-screen agent\r\n");
    internals.commands.aiTool = null;
    expect(gutterLine(gutterRows(controller), 0)).toBe("");

    await write(controller, "\x1b[?1049l");
    expect(gutterLine(gutterRows(controller), 0)).toBe("1");
  });

  it("follows xterm's trimming once the scrollback is full", async () => {
    const controller = createController(5);
    const rows = controller.term.rows;

    await write(controller, lines(1, rows + 40));

    // The buffer holds `rows + scrollback` lines, so most of the output is
    // gone; the numbering has to have moved with it.
    expect(metadata(controller).first).toBeGreaterThan(1);
    expectNumbering(controller);
  });

  it("keeps each line's time with its line across the trimming", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let clock = new Date("2026-01-01T10:00:00Z").getTime();
    const controller = createController(30);
    /** One line per second, so every row's time is its own. */
    const stamped = async (text: string) => {
      vi.setSystemTime((clock += 1000));
      await write(controller, `${text}\r\n`);
    };
    for (let i = 1; i <= 40; i += 1) await stamped(`line ${i}`);
    const before = recordedTimes(controller);

    for (let i = 41; i <= 80; i += 1) await stamped(`line ${i}`);

    // Half of the first batch was trimmed away; what is left kept the time it
    // was written at, rather than a neighbour's.
    expect(metadata(controller).first).toBeGreaterThan(1);
    let carried = 0;
    for (const [text, time] of recordedTimes(controller)) {
      if (!before.has(text)) continue;
      carried += 1;
      expect(time).toBe(before.get(text));
    }
    expect(carried).toBeGreaterThan(5);
  });

  it("writes only the rows a frame changed", async () => {
    const controller = createController(100);
    await write(controller, lines(1, 6));
    const rows = gutterRows(controller);
    expect(rows.length).toBe(controller.term.rows);
    const gutter = (controller as unknown as { gutter: HTMLElement }).gutter;

    const records: MutationRecord[] = [];
    const observer = new MutationObserver((batch) => records.push(...batch));
    observer.observe(gutter, {
      childList: true,
      characterData: true,
      attributes: true,
      subtree: true,
    });
    await write(controller, "line 7\r\n");
    gutterRows(controller);
    await new Promise((resolve) => setTimeout(resolve, 0));
    observer.disconnect();

    // One row gained text and the cursor moved to the next one. Rewriting
    // every row's identical value would cost two text-node replacements per
    // row, so a full repaint cannot come in under the row count.
    expect(records.length).toBeLessThan(rows.length);
    expect(records.length).toBeLessThanOrEqual(12);
  });

  it("compacts the trimmed times away instead of growing", async () => {
    const controller = createController(5);
    const max = controller.term.rows + 5;

    await write(controller, lines(1, 5000));

    const { start, held } = metadata(controller);
    expect(start).toBeLessThan(4096);
    expect(held - start).toBeLessThanOrEqual(max);
    expect(held).toBeLessThan(4096 + max);
    expectNumbering(controller);
  });
});
