import { expect, it } from "vitest";
import { percentile, summarize } from "./native-resource-stats.mjs";

const row = (group, pid, privateMiB, cpu, created = 1) => ({
  group,
  pid,
  created,
  privateBytes: privateMiB * 2 ** 20,
  cpu,
});

it("adds private memory before finding the median and separates shells from the app", () => {
  const samples = [
    { at: 1, rows: [row("host", 1, 2, 10), row("webview", 2, 4, 10), row("children", 3, 60, 0)] },
    { at: 2, rows: [row("host", 1, 1, 10), row("webview", 2, 8, 11), row("children", 3, 50, 1)] },
    { at: 3, rows: [row("host", 1, 5, 10.5), row("webview", 2, 2, 12), row("children", 3, 40, 2)] },
  ];
  expect(summarize(samples, ["host", "webview"])).toEqual({
    processes: 2,
    medianPrivateMiB: 7,
    peakPrivateMiB: 9,
    cpuPercent: 125,
    changes: 0,
  });
  expect(summarize(samples, ["webview"]).cpuPercent).toBe(100);
});

it("counts PID reuse as churn, not a CPU-time jump", () => {
  const group = "webview";
  const stats = summarize(
    [
      { at: 1, rows: [row(group, 5, 4, 500)] },
      { at: 2, rows: [row(group, 5, 2, 0.5, 2)] },
    ],
    [group],
  );
  expect(stats.cpuPercent).toBe(0);
  expect(stats.changes).toBe(2);
});

it("uses nearest-rank percentiles and refuses missing durations", () => {
  expect(
    percentile(
      Array.from({ length: 24 }, (_, i) => 24 - i),
      0.95,
    ),
  ).toBe(23);
  expect(() => percentile([], 0.95)).toThrow();
  expect(() => percentile([1, NaN], 0.95)).toThrow();
});
