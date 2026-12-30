"""Run all standard-library checks, including the original offline CI demo suite."""
import argparse
import hashlib
import importlib.util
from pathlib import Path
import sys
import unittest

KIT = Path(__file__).resolve().parents[1]


def digest_check():
    manifest = KIT / "SHA256SUMS"
    if not manifest.is_file():
        raise SystemExit("SHA256SUMS is available in the packaged ZIP only")
    actual = {p.relative_to(KIT).as_posix():p for p in KIT.rglob("*")
              if p.is_file() and p != manifest and "__pycache__" not in p.parts and p.name != ".DS_Store"}
    names = set()
    for line in manifest.read_text(encoding="utf-8").splitlines():
        digest, name = line.split("  ", 1)
        if name in names or name not in actual or actual[name].is_symlink():
            raise SystemExit("Unexpected or missing entry: " + name)
        if hashlib.sha256(actual[name].read_bytes()).hexdigest() != digest:
            raise SystemExit("Changed bytes: " + name)
        names.add(name)
    if names != actual.keys():
        raise SystemExit("Unexpected files: " + repr(set(actual) - names))
    print(f"Verified {len(names)} kit files against SHA256SUMS", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify-archive", action="store_true")
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args()
    if args.verify_archive:
        digest_check()
    sources = sorted((KIT / "tests").glob("test_*.py"))
    sources.append(KIT / "examples/intranet-build/tests/test_build.py")
    suite = unittest.TestSuite()
    for path in sources:
        spec = importlib.util.spec_from_file_location(path.stem, path)
        module = importlib.util.module_from_spec(spec)
        sys.modules[path.stem] = module
        spec.loader.exec_module(module)
        loaded = unittest.defaultTestLoader.loadTestsFromModule(module)
        if not loaded.countTestCases():
            raise SystemExit("No tests in " + str(path))
        print(f"{path.relative_to(KIT)}: {loaded.countTestCases()}", flush=True)
        suite.addTests(loaded)
    result = unittest.TextTestRunner(verbosity=2 if args.verbose else 1).run(suite)
    return 0 if result.wasSuccessful() and not result.skipped else 1


if __name__ == "__main__":
    sys.exit(main())
