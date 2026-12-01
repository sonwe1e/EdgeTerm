import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./bindings", () => ({
  commands: {
    historyAppend: vi.fn(),
    historyClear: vi.fn(),
    historyRead: vi.fn(),
  },
}));

import { commands, type HistoryLine } from "./bindings";
import { TerminalColdHistory } from "./terminalHistoryIntegration";

// A2 glue between one terminal and the cold store. The three defects pinned
// here are state-machine bugs around paging and clearing, plus the error text
// the bar shows when the store rejects - the backend sends a structured
// AppError object, and `String(error)` printed "[object Object]".
const terminals: Terminal[] = [];
const historyRead = vi.mocked(commands.historyRead);
const historyAppend = vi.mocked(commands.historyAppend);
const historyClear = vi.mocked(commands.historyClear);

const SCROLLBACK = 100;
const ROWS = 24;
const COLS = 40;

const created: TerminalColdHistory[] = [];

const newTerminal = () => {
  const terminal = new Terminal({ cols: COLS, rows: ROWS, scrollback: SCROLLBACK });
  terminals.push(terminal);
  return terminal;
};

const newHistory = (terminal: Terminal, notices: string[] = []) => {
  const history = new TerminalColdHistory({
    terminal,
    sessionId: "session-1",
    enabled: () => true,
    onNotice: (text) => notices.push(text),
  });
  created.push(history);
  return history;
};

const write = (terminal: Terminal, text: string) =>
  new Promise<void>((resolve) => terminal.write(text, resolve));

const line = (index: number) => `L${index} ${"x".repeat(5)}\r\n`;

/** Feeds lines the way the production stream does, one parsed batch at a time. */
const writeLines = async (
  terminal: Terminal,
  history: TerminalColdHistory,
  count: number,
): Promise<void> => {
  const CHUNK = 10;
  for (let start = 0; start < count; start += CHUNK) {
    let text = "";
    for (let index = start; index < Math.min(start + CHUNK, count); index += 1) {
      text += line(index);
    }
    await write(terminal, text);
    history.outputParsed();
  }
};

const settle = async () => {
  // xterm's write callbacks and the materializer's scratch terminal run on an
  // animation frame under jsdom's 16 ms shim, so waiting on macrotasks alone
  // can return before a page has actually been prepended.
  for (let index = 0; index < 3; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
};

const wheelUp = async (element: HTMLElement) => {
  element.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
  await settle();
};

const record = (absLine: number): HistoryLine => ({
  absLine,
  timeMs: absLine,
  text: `cold ${absLine}`,
  runs: [],
});

beforeEach(() => {
  historyRead.mockReset();
  historyAppend.mockReset();
  historyClear.mockReset();
  historyClear.mockResolvedValue(null);
  historyRead.mockResolvedValue([]);
  historyAppend.mockResolvedValue({ storedLines: 1, droppedLines: 0, totalRecords: 1 });
});

afterEach(() => {
  for (const history of created.splice(0)) history.dispose();
  for (const terminal of terminals.splice(0)) terminal.dispose();
});

describe("cold history paging", () => {
  it("reaches the store again after new lines were appended", async () => {
    // Reaching the top once used to set `exhausted` for good: later appends
    // never reset it, so the older lines the store kept receiving could not be
    // pulled in for the rest of the session.
    const terminal = newTerminal();
    const history = newHistory(terminal);
    const element = document.createElement("div");
    history.attachWheel(element);

    await wheelUp(element);
    expect(historyRead, "the empty store is asked once").toHaveBeenCalledTimes(1);

    await writeLines(terminal, history, 300);
    expect(historyAppend, "the capture wrote history").toHaveBeenCalled();

    terminal.scrollToTop();
    await wheelUp(element);
    expect(historyRead, "the grown store is reachable again").toHaveBeenCalledTimes(2);
  });

  it("pages from the newest end after the buffer is cleared", async () => {
    // `cleared()` restarted the store but kept the paging cursor, so the next
    // pull asked for lines older than a numbering that no longer existed and
    // skipped everything the new epoch had written.
    const terminal = newTerminal();
    const history = newHistory(terminal);
    const element = document.createElement("div");
    history.attachWheel(element);
    historyRead.mockResolvedValueOnce([record(120), record(121)]);

    await wheelUp(element);
    expect(historyRead).toHaveBeenCalledTimes(1);
    expect(historyRead.mock.calls[0][2], "the first page starts at the newest end").toBe(0);

    history.cleared();
    await settle();
    expect(historyClear).toHaveBeenCalledWith("session-1");

    terminal.scrollToTop();
    await wheelUp(element);
    expect(historyRead).toHaveBeenCalledTimes(2);
    expect(historyRead.mock.calls[1][2], "the new epoch starts at the newest end").toBe(0);
  });

  it("does not pull history while a full-screen program owns the buffer", async () => {
    // vim/less scroll their own screen; the wheel used to reach the cold store
    // there and re-insert rows the program never asked for.
    const terminal = newTerminal();
    const history = newHistory(terminal);
    const element = document.createElement("div");
    history.attachWheel(element);

    await write(terminal, "\u001b[?1049h");
    expect(terminal.buffer.active.type).toBe("alternate");
    await wheelUp(element);
    expect(historyRead).not.toHaveBeenCalled();

    await write(terminal, "\u001b[?1049l");
    expect(terminal.buffer.active.type).toBe("normal");
    await wheelUp(element);
    expect(historyRead).toHaveBeenCalledTimes(1);
  });
});

describe("cold history notices", () => {
  it("shows the backend's message for a structured append error", async () => {
    const terminal = newTerminal();
    const notices: string[] = [];
    const history = newHistory(terminal, notices);
    historyAppend.mockRejectedValue({ code: "io", message: "disk is full", requestId: "req-9" });

    await writeLines(terminal, history, 300);
    await settle();

    expect(notices.some((text) => text.includes("disk is full"))).toBe(true);
    expect(notices.some((text) => text.includes("[object Object]"))).toBe(false);
  });

  it("shows the backend's message for a structured read error", async () => {
    const terminal = newTerminal();
    const notices: string[] = [];
    const history = newHistory(terminal, notices);
    const element = document.createElement("div");
    history.attachWheel(element);
    historyRead.mockRejectedValue({ code: "io", message: "history index is gone" });

    await wheelUp(element);

    expect(notices.some((text) => text.includes("history index is gone"))).toBe(true);
    expect(notices.some((text) => text.includes("[object Object]"))).toBe(false);
  });
});
