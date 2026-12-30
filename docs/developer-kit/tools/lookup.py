"""Fetch one or more kit articles by ID, without loading the entire manual into an agent."""
import argparse
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
GROUPS = {
    "EXT": ("通用扩展", 8), "ANA": ("分析与覆盖率", 12), "BUILD": ("打桩、构建与取包", 12),
    "KB": ("团队知识库", 9), "LIVE": ("真机核验与环境", 12), "DATA": ("数据输入与输出", 9),
    "OPS": ("部署与运维", 7)
}
LEVELS = ("开放扩展", "配置支持", "内部接口", "尚未开放")
HEADING = re.compile(r'^## ([A-Z]+-\d\d) ([^\n]+)\n\s*\*\*接入级别\*\* ([^\n]+)', re.M)
ANCHOR = re.compile(r'^<a id="[a-z]+-\d\d"></a>\n+', re.M)


def articles(group):
    source = ROOT / "manual" / (group + ".md")
    raw = ANCHOR.sub("", source.read_text(encoding="utf-8"))
    matches = list(HEADING.finditer(raw))
    expected = [f"{group}-{i:02d}" for i in range(1, GROUPS[group][1] + 1)]
    if [m[1] for m in matches] != expected:
        raise ValueError("incomplete or unordered chapters: " + group)
    intro = raw[:matches[0].start()].strip()
    for i, match in enumerate(matches):
        end = matches[i+1].start() if i+1 < len(matches) else len(raw)
        code, title, level = (part.strip() for part in match.groups())
        if level not in LEVELS:
            raise ValueError(f"unknown access level: {code} {level}")
        yield dict(id=code, title=title, level=level, group=group, path=source.relative_to(ROOT).as_posix(),
                   intro=intro, text=raw[match.start():end].strip())


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="按编号读取章节，或按关键字查目录")
    parser.add_argument("ids", nargs="*")
    parser.add_argument("--search", metavar="关键词")
    parser.add_argument("--json", action="store_true")
    opts = parser.parse_args()
    ids = list(dict.fromkeys(i.upper() for i in opts.ids))
    groups = {i.split("-")[0] for i in ids}
    rows = {r["id"]: r for g in GROUPS if not groups or g in groups for r in articles(g)}
    if ids and not all(i in rows for i in ids):
        parser.error("未知编号 " + ", ".join(i for i in ids if i not in rows))
    data = [rows[i] for i in ids] if ids else list(rows.values())
    if opts.search:
        data = [r for r in data if opts.search.casefold() in r["text"].casefold()]
    if not data:
        parser.error("未匹配到内容")
    if not ids:
        data = [{k:v for k, v in r.items() if k not in ("text", "intro")} for r in data]
    if opts.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return
    shown = set()
    for r in data:
        if not ids:
            print("{id:<10} {level}  {title}  {path}".format(**r))
            continue
        if r["group"] not in shown:
            print("链接基于", r["path"], "\n\n" + r["intro"] + "\n")
            shown.add(r["group"])
        print(r["text"] + "\n")


if __name__ == "__main__":
    main()
