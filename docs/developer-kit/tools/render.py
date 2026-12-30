"""Render deterministic Markdown index and a standalone HTML reader with Pandoc."""
import argparse
from collections import Counter
from html import escape
import json
from pathlib import Path
import posixpath
import re
import subprocess
import sys
from urllib.parse import unquote

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lookup import ROOT, GROUPS, LEVELS, articles

HTML = "PANGEA-Developer-Manual.html"
colors = ['open', 'config', 'internal', 'future']
codes = {key: list(articles(key)) for key in GROUPS}
total = sum(map(len, codes.values()))
counts = Counter(row["level"] for group in codes.values() for row in group)
extra = {"README.md": ("home", "快速开始"), "AGENTS.md": ("agents", "Agent 执行指令"),
         "INTERFACES.md": ("index", "全部接口"), "troubleshooting/README.md": ("help", "故障排查"),
         "VERIFICATION.md": ("verify", "验证范围"), "MAINTAINING.md": ("maintain", "维护与打包"),
         "CHANGELOG.md": ("changes", "变更记录")}
baseline = json.loads((ROOT / "baseline.json").read_text(encoding="utf-8"))


def index():
    chunks = ["# 接口索引", f"共 {total} 条。按主要接入方式归类。条目内可能包含仅限宿主使用的子步骤。",
              " · ".join(f"{level} {counts[level]}" for level in LEVELS if counts[level]),
              "开放扩展可交付独立适配器或符合格式的资料。配置支持通过已有入口使用。内部接口由宿主提供。尚未开放表示无法作为现成入口使用。"]
    for key, (name, n) in GROUPS.items():
        table = ["| 编号 | 工作目标 | 接入级别 |", "|---|---|---|"]
        for r in codes[key]:
            entry = '[{id}]({path}#{anchor})'.format(**r, anchor=r["id"].lower())
            table.append(f'| {entry} | {r["title"]} | {r["level"]} |')
        chunks.extend([f"## {key} · {name}（{n}）", "\n".join(table)])
    return "\n\n".join(chunks) + "\n"


def resource_paths():
    result = ["baseline.json"]
    for name in ("templates", "examples", "schemas", "tests", "tools"):
        for p in sorted((ROOT / name).rglob("*")):
            if p.is_file() and p.suffix in (".py", ".md", ".json", ".jsonl", ".csv", ".mjs"):
                result.append(p.relative_to(ROOT).as_posix())
    return result


def file_id(path):
    if path in extra:
        return extra[path][0]
    if path.startswith("manual/"):
        return Path(path).stem.lower()
    if path == HTML:
        return "home"
    return "file-" + re.sub(r"[^a-zA-Z0-9_-]", "-", path)


def links(path, md):
    def replace(m):
        ref, _, fragment = unquote(m[1]).partition("#")
        if ref.startswith(("https:", "http:", "mailto:")):
            return m[0]
        dest = posixpath.normpath(posixpath.join(posixpath.dirname(path), ref)) if ref else path
        if dest.startswith("../"):
            raise ValueError(dest)
        if (ROOT / dest).is_dir():
            dest += "/SKILL.md"
        target = file_id(dest)
        if fragment:
            target = fragment if dest.startswith("manual/") else target + "--" + fragment
        return "](#" + target + ")"
    return re.sub(r"\]\(([^)\n]+)\)", replace, md)


def markdown(source):
    result = subprocess.run(["pandoc", "--from=gfm-raw_html", "--to=html5", "--wrap=none",
                             "--no-highlight"], input=source.encode(), capture_output=True, check=True)
    return result.stdout.decode()


def make_html(idx):
    nav, pieces, refs = [], [], []
    def add(key, label, group, body, tag="", heading=""):
        attr = f' data-code="{tag}"' if tag else ''
        pieces.append(f'<section id="{key}" data-group="{group}"{attr} data-title="{escape(label)}">{heading}{body}</section>')
    def item(key, title, badge=""):
        return f'<a href="#{key}"><span>{escape(badge)}</span>{escape(title)}</a>'
    def render(path, raw=None):
        text = raw if raw is not None else (ROOT/path).read_text(encoding="utf-8")
        return markdown(links(path, text))
    nav.append('<div class="navgroup"><b>入门与查阅</b>')
    for path, (key, title) in extra.items():
        nav.append(item(key, title))
        add(key, title, "guide", render(path, idx if key=="index" else None),
            heading='<div class="eyebrow">PANGEA &nbsp; / &nbsp; '+title+'</div>')
    nav.append('</div>')
    for group, rows in codes.items():
        title = GROUPS[group][0]
        g = group.lower()
        nav.append(f'<div class="navgroup"><b><a href="#{g}">{title} <small>{len(rows)}</small></a></b>')
        intro = re.sub(r' id="[^"]+"', "", render(rows[0]["path"], rows[0]["intro"]))
        add(g, title, g, intro + '<div class="directory">' +
            "".join(item(r["id"].lower(), r["title"], r["id"]) for r in rows) + '</div>')
        for r in rows:
            key = r["id"].lower()
            nav.append(item(key, r["title"], r["id"]))
            level = r["level"]
            badge = colors[LEVELS.index(level)]
            body = render(r["path"], re.split(r'\*\*接入级别\*\* [^\n]+\n', r["text"], maxsplit=1)[1])
            header = (f'<div class="eyebrow"><a href="#{g}">{title}</a> / {r["id"]}</div>'
                      f'<h1>{r["title"]}</h1><div class="access {badge}">{level}</div>'
                      '<details><summary>本章共用规则与源码位置</summary>' + intro + '</details>')
            add(key, r["id"]+" "+r["title"], g, body, r["id"], header)
        nav.append('</div>')
    nav.append('<div class="navgroup"><b>离线附件</b>'+item('files', '模板、示例与脚本')+'</div>')
    for path in resource_paths():
        key = file_id(path)
        refs.append(item(key, path))
        if path.endswith(".md"):
            body = render(path)
            body = re.sub(r' id="([^"]+)"', lambda m:f' id="{key}--{m[1]}"', body)
        else:
            body = '<pre><code>' + escape((ROOT/path).read_text(encoding="utf-8")) + '</code></pre>'
        add(key, path, 'files', body, heading=f'<div class="eyebrow"><a href="#files">附件目录</a></div><h2>{path}</h2>')
    add('files', '附件目录', 'files', '<h1>模板、示例与脚本</h1><p>可在此查看文件内容。需运行或复制完整目录时，使用随附 ZIP 中对应的路径。</p><div class="directory files">' + ''.join(refs) + '</div>')
    frame = (ROOT / "tools/reader.html").read_text(encoding="utf-8")
    return (frame.replace("@@VERSION@@", baseline["version"]).replace("@@TOTAL@@", str(total))
            .replace("@@NAV@@", "\n".join(nav)).replace("@@MAIN@@", "\n".join(pieces)))


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--check", action="store_true")
    opts = ap.parse_args()
    idx = index()
    for name, data in [("INTERFACES.md", idx), (HTML, make_html(idx))]:
        file = ROOT / name
        if opts.check:
            if not file.exists() or file.read_text(encoding="utf-8") != data:
                raise SystemExit("Regenerate " + name)
        else:
            file.write_text(data, encoding="utf-8", newline="\n")
        print(name, len(data.encode()), "bytes")


if __name__ == "__main__":
    main()
