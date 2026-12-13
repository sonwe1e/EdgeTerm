import { readFile } from "node:fs/promises";
import path from "node:path";

// An optional trace is [initial screen, reply to key 1, ...], at 120 x 34.
// Never persist terminal contents in the result.
const keys = "please review test shell output " + "sample ".repeat(5) + "edgeprobe";

export async function measureTyping(page, files, tui = false) {
  const traces = [
    {
      mode: "echo",
      frames: ["log message 10.0.0.1 GET /items completed\r\n".repeat(33) + "$ ", ...keys],
    },
  ];
  for (const file of files) {
    const frames = JSON.parse(await readFile(file, "utf8"));
    if (
      !Array.isArray(frames) ||
      frames.length !== keys.length + 1 ||
      frames.some((f) => typeof f !== "string" || !f)
    )
      throw new Error("Expected one initial screen and one response per key");
    traces.push({ mode: path.basename(file, ".json"), frames });
  }
  const samples = [];
  for (const trace of traces) {
    for (const hidden of tui ? [5] : [0, 5]) {
      for (let run = 0; run < 3; run++)
        samples.push(await page.evaluate(replay, { ...trace, keys, hidden, tui }));
    }
  }
  for (const hidden of [1, 5]) {
    for (let run = 0; run < 3; run++)
      samples.push(await page.evaluate(replay, { ...traces[0], hidden, tui, drain: true }));
  }
  return samples;
}

async function replay({ mode, frames, keys, hidden, tui, drain }) {
  const { TerminalController, callbacks, nextFrame } = window.fixture;
  const stage = document.getElementById("stage");
  stage.style.width = "980px";
  stage.style.height = "580px";
  const items = [];
  const encoder = new TextEncoder();
  const write = (controller, bytes) => new Promise((resolve) => controller.write(bytes, resolve));
  let input = "";
  let scrollNotifications = 0;
  for (let i = 0; i <= hidden; i++) {
    const slot = document.createElement("div");
    slot.className = "pane-slot";
    slot.style.cssText = "left:0;top:0;width:100%;height:100%";
    const pane = document.createElement("div");
    pane.className = "term-pane";
    slot.appendChild(pane);
    stage.appendChild(slot);
    const controller = new TerminalController(
      "type-" + i,
      {
        ...callbacks,
        onData(data) {
          if (i === 0) input += data;
        },
      },
      13,
      10000,
    );
    controller.attach(pane);
    controller.setVisible(true);
    controller.fit(true);
    controller.term.resize(120, 34);
    if (i) {
      slot.classList.add("is-hidden");
      controller.setVisible(false);
    }
    // TerminalPane subscribes even when the tab is hidden.
    const off = controller.onScrollState(() => scrollNotifications++);
    items.push({ controller, slot, off });
  }
  const [{ controller: front }, ...others] = items;
  const [initial, ...replies] = frames.map((f) => encoder.encode(f));
  if (mode === "opencode" || mode === "pi") front.commands.aiTool = mode;
  await write(front, initial);
  await nextFrame();
  await nextFrame();
  // Saturate hidden parsers with cursor addressing, color changes and wide text.
  const burst = tui && !drain ? 3 : 1;
  if (tui) {
    const enter = encoder.encode("\x1b[?1049h");
    await Promise.all(others.map(({ controller }) => write(controller, enter)));
  }
  const screen = (i) =>
    Array.from(
      { length: 34 },
      (_, row) =>
        "\x1b[" +
        (row + 1) +
        ";1H\x1b[2K" +
        "\x1b[38;2;80;160;224m任务\x1b[0m".repeat(24) +
        " frame " +
        i +
        " row " +
        row,
    ).join("");
  const logs = tui
    ? Array.from({ length: replies.length * burst }, (_, i) => encoder.encode(screen(i)))
    : replies.map((_, i) =>
        encoder.encode(
          ("log " + i + " host 10.0.0.1 GET /api/items completed with synthetic text\r\n").repeat(
            512,
          ),
        ),
      );
  function screenMatches(controller) {
    const buf = controller.term.buffer.active;
    return (
      buf.type === "alternate" &&
      Array.from({ length: 34 }, (_, i) => {
        const row = buf.getLine(i);
        return (
          row?.getCell(0)?.getFgColor() === 0x50a0e0 &&
          row.translateToString(true) ===
            "任务".repeat(24) + " frame " + (logs.length - 1) + " row " + i
        );
      }).every(Boolean)
    );
  }
  const dispose = () => {
    for (const { controller, slot, off } of items) {
      off();
      controller.dispose();
      slot.remove();
    }
  };
  // No input pacing. Each producer can have up to eight chunks outstanding.
  if (drain) {
    let maxFrameGap = 0,
      last = performance.now(),
      frame;
    const tick = () => {
      const now = performance.now();
      maxFrameGap = Math.max(maxFrameGap, now - last);
      last = now;
      frame = requestAnimationFrame(tick);
    };
    tick();
    const start = performance.now();
    await Promise.all(
      others.map(async ({ controller }) => {
        let consumed = 0;
        for (let i = 0; i < logs.length; i += 8) {
          await Promise.all(
            logs.slice(i, i + 8).map(
              (bytes, n) =>
                new Promise((resolve, reject) =>
                  controller.write(bytes, () => {
                    if (consumed++ !== i + n) reject(new Error("Out-of-order output credit"));
                    resolve();
                  }),
                ),
            ),
          );
        }
      }),
    );
    const elapsedMs = performance.now() - start;
    await nextFrame();
    cancelAnimationFrame(frame);
    const backgroundBytes = hidden * logs.reduce((n, b) => n + b.length, 0);
    const lastText = others.map(({ controller }) => {
      if (tui) return screenMatches(controller);
      const buf = controller.term.buffer.normal;
      const lines = logs.length * 512;
      if (
        buf.length !== 10000 + controller.term.rows ||
        controller.lineGutter.firstLineNumber + buf.length - 1 !== lines + 1
      )
        return false;
      for (let row = 0; row < buf.length - 1; row++) {
        const index = Math.floor((lines + 1 - buf.length + row) / 512);
        if (
          !buf
            .getLine(row)
            ?.translateToString(true)
            .startsWith("log " + index + " host ")
        )
          return false;
      }
      return true;
    });
    dispose();
    return {
      mode: "drain",
      hidden,
      elapsedMs,
      backgroundBytes,
      mibPerSecond: (backgroundBytes * 1000) / elapsedMs / 1048576,
      maxFrameGap,
      lastText,
      scrollNotifications,
    };
  }
  const costs = {};
  function measure(obj, key, name) {
    const original = obj[key].bind(obj);
    const count = (costs[name] ??= { calls: 0, ms: 0 });
    obj[key] = (...args) => {
      const start = performance.now();
      try {
        return original(...args);
      } finally {
        count.calls++;
        count.ms += performance.now() - start;
      }
    };
  }
  for (const { controller: c } of items) {
    measure(c.lineGutter, "outputParsed", c === front ? "gutter" : "backgroundGutter");
    measure(c.semantic, "refreshSemanticColors", c === front ? "semantic" : "backgroundSemantic");
  }
  const dispatch = [],
    parse = [],
    ack = [],
    render = [];
  const frameGaps = [];
  let slowestKey = 0;
  let lastFrame = performance.now(),
    maxFrameGap = 0,
    raf;
  function tick() {
    const now = performance.now();
    const gap = now - lastFrame;
    if (gap > maxFrameGap) {
      maxFrameGap = gap;
      slowestKey = render.length;
    }
    frameGaps.push(gap);
    lastFrame = now;
    raf = requestAnimationFrame(tick);
  }
  tick();
  const start = performance.now();
  for (const [i, reply] of replies.entries()) {
    // Start a burst ahead of the input task. Drain each burst before the
    // next one so fast machines never get a different amount of work.
    const queued = performance.now();
    const pending = others.map(({ controller }) => {
      if (!tui) return write(controller, logs[i]);
      let next = 0;
      return Promise.all(
        logs.slice(i * burst, (i + 1) * burst).map((bytes, n) =>
          write(controller, bytes).then(() => {
            if (next++ !== n) throw new Error("Out-of-order TUI output credit");
          }),
        ),
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const sent = performance.now();
    dispatch.push(sent - queued);
    input = "";
    front.term.input(keys[i], true);
    if (input !== keys[i]) throw new Error("Keystroke did not reach controller callback");
    // ACK may be delivered in another task, even after the echo rendered.
    // Observe both independently so a late ACK cannot cost a fictitious frame.
    const painted = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No foreground render after echo")), 2000);
      const parsed = front.term.onWriteParsed(() => {
        parse.push(performance.now() - sent);
        parsed.dispose();
        const sub = front.term.onRender(() => {
          render.push(performance.now() - queued);
          clearTimeout(timer);
          sub.dispose();
          resolve();
        });
      });
    });
    const consumed = new Promise((resolve) =>
      front.write(reply, () => {
        ack.push(performance.now() - sent);
        resolve();
      }),
    );
    await Promise.all([painted, consumed, ...pending]);
  }
  const elapsedMs = performance.now() - start;
  cancelAnimationFrame(raf);
  const lastText = items.map(({ controller }, i) => {
    const buf = controller.term.buffer.active;
    const rows = Array.from(
      { length: controller.term.rows },
      (_, row) => buf.getLine(buf.viewportY + row)?.translateToString(true) ?? "",
    );
    if (i && tui) return screenMatches(controller);
    if (i) return rows.some((row) => row.includes("log " + (keys.length - 1) + " host"));
    // OpenCode wraps the draft inside a bordered editor.
    return rows
      .join("")
      .replace(/[┃│\s]/gu, "")
      .includes(keys.replace(/\s/g, ""));
  });
  const renderer = items[0].slot.querySelector(".xterm-screen > canvas") ? "webgl" : "dom";
  dispose();
  function stats(values) {
    const sorted = values.toSorted((a, b) => a - b);
    return {
      p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
      p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
      max: sorted.at(-1),
    };
  }
  if (costs.backgroundSemantic?.calls) throw new Error("Hidden semantic scan");
  return {
    mode,
    hidden,
    renderer,
    keys: keys.length,
    backgroundBytes: hidden * logs.reduce((n, b) => n + b.length, 0),
    elapsedMs,
    maxFrameGap,
    frameGapMs: stats(frameGaps),
    slowestKey,
    scrollNotifications,
    framesOver16ms: frameGaps.filter((gap) => gap > 16).length,
    dispatchMs: stats(dispatch),
    parseMs: stats(parse),
    ackMs: stats(ack),
    queuedToRenderMs: stats(render),
    costs,
    lastText,
  };
}
