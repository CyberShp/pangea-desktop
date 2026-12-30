"""Offline preflight for an ordinary Skill's final reply, without invoking CI."""
import argparse
import json
import math
from pathlib import Path
import re
import sys

IDS = ("build_id", "request_id", "job_id")
STATES = {"queued", "running", "succeeded", "failed", "cancelled"}


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def identifier(value):
    return (isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.+-]{1,120}", value)
            and not re.match(r"(sk-|token|password|secret|bearer)", value, re.I))


def digest(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value)


def unique_rows(rows, key, maximum):
    require(isinstance(rows, list) and 1 <= len(rows) <= maximum, "invalid list: " + key)
    seen = set()
    for row in rows:
        require(isinstance(row, dict) and identifier(row.get(key)), "invalid " + key)
        require(row[key] not in seen, "duplicate " + key)
        seen.add(row[key])
    return rows


def check_repositories(rows, checkout):
    for row in unique_rows(rows, "repo_id", 257 if checkout else 256):
        commit = row.get("commit")
        require(isinstance(commit, str) and re.fullmatch(r"[0-9a-f]{40}([0-9a-f]{24})?", commit),
                "invalid commit")
        if checkout and row["repo_id"].lower() == "manifest" and not row.get("branch"):
            continue
        branch = row.get("branch")
        require(isinstance(branch, str) and re.fullmatch(r"[^\s\x00-\x1f]{1,512}", branch),
                "invalid branch")


def check_fetch(request, reply):
    data = request["input"]
    for key in ("package_id", "artifact_ref", "package_sha256"):
        require(digest(data.get(key)) if key == "package_sha256" else identifier(data.get(key)),
                "invalid " + key)
        require(key not in reply or reply[key] == data[key], "mismatched " + key)
    offset = data.get("offset")
    require(type(offset) is int and offset >= 0, "invalid offset")
    require(isinstance(request.get("target"), str), "missing target")
    target = Path(request["target"])
    require(target.is_absolute() and not target.is_symlink() and target.is_file(), "invalid target")
    size = target.stat().st_size
    require("complete" in reply or "total_bytes" in reply, "missing completion evidence")
    if "bytes_written" in reply:
        require(type(reply["bytes_written"]) is int and reply["bytes_written"] == size,
                "bytes_written must equal cumulative length")
    total = reply.get("total_bytes")
    if "total_bytes" in reply:
        require(type(total) is int and 0 < size <= total, "invalid total_bytes")
    complete = reply.get("complete", size == total)
    require(type(complete) is bool and (total is None or complete == (size == total)),
            "inconsistent completion")
    require(size > 0 and size >= offset and (complete or size > offset), "no download progress")


def check(request, reply):
    require(isinstance(request, dict) and isinstance(reply, dict), "expected objects")
    action = request.get("action")
    data = request.get("input")
    require(action in ("start", "status", "cancel", "artifacts", "fetch")
            and isinstance(data, dict), "invalid action/input")
    require("error" not in reply, "adapter reported failure")
    for key in IDS[:2] if action == "start" else IDS:
        require(identifier(data.get(key)), "invalid " + key)
        require(key not in reply or reply[key] == data[key], "mismatched " + key)
    if action == "start":
        require(data.get("version") == 1 and type(data["version"]) is int, "invalid version")
        require("parameters" not in data and "build_variant" not in data, "unsupported start fields")
        check_repositories(data.get("repositories"), False)
        require(identifier(reply.get("job_id")) and reply.get("state") == "queued", "invalid start")
    elif action in ("status", "cancel"):
        states = STATES | {"stop"} if action == "cancel" else STATES
        require(isinstance(reply.get("state"), str) and reply["state"] in states, "invalid state")
        if "progress" in reply:
            p = reply["progress"]
            require(type(p) in (int, float) and 0 <= p <= 100 and math.isfinite(p), "invalid progress")
    elif action == "artifacts":
        check_repositories(reply.get("repositories"), True)
        for item in unique_rows(reply.get("artifacts"), "package_id", 64):
            require(identifier(item.get("artifact_ref")) and digest(item.get("package_sha256")),
                    "invalid artifact identity")
    else:
        check_fetch(request, reply)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("request", type=Path)
    parser.add_argument("reply", type=Path)
    args = parser.parse_args()
    try:
        require(args.reply.stat().st_size <= 256 * 1024, "reply exceeds 256 KiB")
        check(json.loads(args.request.read_text(encoding="utf-8-sig")),
              json.loads(args.reply.read_text(encoding="utf-8-sig")))
    except (OSError, ValueError, RecursionError) as exc:
        # Do not relay paths or malformed JSON fragments from the platform.
        reason = str(exc) if type(exc) is ValueError else "unreadable input or invalid JSON"
        print("FAIL: " + reason, file=sys.stderr)
        return 1
    print("PASS: local preflight only")
    return 0


if __name__ == "__main__":
    sys.exit(main())
