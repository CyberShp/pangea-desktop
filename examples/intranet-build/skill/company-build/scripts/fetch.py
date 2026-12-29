"""Fetch a real ZIP from the offline simulator. No network or deployment."""
import errno
import json
import os
from pathlib import Path
import stat
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from backend import IDENTITY, MAX_BYTES, Rejected, check, dispatch, state_dir


def fetch(root, target, data):
    keys = (*IDENTITY, "package_id", "package_sha256", "artifact_ref")
    check(isinstance(data, dict) and set(data) == {*keys, "offset"})
    offset = data["offset"]
    check(type(offset) is int and offset >= 0)
    # Re-read by stable job identity, never trust the request as a source path.
    job = {key: data[key] for key in IDENTITY}
    item, = dispatch(root, "artifacts", job)["artifacts"]
    check(all(item[key] == data[key] for key in item), "ARTIFACT_CHANGED")
    source = root / item["artifact_ref"]
    check(target.is_absolute() and target.suffix == ".part" and target.is_file() and
          target.resolve(strict=True) == target, "INVALID_FETCH_TARGET")
    before = target.lstat()
    check(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and
          before.st_size == offset, "INVALID_FETCH_TARGET")
    with source.open("rb") as src, target.open("r+b") as dst:
        current = os.fstat(dst.fileno())
        check(os.path.samestat(current, before) and current.st_nlink == 1 and
              current.st_size == offset, "INVALID_FETCH_TARGET")
        total = os.fstat(src.fileno()).st_size
        check(offset <= total and total > 0, "ARTIFACT_CHANGED")
        src.seek(offset)
        dst.seek(offset)
        # Bound a transfer to 8 MiB. A production remote must verify its
        # version and Content-Range before appending at a nonzero offset.
        end = min(total, offset + 8 * 1024 * 1024)
        while dst.tell() < end:
            chunk = src.read(min(end - dst.tell(), 128 * 1024))
            check(chunk, "ARTIFACT_CHANGED")
            dst.write(chunk)
        dst.flush()
        os.fsync(dst.fileno())
    return dict(**job, **item, bytes_written=end, total_bytes=total, complete=end == total)


if __name__ == "__main__":
    try:
        raw = sys.stdin.buffer.read(MAX_BYTES + 1)
        check(len(raw) <= MAX_BYTES)
        receipt = fetch(state_dir(), Path(os.environ.get("PANGEA_FETCH_TARGET", "")),
                        json.loads(raw.decode("utf-8")))
    except Rejected as exc:
        sys.exit(str(exc))
    except OSError as exc:
        sys.exit("ENOSPC" if exc.errno == errno.ENOSPC else "FETCH_FAILED")
    except Exception:
        sys.exit("FETCH_FAILED")
    print(json.dumps(receipt, allow_nan=False))
