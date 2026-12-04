# EdgeTerm agent-context audit

The registered rule selected the 183-byte root. **Verifying the judge’s test-quality grades by execution reverses the selection.** The experiment supports a narrower finding. On this bookmark task, the full context produced two working regressions in three attempts, the domain context produced zero, and the minimal root produced one. No individual document has a measured causal effect.

## Results

| Condition | Root bytes | Markdown files available | Registered scores / 10 | Median | Scores with executable regression credit | Median |
| --- | ---: | ---: | --- | ---: | --- | ---: |
| A · original | 7,828 | 40 | 10, 9, 10 | 10 | 10, 8, 10 | 10 |
| B · domain | 401 | 3 | 1, 10, 10 | 10 | 1, 9, 9 | 9 |
| C · minimal | 183 | 1 | 10, 9, 9 | 9 | 10, 8, 8 | 8 |

Starting from C, a larger set needed a median gain of two points. B and A each gained one with the registered scorer. When a regression point requires an observed failure on the original and a pass on the submission, A gains two over C. We applied the registered pruning decision to the live instructions. The execution result makes adoption of those deletions elsewhere an open question. The frozen full text is available in the evidence archive. [Protocol](protocol.json) · [Individual scores and judge reasons](scores.json) · [Anonymous patches, bundles and test outcomes](grading.zip)

Eight submissions passed all eight hidden runtime groups. One domain session used its entire budget on 22 searches, 22 reads and three directory listings, producing no patch. The grader awarded a regression point to all eight patches. Of those, four submitted unit suites failed on their own fix, and a fifth passed on both versions. Running the three amended browser suites on both versions recovered no additional regression. One credited A test initially failed because it imported a new helper. Restoring just the original rename and remove actions while keeping the helper produced the intended assertion failure. The mutation and result are in the grading archive. Examples included constructing both inputs through a normalizer that had already made them identical, and asserting a bookmark order inconsistent with insertion. The shipped test supplies a literal, differently serialized key, checks the independent disk result and protects sibling accounts and exact paths. [Bookmark regression](../../src/filerBookmarks.test.ts)

The runtime probe passed 1/8 groups on the original implementation and 8/8 on an independent positive control. A mutant that matched paths across accounts failed only group 4. A mutant that folded path case and spaces failed only group 5. The delivered implementation passes all eight. [Executable probes](probe.mjs)

## What entered context

The harness injected the selected root once per session and included prior messages on subsequent requests. Two A sessions saw decision-table snippets through search. One A session opened the troubleshooting notes. All three B sessions opened both named domain documents. The three C sessions explicitly reread the root. Across the corpus, 36 of 40 Markdown files supplied no content through reads or search. The two public HTML pages and license were present in every tree and contributed zero reads or search snippets. No repository skill or Cursor rule existed. Cumulative participant input tokens, including cached prefix reuse, were 1,666,028 for A, 1,746,760 for B and 1,811,537 for C. Root size alone did not predict total usage. [Every document and its access counts](doc-access.tsv) · [Per-session tool use](access.json)

Nine fresh DeepSeek Flash sessions received the same task and file tools. All reached the 32-response cap. Each had an independent single-commit repository with the same non-Markdown tree digest. The harness exposed only listed checkout paths and logged the exact responses to read, search, list and edit operations. Replay checked all 288 model responses and tool results. The judge, DeepSeek V4 Pro, received shuffled patches and compiled production bookmark modules with neutral labels and no tools. Three earlier interrupted sessions used a snapshot containing a withdrawn HTML page and an old website script. They were excluded before examining candidate diffs or grades. Windows snapshot creation flattened an unrelated shell script’s executable bit in every condition.

This was one store-level task, three replicates per condition, with builds and tests run outside the participant sessions. The root in C was the experimental floor. Its individual sentences were never compared with an empty root. Release, native transport and multi-agent coordination work were outside the measured task.

## Inventory and repository changes

The starting checkout had 42 modified files and 233 deletions. The inventory records actual working-copy bytes and hashes alongside Git metadata so earlier edits can be distinguished from this audit. It covers 40 active tracked Markdown files, two published HTML pages, the license, four ignored local records and 13 machine configurations. Source spans group related claims into 30 code restatements, 60 mechanically checkable groups, 42 judgment groups and 42 groups of public, operator or historical material. The evidence column includes proposed checks as well as existing implementations. [File inventory](files.tsv) · [Claim inventory](claims.tsv) · [Original tracked text and website overlay](baseline-text.zip)

The live root shrank from 7,828 to 183 bytes. Across the 40 starting Markdown files the net reduction was 26,698 bytes. Four agent guides were removed, including the team process, engineering checklist, cross-module decision summary and recurring troubleshooting notes. Five mixed-use guides retain human-facing prerequisites, commands, wire-format pitfalls and real-service diagnostics. Public manuals, licensing, release provenance and historical measurements have independent readers.

| Former instruction | Executable mechanism |
| --- | --- |
| Register each external preference a second time for settings transfer and reset | Settings actions enumerate the exported key module. The round-trip regression exercises export, reset and import. [Settings actions](../../src/storePreferenceActions.ts) · [Regression](../../src/storeSettings.test.ts) |
| Follow declaration naming conventions | Biome checks PascalCase type declarations and the allowed forms for named functions in handwritten frontend code. The lint fixture includes a rejected type declaration. [Configuration](../../biome.json) |
| Route Codicons through the registry and use manual updates | Biome restricts imports. Mutation fixtures try both packages inside and outside the registry. [Lint configuration](../../biome.json) · [Lint regressions](../../scripts/lint.test.mjs) |
| Supply scope explanations and commit evidence | The existing PR checker rejects out-of-scope thresholds without an explanation, malformed prefixes and blank measurement evidence. [Checker](../../scripts/check-commits.mjs) · [Boundary tests](../../scripts/check-commits.test.mjs) |
| Preserve bookmark connection and path identity | All three actions use the existing connection parser. A store-level regression was observed failing on the original code and passing after the fix. [Store](../../src/filerBookmarks.ts) · [Regression](../../src/filerBookmarks.test.ts) |

Formatting, strict typing, generated IPC bindings, resource scheduling and per-commit typechecking already had executable owners. Some inventory entries still depend on external systems or operator judgment, including truthfulness of performance claims, branch ownership, real-server acceptance and release provenance. The inventory also identifies possible further checks, such as a structured upstream disposition ledger and branch-cleanup preflight.

The production frontend build passed on Windows. The full unit suite passed 2,159 tests across 242 files. The final targeted bookmark and command-history browser run passed 11 tests in headless Edge. Typecheck, formatting, lint and whitespace checks passed. Lint retained two warnings in generated bindings. The full unit run also exposed a stale CSS-token fixture. Its runtime property now matches the one emitted by the existing forward-service component.

## Offline verification

From the repository root, with its locked frontend dependencies installed, choose a fresh directory under `.tmp`. These commands reconstruct the nine input trees, replay participant access, then exercise the submitted tests on the original and submitted code. The Windows replay uses installed Edge by default.

```powershell
$python = 'G:\ds-torch\Scripts\python.exe'
& $python -B audit/agent-context/prepare.py --out .tmp/context-replay
& $python -B audit/agent-context/verify_trials.py --archive audit/agent-context/transcripts.zip --out .tmp/context-replay
pwsh -File audit/agent-context/check-regressions.ps1 -TrialDirectory .tmp/context-replay
```

The model-call entry points are separate from offline replay. The protocol was frozen before the scored runs with SHA-256 `9fb8a58275a38be0a57686551b6b789c251a29018888611c133f1a2ff7293e26`. [Participant harness](trials.py) · [Blind grading and score calculation](grade.py) · [Recorded transcripts](transcripts.zip)
