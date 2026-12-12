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

/**
 * The typing-latency chip: a keystroke goes out, output comes back, and the bar
 * reports the gap. Only the real path counts — the keystroke must leave through
 * the input funnel and the answer must arrive through the terminal's write
 * path, which is exactly what a shell does.
 */

installBrowserHost("1.7.7");

const initial = useStore.getState();
const ID = "latency-session";

const tab = () => sshTab(ID, { name: "latency", username: "ops" });

const latencyText = () =>
  document.querySelector<HTMLElement>(".status-latency")?.textContent?.trim() ?? "";

const until = pollUntil(20);

describe("typing latency", () => {
  beforeEach(() => {
    localStorage.clear();
    resetLatency();
  });

  afterEach(async () => {
    await browserAfterEach();
    disposeController(ID);
    resetLatency();
    useStore.setState(initial, true);
  });

  it("shows the gap between a keystroke and the echo that answers it", async () => {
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
    expect(latencyText(), "no chip before any round trip").toBe("");

    controller.focus();
    await twoFrames();
    await userEvent.keyboard("a");
    // The stub records the write but sends nothing back: still no reading.
    expect(latencyText(), "a keystroke with no answer is not a measurement").toBe("");

    await wait(30);
    const encoder = new TextEncoder();
    await new Promise<void>((resolve) => controller.write(encoder.encode("a"), resolve));
    await until(() => latencyText().length > 0);
    expect(latencyText(), "the chip reports a duration").toMatch(/^\d+ ms$/);
  });
});
