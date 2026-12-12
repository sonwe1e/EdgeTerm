import { createElement as h } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";

import App from "../App";
import { defaultShortcuts } from "../shortcuts";
import { useStore } from "../store";
import { disposeController, getController } from "../terminalRegistry";
import { browserAfterEach, mount, twoFrames, pollUntil } from "./browserHarness";
import { installBrowserHost, sshTab } from "./browserFixtures";
import "../styles.css";

/**
 * The "jump to latest" pill: absent at the live end, present once the viewport
 * is above it, and one click returns to the bottom and puts it away. It must
 * also be a real target, not a hairline.
 */

installBrowserHost("1.7.7");

const initial = useStore.getState();
const ID = "jump-session";

const tab = () => sshTab(ID, { name: "jump" });

const until = pollUntil(50);

const pill = () => document.querySelector<HTMLButtonElement>(".term-jump-latest");

describe("jump to latest output", () => {
  afterEach(async () => {
    await browserAfterEach();
    disposeController(ID);
    useStore.setState(initial, true);
  });

  it("appears above the live end, jumps back, and is a real target", async () => {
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
    for (let index = 0; index < 2; index += 1) {
      controller.term.write(
        Array.from({ length: 120 }, (_, line) => `line ${index * 120 + line}`).join("\r\n") +
          "\r\n",
      );
    }
    await twoFrames();
    expect(pill(), "nothing to jump at the live end").toBeNull();

    controller.term.scrollLines(-40);
    await until(() => pill() !== null);
    expect(controller.term.buffer.active.viewportY).toBeLessThan(
      controller.term.buffer.active.baseY,
    );
    const button = pill()!;
    const box = button.getBoundingClientRect();
    expect(box.height, "the pill is a real target").toBeGreaterThanOrEqual(24);
    expect(button.getAttribute("aria-label")).toBe("Jump to latest output");
    expect(
      box.right <= window.innerWidth + 1 && box.left >= -1,
      "the pill stays inside the pane",
    ).toBe(true);

    await userEvent.click(button);
    await twoFrames();
    expect(controller.term.buffer.active.viewportY, "the viewport returned to the newest row").toBe(
      controller.term.buffer.active.baseY,
    );
    expect(pill(), "the pill goes away at the live end").toBeNull();
  });
});
