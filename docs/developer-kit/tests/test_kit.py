"""Check the published navigation and data files without a Markdown engine."""
from html.parser import HTMLParser
from pathlib import Path
import json
import re
import subprocess
import sys
import unittest
from urllib.parse import unquote

KIT = Path(__file__).resolve().parents[1]
LOOKUP = KIT / "tools/lookup.py"
INDEX = KIT / "INTERFACES.md"
HTML = KIT / "PANGEA-Developer-Manual.html"


class Targets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids = set()
        self.links = set()
        self.articles = set()

    def handle_starttag(self, tag, attrs):
        data = dict(attrs)
        if "id" in data:
            if data["id"] in self.ids:
                raise AssertionError("Duplicate id: " + data["id"])
            self.ids.add(data["id"])
        if tag == "a" and data.get("href", "").startswith("#"):
            self.links.add(unquote(data["href"][1:]))
        if tag == "section" and data.get("data-code"):
            self.articles.add(data["data-code"])


class Kit(unittest.TestCase):
    def test_index_and_offline_targets(self):
        page = Targets()
        page.feed(HTML.read_text(encoding="utf-8"))
        rows = json.loads(subprocess.check_output([sys.executable, "-I", "-B", str(LOOKUP), "--json"]))
        self.assertEqual(len(rows), 69)
        index = INDEX.read_text(encoding="utf-8")
        self.assertEqual({r["id"] for r in rows}, page.articles)
        self.assertFalse(page.links - page.ids, page.links - page.ids)
        for row in rows:
            target = row["path"] + "#" + row["id"].lower()
            self.assertIn("](" + target + ")", index)
            self.assertIn(row["id"].lower(), page.ids)

    def test_lookup(self):
        cmd = [sys.executable, "-I", "-B", str(LOOKUP)]
        data = json.loads(subprocess.check_output(cmd + ["--json", "build-07", "EXT-03"]))
        self.assertEqual([r["id"] for r in data], ["BUILD-07", "EXT-03"])
        self.assertIn("fetch.py", data[0]["text"])
        self.assertNotIn("## BUILD-08", data[0]["text"])
        self.assertNotEqual(subprocess.run(cmd + ["BUILD-00"], capture_output=True).returncode, 0)

    def test_markdown_links(self):
        for file in KIT.rglob("*.md"):
            body = re.sub(r"```.*?```", "", file.read_text(encoding="utf-8"), flags=re.S)
            for link in re.findall(r"\]\(([^)\n]+)\)", body):
                if link.startswith(("https://", "http://", "mailto:")):
                    continue
                part, _, anchor = unquote(link).partition("#")
                target = (file.parent / part).resolve() if part else file
                self.assertTrue(target.is_relative_to(KIT) and target.exists(), (file, link))
                if anchor:
                    other = target.read_text(encoding="utf-8")
                    headings = [h.strip().lower().replace(" ", "-") for h in re.findall(r"^#+ (.*)$", other, re.M)]
                    self.assertTrue(f'id="{anchor}"' in other or anchor in headings, (file, link))

    def test_data_and_python_syntax(self):
        for path in KIT.rglob("*"):
            if not path.is_file():
                continue
            if path.suffix == ".json":
                obj = json.loads(path.read_text(encoding="utf-8"))
                if path.parent.name == "schemas":
                    self.assertIsInstance(obj, dict)
                    self.assertTrue("properties" in obj or "$ref" in obj or "oneOf" in obj or (obj.get("type") == "array" and "items" in obj), path)
            elif path.suffix == ".jsonl":
                for line in path.read_text(encoding="utf-8").splitlines():
                    json.loads(line)
            elif path.suffix == ".py":
                compile(path.read_bytes(), str(path), "exec")


if __name__ == "__main__":
    unittest.main()
