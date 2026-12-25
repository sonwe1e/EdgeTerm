# Validation and diagnostics

Run commands from the repository root. On Windows, start with `./dev.ps1 doctor` and run one managed task at a time. Stop a managed dev server before starting another task. Run standalone JavaScript harnesses as `./dev.ps1 script scripts/<filename> [arguments]`. The tables use filenames relative to this directory. [Build environment](../docs/build-environment.zh-CN.md)

## Static checks

| To check | Command |
| --- | --- |
| Changed frontend files during development | `./dev.ps1 verify --changed` or `npm run verify:changed` |
| Full frontend gate | `./dev.ps1 verify` (format, TypeScript, lint, unit and browser suites) |
| One layer | `./dev.ps1 format:check`, `./dev.ps1 typecheck`, `./dev.ps1 lint`, `./dev.ps1 test` or `./dev.ps1 test:browser` |
| Native code and IPC declarations | `./dev.ps1 test:rust`, `./dev.ps1 check:clippy`, `./dev.ps1 check:bindings` |
| Per-commit checks before a PR | `./dev.ps1 check:commits <base>..HEAD --typecheck --lint` |

Browser tests use Playwright Chromium by default. Install the browser with `npx playwright install chromium` or set `$env:PERF_BROWSER = 'msedge'` to select installed Microsoft Edge. Unit tests use jsdom. For the native prerequisites, see the [acceptance environment](../docs/test-plan.zh-CN.md).

## Regression properties and measurements

- `./dev.ps1 script scripts/regression-coverage.mjs` lists links from property tests to non-merge `fix:` commits reachable from HEAD. Run with full Git history. Put `// Regression <sha>` above the property, separating multiple unambiguous hashes with spaces. A link covers the tested behavior only. Unlinked fixes may have example tests.
- `uv run --no-project --with z3-solver scripts/prove-invariants.py` checks four symbolic models and prints a counterexample for the old pane count check. The models assume distinct surviving pane IDs, a valid initial pinned prefix and unique default chords. They do not execute TypeScript. Use the workspace and shortcut property suites to check the implementations.
- `./dev.ps1 script scripts/measure-list-selection.mjs` compares the previous scan with fresh and reused immutable listings. It reports nine-sample medians for synthetic sparse and dense selections. Use `./dev.ps1 check:file-performance` for browser timing.

## Browser layout and rendering

These harnesses use synthetic data. They exercise the actual components or xterm in a browser. Native IPC, GPU drivers and real SSH transfer times require separate measurements.

| Entry point | Workload, result and options |
| --- | --- |
| `check-review-ui.mjs` | Filer and FTP interactions with mock listings. Saves screenshots and JSON under `artifacts/performance/review/`. |
| `./dev.ps1 check:file-performance` | Two 10,000-entry file lists, five samples each. Median gates are 200 ms for first paint and 100 ms for switching between mounted listings. Samples and limits are in `artifacts/performance/results.json`. Terminal tab switching has a separate native check. |
| `check-refinement-shots.mjs <name> [--only=scene1,scene2]` | Production UI, synthetic IPC, screenshots and measured geometry under `.tmp/records/refinement-shots/`. Unknown IPC, missing scenes and layout failures fail the run. For a tab comparison, point `REFINEMENT_TAB_BASELINE_DIR` at earlier copies of `TabStrip.tsx` and `tabs.styles.css`. |
| `check-gutter-alignment.mjs <name>` | Production SessionPane across hide, resize, font change and show. Supports `PERF_ENGINE=webkit` (Playwright WebKit) and `PERF_BROWSER` (Chromium channel). |
| `check-app-font-chain.mjs <name>` | Production App and store, 12/15/18 px fonts, virtualized rows and column fit at supported window widths. Both font and gutter gates write to `.tmp/records/implementation-03/`. Use fresh lowercase result names with letters, digits or hyphens. `EDGE_GUTTER_ROOT` and `EDGE_APP_FONT_ROOT` select a comparison worktree under `.tmp/mutate/`. |
| `check-hidden-render.mjs` | Counts xterm renderer frames while the pane receives output in the background. The original headless Edge comparison observed 120 of 120 frames with `visibility:hidden` and zero with `display:none`. |
| `check-multiterminal-output.mjs <new-name> --lifecycle [rounds]` | Open and close eight terminals per round with pending writes and jump highlights. Requires WebGL 2. Checks context disposal, write callbacks and weak references in headless Edge. See [lifecycle measurements](../docs/terminal-typing.zh-CN.md). |
| `check-multiterminal-output.mjs <new-name> --workspace [idle-seconds [cycles]]` | Six terminal controllers, history scroll, tab switching and repeated width changes. Optional sustained output and idle task / heap measurements under `.tmp/records/terminal-workspace/`. See [workspace measurements](../docs/terminal-typing.zh-CN.md). |
| `check-multiterminal-output.mjs <new-name> --typing [trace.json ...]` | Times 76 simulated keystrokes with zero or five hidden log streams. Separately checks unpaced background drains with one and five streams. Reports dispatch, first parse, ACK and first render in `.tmp/records/terminal-typing/`. See [typing measurements](../docs/terminal-typing.zh-CN.md). |
| `check-multiterminal-output.mjs <new-name> --typing-tui [trace.json ...]` | Measures foreground typing with five hidden alternate screens repainting Chinese text and ANSI styles. Checks output credit order, text and color. Results go to `.tmp/records/terminal-typing-tui/`. |
| `check-multiterminal-output.mjs <new-name> --markers` | Sends numbered inputs on a fixed schedule through xterm to a simulated responder. Checks retained marker cells in independent browser screenshots. Runs a clean control and a delayed, missing reply control. Reports dispatch, simulated admission, reply, parse and first matching screenshot receipt in `.tmp/records/terminal-markers/`. Screenshot capture and transport add overhead. These times only bound when the headless browser first showed each marker. They exclude physical display, keyboard, PTY, native IPC and network timing. |
| `check-multiterminal-output.mjs <new-name>` | One visible and three hidden controllers with scrolling and alternate-screen redraws. Checks hidden viewport and backlog coloring, plus sustained plain, ANSI-styled and mixed Chinese transcript redraws. Samples under `.tmp/records/multiterminal-output/` include timing for diagnosis. |
| `measure-agent-scroll.mjs <new-json-under-.tmp>` | Compares semantic coloring against `EDGETERM_AGENT_BASE` (default `HEAD`) in one browser under the same stream. |
| `measure-file-icons.mjs --variant candidate [--samples N] [--out file]` | Repeat with `--variant baseline` to compare against the icon module at `91b962b`. Checks the emitted bundle shape before taking samples. |

### Terminal wrap responsiveness

`check-terminal-wrap-responsiveness.mjs [output.json]` exercises a real controller with soft wraps and trimmed rows in normal and alternate buffers. A three-second external watchdog catches a stalled renderer. `EDGETERM_WRAP_ROOT` selects another source tree. The recorded progress covers xterm byte handling and coloring in this synthetic page.

### Terminal search responsiveness

`check-search-responsiveness.mjs [output.json]` forces a slow regular-expression search, checks the timeout and then runs another search. The browser test also covers wrapping, cancellation and navigation past the highlight limit. [Terminal search tests](../src/test/terminalRegex.browser.test.ts)

### Terminal file-link detection baseline

`measure-file-links.mjs [--chars=N] [--rows=N] [--out=PATH]` times the registered provider on mixed text in 80- and 200-column xterm buffers. Choose a character budget or use `--rows=N` for a trimming workload. The fixture verifies both link detection and ordinary rows. Results go to `artifacts/performance/file-links/`. `EDGETERM_FILE_LINKS_CDP` selects an existing disposable debug browser when browser launch is unavailable.

On Windows with Edge 157 (2026-11-07), a full-buffer pass on about 800,000 characters took 19.0–19.6 ms at 80 columns and 17.1–17.8 ms at 200 columns. Per-row samples hit the clock's resolution. The 50 ms per-call p95 check catches gross stalls. The measurements exclude pointer hit-testing, painting and opening files.

### Terminal memory and throughput baseline (A1-lite)

`measure-terminal-memory.mjs [--workloads=W1,W2,W3] [--tabs=N] [--snapshot] [--out=PATH]` writes plain, full-width or colored/redrawn output into renderer-less xterm buffers at 10k/100k rows and 80/200 columns. `--workloads=none` skips the matrix, `--tabs=0` skips the 20-tab restore fixture, and `--snapshot` accounts for external typed-array storage on the last matrix variant. Results go to `artifacts/performance/terminal-memory/`. `EDGETERM_MEASURE_CDP` or `EDGETERM_TERMINAL_MEMORY_CDP` selects an already-running disposable debug browser. Both memory and file-link probes default to headless Edge.

The 2026-11-07 Edge 157 snapshot measured 240.34 MB of external arrays at 100k × 200, close to xterm 6's `rows × columns × 12` bytes. The JS heap added about 20.6 MB. Twenty 10k × 80 tabs used about 234 MB including cell storage. Write throughput of 6.6–15.7 million UTF-16 code units/s describes the parser and buffer in that fixture. A process working set includes additional allocations, and the renderer-less scroll interval only measures animation-frame cadence.

## Windows WebView2 diagnostics

### Native resource and echo measurements

On an interactive Windows desktop, use a trusted release build with its own app identifier. The harness uses the default local cmd.exe shell, project Playwright and Python with psutil. It creates three independent portable copies on separate, non-interactive Win32 desktops and opens up to 30 local shells on the last launch. The loopback WebView2 debugger is enabled only for the test copies. Run one benchmark at a time on an otherwise quiet machine.

```powershell
New-Item -ItemType Directory -Force .tmp/resource-lab | Out-Null
Set-Content .tmp/resource-lab/config.json '{"identifier":"com.edgeterm.resourcebench"}' -Encoding utf8NoBOM
./dev.ps1 tauri:build --no-bundle --config (Resolve-Path .tmp/resource-lab/config.json).Path
./dev.ps1 script scripts/measure-native-resources.mjs src-tauri/target/release/edgeterm.exe trial-01 (Get-Command python.exe).Source
```

Select the Python executable with psutil installed and use a new trial name on each run. Keep `.tmp/records/native-resources/<trial>/results.json` to compare builds. It includes the executable digest, fresh-profile startup, individual process samples, CPU churn counts and echo timings. The trial directory also contains the disposable binaries and profiles. See [measurement method and limitations](../docs/native-resources.zh-CN.md).

### Freeze and session diagnostics

**Collecting a current freeze.** Run `pwsh -File scripts/diagnose-hang.ps1` while the app is stuck, or use `diagnose-hang.cmd`. Add `-ProcessId <PID>` when multiple instances exist. The collector samples the process and window externally, captures version, DPI and GPU information, and issues a bounded native-message probe. JSON stays in `Desktop/EdgeTerm-diagnostics` unless `-OutputDirectory` is set. A responsive native window can still have a stalled renderer. [Freeze diagnosis](../docs/sidebar-freeze-diagnostics.zh-CN.md)

**Driving a test instance.** For the `check-native-*.mjs` harnesses, use a disposable portable app with its own data and no saved profiles or sessions at initial setup. Pass a fresh output path under `.tmp/` and let the harness create the directory. When another EdgeTerm is running, the test build needs a distinct Tauri identifier and a separate `WEBVIEW2_USER_DATA_FOLDER`. Enable WebView2 remote debugging on loopback and select the actual test page. The following example selects a test instance listening on port 9241.

```powershell
$env:EDGETERM_CDP_URL = 'http://127.0.0.1:9241'
Invoke-RestMethod "$env:EDGETERM_CDP_URL/json/list" | Select-Object id, title, url
$env:EDGETERM_CDP_TARGET_ID = '<page ID of the disposable EdgeTerm>'
./dev.ps1 script scripts/check-native-terminal-tabs.mjs .tmp/tabs-run-01
```

| Harness and arguments | Additional setup and coverage |
| --- | --- |
| `check-native-terminal-tabs.mjs <out>` | Default GPU option. Opens eight ConPTY sessions, writes/searches background output and switches tabs. Records a CPU profile, screenshot and shortcut-plus-two-frame samples. |
| `check-native-sidebar-drag.mjs <out>` | Three local shells and the Filer, output during six pointer drags. Measures pane and screen widths during and after release. Input is injected through CDP. |
| `check-native-file-io.mjs <out>` | Eight concurrent 1 MiB local writes, immediate reads, Unicode paths and typed-array offsets through real WebView2 IPC. |
| `check-native-profile-recovery.mjs <mode> <data-dir> <out>` | Use three launches and a portable data directory under `.tmp/`. `seed` saves a synthetic profile. With the app closed, keep a good copy and truncate only its test `sessions.json`. `blocked` verifies refused writes and preserved bytes. Close the app, restore the good file, then run `restored`. |
| `check-native-agent-selection.mjs <out>` | Generated terminal text, inline/dialog quoting, fullscreen Shift selection, Chinese indentation and unintended PTY input. |
| `check-native-codex-selection.mjs <out>` | Set `EDGETERM_CODEX_EXE` to the installed executable. Uses a separate agent home and a text-only loopback model fixture. Coordinates target Codex 0.166.0 and the default Chinese UI. |
| `check-native-terminal-input.mjs <out> [exit-output] [exit-method]` | Set `EDGETERM_PI_ROOT` to the installed Pi package. Executes its declared `bin.pi` against 160 generated messages offline. Covers scrolling, shortcuts, normal exit, resume hint and saved history. Choices are `resume-hint` (default), `default` or `transcript`, and `ctrl-d` (default), `ctrl-c` or `quit`. |

Close the disposable app after the run, including after errors. The exploratory `cdp-*.cjs` scripts use the page ID at `127.0.0.1:9222`. Some change geometry, throttling or renderer settings. The flood test needs an empty session list. `repro-drag-hang.ps1` and `probe-overlay.ps1` accept `-Exe` for the test binary. A failure to reproduce a freeze in these workloads leaves the original incident open.

### Cold-start baseline

`pwsh -NoProfile -File scripts/measure-cold-start.ps1 -Exe <release-exe> -Runs 5` launches copies with fresh portable data, times window-handle creation and response, stops each process tree, then reuses one directory for a warm run. Close other instances first so the single-instance guard does not forward the launch. In the 2026-11-07 Windows measurement of 1.7.2, the cold window-handle median was 102.4 ms and the responding median was 131.1 ms. First paint and interaction require separate instrumentation.

### Native SSH program checks

The two SSH fixtures use the WebView2 target above and dedicated local OpenSSH user `edgeterm` with its test key at `.tmp/ssh/id_ed25519`. The loopback proxy listens on port 22625, forwards to port 22 and delays downstream data by 200 ms. Retain normal host-key verification. Both scripts accept a fresh `<out>` under `.tmp/`, use generated text, and require the setup script to print `FIXTURE_READY` and `FIXTURE_HOME:<path>`.

| Harness | Remote fixture |
| --- | --- |
| `check-native-opencode-ssh.mjs <out>` | Set `EDGETERM_OPENCODE_ENV` to an absolute remote `.sh` path. Put OpenCode 2.2.5 on PATH, disable providers, create `/tmp/edgeterm-opencode-225.*` and set the prompt to `edgeterm@fixture:~/project$ `. For the old implementation use `EDGETERM_OPENCODE_EXPECT_BUG=1`. Stop the isolated background server afterwards. |
| `check-native-pi-ssh.mjs <out>` | Set `EDGETERM_PI_SSH_ENV` to an absolute remote `.sh` and `EDGETERM_PI_SSH_CONTROL` to its `.py` helper. Use `/tmp/edgeterm-pi-ssh.*`, prompt `edgeterm@fixture:~/pi-project$ ` and offline fullscreen Pi 1.5.0 with 80 generated question/answer pairs. Each answer has eight lines containing `PI-HISTORY-NNN`. Disable extensions, MCP, tools and provider credentials. Set `fullscreenExitOutput` to `resume-hint`. The helper runs as `edgeterm` in WSL `Ubuntu-26.04`, takes the fixture home and `disable`/`enable`, and must validate its owner and `/dev/pts/` before writing mouse escapes. `EDGETERM_PI_EXPECT_BUG=1` exercises the old behavior. |

**Local OpenCode performance.** Start a dedicated OpenCode 2.x server on `127.0.0.1` with empty XDG data/config/cache/state and TEMP/TMP directories, a private `OPENCODE_PASSWORD` and an empty project under `.tmp/`. Set `EDGETERM_OPENCODE_SERVER` and `EDGETERM_OPENCODE_PROJECT`. Run `seed-native-opencode-perf.mjs <new-fixture-file>` there to import 16- and 480-message sessions. Select the output with `EDGETERM_OPENCODE_FIXTURES` and the executable with `EDGETERM_OPENCODE_EXE`. Launch the disposable EdgeTerm with the same environment and run `check-native-opencode-perf.mjs <out>`. Close the test instance and server after recording. The samples include frontend scheduling and synthetic input.

**Windows Pi 1.4.0 mouse repair.** `patch-pi-windows-mouse.mjs` changes the local package selected by `EDGETERM_PI_ROOT`. It checks the version and source of both the SDK and bundled npm entry, and keeps `.edgeterm-windows-mouse.bak` originals. Restart Pi after applying the repair. Use `--restore` to undo. The separate `fullscreenExitOutput: "resume-hint"` preference controls normal exit replay. [Terminal input findings](../docs/terminal-input-fixes.zh-CN.md)

## Persistent terminal recovery (opt-in OpenSSH test)

Use an isolated account with a POSIX shell, tmux in the non-interactive SSH path and an unused `edgeterm` tmux socket. The test opens a named terminal, sets an in-memory shell variable, drops the transport, logs in again and verifies that the variable survived. It then exits that shell and checks the remote listing. If interrupted, inspect `tmux -L edgeterm list-sessions` on the test account for the `check-` session.

```powershell
$env:EDGETERM_TEST_TARGET = 'edgeterm@127.0.0.1:2222'
$env:EDGETERM_TEST_KEY = 'C:\bench\disposable-test-key'
./dev.ps1 test:rust tmux_reconnects_to_the_original_pty '--' '--ignored'
```

For an interactive check, start Pi or OpenCode in a new persistent terminal, type a unique draft without pressing Enter, disconnect and reconnect. Compare the draft and the foreground process before and after. The browser test in `src/test/startupCommand.browser.test.ts` uses simulated IPC to verify creation, exact reattachment and suppression of profile startup commands.

## SFTP transfer matrix (opt-in real OpenSSH test)

The ignored Rust test `benchmark_real_server_transfer_matrix` runs the production transfer engine against a disposable OpenSSH account with key authentication. Use an **existing, writable, isolated absolute POSIX directory** as the remote base. The test uses LSTAT to reject symlinks, missing or non-directory bases and existing destinations. Each run prints its UUID child path before writing. Local scratch data is removed automatically. Remote fixtures remain for the operator to review and remove, including after a failed run. [Benchmark implementation](../src-tauri/src/file_transfer/sftp_tests.rs)

Each run uses deterministic binary data. `tiny` creates 1,024 × 4 KiB files across 32 directories (4 MiB total). The other cases each transfer 512 MiB. `small` creates 512 × 1 MiB files across 32 directories, `single` creates one 512 MiB file, and `four` creates four 128 MiB files. Reserve at least **2 GiB local scratch** and **512 MiB remote per completed run**. Three repetitions of the six 512 MiB combinations leave **9 GiB remote per engine** until cleaned up.

Set these PowerShell values to the disposable fixture. The output directory and chosen scratch base must exist.

```powershell
New-Item -ItemType Directory -Force -Path 'C:\bench\scratch' | Out-Null
$env:EDGETERM_BENCH_ISOLATED = '1'
$env:EDGETERM_BENCH_ADDR = '127.0.0.1:2222'
$env:EDGETERM_BENCH_USER = 'edgeterm'
$env:EDGETERM_BENCH_KEY = 'C:\path\to\disposable-test-key'
$env:EDGETERM_BENCH_REMOTE_BASE = '/home/edgeterm/bench'
$env:EDGETERM_BENCH_CASE = 'small'
$env:EDGETERM_BENCH_DIRECTION = 'upload'
$env:EDGETERM_BENCH_COMMIT = (git rev-parse HEAD).Trim()
$env:EDGETERM_BENCH_LOCAL_TEMP_BASE = 'C:\bench\scratch'
$env:EDGETERM_BENCH_OUTPUT = 'C:\bench\sftp-matrix.jsonl'
./dev.ps1 test:rust --release benchmark_real_server_transfer_matrix '--' '--ignored' '--nocapture'
```

Use each case with `upload` and `download`. Optional `EDGETERM_BENCH_FILES` (default 16) and `EDGETERM_BENCH_REQUESTS` (default 32) accept 1–32. Set `EDGETERM_BENCH_CHUNK_KIB` to 16–256 to vary the EdgeTerm chunk size (default 128 KiB). Set `EDGETERM_BENCH_CHANNELS` to 1–4 (default 1) to distribute parallel files across SFTP subsystems on the same SSH connection. EdgeTerm applies the same job-wide request and buffer limits. Server restrictions, file count and concurrency can lower `effective.channels` below `configured.channels`. These controls leave rclone's preset unchanged. `EDGETERM_BENCH_SERVER_LABEL` records an anonymized server label. Omitting `EDGETERM_BENCH_LOCAL_TEMP_BASE` uses system temp. Record its filesystem to distinguish RAM-backed scratch from disk. Without `EDGETERM_BENCH_OUTPUT`, capture the `EDGETERM_SFTP_BENCH_JSON` log line.

Run 3–5 successful repetitions per combination, alternating order. Record commit, software versions, RTT, storage and concurrent load. Include only `status=pass` runs with all expected files, bytes, sizes and SHA-256 checks. Compare median and range for `copy` and `plan_copy` separately. SSH handshake, SFTP setup, download seeding and post-transfer verification have separate timing boundaries. This benchmark covers backend transfer with tar, rate limiting and durable fsync off.

### Compare against rclone on the same OpenSSH fixture

Keep the environment above. Set the absolute path to a trusted rclone binary. Use a disposable key without a passphrase. The runner rotates engine order for the selected case and direction and prints the median and range. It stops on failed transfers or verification. Every engine writes to a new UUID destination and receives the same size and SHA-256 checks. For downloads EdgeTerm seeds each source before timing begins.

```powershell
$env:EDGETERM_BENCH_RCLONE = 'C:\bench\rclone.exe'
$env:EDGETERM_BENCH_RCLONE_TUNED = '1' # optional third run per round
./dev.ps1 script scripts/compare-sftp.mjs 3
$env:EDGETERM_BENCH_RCLONE = $null
$env:EDGETERM_BENCH_RCLONE_TUNED = $null
```

Schema 2 adds `engine`, `time_ms.total` and `throughput_mib_s.total`. EdgeTerm total includes SSH, SFTP, planning and copying. rclone total is elapsed time for a fresh `rclone copy` process, including startup, connection and its normal checks. It uses an empty configuration and the host key observed during fixture preflight. The optional OpenSSH preset sets 16 transfers, 32 concurrent requests per file and 128 KiB chunks. EdgeTerm shares its request limit across files. Compare total times across engines. Fixture generation, preflight and independent verification are excluded. Record the runner CPU budget including `GOMAXPROCS`.

Set `EDGETERM_BENCH_WORKERS` to 1 for the original current-thread runtime (default), or 2–4 for a multithreaded Tokio runtime. Keep this fixed across a comparison. The `workers` field describes the harness, including when it invokes rclone. For EdgeTerm, `journal_wait_ms` measures elapsed time from scheduling each asynchronous checkpoint save until the caller resumes. Concurrent waits overlap, so their sum can exceed total wall time.

For EdgeTerm uploads, `upload_activity` records four phases. `buffer` waits for payload slots, `read_hash` prepares chunks, `write` includes request admission, pacing, sending and waiting for acknowledgements, and `journal` waits for asynchronous checkpoint saves. Each phase reports the union of its intervals in `covered_ms` and the sum of those intervals divided by elapsed copy time in `mean_pending`. Different phases can overlap. Only three values partition copy time into disjoint pieces, namely `write.covered_ms`, `journal_without_write_ms` and `neither_ms`. Use these to locate gaps in the write pipeline. They cannot establish network utilization, disk service time or the saving from removing a stage. Instrumentation runs in the test binary only.

For EdgeTerm uploads, `upload_activity.admission` covers request permits, pacing and interactive throttling. `request_ack` spans the raw SFTP write through its reply. `ssh_backpressure` measures intervals from a pending SSH channel write until the writer can proceed, including SFTP metadata traffic. Each `covered_ms` merges concurrent intervals for that phase across all channels. The phases overlap. These measurements cannot isolate network transit or server disk time.

### Check responsiveness during a transfer

On a fixture allowing `exec cat` and two simultaneous SSH logins, use the same connection settings as above. Each round runs three EdgeTerm uploads with an echo channel. No rclone installation is required. The runner rotates the order and reports the median of the individual P95 values and the slowest completed echo.

```powershell
$env:EDGETERM_BENCH_CASE = 'single'
$env:EDGETERM_BENCH_DIRECTION = 'upload'
./dev.ps1 script scripts/compare-sftp.mjs --echo 3
```

The probe sends one byte at a time, waiting 20 ms between a reply and the next send. The unmarked control (`EDGETERM_BENCH_ECHO=1`) and interactive variant (`interactive`) share the upload transport. Only the interactive variant signals terminal input on that connection. The `separate` variant opens a second SSH connection for the shell and signals input there. The total includes the transfer login and excludes the extra shell login and idle warmup. For a single run, clear the rclone variables and set the echo mode before invoking the Rust test directly. Clear the echo variable afterwards.

Results include completed round trips in `echo_idle_ms` (20 after warmup) and `echo_copy_ms` (count, median, nearest-rank P95, maximum). A final unfinished sample is excluded. Check sample counts before comparing percentiles. This measures SSH channel latency only. Use native terminal tests for input and rendering.
