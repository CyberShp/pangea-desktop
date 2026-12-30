"""Offline fixture for the PANGEA combined coverage protocol. No platform access."""
import argparse
import json
import sys


def parse_args():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("action", choices=["combined"])
    for key in ("product", "version", "scope"):
        cli.add_argument("--" + key, required=True)
    cli.add_argument("--b-version", default="")
    cli.add_argument("--recursive", action=argparse.BooleanOptionalAction, default=True)
    cli.add_argument("--limit", type=int, default=100)
    cli.add_argument("--offset", type=int, default=0)
    return cli.parse_args()


def combined(args):
    # Replace the demo scenarios with a read-only query against a stable report.
    identity = dict(product=args.product, c_version=args.version, b_version=args.b_version)
    if args.limit <= 0 or args.offset < 0:
        return {"status": "error", "message": "invalid pagination"}
    if (args.product, args.version) != ("DEMO", "C01") or args.b_version not in ("", "B01"):
        return {"status": "error", "query_resolution": {"status": "not_found"},
                "message": "unknown demo version"}
    scope = args.scope.replace("\\", "/").strip("/")
    if scope == "src/empty":
        return {"status": "no_data", "message": "no measurements"}
    if scope not in ("src/queue", "src/single", "src/partial", "src/drift"):
        return {"status": "scope_not_found", "message": "unknown demo directory"}
    total = 101 if scope in ("src/queue", "src/drift") else 1
    start = args.offset
    if start >= total:
        return {"status": "error", "message": "offset outside report"}
    end = min(start + args.limit, total)
    more = end < total
    timestamp = "2026-01-01T00:00:00Z"
    if scope == "src/drift" and start:
        timestamp = "2026-01-02T00:00:00Z"
    snapshot = {"source": "summary", "coverage_timestamp": timestamp}
    uncovered = {"functions": [], "lines": [], "branches": []}
    unknown = []
    for index in range(start, end):
        group = {"source": "summary", "relative_path": f"{scope}/q{index:03}.c"}
        uncovered["functions"].append({**group, "uncovered_functions": [f"release_{index}"]})
        if index == 0:
            uncovered["lines"].append({**group, "uncovered_lines": [12]})
            uncovered["branches"].append({**group, "uncovered_branches": [
                {"line": 12, "block": 0, "branch": 1, "count": 0}]})
            unknown.append({**group, "indeterminate_branches": [
                {"line": 12, "block": 0, "branch": 2, "count": "-"}]})
    partial = scope == "src/partial"
    return {
        **identity, "status": "partial" if partial else "success",
        "query_resolution": {"status": "matched"},
        "scope": {"requested": scope, "recursive": args.recursive, "matched_dirs": [scope]},
        "snapshot": {"sources": [snapshot]},
        "summary": {"per_source": [{**snapshot, "metrics": ["function", "line", "branch"]}]},
        "pagination": {"offset": start, "total_files": total, "returned_files": end - start,
                       "has_more": more, "complete": not more,
                       "continue_with": {"offset": end, "limit": args.limit} if more else None},
        "uncovered": uncovered, "indeterminate": {"branches": unknown},
        "missing": ["auto"] if partial else [],
        "warnings": ["demo: auto data unavailable"] if partial else [],
    }


if __name__ == "__main__":
    result = combined(parse_args())
    sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
    sys.exit(1 if result["status"] == "error" else 0)
