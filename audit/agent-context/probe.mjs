import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

// Build the candidate's production slice and all its runtime imports. The
// test host supplies the same set/get contract used by the Zustand slice.
const [checkout, output] = process.argv.slice(2);
if (!checkout || !output) throw new Error("Expected checkout and artifact paths");
const { outputFiles } = await build({
  entryPoints: [resolve(checkout, "src/filerBookmarks.ts")],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "bookmarks",
  legalComments: "none",
  minifyWhitespace: true,
  target: "es2022",
});
const artifact = outputFiles[0].text;
await writeFile(output, artifact);
const connection = (host = "build", port = 22, user = "dev", hops = ["a", "b"]) =>
  JSON.stringify(["ssh", host, port, user, hops]);
const key = connection();
const alias = JSON.stringify(JSON.parse(connection(" BuiLD ")), null, 2);
const path = "/实验/Q ";

function fixture() {
  const disk = new Map();
  let writes = 0;
  let publications = 0;
  let blocked = false;
  const context = {
    localStorage: {
      getItem: (k) => disk.get(k) ?? null,
      setItem(k, value) {
        writes++;
        if (blocked) throw new Error("storage unavailable");
        disk.set(k, value);
      },
    },
  };
  runInNewContext(artifact, context, { timeout: 1500 });
  const { createFilerBookmarkActions, loadFilerBookmarks } = context.bookmarks;
  const state = createFilerBookmarkActions((change) => {
    publications++;
    Object.assign(state, change);
  }, () => state);
  state.addFilerBookmark(key, path);
  return {
    state,
    counts: () => [writes, publications],
    names: () => Array.from(state.filerBookmarks, (b) => b.name),
    reload: () => JSON.parse(JSON.stringify(loadFilerBookmarks())),
    block: () => { blocked = true; },
  };
}

const groups = [
  ({ state, names }) => {
    state.renameFilerBookmark(alias, path, "label");
    assert.deepEqual(names(), ["label"]);
  },
  ({ state, names }) => {
    state.removeFilerBookmark(alias, path);
    assert.deepEqual(names(), []);
  },
  ({ state, reload }) => {
    state.renameFilerBookmark(alias, path, "  alias  ");
    assert.deepEqual(reload(), [{ connection: key, path, name: "alias" }]);
  },
  ({ state, reload }) => {
    const siblings = [connection("build", 22, "Dev"), connection("build", 2222),
      connection("build", 22, "dev", ["b", "a"])];
    for (const target of siblings) state.addFilerBookmark(target, path);
    state.renameFilerBookmark(alias, path, "new");
    state.removeFilerBookmark(alias, path);
    assert.deepEqual(reload(), siblings.reverse().map(connection => ({ connection, path, name: "Q " })));
  },
  ({ state, reload }) => {
    for (const other of ["/实验/q ", "/实验/Q"]) state.addFilerBookmark(key, other);
    state.removeFilerBookmark(alias, path);
    assert.deepEqual(reload().map(b => b.path), ["/实验/Q", "/实验/q "]);
  },
  ({ state, counts }) => {
    const initial = counts();
    const rows = state.filerBookmarks;
    for (const invalid of ["{", key.replace('"ssh"', '"ftp"'), connection("build", 0)]) {
      state.renameFilerBookmark(invalid, path, "ignored");
      state.removeFilerBookmark(invalid, path);
    }
    assert.deepEqual(counts(), initial);
    assert.strictEqual(state.filerBookmarks, rows);
  },
  ({ state, counts }) => {
    state.addFilerBookmark(key, "/plain");
    const start = counts();
    state.addFilerBookmark(alias, "/plain");
    state.renameFilerBookmark(alias, "/plain", " plain ");
    assert.deepEqual(counts(), start);
    state.removeFilerBookmark(alias, "/plain");
    state.removeFilerBookmark(alias, "/plain");
    assert.deepEqual(counts(), start.map(n => n + 1));
  },
  ({ state, names, block }) => {
    block();
    state.renameFilerBookmark(alias, path, "offline");
    assert.deepEqual(names(), ["offline"]);
    state.removeFilerBookmark(alias, path);
    assert.deepEqual(names(), []);
  },
];
const results = groups.map((check) => {
  try {
    check(fixture());
    return true;
  } catch (error) {
    return String(error.message);
  }
});
console.log(JSON.stringify({ sha256: createHash("sha256").update(artifact).digest("hex"), results }));
