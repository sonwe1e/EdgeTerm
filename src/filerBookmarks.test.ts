import { beforeEach, expect, it } from "vitest";
import { connectionIdentity, sameConnectionIdentity } from "./connectionIdentity";
import { loadFilerBookmarks } from "./filerBookmarks";
import { quickConnectProfile } from "./quickConnect";
import { useStore } from "./store";
import type { SessionProfile } from "./types";

const storageKey = "edgeterm.filerBookmarks";
const saved: SessionProfile = {
  id: "saved-npu",
  name: "Experiment server",
  kind: "ssh",
  host: "npu-01",
  username: "root",
  password: "test password",
};
const connection = connectionIdentity(saved);

const pathsFor = (profile: SessionProfile) =>
  useStore
    .getState()
    .filerBookmarks.filter((bookmark) => bookmark.connection === connectionIdentity(profile))
    .map((bookmark) => bookmark.path);

beforeEach(() => {
  localStorage.clear();
  useStore.setState({ filerBookmarks: [] });
});

// Regression 2a801d2
it("canonicalizes the same target across all bookmark operations without changing its neighbours", () => {
  const actions = useStore.getState();
  for (const port of [1, 22, 65535])
    for (const jumps of [[], ["j", "k"]])
      for (const path of ["/", "/tmp", "/资料"]) {
        const target = connectionIdentity({ ...saved, port, jumpProfileIds: jumps });
        const alias = JSON.stringify(["ssh", " NPU-01 ", port, "root", jumps], null, 2);
        const other = connectionIdentity({ ...saved, username: "guest" });
        actions.addFilerBookmark(other, path);
        actions.addFilerBookmark(target, path);
        actions.addFilerBookmark(alias, path);
        actions.renameFilerBookmark(alias, path, "mine");
        expect(loadFilerBookmarks()).toEqual([
          { connection: target, path, name: "mine" },
          expect.objectContaining({ connection: other, path }),
        ]);
        actions.removeFilerBookmark(alias, path);
        expect(loadFilerBookmarks().map((b) => b.connection)).toEqual([other]);
        actions.removeFilerBookmark(other, path);
      }
});

it("shares changes between a saved session and a quick connection to the same target", () => {
  const quick = quickConnectProfile({ host: "NPU-01", username: "root", port: 22 }, saved);
  expect(quick.id).toBe("");
  expect(sameConnectionIdentity(saved, quick)).toBe(true);

  const runs = "/data/experiments";
  const { addFilerBookmark, removeFilerBookmark } = useStore.getState();
  addFilerBookmark(connection, runs);
  expect(pathsFor(quick)).toEqual([runs]);
  addFilerBookmark(connectionIdentity(quick), "/tmp");
  expect(pathsFor({ ...saved, name: "Renamed profile" })).toEqual(["/tmp", runs]);
  removeFilerBookmark(connectionIdentity(quick), runs);
  expect(pathsFor(saved)).toEqual(["/tmp"]);
});

it("keeps account, address, port, protocol and the order of SSH hops in the identity", () => {
  const via = { ...saved, jumpProfileIds: ["first", "second"] };
  useStore.getState().addFilerBookmark(connectionIdentity(via), "/data");
  expect(pathsFor({ ...via, id: "another-profile" })).toEqual(["/data"]);
  for (const other of [
    { ...via, username: "guest" },
    { ...via, host: "192.0.2.10" },
    { ...via, port: 2222 },
    { ...via, kind: "sftp" } as const,
    { ...via, jumpProfileIds: ["second", "first"] },
    saved,
  ]) {
    expect(sameConnectionIdentity(via, other)).toBe(false);
    expect(pathsFor(other)).toEqual([]);
  }
});

it("keeps proxy and trust alias separate across reloads and never assumes a prompted account", () => {
  const routed = { ...saved, proxy: "socks5://proxy:1080", hostKeyAlias: "a" };
  useStore.getState().addFilerBookmark(connectionIdentity(routed), "/data");
  useStore.setState({ filerBookmarks: loadFilerBookmarks() });
  expect(pathsFor(routed)).toEqual(["/data"]);
  expect(pathsFor({ ...routed, proxy: null })).toEqual([]);
  expect(pathsFor({ ...routed, hostKeyAlias: "b" })).toEqual([]);
  const dynamic = { ...routed, askUsername: true };
  expect(sameConnectionIdentity(dynamic, dynamic)).toBe(false);
});

it("renames and removes using the same serialized identities accepted by add", () => {
  const alias = JSON.stringify(["ssh", " NPU-01 ", 22, "root", []], null, 2);
  expect(alias).not.toBe(connection);
  const sibling = connectionIdentity({ ...saved, username: "guest" });
  const { addFilerBookmark, renameFilerBookmark, removeFilerBookmark } = useStore.getState();
  addFilerBookmark(connection, "/runs ");
  addFilerBookmark(sibling, "/runs ");
  addFilerBookmark(connection, "/runs");

  renameFilerBookmark(alias, "/runs ", "trial");
  expect(loadFilerBookmarks()).toEqual([
    { connection, path: "/runs", name: "runs" },
    { connection: sibling, path: "/runs ", name: "runs " },
    { connection, path: "/runs ", name: "trial" },
  ]);
  removeFilerBookmark(alias, "/runs ");
  expect(loadFilerBookmarks()).toEqual([
    { connection, path: "/runs", name: "runs" },
    { connection: sibling, path: "/runs ", name: "runs " },
  ]);
});

it("stores exact paths once, names the root, and keeps positions when renamed", () => {
  const { addFilerBookmark, renameFilerBookmark } = useStore.getState();
  const first = "/data/实验 Base";
  const second = "/data/实验 base ";
  addFilerBookmark(connection, "/");
  addFilerBookmark(connection, first);
  addFilerBookmark(connection, second);
  addFilerBookmark(connection, first);
  expect(useStore.getState().filerBookmarks.map(({ path, name }) => [path, name])).toEqual([
    [second, "实验 base "],
    [first, "实验 Base"],
    ["/", "/"],
  ]);

  renameFilerBookmark(connection, first, "  对照  ");
  renameFilerBookmark(connection, second, "对照");
  renameFilerBookmark(connection, second, "  ");
  const bookmarks = [
    { connection, path: second, name: "对照" },
    { connection, path: first, name: "对照" },
    { connection, path: "/", name: "/" },
  ];
  expect(loadFilerBookmarks()).toEqual(bookmarks);
  expect(JSON.parse(localStorage.getItem(storageKey) ?? "null")).toEqual(bookmarks);
});

it("round-trips settings, publishes valid imports immediately, and clears bookmarks on reset", () => {
  expect(loadFilerBookmarks()).toEqual([]);
  localStorage.setItem(storageKey, "{bad json");
  expect(loadFilerBookmarks()).toEqual([]);

  const { addFilerBookmark, applySettings, resetSettings } = useStore.getState();
  addFilerBookmark(connection, "/data/实验 1");
  addFilerBookmark(connection, "/data/实验 2");
  const exported = useStore.getState().exportSettings();
  const exportedBookmarks = exported.preferences?.[storageKey];
  expect(exportedBookmarks).toEqual([
    { connection, path: "/data/实验 2", name: "实验 2" },
    { connection, path: "/data/实验 1", name: "实验 1" },
  ]);
  expect(JSON.parse(connection)).toEqual(["ssh", "npu-01", 22, "root", []]);
  resetSettings();
  expect(useStore.getState().filerBookmarks).toEqual([]);
  expect(localStorage.getItem(storageKey)).toBeNull();

  const observed: string[][] = [];
  const unsubscribe = useStore.subscribe((state, previous) => {
    if (state.filerBookmarks !== previous.filerBookmarks) observed.push(pathsFor(saved));
  });
  try {
    applySettings({
      ...exported,
      preferences: {
        [storageKey]: [
          null,
          { connection: "invalid target", path: "/data", name: "Invalid target" },
          { connection, path: "relative", name: "Invalid path" },
          { connection, path: "/data/no-name" },
          ...(exportedBookmarks as unknown[]),
          { connection, path: "/data/实验 2", name: "Duplicate" },
        ],
      },
    });
    expect(observed).toEqual([["/data/实验 2", "/data/实验 1"]]);
    expect(useStore.getState().filerBookmarks).toEqual(exportedBookmarks);
    expect(JSON.parse(localStorage.getItem(storageKey) ?? "null")).toEqual(exportedBookmarks);
    applySettings({ preferences: {} });
    applySettings({ preferences: { [storageKey]: "invalid list" } });
    expect(observed).toHaveLength(1);
    expect(useStore.getState().filerBookmarks).toEqual(exportedBookmarks);

    resetSettings();
    expect(observed[observed.length - 1]).toEqual([]);
    expect(localStorage.getItem(storageKey)).toBeNull();
  } finally {
    unsubscribe();
  }
});
