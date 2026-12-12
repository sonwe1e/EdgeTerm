import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_FILE_SORT,
  loadFileSort,
  parseFileSort,
  saveFileSort,
  sortFileEntries,
  toggleFileSort,
  type FileSort,
} from "./fileSort";
import type { FileEntry } from "./types";

afterEach(() => vi.unstubAllGlobals());

const entry = (name: string, overrides: Partial<FileEntry> = {}): FileEntry => ({
  name,
  path: `/${name}`,
  isDir: false,
  isSymlink: false,
  size: 0,
  modified: null,
  permissions: null,
  owner: null,
  group: null,
  ...overrides,
});

const names = (entries: FileEntry[]): string[] => entries.map((e) => e.name);

describe("sortFileEntries", () => {
  // Regression 2d0b5a0 81202a2 6033e9f
  it("keeps a deterministic order across refreshes, case ties and equal metadata", () => {
    const names = ["file2", "file10", "File2", "É", "E\u0301", "file02"];
    const rows = names.map((name) => entry(name));
    for (const key of ["name", "modified", "size"] as const)
      for (const direction of ["asc", "desc"] as const) {
        const sort = { key, direction, explicit: true as const };
        const sorted = sortFileEntries(rows, sort);
        const result = sorted.map((row) => row.name);
        expect(result.indexOf("file2") < result.indexOf("file10")).toBe(
          key !== "name" || direction === "asc",
        );
        for (let i = 0; i < rows.length; i++) {
          const rotated = [...rows.slice(i), ...rows.slice(0, i)];
          expect(sortFileEntries(rotated, sort)).toEqual(sorted);
          expect(sortFileEntries(rotated.reverse(), sort)).toEqual(sorted);
        }
      }
  });

  it("sorts naturally by default, the way Explorer and Finder do", () => {
    const entries = [entry("file10"), entry("file2"), entry("a-dir", { isDir: true })];
    const sorted = sortFileEntries(entries, DEFAULT_FILE_SORT);
    expect(names(sorted)).toEqual(["a-dir", "file2", "file10"]);
    expect(sorted).not.toBe(entries);
  });

  it("still honours a legacy stored order that predates the natural default", () => {
    // No `explicit` flag: an old stored value whose owner kept backend order.
    const entries = [entry("file10"), entry("file2")];
    expect(names(sortFileEntries(entries, { key: "name", direction: "asc" }))).toEqual([
      "file10",
      "file2",
    ]);
  });

  it("sorts by name case-insensitively and in natural numeric order once asked", () => {
    const entries = [entry("readme10.txt"), entry("Beta"), entry("alpha"), entry("file2")];
    // The collator orders digit runs numerically in both directions.
    expect(names(sortFileEntries(entries, { key: "name", direction: "desc" }))).toEqual([
      "readme10.txt",
      "file2",
      "Beta",
      "alpha",
    ]);
  });

  it("sorts by modified time and keeps unknown times last in both directions", () => {
    const entries = [
      entry("unknown"),
      entry("newest", { modified: 300 }),
      entry("oldest", { modified: 100 }),
      entry("middle", { modified: 200 }),
    ];
    const asc = names(sortFileEntries(entries, { key: "modified", direction: "asc" }));
    const desc = names(sortFileEntries(entries, { key: "modified", direction: "desc" }));
    expect(asc).toEqual(["oldest", "middle", "newest", "unknown"]);
    expect(desc).toEqual(["newest", "middle", "oldest", "unknown"]);
  });

  it("breaks ties on the metadata keys by name so a refresh keeps the order", () => {
    const sameSize = [
      entry("gamma", { size: 10 }),
      entry("alpha", { size: 10 }),
      entry("beta", { size: 10 }),
    ];
    expect(names(sortFileEntries(sameSize, { key: "size", direction: "asc" }))).toEqual([
      "alpha",
      "beta",
      "gamma",
    ]);
    expect(names(sortFileEntries(sameSize, { key: "size", direction: "desc" }))).toEqual([
      "alpha",
      "beta",
      "gamma",
    ]);
    const sameTime = [entry("zeta", { modified: 5 }), entry("alpha", { modified: 5 })];
    expect(names(sortFileEntries(sameTime, { key: "modified", direction: "desc" }))).toEqual([
      "alpha",
      "zeta",
    ]);
    const unknownTimes = [entry("z-unknown"), entry("a-unknown")];
    expect(names(sortFileEntries(unknownTimes, { key: "modified", direction: "asc" }))).toEqual([
      "a-unknown",
      "z-unknown",
    ]);
  });

  it("sorts by size", () => {
    const entries = [
      entry("big", { size: 300 }),
      entry("small", { size: 100 }),
      entry("mid", { size: 200 }),
    ];
    expect(names(sortFileEntries(entries, { key: "size", direction: "asc" }))).toEqual([
      "small",
      "mid",
      "big",
    ]);
    expect(names(sortFileEntries(entries, { key: "size", direction: "desc" }))).toEqual([
      "big",
      "mid",
      "small",
    ]);
  });

  it("keeps directories ahead of files under every key and direction", () => {
    const entries = [
      entry("z-file", { size: 5, modified: 900 }),
      entry("a-dir", { isDir: true, size: 0, modified: 100 }),
      entry("m-dir", { isDir: true, size: 0, modified: 500 }),
    ];
    for (const key of ["name", "modified", "size"] as const) {
      for (const direction of ["asc", "desc"] as const) {
        if (key === "name" && direction === "asc") {
          // A legacy stored value (no `explicit`) still passes the backend
          // order through; the natural default is covered by the first test.
          continue;
        }
        const sorted = sortFileEntries(entries, { key, direction });
        // The two directories lead in their own directional order; only the
        // file/dir split itself is fixed.
        expect(names(sorted.slice(0, 2)).sort()).toEqual(["a-dir", "m-dir"]);
        expect(sorted[2]?.name).toBe("z-file");
      }
    }
  });
});

describe("toggleFileSort", () => {
  it("distinguishes an explicit ascending name sort from legacy backend order", () => {
    const entries = [entry("file10"), entry("file2")];
    const descending = toggleFileSort(DEFAULT_FILE_SORT, "name");
    const ascending = toggleFileSort(descending, "name");
    const legacy = { key: "name", direction: "asc" } as const;
    expect(names(sortFileEntries(entries, legacy))).toEqual(["file10", "file2"]);
    expect(names(sortFileEntries(entries, DEFAULT_FILE_SORT))).toEqual(["file2", "file10"]);
    expect(names(sortFileEntries(entries, descending))).toEqual(["file10", "file2"]);
    expect(names(sortFileEntries(entries, ascending))).toEqual(["file2", "file10"]);
    saveFileSort(ascending);
    expect(names(sortFileEntries(entries, loadFileSort()))).toEqual(["file2", "file10"]);
  });
  it("starts a new key ascending and flips the active one", () => {
    let sort: FileSort = DEFAULT_FILE_SORT;
    sort = toggleFileSort(sort, "modified");
    expect(sort).toEqual({ key: "modified", direction: "asc" });
    sort = toggleFileSort(sort, "modified");
    expect(sort).toEqual({ key: "modified", direction: "desc" });
    sort = toggleFileSort(sort, "modified");
    expect(sort).toEqual({ key: "modified", direction: "asc" });
    sort = toggleFileSort(sort, "size");
    expect(sort).toEqual({ key: "size", direction: "asc" });
  });
});

describe("parseFileSort", () => {
  it("accepts a valid sort from an untrusted file and rejects the rest", () => {
    expect(parseFileSort({ key: "modified", direction: "desc" })).toEqual({
      key: "modified",
      direction: "desc",
    });
    expect(parseFileSort({ key: "name", direction: "asc" })).toEqual({
      key: "name",
      direction: "asc",
    });
    expect(parseFileSort({ key: "bogus", direction: "asc" })).toBeNull();
    expect(parseFileSort({ key: "name", direction: "sideways" })).toBeNull();
    expect(parseFileSort("name")).toBeNull();
    expect(parseFileSort(null)).toBeNull();
  });
});

describe("filer sort persistence", () => {
  it("round-trips through localStorage and rejects corrupt values", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    });

    saveFileSort({ key: "modified", direction: "desc" });
    expect(loadFileSort()).toEqual({ key: "modified", direction: "desc" });

    store.set("edgeterm.filerSort", "{not json");
    expect(loadFileSort()).toEqual(DEFAULT_FILE_SORT);

    store.set("edgeterm.filerSort", '{"key":"bogus","direction":"asc"}');
    expect(loadFileSort()).toEqual(DEFAULT_FILE_SORT);
  });
});

/**
 * A name sort has to be a total order: two names the collator treats as equal
 * must still have one fixed order, or a refresh shows them swapped.
 */
describe("sorting names the collator considers equal", () => {
  const byName: FileSort = { key: "name", direction: "asc", explicit: true };

  it("orders names that differ only in case one fixed way", () => {
    const upper = entry("README");
    const lower = entry("readme");
    // Whichever order the listing arrives in, the display keeps one.
    expect(sortFileEntries([upper, lower], byName).map((item) => item.name)).toEqual([
      "README",
      "readme",
    ]);
    expect(sortFileEntries([lower, upper], byName).map((item) => item.name)).toEqual([
      "README",
      "readme",
    ]);
  });

  it("orders numerically equal names one fixed way", () => {
    const padded = entry("file02");
    const plain = entry("file2");
    expect(sortFileEntries([padded, plain], byName).map((item) => item.name)).toEqual([
      "file02",
      "file2",
    ]);
    expect(sortFileEntries([plain, padded], byName).map((item) => item.name)).toEqual([
      "file02",
      "file2",
    ]);
  });
});
