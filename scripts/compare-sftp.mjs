// Run through ./dev.ps1 script so both engines inherit the same CPU budget.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";

const { EDGETERM_BENCH_RCLONE: rclone, EDGETERM_BENCH_ISOLATED: isolated } = process.env;
const args = process.argv.slice(2);
const probe = args[0] === "--echo";
if (probe) args.shift();
const repeats = Number(args[0] ?? 3);
if (isolated !== "1") throw new Error("Set EDGETERM_BENCH_ISOLATED=1 on a disposable fixture.");
if (!probe && (!rclone || !isAbsolute(rclone) || !existsSync(rclone))) {
  throw new Error(
    "Set EDGETERM_BENCH_RCLONE to an absolute executable path. See scripts/README.md.",
  );
}
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10 || args.length > 1) {
  throw new Error("Expected one repetition count between 1 and 10.");
}
if (probe && process.env.EDGETERM_BENCH_DIRECTION !== "upload") {
  throw new Error("The interactive write window applies only to uploads.");
}
if (!probe && ["1", "interactive", "separate"].includes(process.env.EDGETERM_BENCH_ECHO)) {
  throw new Error("Run the echo probe separately with --echo.");
}

// Ask Cargo for the exact test executable. A directory glob can pick an older build.
const build = spawnSync(
  process.execPath,
  [
    "scripts/run-task.mjs",
    "test:rust",
    "--release",
    "--no-run",
    "--message-format=json-render-diagnostics",
  ],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 32 * 1024 * 1024 },
);
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);
const binary = build.stdout
  .split(/\r?\n/)
  .filter((line) => line.startsWith("{"))
  .map((line) => JSON.parse(line))
  .find(
    (entry) =>
      entry.reason === "compiler-artifact" &&
      entry.target.name === "edgeterm_lib" &&
      entry.profile.test &&
      entry.executable,
  )?.executable;
if (!binary) throw new Error("Cargo did not return the EdgeTerm library test executable.");

const variants = probe ? ["unmarked", "interactive", "separate"] : ["edgeterm", "rclone"];
if (!probe && process.env.EDGETERM_BENCH_RCLONE_TUNED === "1") variants.push("tuned");
const results = new Map(variants.map((name) => [name, []]));
for (let round = 0; round < repeats; round++) {
  // Rotate the first position to spread filesystem cache and warmup effects.
  const offset = round % variants.length;
  for (const variant of [...variants.slice(offset), ...variants.slice(0, offset)]) {
    const env = { ...process.env, EDGETERM_BENCH_RCLONE_TUNED: variant === "tuned" ? "1" : "0" };
    if (probe || variant === "edgeterm") delete env.EDGETERM_BENCH_RCLONE;
    if (probe) env.EDGETERM_BENCH_ECHO = variant === "unmarked" ? "1" : variant;
    const run = spawn(
      binary,
      ["benchmark_real_server_transfer_matrix", "--ignored", "--nocapture"],
      {
        env,
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    // Keep the UUID target visible even if a transfer is interrupted.
    const prefix = "EDGETERM_SFTP_BENCH_JSON ";
    let record;
    const lines = createInterface({ input: run.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      console.log(line);
      if (line.startsWith(prefix)) record = line.slice(prefix.length);
    });
    const [status] = await once(run, "close");
    if (status !== 0) process.exit(status ?? 1);
    if (!record) throw new Error("Missing benchmark record.");
    const row = JSON.parse(record);
    if (
      row.status !== "pass" ||
      !row.release_build ||
      row.files_sha256_verified !== row.files_expected ||
      !(row.time_ms.total > 0) ||
      (probe
        ? row.engine !== "edgeterm" ||
          row.echo_mode !== env.EDGETERM_BENCH_ECHO ||
          !row.echo_copy_ms?.count
        : (row.rclone_tuned ? "tuned" : row.engine) !== variant)
    ) {
      throw new Error("Incomplete benchmark run " + row.run_id);
    }
    results.get(variant).push(row);
  }
}
function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return (sorted[mid] + sorted[sorted.length - 1 - mid]) / 2;
}

console.table(
  variants.map((variant) => {
    const rows = results.get(variant);
    const times = rows.map((row) => row.time_ms.total).sort((a, b) => a - b);
    const elapsed = median(times);
    return {
      variant,
      workload: rows[0].workload,
      direction: rows[0].direction,
      channels: rows[0].effective?.channels
        ? [...new Set(rows.map((row) => row.effective.channels))].sort().join(", ")
        : "—",
      runs: times.length,
      min_ms: Math.round(times[0]),
      median_ms: Math.round(elapsed),
      max_ms: Math.round(times.at(-1)),
      "MiB/s": ((rows[0].bytes_expected * 1000) / 1048576 / elapsed).toFixed(2),
      ...(probe && {
        median_p95_ms: median(rows.map((row) => row.echo_copy_ms.p95)).toFixed(2),
        worst_ms: Math.max(...rows.map((row) => row.echo_copy_ms.max)).toFixed(2),
      }),
    };
  }),
);
