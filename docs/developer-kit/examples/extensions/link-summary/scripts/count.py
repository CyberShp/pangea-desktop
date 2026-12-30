"""Offline fixture. The input contract belongs to link-summary only."""
import json
import sys


def count(rows):
    if not isinstance(rows, list) or not rows:
        raise ValueError("expected a non-empty list")
    totals = {"UP": 0, "DOWN": 0, "UNKNOWN": 0}
    seen = set()
    for index, row in enumerate(rows):
        if not isinstance(row, dict) or not isinstance(row.get("port"), str):
            raise ValueError(f"port missing at row {index}")
        port = row["port"].strip()
        state = row.get("state")
        if not port or port in seen or not isinstance(state, str) or state not in totals:
            raise ValueError(f"invalid state or duplicate/empty port at row {index}")
        totals[state] += 1
        seen.add(port)
    return totals


if __name__ == "__main__":
    try:
        print(json.dumps(count(json.loads(sys.stdin.buffer.read().decode("utf-8-sig")))))
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(2)
