import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";

import App from "../App";
import { defaultShortcuts } from "../shortcuts";
import { useStore } from "../store";
import { disposeController, getController } from "../terminalRegistry";
import { browserAfterEach, mount, twoFrames, pollUntil } from "./browserHarness";
import { installBrowserHost, sshTab } from "./browserFixtures";
import "../styles.css";

/**
 * The program's own window title (OSC 0/2) reaches the status bar beside the
 * session details. It is transient text, so it never replaces the tab's name.
 */

installBrowserHost("1.7.7");

const initial = useStore.getState();
const ID = "title-session";

const tab = () => sshTab(ID, { name: "title", username: "ops" });

const barTitle = () =>
  document.querySelector<HTMLElement>(".status-remote-title")?.textContent?.trim() ?? "";

const until = pollUntil(20);

describe("reported window title", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(async () => {
    await browserAfterEach();
    disposeController(ID);
    useStore.setState(initial, true);
  });

  it("shows the program's title beside the session, and follows a new one", async () => {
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
    const write = (text: string) =>
      new Promise<void>((resolve) => controller.term.write(text, resolve));

    expect(barTitle(), "nothing before the program says anything").toBe("");
    await write("\x1b]0;vim notes.txt\x07");
    await until(() => barTitle().length > 0);
    expect(barTitle()).toBe("vim notes.txt");
    expect(
      document.querySelector<HTMLElement>('[data-tab-id="' + ID + '"] .tab-label')?.textContent,
      "the tab keeps its own name",
    ).toBe("title");

    await write("\x1b]2;tail -f /var/log/syslog\x07");
    await until(() => barTitle() === "tail -f /var/log/syslog");
    expect(barTitle()).toBe("tail -f /var/log/syslog");
    // The full title stays available even when the bar has to ellipsise it.
    expect(
      document.querySelector<HTMLElement>(".status-remote-title")?.getAttribute("title"),
    ).toContain("tail -f /var/log/syslog");
  });

  it("drops the title when its session is no longer connected", async () => {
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
    await new Promise<void>((resolve) =>
      controller.term.write("\x1b]0;vim notes.txt\x07", resolve),
    );
    await until(() => barTitle().length > 0);
    expect(barTitle()).toBe("vim notes.txt");

    // The shell is gone; its last title must not keep describing the tab.
    useStore.setState((state) => ({
      tabs: state.tabs.map((item) => (item.info.id === ID ? { ...item, state: "closed" } : item)),
    }));
    await twoFrames();
    await until(() => barTitle() === "");
    expect(barTitle(), "a closed session shows no program title").toBe("");
  });
});
