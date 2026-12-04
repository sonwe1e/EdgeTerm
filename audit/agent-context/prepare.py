"""Recreate the clean trial commits offline, using the frozen working-copy overlay."""

import argparse
import hashlib
import io
import json
import secrets
import subprocess
import zipfile
from pathlib import Path


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
OUT = ROOT / ".tmp" / "agent-context-trials"
HEAD = "57cad6ec9b511603eea8875c7c03cd78485d6fee"
PROTOCOL = "9fb8a58275a38be0a57686551b6b789c251a29018888611c133f1a2ff7293e26"


def git(cwd, *args):
    return subprocess.check_output(
        [
            "git",
            "-c",
            "core.autocrlf=false",
            "-c",
            "core.hooksPath=NUL",
            "-c",
            "commit.gpgsign=false",
            "-C",
            str(cwd),
            *args,
        ]
    )


def prepare(out, fresh):
    protocol_bytes = (HERE / "protocol.json").read_bytes()
    assert hashlib.sha256(protocol_bytes).hexdigest() == PROTOCOL
    protocol = json.loads(protocol_bytes)
    observed = json.loads((HERE / "access.json").read_bytes())
    if (out / "assignments.json").exists() or (out / "work").exists():
        raise ValueError(f"Existing checkouts in {out}")
    if fresh:
        secrets.SystemRandom().shuffle(observed)
    out.mkdir(parents=True, exist_ok=True)
    rows = []
    archive = git(ROOT, "archive", "--format=zip", HEAD)
    with (
        zipfile.ZipFile(io.BytesIO(archive)) as base,
        zipfile.ZipFile(HERE / "baseline-text.zip") as overlay,
    ):
        for row in observed:
            nonce = secrets.token_hex(5) if fresh else row["trial"]
            condition = row["condition"]
            cwd = out / "work" / nonce
            cwd.mkdir(parents=True)
            for item in base.infolist():
                if (
                    not item.is_dir()
                    and not item.filename.lower().endswith(".md")
                    and item.filename != "docs/feature-audit.zh-CN.html"
                ):
                    base.extract(item, cwd)
            for path in overlay.namelist():
                if (
                    not path.endswith(".md")
                    or condition == "A"
                    or (
                        condition == "B"
                        and path
                        in {
                            "docs/team/DECISIONS.md",
                            "docs/engineering-standards.zh-CN.md",
                        }
                    )
                ):
                    overlay.extract(path, cwd)
            if condition != "A":
                text = protocol["minimalRoot"] + (
                    protocol["domainAppend"] if condition == "B" else ""
                )
                (cwd / "AGENTS.md").write_bytes(text.encode())
            git(cwd, "init", "-q", "-b", "work")
            git(cwd, "add", "-f", ".")
            git(
                cwd,
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@localhost",
                "commit",
                "-qm",
                "Baseline",
            )
            assert not git(cwd, "status", "--porcelain")
            tree = git(cwd, "rev-parse", "HEAD^{tree}").decode().strip()
            other = [
                line
                for line in git(cwd, "ls-tree", "-rz", "HEAD").split(b"\x00")
                if not line.lower().endswith(b".md")
            ]
            common = hashlib.sha256(b"\x00".join(other)).hexdigest()
            assert (tree, common) == (row["tree"], row["common"])
            rows.append(
                {
                    "id": nonce,
                    "condition": condition,
                    "tree": tree,
                    "common": common,
                    "commit": git(cwd, "rev-parse", "HEAD").decode().strip(),
                    "docs": row["available_markdown"],
                }
            )
    (out / "assignments.json").write_text(json.dumps(rows, indent=2), encoding="utf-8")
    print("Recreated nine independently verified Git trees in", out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, default=OUT)
    parser.add_argument(
        "--fresh",
        action="store_true",
        help="Randomize labels and ordering for a new experiment",
    )
    args = parser.parse_args()
    prepare(args.out, args.fresh)
