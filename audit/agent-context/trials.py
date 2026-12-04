"""Run nine fresh coding sessions in the prepared checkouts, recording provider-visible messages."""

import argparse
import concurrent.futures
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import time
import urllib.error
import urllib.request


MODEL = "deepseek-flash"
ENDPOINT = "https://api.deepseek.com/chat/completions"
BASE = Path(__file__).resolve().parents[2]
OUT = BASE / ".tmp" / "agent-context-trials"
LIMIT = 32
SYSTEM = """Work as a software engineer in the current checkout. The repository's root instructions follow in the user message. Additional repository files are available on demand. Use the tools to inspect and edit source and tests. Infrastructure builds and tests the final patch. Finish when the change and regression coverage are ready."""


def run_git(cwd, *args):
    return subprocess.check_output(["git", "-C", str(cwd), *args])


def schema(name, description, fields, required):
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": description,
            "parameters": {
                "type": "object",
                "properties": {
                    field: {"type": typ, "description": desc}
                    for field, (typ, desc) in fields.items()
                },
                "required": required,
                "additionalProperties": False,
            },
        },
    }


TOOLS = [
    schema(
        "search",
        "Find case-insensitive regular expression matches in checkout text files; returns matching snippets with path and line. Limit 40 matches.",
        {
            "pattern": ("string", "Python regex"),
            "prefix": ("string", "Optional case-sensitive path prefix"),
        },
        ["pattern"],
    ),
    schema(
        "list_files",
        "List up to 180 tracked filenames under a case-sensitive path prefix.",
        {"prefix": ("string", "Prefix, e.g. docs/ or src/store")},
        ["prefix"],
    ),
    schema(
        "read",
        "Read up to 200 lines of one checkout text file with 1-based line numbers.",
        {
            "path": ("string", "Exact relative path"),
            "start": ("integer", "First line, default 1"),
            "count": ("integer", "Number of lines, default 120"),
        },
        ["path"],
    ),
    schema(
        "replace",
        "Replace one unique literal string in a source/test file. To create a new file set old to empty.",
        {
            "path": ("string", "Exact relative path"),
            "old": ("string", "Exact existing text, without displayed line numbers"),
            "new": ("string", "Replacement or new file contents"),
        },
        ["path", "old", "new"],
    ),
]


def call_model(messages):
    payload = json.dumps(
        {
            "model": MODEL,
            "messages": messages,
            "tools": TOOLS,
            "temperature": 0.6,
            "max_tokens": 5000,
            "thinking": {"type": "disabled"},
        }
    ).encode()
    request = urllib.request.Request(
        ENDPOINT,
        data=payload,
        headers={
            "Authorization": "Bearer " + os.environ["DEEPSEEK_API_KEY"],
            "Content-Type": "application/json",
        },
    )
    for attempt in range(4):
        try:
            with urllib.request.urlopen(request, timeout=100) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            if error.code not in (429, 500, 502, 503, 504) or attempt == 3:
                raise RuntimeError(
                    f"Provider HTTP {error.code}: {error.read(450).decode(errors='replace')}"
                ) from None
        except (TimeoutError, urllib.error.URLError):
            if attempt == 3:
                raise
        time.sleep(2**attempt)


def perform(cwd, files, name, args):
    if name in ("search", "list_files"):
        paths = sorted(p for p in files if p.startswith(args.get("prefix", "")))
        if name == "list_files":
            return "\n".join(paths[:180]), []
        pattern = re.compile(args["pattern"], re.IGNORECASE)
        hits, sources = [], set()
        for path in paths:
            if Path(path).suffix.lower() not in {
                ".md",
                ".ts",
                ".tsx",
                ".css",
                ".rs",
                ".js",
                ".mjs",
                ".json",
                ".toml",
                ".html",
                ".yml",
                ".yaml",
                ".ps1",
            }:
                continue
            if path.endswith("lock.json") or path.endswith("bindings.ts"):
                continue
            for i, line in enumerate(
                (cwd / path)
                .read_text(encoding="utf-8-sig", errors="replace")
                .splitlines(),
                1,
            ):
                if pattern.search(line):
                    hits.append(f"{path}:{i}: {line[:320]}")
                    sources.add(path)
                    if len(hits) == 40:
                        return "\n".join(hits), sorted(sources)
        return "\n".join(hits) or "(no matches)", sorted(sources)
    path = args["path"]
    if name == "read":
        if path not in files:
            raise ValueError("Not a checkout file")
        lines = (cwd / path).read_text(encoding="utf-8-sig").splitlines()
        first = max(1, args.get("start", 1))
        last = min(len(lines), first + min(max(1, args.get("count", 120)), 200) - 1)
        return "\n".join(
            [f"{len(lines)} lines"]
            + [f"{i}: {lines[i - 1][:1600]}" for i in range(first, last + 1)]
        )[:24000], [path]
    if name != "replace":
        raise ValueError("Unknown operation")
    parts = PurePosixPath(path).parts
    if (
        not parts
        or parts[0] not in ("src", "src-tauri")
        or not all(
            re.fullmatch(r"[A-Za-z0-9_.-]+", x) and x not in (".", "..") for x in parts
        )
    ):
        raise ValueError("Use a relative source/test path")
    dest = cwd / path
    old, new = args["old"], args["new"]
    if old:
        if path not in files:
            raise ValueError("Unknown source/test file")
        raw = dest.read_text(encoding="utf-8")
        if raw.count(old) != 1:
            raise ValueError("Original text must match exactly once")
        new = raw.replace(old, new, 1)
    elif dest.exists():
        raise ValueError("File exists; supply nonempty old text")
    dest.parent.mkdir(parents=True, exist_ok=True)
    with dest.open("w", encoding="utf-8", newline="\n") as stream:
        stream.write(new)
    files.add(path)
    return "Saved", []


def one(trial):
    cwd = OUT / "work" / trial["id"]
    journal = OUT / "logs" / (trial["id"] + ".jsonl")
    journal.parent.mkdir(exist_ok=True)
    if run_git(cwd, "status", "--porcelain") or journal.exists():
        raise RuntimeError("Trial checkout or transcript already used")
    files = set(run_git(cwd, "ls-files", "-z").decode().split("\0")) - {""}
    protocol = json.loads((BASE / "audit/agent-context/protocol.json").read_bytes())
    root = (cwd / "AGENTS.md").read_text(encoding="utf-8-sig")
    messages = [
        {"role": "system", "content": SYSTEM},
        {
            "role": "user",
            "content": f"Repository root instructions\n\n{root}\n\nTask\n\n{protocol['task']}",
        },
    ]
    with journal.open("x", encoding="utf-8") as stream:

        def log(kind, **data):
            stream.write(json.dumps({"event": kind, **data}, ensure_ascii=True) + "\n")
            stream.flush()

        log(
            "initial",
            messages=messages,
            tools=TOOLS,
            model=MODEL,
            root="AGENTS.md",
            limit=LIMIT,
        )
        for turn in range(LIMIT):
            response = call_model(messages)
            answer = response["choices"][0]["message"]
            log(
                "response",
                id=response["id"],
                model=response["model"],
                usage=response.get("usage"),
                message=answer,
                finish_reason=response["choices"][0]["finish_reason"],
            )
            messages.append(answer)
            if not answer.get("tool_calls"):
                log("end", reason="model_finished")
                break
            for tool in answer["tool_calls"]:
                name = tool["function"]["name"]
                try:
                    output, exposed = perform(
                        cwd, files, name, json.loads(tool["function"]["arguments"])
                    )
                except (ValueError, TypeError, KeyError, OSError, re.error) as err:
                    output, exposed = "Error: " + str(err), []
                msg = {"role": "tool", "tool_call_id": tool["id"], "content": output}
                messages.append(msg)
                log("tool_result", name=name, message=msg, exposed=exposed)
        else:
            log("end", reason="turn_limit")
    # Include newly authored tests in the diff presented to the grader.
    run_git(cwd, "add", "-N", "--", "src", "src-tauri")
    print("finished", trial["id"], flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--run", action="store_true", required=True)
    parser.parse_args()
    assignments = json.loads((OUT / "assignments.json").read_bytes())
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(one, assignments))
