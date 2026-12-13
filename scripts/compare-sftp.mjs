// Run through ./dev.ps1 script so both engines inherit the same CPU budget.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";

const { EDGETERM_BENCH_RCLONE: rclone, EDGETERM_BENCH_ISOLATED: isolated } = process.env;
const repeats = Number(process.argv[2] ?? 3);
if (isolated !== "1" || !rclone || !isAbsolute(rclone) || !existsSync(rclone)) {
  throw new Error(
    "Set EDGETERM_BENCH_ISOLATED=1 and EDGETERM_BENCH_RCLONE to an absolute executable path. See scripts/README.md.",
  );
}
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10 || process.argv.length > 3) {
  throw new Error("Expected one repetition count between 1 and 10.");
}
if (process.env.EDGETERM_BENCH_ECHO === "1") {
  throw new Error("Run the shared-channel echo probe separately from throughput comparisons.");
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

const engines = ["edgeterm", "rclone"];
if (process.env.EDGETERM_BENCH_RCLONE_TUNED === "1") engines.push("tuned");
const results = new Map(engines.map((name) => [name, []]));
for (let round = 0; round < repeats; round++) {
  // Rotate the first position to spread filesystem cache and warmup effects.
  const offset = round % engines.length;
  for (const engine of [...engines.slice(offset), ...engines.slice(0, offset)]) {
    const env = { ...process.env, EDGETERM_BENCH_RCLONE_TUNED: engine === "tuned" ? "1" : "0" };
    if (engine === "edgeterm") delete env.EDGETERM_BENCH_RCLONE;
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
      (row.rclone_tuned ? "tuned" : row.engine) !== engine
    ) {
      throw new Error("Incomplete benchmark run " + row.run_id);
    }
    results.get(engine).push(row);
  }
}
console.table(
  engines.map((engine) => {
    const rows = results.get(engine);
    const times = rows.map((row) => row.time_ms.total).sort((a, b) => a - b);
    const mid = Math.floor(times.length / 2);
    const median = (times[mid] + times[times.length - 1 - mid]) / 2;
    return {
      engine,
      workload: rows[0].workload,
      direction: rows[0].direction,
      runs: times.length,
      min_ms: Math.round(times[0]),
      median_ms: Math.round(median),
      max_ms: Math.round(times.at(-1)),
      "MiB/s": ((rows[0].bytes_expected * 1000) / 1048576 / median).toFixed(2),
    };
  }),
);
