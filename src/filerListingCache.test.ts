import { DIRECTORY_PREVIEW_LIMIT } from "./directoryListing";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./platform", () => ({ HAS_TRAY: true, IS_MAC: false, IS_WINDOWS: true }));
vi.mock("./components/FileIcon", () => ({ FileIcon: () => null }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  sessionCwd: vi.fn(),
  sftpHome: vi.fn(),
  sftpList: vi.fn(),
  localHome: vi.fn(),
  localList: vi.fn(),
  onRemoteEditState: async () => () => {},
}));

import * as api from "./api";
import { revealCwdInFiler } from "./actions";
import { FilerPanel, sameListing } from "./components/panels/FilerPanel";
import { lastPaths, listingCache } from "./components/panels/filerDirectoryCache";
import { useStore, type Tab } from "./store";
import { invalidateConnectionAttempt } from "./sessionConnectionLifecycle";
import type { TerminalController } from "./terminal";
import { disposeController, setController } from "./terminalRegistry";
import type { FileEntry } from "./types";

const initialState = useStore.getState();

const makeTab = (id: string): Tab => ({
  info: {
    id,
    profileId: "shared-profile",
    name: id,
    kind: "ssh",
    protocol: "ssh",
    address: "shared.example",
    color: "#4ea1f3",
    supportsRemoteFiles: true,
    recording: null,
    legacyAlgorithms: [],
    sharedConnection: id === "b",
  },
  profile: { id: "shared-profile", name: "Shared server", kind: "ssh", host: "shared.example" },
  number: id === "a" ? 1 : 2,
  ordinal: 0,
  state: "connected",
  commandActivity: "idle",
  activityKind: "command",
  paneId: initialState.activePaneId,
});

const entry = (dir: string, name: string): FileEntry => ({
  path: `${dir}/${name}`,
  name,
  isDir: false,
  isSymlink: false,
  size: 1,
  modified: 1,
  permissions: null,
  owner: null,
  group: null,
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  lastPaths.clear();
  listingCache.clear();
  vi.clearAllMocks();
  // jsdom has no ResizeObserver; the virtual list observes its scroller.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.mocked(api.sftpHome).mockImplementation(async (id: string) => `/home/${id}`);
  useStore.setState(
    {
      ...initialState,
      tabs: [makeTab("a"), makeTab("b")],
      activeId: "a",
      panes: [{ id: initialState.activePaneId, activeTabId: "a" }],
    },
    true,
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  disposeController("a");
  disposeController("b");
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const switchTo = (id: string) => act(async () => useStore.getState().setActive(id));

describe("Filer listing when coming back to an SSH session", () => {
  it("cancels a large directory before or during the full read and never applies its late rows", async () => {
    let finish!: (listing: { path: string; entries: FileEntry[]; truncated?: boolean }) => void;
    vi.mocked(api.sftpList).mockImplementation(async (_id, path, limit) => {
      if (path === "/alias" && limit === DIRECTORY_PREVIEW_LIMIT)
        return { path: "/huge", truncated: true, entries: [entry(path, "partial.txt")] };
      if (path !== "/huge") return { path, entries: [entry(path, "home.txt")] };
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const reveal = () => act(async () => useStore.getState().revealInFiler("a", "/alias"));
    const press = async (label: string) => {
      const button = [
        ...host.querySelectorAll<HTMLButtonElement>(".directory-limit-notice button"),
      ].find((node) => node.textContent === label);
      expect(button).toBeDefined();
      await act(async () => button!.click());
    };
    await act(async () => root.render(h(FilerPanel)));
    await reveal();
    expect(host.textContent).toContain("home.txt");
    expect(host.textContent).not.toContain("partial.txt");
    await press("Cancel");
    expect(api.sftpList).not.toHaveBeenCalledWith("a", "/huge", undefined);
    await reveal();
    await press("Load all entries");
    expect(api.sftpList).toHaveBeenCalledWith("a", "/huge", undefined);
    await press("Cancel");
    await act(async () => finish({ path: "/huge", entries: [entry("/huge", "late.txt")] }));
    expect(host.textContent).not.toContain("late.txt");
    expect(host.textContent).toContain("home.txt");

    await reveal();
    await press("Load all entries");
    await act(async () =>
      finish({ path: "/huge", truncated: true, entries: [entry("/huge", "incomplete.txt")] }),
    );
    expect(host.textContent).toContain("still incomplete");
    expect(host.textContent).not.toContain("incomplete.txt");
    expect(host.textContent).toContain("home.txt");
    await press("Load all entries");
    await act(async () => finish({ path: "/huge", entries: [entry("/huge", "complete.txt")] }));
    expect(host.textContent).toContain("complete.txt");
    expect(host.querySelector(".directory-limit-notice")).toBeNull();
  });
  it("keeps the second shell's reported folder when its initial home lookup finishes late", async () => {
    let finishHome!: (path: string) => void;
    vi.mocked(api.sftpHome).mockImplementation((id) =>
      id === "b" ? new Promise((resolve) => (finishHome = resolve)) : Promise.resolve("/home/me"),
    );
    vi.mocked(api.sftpList).mockImplementation(async (_id, path) => ({
      path,
      entries: [entry(path, `${path.split("/").pop()}.txt`)],
    }));
    setController("b", {
      reportedCwd: { host: "shared.example", path: "/srv/second" },
      dispose() {},
    } as unknown as TerminalController);
    await act(async () => root.render(h(FilerPanel)));
    await switchTo("b");
    expect(api.sftpHome).toHaveBeenCalledWith("b");
    await act(async () => revealCwdInFiler("b"));
    await act(async () => finishHome("/home/me"));
    expect(api.sessionCwd).not.toHaveBeenCalled();
    expect(api.sftpList).not.toHaveBeenCalledWith("b", "/home/me", DIRECTORY_PREVIEW_LIMIT);
    expect(host.textContent).toContain("second.txt");
  });

  it("opens the active channel's SFTP home and explains the fallback when its cwd is unavailable", async () => {
    await switchTo("b");
    useStore.setState({ panels: { ...initialState.panels, filer: false } });
    vi.mocked(api.sessionCwd).mockRejectedValue(new Error("multiple shell channels"));
    await revealCwdInFiler("b");
    expect(api.sessionCwd).toHaveBeenCalledWith("b");
    expect(vi.mocked(api.sftpHome).mock.calls).toEqual([["b"]]);
    expect(useStore.getState().panels.filer).toBe(true);
    expect(useStore.getState().filerTarget).toMatchObject({ sessionId: "b", path: "/home/b" });
    expect(useStore.getState().status).toContain("Shell directory unavailable");
  });

  it.each(["cwd", "home"])(
    "uses a shell report that arrives during the %s lookup",
    async (stage) => {
      await switchTo("b");
      let fail!: (error: Error) => void;
      const pending = new Promise<string>((_, reject) => (fail = reject));
      vi.mocked(api.sessionCwd).mockImplementation(() =>
        stage === "cwd" ? pending : Promise.reject(new Error("multiple shell channels")),
      );
      vi.mocked(api.sftpHome).mockReturnValue(pending);
      const reveal = revealCwdInFiler("b");
      if (stage === "home") await vi.waitFor(() => expect(api.sftpHome).toHaveBeenCalled());
      setController("b", {
        reportedCwd: { host: "shared.example", path: "/work/new-report" },
        dispose() {},
      } as unknown as TerminalController);
      fail(new Error("lookup failed"));
      await reveal;
      if (stage === "cwd") expect(api.sftpHome).not.toHaveBeenCalled();
      expect(useStore.getState().filerTarget).toMatchObject({
        sessionId: "b",
        path: "/work/new-report",
      });
      expect(useStore.getState().status).toBe("Filer: /work/new-report");
    },
  );

  it.each(["switch", "reconnect"])("discards a pending home lookup after a %s", async (change) => {
    await switchTo("b");
    vi.mocked(api.sessionCwd).mockRejectedValue(new Error("multiple shell channels"));
    let finishHome!: (path: string) => void;
    vi.mocked(api.sftpHome).mockImplementation(
      () => new Promise((resolve) => (finishHome = resolve)),
    );
    const reveal = revealCwdInFiler("b");
    await vi.waitFor(() => expect(api.sftpHome).toHaveBeenCalledWith("b"));
    if (change === "switch") await switchTo("a");
    else invalidateConnectionAttempt("b");
    finishHome("/home/b");
    await reveal;
    expect(useStore.getState().filerTarget).toBeNull();
  });

  it("shows the listing error for a known shell directory", async () => {
    await switchTo("b");
    vi.mocked(api.sessionCwd).mockResolvedValue("/srv/restricted");
    vi.mocked(api.sftpList).mockRejectedValue(new Error("permission denied"));
    await revealCwdInFiler("b");
    await act(async () => root.render(h(FilerPanel)));
    expect(api.sftpList).toHaveBeenCalledWith("b", "/srv/restricted", DIRECTORY_PREVIEW_LIMIT);
    expect(api.sftpHome).not.toHaveBeenCalled();
    expect(host.textContent).toContain("permission denied");
  });

  it("shows the session's earlier rows while the fresh listing is on its way", async () => {
    let finishRevisit!: (listing: { path: string; entries: FileEntry[] }) => void;
    let visits = 0;
    vi.mocked(api.sftpList).mockImplementation(async (id: string, path: string) => {
      if (id === "a" && ++visits === 2) {
        return new Promise((resolve) => {
          finishRevisit = resolve;
        });
      }
      return { path, entries: [entry(path, `${id}-file.txt`)] };
    });

    await act(async () => root.render(h(FilerPanel)));
    expect(host.textContent).toContain("a-file.txt");
    await switchTo("b");
    expect(host.textContent).toContain("b-file.txt");

    // Back to "a": its listing is still pending. The panel must not keep
    // showing "b"'s rows, and must not sit empty either.
    await switchTo("a");
    expect(host.textContent).toContain("a-file.txt");
    expect(host.textContent).not.toContain("b-file.txt");

    await act(async () =>
      finishRevisit({
        path: "/home/a",
        entries: [entry("/home/a", "a-file.txt"), entry("/home/a", "new.txt")],
      }),
    );
    expect(host.textContent).toContain("new.txt");
  });

  it("recognises an unchanged directory so its rows are not replaced", () => {
    const rows = [entry("/d", "x"), entry("/d", "y")];
    expect(sameListing(rows, [entry("/d", "x"), entry("/d", "y")])).toBe(true);
    expect(sameListing(rows, [entry("/d", "x")])).toBe(false);
    expect(sameListing(rows, [entry("/d", "x"), { ...entry("/d", "y"), size: 2 }])).toBe(false);
  });

  it("withdraws the cached rows when a revisited SSH directory has grown beyond the preview limit", async () => {
    let revisit!: () => void;
    let requests = 0;
    vi.mocked(api.sftpList).mockImplementation(async (id, path) => {
      if (id === "a" && path === "/home/a" && ++requests === 2) {
        await new Promise<void>((resolve) => {
          revisit = resolve;
        });
        return { path, entries: [entry(path, "partial")], truncated: true };
      }
      return { path, entries: [entry(path, id + "-cached")] };
    });
    await act(async () => root.render(h(FilerPanel)));
    await switchTo("b");
    await switchTo("a");
    expect(host.textContent).toContain("a-cached");
    await act(async () => revisit());
    expect(host.textContent).not.toContain("a-cached");
    expect(host.textContent).not.toContain("partial");
    expect([...listingCache.values()].some((listing) => listing.path === "/home/a")).toBe(false);
    const parent = [
      ...host.querySelectorAll<HTMLButtonElement>(".directory-limit-notice button"),
    ].find((button) => button.textContent === "Parent folder");
    expect(parent).toBeDefined();
    await act(async () => parent!.click());
    expect(api.sftpList).toHaveBeenCalledWith("a", "/home", DIRECTORY_PREVIEW_LIMIT);
    expect(api.sftpList).not.toHaveBeenCalledWith("a", "/home/a", undefined);
  });
});
