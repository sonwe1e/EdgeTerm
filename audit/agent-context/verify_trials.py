"""Replay each participant-visible tool result and check every edited file against the checkout."""

import argparse
import collections
import hashlib
import io
import json
from pathlib import Path
import re
import tempfile
import zipfile

from trials import BASE, LIMIT, MODEL, OUT, SYSTEM, TOOLS, perform, run_git


def audited_run(cwd, trial, transcript, home, protocol, compare_worktree):
    events = [json.loads(line) for line in transcript.splitlines()]
    archive = run_git(cwd, "archive", "--format=zip", "HEAD")
    with zipfile.ZipFile(io.BytesIO(archive)) as stream:
        stream.extractall(home)
    # The index can contain intent-to-add paths from a participant. Only the root commit is input.
    files = set(
        run_git(cwd, "ls-tree", "-rz", "--name-only", "HEAD").decode().split("\0")
    ) - {""}
    root = (home / "AGENTS.md").read_text(encoding="utf-8-sig")
    task = protocol["task"]
    first = events.pop(0)
    assert first == {
        "event": "initial",
        "messages": [
            {"role": "system", "content": SYSTEM},
            {
                "role": "user",
                "content": f"Repository root instructions\n\n{root}\n\nTask\n\n{task}",
            },
        ],
        "tools": TOOLS,
        "model": MODEL,
        "root": "AGENTS.md",
        "limit": LIMIT,
    }
    statistics = collections.Counter()
    requested = collections.deque()
    exposures = collections.defaultdict(set)
    edits = set()
    calls = 0
    inputs = 0
    outputs = 0
    for event in events[:-1]:
        if event["event"] == "response":
            assert not requested, "Missing tool result"
            assert event["model"] == MODEL, event["model"]
            calls += 1
            inputs += event["usage"]["prompt_tokens"]
            outputs += event["usage"]["completion_tokens"]
            requested.extend(event["message"].get("tool_calls") or [])
            continue
        assert event["event"] == "tool_result"
        tool = requested.popleft()
        name = tool["function"]["name"]
        args = json.loads(tool["function"]["arguments"])
        assert tool["id"] == event["message"]["tool_call_id"] and name == event["name"]
        try:
            output, exposed = perform(home, files, name, args)
        except (ValueError, TypeError, KeyError, OSError, re.error) as error:
            output, exposed = "Error: " + str(error), []
        assert event["message"]["content"] == output and event["exposed"] == exposed, (
            name,
            args,
        )
        statistics[name] += 1
        if name in ("read", "search"):
            for path in exposed:
                exposures[path].add(name)
        if name == "replace" and output == "Saved":
            edits.add(args["path"])
    assert not requested
    assert events[-1]["event"] == "end" and calls <= LIMIT
    if compare_worktree:
        for path in edits:
            assert (home / path).read_bytes() == (cwd / path).read_bytes(), path
    final_hashes = {
        path: hashlib.sha256((home / path).read_bytes()).hexdigest()
        for path in sorted(edits)
    }
    return {
        "trial": trial["id"],
        "condition": trial["condition"],
        "tree": trial["tree"],
        "common": trial["common"],
        "root_utf8_bytes": len(root.encode()),
        "explicitly_read": [p for p in sorted(exposures) if "read" in exposures[p]],
        "search_snippets": [p for p in sorted(exposures) if "search" in exposures[p]],
        "available_markdown": trial["docs"],
        "turns": calls,
        "calls": dict(statistics),
        "prompt_tokens_including_cache": inputs,
        "output_tokens": outputs,
        "finished": events[-1]["reason"],
        "edited": sorted(edits),
        "final_sha256": final_hashes,
        "transcript_sha256": hashlib.sha256(transcript).hexdigest(),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--archive",
        type=Path,
        help="Read the durable transcript ZIP instead of local JSONL",
    )
    parser.add_argument("--write", action="store_true", help="Write the access report")
    parser.add_argument(
        "--out", type=Path, default=OUT, help="Directory of recreated trial trees"
    )
    args = parser.parse_args()
    assignments = json.loads((args.out / "assignments.json").read_bytes())
    protocol = json.loads((BASE / "audit/agent-context/protocol.json").read_bytes())
    report = []
    for trial in assignments:
        name = trial["id"] + ".jsonl"
        if args.archive:
            with zipfile.ZipFile(args.archive) as src:
                transcript = src.read(name)
        else:
            transcript = (args.out / "logs" / name).read_bytes()
        with tempfile.TemporaryDirectory(dir=args.out) as temp:
            report.append(
                audited_run(
                    args.out / "work" / trial["id"],
                    trial,
                    transcript,
                    Path(temp),
                    protocol,
                    not args.archive,
                )
            )
    assert collections.Counter(t["condition"] for t in assignments) == {
        "A": 3,
        "B": 3,
        "C": 3,
    }
    assert len({t["common"] for t in assignments}) == 1
    result = BASE / "audit/agent-context/access.json"
    all_docs = {"docs/index.html", "docs/tutorial.html", "LICENSE"}
    for case in report:
        all_docs.update(case["available_markdown"])
    coverage = [
        "path\tavailable_trials\timplicit_root_trials\texplicit_read_trials\tsearch_snippet_trials"
    ]
    for path in sorted(all_docs):
        counts = [
            sum(
                not path.endswith(".md") or path in case["available_markdown"]
                for case in report
            ),
            len(report) if path == "AGENTS.md" else 0,
            sum(path in case["explicitly_read"] for case in report),
            sum(path in case["search_snippets"] for case in report),
        ]
        coverage.append("\t".join([path, *map(str, counts)]))
    coverage_text = "\n".join(coverage) + "\n"
    matrix = result.with_name("doc-access.tsv")
    if args.write:
        result.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        matrix.write_text(coverage_text, encoding="utf-8")
    else:
        assert json.loads(result.read_bytes()) == report
        assert matrix.read_text(encoding="utf-8") == coverage_text
    print(
        "Replayed",
        sum(t["turns"] for t in report),
        "model responses and every tool result across nine independent clean commits.",
    )


if __name__ == "__main__":
    main()
