import { createElement as h } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { browserAfterEach, mount, mouse, pagePoint, twoFrames } from "./browserHarness";
import { FilerPanel } from "../components/panels/FilerPanel";
import { IS_WINDOWS } from "../platform";
import { useStore } from "../store";
import * as api from "../api";
import "../styles.css";

// The jsdom tests drive the drop through a stubbed elementFromPoint, so the hit
// test — the part that decides whether a drag becomes a move at all — has never
// run against a real layout. Here the pointer is a real CDP pointer over real
// rows.
const entry = (path: string, name: string, isDir: boolean) => ({
  name,
  path: `${path}/${name}`,
  isDir,
  isSymlink: false,
  size: 10,
  modified: 1,
  permissions: null,
  owner: null,
  group: null,
});

vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  localHome: vi.fn(async () => "/drag"),
  localList: vi.fn(async (path: string) => ({
    path,
    entries:
      path === "/drag/folder"
        ? [entry(path, "inner.txt", false)]
        : path === "/drag/keys"
          ? [entry(path, "A.TXT", false)]
          : [
              entry(path, "folder", true),
              entry(path, "keys", true),
              entry(path, "a.txt", false),
              entry(path, "b.txt", false),
            ],
  })),
  localMoveNoReplace: vi.fn(async () => {}),
  startFileDrag: vi.fn(async () => {}),
  onRemoteEditState: async () => () => {},
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}));

const initialState = useStore.getState();
const row = (name: string) =>
  [...document.querySelectorAll<HTMLElement>(".filer-entry")].find(
    (element) => element.querySelector(".row-label")?.textContent === name,
  )!;

async function dropOn(source: string, destination: string) {
  const from = pagePoint(row(source));
  const onto = pagePoint(row(destination));
  await mouse.press(from.x, from.y);
  await mouse.moveTo(from.x + 30, from.y);
  await mouse.moveTo(onto.x, onto.y);
  await mouse.release(onto.x, onto.y);
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useStore.setState({ ...initialState, language: "en", tabs: [], activeId: null }, true);
  useStore.getState().setLanguage("en");
});
afterEach(async () => {
  await browserAfterEach();
  useStore.setState(initialState, true);
  useStore.getState().setLanguage(initialState.language);
  vi.restoreAllMocks();
});

it("moves a file onto a folder row with a real pointer", async () => {
  await page.viewport(900, 720);
  mount(
    h(
      "div",
      { style: { width: 440, height: 650, display: "flex", margin: "24px auto" } },
      h(FilerPanel),
    ),
  );
  await expect.poll(() => Boolean(row("a.txt"))).toBe(true);
  await twoFrames();

  const from = pagePoint(row("a.txt"));
  const onto = pagePoint(row("folder"));
  await mouse.press(from.x, from.y);
  // Past the drag threshold, then over the folder, as a hand would move.
  await mouse.moveTo(from.x + 30, from.y);
  await mouse.moveTo(onto.x, onto.y);
  await twoFrames();
  expect(row("folder").classList.contains("is-drop-target"), "the folder lights up").toBe(true);

  await mouse.release(onto.x, onto.y);
  await expect.poll(() => vi.mocked(api.localMoveNoReplace).mock.calls.length).toBe(1);
  expect(vi.mocked(api.localMoveNoReplace).mock.calls[0]).toEqual([
    "/drag/a.txt",
    "/drag/folder/a.txt",
  ]);
});

it("requires an explicit choice before a folder or mixed selection moves", async () => {
  await page.viewport(900, 720);
  mount(h("div", { style: { width: 440, height: 650, display: "flex" } }, h(FilerPanel)));
  await expect.poll(() => Boolean(row("keys"))).toBe(true);
  await twoFrames();
  const destinationScans = () =>
    vi.mocked(api.localList).mock.calls.filter(([path]) => path === "/drag/keys").length;
  const scansBefore = destinationScans();

  await dropOn("folder", "keys");
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog.getByRole("button", { name: "Cancel" })).toHaveFocus();
  await expect.element(dialog.getByText("/drag/folder", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("/drag/keys", { exact: true })).toBeVisible();
  await page.screenshot({ path: "../../artifacts/usability/filer-folder-move.png" });
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
  expect(destinationScans()).toBe(scansBefore);
  expect(api.localMoveNoReplace).not.toHaveBeenCalled();

  await userEvent.click(page.getByText("folder", { exact: true }));
  await userEvent.keyboard("{Control>}");
  await userEvent.click(page.getByText("b.txt", { exact: true }));
  await userEvent.keyboard("{/Control}");
  await dropOn("b.txt", "keys");
  await expect.element(page.getByRole("alertdialog", { name: "Move 2 items?" })).toBeVisible();
  expect(destinationScans()).toBe(scansBefore);
  await dialog.getByRole("button", { name: "Move", exact: true }).click();
  await expect
    .poll(() => vi.mocked(api.localMoveNoReplace).mock.calls)
    .toEqual([
      ["/drag/folder", "/drag/keys/folder"],
      ["/drag/b.txt", "/drag/keys/b.txt"],
    ]);
});

it("moves every selected row onto the folder", async () => {
  await page.viewport(900, 720);
  mount(
    h(
      "div",
      { style: { width: 440, height: 650, display: "flex", margin: "24px auto" } },
      h(FilerPanel),
    ),
  );
  await expect.poll(() => Boolean(row("a.txt"))).toBe(true);
  await twoFrames();

  // Select both files, then drag the one under the pointer: the whole selection
  // travels, which is the case the feature was asked for.
  await userEvent.click(page.getByText("a.txt", { exact: true }));
  await userEvent.keyboard("{Control>}");
  await userEvent.click(page.getByText("b.txt", { exact: true }));
  await userEvent.keyboard("{/Control}");

  const from = pagePoint(row("a.txt"));
  const onto = pagePoint(row("folder"));
  await mouse.press(from.x, from.y);
  await mouse.moveTo(from.x + 30, from.y);
  await mouse.moveTo(onto.x, onto.y);
  await twoFrames();
  expect(row("folder").classList.contains("is-drop-target"), "the folder lights up").toBe(true);
  await mouse.release(onto.x, onto.y);

  await expect.poll(() => vi.mocked(api.localMoveNoReplace).mock.calls.length).toBe(2);
  expect(vi.mocked(api.localMoveNoReplace).mock.calls).toEqual([
    ["/drag/a.txt", "/drag/folder/a.txt"],
    ["/drag/b.txt", "/drag/folder/b.txt"],
  ]);
});

it("moves nothing when the file is dropped on the folder it is already in", async () => {
  await page.viewport(900, 720);
  mount(
    h(
      "div",
      { style: { width: 440, height: 650, display: "flex", margin: "24px auto" } },
      h(FilerPanel),
    ),
  );
  await expect.poll(() => Boolean(row("a.txt"))).toBe(true);
  await twoFrames();

  // The path bar shows the folder the listing is in; dropping a row there asks
  // to move it into its own parent, which must be a quiet no-op rather than a
  // rename onto itself or an error.
  const crumb = [...document.querySelectorAll<HTMLElement>(".filer-crumb")].find(
    (element) => element.dataset.dropFolder === "/drag",
  )!;
  expect(crumb, "the path bar names the folder the rows are in").toBeTruthy();
  const before = useStore.getState().status;
  const from = pagePoint(row("a.txt"));
  const onto = pagePoint(crumb);
  await mouse.press(from.x, from.y);
  await mouse.moveTo(from.x + 30, from.y);
  await mouse.moveTo(onto.x, onto.y);
  await twoFrames();
  // The crumb is the drop target only if the gesture recognised it: without
  // this the rest of the test proves nothing about the no-op rule.
  expect(
    crumb.classList.contains("is-drop-target"),
    "the path bar accepts the rows before the release",
  ).toBe(true);
  await mouse.release(onto.x, onto.y);
  await twoFrames();

  expect(vi.mocked(api.localMoveNoReplace)).not.toHaveBeenCalled();
  expect(vi.mocked(api.startFileDrag)).not.toHaveBeenCalled();
  expect(document.querySelector('.filer-panel [role="alert"]')).toBeNull();
  expect(useStore.getState().status, "a no-op says nothing").toBe(before);
});

it("moves nothing when a folder is dropped back onto its own row", async () => {
  await page.viewport(900, 720);
  mount(
    h(
      "div",
      { style: { width: 440, height: 650, display: "flex", margin: "24px auto" } },
      h(FilerPanel),
    ),
  );
  await expect.poll(() => Boolean(row("folder"))).toBe(true);
  await twoFrames();

  // Press on the folder and jiggle: the pointer is still over that row, and a
  // geometric hit test resolves it to itself. Releasing used to ask for a
  // rename of the folder onto its own path, which every platform refuses, so
  // the reader got an error line for a gesture that should be a no-op.
  const before = useStore.getState().status;
  const from = pagePoint(row("folder"));
  await mouse.press(from.x, from.y);
  await mouse.moveTo(from.x + 24, from.y);
  await twoFrames();
  await mouse.release(from.x + 24, from.y);
  await twoFrames();

  expect(vi.mocked(api.localMoveNoReplace)).not.toHaveBeenCalled();
  expect(vi.mocked(api.startFileDrag)).not.toHaveBeenCalled();
  expect(document.querySelector('.filer-panel [role="alert"]')).toBeNull();
  expect(useStore.getState().status, "a no-op says nothing").toBe(before);
});
it("cancels quietly when released where no folder accepts the rows", async () => {
  await page.viewport(900, 720);
  mount(
    h(
      "div",
      { style: { width: 440, height: 650, display: "flex", margin: "24px auto" } },
      h(FilerPanel),
    ),
  );
  await expect.poll(() => Boolean(row("a.txt"))).toBe(true);
  await twoFrames();

  // Empty space in the list: no folder, but still inside the panel.
  const list = document.querySelector<HTMLElement>(".filer-list")!.getBoundingClientRect();
  const before = useStore.getState().status;
  const listings = vi.mocked(api.localList).mock.calls.length;
  const from = pagePoint(row("a.txt"));
  await mouse.press(from.x, from.y);
  await mouse.moveTo(from.x + 30, from.y);
  await mouse.moveTo(list.left + 20, list.bottom - 20);
  await twoFrames();
  await mouse.release(list.left + 20, list.bottom - 20);
  await twoFrames();

  expect(vi.mocked(api.localMoveNoReplace)).not.toHaveBeenCalled();
  expect(vi.mocked(api.startFileDrag)).not.toHaveBeenCalled();
  // No destination, so no move is attempted at all: the panel does not even
  // list a folder to check names against.
  expect(vi.mocked(api.localList).mock.calls.length, "no move was attempted").toBe(listings);
  expect(document.querySelector('.filer-panel [role="alert"]')).toBeNull();
  expect(useStore.getState().status, "a cancelled drag says nothing").toBe(before);
});

it.skipIf(!IS_WINDOWS)(
  "refuses a move that a case-insensitive volume would take as a name clash",
  async () => {
    await page.viewport(900, 720);
    mount(
      h(
        "div",
        { style: { width: 440, height: 650, display: "flex", margin: "24px auto" } },
        h(FilerPanel),
      ),
    );
    await expect.poll(() => Boolean(row("a.txt"))).toBe(true);
    await twoFrames();

    // Windows keeps "A.TXT" and "a.txt" as one name: the rename would succeed
    // and replace the file already in the folder, so the move must refuse first.
    const from = pagePoint(row("a.txt"));
    const onto = pagePoint(row("keys"));
    await mouse.press(from.x, from.y);
    await mouse.moveTo(from.x + 30, from.y);
    await mouse.moveTo(onto.x, onto.y);
    await twoFrames();
    await mouse.release(onto.x, onto.y);
    await twoFrames();

    expect(vi.mocked(api.localMoveNoReplace), "nothing was renamed").not.toHaveBeenCalled();
    const alert = document.querySelector('.filer-panel [role="alert"]');
    expect(alert, "the panel says why").not.toBeNull();
    expect(alert!.textContent).toContain("already exists");
  },
);
it("hands the file to the system when the pointer leaves the panel", async () => {
  await page.viewport(900, 720);
  mount(
    h(
      "div",
      { style: { width: 440, height: 650, display: "flex", margin: "24px auto" } },
      h(FilerPanel),
    ),
  );
  await expect.poll(() => Boolean(row("a.txt"))).toBe(true);
  await twoFrames();

  const from = pagePoint(row("a.txt"));
  await mouse.press(from.x, from.y);
  await mouse.moveTo(from.x + 30, from.y);
  // Outside the panel: the gutters of the page, where another application (or
  // the desktop) would be.
  const panel = document.querySelector(".filer-panel")!.getBoundingClientRect();
  await mouse.moveTo(panel.left - 40, from.y);
  await mouse.release(panel.left - 40, from.y);
  await twoFrames();
  expect(vi.mocked(api.localMoveNoReplace).mock.calls.length).toBe(0);
  expect(vi.mocked(api.startFileDrag).mock.calls.length).toBe(1);
});

it("moves a file up a level when the pointer is dropped on the path bar", async () => {
  await page.viewport(900, 720);
  mount(
    h(
      "div",
      { style: { width: 440, height: 650, display: "flex", margin: "24px auto" } },
      h(FilerPanel),
    ),
  );
  await expect.poll(() => Boolean(row("folder"))).toBe(true);
  await twoFrames();
  // Into the folder with a real double click, so the listing really changes.
  await userEvent.dblClick(page.getByText("folder", { exact: true }));
  await expect.poll(() => Boolean(row("inner.txt"))).toBe(true);
  await twoFrames();

  const parent = [...document.querySelectorAll<HTMLElement>(".filer-crumb")].find(
    (element) => element.dataset.dropFolder === "/drag",
  )!;
  expect(parent, "the path bar names the folder above").toBeTruthy();
  const from = pagePoint(row("inner.txt"));
  const onto = pagePoint(parent);
  // A hand crosses the panel's own chrome on the way up: past the rows, over the
  // title bar, then onto the crumb. A rule that hands the rows to the system at
  // the first non-row pixel loses them here.
  const panelRect = document.querySelector(".filer-panel")!.getBoundingClientRect();
  await mouse.press(from.x, from.y);
  await mouse.moveTo(from.x + 30, from.y);
  await mouse.moveTo(panelRect.left + 12, panelRect.top + 10);
  await twoFrames();
  expect(
    vi.mocked(api.startFileDrag).mock.calls.length,
    "the rows stay with the drag while the pointer is inside the panel",
  ).toBe(0);
  await mouse.moveTo(onto.x, onto.y);
  await mouse.release(onto.x, onto.y);

  await expect.poll(() => vi.mocked(api.localMoveNoReplace).mock.calls.length).toBe(1);
  expect(vi.mocked(api.localMoveNoReplace).mock.calls[0]).toEqual([
    "/drag/folder/inner.txt",
    "/drag/inner.txt",
  ]);
});
