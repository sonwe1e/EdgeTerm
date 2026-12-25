import assert from "node:assert/strict";

export function percentile(numbers, fraction) {
  assert.ok(numbers.length > 0 && numbers.every(Number.isFinite));
  const sorted = numbers.toSorted((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

export function summarize(samples, group) {
  // RSS can count shared pages more than once. Use private committed bytes for
  // group comparisons and keep the raw per-process snapshots for diagnosis.
  const selected = samples.map(({ rows }) => rows.filter((row) => group.includes(row.group)));
  const privateMiB = selected.map(
    (rows) => rows.reduce((n, row) => n + row.privateBytes, 0) / 2 ** 20,
  );
  const key = (row) => row.pid + ":" + row.created;
  let seconds = 0;
  let changes = 0;
  for (let i = 1; i < selected.length; i++) {
    const previous = new Map(selected[i - 1].map((row) => [key(row), row.cpu]));
    for (const row of selected[i]) {
      const start = previous.get(key(row));
      if (start !== undefined) seconds += row.cpu - start;
      else changes++;
      previous.delete(key(row));
    }
    changes += previous.size;
  }
  const duration = samples.at(-1).at - samples[0].at;
  assert.ok(duration > 0);
  return {
    processes: selected.at(-1).length,
    medianPrivateMiB: percentile(privateMiB, 0.5),
    peakPrivateMiB: Math.max(...privateMiB),
    // 100% = one logical CPU. Do not attribute a new process's lifetime CPU
    // to this interval. Report churn, which can make the CPU a lower bound.
    cpuPercent: (seconds * 100) / duration,
    changes,
  };
}
