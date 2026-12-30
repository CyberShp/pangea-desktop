"""Print selected metadata from a PANGEA export without extracting archive contents."""
import argparse
import csv
import io
import json
from pathlib import Path
import zipfile


def inspect(path):
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        if len(names) != len(set(names)):
            raise ValueError("duplicate archive entries")
        if "manifest.json" not in names:
            raise ValueError("missing manifest.json; use a report, diagnostic or CSV ZIP")
        meta = json.loads(z.read("manifest.json").decode("utf-8-sig"))
        if not meta.get("run_id"):
            raise ValueError("missing run_id")
        result = {"run_id": meta["run_id"]}
        if meta.get("format_version") == "pangea-diagnostic-bundle-v1":
            unexpected = set(names) - {"manifest.json", "progress.json", "fault-injection-summary.json"}
            if unexpected:
                raise ValueError("unexpected file in diagnostic archive")
            result.update(kind="diagnostic", progress="progress.json" in names)
        elif "cases.csv" in names:
            if "case-evidence.csv" not in names:
                raise ValueError("missing case-evidence.csv")
            with z.open("cases.csv") as raw, io.TextIOWrapper(raw, encoding="utf-8-sig", newline="") as f:
                reader = csv.reader(f)
                header = next(reader, [])
                if len(header) != 8 or header[0] != "用例ID":
                    raise ValueError("unknown case columns")
                count = 0
                for row in reader:
                    if len(row) != 8:
                        raise ValueError("malformed CSV row")
                    count += 1
            if count != len(meta["case_order"]):
                raise ValueError("case total differs from manifest")
            result.update(kind="cases", cases=count)
        elif {"report.html", "report.md", "facts.json", "diagnostics.json"}.issubset(names):
            result.update(kind="report", sources=any(n.startswith("sources/") for n in names))
        else:
            raise ValueError("unknown or incomplete export")
        return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("zip_path", type=Path)
    print(json.dumps(inspect(parser.parse_args().zip_path), ensure_ascii=False))
