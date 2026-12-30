"""Read only a named offline demo artifact. No build SDK, job database or network."""
import errno
import json
import os
from pathlib import Path
import re
import stat
import sys


def fetch(data):
    config = Path(__file__).resolve().parents[1] / "platform.json"
    root = Path(json.loads(config.read_text(encoding="utf-8"))["artifact_directory"])
    if not root.is_absolute() or not root.is_dir() or root.resolve() != root:
        sys.exit("ADAPTER_NOT_CONFIGURED")
    job = data["job_id"]
    if (not re.fullmatch(r"demo-[0-9a-f]{32}", job) or data["package_id"] != "package-" + job
            or data["artifact_ref"] != job + ".zip"):
        sys.exit("ARTIFACT_CHANGED")
    source = root / (job + ".zip")
    target = Path(os.environ["PANGEA_FETCH_TARGET"])
    offset = data["offset"]
    if type(offset) is not int or offset < 0 or not target.is_absolute() or target.suffix != ".part":
        sys.exit("INVALID_FETCH_TARGET")
    if not source.exists():
        sys.exit("ARTIFACT_EXPIRED")
    if not source.is_file() or source.resolve() != source:
        sys.exit("ARTIFACT_CHANGED")
    before = target.lstat()
    if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size != offset
            or target.resolve() != target):
        sys.exit("INVALID_FETCH_TARGET")
    with source.open("rb") as src, target.open("r+b") as dst:
        opened = os.fstat(dst.fileno())
        if not os.path.samestat(opened, before) or opened.st_nlink != 1 or opened.st_size != offset:
            sys.exit("INVALID_FETCH_TARGET")
        total = os.fstat(src.fileno()).st_size
        if offset >= total:
            sys.exit("ARTIFACT_CHANGED")
        src.seek(offset)
        dst.seek(offset)
        chunk = src.read(min(8 * 1024 * 1024, total - offset))
        if not chunk:
            sys.exit("ARTIFACT_CHANGED")
        dst.write(chunk)
        dst.flush()
        os.fsync(dst.fileno())
        end = dst.tell()
    return {"bytes_written": end, "total_bytes": total, "complete": end == total}


if __name__ == "__main__":
    try:
        print(json.dumps(fetch(json.load(sys.stdin))))
    except OSError as error:
        sys.exit("ENOSPC" if error.errno == errno.ENOSPC else "FETCH_FAILED")
    except (KeyError, TypeError, ValueError):
        sys.exit("FETCH_FAILED")
