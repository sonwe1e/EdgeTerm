import { createElement as h, type CSSProperties } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { pendingSessionInfo } from "../actions";
import * as api from "../api";
import { DIRECTORY_PREVIEW_LIMIT } from "../directoryListing";
import { FilerPanel } from "../components/panels/FilerPanel";
import { lastPaths, listingCache } from "../components/panels/filerDirectoryCache";
import { connectionIdentity } from "../connectionIdentity";
import { useStore, type Tab } from "../store";
import type { FileEntry, SessionProfile } from "../types";
import { browserAfterEach, mount, twoFrames, wait } from "./browserHarness";
import "../styles.css";

vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  sftpHome: vi.fn(),
  sftpList: vi.fn(),
  writeSession: vi.fn(),
  writeSessionBytes: vi.fn(),
  onRemoteEditState: async () => () => {},
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));

const experiments = "/data/experiments";
const baseline = experiments + "/baseline-1128";
const comparison = experiments + "/学习率 '2e-5'";
const otherHome = "/data/other";
const npu: SessionProfile = {
  id: "npu",
  name: "NPU 01",
  kind: "ssh",
  host: "npu-01",
  username: "root",
};
const otherNpu = { ...npu, id: "other", name: "NPU 02", host: "npu-02" };
const initial = useStore.getState();

function remoteTab(id: string, profile = npu): Tab {
  return {
    info: pendingSessionInfo(id, profile),
    profile,
    number: 1,
    ordinal: 0,
    state: "connected",
    commandActivity: "running",
    activityKind: "command",
    paneId: "root",
  };
}

function entry(path: string, name: string, isDir: boolean): FileEntry {
  return {
    path,
    name,
    isDir,
    isSymlink: false,
    size: 12,
    modified: 1,
    permissions: null,
    owner: null,
    group: null,
  };
}

const star = () => page.getByRole("button", { name: "Directory bookmarks" });
const bookmarkPopup = () => page.getByRole("region", { name: "Directory bookmarks" });
const addCurrent = () =>
  bookmarkPopup().getByRole("button", { name: "Bookmark current directory" });
const bookmarkButtons = () =>
  [...document.querySelectorAll(".filer-bookmark-open")].map((button) =>
    button.getAttribute("data-bookmark-path"),
  );
const shownPath = () => document.querySelector(".filer-crumbs")?.getAttribute("aria-label");

function openFiler(style?: CSSProperties) {
  return mount(
    h(
      "div",
      { style: { width: 250, height: 494, display: "flex", margin: 18, ...style } },
      h(FilerPanel),
    ),
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const list = vi.mocked(api.sftpList);
const home = vi.mocked(api.sftpHome);

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  lastPaths.clear();
  listingCache.clear();
  home.mockResolvedValue(experiments);
  list.mockImplementation(async (_id, path) => ({
    path,
    entries:
      path === experiments
        ? [
            entry(baseline, "baseline-1128", true),
            entry(comparison, "学习率 '2e-5'", true),
            entry(experiments + "/config.toml", "config.toml", false),
          ]
        : [],
  }));
  useStore.setState({
    tabs: [remoteTab("a")],
    activeId: "a",
    filerBookmarks: [],
    panels: { ...initial.panels, filer: true },
  });
  useStore.getState().setLanguage("en");
  await page.viewport(900, 560);
});

afterEach(async () => {
  await browserAfterEach();
  useStore.setState(initial, true);
});

it("defers hidden SSH listings and follows only the active session on return", async () => {
  useStore.setState({ tabs: [remoteTab("a"), remoteTab("b", otherNpu)] });
  openFiler();
  await expect.poll(shownPath).toBe(experiments);
  const store = useStore.getState();
  store.toggleWorkspaceFocus();
  await twoFrames();
  store.toggleWorkspaceFocus();
  await twoFrames();
  expect(list).toHaveBeenCalledTimes(1);

  store.toggleWorkspaceFocus();
  await twoFrames();
  store.setActive("b");
  await twoFrames();
  expect(home).toHaveBeenCalledTimes(1);
  expect(list).toHaveBeenCalledTimes(1);
  home.mockResolvedValue(otherHome);
  store.toggleWorkspaceFocus();
  await expect.poll(shownPath).toBe(otherHome);
  expect(list.mock.calls.map((call) => call[0])).toEqual(["a", "b"]);

  store.toggleWorkspaceFocus();
  await twoFrames();
  useStore.setState({ resolveFilerFollow: vi.fn().mockResolvedValue(comparison) });
  store.toggleWorkspaceFocus();
  await expect.poll(shownPath).toBe(comparison);
  expect(list).toHaveBeenCalledTimes(3);
});

it("asks before reading an oversized folder and dismisses that choice on an SSH tab switch", async () => {
  list.mockImplementation(async (_id, path, limit) => ({
    path,
    entries: path === experiments ? [entry(baseline, "baseline-1128", true)] : [],
    truncated: path === baseline && limit === DIRECTORY_PREVIEW_LIMIT,
  }));
  useStore.setState({ tabs: [remoteTab("a"), remoteTab("b", otherNpu)] });
  openFiler();
  await page.getByRole("option", { name: /baseline-1128/ }).dblClick();
  const load = page.getByRole("button", { name: "Load all entries" });
  await expect.element(load).toBeVisible();
  await expect.element(page.getByText("Working…", { exact: true })).not.toBeInTheDocument();
  expect(shownPath()).toBe(experiments);
  expect(list).not.toHaveBeenCalledWith("a", baseline, undefined);
  await page.screenshot({ path: "../../artifacts/usability/filer-large-directory.png" });
  await expect.element(page.getByRole("button", { name: "Cancel" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(load).not.toBeInTheDocument();
  await expect.element(page.getByRole("listbox")).toHaveFocus();
  await page.getByRole("option", { name: /baseline-1128/ }).dblClick();
  await expect.element(load).toBeVisible();
  useStore.getState().setActive("b");
  await expect.element(load).not.toBeInTheDocument();
  expect(list).not.toHaveBeenCalledWith("b", baseline, undefined);
});

it("adds, renames and removes directories locally and refreshes the open list on import", async () => {
  const quick = { ...npu, id: "", name: "root@NPU-01", host: "NPU-01", port: 22 };
  useStore.setState({ tabs: [remoteTab("a"), remoteTab("quick", quick)] });
  openFiler();
  await expect.poll(shownPath).toBe(experiments);
  list.mockClear();
  home.mockClear();
  await star().click();
  await expect.element(addCurrent()).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(bookmarkButtons).toEqual([experiments]);
  await expect.element(addCurrent()).toBeDisabled();
  await userEvent.keyboard("{Escape}");
  await expect.element(star()).toHaveFocus();

  for (const name of ["baseline-1128", "学习率 '2e-5'"]) {
    await page.getByRole("option", { name: new RegExp(name) }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Bookmark this directory" }).click();
  }
  await page.getByRole("option", { name: /baseline-1128/ }).click({ button: "right" });
  await expect.element(page.getByRole("menuitem", { name: "Remove bookmark" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await page.getByRole("option", { name: /config\.toml/ }).click({ button: "right" });
  await expect.element(page.getByRole("menuitem", { name: "Copy Path" })).toBeVisible();
  await expect
    .element(page.getByRole("menuitem", { name: "Bookmark this directory" }))
    .not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await page.getByRole("option", { name: /baseline-1128/ }).click();
  await page.getByRole("option", { name: /学习率/ }).click({ modifiers: ["Control"] });
  await page.getByRole("option", { name: /baseline-1128/ }).click({ button: "right" });
  await expect.element(page.getByRole("menuitem", { name: "Copy Path" })).toBeVisible();
  await expect
    .element(page.getByRole("menuitem", { name: "Bookmark this directory" }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("menuitem", { name: "Remove bookmark" }))
    .not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  expect(list).not.toHaveBeenCalled();
  expect(home).not.toHaveBeenCalled();

  useStore.setState({ activeId: "quick" });
  await expect
    .poll(() => list.mock.calls)
    .toContainEqual(["quick", experiments, DIRECTORY_PREVIEW_LIMIT]);
  await star().click();
  await expect.poll(bookmarkButtons).toEqual([comparison, baseline, experiments]);
  await bookmarkPopup()
    .getByRole("button", { name: "Edit display name " + baseline })
    .click();
  const name = bookmarkPopup().getByRole("textbox", { name: "Edit display name" });
  await expect.element(name).toHaveFocus();
  await name.fill("Baseline model");
  await userEvent.keyboard("{Enter}");
  await expect
    .element(bookmarkPopup().getByRole("button", { name: /Baseline model/ }))
    .toHaveFocus();
  await expect.poll(bookmarkButtons).toEqual([comparison, baseline, experiments]);
  await page.screenshot({ path: "../../artifacts/usability/filer-bookmarks-narrow.png" });

  await bookmarkPopup()
    .getByRole("button", { name: "Remove bookmark " + comparison })
    .click();
  await expect.poll(bookmarkButtons).toEqual([baseline, experiments]);
  const imported = "/data/imported";
  useStore.getState().applySettings({
    preferences: {
      "edgeterm.filerBookmarks": [
        null,
        { connection: connectionIdentity(npu), path: imported, name: "Imported experiment" },
      ],
    },
  });
  await expect.poll(bookmarkButtons).toEqual([imported]);
  await expect.element(bookmarkPopup().getByText(imported, { exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(star()).toHaveFocus();
  expect(list.mock.calls).toEqual([["quick", experiments, DIRECTORY_PREVIEW_LIMIT]]);
});

it("opens with the keyboard, keeps failed targets, and pauses following without terminal input", async () => {
  useStore.getState().addFilerBookmark(connectionIdentity(npu), comparison);
  openFiler();
  await expect.poll(shownPath).toBe(experiments);
  useStore.setState({ filerFollow: { a: "following" } });
  list.mockRejectedValueOnce(new Error("Permission denied"));

  await star().click();
  await expect.element(addCurrent()).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{Enter}");
  const failure = page.getByRole("alert");
  await expect.element(failure).toHaveTextContent(comparison);
  await expect.element(failure).toHaveTextContent("Permission denied");
  expect(shownPath()).toBe(experiments);
  expect(useStore.getState().filerFollow.a).toBe("paused");
  expect(api.writeSession).not.toHaveBeenCalled();
  expect(api.writeSessionBytes).not.toHaveBeenCalled();

  await star().click();
  await expect.poll(bookmarkButtons).toEqual([comparison]);
  await userEvent.keyboard("{End}{Enter}");
  await expect.poll(shownPath).toBe(comparison);
  await expect.element(failure).not.toBeInTheDocument();
  useStore.getState().terminalCwdReported("a", "/data/new-shell-dir", "npu-01");
  await wait(450);
  expect(shownPath()).toBe(comparison);
  expect(list.mock.calls).toEqual([
    ["a", experiments, DIRECTORY_PREVIEW_LIMIT],
    ["a", comparison, DIRECTORY_PREVIEW_LIMIT],
    ["a", comparison, DIRECTORY_PREVIEW_LIMIT],
  ]);
  expect(api.writeSession).not.toHaveBeenCalled();
  expect(api.writeSessionBytes).not.toHaveBeenCalled();
  expect(useStore.getState().tabs[0].commandActivity).toBe("running");
});

it("closes the previous server's list and rejects its late response while the new server loads", async () => {
  const oldResult = deferred<{ path: string; entries: FileEntry[] }>();
  const newHome = deferred<string>();
  home.mockImplementation((id) => (id === "b" ? newHome.promise : Promise.resolve(experiments)));
  list.mockImplementation(async (id, path) =>
    id === "a" && path === baseline ? oldResult.promise : { path, entries: [] },
  );
  useStore.setState({ tabs: [remoteTab("a"), remoteTab("b", otherNpu)] });
  useStore.getState().addFilerBookmark(connectionIdentity(npu), baseline);
  openFiler();
  await expect.poll(shownPath).toBe(experiments);
  await star().click();
  await bookmarkPopup()
    .getByRole("button", { name: /^baseline-1128 / })
    .click();
  expect(list).toHaveBeenLastCalledWith("a", baseline, DIRECTORY_PREVIEW_LIMIT);
  await star().click();
  await expect.poll(bookmarkButtons).toEqual([baseline]);

  useStore.setState({ activeId: "b" });
  await expect.element(bookmarkPopup()).not.toBeInTheDocument();
  await star().click();
  await expect.element(addCurrent()).toBeDisabled();
  await expect.poll(bookmarkButtons).toEqual([]);
  oldResult.resolve({
    path: baseline,
    entries: [entry(baseline + "/late.log", "late.log", false)],
  });
  await twoFrames();
  expect(shownPath()).toBe("remote");
  await expect.element(addCurrent()).toBeDisabled();
  await expect.element(page.getByText("late.log")).not.toBeInTheDocument();

  newHome.resolve(otherHome);
  await expect.element(addCurrent()).toBeEnabled();
  await addCurrent().click();
  await expect.poll(bookmarkButtons).toEqual([otherHome]);
  expect(useStore.getState().filerBookmarks).toEqual([
    { connection: connectionIdentity(otherNpu), path: otherHome, name: "other" },
    { connection: connectionIdentity(npu), path: baseline, name: "baseline-1128" },
  ]);
});

it("clears the previous server's path and blocks saving before the first listing succeeds", async () => {
  const newHome = deferred<string>();
  home.mockImplementation((id) => (id === "b" ? newHome.promise : Promise.resolve(experiments)));
  useStore.setState({ tabs: [remoteTab("a"), remoteTab("b", otherNpu)] });
  openFiler();
  await expect.poll(shownPath).toBe(experiments);
  await star().click();
  await expect.element(addCurrent()).toBeEnabled();

  useStore.setState({ activeId: "b" });
  await expect.element(bookmarkPopup()).not.toBeInTheDocument();
  await star().click();
  expect(shownPath()).toBe("remote");
  await expect.element(addCurrent()).toBeDisabled();
  expect(useStore.getState().filerBookmarks).toEqual([]);
  newHome.resolve(otherHome);
  await expect.poll(shownPath).toBe(otherHome);
  await expect.element(addCurrent()).toBeEnabled();
});

it("can open a saved path before home finishes without returning to home later", async () => {
  const pendingHome = deferred<string>();
  home.mockReturnValue(pendingHome.promise);
  useStore.getState().addFilerBookmark(connectionIdentity(npu), baseline);
  openFiler();
  await expect.poll(() => home.mock.calls).toEqual([["a"]]);
  await star().click();
  await expect.element(addCurrent()).toBeDisabled();
  await userEvent.keyboard("{Enter}");
  await expect.poll(shownPath).toBe(baseline);
  pendingHome.resolve(experiments);
  await twoFrames();
  expect(shownPath()).toBe(baseline);
  expect(list.mock.calls).toEqual([["a", baseline, DIRECTORY_PREVIEW_LIMIT]]);
});

it("keeps a long list within the viewport when the Filer is narrow and near the bottom", async () => {
  const connection = connectionIdentity(npu);
  for (let index = 0; index < 40; index += 1) {
    useStore.getState().addFilerBookmark(connection, experiments + "/长期实验/参数运行 " + index);
  }
  openFiler({ position: "absolute", bottom: 8, left: 8, width: 198, height: 150, margin: 0 });
  await expect.poll(shownPath).toBe(experiments);
  await star().click();
  await twoFrames();
  const popup = document.querySelector(".filer-bookmarks")!.getBoundingClientRect();
  const button = document
    .querySelector('[aria-label="Directory bookmarks"]')!
    .getBoundingClientRect();
  const rows = document.querySelector(".filer-bookmark-items")!;
  expect(popup.left).toBeGreaterThanOrEqual(0);
  expect(popup.right).toBeLessThanOrEqual(window.innerWidth);
  expect(popup.top).toBeGreaterThanOrEqual(0);
  expect(popup.bottom).toBeLessThan(button.top);
  expect(rows.scrollHeight).toBeGreaterThan(rows.clientHeight);
  await userEvent.keyboard("{End}");
  await expect.element(bookmarkPopup().getByRole("button", { name: /^参数运行 0 / })).toHaveFocus();
  expect(rows.scrollTop).toBeGreaterThan(0);
  expect(list.mock.calls).toEqual([["a", experiments, DIRECTORY_PREVIEW_LIMIT]]);
});
