// ./dev.ps1 script scripts/measure-list-selection.mjs
// Measure selection resolution only. No rendering, network or disk in the timed loop.
import assert from "node:assert/strict";
import { createServer } from "vite";

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
try {
  const { selectedEntries } = await vite.ssrLoadModule("/src/fileBatch.ts");
  // The previous multi-selection path, including conversion from the pane's array.
  const scan = (entries, selection) => {
    const paths = new Set(selection.paths);
    return entries.filter((entry) => paths.has(entry.path));
  };
  for (const n of [2000, 10000]) {
    const entries = Array.from({ length: n }, (_, i) => ({ path: `/test/file${i}.dat` }));
    for (const count of [2, 8, n]) {
      const steps = count === n ? 8 : 512;
      const choices = Array.from({ length: steps }, (_, i) => ({
        paths: Array.from({ length: count }, (_, j) => entries[(i * 37 + j * 113) % n].path),
      }));
      const run = (pick, listing) => {
        let hits = 0;
        const start = performance.now();
        for (const selection of choices) hits += pick(listing, selection).length;
        const elapsed = performance.now() - start;
        assert.equal(hits, count * steps);
        return elapsed;
      };
      const sample = () => {
        // Each fresh snapshot pays for the first scan and any index construction.
        const fresh = entries.slice();
        return [run(scan, entries), run(selectedEntries, fresh), run(selectedEntries, fresh)];
      };
      for (const choice of choices.slice(0, 8))
        assert.deepEqual(selectedEntries(entries, choice), scan(entries, choice));
      sample();
      const samples = Array.from({ length: 9 }, sample);
      const [before, fresh, warm] = [0, 1, 2].map(
        (i) => samples.map((s) => s[i]).sort((a, b) => a - b)[4],
      );
      console.log(
        `${n} rows, ${count} picked, ${steps} changes, median ms: scan ${before.toFixed(3)}, fresh ${fresh.toFixed(3)} (${(before / fresh).toFixed(1)}x), warm ${warm.toFixed(3)} (${(before / warm).toFixed(1)}x)`,
      );
    }
  }
} finally {
  await vite.close();
}
