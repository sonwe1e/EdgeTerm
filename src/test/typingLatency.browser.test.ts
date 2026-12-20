import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";

import App from "../App";
import { resetLatency } from "../inputLatency";
import { defaultShortcuts } from "../shortcuts";
import { useStore } from "../store";
import { disposeController, getController } from "../terminalRegistry";
import { browserAfterEach, mount, twoFrames, wait, pollUntil } from "./browserHarness";
import { installBrowserHost, sshTab } from "./browserFixtures";
import "../styles.css";

const writes: { command: string; args: unknown }[] = [];
installBrowserHost("1.7.7", writes);

const initial = useStore.getState();
const ID = "latency-session";

const tab = () => sshTab(ID, { name: "latency", username: "ops" });

const latencyText = () =>
  document.querySelector<HTMLElement>(".status-latency")?.textContent?.trim() ?? "";

const until = pollUntil(20);

describe("typing latency", () => {
  beforeEach(() => {
    localStorage.clear();
    writes.length = 0;
    resetLatency();
  });

  afterEach(async () => {
    await browserAfterEach();
    disposeController(ID);
    resetLatency();
    useStore.setState(initial, true);
  });

  it("reports only user input to next output and clears on disconnect", async () => {
    await page.viewport(1100, 720);
    useStore.getState().setShortcuts(defaultShortcuts());
    useStore.setState({
      ...initial,
      tabs: [tab()],
      activeId: ID,
      panes: [{ id: "root", activeTabId: ID }],
      layout: { kind: "leaf", paneId: "root" },
      activePaneId: "root",
      gpuRenderer: false,
      panels: { sessions: false, filer: false, sender: false },
    });
    useStore.getState().setLanguage("en");
    mount(h(App));
    await expect.poll(() => getController(ID)?.term.element?.isConnected).toBe(true);
    await twoFrames();
    const controller = getController(ID)!;

    // Nothing has been typed, so there is nothing to report.
    expect(latencyText()).toBe("");

    controller.focus();
    await twoFrames();
    const encoder = new TextEncoder();
    const output = (data: string) =>
      new Promise<void>((resolve) => controller.write(encoder.encode(data), resolve));
    // Request a cursor position report. The terminal replies without a user key.
    await output("\x1b[6n");
    expect(writes).toContainEqual({
      command: "write_session",
      args: { id: ID, data: expect.stringMatching(/^\x1b\[\d+;\d+R$/) },
    });
    await output("unrelated");
    await twoFrames();
    expect(latencyText(), "a terminal reply must not start a measurement").toBe("");
    await userEvent.keyboard("a");
    // The stub records the write but sends nothing back: still no reading.
    expect(latencyText(), "a keystroke with no answer is not a measurement").toBe("");

    await wait(30);
    await output("background activity");
    await until(() => latencyText().length > 0);
    expect(latencyText(), "the chip reports a duration").toMatch(/^\d+ ms$/);
    expect(document.querySelector(".status-latency")?.getAttribute("title")).toContain(
      "Input to next output",
    );
    await userEvent.keyboard("b");
    controller.setLocked(true);
    await until(() => latencyText() === "");
    controller.setLocked(false);
    await output("new connection");
    await twoFrames();
    expect(latencyText()).toBe("");
  });
});
