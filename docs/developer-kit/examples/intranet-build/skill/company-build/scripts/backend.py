"""Offline pangea-build-v1 simulator. Replace dispatch() in the private adapter."""
import hashlib
import json
import os
import re
import sqlite3
import sys
import tempfile
import uuid
import zipfile
from contextlib import closing
from pathlib import Path

MAX_BYTES = 256 * 1024
ID = r"^[A-Za-z0-9_.+-]{1,120}$"
COMMIT = r"^[a-f0-9]{40}([a-f0-9]{24})?$"
ACTIONS = ("start", "status", "artifacts", "cancel")
IDENTITY = ("build_id", "request_id", "job_id")


class Rejected(Exception):
    """Only constant, non-sensitive codes may cross the adapter boundary."""


def check(condition, code="INVALID_REQUEST"):
    if not condition:
        raise Rejected(code)


def valid_id(value):
    return isinstance(value, str) and re.fullmatch(ID, value)


def validate_parameters(values):
    # Desktop enforces the installed Skill's exact fields and constraints.
    # This offline adapter accepts public scalar values only. A production
    # adapter should explicitly map supported keys to its platform API.
    error = "INVALID_BUILD_PARAMETERS"
    check(isinstance(values, dict) and len(values) <= 32, error)
    for key, value in values.items():
        check(re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,63}", key), error)
        if isinstance(value, str):
            check(0 < len(value) <= 256 and value == value.strip() and
                  not re.search(r"[\x00-\x1f\x7f]", value), error)
        else:
            check(type(value) is bool or type(value) is int and abs(value) < 2**53, error)
    if "build_variant" in values:
        check(values["build_variant"] in ("debug", "hitest", "product", "asan"), error)
    if "manifest_branch" in values:
        check(isinstance(values["manifest_branch"], str) and not re.search(r"\s", values["manifest_branch"]), error)


def validate(action, data, allow_parameters=False):
    check(action in ACTIONS and isinstance(data, dict))
    if action != "start":
        check(set(data) == set(IDENTITY) and all(valid_id(data[k]) for k in IDENTITY))
        return
    fields = {"build_id", "request_id", "version", "repositories"}
    if allow_parameters and "parameters" in data:
        validate_parameters(data["parameters"])
        fields.add("parameters")
    check(set(data) == fields)
    check(valid_id(data["build_id"]) and valid_id(data["request_id"]))
    check(type(data["version"]) is int and data["version"] == 1)
    repos = data["repositories"]
    check(isinstance(repos, list) and 1 <= len(repos) <= 256)
    seen = set()
    for repo in repos:
        check(isinstance(repo, dict) and set(repo) == {"repo_id", "branch", "commit"})
        check(valid_id(repo["repo_id"]) and repo["repo_id"] not in seen)
        seen.add(repo["repo_id"])
        branch, commit = repo["branch"], repo["commit"]
        check(isinstance(branch, str) and 1 <= len(branch) <= 512 and
              not re.search(r"[\s\x00-\x1f\x7f]", branch))
        check(isinstance(commit, str) and re.fullmatch(COMMIT, commit))


def make_package(root, job_id):
    # Never include supplied input, credentials or real repository data in the ZIP.
    dest = root / (job_id + ".zip")
    with tempfile.NamedTemporaryFile(dir=root, delete=False) as tmp:
        stage = Path(tmp.name)
    try:
        with zipfile.ZipFile(stage, "w") as package:
            package.writestr(zipfile.ZipInfo("DEMO.txt"), f"SIMULATION ONLY - NOT DEPLOYABLE\n{job_id}\n")
        os.replace(stage, dest)
    finally:
        stage.unlink(missing_ok=True)
    return hashlib.sha256(dest.read_bytes()).hexdigest()


def simulate(db, root, action, data):
    req, build = data["request_id"], data["build_id"]
    row = db.execute("SELECT * FROM jobs WHERE request_id=?", (req,)).fetchone()
    saved = db.execute("SELECT payload FROM job_parameters WHERE request_id=?", (req,)).fetchone()
    if action == "start":
        # Unique request_id plus locked canonical input prevents duplicate jobs on retry.
        repos = json.dumps(sorted(data["repositories"], key=lambda r: r["repo_id"]), sort_keys=True)
        parameters = json.dumps(data["parameters"], sort_keys=True) if "parameters" in data else None
        if row:
            check(row["build_id"] == build and row["repos"] == repos, "REQUEST_CONFLICT")
            check((saved["payload"] if saved else None) == parameters, "REQUEST_CONFLICT")
            job = row["job_id"]
        else:
            job = "demo-" + uuid.uuid4().hex
            db.execute("INSERT INTO jobs VALUES (?,?,?,?,?,?)", (req, build, job, repos, "queued", ""))
            if parameters is not None:
                db.execute("INSERT INTO job_parameters VALUES (?,?)", (req, parameters))
        # Stable acceptance receipt. Current state always comes from status.
        return dict(build_id=build, request_id=req, job_id=job, state="queued")
    check(row and all(row[k] == data[k] for k in IDENTITY), "UNKNOWN_JOB")
    job, state, digest = row["job_id"], row["state"], row["sha256"]
    repos = json.loads(row["repos"])
    if action == "artifacts":
        check(state == "succeeded" and digest, "NOT_READY")
        path = root / (job + ".zip")
        check(path.is_file() and not path.is_symlink() and
              hashlib.sha256(path.read_bytes()).hexdigest() == digest, "ARTIFACT_CHANGED")
        # Production must read the *actual checkout* from the build service.
        receipt = dict(**data, repositories=repos, artifacts=[{
            "package_id": "package-" + job, "package_sha256": digest, "artifact_ref": job + ".zip"
        }])
        variant = json.loads(saved["payload"]).get("build_variant") if saved else None
        if variant:
            receipt["build_variant"] = variant
        return receipt
    if state in ("queued", "running"):
        if action == "cancel":
            state = "cancelled"
        elif state == "queued":
            state = "running"
        elif any(r["repo_id"] == "demo-fail" for r in repos):
            state = "failed"
        else:
            digest = make_package(root, job)
            state = "succeeded"
        db.execute("UPDATE jobs SET state=?,sha256=? WHERE request_id=?", (state, digest, req))
    progress = {"queued": 0, "running": 50, "cancelled": 0, "failed": 50, "succeeded": 100}
    return dict(**data, state=state, progress=progress[state])


def dispatch(root, action, data, *, allow_parameters=False):
    """Integration point for both transports. This implementation never goes online."""
    validate(action, data, allow_parameters)
    check(root.is_absolute() and not root.is_symlink(), "INVALID_STATE_DIR")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    database = root / "mock-build.sqlite3"
    check(not database.is_symlink(), "INVALID_STATE_DIR")
    with closing(sqlite3.connect(database, timeout=5)) as db, db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN IMMEDIATE")
        db.execute("""CREATE TABLE IF NOT EXISTS jobs (
            request_id TEXT PRIMARY KEY, build_id TEXT, job_id TEXT UNIQUE,
            repos TEXT, state TEXT, sha256 TEXT)""")
        # Existing v1 jobs keep the original six-column schema. No parameter
        # row means the legacy wire format, distinct from an empty object.
        db.execute("""CREATE TABLE IF NOT EXISTS job_parameters (
            request_id TEXT PRIMARY KEY, payload TEXT NOT NULL)""")
        return simulate(db, root, action, data)


def state_dir():
    root = Path(os.environ.get("PANGEA_BUILD_STATE_DIR", ""))
    check(root.is_absolute() and root.is_dir() and not root.is_symlink(), "INVALID_STATE_DIR")
    return root


def run_skill(action):
    try:
        raw = sys.stdin.buffer.read(MAX_BYTES + 1)
        check(len(raw) <= MAX_BYTES)
        payload = json.loads(raw.decode("utf-8"))
        receipt = dispatch(state_dir(), action, payload, allow_parameters=True)
        if action == "artifacts":
            # File names are optional display hints for the local Skill only.
            variant = receipt.get("build_variant")
            receipt["artifacts"][0]["file_name"] = f"company-demo-{variant}.zip" if variant else "company-demo.zip"
    except Rejected as exc:
        sys.exit(str(exc))
    except Exception:
        sys.exit("BUILD_ADAPTER_ERROR")
    print(json.dumps(receipt, allow_nan=False))
