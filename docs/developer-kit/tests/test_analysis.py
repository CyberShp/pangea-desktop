"""Standalone fixture regressions. Only the local demo skill is executed."""
import csv
import json
from pathlib import Path
import runpy
import subprocess
import zipfile
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
EXAMPLES = ROOT / "examples" / "analysis"
TEMPLATES = ROOT / "templates" / "analysis"
SKILL = TEMPLATES / "coverage-demo"


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def run_page(scope="queue", offset=0, limit=100, recursive=True, version="C01", code=0):
    command = [
        sys.executable, "-B", str(SKILL / "scripts" / "coverage_query.py"), "combined",
        "--product", "DEMO", "--version", version, "--scope", "src/" + scope,
        "--limit", str(limit), "--offset", str(offset),
        "--recursive" if recursive else "--no-recursive",
    ]
    with tempfile.TemporaryDirectory() as work:
        proc = subprocess.run(command, cwd=work, capture_output=True, timeout=15)
    if proc.returncode != code:
        raise AssertionError((proc.returncode, proc.stdout, proc.stderr))
    return json.loads(proc.stdout.decode("utf-8-sig"))


def contiguous(page):
    if page["has_more"]:
        return page["continue_with"]["offset"] == page["offset"] + page["returned_files"]
    return page["offset"] + page["returned_files"] == page["total_files"]


def complete_batch(data):
    rows = data["cases"]
    return (0 < len(rows) <= 10000 and data.get("total", len(rows)) == len(rows)
            and len({row["target_key"] for row in rows}) == len(rows)
            and all(row["steps"] and all(step.get("expected") and step.get("action")
                                         for step in row["steps"]) for row in rows))


class AnalysisFixtures(unittest.TestCase):
    def test_pages(self):
        self.assertTrue((SKILL / "SKILL.md").is_file())
        first = run_page()
        self.assertTrue(contiguous(first["pagination"]))
        second = run_page(**first["pagination"]["continue_with"])
        for key in ("snapshot", "summary", "scope", "product", "c_version", "b_version"):
            self.assertEqual(first[key], second[key])
        self.assertFalse(second["pagination"]["has_more"])
        self.assertTrue(contiguous(second["pagination"]))
        files = [row["relative_path"] for page in (first, second)
                 for row in page["uncovered"]["functions"]]
        self.assertEqual(len(files), 101)
        self.assertEqual(len(set(files)), 101)
        self.assertEqual(first["uncovered"]["branches"][0]["uncovered_branches"][0]["count"], 0)
        self.assertEqual(first["indeterminate"]["branches"][0]["indeterminate_branches"][0]["count"], "-")

    def test_single_and_non_recursive(self):
        self.assertEqual(run_page("single"), read(EXAMPLES / "combined.json"))
        self.assertIs(run_page("single", recursive=False)["scope"]["recursive"], False)

    def test_failures_and_partial(self):
        for scope, status in (("partial", "partial"), ("empty", "no_data"), ("absent", "scope_not_found")):
            with self.subTest(scope=scope):
                self.assertEqual(run_page(scope)["status"], status)
        self.assertEqual(run_page(version="missing", code=1)["query_resolution"]["status"], "not_found")
        self.assertEqual(run_page(limit=0, code=1)["status"], "error")
        self.assertNotEqual(run_page("drift")["snapshot"], run_page("drift", 100)["snapshot"])
        self.assertFalse(contiguous(read(EXAMPLES / "negative.json")["dropped_page"]))

    def test_case_and_flow_examples(self):
        data = read(EXAMPLES / "cases.json")
        self.assertTrue(complete_batch(data))
        negative = read(EXAMPLES / "negative.json")
        self.assertFalse(complete_batch(negative["case_missing_expected"]))
        self.assertFalse(complete_batch(negative["incomplete_batch"]))
        self.assertFalse(complete_batch({"cases": data["cases"] * 2}))
        body = read(EXAMPLES / "result-case-body.json")
        self.assertEqual(body["format_version"], "behavior-test-case-v1")
        self.assertEqual(body["steps"], data["cases"][0]["steps"])
        flow = read(EXAMPLES / "flow-body.json")
        ids = {node["id"] for node in flow["nodes"]}
        self.assertEqual(len(ids), len(flow["nodes"]))
        edges = {(e["source_step_key"], e["target_step_key"]) for e in flow["edges"]}
        self.assertTrue(all(a in ids and b in ids for a, b in edges))
        for path in flow["paths"]:
            steps = path["node_ids"]
            self.assertTrue(set(zip(steps, steps[1:])).issubset(edges))
        self.assertNotIn(negative["orphan_edge"]["target_step_key"], ids)

    def test_export_inspection(self):
        inspect = runpy.run_path(str(EXAMPLES / "inspect_export.py"))["inspect"]
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "bundle.zip"
            with zipfile.ZipFile(output, "w") as archive:
                archive.writestr("manifest.json", json.dumps({"run_id": "R1", "case_order": ["C1"]}))
                archive.writestr("case-evidence.csv", "序号,用例身份\n1,C1")
                archive.writestr("cases.csv", '用例ID,标题,类型,前置条件,步骤,预期,观察,清理\nC1,标题,系统,无,"操作一\n操作二",通过,日志,无')
            self.assertEqual(inspect(output), {"run_id": "R1", "kind": "cases", "cases": 1})
            with zipfile.ZipFile(output, "w") as archive:
                archive.writestr("manifest.json", json.dumps({
                    "format_version": "pangea-diagnostic-bundle-v1", "run_id": "R2"}))
            self.assertFalse(inspect(output)["progress"])
            with zipfile.ZipFile(output, "a") as archive:
                archive.writestr("raw-log.txt", "synthetic")
            with self.assertRaisesRegex(ValueError, "unexpected file"):
                inspect(output)
            with zipfile.ZipFile(output, "w") as archive:
                archive.writestr("manifest.json", json.dumps({"run_id": "R3"}))
                for member in ["report.html", "report.md", "diagnostics.json", "facts.json", "sources/source-1.txt"]:
                    archive.writestr(member, "synthetic")
            self.assertTrue(inspect(output)["sources"])

    def test_extraction_item_shape(self):
        schema = read(ROOT / "schemas" / "data-asset-extraction.schema.json")
        data = read(EXAMPLES / "defect-result.json")
        self.assertTrue(set(schema["required"]).issubset(data))
        required = schema["$defs"]["HistoricalDefectItem"]["required"]
        self.assertTrue(set(required).issubset(data["items"][0]))
        self.assertFalse(set(required).issubset({"item_id": "D1", "title": "missing evidence"}))

    def test_source_materials(self):
        with (TEMPLATES / "coverage-columns.csv").open(encoding="utf-8", newline="") as source:
            rows = list(csv.DictReader(source))
        self.assertEqual(rows[0]["true_count"], "0")
        self.assertEqual(rows[1]["count"], "0")
        task = read(TEMPLATES / "task-input.json")
        self.assertNotIn(task["repository"], task["related_repositories"])
        self.assertIn(read(EXAMPLES / "dts.json")[0]["dts_id"], task["dts_context"]["dts_ids"])
        method = read(TEMPLATES / "methodology.json")
        schema = read(ROOT / "schemas" / "ana-methodology.schema.json")
        required = schema["$defs"]["MethodologyCandidate"]["required"]
        self.assertTrue(set(required).issubset(method["candidates"][0]))
        for filename in ("requirement", "design", "reference", "historical-defect", "test-case-example"):
            self.assertTrue((TEMPLATES / (filename + ".md")).read_text(encoding="utf-8").startswith("# "))


if __name__ == "__main__":
    unittest.main()
