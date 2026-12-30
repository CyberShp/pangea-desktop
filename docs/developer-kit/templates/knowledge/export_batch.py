"""Convert pairs of guide.md and guide.json to a fresh PANGEA draft batch."""
import argparse
import hashlib
import json
import re
from pathlib import Path

NAME = re.compile(r"[A-Za-z][A-Za-z0-9_-]{0,39}")
SHA = re.compile(r"[0-9a-f]{64}")
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
CATEGORIES = ("特性知识", "硬件与组网", "测试工具", "公共操作")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def check(row, raw):
    """Validate the new/revise draft format used by this exporter."""
    for key in ("id", "batch", "category", "topic", "title", "deployment", "model", "version",
                "file", "action", "articleId", "base", "ver", "body_sha256"):
        val = row.get(key)
        require(isinstance(val, str) and val == val.strip(), f"字段缺失或前后有空格 {key}")
    require(NAME.fullmatch(row["id"]) and NAME.fullmatch(row["batch"]), "id 或 batch 非法")
    require(row["file"] == f"guides/{row['id']}.md", "正文位置错误")
    require(row["category"] in CATEGORIES and row["deployment"] in ("", "集中式", "分布式"), "分类或部署形态错误")
    for key, limit in (("topic", 64), ("title", 100), ("version", 48), ("model", 80)):
        val = row[key]
        require((val or key in ("version", "model")) and not re.search(r"[\0-\x1f\x7f]", val)
                and len(val.encode("utf-16-le")) <= 2 * limit, f"字段错误 {key}")
    if row["action"] == "new":
        require(not row["articleId"] and not row["base"], "新增不能携带旧版本")
    else:
        require(row["action"] == "revise" and UUID.fullmatch(row["articleId"])
                and SHA.fullmatch(row["base"]), "修订须有原文 articleId 和当前 base")
    body = raw.decode("utf-8")
    require(body.strip() and not body.startswith("\ufeff") and "\0" not in body
            and len(raw) <= 80000 and len(body.encode("utf-16-le")) <= 40000, "正文编码或长度错误")
    require(SHA.fullmatch(row["ver"]) and hashlib.sha256(raw).hexdigest() == row["body_sha256"], "摘要错误")


def export(source, destination, batch):
    rows, contents, ids = [], [], set()
    for file in sorted(source.rglob("*.md")):
        meta = json.loads(file.with_suffix(".json").read_text(encoding="utf-8"))
        key = meta["id"]
        require(key.lower() not in ids, f"重复 id {key}")
        ids.add(key.lower())
        raw = file.read_bytes()
        row = {k: meta.get(k, "") for k in ("category", "topic", "title", "model", "deployment", "version",
                                          "articleId", "base")}
        row.update(id=key, batch=batch, file=f"guides/{key}.md", action=meta.get("action", "new"),
                   body_sha256=hashlib.sha256(raw).hexdigest())
        version = json.dumps(row, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        row["ver"] = hashlib.sha256(version.encode()).hexdigest()
        check(row, raw)
        rows.append(row)
        contents.append(raw)
    require(rows, "目录中没有指南")
    manifest = (json.dumps(rows, ensure_ascii=False, indent=2) + "\n").encode()
    require(len(manifest) <= 16 * 1024 * 1024, "清单超过 16 MiB，请分批")
    destination.mkdir(parents=True, exist_ok=False)
    (destination / "guides").mkdir()
    for row, raw in zip(rows, contents):
        (destination / row["file"]).write_bytes(raw)
    (destination / "manifest.json").write_bytes(manifest)
    return len(rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("batch")
    args = parser.parse_args()
    print(f"已导出 {export(args.source, args.destination, args.batch)} 篇")
