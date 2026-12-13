import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./platform", () => ({ HAS_TRAY: true, IS_MAC: true, IS_WINDOWS: false }));

import { TerminalController } from "./terminal";

const controllers: TerminalController[] = [];

function createController() {
  const controller = new TerminalController(
    "hidden-test",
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
    1000,
  );
  controllers.push(controller);
  return { controller };
}

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
});

const write = (controller: TerminalController, text: string) =>
  new Promise<void>((resolve) => controller.term.write(text, resolve));

const IP_COLOR = "#5fd7c0";

function fg(controller: TerminalController, row: number, col: number) {
  const cell = controller.term.buffer.active.getLine(row)?.getCell(col);
  if (!cell) throw new Error(`no cell at ${row}:${col}`);
  return cell.isFgRGB() ? `#${cell.getFgColor().toString(16).padStart(6, "0")}` : null;
}

describe("a terminal that is not on screen", () => {
  it("only notifies the latest-output pill on a transition", async () => {
    const { controller: c } = createController();
    const changed = vi.fn();
    const off = c.onScrollState(changed);
    await write(c, "log\r\n".repeat(200));
    expect(changed).not.toHaveBeenCalled();
    c.term.scrollToTop();
    c.term.scrollLines(3);
    await write(c, "more\r\n".repeat(30));
    c.scrollToBottom();
    off();
    c.term.scrollToTop();
    expect(changed.mock.calls).toEqual([[false], [true]]);
  });

  it("keeps large hidden writes, partial code points and notices ordered across tabs", async () => {
    const tabs = Array.from({ length: 3 }, () => createController().controller);
    await Promise.all(
      tabs.map(async (c, i) => {
        const order: number[] = [];
        const encoder = new TextEncoder();
        const bytes = encoder.encode("output\r\n".repeat(2500) + "end-" + i + "中");
        c.write(bytes.subarray(0, -1), () => order.push(1));
        c.write(bytes.slice(-1), () => order.push(2));
        c.writeText(" notice");
        await write(c, "");
        expect(order).toEqual([1, 2]);
        const buf = c.term.buffer.normal;
        expect(buf.getLine(buf.baseY + buf.cursorY)?.translateToString(true)).toBe(
          "end-" + i + "中 notice",
        );
      }),
    );
  });

  it("queues hidden full-screen redraws and preserves a split UTF-8 tail across exit", async () => {
    const { controller: c } = createController();
    await write(c, "shell\x1b[?1049h");
    const encoder = new TextEncoder();
    const bytes = encoder.encode("\x1b[H\x1b[2Kworking".repeat(1800) + "中");
    const order: string[] = [];
    const send = vi.spyOn(c.term, "write");
    c.write(bytes.subarray(0, -1), () => order.push("redraw"));
    expect(send).not.toHaveBeenCalled();
    c.write(bytes.slice(-1), () => {
      const buf = c.term.buffer.active;
      order.push(buf.getLine(0)?.translateToString(true) ?? "");
    });
    c.write(encoder.encode("\x1b[?1049l ready"), () => order.push("exit"));
    c.setVisible(true);
    await write(c, "");
    expect(order).toEqual(["redraw", "working中", "exit"]);
    expect(c.term.buffer.active.type).toBe("normal");
    expect(c.term.buffer.normal.getLine(0)?.translateToString(true)).toBe("shell ready");
  });

  it("parses queued data across background tabs without a render frame", async () => {
    const payload = new TextEncoder().encode("output\r\n".repeat(2500) + "last");
    await Promise.all(
      Array.from({ length: 3 }, async () => {
        const { controller: c } = createController();
        const order: number[] = [];
        await Promise.all(
          Array.from(
            { length: 6 },
            (_, i) =>
              new Promise<void>((resolve) =>
                c.write(payload, () => {
                  order.push(i);
                  resolve();
                }),
              ),
          ),
        );
        expect(order).toEqual([0, 1, 2, 3, 4, 5]);
        const buf = c.term.buffer.normal;
        expect(buf.getLine(buf.baseY + buf.cursorY)?.translateToString(true)).toBe("last");
      }),
    );
  });

  it("flushes deferred bytes with their original decoder before a reconnect", async () => {
    const { controller: c } = createController();
    c.setEncoding("gbk");
    const bytes = new Uint8Array(16386);
    bytes.set([0xc4, 0xe3], 16384);
    const order: number[] = [];
    c.write(bytes, () => order.push(1));
    c.setEncoding("utf-8");
    c.write(new TextEncoder().encode("好"), () => order.push(2));
    c.setLocked(true);
    await write(c, "");
    expect(order).toEqual([1, 2]);
    expect(c.term.buffer.normal.getLine(0)?.translateToString(true)).toBe("你好");
  });

  it("flushes a queued chunk on show before foreground input can overtake it", async () => {
    const { controller: c } = createController();
    const bytes = new Uint8Array(65537);
    bytes[65536] = 65;
    const done = vi.fn();
    c.write(bytes, done);
    c.setVisible(true);
    await write(c, "B");
    expect(done).toHaveBeenCalledOnce();
    expect(c.term.buffer.normal.getLine(0)?.translateToString(true)).toBe("AB");
  });

  it("returns pending credit once on disposal without a late xterm write", async () => {
    const { controller: c } = createController();
    controllers.pop();
    const credit = vi.fn();
    const send = vi.spyOn(c.term, "write");
    c.write(new Uint8Array(32768), credit);
    expect(credit).not.toHaveBeenCalled();
    c.dispose();
    expect(credit).toHaveBeenCalledOnce();
    const other = createController().controller;
    await new Promise<void>((resolve) => other.write(new Uint8Array(32768), resolve));
    expect(send).not.toHaveBeenCalled();
    expect(credit).toHaveBeenCalledOnce();
  });

  it("leaves the viewport unpainted while hidden and paints it on show", async () => {
    const { controller } = createController();
    await write(controller, "host 10.0.0.1 up\r\n");
    // Hidden: no paint pass may run. A background agent tab that redraws a
    // spinner every frame would otherwise cost a viewport scan per frame.
    expect(fg(controller, 0, 5)).toBeNull();

    controller.setVisible(true);
    expect(fg(controller, 0, 5)).toBe(IP_COLOR);
  });

  it("keeps painting rows written while it is on screen", async () => {
    const { controller } = createController();
    controller.setVisible(true);
    await write(controller, "host 10.0.0.1 up\r\n");
    expect(fg(controller, 0, 5)).toBe(IP_COLOR);

    controller.setVisible(false);
    await write(controller, "peer 10.0.0.2 up\r\n");
    expect(fg(controller, 1, 5)).toBeNull();
    controller.setVisible(true);
    expect(fg(controller, 1, 5)).toBe(IP_COLOR);
  });

  it("does not paint a background viewport when output scrolls it", async () => {
    const { controller } = createController();
    const semantic = (controller as unknown as { semantic: { refreshSemanticColors(): void } })
      .semantic;
    const paint = vi.spyOn(semantic, "refreshSemanticColors");
    const scroll = vi.fn();
    controller.term.onScroll(scroll);

    await write(controller, "host 10.0.0.1 up\r\n".repeat(100));
    await Promise.resolve(); // let the scroll handler's queued work run

    expect(scroll).toHaveBeenCalled();
    expect(paint).not.toHaveBeenCalled();
    const viewport = controller.term.buffer.active.viewportY;
    expect(fg(controller, viewport, 5)).toBeNull();

    controller.setVisible(true);
    expect(fg(controller, viewport, 5)).toBe(IP_COLOR);
  });

  it("drops a queued scroll repaint if the tab is hidden before it runs", async () => {
    const { controller } = createController();
    await write(controller, "host 10.0.0.1 up\r\n".repeat(100));
    controller.setVisible(true);
    const semantic = (controller as unknown as { semantic: { refreshSemanticColors(): void } })
      .semantic;
    const paint = vi.spyOn(semantic, "refreshSemanticColors");
    const scroll = vi.fn();
    controller.term.onScroll(scroll);

    controller.term.scrollToTop();
    controller.setVisible(false);
    await Promise.resolve();

    expect(scroll).toHaveBeenCalled();
    expect(paint).not.toHaveBeenCalled();
  });
});
