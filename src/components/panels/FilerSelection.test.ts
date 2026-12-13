import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ mac: false }));
type MockDropEvent = {
  payload: {
    type: "drop";
    paths: string[];
    position: { toLogical: (ratio: number) => { x: number; y: number } };
  };
};
const webviewDrop = vi.hoisted(() => ({
  listener: null as ((event: MockDropEvent) => void) | null,
}));
vi.mock("../../platform", () => ({
  HAS_TRAY: true,
  get IS_MAC() {
    return platform.mac;
  },
  get IS_WINDOWS() {
    return !platform.mac;
  },
}));
vi.mock("../FileIcon", () => ({ FileIcon: () => null }));
vi.mock("../icons", () => ({ Icon: () => null }));
vi.mock("../../actions", () => ({ revealCwdInFiler: vi.fn() }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (listener: (event: MockDropEvent) => void) => {
      webviewDrop.listener = listener;
      return () => {
        if (webviewDrop.listener === listener) webviewDrop.listener = null;
      };
    },
  }),
}));
vi.mock("../../nativeDialog", () => ({
  ask: vi.fn(async () => true),
  open: vi.fn(),
  save: vi.fn(),
}));
vi.mock("../../api", async (original) => ({
  ...(await original<typeof import("../../api")>()),
  localHome: vi.fn(),
  localList: vi.fn(),
  localRemove: vi.fn(),
  sftpRemove: vi.fn(),
  sftpHome: vi.fn(),
  sftpList: vi.fn(),
  transferFiles: vi.fn(),
  startFileDrag: vi.fn(),
  dragStagingPath: vi.fn(),
  cancelTransfer: vi.fn(),
  localRename: vi.fn(),
  localMoveNoReplace: vi.fn(async () => {}),
  localCopyInto: vi.fn(),
  localCreateFile: vi.fn(),
  sftpRename: vi.fn(),
  sftpDownload: vi.fn(),
  previewImageFile: vi.fn(),
  remoteEditPath: vi.fn(),
  watchRemoteEdit: vi.fn(),
  closeSession: vi.fn(),
  stopRemoteEdits: vi.fn(),
  openLocalPath: vi.fn(),
  openWithDialog: vi.fn(),
  sftpDownloadDirectory: vi.fn(),
  onFileTransfer: vi.fn(async () => () => {}),
  onFileTransferRemoved: vi.fn(async () => () => {}),
  listFileTransfers: vi.fn(async () => []),
  listRecoverableTransfers: vi.fn(async () => []),
  controlFileTransfer: vi.fn(),
  onRemoteEditState: async () => () => {},
}));

import * as api from "../../api";
import * as nativeDialog from "../../nativeDialog";
import { useStore, type Tab } from "../../store";
import type { DirListing, FileEntry } from "../../types";
import { FilerPanel } from "./FilerPanel";
import { lastPaths, listingCache } from "./filerDirectoryCache";
import { useFileTransfers } from "../../fileTransfers";
import { TransferCenter } from "../TransferCenter";

const initialState = useStore.getState();
const entries: FileEntry[] = ["file10.txt", "file2.txt", "file3.txt", "folder"].map((name) => ({
  name,
  path: `/selection/${name}`,
  isDir: name === "folder",
  isSymlink: false,
  size: 10,
  modified: 1,
  permissions: null,
  owner: null,
  group: null,
}));
let host: HTMLDivElement;
let root: Root;
const rows = () => [...host.querySelectorAll<HTMLElement>(".filer-entry")];
const row = (name: string) =>
  rows().find((element) => element.querySelector(".row-label")!.textContent === name)!;
const chosen = () =>
  rows()
    .filter((element) => element.classList.contains("is-active"))
    .map((element) => element.querySelector(".row-label")!.textContent);
const press = (name: string, options: MouseEventInit = {}) =>
  act(() => {
    row(name).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, ...options }));
  });
const doubleClick = (name: string) =>
  act(async () => {
    row(name).dispatchEvent(new MouseEvent("dblclick", { bubbles: true, button: 0 }));
  });
/** A control in the panel's own chrome: the title bar or the path bar. */
const toolbar = (label: string) =>
  host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;

const MENU_ITEM = '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]';
const viewMenuButton = () => host.querySelector<HTMLButtonElement>('[aria-label="More actions"]')!;
/** Opens the one menu the panel owns, unless a menu is already standing. */
const openViewMenu = () => {
  if (document.querySelector(MENU_ITEM)) return;
  act(() => viewMenuButton().click());
};
/** An entry of that menu, found by the label it starts with. */
const viewMenuItem = (label: string) => {
  openViewMenu();
  return [...document.querySelectorAll<HTMLButtonElement>(MENU_ITEM)].find((element) =>
    element.textContent?.trim().startsWith(label),
  )!;
};
/** Runs one menu entry: the actions that are not on the title bar live here. */
const runViewMenu = (label: string) => {
  openViewMenu();
  act(() => viewMenuItem(label).click());
};
const context = (name: string) =>
  act(() => {
    row(name).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));
    row(name).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
  });
const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (element) => element.textContent?.trim() === label,
  )!;
/** Rename surfaces print the message key until the locales carry it. */
const RENAME_LABELS = ["filer.rename", "Rename"];
const renameButton = () => viewMenuItem(RENAME_LABELS[1]);
const renameMenuItem = () =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((element) =>
    RENAME_LABELS.includes(element.textContent?.trim() ?? ""),
  )!;
/** Types into an input the way a user would, through React's value tracker. */
const type = (input: HTMLInputElement, value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const remoteTab = (id = "selection-ssh"): Tab => ({
  info: {
    id,
    profileId: null,
    name: id,
    kind: "ssh",
    protocol: "ssh",
    address: "fixture",
    color: "",
    supportsRemoteFiles: true,
    recording: null,
    legacyAlgorithms: [],
    sharedConnection: false,
  },
  profile: { id, name: id, kind: "ssh" },
  number: 1,
  ordinal: 0,
  state: "connected",
  commandActivity: "idle",
  activityKind: "command",
  paneId: initialState.activePaneId,
});
const useRemote = () => {
  const tab = remoteTab();
  useStore.setState({
    tabs: [tab],
    activeId: tab.info.id,
    panes: [{ id: initialState.activePaneId, activeTabId: tab.info.id }],
  });
};
async function drag(name: string) {
  const element = row(name);
  element.setPointerCapture = vi.fn();
  element.hasPointerCapture = () => false;
  await act(async () => {
    element.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 0 }));
    element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    element.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 20 }));
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  platform.mac = false;
  webviewDrop.listener = null;
  localStorage.clear();
  useStore.setState({ ...initialState, language: "en", tabs: [], activeId: null }, true);
  useFileTransfers.setState({ jobs: {}, open: false });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  // The panel remembers the last directory per source in module scope, the way
  // a hidden panel keeps it; without this a test that navigates (Home, a
  // double-click into a folder) would leave its path behind for the next one.
  lastPaths.clear();
  listingCache.clear();
  vi.mocked(api.localHome).mockResolvedValue("/selection");
  vi.mocked(api.localList).mockImplementation(async (path) => ({ path, entries }));
  vi.mocked(api.sftpHome).mockResolvedValue("/selection");
  vi.mocked(api.sftpList).mockImplementation(async (_id, path) => ({ path, entries }));
  vi.mocked(api.localRemove).mockResolvedValue();
  vi.mocked(api.sftpRemove).mockResolvedValue();
  vi.mocked(api.localRename).mockResolvedValue();
  vi.mocked(api.localCopyInto).mockResolvedValue({ files: 1, skipped: 0 });
  vi.mocked(api.sftpRename).mockResolvedValue();
  vi.mocked(api.transferFiles).mockResolvedValue();
  vi.mocked(api.sftpDownload).mockImplementation((id, remote, local, progress, transfer) =>
    api.transferFiles(id, [{ local, remote, upload: false, directory: false }], progress, transfer),
  );
  vi.mocked(api.sftpDownloadDirectory).mockImplementation((id, remote, local, progress, transfer) =>
    api.transferFiles(id, [{ local, remote, upload: false, directory: true }], progress, transfer),
  );
  vi.mocked(api.startFileDrag).mockResolvedValue();
  vi.mocked(api.dragStagingPath).mockImplementation(async (name) => `/staging/${name}`);
  vi.mocked(api.cancelTransfer).mockResolvedValue(true);
  vi.mocked(api.controlFileTransfer).mockResolvedValue();
  vi.mocked(api.previewImageFile).mockResolvedValue(Uint8Array.of(1, 2, 3));
  vi.mocked(api.remoteEditPath).mockResolvedValue({
    path: "/tmp/remote-edit.png",
    reused: false,
    unsaved: false,
  });
  vi.mocked(api.watchRemoteEdit).mockResolvedValue();
  vi.mocked(api.closeSession).mockResolvedValue();
  vi.mocked(api.stopRemoteEdits).mockResolvedValue();
  vi.mocked(api.openLocalPath).mockResolvedValue();
  vi.mocked(api.openWithDialog).mockResolvedValue();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useStore.setState(initialState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const mount = () => act(async () => root.render(h(FilerPanel)));

describe("folder drops over SSH", () => {
  const target = "/selection/target";
  let finish: (listing: DirListing) => void;
  const confirm = () => host.querySelector<HTMLButtonElement>(".confirm-dialog .is-primary");
  const switchToLocal = () => act(async () => useStore.setState({ tabs: [], activeId: null }));

  beforeEach(async () => {
    useRemote();
    const targetEntry = { ...entries.find((entry) => entry.isDir)!, name: "target", path: target };
    vi.mocked(api.sftpList).mockImplementation(async (_id, path) => {
      if (path === target) return new Promise<DirListing>((done) => (finish = done));
      return { path, entries: [...entries, targetEntry] };
    });
    await mount();
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => row("target"),
    });
  });

  afterEach(() => {
    delete (document as { elementFromPoint?: unknown }).elementFromPoint;
  });

  async function releaseFolder(type = "pointerup") {
    await drag("folder");
    await act(async () => row("folder").dispatchEvent(new MouseEvent(type, { bubbles: true })));
    expect(vi.mocked(api.sftpList).mock.calls.some(([, path]) => path === target)).toBe(false);
    expect(api.sftpRename).not.toHaveBeenCalled();
  }

  it("drops a cancelled pointer gesture without opening a confirmation", async () => {
    await releaseFolder("pointercancel");
    expect(confirm()).toBeNull();
  });

  it("dismisses a pending confirmation when the user changes tabs", async () => {
    await releaseFolder();
    const button = confirm()!;
    expect(button).not.toBeNull();
    await switchToLocal();
    expect(confirm()).toBeNull();
    button.click();
    expect(api.sftpRename).not.toHaveBeenCalled();
    expect(api.localMoveNoReplace).not.toHaveBeenCalled();
  });

  it("discards a confirmed drop if the user changes tabs during the collision check", async () => {
    await releaseFolder();
    await act(async () => confirm()!.click());
    await switchToLocal();
    await act(async () => finish({ path: target, entries: [] }));
    expect(api.sftpRename).not.toHaveBeenCalled();
    expect(api.localMoveNoReplace).not.toHaveBeenCalled();
  });

  it("moves a confirmed single folder even when the destination listing is truncated", async () => {
    await releaseFolder();
    await act(async () => confirm()!.click());
    await act(async () => finish({ path: target, entries: [], truncated: true }));
    expect(api.sftpRename).toHaveBeenCalledExactlyOnceWith(
      "selection-ssh",
      "/selection/folder",
      "/selection/target/folder",
    );
  });

  it("keeps the entire selection when a truncated listing cannot check every collision", async () => {
    press("file2.txt");
    press("folder", { ctrlKey: true });
    await releaseFolder();
    await act(async () => confirm()!.click());
    await act(async () => finish({ path: target, entries: [], truncated: true }));
    expect(host.textContent).toContain("Move one item at a time");
    expect(api.sftpRename).not.toHaveBeenCalled();
  });
});

it("moves a file dragged onto a folder in a remote listing too", async () => {
  // The same gesture has to work through the SSH/SFTP transport, and its
  // rename call is a different command from the local one.
  useRemote();
  vi.mocked(api.sftpList).mockImplementation(async (_id, path) => {
    const base = path.replace(/\/$/, "");
    const listing = base.endsWith("/folder")
      ? []
      : entries.map((entry) => ({ ...entry, path: `${base}/${entry.name}` }));
    return { path, entries: listing };
  });
  await mount();
  const folderRow = row("folder");
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: () => folderRow,
  });
  const file = row("file2.txt");
  file.setPointerCapture = vi.fn();
  file.hasPointerCapture = () => true;
  await act(async () => {
    file.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 0, clientY: 0 }),
    );
    file.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 40, clientY: 0 }));
  });
  await act(async () => {
    file.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
    await Promise.resolve();
  });
  expect(api.sftpRename).toHaveBeenCalledWith(
    "selection-ssh",
    "/selection/file2.txt",
    "/selection/folder/file2.txt",
  );
  expect(api.localMoveNoReplace).not.toHaveBeenCalled();
  delete (document as unknown as Record<string, unknown>).elementFromPoint;
});

it("moves a file dragged onto a parent folder in the path bar", async () => {
  // Inside /selection/folder, dragging the file onto the "/selection" crumb
  // takes it up one level — the move an empty folder row cannot offer.
  // The parent must not already hold the name: that collision is refused, and
  // this test is about the drop landing at all.
  vi.mocked(api.localList).mockImplementation(async (path) => ({
    path,
    entries:
      path === "/selection"
        ? entries.filter((entry) => entry.name !== "file2.txt")
        : entries.map((entry) => ({ ...entry, path: `${path}/${entry.name}` })),
  }));
  await mount();
  await doubleClick("folder");
  await vi.waitFor(() =>
    expect(
      [...host.querySelectorAll<HTMLElement>(".filer-crumb")].map((c) => c.dataset.dropFolder),
    ).toContain("/selection"),
  );
  const crumb = [...host.querySelectorAll<HTMLElement>(".filer-crumb")].find(
    (candidate) => candidate.dataset.dropFolder === "/selection",
  )!;

  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: () => crumb,
  });
  const file = row("file2.txt");
  file.setPointerCapture = vi.fn();
  file.hasPointerCapture = () => true;
  await act(async () => {
    file.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 0, clientY: 0 }),
    );
    file.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 40, clientY: 0 }));
  });
  expect(crumb.classList.contains("is-drop-target"), "the crumb lights up").toBe(true);
  await act(async () => {
    file.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
    await Promise.resolve();
  });
  expect(api.localMoveNoReplace).toHaveBeenCalledWith(
    "/selection/folder/file2.txt",
    "/selection/file2.txt",
  );
  delete (document as unknown as Record<string, unknown>).elementFromPoint;
});

it("hands the dragged rows to the system when the drag leaves the panel", async () => {
  await mount();
  const folderRow = row("folder");
  // The pointer first lights up the folder row (internal move), then leaves
  // the panel. Leaving has to take the gesture back out of move mode and hand
  // the rows to the system; otherwise touching any folder row captured a drag
  // forever and nothing could ever be dragged out of the window.
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: () => folderRow,
  });
  const panel = host.querySelector<HTMLElement>(".filer-panel")!;
  panel.getBoundingClientRect = () =>
    ({ left: 0, top: 0, right: 300, bottom: 400, width: 300, height: 400, x: 0, y: 0 }) as DOMRect;
  const element = row("file2.txt");
  element.setPointerCapture = vi.fn();
  element.releasePointerCapture = vi.fn();
  element.hasPointerCapture = () => true;
  await act(async () => {
    element.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 10, clientY: 10 }),
    );
    element.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientX: 60, clientY: 10 }),
    );
  });
  expect(folderRow.classList.contains("is-drop-target"), "the move target lit up").toBe(true);
  await act(async () => {
    element.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientX: 600, clientY: 10 }),
    );
  });
  expect(api.startFileDrag).toHaveBeenCalledWith(["/selection/file2.txt"], expect.any(Function));
  expect(api.localMoveNoReplace).not.toHaveBeenCalled();
  expect(folderRow.classList.contains("is-drop-target")).toBe(false);
  delete (document as unknown as Record<string, unknown>).elementFromPoint;
});

it("moves a file dragged onto a folder into it", async () => {
  vi.mocked(api.localList).mockImplementation(async (path) => ({
    path,
    entries: path === "/selection/folder" ? [] : entries,
  }));
  await mount();
  const folderRow = row("folder");
  expect(folderRow.dataset.dropFolder, "a folder can take a drop").toBe("/selection/folder");
  expect(row("file2.txt").dataset.dropFolder, "a file cannot").toBeUndefined();

  // The pointer ends up over the folder row; jsdom has no layout, so the hit
  // test is the one part of the gesture a test has to supply.
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: () => folderRow,
  });
  const file = row("file2.txt");
  file.setPointerCapture = vi.fn();
  file.hasPointerCapture = () => true;
  await act(async () => {
    file.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 0, clientY: 0 }),
    );
    file.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 40, clientY: 0 }));
  });
  expect(row("folder").classList.contains("is-drop-target"), "the folder lights up").toBe(true);

  await act(async () => {
    file.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
    await Promise.resolve();
  });
  expect(api.localMoveNoReplace).toHaveBeenCalledWith(
    "/selection/file2.txt",
    "/selection/folder/file2.txt",
  );
  // The stub outlives the test otherwise, and every later drag in this file
  // would be measured against a row from this one.
  delete (document as unknown as Record<string, unknown>).elementFromPoint;
});

it("does not expose a listbox for a listing that failed", async () => {
  vi.mocked(api.sftpList).mockRejectedValue(new Error("permission denied"));
  useRemote();
  await mount();
  await act(async () => {
    await Promise.resolve();
  });

  const alert = document.querySelector('[role="alert"]');
  expect(alert?.textContent ?? "").toContain("permission denied");
  // A listbox may only contain options: with the error inside it, a screen
  // reader reported "0 items" and never read the reason.
  expect(document.querySelector('[role="listbox"]')).toBeNull();
});

const transferJob = (
  id: string,
  name: string,
  status: api.FileTransfer["status"],
): api.FileTransfer => ({
  context: null,
  id,
  name,
  status,
  sessionId: "selection-ssh",
  revision: 1,
  phase: status,
  transferred: 0,
  total: 100,
  completedFiles: 0,
  totalFiles: 1,
  failedFiles: [],
  error: null,
  attempt: status === "queued" ? 0 : 1,
  sftpChannelsUsed: null,
  options: {
    requests: 32,
    chunkKib: 128,
    files: 16,
    sftpChannels: 1,
    durable: false,
    tar: false,
    rateLimitBps: 0,
  },
});

describe("Filer multiple selection at the real panel entry", () => {
  for (const name of ["plot.png", "CAMERA.JPG", "frame.jpeg", "anim.gif", "result.webp"])
    it(`opens an SSH image ${name} by double-click in read-only preview`, async () => {
      useRemote();
      vi.mocked(api.sftpList).mockImplementation(async (_id, path) => ({
        path,
        entries: [{ ...entries[0], name, path: `/selection/${name}` }],
      }));
      await mount();
      await doubleClick(name);
      expect(api.previewImageFile).toHaveBeenCalledWith("selection-ssh", `/selection/${name}`);
      expect(api.remoteEditPath).not.toHaveBeenCalled();
      expect(api.sftpDownload).not.toHaveBeenCalled();
      expect(api.watchRemoteEdit).not.toHaveBeenCalled();
      expect(api.openLocalPath).not.toHaveBeenCalled();
    });

  it("opens a local image by double-click without launching an external app", async () => {
    vi.mocked(api.localList).mockImplementation(async (path) => ({
      path,
      entries: [{ ...entries[0], name: "frame.PNG", path: "/selection/frame.PNG" }],
    }));
    await mount();
    await doubleClick("frame.PNG");
    expect(api.previewImageFile).toHaveBeenCalledWith(null, "/selection/frame.PNG");
    expect(api.openLocalPath).not.toHaveBeenCalled();
  });

  it("previews the selected SSH image with Enter without enabling remote editing", async () => {
    useRemote();
    vi.mocked(api.sftpList).mockImplementation(async (_id, path) => ({
      path,
      entries: [{ ...entries[0], name: "plot.png", path: "/selection/plot.png" }],
    }));
    await mount();
    press("plot.png");
    await act(async () =>
      host
        .querySelector<HTMLElement>(".filer-list")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(api.previewImageFile).toHaveBeenCalledWith("selection-ssh", "/selection/plot.png");
    expect(api.remoteEditPath).not.toHaveBeenCalled();
    expect(api.sftpDownload).not.toHaveBeenCalled();
    expect(api.watchRemoteEdit).not.toHaveBeenCalled();
    expect(api.openLocalPath).not.toHaveBeenCalled();
  });

  it("does not fall back to editable remote opening when image preview fails", async () => {
    useRemote();
    vi.mocked(api.sftpList).mockImplementation(async (_id, path) => ({
      path,
      entries: [{ ...entries[0], name: "broken.png", path: "/selection/broken.png" }],
    }));
    vi.mocked(api.previewImageFile).mockRejectedValueOnce(new Error("Invalid image header"));
    await mount();
    await doubleClick("broken.png");
    expect(api.remoteEditPath).not.toHaveBeenCalled();
    expect(api.sftpDownload).not.toHaveBeenCalled();
    expect(api.watchRemoteEdit).not.toHaveBeenCalled();
    expect(api.openLocalPath).not.toHaveBeenCalled();
  });

  it("uses read-only image preview for context Open, with explicit external editing", async () => {
    useRemote();
    vi.mocked(api.sftpList).mockImplementation(async (_id, path) => ({
      path,
      entries: [{ ...entries[0], name: "plot.png", path: "/selection/plot.png" }],
    }));
    await mount();
    context("plot.png");
    expect(
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].filter(
        (element) => element.textContent?.trim() === "Preview Image",
      ),
    ).toHaveLength(1);
    await act(async () => menuItem("Preview Image").click());
    expect(api.previewImageFile).toHaveBeenCalledWith("selection-ssh", "/selection/plot.png");
    expect(api.remoteEditPath).not.toHaveBeenCalled();
    context("plot.png");
    await act(async () => menuItem("Open Externally (Editable)").click());
    expect(api.remoteEditPath).toHaveBeenCalledWith(
      "selection-ssh",
      "/selection/plot.png",
      "plot.png",
    );
    expect(api.sftpDownload).toHaveBeenCalled();
    expect(api.watchRemoteEdit).toHaveBeenCalled();
    expect(api.openLocalPath).toHaveBeenCalledWith("/tmp/remote-edit.png", undefined);
  });

  it("preserves ordinary file activation and directory navigation", async () => {
    await mount();
    await doubleClick("file10.txt");
    expect(api.openLocalPath).toHaveBeenCalledWith("/selection/file10.txt", undefined);
    expect(api.previewImageFile).not.toHaveBeenCalled();
    await doubleClick("folder");
    expect(vi.mocked(api.localList).mock.calls.map((call) => call[0])).toContain(
      "/selection/folder",
    );
  });

  it("reopens the watched external draft without downloading over it or restarting its watch", async () => {
    useRemote();
    vi.mocked(api.remoteEditPath).mockResolvedValueOnce({
      path: "/tmp/unsent-draft.txt",
      reused: true,
      // A save the server has not received: kept as it is, not re-downloaded.
      unsaved: true,
    });
    await mount();
    await doubleClick("file10.txt");
    expect(api.remoteEditPath).toHaveBeenCalledWith(
      "selection-ssh",
      "/selection/file10.txt",
      "file10.txt",
    );
    expect(api.sftpDownload).not.toHaveBeenCalled();
    expect(api.watchRemoteEdit).not.toHaveBeenCalled();
    expect(api.openLocalPath).toHaveBeenCalledWith("/tmp/unsent-draft.txt", undefined);
  });

  it("downloads over a reused copy so a file changed on the server opens in its new state", async () => {
    useRemote();
    vi.mocked(api.remoteEditPath).mockResolvedValueOnce({
      path: "/tmp/stale.txt",
      reused: true,
      // Nothing pending: the copy is just older than the file on the server.
      unsaved: false,
    });
    await mount();
    await doubleClick("file10.txt");
    // Downloading over it is the report's fix: it used to open the old bytes.
    expect(api.sftpDownload).toHaveBeenCalledWith(
      "selection-ssh",
      "/selection/file10.txt",
      "/tmp/stale.txt",
      expect.anything(),
      expect.anything(),
    );
    expect(api.watchRemoteEdit).toHaveBeenCalledWith(
      "selection-ssh",
      "/tmp/stale.txt",
      "/selection/file10.txt",
      true,
    );
  });

  it("does not prepare two editable downloads from rapid duplicate activation", async () => {
    useRemote();
    let prepare!: (target: api.RemoteEditPath) => void;
    vi.mocked(api.remoteEditPath).mockReturnValueOnce(
      new Promise<api.RemoteEditPath>((resolve) => {
        prepare = resolve;
      }),
    );
    await mount();
    act(() => {
      for (let i = 0; i < 2; i++) {
        row("file10.txt").dispatchEvent(new MouseEvent("dblclick", { bubbles: true, button: 0 }));
      }
    });
    expect(api.remoteEditPath).toHaveBeenCalledTimes(1);
    await act(async () => prepare({ path: "/tmp/existing.txt", reused: true, unsaved: true }));
    expect(api.openLocalPath).toHaveBeenCalledTimes(1);
  });

  it.each(["prepare", "download", "watch"] as const)(
    "does not continue external editing after its tab closes during %s",
    async (stage) => {
      useRemote();
      let resume!: () => void;
      if (stage === "prepare") {
        vi.mocked(api.remoteEditPath).mockReturnValueOnce(
          new Promise((resolve) => {
            resume = () => resolve({ path: "/tmp/closed-tab.txt", reused: false, unsaved: false });
          }),
        );
      } else {
        vi.mocked(
          stage === "download" ? api.sftpDownload : api.watchRemoteEdit,
        ).mockReturnValueOnce(
          new Promise<void>((resolve) => {
            resume = resolve;
          }),
        );
      }
      await mount();
      await doubleClick("file10.txt");
      await act(async () => useStore.getState().closeTab("selection-ssh"));
      expect(api.stopRemoteEdits).toHaveBeenCalledWith("selection-ssh");
      expect(useStore.getState().tabs).toHaveLength(0);
      await act(async () => resume());
      if (stage === "prepare") expect(api.sftpDownload).not.toHaveBeenCalled();
      if (stage !== "watch") expect(api.watchRemoteEdit).not.toHaveBeenCalled();
      expect(api.openLocalPath).not.toHaveBeenCalled();
      expect(api.openWithDialog).not.toHaveBeenCalled();
    },
  );

  it.each(["prepare", "download", "watch"] as const)(
    "does not continue external editing while its tab is still closing during %s",
    async (stage) => {
      useRemote();
      let resume!: () => void;
      if (stage === "prepare") {
        vi.mocked(api.remoteEditPath).mockReturnValueOnce(
          new Promise((resolve) => {
            resume = () => resolve({ path: "/tmp/closing-tab.txt", reused: false, unsaved: false });
          }),
        );
      } else {
        vi.mocked(
          stage === "download" ? api.sftpDownload : api.watchRemoteEdit,
        ).mockReturnValueOnce(
          new Promise<void>((resolve) => {
            resume = resolve;
          }),
        );
      }
      let finishClose!: () => void;
      vi.mocked(api.closeSession).mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishClose = resolve;
        }),
      );
      await mount();
      await doubleClick("file10.txt");
      let closing!: Promise<void>;
      act(() => {
        closing = useStore.getState().closeTab("selection-ssh");
      });
      try {
        expect(useStore.getState().tabs).toHaveLength(1);
        await act(async () => resume());
        if (stage === "prepare") expect(api.sftpDownload).not.toHaveBeenCalled();
        if (stage !== "watch") expect(api.watchRemoteEdit).not.toHaveBeenCalled();
        expect(api.openLocalPath).not.toHaveBeenCalled();
      } finally {
        await act(async () => {
          finishClose();
          await closing;
        });
      }
    },
  );

  it("does not open a reused draft after the source tab has closed", async () => {
    useRemote();
    let resume!: (target: api.RemoteEditPath) => void;
    vi.mocked(api.remoteEditPath).mockReturnValueOnce(
      new Promise((resolve) => {
        resume = resolve;
      }),
    );
    await mount();
    context("file10.txt");
    await act(async () => menuItem("Open With…").click());
    await act(async () => useStore.getState().closeTab("selection-ssh"));
    await act(async () => resume({ path: "/tmp/unsent-draft.txt", reused: true, unsaved: true }));
    expect(api.sftpDownload).not.toHaveBeenCalled();
    expect(api.watchRemoteEdit).not.toHaveBeenCalled();
    expect(api.openWithDialog).not.toHaveBeenCalled();
  });

  it("does not prepare a remote edit if its tab closes while choosing an application", async () => {
    platform.mac = true;
    useRemote();
    let picked!: (path: string) => void;
    vi.mocked(nativeDialog.open).mockReturnValueOnce(
      new Promise<string>((resolve) => {
        picked = resolve;
      }),
    );
    await mount();
    context("file10.txt");
    await act(async () => menuItem("Open With…").click());
    await act(async () => useStore.getState().closeTab("selection-ssh"));
    await act(async () => picked("/Applications/Editor.app"));
    expect(api.remoteEditPath).not.toHaveBeenCalled();
    expect(api.openLocalPath).not.toHaveBeenCalled();
  });

  it("keeps an external edit owned by A when the user only switches to tab B", async () => {
    useRemote();
    let downloaded!: () => void;
    vi.mocked(api.sftpDownload).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        downloaded = resolve;
      }),
    );
    await mount();
    await doubleClick("file10.txt");
    const second = remoteTab("selection-ssh-b");
    await act(async () => {
      useStore.setState({
        tabs: [...useStore.getState().tabs, second],
        activeId: second.info.id,
        panes: [{ id: initialState.activePaneId, activeTabId: second.info.id }],
      });
    });
    await act(async () => downloaded());
    expect(api.watchRemoteEdit).toHaveBeenCalledWith(
      "selection-ssh",
      "/tmp/remote-edit.png",
      "/selection/file10.txt",
      false,
    );
    expect(api.openLocalPath).toHaveBeenCalledWith("/tmp/remote-edit.png", undefined);
  });

  it.each([false, true])(
    "does not release B's directory loading state when A's external download finishes (failed=%s)",
    async (failed) => {
      useRemote();
      let finishDownload!: () => void;
      let failDownload!: (error: Error) => void;
      vi.mocked(api.sftpDownload).mockReturnValueOnce(
        new Promise<void>((resolve, reject) => {
          finishDownload = resolve;
          failDownload = reject;
        }),
      );
      await mount();
      await doubleClick("file10.txt");
      const pendingListings: (() => void)[] = [];
      vi.mocked(api.sftpList).mockImplementation(
        async (_id, path) =>
          new Promise<DirListing>((resolve) => {
            pendingListings.push(() => resolve({ path, entries }));
          }),
      );
      const second = remoteTab("selection-ssh-b");
      await act(async () => {
        useStore.setState({
          tabs: [...useStore.getState().tabs, second],
          activeId: second.info.id,
          panes: [{ id: initialState.activePaneId, activeTabId: second.info.id }],
        });
      });
      expect(toolbar("Home folder").disabled).toBe(true);
      await act(async () => {
        if (failed) failDownload(Error("A's external download failed"));
        else finishDownload();
      });
      expect(toolbar("Home folder").disabled).toBe(true);
      expect(host.textContent).not.toContain("A's external download failed");
      if (failed) expect(api.openLocalPath).not.toHaveBeenCalled();
      else expect(api.openLocalPath).toHaveBeenCalledWith("/tmp/remote-edit.png", undefined);
      await act(async () => pendingListings.forEach((finish) => finish()));
      expect(toolbar("Home folder").disabled).toBe(false);
    },
  );

  it("previews a single local image via raw IPC without opening or copying it", async () => {
    vi.mocked(api.localList).mockImplementation(async (path) => ({
      path,
      entries: [{ ...entries[0], name: "plot.png", path: "/selection/plot.png" }],
    }));
    await mount();
    context("plot.png");
    await act(async () => menuItem("Preview Image").click());
    expect(api.previewImageFile).toHaveBeenCalledWith(null, "/selection/plot.png");
    expect(api.sftpDownload).not.toHaveBeenCalled();
    expect(api.watchRemoteEdit).not.toHaveBeenCalled();
  });

  it("previews an SSH image using the active session, never remote-edit sync", async () => {
    useRemote();
    vi.mocked(api.sftpList).mockImplementation(async (_id, path) => ({
      path,
      entries: [{ ...entries[0], name: "camera.webp", path: "/selection/camera.webp" }],
    }));
    await mount();
    context("camera.webp");
    await act(async () => menuItem("Preview Image").click());
    expect(api.previewImageFile).toHaveBeenCalledWith("selection-ssh", "/selection/camera.webp");
    expect(api.sftpDownload).not.toHaveBeenCalled();
    expect(api.watchRemoteEdit).not.toHaveBeenCalled();
  });
  it("adds and toggles paths with Ctrl instead of replacing the selection", async () => {
    await mount();
    press("file10.txt");
    press("file3.txt", { ctrlKey: true });
    expect(chosen()).toEqual(["file3.txt", "file10.txt"]);
    press("file10.txt", { ctrlKey: true });
    expect(chosen()).toEqual(["file3.txt"]);
    press("file2.txt");
    expect(chosen()).toEqual(["file2.txt"]);
    press("file2.txt", { ctrlKey: true });
    expect(chosen()).toEqual([]);
    expect(viewMenuItem("Delete").disabled).toBe(true);
  });

  it("uses displayed order for Shift ranges and keeps paths selected after sorting", async () => {
    await mount();
    press("file10.txt");
    press("file2.txt", { shiftKey: true });
    expect(chosen()).toEqual(["file2.txt", "file3.txt", "file10.txt"]);
    act(() => useStore.getState().setFilerSort({ key: "name", direction: "asc", explicit: true }));
    expect(chosen()).toEqual(["file2.txt", "file3.txt", "file10.txt"]);
    press("folder");
    press("file3.txt", { shiftKey: true });
    expect(chosen()).toEqual(["folder", "file2.txt", "file3.txt"]);
  });

  it("uses Command for additive selection on macOS", async () => {
    platform.mac = true;
    await mount();
    press("file10.txt");
    press("file3.txt", { metaKey: true });
    expect(chosen()).toEqual(["file3.txt", "file10.txt"]);
    press("file10.txt", { metaKey: true });
    expect(chosen()).toEqual(["file3.txt"]);
  });

  it("selects everything with the physical A key on a non-Latin layout", async () => {
    await mount();
    const list = host.querySelector<HTMLElement>(".filer-list")!;
    // A Cyrillic layout sends `ф` for the key that sits where A does.
    act(() =>
      list.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ф", code: "KeyA", ctrlKey: true, bubbles: true }),
      ),
    );
    expect(chosen()).toHaveLength(4);
  });
  it("supports Ctrl+A and Escape within the list and clears selection on refresh", async () => {
    await mount();
    const list = host.querySelector<HTMLElement>(".filer-list")!;
    act(() =>
      list.dispatchEvent(new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true })),
    );
    expect(chosen()).toHaveLength(4);
    expect(list.getAttribute("aria-multiselectable")).toBe("true");
    expect(host.querySelectorAll('[aria-selected="true"]')).toHaveLength(4);
    act(() => list.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(chosen()).toEqual([]);
    press("file10.txt");
    press("file3.txt", { ctrlKey: true });
    runViewMenu("Refresh");
    await act(async () => {});
    expect(chosen()).toEqual([]);
  });

  it("preserves a right-clicked group and copies every selected path", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: write },
    });
    await mount();
    press("file10.txt");
    press("file3.txt", { ctrlKey: true });
    context("file10.txt");
    expect(chosen()).toEqual(["file3.txt", "file10.txt"]);
    await act(async () => menuItem("Copy Path").click());
    expect(write).toHaveBeenCalledWith("/selection/file3.txt\n/selection/file10.txt");
    context("file2.txt");
    expect(chosen()).toEqual(["file2.txt"]);
  });

  for (const remote of [false, true])
    it(`confirms and removes the complete ${remote ? "remote" : "local"} selection`, async () => {
      if (remote) useRemote();
      await mount();
      press("file10.txt");
      press("folder", { ctrlKey: true });
      runViewMenu("Delete");
      const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
      expect(dialog.textContent).toContain("2 selected items");
      expect(dialog.textContent).toContain("/selection/file10.txt");
      expect(dialog.textContent).toContain("/selection/folder");
      expect(api.localRemove).not.toHaveBeenCalled();
      expect(api.sftpRemove).not.toHaveBeenCalled();
      await act(async () => dialog.querySelector<HTMLButtonElement>(".is-danger")!.click());
      if (remote) {
        expect(vi.mocked(api.sftpRemove).mock.calls).toEqual([
          ["selection-ssh", "/selection/folder", true, true],
          ["selection-ssh", "/selection/file10.txt", false, false],
        ]);
      } else {
        expect(vi.mocked(api.localRemove).mock.calls).toEqual([
          ["/selection/folder", true, true],
          ["/selection/file10.txt", false, false],
        ]);
      }
      expect(chosen()).toEqual([]);
    });

  it("says a folder goes with its contents and asks the backend to delete recursively", async () => {
    await mount();
    press("folder");
    runViewMenu("Delete");
    const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain("Delete Folder");
    expect(dialog.textContent).toContain("everything inside it");
    const danger = dialog.querySelector<HTMLButtonElement>(".is-danger")!;
    expect(danger.textContent).toBe("Delete Folder and Contents");
    // Enter on an untouched dialog must still cancel, not delete.
    const cancel = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Cancel",
    )!;
    expect(document.activeElement).toBe(cancel);
    await act(async () => danger.click());
    expect(vi.mocked(api.localRemove).mock.calls).toEqual([["/selection/folder", true, true]]);
  });

  it("deletes a single file without the recursive flag", async () => {
    await mount();
    press("file2.txt");
    runViewMenu("Delete");
    const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(dialog.textContent).not.toContain("everything inside it");
    const danger = dialog.querySelector<HTMLButtonElement>(".is-danger")!;
    expect(danger.textContent).toBe("Delete");
    await act(async () => danger.click());
    expect(vi.mocked(api.localRemove).mock.calls).toEqual([["/selection/file2.txt", false, false]]);
  });

  it("keeps failed deletions selected, reports errors, and continues the other selected items", async () => {
    const removed = new Set<string>();
    vi.mocked(api.localList).mockImplementation(async (path) => ({
      path,
      entries: entries.filter((entry) => !removed.has(entry.path)),
    }));
    vi.mocked(api.localRemove).mockImplementation(async (path) => {
      if (path.endsWith("file2.txt")) throw Error("permission denied");
      removed.add(path);
    });
    await mount();
    press("file10.txt");
    press("file2.txt", { shiftKey: true });
    runViewMenu("Delete");
    await act(async () =>
      host.querySelector<HTMLButtonElement>(".confirm-dialog .is-danger")!.click(),
    );
    expect(api.localRemove).toHaveBeenCalledTimes(3);
    expect(chosen()).toEqual(["file2.txt"]);
    expect(host.textContent).toContain("file2.txt: permission denied");
  });

  it("cancels deletion without removing anything and closes stale confirmations on a source change", async () => {
    await mount();
    press("file10.txt");
    press("file3.txt", { ctrlKey: true });
    runViewMenu("Delete");
    await act(async () =>
      [...host.querySelectorAll<HTMLButtonElement>(".confirm-dialog button")]
        .find((button) => button.textContent === "Cancel")!
        .click(),
    );
    expect(api.localRemove).not.toHaveBeenCalled();
    runViewMenu("Delete");
    await act(async () => useRemote());
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(chosen()).toEqual([]);
  });

  it("downloads all selected files and folders in one transfer plan", async () => {
    useRemote();
    vi.mocked(nativeDialog.open).mockResolvedValue("/downloads");
    await mount();
    press("file10.txt");
    press("folder", { ctrlKey: true });
    await act(async () => toolbar("Download file or folder").click());
    expect(api.transferFiles).toHaveBeenCalledWith(
      "selection-ssh",
      [
        { local: "/downloads/folder", remote: "/selection/folder", upload: false, directory: true },
        {
          local: "/downloads/file10.txt",
          remote: "/selection/file10.txt",
          upload: false,
          directory: false,
        },
      ],
      expect.any(Function),
      expect.any(String),
    );
  });

  it("asks before a directory download overwrites a same-named item", async () => {
    useRemote();
    vi.mocked(nativeDialog.open).mockResolvedValue("/downloads");
    vi.mocked(api.localList).mockImplementation(async (path) => ({
      path,
      entries: path === "/downloads" ? [entries[0]] : entries,
    }));
    vi.mocked(nativeDialog.ask).mockResolvedValue(false);
    await mount();
    press("file10.txt");
    press("folder", { ctrlKey: true });
    await act(async () => toolbar("Download file or folder").click());
    expect(nativeDialog.ask).toHaveBeenCalledWith(
      // A single clash gets the singular wording: "1 item(s) already exist ...
      // Replace them?" disagreed with itself three ways on the last line
      // before an irreversible overwrite.
      expect.stringContaining("A file with this name already exists"),
      expect.objectContaining({ title: "Replace Existing Items" }),
    );
    expect(api.transferFiles).not.toHaveBeenCalled();
  });

  it("accepts another download while earlier downloads are still pending", async () => {
    useRemote();
    const complete: (() => void)[] = [];
    vi.mocked(api.transferFiles).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          complete.push(resolve);
        }),
    );
    vi.mocked(nativeDialog.save)
      .mockResolvedValueOnce("/downloads/first.txt")
      .mockResolvedValueOnce("/downloads/second.txt");
    await mount();
    press("file10.txt");
    await act(async () => toolbar("Download file or folder").click());
    expect(api.transferFiles).toHaveBeenCalledTimes(1);
    expect(toolbar("Download file or folder").disabled).toBe(false);
    press("file2.txt");
    await act(async () => toolbar("Download file or folder").click());
    expect(api.transferFiles).toHaveBeenCalledTimes(2);
    const calls = vi.mocked(api.transferFiles).mock.calls;
    expect(calls[0][1]).toEqual([
      {
        local: "/downloads/first.txt",
        remote: "/selection/file10.txt",
        upload: false,
        directory: false,
      },
    ]);
    expect(calls[1][1]).toEqual([
      {
        local: "/downloads/second.txt",
        remote: "/selection/file2.txt",
        upload: false,
        directory: false,
      },
    ]);
    expect(calls[0][3]).not.toBe(calls[1][3]);
    await act(async () => complete.forEach((resolve) => resolve()));
  });

  it("shows backend queue states and opens the transfer center to cancel a waiting job", async () => {
    useRemote();
    const pending: { resolve: () => void; reject: (error: Error) => void }[] = [];
    vi.mocked(api.transferFiles).mockImplementation(
      () => new Promise<void>((resolve, reject) => pending.push({ resolve, reject })),
    );
    vi.mocked(nativeDialog.save).mockResolvedValue("/downloads/target.txt");
    await act(async () => root.render(h("div", null, h(FilerPanel), h(TransferCenter))));
    for (const name of ["file10.txt", "file2.txt", "file3.txt"]) {
      press(name);
      await act(async () => toolbar("Download file or folder").click());
    }
    expect(api.transferFiles).toHaveBeenCalledTimes(3);
    const ids = vi.mocked(api.transferFiles).mock.calls.map((call) => call[3]!);
    const snapshots = ids.map((id, index) =>
      transferJob(id, `job-${index}`, index < 2 ? "running" : "queued"),
    );
    act(() => snapshots.forEach((job) => useFileTransfers.getState().update(job)));
    expect(host.querySelector(".filer-transfer-summary")!.textContent).toContain(
      "2 running · 1 queued",
    );
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Open transfer queue"]')!.click());
    expect(host.querySelector(".transfer-center-popover")).not.toBeNull();
    const queued = [...host.querySelectorAll<HTMLElement>(".transfer-job")].find((job) =>
      job.textContent!.includes("job-2"),
    )!;
    await act(async () =>
      [...queued.querySelectorAll("button")]
        .find((button) => button.textContent === "Cancel")!
        .click(),
    );
    expect(api.controlFileTransfer).toHaveBeenCalledWith(ids[2], "cancel");
    await act(async () => {
      useFileTransfers.getState().update({ ...snapshots[2], revision: 2, status: "cancelled" });
      pending[2].reject(Error("transfer cancelled"));
    });
    expect(useStore.getState().error).toBeNull();
    expect(host.querySelector(".filer-transfer-summary")!.textContent).toContain(
      "2 running · 0 queued",
    );
    await act(async () => {
      pending[0].resolve();
      pending[1].resolve();
    });
  });

  it("keeps a later job independent when an earlier download fails after the panel unmounts", async () => {
    useRemote();
    let failFirst!: (error: Error) => void;
    let finishSecond!: () => void;
    vi.mocked(api.transferFiles)
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          failFirst = reject;
        }),
      )
      .mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishSecond = resolve;
        }),
      );
    vi.mocked(nativeDialog.save).mockResolvedValue("/downloads/target.txt");
    await mount();
    press("file10.txt");
    await act(async () => toolbar("Download file or folder").click());
    press("file2.txt");
    await act(async () => toolbar("Download file or folder").click());
    act(() => root.render(null));
    await act(async () => failFirst(Error("connection lost")));
    expect(useStore.getState().error).toContain("file10.txt");
    expect(useStore.getState().error).toContain("connection lost");
    expect(useStore.getState().errorSessionId).toBe("selection-ssh");
    await act(async () => finishSecond());
    expect(api.cancelTransfer).not.toHaveBeenCalled();
  });

  it("serializes destination pickers and rejects a stale single-file selection", async () => {
    useRemote();
    let choose!: (value: string) => void;
    vi.mocked(nativeDialog.save).mockReturnValueOnce(
      new Promise((resolve) => {
        choose = resolve;
      }),
    );
    await mount();
    press("file10.txt");
    act(() => toolbar("Download file or folder").click());
    expect(toolbar("Download file or folder").disabled).toBe(true);
    act(() => toolbar("Download file or folder").click());
    expect(nativeDialog.save).toHaveBeenCalledTimes(1);
    await act(async () => useStore.setState({ tabs: [], activeId: null }));
    await act(async () => choose("/downloads/stale.txt"));
    expect(api.transferFiles).not.toHaveBeenCalled();
  });

  it("starts no download when its destination picker is cancelled or its source changes", async () => {
    useRemote();
    vi.mocked(nativeDialog.open).mockResolvedValueOnce(null);
    await mount();
    press("file10.txt");
    press("folder", { ctrlKey: true });
    await act(async () => toolbar("Download file or folder").click());
    expect(api.transferFiles).not.toHaveBeenCalled();
    let finish!: (value: string) => void;
    vi.mocked(nativeDialog.open).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    act(() => toolbar("Download file or folder").click());
    await act(async () => useStore.setState({ tabs: [], activeId: null }));
    await act(async () => finish("/downloads"));
    expect(api.transferFiles).not.toHaveBeenCalled();
  });

  for (const stale of ["switch", "unmount"])
    it(`starts no download when its destination listing completes after ${stale}`, async () => {
      useRemote();
      vi.mocked(nativeDialog.open).mockResolvedValueOnce("/downloads");
      let finishListing!: (listing: DirListing) => void;
      vi.mocked(api.localList).mockImplementation(async (path) =>
        path === "/downloads"
          ? new Promise<DirListing>((resolve) => {
              finishListing = resolve;
            })
          : { path, entries },
      );
      await mount();
      press("folder");
      await act(async () => toolbar("Download file or folder").click());
      expect(api.localList).toHaveBeenCalledWith("/downloads");
      await act(async () => {
        if (stale === "unmount") root.render(null);
        else useStore.setState({ tabs: [], activeId: null });
      });
      await act(async () => finishListing({ path: "/downloads", entries: [] }));
      expect(api.transferFiles).not.toHaveBeenCalled();
    });

  it("does not ask to replace files for an obsolete destination listing", async () => {
    useRemote();
    vi.mocked(nativeDialog.open).mockResolvedValueOnce("/downloads");
    let finishListing!: (listing: DirListing) => void;
    vi.mocked(api.localList).mockImplementation(async (path) =>
      path === "/downloads"
        ? new Promise<DirListing>((resolve) => {
            finishListing = resolve;
          })
        : { path, entries },
    );
    await mount();
    press("folder");
    await act(async () => toolbar("Download file or folder").click());
    await act(async () => useStore.setState({ tabs: [], activeId: null }));
    await act(async () => finishListing({ path: "/downloads", entries }));
    expect(nativeDialog.ask).not.toHaveBeenCalled();
    expect(api.transferFiles).not.toHaveBeenCalled();
  });

  it("hands every selected local path to the native drag without collapsing the group", async () => {
    await mount();
    press("file10.txt");
    press("folder", { ctrlKey: true });
    await drag("file10.txt");
    expect(api.startFileDrag).toHaveBeenCalledWith(
      ["/selection/folder", "/selection/file10.txt"],
      expect.any(Function),
    );
    expect(chosen()).toEqual(["folder", "file10.txt"]);
  });

  it("stages every selected remote path before handing the complete group to the native drag", async () => {
    useRemote();
    await mount();
    press("file10.txt");
    press("folder", { ctrlKey: true });
    await drag("file10.txt");
    expect(api.transferFiles).toHaveBeenCalledWith(
      "selection-ssh",
      [
        { local: "/staging/folder", remote: "/selection/folder", upload: false, directory: true },
        {
          local: "/staging/file10.txt",
          remote: "/selection/file10.txt",
          upload: false,
          directory: false,
        },
      ],
      expect.any(Function),
      expect.any(String),
    );
    expect(api.startFileDrag).toHaveBeenCalledWith(
      ["/staging/folder", "/staging/file10.txt"],
      expect.any(Function),
    );
  });

  it("cancels a remote group released during staging without handing partial files to the system", async () => {
    useRemote();
    let reject!: (error: Error) => void;
    vi.mocked(api.transferFiles).mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    await mount();
    press("file10.txt");
    press("folder", { ctrlKey: true });
    await drag("file10.txt");
    const transferId = vi.mocked(api.transferFiles).mock.calls[0][3];
    act(() => window.dispatchEvent(new Event("pointerup")));
    expect(api.cancelTransfer).toHaveBeenCalledWith(transferId);
    await act(async () => reject(Error("transfer cancelled")));
    expect(api.startFileDrag).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Cancelled");
  });

  describe("Filer state surfaces", () => {
    it("shows a failed listing as an error with a retry, not as an empty folder", async () => {
      let fail = true;
      vi.mocked(api.localList).mockImplementation(async (path) => {
        if (fail) throw Error("permission denied");
        return { path, entries };
      });
      await mount();
      await act(async () => {});
      const error = host.querySelector<HTMLElement>(".panel-empty.is-error")!;
      expect(error.textContent).toContain("permission denied");
      expect(host.querySelector(".panel-empty-action")!.textContent).toBe("Retry");
      fail = false;
      await act(async () => error.querySelector<HTMLButtonElement>(".panel-empty-action")!.click());
      await act(async () => {});
      expect(host.querySelectorAll(".filer-entry")).toHaveLength(entries.length);
      expect(host.querySelector(".panel-empty.is-error")).toBeNull();
    });

    it("names an empty folder instead of rendering a blank list", async () => {
      vi.mocked(api.localList).mockResolvedValue({ path: "/selection", entries: [] });
      await mount();
      await act(async () => {});
      // The message is what these cases assert; an action now sits beside it.
      expect(host.querySelector(".panel-empty")?.textContent).toContain("This folder is empty.");
    });
  });

  describe("Filer transfer failure recovery", () => {
    it("retries a failed local drop copy from the footer into the original folder", async () => {
      vi.mocked(api.localCopyInto)
        .mockRejectedValueOnce(Error("disk temporarily unavailable"))
        .mockResolvedValueOnce({ files: 1, skipped: 0 });
      await mount();
      await act(async () => {
        webviewDrop.listener?.({
          payload: {
            type: "drop",
            paths: ["/incoming/notes.txt"],
            position: { toLogical: () => ({ x: 0, y: 0 }) },
          },
        });
      });
      const retry = host.querySelector<HTMLButtonElement>(".filer-transfer-retry");
      expect(retry).not.toBeNull();
      expect(host.querySelector(".panel-empty.is-error")?.textContent).toContain(
        "disk temporarily unavailable",
      );
      expect(api.localCopyInto).toHaveBeenCalledTimes(1);
      await act(async () => retry!.click());
      expect(api.localCopyInto).toHaveBeenCalledTimes(2);
      expect(api.localCopyInto).toHaveBeenNthCalledWith(
        2,
        "/incoming/notes.txt",
        "/selection",
        expect.any(Function),
      );
      expect(host.querySelector(".panel-empty.is-error")).toBeNull();
      expect(host.querySelector(".filer-transfer-retry")).toBeNull();
      expect(host.querySelector(".filer-transfer.is-complete")).not.toBeNull();
      const listingsBeforeRefresh = vi.mocked(api.localList).mock.calls.length;
      const refresh = viewMenuItem("Refresh");
      await act(async () => refresh.click());
      expect(api.localList).toHaveBeenCalledTimes(listingsBeforeRefresh + 1);
    });

    const dropPaths = (paths: string[]) =>
      act(async () => {
        webviewDrop.listener?.({
          payload: {
            type: "drop",
            paths,
            position: { toLogical: () => ({ x: 0, y: 0 }) },
          },
        });
      });

    it("retries only the copies that had not finished yet", async () => {
      vi.mocked(api.localCopyInto)
        .mockResolvedValueOnce({ files: 1, skipped: 0 })
        .mockRejectedValueOnce(Error("disk full"))
        .mockResolvedValueOnce({ files: 1, skipped: 0 });
      await mount();
      await dropPaths(["/incoming/a.txt", "/incoming/b.txt"]);
      // The first file landed; the second failed. The retry must not copy the
      // first one over itself again.
      expect(api.localCopyInto).toHaveBeenCalledTimes(2);
      const retry = host.querySelector<HTMLButtonElement>(".filer-transfer-retry")!;
      await act(async () => retry.click());
      expect(api.localCopyInto).toHaveBeenCalledTimes(3);
      expect(api.localCopyInto).toHaveBeenNthCalledWith(
        3,
        "/incoming/b.txt",
        "/selection",
        expect.any(Function),
      );
    });

    for (const confirmed of [true, false])
      it(`asks before a local drop replaces a same-named entry (accepted=${confirmed})`, async () => {
        vi.mocked(nativeDialog.ask).mockResolvedValueOnce(confirmed);
        await mount();
        await dropPaths(["/incoming/file2.txt"]);
        expect(nativeDialog.ask).toHaveBeenCalledExactlyOnceWith(
          "A file with this name already exists in this folder. Replace it?",
          expect.objectContaining({ title: "Replace Existing Items" }),
        );
        expect(api.localCopyInto).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      });

    /** Picks one local file and uploads it; settles once the attempt is over. */
    const startUpload = async () => {
      vi.mocked(nativeDialog.open).mockResolvedValue(["/local/notes.txt"]);
      await act(async () => {
        toolbar("Upload files or folders").click();
      });
      await act(async () => {
        menuItem("Upload Files…").click();
      });
      await act(async () => {});
    };

    it("retains failed uploads in the shared queue and leaves browsing available", async () => {
      useRemote();
      vi.mocked(api.transferFiles).mockImplementation(async (_session, _items, _progress, id) => {
        useFileTransfers.getState().update({
          ...transferJob(id!, "notes.txt", "error"),
          error: { code: "network", message: "connection lost", retryable: true },
        });
        throw Error("connection lost");
      });
      await mount();
      await startUpload();
      expect(useStore.getState().error).toContain("connection lost");
      expect(viewMenuItem("Refresh").disabled).toBe(false);
      expect(host.querySelector(".filer-transfer-summary")!.textContent).toContain("1 failed");
      await act(async () =>
        host.querySelector<HTMLButtonElement>(".filer-transfer-summary button")!.click(),
      );
      expect(useFileTransfers.getState().open).toBe(true);
      expect(vi.mocked(api.transferFiles).mock.calls[0][1]).toEqual([
        { local: "/local/notes.txt", remote: "/selection/notes.txt", upload: true },
      ]);
    });

    it("leaves the queue entry accessible while an upload is pending", async () => {
      useRemote();
      vi.mocked(api.transferFiles).mockImplementation(async (_session, _items, _progress, id) => {
        useFileTransfers.getState().update(transferJob(id!, "notes.txt", "running"));
        return new Promise(() => {});
      });
      await mount();
      await startUpload();
      const button = host.querySelector<HTMLButtonElement>(".filer-transfer-summary button")!;
      expect(button.closest('[role="progressbar"]')).toBeNull();
      expect(button.disabled).toBe(false);
      expect(toolbar("Upload files or folders").disabled).toBe(false);
      expect(host.querySelector(".filer-transfer")).toBeNull();
    });

    it("reports failure before scheduling and accepts another upload", async () => {
      useRemote();
      vi.mocked(api.transferFiles).mockRejectedValue(Error("connection lost"));
      await mount();
      await startUpload();
      expect(useStore.getState().error).toContain("connection lost");
      await startUpload();
      expect(api.transferFiles).toHaveBeenCalledTimes(2);
    });
  });
  describe("Filer browsing surfaces", () => {
    it("shows the size beside the name and sorts by it from the view menu", async () => {
      const sized = entries.map((entry, index) => ({ ...entry, size: [30, 10, 20, 0][index] }));
      vi.mocked(api.localList).mockResolvedValue({ path: "/selection", entries: sized });
      await mount();
      await act(async () => {});
      const size = (name: string) => row(name).querySelector(".filer-meta-size")?.textContent ?? "";
      expect(size("file10.txt")).toBe("30 B");
      // A folder has no size of its own, so the slot is absent rather than a
      // dash that would read as a small number.
      expect(size("folder")).toBe("");
      // The list has no column captions; the sort is one of the view menu's
      // choices, and the checked entry carries the direction it is in.
      runViewMenu("Sort by size");
      await act(async () => {});
      expect(viewMenuItem("Sort by size").textContent).toContain("↑");
      expect(rows().map((element) => element.querySelector(".row-label")!.textContent)).toEqual([
        "folder",
        "file2.txt",
        "file3.txt",
        "file10.txt",
      ]);
      runViewMenu("Sort by size");
      await act(async () => {});
      expect(viewMenuItem("Sort by size").textContent).toContain("↓");
      expect(rows().map((element) => element.querySelector(".row-label")!.textContent)).toEqual([
        "folder",
        "file10.txt",
        "file3.txt",
        "file2.txt",
      ]);
    });

    it("opens the home folder from the path row", async () => {
      await mount();
      await act(async () => {});
      vi.mocked(api.localHome).mockResolvedValue("/home/tester");
      const listed: string[] = [];
      vi.mocked(api.localList).mockImplementation(async (path) => {
        listed.push(path);
        return { path, entries };
      });
      await act(async () => {
        host.querySelector<HTMLButtonElement>('.filer-path [aria-label="Home folder"]')!.click();
      });
      await act(async () => {});
      expect(listed[listed.length - 1]).toBe("/home/tester");
      // The path bar is a trail until asked to become a field, so the folder
      // on screen is read from the current crumb.
      expect(host.querySelector('.filer-crumb[aria-current="location"]')!.textContent).toBe(
        "tester",
      );
    });

    it("offers every ancestor of the open folder and navigates to the clicked one", async () => {
      const listed: string[] = [];
      vi.mocked(api.localList).mockImplementation(async (path) => {
        listed.push(path);
        return { path, entries };
      });
      await mount();
      await act(async () => {});
      const crumbs = () =>
        [...host.querySelectorAll<HTMLElement>(".filer-crumb")].map((crumb) => crumb.textContent);
      expect(crumbs()).toEqual(["/", "selection"]);
      await act(async () => {
        host.querySelectorAll<HTMLButtonElement>(".filer-crumb")[0].click();
      });
      await act(async () => {});
      expect(listed[listed.length - 1]).toBe("/");
      expect(crumbs()).toEqual(["/"]);
    });

    it("splits a Windows path into drive and folders and titles each full target", async () => {
      vi.mocked(api.localList).mockImplementation(async (path) => ({ path, entries }));
      await mount();
      await act(async () => {});
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[aria-label="Edit path"]')!.click();
      });
      const input = host.querySelector<HTMLInputElement>(".filer-path-edit")!;
      type(input, "C:\\Users\\me");
      await act(async () =>
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
      );
      await act(async () => {});
      const crumbs = [...host.querySelectorAll<HTMLElement>(".filer-crumb")];
      expect(crumbs.map((crumb) => crumb.textContent)).toEqual(["C:", "Users", "me"]);
      expect(crumbs.map((crumb) => crumb.getAttribute("title"))).toEqual([
        // The drive stop leads to the drive root: `C:` alone is Windows'
        // "current directory on C:", a different folder.
        "C:\\",
        "C:\\Users",
        "C:\\Users\\me",
      ]);
    });

    it("draws no trail at the drives root and keeps Delete refused there", async () => {
      vi.mocked(api.localHome).mockResolvedValue(api.LOCAL_DRIVES_ROOT);
      await mount();
      await act(async () => {});
      expect(host.querySelectorAll(".filer-crumb")).toHaveLength(0);
      press("file10.txt");
      act(() =>
        host
          .querySelector<HTMLElement>(".filer-list")!
          .dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true })),
      );
      expect(host.querySelector('[role="alertdialog"]')).toBeNull();
      expect(api.localRemove).not.toHaveBeenCalled();
    });

    it("removes the selection with the Delete key through the same confirmation", async () => {
      await mount();
      press("file10.txt");
      press("file3.txt", { ctrlKey: true });
      act(() =>
        host
          .querySelector<HTMLElement>(".filer-list")!
          .dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true })),
      );
      const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
      expect(dialog.textContent).toContain("2 selected items");
      expect(api.localRemove).not.toHaveBeenCalled();
      await act(async () =>
        [...dialog.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent === "Cancel")!
          .click(),
      );
      expect(api.localRemove).not.toHaveBeenCalled();
    });
  });

  describe("Filer rename", () => {
    const editor = () => host.querySelector<HTMLInputElement>(".filer-new-entry input");
    const list = () => host.querySelector<HTMLElement>(".filer-list")!;
    /** A full press-and-release, the way a real click arrives. The group a
     *  second click collapses is decided on the release, not the press. */
    const click = (name: string, options: MouseEventInit = {}) =>
      act(() => {
        const element = row(name);
        element.setPointerCapture = vi.fn();
        element.hasPointerCapture = () => false;
        element.dispatchEvent(
          new MouseEvent("pointerdown", { bubbles: true, button: 0, ...options }),
        );
        element.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true, button: 0, ...options }),
        );
        element.dispatchEvent(
          new MouseEvent("pointerup", { bubbles: true, button: 0, ...options }),
        );
      });

    it("drops the listbox role while an entry is renamed in place", async () => {
      await mount();
      press("file2.txt");
      act(() => list().dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true })));
      expect(editor(), "the rename editor opened").toBeTruthy();
      // A listbox may only contain options, and this editor is an input.
      expect(document.querySelector('[role="listbox"]')).toBeNull();
    });

    for (const remote of [false, true])
      it(`renames the focused ${remote ? "remote" : "local"} entry in place`, async () => {
        if (remote) useRemote();
        await mount();
        press("file2.txt");
        act(() => list().dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true })));
        const input = editor()!;
        expect(input.value).toBe("file2.txt");
        type(input, "renamed.txt");
        await act(async () =>
          input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
        );
        if (remote) {
          expect(api.sftpRename).toHaveBeenCalledWith(
            "selection-ssh",
            "/selection/file2.txt",
            "/selection/renamed.txt",
          );
        } else {
          expect(api.localRename).toHaveBeenCalledWith(
            "/selection/file2.txt",
            "/selection/renamed.txt",
          );
        }
        expect(editor()).toBeNull();
      });

    for (const failed of [false, true])
      for (const returnToSource of [false, true])
        it(`isolates a late rename ${failed ? "failure" : "success"} after ${
          returnToSource ? "switching away and back" : "switching sessions"
        }`, async () => {
          useRemote();
          await mount();
          let finishRename!: () => void;
          let failRename!: (error: Error) => void;
          vi.mocked(api.sftpRename).mockReturnValueOnce(
            new Promise<void>((resolve, reject) => {
              finishRename = resolve;
              failRename = reject;
            }),
          );
          press("file2.txt");
          act(() =>
            list().dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true })),
          );
          type(editor()!, "renamed.txt");
          await act(async () =>
            editor()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
          );

          const pendingListings: (() => void)[] = [];
          vi.mocked(api.sftpList).mockImplementation(
            async (_id, path) =>
              new Promise<DirListing>((resolve) => {
                pendingListings.push(() => resolve({ path, entries }));
              }),
          );
          const source = remoteTab();
          const other = remoteTab("other-ssh");
          const select = (tab: Tab) =>
            useStore.setState({
              tabs: [source, other],
              activeId: tab.info.id,
              panes: [{ id: initialState.activePaneId, activeTabId: tab.info.id }],
            });
          await act(async () => select(other));
          if (returnToSource) await act(async () => select(source));
          const requestsBefore = vi.mocked(api.sftpList).mock.calls.length;
          expect(toolbar("Home folder").disabled).toBe(true);
          await act(async () => {
            if (failed) failRename(Error("old session rename failed"));
            else finishRename();
          });
          expect(toolbar("Home folder").disabled).toBe(true);
          expect(api.sftpList).toHaveBeenCalledTimes(requestsBefore);
          expect(host.textContent).not.toContain("old session rename failed");
          await act(async () => pendingListings.forEach((finish) => finish()));
          expect(toolbar("Home folder").disabled).toBe(false);
        });

    it("renames from the toolbar and the context menu, one entry at a time", async () => {
      await mount();
      expect(renameButton().disabled).toBe(true);
      click("file2.txt");
      expect(renameButton().disabled).toBe(false);
      press("file3.txt", { ctrlKey: true });
      expect(renameButton().disabled).toBe(true);
      // A plain press on a row that is already part of a group keeps the group,
      // so the gesture that starts a group drag cannot shrink it; the release
      // that follows collapses it to that row.
      click("file2.txt");
      expect(renameButton().disabled).toBe(false);
      await act(async () => {
        renameButton().click();
      });
      expect(editor()!.value).toBe("file2.txt");
      act(() =>
        editor()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
      );
      expect(editor()).toBeNull();
      context("file3.txt");
      await act(async () => {
        renameMenuItem().click();
      });
      expect(editor()!.value).toBe("file3.txt");
      type(editor()!, "notes.md");
      await act(async () =>
        editor()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
      );
      expect(api.localRename).toHaveBeenCalledWith("/selection/file3.txt", "/selection/notes.md");
    });

    it("keeps the editor open on a rejected name and closes it on Escape", async () => {
      await mount();
      press("file2.txt");
      act(() => list().dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true })));
      const input = editor()!;
      type(input, "nested/name.txt");
      await act(async () =>
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
      );
      expect(api.localRename).not.toHaveBeenCalled();
      expect(editor()!.value).toBe("nested/name.txt");
      expect(host.querySelector(".panel-empty.is-error")!.textContent).toContain("not a valid");
      type(input, "file3.txt");
      await act(async () =>
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
      );
      expect(api.localRename).not.toHaveBeenCalled();
      expect(editor()!.value).toBe("file3.txt");
      expect(host.querySelector(".panel-empty.is-error")!.textContent).toContain("already exists");
      await act(async () =>
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
      );
      expect(editor()).toBeNull();
      expect(api.localRename).not.toHaveBeenCalled();
    });
  });

  describe("Filer keyboard navigation", () => {
    /** Every label the open context menu carries, in document order. */
    const menuLabels = () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((element) =>
        element.textContent?.trim(),
      );
    /** A key press on the listbox itself, the way a focused list receives it. */
    const key = (name: string, options: KeyboardEventInit = {}) =>
      act(() => {
        host
          .querySelector<HTMLElement>(".filer-list")!
          .dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, ...options }));
      });
    /** Dismisses an open menu the way clicking anywhere outside it does. */
    const dismissMenu = () =>
      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      });

    it("opens the one selected entry with Enter even when no keyboard cursor is set", async () => {
      await mount();
      // A right-click selects a row without moving the keyboard cursor, and Enter
      // used to act on the cursor alone — so this selection opened nothing.
      context("folder");
      expect(chosen()).toEqual(["folder"]);
      key("Enter");
      expect(vi.mocked(api.localList).mock.calls.map((call) => call[0])).toContain(
        "/selection/folder",
      );
    });

    it("clears the selection with Escape while a delete is still running", async () => {
      const pending: (() => void)[] = [];
      vi.mocked(api.localRemove).mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            pending.push(resolve);
          }),
      );
      await mount();
      press("file10.txt");
      press("folder", { ctrlKey: true });
      runViewMenu("Delete");
      await act(async () => {
        host.querySelector<HTMLButtonElement>(".confirm-dialog .is-danger")!.click();
      });
      expect(chosen()).toHaveLength(2);
      // `busy` gates every other key; Escape used to be gated too, which left the
      // user holding a selection they could not take back for the whole delete.
      key("Escape");
      expect(chosen()).toEqual([]);
      await act(async () => {
        pending.forEach((resolve) => resolve());
      });
    });

    it("toggles the cursor row with Space without moving the cursor", async () => {
      await mount();
      press("file2.txt");
      expect(chosen()).toEqual(["file2.txt"]);
      // The row is under the keyboard cursor, so Space takes it out of the
      // selection and puts it back; the cursor stays where it is.
      key(" ");
      expect(chosen()).toEqual([]);
      key(" ");
      expect(chosen()).toEqual(["file2.txt"]);
      key(" ", { ctrlKey: true });
      expect(chosen()).toEqual([]);
    });

    it("opens the row menu with the menu key and with Shift+F10", async () => {
      await mount();
      press("file2.txt");
      key("ContextMenu");
      expect(menuLabels()).toContain("Copy Path");
      dismissMenu();
      key("F10", { shiftKey: true });
      expect(menuLabels()).toContain("Copy Path");
      dismissMenu();
    });

    it("opens the folder menu with the menu key in an empty folder", async () => {
      vi.mocked(api.localList).mockResolvedValue({ path: "/selection", entries: [] });
      await mount();
      await act(async () => {});
      // The message is what these cases assert; an action now sits beside it.
      expect(host.querySelector(".panel-empty")?.textContent).toContain("This folder is empty.");
      // The menu key is answered before the empty-list check, because the
      // folder's own menu is all an empty folder has to offer.
      key("ContextMenu");
      expect(menuLabels()).toContain("New File…");
      dismissMenu();
    });

    it("closes an emptied create draft when it loses focus", async () => {
      await mount();
      await act(async () => toolbar("New file").click());
      const input = host.querySelector<HTMLInputElement>(".filer-new-entry input")!;
      type(input, "draft.txt");
      type(input, "");
      // Clicking elsewhere blurs the inline editor. An empty draft has nothing
      // to commit, and it used to stay there as a dead, unfocusable input.
      act(() => {
        input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      });
      await act(async () => {});
      expect(host.querySelector(".filer-new-entry")).toBeNull();
      expect(api.localCreateFile).not.toHaveBeenCalled();
    });

    it("closes the inline create draft when the directory changes", async () => {
      await mount();
      await act(async () => {});
      act(() => toolbar("New file").click());
      expect(host.querySelector(".filer-new-entry")).not.toBeNull();
      // An empty draft has nothing to commit and closes on its own blur; a
      // draft that was never blurred (programmatic navigation) must not ride
      // along into the next directory either, where committing it would name
      // the entry into a folder it was never typed for.
      vi.mocked(api.localHome).mockResolvedValue("/home/tester");
      await act(async () => {
        host.querySelector<HTMLButtonElement>('.filer-path [aria-label="Home folder"]')!.click();
      });
      await act(async () => {});
      expect(host.querySelector(".filer-new-entry")).toBeNull();
      expect(host.querySelector('.filer-crumb[aria-current="location"]')!.textContent).toBe(
        "tester",
      );
    });
  });
});
