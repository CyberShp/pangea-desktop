"""Protocol round trips in isolated child processes. No network or profile changes."""
import base64
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

KIT = Path(__file__).resolve().parents[1]
LINK = KIT / "examples/extensions/link-summary"
MCP = KIT / "templates/extensions/mcp_stdio.py"
CHECK = KIT / "templates/ops/inspect_release.py"


def invoke(script, *args, payload=b""):
    with tempfile.TemporaryDirectory() as work:
        return subprocess.run([sys.executable, "-I", "-B", str(script), *map(str, args)], input=payload,
                              capture_output=True, timeout=15, cwd=work)


class Extensions(unittest.TestCase):
    def test_link_summary(self):
        result = invoke(LINK / "scripts/count.py", payload=(LINK / "sample.json").read_bytes())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"UP": 1, "DOWN": 1, "UNKNOWN": 1})

    def test_link_summary_negative(self):
        row = {"port": "P0", "state": "UP"}
        for data in ([row, row], [{"port": "P1", "state": "?"}], [], None):
            result = invoke(LINK / "scripts/count.py", payload=json.dumps(data).encode())
            self.assertEqual(result.returncode, 2)
            self.assertEqual(result.stdout, b"")

    def test_stdio(self):
        result = invoke(MCP, payload=(KIT / "examples/extensions/requests.jsonl").read_bytes())
        self.assertEqual(result.returncode, 0, result.stderr)
        frames = list(map(json.loads, result.stdout.splitlines()))
        self.assertEqual([f["id"] for f in frames], [1, 2, 3, 4])
        self.assertEqual(frames[0]["result"]["protocolVersion"], "2025-06-18")
        self.assertEqual(frames[1]["result"]["tools"][0]["name"], "read_ticket")
        self.assertTrue(frames[2]["result"]["structuredContent"]["found"])
        self.assertFalse(frames[3]["result"]["structuredContent"]["found"])

    def test_stdio_bad_messages(self):
        payload = b'bad\n{"jsonrpc":"2.0","method":"tools/call","params":{},"id":5}\n'
        result = invoke(MCP, payload=payload)
        self.assertEqual([json.loads(f)["error"]["code"] for f in result.stdout.splitlines()], [-32700, -32602])


class InstalledLayout(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.stable = Path(temp.name) / "stable"
        self.folder = self.stable / "5.0.9"
        self.folder.mkdir(parents=True)
        self.index = self.stable / "installed-latest.json"
        self.index.write_bytes((KIT / "examples/ops/installed-latest.json").read_bytes())
        self.exe = self.folder / "PANGEA-Desktop-Setup-5.0.9-x64.exe"
        payload = b"synthetic test text, never execute"
        self.exe.write_bytes(payload)
        self.data = dict(schema_version=1, product="PANGEA Desktop", channel="stable",
                         platform="win32", arch="x64", profile="installed", version="5.0.9",
                         package=dict(name=self.exe.name, size=len(payload),
                                      sha256=hashlib.sha256(payload).hexdigest()))
        self.manifest = self.folder / "release.json"
        self.manifest.write_text(json.dumps(self.data), encoding="utf-8")
        self.sig = self.folder / "release.json.sig"
        self.sig.write_bytes(base64.b64encode(bytes(64)) + b"\n")

    def test_layout_only(self):
        result = invoke(CHECK, self.stable, "--current", "5.0.8")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(json.loads(result.stdout)["signature_verified"])

    def test_version(self):
        self.assertIn(b"not newer", invoke(CHECK, self.stable, "--current", "5.0.9").stderr)
        for version in ("65536.0.1", "../demo", "05.0.9", "5.0.8"):
            self.index.write_text(json.dumps({"version": version}), encoding="utf-8")
            self.assertEqual(invoke(CHECK, self.stable).returncode, 2)

    def test_corrupt_installer(self):
        self.exe.write_bytes(b"X" * self.exe.stat().st_size)
        self.assertIn(b"sha256 mismatch", invoke(CHECK, self.stable).stderr)
        self.exe.write_bytes(b"x")
        self.assertIn(b"size mismatch", invoke(CHECK, self.stable).stderr)

    def test_incomplete_delivery(self):
        self.sig.unlink()
        self.assertEqual(invoke(CHECK, self.stable).returncode, 2)
        self.sig.write_bytes(b"invalid")
        self.assertIn(b"invalid signature", invoke(CHECK, self.stable).stderr)


if __name__ == "__main__":
    unittest.main()
