"""Offline regression tests for the ordinary-Agent preflight, Python 3.10+."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
BUILD = ROOT / "templates" / "build"
CHECK = BUILD / "agent-ci" / "scripts" / "check_receipt.py"
EXAMPLES = ROOT / "examples" / "intranet-build"


def read(file):
    return json.loads(file.read_text(encoding="utf-8"))


class BuildAdapterTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="build-offline-")
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name).resolve()
        self.start = read(BUILD / "agent-start.json")
        self.reply = read(BUILD / "agent-start-reply.json")
        self.ids = {k: self.reply[k] for k in ("build_id", "request_id", "job_id")}

    def run_case(self, request, reply, ok=True):
        for name, item in (("in.json", request), ("out.json", reply)):
            (self.work / name).write_text(json.dumps(item), encoding="utf-8")
        proc = subprocess.run([sys.executable, "-I", "-B", str(CHECK), "in.json", "out.json"],
                              cwd=self.work, capture_output=True, text=True, timeout=15)
        self.assertEqual(proc.returncode, 0 if ok else 1, proc.stderr)
        self.assertIn("PASS:" if ok else "FAIL:", proc.stdout if ok else proc.stderr)
        self.assertNotIn("Traceback", proc.stderr)

    def test_positive_start_and_minimal_reply(self):
        self.run_case(self.start, self.reply)
        self.run_case(self.start, {"job_id": "job-9001", "state": "queued"})

    def test_start_mismatch_rejected(self):
        for changes in ({"state": "running"}, {"build_id": "wrong"}, {"request_id": "wrong"},
                        {"job_id": ""}, {"error": "BUILD_AGENT_FAILED"}):
            with self.subTest(changes=changes):
                self.run_case(self.start, self.reply | changes, False)

    def test_start_wrong_inputs(self):
        for changes in ({"parameters": {}}, {"version": True}, {"repositories": []},
                        {"repositories": self.start["input"]["repositories"] * 2}):
            self.run_case({"action": "start", "input": self.start["input"] | changes},
                          self.reply, False)

    def test_status_and_cancellation(self):
        status = {"action": "status", "input": self.ids}
        self.run_case(status, {"state": "failed"})
        self.run_case(status, {"state": "running", "progress": 0})
        self.run_case(status, {"state": "running", "progress": False}, False)
        self.run_case(status, {"state": "running", "progress": 101}, False)
        self.run_case(status, {"state": "succeeded", "job_id": "other"}, False)
        self.run_case(status, {"state": "stop"}, False)
        self.run_case(status | {"action": "cancel"}, {"state": "stop"})
        self.run_case(status | {"action": "cancel"}, {"state": "cancelled"})

    def test_artifacts_identity(self):
        request = {"action": "artifacts", "input": self.ids}
        item = {"package_id": "pkg-1", "package_sha256": "a"*64, "artifact_ref": "ref-1"}
        reply = {"repositories": self.start["input"]["repositories"], "artifacts": [item]}
        self.run_case(request, reply)
        self.run_case(request, reply | {"repositories": [{"repo_id": "MANIFEST", "commit": "a"*40}]})
        self.run_case(request, reply | {"repositories": []}, False)
        self.run_case(request, reply | {"artifacts": [item, item]}, False)
        for changes in ({"artifact_ref": "https://example.invalid/temp"}, {"package_sha256": "bad"}):
            self.run_case(request, reply | {"artifacts": [item | changes]}, False)

    def test_fetch_cumulative_length_and_mismatch(self):
        target = self.work / "test.part"
        target.write_bytes(b"abcdefgh")
        data = self.ids | {"package_id": "pkg-1", "artifact_ref": "ref-1", "offset": 4,
                           "package_sha256": "9c56cc51b374c3ba189210d5b6d4bf57790d351c96c47c02190ecf1e430635ab"}
        request = {"action": "fetch", "input": data, "target": str(target)}
        reply = {"complete": True, "bytes_written": 8, "total_bytes": 8}
        self.run_case(request, reply)
        self.run_case(request, {"total_bytes": 8})
        self.run_case(request, {"complete": False, "bytes_written": 8, "total_bytes": 12})
        for changes in ({"package_id": "other"}, {"bytes_written": 4}, {"total_bytes": 7},
                        {"complete": False}):
            self.run_case(request, reply | changes, False)
        self.run_case(request | {"input": data | {"offset": 8}}, {"complete": False}, False)
        self.assertEqual(target.read_bytes(), b"abcdefgh")

    def test_examples_and_declared_entrypoints(self):
        # Standard-library consistency checks, not a JSON Schema implementation.
        manifest = read(ROOT / "schemas" / "build-manifest.schema.json")
        start = read(ROOT / "schemas" / "build-start.schema.json")
        self.assertEqual(set(start["required"]), self.start["input"].keys())
        self.assertRegex(self.reply["job_id"], start["$defs"]["id"]["pattern"])
        build_actions = manifest["then"]["properties"]["actions"]
        fetch_actions = manifest["else"]["properties"]["actions"]["const"]
        for file in [EXAMPLES / "skill" / name / "pangea.json" for name in ("company-build", "company-fetch")] + [
                EXAMPLES / "pangea.parameters.example.json"]:
            config = read(file)
            self.assertEqual(config["protocol"], manifest["properties"]["protocol"]["const"])
            self.assertFalse(set(manifest["required"]) - config.keys())
            self.assertFalse(set(config) - manifest["properties"].keys())
            if config["capability"] == "fetch":
                self.assertEqual(config["actions"], fetch_actions)
                self.assertNotIn("parameters", config)
            else:
                self.assertFalse(set(build_actions["required"]) - config["actions"].keys())
                self.assertFalse(set(config["actions"]) - build_actions["properties"].keys())
            for script in config["actions"].values():
                self.assertRegex(script, manifest["$defs"]["script"]["pattern"])
                self.assertTrue((EXAMPLES / "skill" / config["name"] / script).is_file())
        self.assertFalse((BUILD / "agent-ci" / "pangea.json").exists())
        self.assertIn("scripts/check_receipt.py",
                      (BUILD / "agent-ci" / "SKILL.md").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
