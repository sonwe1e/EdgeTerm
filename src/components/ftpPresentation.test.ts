import { expect, it } from "vitest";

import {
  filterShowsNothing,
  formatBytes,
  formatDate,
  joinLocal,
  joinRemote,
  remoteParent,
  rowPitch,
} from "./ftpPresentation";

// The FTP column used to print the machine's full locale date, so a row read
// "2026/11/18 14:32" beside the Filer's "11-18 14:32" — a different order, and
// a different width for the same column in two lists that sit side by side.
it("prints the Filer's width-stable shape, not the machine's locale date", () => {
  const shown = formatDate(Date.UTC(2026, 10, 18, 6, 32) / 1000);

  expect(shown).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$|^\d{4}-\d{2}-\d{2}$/);
  expect(shown).not.toContain("/");
});

it("still says the moment is unknown rather than printing nothing", () => {
  expect(formatDate(null)).toBe("Unknown");
});

it("formats sizes the way the Filer column does", () => {
  expect(formatBytes(1024)).toBe("1.0 KB");
  // 1048570 bytes is 1023.99 KB: this copy of the rounding printed "1024 KB"
  // while the Filer printed "1.0 MB" for the same file.
  expect(formatBytes(1048570)).toBe("1.0 MB");
});

it("joins a remote path the way the Filer does, collapsing extra separators", () => {
  expect(joinRemote("/", "a")).toBe("/a");
  expect(joinRemote("/srv", "a")).toBe("/srv/a");
  // The Filer's own copy kept the doubled slash; this one collapsed it.
  expect(joinRemote("/srv//", "a")).toBe("/srv/a");
});

it("takes its path rules from the Filer's module, not a second copy", () => {
  expect(remoteParent("/data/sub")).toBe("/data");
  expect(remoteParent("/data")).toBe("/");
  expect(joinLocal("/home/me", "file.txt")).toBe("/home/me/file.txt");
  expect(joinLocal("C:\\Users", "file.txt")).toBe("C:\\Users\\file.txt");
});

// The dual-pane lists drew 29px rows at every panel font size while the
// stylesheet sized them with --list-row-pitch; past the virtualization
// threshold the two numbers have to agree or rows overlap. Expectations here
// are literals, the same formula written out, not the token compared to
// itself.
it("pitches rows from the panel font size, not a constant", () => {
  expect(rowPitch(13)).toBe(26);
  expect(rowPitch(17)).toBe(29);
  expect(rowPitch(18)).toBe(30);
  expect(rowPitch(10)).toBe(26);
});

// A filtered-to-nothing pane used to be a white rectangle: no row, no word.
it("only calls a listing filter-empty when a filter emptied real rows", () => {
  expect(filterShowsNothing(5, 0, "zzz", false)).toBe(true);
  // An empty folder is not a filter result.
  expect(filterShowsNothing(0, 0, "zzz", false)).toBe(false);
  // A failed read owns the pane's message.
  expect(filterShowsNothing(5, 0, "zzz", true)).toBe(false);
  // Whitespace is not a filter.
  expect(filterShowsNothing(5, 0, "   ", false)).toBe(false);
  // Rows on screen are not empty.
  expect(filterShowsNothing(5, 2, "a", false)).toBe(false);
});
