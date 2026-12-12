import { createElement as h, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";

import App from "../App";
import { pendingSessionInfo } from "../actions";
import type { PortForward } from "../api";
import { useFileTransfers } from "../fileTransfers";
import { useStore } from "../store";
import {
  clippedTextIssues,
  focusRingIssues,
  targetSizeIssues,
  textContrastIssues,
} from "../uiAudit";
import { browserAfterEach, mount, twoFrames, pollUntil } from "./browserHarness";
import "../styles.css";

/**
 * The status bar's two list surfaces: the transfer centre and the tunnel
 * centre. Both are dense (rows, badges, in-row controls) and neither had been
 * measured, so contrast, target size, clipping and keyboard focus are read
 * here at a laptop size in both themes.
 */

let serial = 0;
let tunnel: PortForward | null = null;
const opened: string[] = [];
window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
  transformCallback: () => ++serial,
  unregisterCallback() {},
  async invoke(command: string, args?: { url?: string }) {
    if (command === "plugin:event|listen") return ++serial;
    if (command === "plugin:app|version") return "1.7.7";
    if (command === "portable_mode") return false;
    if (command === "discover_listening_ports")
      return {
        status: "ok",
        ports: [{ host: "127.0.0.1", port: 6006, process: "tensorboard" }],
        truncated: false,
      };
    if (command === "list_port_forwards") return tunnel ? [tunnel] : [];
    if (command === "check_port_forward_target" && tunnel) {
      tunnel = { ...tunnel, targetConnection: { status: "connected" } };
    }
    if (command === "plugin:opener|open_url" && args?.url) opened.push(args.url);
    if (command.startsWith("list_")) return [];
    return null;
  },
};

const initial = useStore.getState();
const transfersInitial = useFileTransfers.getState();

const transfer = (id: string, status: string, name: string) => ({
  revision: 1,
  id,
  sessionId: "s-1",
  name,
  context: null,
  status,
  phase: "transfer",
  transferred: status === "running" ? 2_400_000 : 8_000_000,
  total: 8_000_000,
  completedFiles: status === "running" ? 1 : 4,
  totalFiles: 4,
  failedFiles: [],
  error: status === "failed" ? { kind: "io", message: "connection reset by peer" } : null,
  attempt: 1,
  options: { rateLimitBps: 0, preserveTimestamps: true, followLinks: false, permissions: false },
});

const until = pollUntil(40);

const withMotionFrozen = async <T>(run: () => T): Promise<T> => {
  const style = document.createElement("style");
  style.textContent = "*, *::before, *::after { transition: none !important; }";
  document.head.append(style);
  try {
    return run();
  } finally {
    style.remove();
  }
};

const describeIssue = (issue: { path: string; detail: string; text: string }) =>
  issue.path + " | " + issue.detail + " | " + issue.text;

const auditReadability = (root: HTMLElement, label: string) =>
  withMotionFrozen(() => {
    const contrast = textContrastIssues(root);
    const targets = targetSizeIssues(root);
    const clips = clippedTextIssues(root);
    expect(contrast.issues.map(describeIssue), label + " contrast").toEqual([]);
    expect(targets.issues.map(describeIssue), label + " targets").toEqual([]);
    expect(clips.issues.map(describeIssue), label + " clipped labels").toEqual([]);
    expect(
      contrast.inspected + contrast.indeterminate,
      label + " text inspected (few readable text nodes is a real limit of a form panel)",
    ).toBeGreaterThan(0);
    expect(targets.inspected, label + " targets inspected").toBeGreaterThan(0);
  });

const audit = async (root: HTMLElement, label: string) => {
  await auditReadability(root, label);
  // The focus sweep blurs its final control. Start each pass at the trigger
  // so Tab enters this popover even after a previous pass left focus on body.
  const trigger = root.parentElement?.querySelector<HTMLElement>("button.status-item");
  expect(trigger, label + " has a trigger").toBeTruthy();
  trigger!.focus();
  await userEvent.keyboard("{Tab}");
  await twoFrames();
  expect(root.contains(document.activeElement), label + " receives keyboard focus").toBe(true);
  const sweep = await withMotionFrozen(() => focusRingIssues(root));
  expect(sweep.inspected, label + " focus stops").toBeGreaterThan(0);
  expect(sweep.issues.map(describeIssue), label + " focus rings").toEqual([]);
};

const openStatusItem = async (prefix: string) => {
  const items = Array.from(document.querySelectorAll<HTMLElement>(".status-item"));
  const item = items.find((node) => (node.textContent ?? "").trim().startsWith(prefix));
  expect(item, prefix + " status item").toBeDefined();
  await userEvent.click(item!);
  await twoFrames();
  return item!;
};

describe("status bar surfaces", () => {
  beforeEach(() => {
    localStorage.clear();
    useFileTransfers.setState(transfersInitial, true);
    useFileTransfers
      .getState()
      .update(transfer("t-run", "running", "dataset-2026-11.tar") as never);
    useFileTransfers.getState().update(transfer("t-fail", "failed", "backup-db.sql.gz") as never);
  });

  afterEach(async () => {
    await browserAfterEach();
    tunnel = null;
    opened.length = 0;
    useStore.setState(initial, true);
    useFileTransfers.setState(transfersInitial, true);
  });

  it("keeps the transfer centre readable, hittable and focusable in both themes", async () => {
    await page.viewport(900, 560);
    useStore.setState({ ...initial, gpuRenderer: false });
    useStore.getState().setLanguage("en");
    mount(h(StrictMode, null, h(App)));
    await twoFrames();
    await twoFrames();
    await openStatusItem("Transfers");
    await until(() => document.querySelector(".transfer-center-popover") !== null);
    const panel = document.querySelector<HTMLElement>(".transfer-center-popover");
    expect(panel, "the transfer centre is open").not.toBeNull();
    for (const theme of ["dark", "light"] as const) {
      // One mount, two themes: remounting per theme left two App trees whose
      // status items fought over the same popover.
      useStore.getState().setTheme(theme);
      await twoFrames();
      await audit(panel!, "transfer centre " + theme);
    }
    expect(
      panel!.querySelectorAll(".transfer-job").length,
      "both seeded jobs are listed",
    ).toBeGreaterThanOrEqual(2);
  });

  it("keeps the tunnel centre readable, hittable and focusable", async () => {
    await page.viewport(900, 560);
    useStore.setState({ ...initial, gpuRenderer: false });
    useStore.getState().setLanguage("en");
    mount(h(StrictMode, null, h(App)));
    await twoFrames();
    await twoFrames();
    await openStatusItem("Tunnels");
    await until(() => document.querySelector(".forward-popover") !== null);
    const panel = document.querySelector<HTMLElement>(".forward-popover")!;
    await audit(panel, "tunnel centre");
    // The add-rule form only exists with a live SSH session, which this
    // fixture does not have; what is measurable here is the panel itself.
    expect(
      (panel.textContent ?? "").trim().length,
      "the tunnel popover says something rather than rendering blank",
    ).toBeGreaterThan(0);
    const fields = Array.from(panel.querySelectorAll<HTMLInputElement>("input"));
    for (const field of fields) {
      const labelled =
        field.getAttribute("aria-label") ??
        (field.id ? panel.querySelector(`label[for="${field.id}"]`)?.textContent : null) ??
        field.closest("label")?.textContent;
      expect((labelled ?? "").trim().length, "field " + field.name + " has a name").toBeGreaterThan(
        0,
      );
    }
  });

  it("opens a service from the active SSH tab and keeps the target and listener states readable", async () => {
    await page.viewport(900, 560);
    useStore.setState({ ...initial, gpuRenderer: false });
    useStore.getState().setLanguage("en");
    useStore.getState().setTheme("dark");
    const profile = {
      id: "training-a",
      name: "Training A",
      kind: "ssh",
      host: "training-a.test",
    } as const;
    useStore.getState().addTab(pendingSessionInfo("s-1", profile), profile, "connected");
    tunnel = {
      id: "tensorboard-tunnel",
      owner: "s-1",
      address: "training-a.test:22",
      spec: {
        direction: "local",
        listenHost: "127.0.0.1",
        listenPort: 41606,
        targetHost: "127.0.0.1",
        targetPort: 6006,
      },
      requestedListenPort: 0,
      status: "listening",
      error: null,
      localPortInUse: false,
      targetConnection: { status: "failed", error: "Connection refused" },
      connections: 0,
      sentBytes: 0,
      receivedBytes: 0,
    };
    mount(h(StrictMode, null, h(App)));
    await twoFrames();
    await page.getByRole("button", { name: "Tunnels (1)", exact: true }).click();
    await until(() => document.querySelector(".forward-popover .forward-listener") !== null);
    const panel = document.querySelector<HTMLElement>(".forward-popover");
    expect(panel).not.toBeNull();
    if (!panel) return;
    expect(panel.querySelector(".forward-service-context")?.textContent).toContain("Training A");
    expect(panel.textContent).toContain("Local port listening");
    expect(panel.textContent).toContain("Connection refused");
    await auditReadability(panel, "tunnel centre with active SSH and a failed remote target");
    await page.getByRole("button", { name: "Open 127.0.0.1:6006 in browser (HTTP)" }).click();
    await until(() => panel.textContent?.includes("Remote target connected") ?? false);
    expect(opened).toEqual(["http://127.0.0.1:41606/"]);
    expect(panel.textContent).toContain("Remote target connected");
    await audit(panel, "tunnel centre after opening a service from the active SSH tab");
  });
});
