import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const api = vi.hoisted(() => ({
  onFileTransfer: vi.fn(),
  onFileTransferRemoved: vi.fn(),
  listFileTransfers: vi.fn(),
  controlFileTransfer: vi.fn(),
  listRecoverableTransfers: vi.fn(),
  recoverTransfer: vi.fn(),
  discardRecoverableTransfer: vi.fn(),
}));
vi.mock("../api", () => api);
vi.mock("../platform", () => ({ HAS_TRAY: true, IS_MAC: false, IS_WINDOWS: true }));
import type { FileTransfer } from "../api";
import { useFileTransfers } from "../fileTransfers";
import { TransferCenter } from "./TransferCenter";

/**
 * The two dead ends a failed transfer left behind: its message was a one-line
 * ellipsis with nothing to open, and the sections a failure offers — the failed
 * file list and the bulk clear question — could open off screen and take the
 * keyboard nowhere.
 */
const job = (id: string, changes: Partial<FileTransfer> = {}): FileTransfer => ({
  context: null,
  revision: 1,
  id,
  sessionId: "ssh",
  name: "backup.bin",
  status: "error",
  phase: "transferring",
  transferred: 100,
  total: 1000,
  completedFiles: 0,
  totalFiles: 1,
  failedFiles: [],
  error: { code: "io", message: "Permission denied (os error 13)", retryable: false },
  attempt: 1,
  sftpChannelsUsed: null,
  options: {
    requests: 32,
    chunkKib: 128,
    files: 8,
    sftpChannels: 1,
    durable: false,
    tar: false,
    rateLimitBps: 0,
  },
  ...changes,
});
const scroll = vi.fn();
const settle = async () =>
  act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  localStorage.clear();
  useFileTransfers.setState({ jobs: {}, open: false });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  HTMLElement.prototype.scrollIntoView = scroll;
  api.onFileTransfer.mockResolvedValue(vi.fn());
  api.onFileTransferRemoved.mockResolvedValue(vi.fn());
  api.listRecoverableTransfers.mockResolvedValue([]);
  api.controlFileTransfer.mockResolvedValue(undefined);
  api.listFileTransfers.mockResolvedValue([
    job("failed", { failedFiles: ["a.txt: disk full", "b.txt: disk full"] }),
  ]);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const openPanel = async (host: HTMLElement) => {
  await act(async () => host.querySelector("button")!.click());
  scroll.mockClear();
};

it("opens a failed job's message where it can be read and copied in full", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(TransferCenter)));
    await openPanel(host);
    const message = host.querySelector<HTMLElement>(".transfer-job-meta-text.is-error")!;
    expect(message.textContent).toBe("Permission denied (os error 13)");
    // The row can only ellipsise it; the detail panel carries the whole text
    // in a read-only textarea, which is selectable and copyable.
    expect(message.getAttribute("role")).toBe("button");
    await act(async () => message.click());
    const detail = host.querySelector<HTMLTextAreaElement>(".transfer-detail-text")!;
    expect(detail).not.toBeNull();
    expect(detail.readOnly).toBe(true);
    expect(detail.value).toBe("Permission denied (os error 13)");
    await act(async () =>
      host.querySelector<HTMLButtonElement>(".transfer-detail .transfer-icon-button")!.click(),
    );
    await settle();
    expect(document.activeElement).toBe(message);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("brings the failed-file list into view and into the keyboard's reach", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(TransferCenter)));
    await openPanel(host);
    const toggle = host.querySelector<HTMLButtonElement>('[data-failures-of="failed"]')!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle.click());
    // The list opens under a queue that can be taller than the popover, so it
    // has to be scrolled to and focused rather than merely rendered.
    expect(scroll).toHaveBeenCalled();
    const section = host.querySelector<HTMLElement>(".transfer-failures")!;
    expect(section).not.toBeNull();
    expect(document.activeElement).toBe(section.querySelector("button"));
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("brings the bulk clear question into view and into the keyboard's reach", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(TransferCenter)));
    await openPanel(host);
    const clear = [...host.querySelectorAll<HTMLButtonElement>(".transfer-head-action")].find(
      (button) => button.textContent === "Clear failed",
    )!;
    await act(async () => clear.click());
    expect(scroll).toHaveBeenCalled();
    const band = host.querySelector<HTMLElement>(".transfer-clear-band")!;
    expect(band).not.toBeNull();
    expect(document.activeElement).toBe(band.querySelector("button"));
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
