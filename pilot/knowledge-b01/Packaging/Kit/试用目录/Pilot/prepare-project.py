"""Create a detached Python source copy with the distribution's published runtime metadata.

No networks, installers, generated code, inference, import of project modules or edits to the source.
The result still needs the normal isolated resolver and original-entry quality checks.
"""
from __future__ import annotations

import argparse
from email.parser import BytesParser
from email.policy import default
from hashlib import sha256
import json
from pathlib import Path
import os
import re
import stat
import tempfile

DECLARATION = re.compile(r"""[a-zA-Z0-9][a-zA-Z0-9._!,; +<>=~'"*()\[\]-]{0,511}""")
IGNORE = {".git", ".hg", ".svn"}


def is_link(entry: Path) -> bool:
    # Python 3.11 lacks Path.is_junction. A Windows reparse point can
    # otherwise redirect the snapshot operation to an unrelated location.
    flags = getattr(entry.lstat(), "st_file_attributes", 0)
    return entry.is_symlink() or bool(flags & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def dependencies(root: Path) -> dict:
    # Interpret only the top-level metadata for this distribution. Do not follow archives,
    # URLs, editable projects, package code, nested distributions or dependency file pointers.
    file = root / "PKG-INFO"
    if not file.is_file() or is_link(file) or file.stat().st_size > 4 * 1024 * 1024:
        raise ValueError("需要发行包根目录下的普通 PKG-INFO，最大 4 MiB")
    raw = file.read_bytes()
    info = BytesParser(policy=default).parsebytes(raw, headersonly=True)
    if info.defects or any(len(info.get_all(key, [])) != 1 for key in ("Name", "Version", "Metadata-Version")):
        raise ValueError("发行信息缺失或不唯一")
    if any(str(header).strip().lower() == "requires-dist" for header in info.get_all("Dynamic", [])):
        raise ValueError("依赖只能在构建期确定，请使用已配好的独立环境")
    result = []
    for index, value in enumerate(info.get_all("Requires-Dist", []), start=1):
        original = str(value)
        item = original.strip()
        if index > 256 or original != item or not DECLARATION.fullmatch(item) or re.search(r"\s-", item):
            raise ValueError("依赖项不受离线导入支持，第 " + str(index) + " 项。未执行安装")
        if item not in result:
            result.append(item)
    return dict(requirements=result, requires_python=str(info.get("Requires-Python", "")),
                metadata_sha256=sha256(raw).hexdigest())


def top(path: Path) -> Path:
    if not path.is_dir() or is_link(path):
        raise ValueError("选择非链接的工程目录")
    return path.resolve(strict=True)


def stage(source: Path, target: Path) -> dict:
    root = top(source)
    out = top(target.parent) / target.name
    if out == root or root in out.parents or out.exists() or out.is_symlink():
        raise ValueError("请在工程之外指定全新目录，已有目录不会被覆盖")
    metadata = dependencies(root)
    if not metadata["requirements"]:
        raise ValueError("发行元数据没有声明运行依赖，无需生成清单")
    if (root / "requirements.txt").exists() or (root / "requirements.txt").is_symlink():
        raise ValueError("工程已有 requirements.txt，请先直接使用原工程")
    digest = sha256()
    count = 0
    # Reserve the exact destination first. It is never reused on a partial failure.
    out.mkdir(mode=0o700)
    with tempfile.TemporaryDirectory(dir=out, prefix=".preparing-") as temporary:
        work = Path(temporary)
        for current, dirs, files in os.walk(root, followlinks=False, onerror=raise_io):
            base = Path(current)
            dst = work / base.relative_to(root)
            dst.mkdir(parents=True, exist_ok=True, mode=0o700)
            dirs[:] = sorted(d for d in dirs if d not in IGNORE)
            for name in dirs:
                entry = base / name
                if is_link(entry):
                    raise ValueError("工程包含目录链接，请提供普通源码快照")
            for name in sorted(files):
                if name in IGNORE:
                    continue
                entry = base / name
                if is_link(entry) or not stat.S_ISREG(entry.lstat().st_mode):
                    raise ValueError("工程包含链接或特殊文件，请提供普通源码快照")
                src_hash = sha256()
                with entry.open("rb") as stream, (dst / name).open("xb") as output:
                    while chunk := stream.read(1024 * 1024):
                        src_hash.update(chunk)
                        output.write(chunk)
                copy_hash = sha256()
                with (dst / name).open("rb") as stream:
                    while chunk := stream.read(1024 * 1024):
                        copy_hash.update(chunk)
                if copy_hash.digest() != src_hash.digest():
                    raise ValueError("复制校验失败")
                count += 1
                digest.update(entry.relative_to(root).as_posix().encode("utf8") + b"\0" + src_hash.digest())
        if dependencies(work) != metadata or dependencies(root) != metadata:
            raise ValueError("复制期间发行声明发生变化")
        payload = "\n".join(metadata["requirements"]) + "\n"
        with (work / "requirements.txt").open("x", encoding="utf8", newline="\n") as handle:
            handle.write(payload)
        # Keep the report outside the folder selected for learning.
        report = {"metadata_sha256": metadata["metadata_sha256"], "original_files": count,
                  "copy_digest": digest.hexdigest(), "declarations": len(metadata["requirements"]),
                  "requirements_sha256": sha256(payload.encode("utf8")).hexdigest()}
        with (out / "import-report.json").open("x", encoding="utf8") as handle:
            json.dump(report, handle, indent=2)
        work.rename(out / "project")
        return report


def raise_io(e: OSError) -> None:
    raise e


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description="按发行声明建立专家本机学习副本")
    parser.add_argument("source", type=Path)
    parser.add_argument("directory", type=Path, nargs="?")
    args = parser.parse_args()
    try:
        if args.directory:
            result = stage(args.source, args.directory)
        else:
            found = dependencies(top(args.source))
            result = {"metadata_sha256": found["metadata_sha256"], "declarations": len(found["requirements"]),
                      "requires_python": found["requires_python"], "existing": (args.source / "requirements.txt").exists()}
        print(json.dumps(result, ensure_ascii=False))
    except (ValueError, OSError) as exc:
        parser.exit(1, str(exc) + "\n")

