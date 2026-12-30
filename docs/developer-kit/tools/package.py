"""Create a reproducible kit ZIP from the reviewed Git index and prove it works in isolation."""
import argparse
import hashlib
from pathlib import Path
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
FOLDER = "PANGEA-Developer-Kit/"


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("output", type=Path)
    dest = ap.parse_args().output.resolve()
    if dest.is_relative_to(ROOT) or dest.exists():
        ap.error("Choose a new ZIP outside the kit")
    if git("diff", "--name-only", "--", ".") or git("ls-files", "--others", "--exclude-standard", "--", "."):
        ap.error("Review and stage the kit changes first")
    entries = git("ls-files", "--stage", "-z", "--", ".").split(b"\0")
    files = {}
    for record in filter(None, entries):
        info, name = record.decode().split("\t", 1)
        mode, sha, stage = info.split()
        if stage != "0" or mode not in {"100644", "100755"}:
            raise SystemExit("Unmerged file or unsupported type: " + name)
        files[name] = git("cat-file", "blob", sha)
    if "AGENTS.md" not in files or "SHA256SUMS" in files:
        raise SystemExit("Unexpected package contents")
    files["SHA256SUMS"] = "".join(hashlib.sha256(data).hexdigest() + "  " + name + "\n"
                                for name, data in sorted(files.items())).encode()
    with tempfile.TemporaryDirectory() as temp:
        work = Path(temp)
        target = work / "out.zip"
        with zipfile.ZipFile(target, "w") as z:
            for name, data in sorted(files.items()):
                info = zipfile.ZipInfo(FOLDER + name, (2026, 1, 1, 0, 0, 0))
                info.create_system = 3
                info.external_attr = 0o100644 << 16
                z.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
        with zipfile.ZipFile(target) as z:
            if z.testzip() is not None:
                raise SystemExit("Invalid archive")
            z.extractall(work)
        folder = work / FOLDER
        subprocess.run([sys.executable, "-I", "-B", str(folder / "tests/run.py"), "--verify-archive"],
                       cwd=work, check=True)
        with dest.open("xb") as f:
            f.write(target.read_bytes())
        print(len(files), "entries", hashlib.sha256(dest.read_bytes()).hexdigest())


if __name__ == "__main__":
    main()
