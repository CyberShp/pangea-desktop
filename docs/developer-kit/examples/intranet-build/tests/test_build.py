"""Black-box checks: new process per action, no credentials, no network, no shared state."""
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
import zipfile

KIT = Path(__file__).resolve().parents[1]
SKILL = KIT / "skill" / "company-build"
MCP = KIT / "mcp" / "server.py"
PYTHON = [sys.executable, "-I", "-S", "-B", "-X", "utf8"]
ACTIONS = ["start", "status", "artifacts", "cancel"]
INPUT = {
    "version": 1, "request_id": "req-1", "build_id": "build-1",
    "repositories": [
        {"repo_id": "demo", "branch": "personal/demo", "commit": "a" * 40},
        {"repo_id": "support-lib", "branch": "test/演示", "commit": "b" * 64},
    ]
}


def line(value):
    return json.dumps(value) + "\n"


def rpc(method, params=None, msg_id=1):
    return dict(jsonrpc="2.0", id=msg_id, method=method, params=params or {})


def mcp(root, *requests):
    init = rpc("initialize", {
        "protocolVersion": "2025-11-25", "capabilities": {},
        "clientInfo": {"name": "offline-test", "version": "1"},
    }, 0)
    ready = {"jsonrpc": "2.0", "method": "notifications/initialized"}
    raw = "".join(line(row) for row in (init, ready, *requests))
    result = subprocess.run([*PYTHON, MCP, "--state-dir", root], input=raw,
                            capture_output=True, encoding="utf-8", check=True, timeout=15)
    return [json.loads(s) for s in result.stdout.splitlines()]


class BuildAdapterTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="build demo ")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.manifest = json.loads((SKILL / "pangea.json").read_text(encoding="utf-8"))

    def invoke(self, mode, action, payload, reject=None):
        if mode == "skill":
            result = subprocess.run([*PYTHON, SKILL / self.manifest["actions"][action]],
                                    env=dict(os.environ, PANGEA_BUILD_STATE_DIR=str(self.root)),
                                    input=line(payload), capture_output=True, encoding="utf-8", timeout=15)
            if reject:
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertEqual(result.stderr.strip(), reject)
                return
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)
        _, reply = mcp(self.root, rpc("tools/call", {"name": "build_" + action, "arguments": payload}))
        self.assertEqual(reply["id"], 1)
        result = reply["result"]
        if reject:
            self.assertTrue(result["isError"])
            self.assertEqual(result["content"][0]["text"], reject)
            return
        self.assertEqual(json.loads(result["content"][0]["text"]), result["structuredContent"])
        return result["structuredContent"]

    def test_manifest_and_mcp(self):
        self.assertEqual(self.manifest["protocol"], "pangea-build-v1")
        self.assertEqual(list(self.manifest["actions"]), ACTIONS)
        self.assertEqual(self.manifest["name"], SKILL.name)
        for path in self.manifest["actions"].values():
            self.assertTrue((SKILL / path).is_file())
        # A JSON-RPC notification cannot initiate a build.
        notification = dict(jsonrpc="2.0", method="tools/call", params={"name": "build_start", "arguments": INPUT})
        hello, listing, pong, unknown = mcp(
            self.root, notification, rpc("tools/list"), rpc("ping", msg_id=2),
            rpc("tools/call", {"name": "missing"}, msg_id=3))
        self.assertEqual(hello["result"]["protocolVersion"], "2025-11-25")
        tools = listing["result"]["tools"]
        self.assertEqual([t["name"] for t in tools], ["build_" + a for a in ACTIONS])
        self.assertTrue(all(t["inputSchema"] and t["outputSchema"] for t in tools))
        self.assertEqual(pong["result"], {})
        self.assertEqual(unknown["error"]["code"], -32602)
        self.assertEqual(list(self.root.iterdir()), [])

    def lifecycle(self, mode):
        def call(action, payload, reject=None):
            return self.invoke(mode, action, payload, reject)
        first = call("start", INPUT)
        self.assertEqual(first["state"], "queued")
        self.assertEqual(call("start", dict(INPUT, repositories=INPUT["repositories"][::-1])), first)
        call("start", dict(INPUT, repositories=INPUT["repositories"][:1]), "REQUEST_CONFLICT")
        job = {k: first[k] for k in ("build_id", "request_id", "job_id")}
        call("artifacts", job, "NOT_READY")
        for field in job:
            call("status", {**job, field: "wrong"}, "UNKNOWN_JOB")
        self.assertEqual(call("status", job), dict(job, state="running", progress=50))
        self.assertEqual(call("status", job), dict(job, state="succeeded", progress=100))
        self.assertEqual(call("cancel", job)["state"], "succeeded")
        receipt = call("artifacts", job)
        self.assertEqual(receipt["repositories"], INPUT["repositories"])
        self.assertEqual(call("artifacts", job), receipt)
        artifact, = receipt["artifacts"]
        path = self.root / artifact["artifact_ref"]
        self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), artifact["package_sha256"])
        with zipfile.ZipFile(path) as archive:
            self.assertEqual(archive.namelist(), ["DEMO.txt"])
            self.assertIn(b"NOT DEPLOYABLE", archive.read("DEMO.txt"))
        path.write_bytes(b"changed")
        call("artifacts", job, "ARTIFACT_CHANGED")

    def test_skill(self):
        self.lifecycle("skill")

    def test_parameter_replay_and_variant(self):
        fields = dict(manifest_branch="release/demo", build_variant="hitest", product="demo",
                      parallelism=0, collect_logs=False)
        original = dict(INPUT, parameters=fields)
        first = self.invoke("skill", "start", original)
        self.assertEqual(first, self.invoke("skill", "start", dict(INPUT, parameters=dict(reversed(fields.items())))))
        for change in [dict(build_variant="asan"), dict(manifest_branch="main"),
                       dict(collect_logs=True), dict(parallelism=1)]:
            self.invoke("skill", "start", dict(INPUT, parameters={**fields, **change}), "REQUEST_CONFLICT")
        self.invoke("skill", "start", INPUT, "REQUEST_CONFLICT")
        self.invoke("mcp", "start", original, "INVALID_REQUEST")
        for variant in ("hitest", "asan"):
            second = first if variant == "hitest" else self.invoke("skill", "start", dict(
                INPUT, request_id="req-2", parameters=dict(fields, build_variant=variant)))
            job = {k: second[k] for k in ("build_id", "request_id", "job_id")}
            for _ in range(2):
                self.invoke("skill", "status", job)
            result = self.invoke("skill", "artifacts", job)
            self.assertEqual(result["build_variant"], variant)
            self.assertEqual(result["artifacts"][0]["file_name"], f"company-demo-{variant}.zip")
            self.assertEqual(result["repositories"], INPUT["repositories"])
            self.invoke("skill", "status", dict(job, parameters={}), "INVALID_REQUEST")

    def test_parameterized_skill_preserves_existing_v1_jobs(self):
        # Simulate a workstation whose DB predates parameter declarations.
        db = sqlite3.connect(self.root / "mock-build.sqlite3")
        self.addCleanup(db.close)
        with db:
            db.execute("""CREATE TABLE jobs (
                request_id TEXT PRIMARY KEY, build_id TEXT, job_id TEXT UNIQUE,
                repos TEXT, state TEXT, sha256 TEXT)""")
            db.execute("INSERT INTO jobs VALUES (?,?,?,?,?,?)",
                       (INPUT["request_id"], INPUT["build_id"], "old-job",
                        json.dumps(INPUT["repositories"], sort_keys=True), "running", ""))
        self.assertEqual(self.invoke("skill", "start", INPUT)["job_id"], "old-job")
        self.invoke("skill", "start", dict(INPUT, parameters={}), "REQUEST_CONFLICT")
        other = dict(INPUT, request_id="req-empty", parameters={})
        self.assertEqual(self.invoke("skill", "start", other), self.invoke("skill", "start", other))
        self.invoke("skill", "start", dict(INPUT, request_id="req-empty"), "REQUEST_CONFLICT")
        for invalid in [None, [], {"build_variant": "other"}, {"product": {}}, {"parallelism": 1.5}]:
            self.invoke("skill", "start", dict(INPUT, parameters=invalid), "INVALID_BUILD_PARAMETERS")

    def test_skill_requires_existing_state(self):
        absent = self.root / "missing"
        for path in ("", "relative", str(absent), str(SKILL / "SKILL.md")):
            env = dict(os.environ, PANGEA_BUILD_STATE_DIR=path)
            for action in (*ACTIONS, "fetch"):
                result = subprocess.run([*PYTHON, SKILL / "scripts" / (action + ".py")], env=env,
                                        input=line(INPUT), capture_output=True, encoding="utf-8", timeout=10)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stderr.strip(), "INVALID_STATE_DIR")
                self.assertEqual(result.stdout, "")
        self.assertFalse(absent.exists())

    def test_skill_fetch(self):
        job = self.invoke("skill", "start", INPUT)
        job.pop("state")
        for _ in range(2):
            self.invoke("skill", "status", job)
        item, = self.invoke("skill", "artifacts", job)["artifacts"]
        self.assertEqual(item.pop("file_name"), "company-demo.zip")
        ids = dict(**job, **item)
        source = self.root / item["artifact_ref"]
        data = source.read_bytes()
        target = self.root / "目录 .part"
        env = dict(os.environ, PANGEA_BUILD_STATE_DIR=str(self.root), PANGEA_FETCH_TARGET=str(target))

        def call(offset, error=None, **changes):
            value = dict(ids, offset=offset, **changes)
            proc = subprocess.run([*PYTHON, SKILL / "scripts/fetch.py"], input=line(value), env=env,
                                  capture_output=True, encoding="utf-8", timeout=10)
            if error:
                self.assertNotEqual(proc.returncode, 0)
                self.assertEqual(proc.stdout, "")
                self.assertEqual(proc.stderr.strip(), error)
            else:
                self.assertEqual(proc.returncode, 0, proc.stderr)
                self.assertEqual(json.loads(proc.stdout), dict(ids, bytes_written=len(data),
                                                             total_bytes=len(data), complete=True))
                self.assertEqual(target.read_bytes(), data)

        call(0, "INVALID_FETCH_TARGET")
        target.write_bytes(data[:7])
        call(0, "INVALID_FETCH_TARGET")
        call(7, "INVALID_REQUEST", target="ignored")
        call(7, "ARTIFACT_CHANGED", artifact_ref="../wrong.zip")
        call(7, "ARTIFACT_CHANGED", package_id="wrong")
        call(7, "ARTIFACT_CHANGED", package_sha256="0" * 64)
        self.assertEqual(target.read_bytes(), data[:7])
        call(7)
        call(len(data))  # Lost completion receipt.
        target.write_bytes(b"")
        call(0)
        source.write_bytes(b"replaced")
        call(len(data), "ARTIFACT_CHANGED")

    def test_mcp(self):
        self.lifecycle("mcp")

    def test_cancellation_failure_and_rebuild(self):
        for mode in ("skill", "mcp"):
            cancelled = self.invoke(mode, "start", dict(INPUT, request_id=mode + "-other"))
            cancelled.pop("state")
            for action in ("cancel", "cancel", "status"):
                self.assertEqual(self.invoke(mode, action, cancelled)["state"], "cancelled")
            self.invoke(mode, "artifacts", cancelled, "NOT_READY")
            failed = self.invoke(mode, "start", dict(INPUT, request_id=mode + "-err",
                                 repositories=[dict(INPUT["repositories"][0], repo_id="demo-fail")]))
            failed.pop("state")
            self.assertNotEqual(cancelled["job_id"], failed["job_id"])
            self.assertEqual(self.invoke(mode, "status", failed)["state"], "running")
            self.assertEqual(self.invoke(mode, "status", failed)["state"], "failed")
            self.invoke(mode, "artifacts", failed, "NOT_READY")
        self.assertEqual(list(self.root.glob("*.zip")), [])

    def test_invalid_request(self):
        for mode in ("skill", "mcp"):
            for patch in ({"build_id": "..//bad"}, {"version": True}, {"command": "irrelevant"},
                          {"repositories": INPUT["repositories"] * 2},
                          {"repositories": [dict(INPUT["repositories"][0], commit="deadbeef")]}):
                self.invoke(mode, "start", dict(INPUT, **patch), "INVALID_REQUEST")
        self.assertEqual(list(self.root.iterdir()), [])

    def test_parallel_replays(self):
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as executor:
            replies = list(executor.map(lambda mode: self.invoke(mode, "start", INPUT),
                                        ["skill", "mcp"] * 3))
        self.assertEqual(len({row["job_id"] for row in replies}), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
