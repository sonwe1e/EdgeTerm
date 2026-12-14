import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { leaf } from "./layout";
import { useStore } from "./store";
import type { SessionProfile } from "./types";
import {
  parseWorkspace,
  readSavedWorkspace,
  snapshotWorkspace,
  WORKSPACE_STORAGE_KEY,
  WORKSPACE_SUPERSEDED_KEY,
  WORKSPACE_UNREADABLE_KEY,
  type WorkspaceSnapshot,
} from "./workspaceSnapshot";

vi.mock("./api", () => ({
  closeSession: vi.fn().mockResolvedValue(undefined),
  stopRemoteEdits: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./actions", async (original) => {
  const actions = await original<typeof import("./actions")>();
  return {
    ...actions,
    connectSession: vi.fn().mockResolvedValue(null),
    ensureController: vi.fn().mockResolvedValue(undefined),
    shellCwd: vi.fn().mockRejectedValue(new Error("no report")),
  };
});
import { connectSession, shellCwd } from "./actions";
import {
  captureWorkspaceDirectories,
  flushWorkspace,
  restoreWorkspace,
  startWorkspace,
} from "./workspace";
import { rememberWorkspaceDirectory } from "./workspaceDirectories";

const initial = useStore.getState();
const cleanups: (() => void)[] = [];
const profile: SessionProfile = {
  id: "server",
  name: "SSH",
  kind: "ssh",
  host: "server",
  username: "alice",
  password: "secret",
  passphrase: "key-secret",
};

function fixture(): WorkspaceSnapshot {
  return {
    version: 1,
    tabs: [
      {
        id: "old-b",
        profile,
        number: 2,
        ordinal: 1,
        paneId: "left",
        directories: { terminal: "/srv/two", filer: "/data/files" },
      },
      {
        id: "old-a",
        profile,
        number: 1,
        ordinal: 0,
        paneId: "left",
        directories: { terminal: "/srv/one", filer: "/home/alice" },
      },
      {
        id: "old-c",
        profile: { id: "", name: "local", kind: "local", shell: "pwsh.exe" },
        number: 3,
        ordinal: 0,
        paneId: "right",
        directories: { terminal: "G:\\work", local: "G:\\files" },
      },
    ],
    panes: [
      { id: "left", activeTabId: "old-a" },
      { id: "right", activeTabId: "old-c" },
    ],
    layout: {
      kind: "split",
      direction: "row",
      children: [leaf("left"), leaf("right")],
      sizes: [0.6, 0.4],
    },
    activePaneId: "left",
    localFilerPath: "G:\\shared files",
  };
}
const stored = () => parseWorkspace(localStorage.getItem(WORKSPACE_STORAGE_KEY))!;
const start = () => {
  const stop = startWorkspace(Promise.resolve());
  cleanups.push(stop);
  return stop;
};

beforeEach(() => {
  localStorage.clear();
  useStore.setState({ ...initial, loadProfiles: vi.fn().mockResolvedValue(true) });
  vi.mocked(connectSession).mockClear();
  vi.mocked(shellCwd).mockReset().mockRejectedValue(new Error("unavailable"));
});
afterEach(() => {
  cleanups.splice(0).forEach((stop) => stop());
  useStore.setState(initial);
  vi.useRealTimers();
});

describe("workspace persistence", () => {
  it("keeps independent tmux targets across new tab IDs and never follows an edited host", () => {
    const saved = fixture();
    saved.tabs[0].tmuxName = "pi-main";
    saved.tabs[1].tmuxName = "opencode";
    saved.tabs[2].tmuxName = "local";
    const restored = restoreWorkspace(parseWorkspace(JSON.stringify(saved))!);
    expect(restored.map((tab) => tab.tmuxName)).toEqual(["pi-main", "opencode", undefined]);
    const next = parseWorkspace(JSON.stringify(snapshotWorkspace(useStore.getState())))!;
    expect(next.tabs[0].tmuxName).toBe("pi-main");
    useStore.setState({ profiles: [{ ...profile, host: "other" }] });
    const changed = restoreWorkspace(next);
    expect(changed[0].tmuxName).toBeUndefined();
    expect(changed[0].state).toBe("closed");
  });

  it("remaps the focused pane on restart and ignores stale zoom targets", () => {
    restoreWorkspace(fixture());
    useStore.getState().toggleZoomedPane();
    const saved = snapshotWorkspace(useStore.getState());
    expect(saved.zoomedPaneId).toBe(saved.activePaneId);
    restoreWorkspace(parseWorkspace(JSON.stringify(saved))!);
    const { activePaneId, zoomedPaneId } = useStore.getState();
    expect(activePaneId).not.toBe(saved.activePaneId);
    expect(zoomedPaneId).toBe(activePaneId);
    const stale = { ...fixture(), zoomedPaneId: "right" };
    expect(parseWorkspace(JSON.stringify(stale))?.zoomedPaneId).toBeUndefined();
    restoreWorkspace(fixture());
    expect(useStore.getState().zoomedPaneId).toBeNull();
  });

  it("restores duplicates, tab order, pane selection, numbers and separate directories with fresh IDs", () => {
    useStore.setState({ profiles: [{ ...profile, password: "new-secret" }] });
    const tabs = restoreWorkspace(parseWorkspace(JSON.stringify(fixture()))!);
    expect(tabs.map((tab) => tab.number)).toEqual([2, 1, 3]);
    expect(tabs.map((tab) => tab.ordinal)).toEqual([1, 0, 0]);
    expect(
      tabs.every((tab) => !tab.info.id.startsWith("old-") && tab.commandActivity === "idle"),
    ).toBe(true);
    expect(tabs[0].profile.password).toBe("new-secret");
    expect(tabs[0].profile.host).toBe("server");
    expect(tabs[0].directories).toEqual({ terminal: "/srv/two", filer: "/data/files" });
    expect(useStore.getState().activeId).toBe(tabs[1].info.id);
    expect(useStore.getState().panes[1].activeTabId).toBe(tabs[2].info.id);
    expect(useStore.getState().layout).toMatchObject({ sizes: [0.6, 0.4] });
    const saved = JSON.stringify(snapshotWorkspace(useStore.getState()));
    expect(saved).not.toContain("secret");
    expect(saved).not.toContain("password");
    expect(saved).not.toContain("passphrase");
  });

  it("does not send an old working directory to a different account or server", () => {
    for (const change of [
      { host: "edited-host" },
      { username: "bob" },
      { askUsername: true },
      { proxy: "http://gateway:8080" },
    ]) {
      useStore.setState({ profiles: [{ ...profile, ...change }] });
      const tabs = restoreWorkspace(fixture());
      expect(tabs[0].profile).toMatchObject(change);
      expect(tabs[0].directories).toEqual({});
      expect(tabs[2].directories).toEqual(fixture().tabs[2].directories);
    }
  });

  it("ignores corrupted storage and repairs missing layout and duplicate tab numbers", () => {
    for (const raw of [null, "{", "null", '{"version":999,"tabs":[]}', "x".repeat(2_000_001)])
      expect(parseWorkspace(raw)).toBeNull();
    const value = fixture();
    value.tabs[0].number = 1;
    value.tabs[0].profile = { ...profile, password: "do-not-load" };
    value.tabs[0].directories.terminal = "/tmp/\ncommand";
    value.layout = leaf("nonexistent");
    const parsed = parseWorkspace(JSON.stringify(value))!;
    expect(new Set(parsed.tabs.map((tab) => tab.number)).size).toBe(3);
    expect(parsed.tabs[0].directories.terminal).toBeUndefined();
    expect(parsed.tabs[0].profile.password).toBeUndefined();
    expect(parsed.panes).toHaveLength(1);
    expect(parsed.tabs.every((tab) => tab.paneId === parsed.panes[0].id)).toBe(true);
  });

  it("survives the StrictMode setup/cleanup cycle without erasing the snapshot or connecting twice", async () => {
    localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(fixture()));
    start()();
    expect(stored().tabs).toHaveLength(3);
    start();
    await vi.waitFor(() => expect(connectSession).toHaveBeenCalledTimes(3));
    expect(stored().tabs.map((tab) => tab.number)).toEqual([2, 1, 3]);
  });

  it("keeps the saved workspace when profiles cannot load", async () => {
    const raw = JSON.stringify(fixture());
    localStorage.setItem(WORKSPACE_STORAGE_KEY, raw);
    const load = vi.fn().mockResolvedValue(false);
    useStore.setState({ loadProfiles: load });
    const stop = start();
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    stop();
    expect(localStorage.getItem(WORKSPACE_STORAGE_KEY)).toBe(raw);
    expect(connectSession).not.toHaveBeenCalled();
  });

  it("saves explicit tab closes and restores the remaining tab after a second launch", async () => {
    localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(fixture()));
    const stop = start();
    await vi.waitFor(() => expect(connectSession).toHaveBeenCalledTimes(3));
    const [first, second, third] = useStore.getState().tabs;
    rememberWorkspaceDirectory(second.info.id, "terminal", "/new/cwd");
    await useStore.getState().closeTab(first.info.id);
    await useStore.getState().closeTab(third.info.id);
    expect(stored().tabs).toHaveLength(1);
    stop();
    useStore.setState({ ...initial, loadProfiles: vi.fn().mockResolvedValue(true) });
    start();
    await vi.waitFor(() => expect(connectSession).toHaveBeenCalledTimes(4));
    expect(useStore.getState().tabs[0].directories?.terminal).toBe("/new/cwd");
    expect(useStore.getState().tabs[0].info.id).not.toBe(second.info.id);
  });

  it("does not replace a workspace the user changed while profiles were loading", async () => {
    let loaded!: (value: boolean) => void;
    useStore.setState({
      loadProfiles: () =>
        new Promise((resolve) => {
          loaded = resolve;
        }),
    });
    localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(fixture()));
    start();
    await vi.waitFor(() => expect(loaded).toBeTypeOf("function"));
    useStore.setState({ tabs: [] });
    loaded(true);
    await vi.waitFor(() => expect(stored().tabs).toHaveLength(0));
    expect(connectSession).not.toHaveBeenCalled();
  });

  it("updates real cwd independently and ignores failed or stale queries", async () => {
    const [a, b] = restoreWorkspace(fixture());
    useStore.getState().applyState(a.info.id, "connected");
    useStore.getState().applyState(b.info.id, "connected");
    vi.mocked(shellCwd).mockImplementation(async (tab) => {
      if (tab.info.id === a.info.id) return "/actual/cwd";
      throw new Error("offline");
    });
    await captureWorkspaceDirectories();
    expect(useStore.getState().tabs[0].directories).toEqual({
      terminal: "/actual/cwd",
      filer: "/data/files",
    });
    expect(useStore.getState().tabs[1].directories?.terminal).toBe("/srv/one");
    let reply!: (path: string) => void;
    vi.mocked(shellCwd).mockImplementation(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        }),
    );
    useStore.getState().applyState(b.info.id, "closed");
    const outdated = captureWorkspaceDirectories();
    rememberWorkspaceDirectory(a.info.id, "terminal", "/newer-shell-report");
    reply("/older-query");
    await outdated;
    expect(useStore.getState().tabs[0].directories?.terminal).toBe("/newer-shell-report");
    const capturing = captureWorkspaceDirectories();
    await useStore.getState().closeTab(a.info.id);
    reply("/stale/path");
    await capturing;
    expect(
      useStore.getState().tabs.some((tab) => tab.directories?.terminal === "/stale/path"),
    ).toBe(false);
  });

  it("bounds exit-time directory capture when a server is unresponsive", async () => {
    const [tab] = restoreWorkspace(fixture());
    useStore.getState().applyState(tab.info.id, "connected");
    let finish!: (value: string) => void;
    vi.mocked(shellCwd).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    vi.useFakeTimers();
    const flushed = flushWorkspace();
    await vi.advanceTimersByTimeAsync(1800);
    await flushed;
    // This block used to carry no assertion at all, so it could only fail by
    // hanging. The storage read is not available here - saveCurrent defers its
    // write and the fake timers have not run it - so the discriminating check
    // is what the capture does with the reply that arrived after the flush.
    finish("/late");
    await captureWorkspaceDirectories();
    // This tab is still connected, so the capture re-queries it and the reply
    // resolves immediately - it lands. Pinned so a change to either the bound
    // or the write-back is visible: dropping it would mean the restored
    // session points at the pre-stall directory.
    expect(useStore.getState().tabs[0].directories?.terminal).toBe("/late");
  });
});

describe("reading the saved workspace", () => {
  const storage = (raw: string | null) => ({ getItem: () => raw });

  it("treats an empty slot as a fresh install, not a failure", () => {
    expect(readSavedWorkspace(storage(null))).toMatchObject({ snapshot: null, unreadable: false });
  });

  it("reports a saved workspace that cannot be read", () => {
    expect(readSavedWorkspace(storage("{ not json"))).toMatchObject({
      snapshot: null,
      unreadable: true,
    });
    // Valid JSON that is not a snapshot is the same state to the user: the
    // sessions are gone, not absent.
    expect(readSavedWorkspace(storage("[]"))).toMatchObject({ snapshot: null, unreadable: true });
  });

  // Regression 2eebeb4 7f5a61e
  it.each(["read", "backup"])("preserves the original when %s fails", async (failure) => {
    const raw = failure === "read" ? JSON.stringify(fixture()) : "{broken";
    localStorage.setItem(WORKSPACE_STORAGE_KEY, raw);
    const original = Storage.prototype.setItem;
    const blocked =
      failure === "read"
        ? vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
            throw new Error("denied");
          })
        : vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
            this: Storage,
            key,
            value,
          ) {
            if (key === WORKSPACE_UNREADABLE_KEY) throw new Error("denied");
            original.call(this, key, value);
          });
    try {
      const stop = start();
      await vi.waitFor(() => expect(useStore.getState().status).toContain("denied"));
      stop();
    } finally {
      blocked.mockRestore();
    }
    expect(localStorage.getItem(WORKSPACE_STORAGE_KEY)).toBe(raw);
  });
});

it("restores ad-hoc routes and account prompts without storing credentials", () => {
  for (const route of [{ proxy: "socks5://[::1]:1080" }, { jumpProfileIds: ["first", "second"] }]) {
    const saved = fixture();
    saved.tabs[0].profile = {
      ...profile,
      ...route,
      id: "",
      askUsername: true,
      hostKeyAlias: "lab",
    };
    restoreWorkspace(saved);
    const raw = JSON.stringify(snapshotWorkspace(useStore.getState()));
    expect(raw).not.toContain("secret");
    const restored = restoreWorkspace(parseWorkspace(raw)!)[0].profile;
    expect(restored).toMatchObject({ ...route, askUsername: true, hostKeyAlias: "lab" });
    expect(restored.username).toBeUndefined();
  }
});

it("does not turn a malformed route into a direct connection", () => {
  for (const route of [
    { proxy: "http://user:secret@gateway:80" },
    { jumpProfileIds: "hop" },
    { hostKeyAlias: "bad\u0007alias" },
    { askUsername: "true" },
  ]) {
    const saved = fixture();
    saved.tabs[0].profile = Object.assign({ ...profile }, route);
    const parsed = parseWorkspace(JSON.stringify(saved))!;
    expect(parsed.tabs.map((tab) => tab.id)).toEqual(["old-a", "old-c"]);
  }
});

it("keeps the bytes of a snapshot it could not read", async () => {
  const damaged = '{"version":1,"tabs":[';
  localStorage.setItem(WORKSPACE_STORAGE_KEY, damaged);
  const load = vi.fn().mockResolvedValue(true);
  useStore.setState({ loadProfiles: load });
  const stop = start();
  await vi.waitFor(() => expect(localStorage.getItem(WORKSPACE_UNREADABLE_KEY)).toBe(damaged));
  stop();

  // The first save replaces the stored snapshot; the unreadable one has to
  // survive somewhere, or the only copy of what the user had open is gone.
  expect(localStorage.getItem(WORKSPACE_STORAGE_KEY)).not.toBe(damaged);
});

it("says that tabs will not be saved when the sessions cannot be loaded", async () => {
  const raw = JSON.stringify(fixture());
  localStorage.setItem(WORKSPACE_STORAGE_KEY, raw);
  const load = vi.fn().mockResolvedValue(false);
  useStore.setState({ loadProfiles: load });
  const stop = start();
  await vi.waitFor(() => expect(useStore.getState().status).toContain("will not be saved"));
  stop();
  // The old snapshot survives untouched — the point of not writing.
  expect(localStorage.getItem(WORKSPACE_STORAGE_KEY)).toBe(raw);
});

it("keeps the surviving split when a pane lost all of its tabs", () => {
  // Tabs are cut at the limit, so a saved workspace can come back with a pane
  // that lost every tab in it. Dropping that pane is right; collapsing the two
  // remaining splits into one pane throws away sizes the user set by hand.
  const value = structuredClone(fixture());
  value.layout = {
    kind: "split",
    direction: "row",
    children: [
      { kind: "leaf", paneId: "left" },
      { kind: "leaf", paneId: "right" },
      { kind: "leaf", paneId: "gone" },
    ],
    sizes: [0.5, 0.25, 0.25],
  };

  const parsed = parseWorkspace(JSON.stringify(value))!;
  expect(parsed.panes.map((pane) => pane.id)).toEqual(["left", "right"]);
  expect(parsed.layout.kind).toBe("split");
  const layout = parsed.layout as { sizes: number[] };
  expect(layout.sizes).toHaveLength(2);
  expect(layout.sizes[0]).toBeCloseTo(0.5 / 0.75);
  expect(layout.sizes[1]).toBeCloseTo(0.25 / 0.75);
});

it("says once when the layout cannot be written", async () => {
  const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("quota exceeded");
  });
  const load = vi.fn().mockResolvedValue(true);
  useStore.setState({ loadProfiles: load });
  const stop = start();
  await vi.waitFor(() => expect(useStore.getState().status).toContain("could not be saved"));
  expect(useStore.getState().status).toContain("quota exceeded");
  stop();
  setItem.mockRestore();
});

it("keeps the snapshot it could not restore because a session was already open", async () => {
  let loaded!: (value: boolean) => void;
  useStore.setState({
    loadProfiles: () =>
      new Promise((resolve) => {
        loaded = resolve;
      }),
  });
  const raw = JSON.stringify(fixture());
  localStorage.setItem(WORKSPACE_STORAGE_KEY, raw);
  start();
  await vi.waitFor(() => expect(loaded).toBeTypeOf("function"));
  useStore.setState({ tabs: [] });
  loaded(true);
  await vi.waitFor(() => expect(stored().tabs).toHaveLength(0));

  // The saved workspace was not restored, and the save above replaced it;
  // the bytes have to survive somewhere.
  expect(localStorage.getItem(WORKSPACE_SUPERSEDED_KEY)).toBe(raw);
});

describe("a tab's pin and its deliberate disconnect survive a restart", () => {
  it("saves a pin and restores it, and carries none for unpinned tabs", () => {
    const tabs = restoreWorkspace(parseWorkspace(JSON.stringify(fixture()))!);
    useStore.getState().toggleTabPinned(tabs[0].info.id);
    const raw = JSON.stringify(snapshotWorkspace(useStore.getState()));
    const parsed = parseWorkspace(raw)!;
    expect(parsed.tabs[0].pinned, "the pinned tab keeps its promise").toBe(true);
    expect(parsed.tabs[1].pinned, "an unpinned tab adds no field").toBeUndefined();
    expect(restoreWorkspace(parsed)[0].pinned).toBe(true);
  });

  it("comes back disconnected when the reader had disconnected it", () => {
    const value = fixture();
    value.tabs[0] = { ...value.tabs[0], paused: true } as never;
    const parsed = parseWorkspace(JSON.stringify(value))!;
    const [paused, live] = restoreWorkspace(parsed);
    expect(paused.state, "a parked tab is not dialled again").toBe("closed");
    expect(live.state, "the other tab still reconnects").toBe("connecting");
  });

  it("refuses a hand-edited pin or pause that is not a boolean", () => {
    const value = fixture();
    value.tabs[0] = { ...value.tabs[0], pinned: "yes", paused: 1 } as never;
    const parsed = parseWorkspace(JSON.stringify(value))!;
    expect(parsed.tabs[0].pinned).toBeUndefined();
    expect(parsed.tabs[0].paused).toBeUndefined();
  });
});

describe("tab titles in the workspace", () => {
  it("keeps a renamed tab's title across a save and a restore, and only that one", () => {
    const tabs = restoreWorkspace(parseWorkspace(JSON.stringify(fixture()))!);
    useStore.getState().renameTab(tabs[0].info.id, "  deploy db  ");
    const raw = JSON.stringify(snapshotWorkspace(useStore.getState()));
    const parsed = parseWorkspace(raw)!;
    expect(parsed.tabs[0].title, "trimmed on the way out").toBe("deploy db");
    expect(parsed.tabs[1].title, "an unnamed tab carries no title").toBeUndefined();
    expect(raw.match(/"title"/g)?.length, "only the renamed tab grew the payload").toBe(1);

    const again = restoreWorkspace(parsed);
    expect(again[0].title).toBe("deploy db");
    expect(again[1].title).toBeUndefined();
  });

  it("drops titles that a hand-edited workspace could not mean", () => {
    const value = fixture();
    value.tabs[0] = { ...value.tabs[0], title: "   " };
    value.tabs[1] = { ...value.tabs[1], title: "x".repeat(121) };
    value.tabs[2] = { ...value.tabs[2], title: "bad\u0007name" } as never;
    const parsed = parseWorkspace(JSON.stringify(value))!;
    expect(parsed.tabs.map((tab) => tab.title)).toEqual([undefined, undefined, undefined]);

    value.tabs[0] = { ...value.tabs[0], title: 42 } as never;
    const numeric = parseWorkspace(JSON.stringify(value))!;
    expect(numeric.tabs[0].title).toBeUndefined();
  });
});

describe("startup failures", () => {
  it("shows a structured failure's message instead of an object string", async () => {
    // The event channel can reject with the backend's AppError object, which
    // is not an Error instance; the top-level catch used to String() it into
    // "[object Object]" in the status bar.
    const stop = startWorkspace(
      Promise.reject({ code: "unknown", message: "events channel failed" }),
    );
    cleanups.push(stop);
    await vi.waitFor(() => expect(useStore.getState().error).toBe("events channel failed"));
  });
});
