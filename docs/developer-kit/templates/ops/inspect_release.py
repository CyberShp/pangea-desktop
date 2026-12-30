"""Offline consistency check of a staged Setup tree. Does not verify trust or install."""
import argparse
import base64
import hashlib
import json
import re
import sys
from pathlib import Path


def require(ok, message):
    if not ok:
        raise ValueError(message)


def read_small(source):
    require(source.is_file() and not source.is_symlink(), f"missing regular file {source.name}")
    with source.open("rb") as stream:
        payload = stream.read(65537)
    require(0 < len(payload) <= 65536, f"invalid metadata size {source.name}")
    return payload


def read_doc(file):
    value = json.loads(read_small(file).decode("utf-8"))
    require(isinstance(value, dict), "expected JSON object")
    return value


def version_parts(text):
    require(isinstance(text, str) and re.fullmatch(r"(0|[1-9][0-9]{0,4})(?:\.(0|[1-9][0-9]{0,4})){2}", text),
            "invalid version")
    parts = tuple(int(n) for n in text.split("."))
    require(max(parts) <= 65535, "version component too large")
    return parts


def inspect(root, current=None):
    index = read_doc(root / "installed-latest.json")
    version = index.get("version")
    parts = version_parts(version)
    if current is not None:
        require(parts > version_parts(current), "not newer than current")
    folder = root / version
    require(folder.is_dir() and not folder.is_symlink(), "missing version directory")
    data = read_doc(folder / "release.json")
    expected = dict(schema_version=1, product="PANGEA Desktop", channel="stable",
                    platform="win32", arch="x64", profile="installed", version=version)
    for key, value in expected.items():
        require(type(data.get(key)) is type(value) and data[key] == value, f"release field mismatch: {key}")
    packet = data.get("package")
    expected_name = f"PANGEA-Desktop-Setup-{version}-x64.exe"
    require(isinstance(packet, dict) and packet.get("name") == expected_name, "unexpected installer name")
    size = packet.get("size")
    require(type(size) is int and 0 < size <= 2147483647, "invalid size")
    proof = read_small(folder / "release.json.sig")
    require(re.fullmatch(rb"[A-Za-z0-9+/]{86}==(?:\r?\n)?", proof)
            and len(base64.b64decode(proof.rstrip(), validate=True)) == 64, "invalid signature encoding")
    exe = folder / expected_name
    require(exe.is_file() and not exe.is_symlink() and exe.stat().st_size == size, "size mismatch")
    digest = hashlib.sha256()
    with exe.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    require(digest.hexdigest() == packet.get("sha256"), "sha256 mismatch")
    return {"version": version, "size": size, "sha256": digest.hexdigest(),
            "layout": "consistent", "signature_verified": False, "installed": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stable", type=Path)
    parser.add_argument("--current")
    args = parser.parse_args()
    try:
        print(json.dumps(inspect(args.stable, args.current)))
    except (ValueError, OSError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(2)
