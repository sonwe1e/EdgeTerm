import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";

import App from "../App";
import { defaultShortcuts } from "../shortcuts";
import { targetSizeIssues, textContrastIssues } from "../uiAudit";
import { useStore } from "../store";
import { THEME_MODES } from "../types";
import { disposeController, getController } from "../terminalRegistry";
import { browserAfterEach, mount, twoFrames, pollUntil } from "./browserHarness";
import { installBrowserHost, sshTab } from "./browserFixtures";
import "../styles.css";

/**
 * Pane zoom: the focused pane takes the whole terminal area, the split comes
 * back exactly as it was, and — the part that is easy to get wrong — the other
 * panes' terminals stay mounted while hidden, so a zoom never costs scrollback.
 *
 * Boundary: Chromium over a controlled IPC stub, two panes side by side.
 */

installBrowserHost("1.7.7");

const initial = useStore.getState();

const tab = (id: string, number: number, paneId: string) => sshTab(id, { number, paneId });

const until = pollUntil(50);

const slots = () =>
  Array.from(document.querySelectorAll<HTMLElement>(".pane-slot")).map((node) => ({
    node,
    width: node.getBoundingClientRect().width,
    display: getComputedStyle(node).display,
  }));

const fixture = async () => {
  await page.viewport(1440, 900);
  useStore.getState().setShortcuts(defaultShortcuts());
  useStore.setState({
    ...initial,
    tabs: [tab("build", 1, "left"), tab("db", 2, "right")],
    activeId: "build",
    panes: [
      { id: "left", activeTabId: "build" },
      { id: "right", activeTabId: "db" },
    ],
    layout: {
      kind: "split",
      direction: "row",
      children: [
        { kind: "leaf", paneId: "left" },
        { kind: "leaf", paneId: "right" },
      ],
      sizes: [0.5, 0.5],
    },
    activePaneId: "left",
    zoomedPaneId: null,
    gpuRenderer: false,
    panels: { sessions: false, filer: false, sender: false },
  });
  useStore.getState().setLanguage("en");
  mount(h(App));
  await expect.poll(() => getController("build")?.term.element?.isConnected).toBe(true);
  await expect.poll(() => getController("db")?.term.element?.isConnected).toBe(true);
  await twoFrames();
};

describe("pane zoom", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(async () => {
    await browserAfterEach();
    for (const open of useStore.getState().tabs) disposeController(open.info.id);
    useStore.setState(initial, true);
  });

  it("moves a zoomed tab without cloning the session or leaving a stale split", async () => {
    await fixture();
    const controller = getController("build");
    useStore.getState().toggleZoomedPane();
    await twoFrames();
    await userEvent.click(document.querySelector<HTMLElement>('.tab[data-tab-id="build"]')!, {
      button: "right",
    });
    await page.getByRole("menuitem", { name: "Move to Pane" }).click();
    await page.getByRole("menuitem", { name: /Pane 2.*db/ }).click();
    await twoFrames();
    expect(useStore.getState().panes).toEqual([{ id: "right", activeTabId: "build" }]);
    expect(useStore.getState().zoomedPaneId).toBeNull();
    expect(getController("build")).toBe(controller);
    expect(document.querySelectorAll(".tab")).toHaveLength(2);
  });

  it("finds an existing session across panes and switches back in recent order", async () => {
    await fixture();
    const other = sshTab("api", { name: "db", number: 3, paneId: "right" });
    useStore.setState((s) => ({
      tabs: [...s.tabs, { ...other, directories: { terminal: "/srv/api" } }],
    }));
    useStore.getState().markCommandCompleted("api", "command", 23);
    useStore.getState().toggleZoomedPane();
    await twoFrames();
    const open = async () => {
      await userEvent.keyboard("{Control>}{Shift>}e{/Shift}{/Control}");
      await twoFrames();
      const input = document.querySelector<HTMLInputElement>(".session-switcher input")!;
      expect(input).not.toBeNull();
      expect(document.activeElement).toBe(input);
      return input;
    };
    const input = await open();
    const dialog = input.closest<HTMLElement>(".session-switcher")!;
    for (const theme of THEME_MODES) {
      useStore.getState().setTheme(theme);
      await twoFrames();
      expect(textContrastIssues(dialog).issues, theme).toEqual([]);
      await userEvent.keyboard("{ArrowDown}");
      await twoFrames();
      expect(textContrastIssues(dialog).issues, theme + " failure").toEqual([]);
      await userEvent.keyboard("{ArrowUp}");
    }
    expect(targetSizeIssues(dialog).issues).toEqual([]);
    await userEvent.click(document.querySelector<HTMLButtonElement>(".switch-tools button")!);
    expect(document.querySelectorAll(".session-option")).toHaveLength(1);
    expect(document.querySelector(".switch-state")?.textContent).toContain("23");
    await userEvent.click(document.querySelector<HTMLButtonElement>(".switch-tools button")!);
    const top = input.getBoundingClientRect().top;
    await userEvent.type(input, "deploy@missing.internal");
    await userEvent.keyboard("{Enter}");
    expect(document.querySelector(".switch-empty")).toBeTruthy();
    expect(useStore.getState().tabs).toHaveLength(3);
    expect(input.getBoundingClientRect().top).toBeCloseTo(top, 0);
    await userEvent.click(dialog.querySelector<HTMLButtonElement>(".panel-empty-action")!);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("");
    expect(dialog.querySelectorAll(".session-option")).toHaveLength(3);
    await userEvent.type(input, "db.internal /srv/api");
    expect(document.querySelectorAll(".session-option")).toHaveLength(1);
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
    );
    expect(useStore.getState().activeId).toBe("build");
    await userEvent.keyboard("{Enter}");
    await twoFrames();
    expect(useStore.getState().activeId).toBe("api");
    expect(useStore.getState().zoomedPaneId).toBe("right");
    expect(useStore.getState().tabs[2].failedExit).toBeUndefined();
    expect(document.activeElement).toBe(getController("api")?.term.textarea);
    await open();
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await twoFrames();
    expect(useStore.getState().activeId).toBe("db");
    await open();
    await userEvent.keyboard("{Enter}");
    await twoFrames();
    expect(useStore.getState().activeId).toBe("api");
  });

  it("restores the same panels, filters and divider after temporary focus mode", async () => {
    await fixture();
    useStore.getState().togglePanel("sessions");
    await twoFrames();
    const input = document.querySelector<HTMLInputElement>(".panel-filter input")!;
    await userEvent.type(input, "db");
    const panels = useStore.getState().panels;
    const collapse = document.querySelector<HTMLButtonElement>(
      ".layout-actions .switch-session-trigger + button",
    )!;
    await userEvent.click(collapse);
    await twoFrames();
    expect(input.isConnected).toBe(true);
    expect(input.getClientRects()).toHaveLength(0);
    expect(useStore.getState().panels).toBe(panels);
    expect(document.querySelector(".pane-splitter")?.getClientRects().length).toBe(1);
    await userEvent.keyboard("{Control>}{Shift>}u{/Shift}{/Control}");
    await twoFrames();
    expect(document.querySelector(".panel-filter input")).toBe(input);
    expect(input.getClientRects().length).toBe(1);
    expect(input.value).toBe("db");
    useStore.getState().toggleWorkspaceFocus();
    useStore.getState().togglePanel("sessions");
    expect(useStore.getState().panelsCollapsed).toBe(false);
    expect(useStore.getState().panels).toBe(panels);
  });

  it("moves the zoom to the pane whose session was asked for", async () => {
    await fixture();
    await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
    await until(() => useStore.getState().zoomedPaneId !== null);
    await twoFrames();
    expect(useStore.getState().zoomedPaneId).toBe("left");

    // Selecting a session in the hidden pane must show it, not move the active
    // session somewhere the reader cannot see — and must keep a zoom at all.
    useStore.getState().setActive("db");
    await twoFrames();
    expect(useStore.getState().activePaneId, "the active pane follows").toBe("right");
    expect(useStore.getState().zoomedPaneId, "the zoom follows the request").toBe("right");
    const visible = slots().filter((slot) => slot.display !== "none");
    expect(visible.length, "exactly one pane is on screen").toBe(1);
    expect(
      visible[0].node.contains(getController("db")!.term.element!),
      "db owns the visible terminal",
    ).toBe(true);

    useStore.getState().setActivePane("left");
    await twoFrames();
    expect(useStore.getState().zoomedPaneId, "switching panes moves the zoom too").toBe("left");
  });

  it("fills the area with the focused pane and keeps the hidden terminal mounted", async () => {
    await fixture();
    const workspace = document.querySelector<HTMLElement>(".workspace")!;
    const workspaceWidth = workspace.getBoundingClientRect().width;
    const before = slots();
    expect(before.length, "one slot per session").toBe(2);
    expect(before[0].width, "the split is half and half").toBeCloseTo(workspaceWidth / 2, 0);

    await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
    await until(() => useStore.getState().zoomedPaneId !== null);
    await twoFrames();
    expect(useStore.getState().zoomedPaneId).toBe("left");

    const zoomed = slots();
    const build = zoomed.find((slot) => slot.node.textContent !== undefined && slot.width > 0)!;
    const hidden = zoomed.filter((slot) => slot.display === "none");
    expect(zoomed.length, "both sessions are still mounted").toBe(2);
    expect(hidden.length, "the other pane is hidden, not unmounted").toBe(1);
    expect(build.width, "the zoomed pane fills the terminal area").toBeCloseTo(workspaceWidth, 0);
    expect(getController("db")?.term.element?.isConnected, "scrollback survives the zoom").toBe(
      true,
    );
    expect(document.querySelectorAll(".pane-splitter").length, "no splitters to drag").toBe(0);
    expect(document.querySelectorAll(".pane").length, "only the zoomed pane is laid out").toBe(1);

    // The same chord restores the split exactly: same two panes, same halves.
    await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
    await until(() => useStore.getState().zoomedPaneId === null);
    await twoFrames();
    const restored = slots();
    expect(restored.length).toBe(2);
    expect(restored.every((slot) => slot.display !== "none")).toBe(true);
    expect(restored[0].width).toBeCloseTo(workspaceWidth / 2, 0);
    expect(document.querySelectorAll(".pane-splitter").length, "the divider is back").toBe(1);
  });
});
