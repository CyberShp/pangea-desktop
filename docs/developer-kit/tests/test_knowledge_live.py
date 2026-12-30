"""Offline examples only. No runtime installation, network, devices, or real receipts."""
import copy
import json
import re
import runpy
import tempfile
import unittest
from pathlib import Path

KIT = Path(__file__).resolve().parents[1]
KB = KIT / "examples/knowledge"
LIVE = KIT / "examples/live"
EXPORTER = runpy.run_path(str(KIT / "templates/knowledge/export_batch.py"))


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def require(condition, message):
    if not condition:
        raise ValueError(message)


def verify_example(batch, result, transcript):
    """Check the demo's one-independent-receipt-per-step convention."""
    payload = batch["payload"]
    targets = {row["target_key"]: row for row in payload["cases"]}
    require(len(targets) == payload["total"] == len(payload["cases"]), "批次不完整或目标重复")
    require(result["schema_version"] == "live-case-result-v1", "版本错误")
    require(len(result["items"]) == len(targets)
            and set(targets) == {r["target_key"] for r in result["items"]}, "目标不完整")
    evidence = {r["command_id"]: r for r in transcript if r.get("session_id") == "offline-demo"}
    require(len(evidence) == len(transcript), "回执重复或来自其他会话")
    for item in result["items"]:
        key = item["target_key"]
        count = len(targets[key]["steps"])
        outcome = item["business_outcome"]
        require(outcome in ("met", "not_met", "inconclusive", "not_run"), "业务结论无效")
        if outcome in ("inconclusive", "not_run"):
            require(item.get("notes") or item.get("observed_behavior"), "未提供原因")
            continue
        seen = set()
        for step in item.get("steps", []):
            index = step["step_index"]
            require(1 <= index <= count and index not in seen, "步骤编号错误")
            seen.add(index)
            require(step.get("observation") and step.get("evidence_command_ids"), "证据为空")
            for command in step["evidence_command_ids"]:
                row = evidence.get(command)
                require(row and row["case_key"] == key and row["step"] == index, "证据归属错误")
                require(row["phase"] == "worker" and not row.get("blocked") and not row.get("timed_out")
                        and row.get("success") is True and row.get("stdout", "").strip(), "缺少有效的读取回执")
        require(seen and (outcome != "met" or len(seen) == count), "实测步骤缺失")


def verify_risk(result, valid_ids):
    for item in result["items"]:
        require(item.get("verdict") in {"confirmed", "excluded", "not_triggered", "blocked"}, "判定无效")
        ids = set(item.get("evidence_command_ids", []))
        require(ids <= valid_ids and (ids or item["verdict"] == "blocked"), "缺少风险回执")


class KnowledgeTest(unittest.TestCase):
    def setUp(self):
        self.rows = read(KB / "batch/manifest.json")
        self.row = self.rows[0]
        self.raw = (KB / "batch" / self.row["file"]).read_bytes()

    def test_codehub_to_batch(self):
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp) / "drafts"
            source = KB / "codehub/knowledge"
            self.assertEqual(EXPORTER["export"](source, out, "Demo01"), len(self.rows))
            self.assertEqual(read(out / "manifest.json"), self.rows)
            self.assertEqual((out / self.row["file"]).read_bytes(), self.raw)
            with self.assertRaises(FileExistsError):
                EXPORTER["export"](source, out, "Demo01")

    def test_revise_requires_original_digest(self):
        row = dict(self.row, action="revise", articleId="12345678-1234-4123-8123-0123456789ab")
        with self.assertRaises(ValueError):
            EXPORTER["check"](row, self.raw)
        EXPORTER["check"](dict(row, base="a" * 64), self.raw)

    def test_invalid_batch(self):
        for field, value in [("id", "1bad"), ("batch", ".."), ("file", "../outside.md"),
                             ("category", "无分类"), ("deployment", "all"), ("ver", "wrong"),
                             ("articleId", "not-empty"), ("base", "f" * 64), ("topic", ""), ("title", "超" * 101)]:
            with self.subTest(field=field), self.assertRaises(ValueError):
                EXPORTER["check"](dict(self.row, **{field: value}), self.raw)

    def test_raw_bytes(self):
        for raw in [self.raw + b" ", b"\xef\xbb\xbf" + self.raw, b"", b"\0", b"A" * 20001]:
            with self.assertRaises(ValueError):
                EXPORTER["check"](self.row, raw)


class LiveTest(unittest.TestCase):
    def setUp(self):
        self.batch = read(LIVE / "batch.json")
        self.result = read(LIVE / "result.json")
        self.transcript = read(LIVE / "transcript.json")

    def test_directory_skill(self):
        domain = self.batch["payload"]["cases"][0]["domain"]
        skill = LIVE / domain
        page = (skill / "SKILL.md").read_text(encoding="utf-8")
        self.assertRegex(page, rf"^---\nname: {re.escape(domain)}\ndescription: [^\n]+\n---\n")
        links = re.findall(r"\]\(([^)]+)\)", page)
        self.assertTrue(links)
        for link in links:
            self.assertTrue((skill / link).resolve().is_relative_to(skill.resolve()))
            self.assertTrue((skill / link).is_file())
        request = read(LIVE / "exec.json")
        self.assertIn(request["commands"][0], page)
        self.assertEqual(request["case_key"], self.transcript[0]["case_key"])
        self.assertEqual(request["step"], self.transcript[0]["step"])

    def test_result(self):
        verify_example(self.batch, self.result, self.transcript)

    def test_evidence_mismatch(self):
        for field, value in [("case_key", "OTHER"), ("step", 2), ("phase", "cleanup"),
                             ("command_id", "absent"), ("session_id", "old"), ("timed_out", True)]:
            with self.subTest(field=field), self.assertRaises(ValueError):
                verify_example(self.batch, self.result, [dict(self.transcript[0], **{field: value})])

    def test_missing_cases_or_steps(self):
        with self.assertRaises(ValueError):
            verify_example(self.batch, self.result, [])
        wrong = copy.deepcopy(self.batch)
        wrong["payload"]["total"] += 1
        with self.assertRaises(ValueError):
            verify_example(wrong, self.result, self.transcript)
        self.result["items"][0]["steps"] = []
        with self.assertRaises(ValueError):
            verify_example(self.batch, self.result, self.transcript)

    def test_risk_result(self):
        risk = read(LIVE / "risk-blocked.json")
        verify_risk(risk, set())
        risk["items"][0]["verdict"] = "excluded"
        with self.assertRaises(ValueError):
            verify_risk(risk, set())

    def test_schemas(self):
        for name in ("kb-batch", "live-case-result", "live-risk-result"):
            schema = read(KIT / "schemas" / (name + ".json"))
            self.assertTrue(schema["$schema"].endswith("2020-12/schema"))
            self.assertIn("title", schema)


if __name__ == "__main__":
    unittest.main()
