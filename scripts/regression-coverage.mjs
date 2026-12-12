// Report explicitly linked properties, including the outstanding fix history.
// A link is evidence for the named behavior, not every change in that commit.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const fixes = git("log", "--no-merges", "--format=%H %s", "HEAD")
  .split("\n")
  .filter((line) => /^[a-f0-9]+ fix(?:\(.+?\))?!?:/.test(line));
const links = new Map();
for (const file of git(
  "ls-files",
  "--cached",
  "--others",
  "--exclude-standard",
  "--",
  "src/**/*.test.ts",
  "src/*.test.ts",
  "src-tauri/src/*.rs",
)
  .trim()
  .split("\n")) {
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    const ids = line.trim().match(/^\/\/ Regression ((?:[a-f0-9]{7,40} ?)+)$/)?.[1];
    if (!ids) continue;
    for (const id of ids.split(" ")) {
      const matches = fixes.filter((f) => f.startsWith(id));
      if (matches.length !== 1)
        throw Error(
          `Unresolved fix ${id} at ${file}:${i + 1}. Check history depth and hash length.`,
        );
      const fix = matches[0];
      links.set(fix, [...(links.get(fix) ?? []), `${file}:${i + 1}`]);
    }
  }
}
console.log(
  `${links.size} linked / ${fixes.length} fix commits, ${fixes.length - links.size} unlinked`,
);
for (const fix of fixes)
  console.log(`${fix.slice(0, 12)}\t${links.get(fix)?.join(", ") ?? "unlinked"}\t${fix.slice(41)}`);
