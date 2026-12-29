"""本地 Agent Skill 库：SKILL.md 解析、zip/文件夹导入、直接新建与删除。

目录结构：<项目根>/data/skills/<skill_id>/SKILL.md（可附带任意资源文件）。

SKILL.md 使用 YAML frontmatter 描述元信息，正文作为 Skill 指令：

    ---
    id: code-review
    name: 代码审查规范
    description: 适用于 MR/PR 评审与安全检查
    version: 1.0.0
    category: 开发
    author: 本地用户
    ---

    # 代码审查
    ...

Skill 只作为提示词内容注入 Agent，不会执行目录中的脚本。
"""
from __future__ import annotations

import io
import json
import os
import re
import shutil
import time
import uuid
import zipfile
from pathlib import Path

from . import workflow_service

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_FRONTMATTER_RE = re.compile(r"\A---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n)?", re.S)
_MAX_ZIP_BYTES = 50 * 1024 * 1024
_MAX_EXTRACT_BYTES = 200 * 1024 * 1024
_MAX_ZIP_ENTRIES = 5000
_MAX_RESOURCE_BYTES = 1024 * 1024


class SkillError(Exception):
    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


# ============================ 路径 ============================

def skills_dir() -> Path:
    """Skill 库根目录：<项目根>/data/skills。"""
    return workflow_service.project_root() / "data" / "skills"


def _skill_dir(skill_id) -> Path:
    key = str(skill_id or "").strip()
    if not _ID_RE.match(key):
        raise SkillError("SKILL_BAD_ID", f"非法 Skill ID：{skill_id!r}")
    return skills_dir() / key


# ============================ frontmatter ============================

def _unquote(value: str) -> str:
    text = value.strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in ("'", '"'):
        return text[1:-1]
    return text


def _parse_frontmatter(text: str) -> tuple[dict, str]:
    """解析简单 YAML frontmatter（key: value / | 块），返回 (meta, body)。"""
    match = _FRONTMATTER_RE.match(text)
    if not match:
        return {}, text
    meta: dict = {}
    lines = match.group(1).splitlines()
    index = 0
    while index < len(lines):
        line = lines[index]
        stripped = line.strip()
        index += 1
        if not stripped or stripped.startswith("#") or ":" not in line:
            continue
        key, value = line.split(":", 1)
        key = key.strip().lower()
        value = value.strip()
        if not key:
            continue
        if value in ("|", ">"):
            block = []
            while index < len(lines):
                current = lines[index]
                if current.strip() and not current.startswith((" ", "\t")):
                    break
                block.append(current.strip())
                index += 1
            meta[key] = ("\n" if value == "|" else " ").join(block).strip()
        else:
            meta[key] = _unquote(value)
    return meta, text[match.end():]


def _render_skill_md(meta: dict, body: str) -> str:
    lines = ["---"]
    for key in ("id", "name", "description", "version", "category", "author"):
        value = str(meta.get(key) or "").replace("\r", " ").replace("\n", " ").strip()
        if value:
            lines.append(f"{key}: {value}")
    lines.append("---")
    return "\n".join(lines) + "\n\n" + body.strip() + "\n"


# ============================ 读取 / 查询 ============================

def _read_market_meta(folder: Path) -> dict:
    """读取社区安装写入的 _market.json（本地 Skill 没有该文件）。"""
    path = folder / "_market.json"
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _read_skill(folder: Path, *, detail: bool = False) -> dict:
    md = folder / "SKILL.md"
    if not md.is_file():
        raise SkillError("SKILL_INVALID", f"Skill 目录缺少 SKILL.md：{folder.name}")
    try:
        text = md.read_text(encoding="utf-8")
    except OSError as e:
        raise SkillError("SKILL_INVALID", f"读取 SKILL.md 失败：{e}") from None
    meta, body = _parse_frontmatter(text)
    market = _read_market_meta(folder)
    files: list[str] = []
    if detail:
        for item in sorted(folder.rglob("*")):
            if item.is_file():
                rel = item.relative_to(folder).as_posix()
                if rel not in ("SKILL.md", "_market.json", "_meta.json"):
                    files.append(rel)
    stamp = ""
    try:
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(md.stat().st_mtime))
    except OSError:
        pass
    # 社区来源：displayName / summary / 版本以 _market.json 为准（SkillHub frontmatter 中 name 是英文）
    name = str(market.get("displayName") or "").strip() or str(meta.get("name") or "").strip()
    description = (str(market.get("summary") or "").strip()
                   or str(meta.get("description") or "").strip())
    version = (str(market.get("version") or "").strip()
               or str(meta.get("version") or "").strip() or "1.0.0")
    author = str(market.get("publisher") or "").strip() or str(meta.get("author") or "").strip()
    data = {
        "id": folder.name,
        "name": name or folder.name,
        "description": description,
        "version": version,
        "category": str(meta.get("category") or "").strip() or "未分类",
        "author": author or "本地用户",
        "updated_at": stamp,
        "file_count": len(files),
        "market": ({
            "slug": str(market.get("slug") or ""),
            "namespace": str(market.get("namespace") or ""),
            "version": str(market.get("version") or ""),
            "source": str(market.get("source") or "skillhub"),
            "homepage": str(market.get("homepage") or ""),
            "publisher": str(market.get("publisher") or ""),
            "requires_api_key": bool(market.get("requires_api_key")),
            "installed_at": str(market.get("installed_at") or ""),
        } if market else None),
    }
    if detail:
        data["content"] = body.strip()
        data["files"] = files
    return data


def list_skills() -> list:
    root = skills_dir()
    if not root.is_dir():
        return []
    out = []
    for folder in root.iterdir():
        if not folder.is_dir() or folder.name.startswith(".") or not _ID_RE.match(folder.name):
            continue
        try:
            out.append(_read_skill(folder))
        except SkillError:
            continue
    out.sort(key=lambda x: x["updated_at"], reverse=True)
    return out


def get_skill(skill_id) -> dict:
    folder = _skill_dir(skill_id)
    if not folder.is_dir():
        raise SkillError("SKILL_NOT_FOUND", f"Skill 不存在：{skill_id}")
    return _read_skill(folder, detail=True)


def skill_path(skill_id) -> Path:
    """Skill 安装目录的绝对路径（供 Agent 挂载后访问脚本/资源）。"""
    folder = _skill_dir(skill_id)
    if not folder.is_dir():
        raise SkillError("SKILL_NOT_FOUND", f"Skill 不存在：{skill_id}")
    return folder.resolve()


def read_skill_file(skill_id, rel_path) -> dict:
    """读取 Skill 目录内的文本资源文件（只读，禁止越出目录）。"""
    folder = _skill_dir(skill_id)
    if not folder.is_dir():
        raise SkillError("SKILL_NOT_FOUND", f"Skill 不存在：{skill_id}")
    text = str(rel_path or "").strip()
    if not text:
        raise SkillError("SKILL_BAD_PATH", "缺少文件路径")
    root = folder.resolve()
    try:
        target = (folder / text).resolve()
        target.relative_to(root)
    except (OSError, ValueError):
        raise SkillError("SKILL_BAD_PATH", f"文件超出 Skill 目录：{text}") from None
    if not target.is_file():
        raise SkillError("SKILL_FILE_NOT_FOUND", f"Skill 文件不存在：{text}")
    try:
        if target.stat().st_size > _MAX_RESOURCE_BYTES:
            raise SkillError("SKILL_FILE_TOO_LARGE", f"文件超过限制：{text}")
        content = target.read_text(encoding="utf-8")
    except SkillError:
        raise
    except (OSError, UnicodeDecodeError) as e:
        raise SkillError("SKILL_FILE_READ_FAILED", f"读取文件失败：{e}") from None
    return {"id": folder.name, "path": text, "content": content}


# ============================ 导入 ============================

def _find_skill_root(base: Path) -> Path:
    if (base / "SKILL.md").is_file():
        return base
    hits = [d for d in base.iterdir() if d.is_dir() and (d / "SKILL.md").is_file()]
    if len(hits) == 1:
        return hits[0]
    if len(hits) > 1:
        raise SkillError("SKILL_INVALID", "压缩包内包含多个 Skill，请一次只导入一个")
    raise SkillError("SKILL_INVALID", "未找到 SKILL.md")


def _extract_zip(zip_path: Path, dest: Path) -> None:
    try:
        size = zip_path.stat().st_size
    except OSError as e:
        raise SkillError("SKILL_IMPORT_FAILED", f"无法读取 Skill 包：{e}") from None
    if size > _MAX_ZIP_BYTES:
        raise SkillError("SKILL_IMPORT_FAILED", "Skill 包超过 50MB 限制")
    try:
        with zipfile.ZipFile(zip_path) as zf:
            infos = zf.infolist()
            if len(infos) > _MAX_ZIP_ENTRIES:
                raise SkillError("SKILL_IMPORT_FAILED", "Skill 包文件数量过多")
            total = sum(i.file_size for i in infos)
            if total > _MAX_EXTRACT_BYTES:
                raise SkillError("SKILL_IMPORT_FAILED", "Skill 包解压后超过 200MB 限制")
            for info in infos:
                target = (dest / info.filename).resolve()
                root = dest.resolve()
                if target != root and root not in target.parents:
                    raise SkillError("SKILL_IMPORT_FAILED",
                                     f"Skill 包包含非法路径：{info.filename}")
                if (info.external_attr >> 16) & 0o170000 == 0o120000:
                    raise SkillError("SKILL_IMPORT_FAILED",
                                     f"Skill 包不允许包含符号链接：{info.filename}")
            zf.extractall(dest)
    except zipfile.BadZipFile:
        raise SkillError("SKILL_IMPORT_FAILED", "不是有效的 zip 文件") from None


def import_skill(path) -> dict:
    """导入 Skill（zip 包或文件夹），同 ID 覆盖升级。"""
    src = Path(str(path or "")).expanduser()
    if not src.exists():
        raise SkillError("SKILL_IMPORT_FAILED", f"路径不存在：{path}")
    root = skills_dir()
    root.mkdir(parents=True, exist_ok=True)
    staging = root / f".import-{uuid.uuid4().hex}"
    staging.mkdir(parents=True, exist_ok=True)
    try:
        work = staging / "src"
        if src.is_dir():
            shutil.copytree(src, work)
        elif src.suffix.lower() == ".zip":
            work.mkdir(parents=True, exist_ok=True)
            _extract_zip(src, work)
        else:
            raise SkillError("SKILL_IMPORT_FAILED", "仅支持 .zip Skill 包或 Skill 文件夹")

        skill_root = _find_skill_root(work)
        meta, _body = _parse_frontmatter((skill_root / "SKILL.md").read_text(encoding="utf-8"))
        skill_id = str(meta.get("id") or "").strip() or skill_root.name
        if not _ID_RE.match(skill_id):
            raise SkillError(
                "SKILL_BAD_ID",
                f"无法确定 Skill ID：请在 SKILL.md frontmatter 中添加合法的 id（当前：{skill_id!r}）")

        target = root / skill_id
        backup = None
        if target.exists():
            backup = root / f".old-{skill_id}-{uuid.uuid4().hex}"
            os.replace(target, backup)
        try:
            os.replace(skill_root, target)
        except OSError:
            if backup and backup.exists() and not target.exists():
                os.replace(backup, target)
            raise
        if backup and backup.exists():
            shutil.rmtree(backup, ignore_errors=True)
        return {"ok": True, "skill": _read_skill(target, detail=True)}
    except SkillError:
        raise
    except OSError as e:
        raise SkillError("SKILL_IMPORT_FAILED", f"导入失败：{e}") from None
    finally:
        shutil.rmtree(staging, ignore_errors=True)


# ============================ 新建 / 编辑 / 删除 ============================

def save_skill(draft) -> dict:
    """直接新建或编辑 Skill：写回 data/skills/<id>/SKILL.md。"""
    if not isinstance(draft, dict):
        raise SkillError("SKILL_INVALID", "Skill 数据必须是对象")
    skill_id = str(draft.get("id") or "").strip()
    if not _ID_RE.match(skill_id):
        raise SkillError("SKILL_BAD_ID",
                         "Skill ID 只能包含字母、数字、下划线、短横线，长度 1-64")
    name = str(draft.get("name") or "").strip()
    if not name:
        raise SkillError("SKILL_INVALID", "请填写 Skill 名称")
    body = str(draft.get("body") or "").strip()
    if not body:
        raise SkillError("SKILL_INVALID", "请填写 Skill 指令正文")

    folder = _skill_dir(skill_id)
    create = bool(draft.get("create"))
    if create and folder.exists():
        raise SkillError("SKILL_EXISTS", f"Skill ID 已存在：{skill_id}")

    meta = {
        "id": skill_id,
        "name": name,
        "description": str(draft.get("description") or "").strip(),
        "version": str(draft.get("version") or "").strip() or "1.0.0",
        "category": str(draft.get("category") or "").strip() or "未分类",
        "author": str(draft.get("author") or "").strip() or "本地用户",
    }
    text = _render_skill_md(meta, body)
    folder.mkdir(parents=True, exist_ok=True)
    md = folder / "SKILL.md"
    tmp = folder / ".SKILL.md.tmp"
    try:
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, md)
    except OSError as e:
        tmp.unlink(missing_ok=True)
        raise SkillError("SKILL_SAVE_FAILED", f"保存 SKILL.md 失败：{e}") from None
    return _read_skill(folder, detail=True)


def delete_skill(skill_id) -> dict:
    folder = _skill_dir(skill_id)
    if folder.is_dir():
        shutil.rmtree(folder, ignore_errors=True)
    return {"ok": True}


# ============================ 模板 ============================

_TEMPLATE_SKILL = """---
id: example-skill
name: 示例 Skill
description: 描述这个 Skill 适用的场景与触发条件，便于 Agent 判断是否使用
version: 1.0.0
category: 示例
author: 本地用户
---

# 示例 Skill

把这里替换成给 Agent 的领域知识、操作规程或输出要求。

## 使用建议

- 写清楚适用范围和不适用范围；
- 给出具体步骤、检查项或模板；
- 不要在这里声明需要执行的脚本。
"""


def template_zip_bytes() -> bytes:
    """生成可直接下载的 Skill 模板 zip（根目录包含 SKILL.md）。"""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("daybreak-deck-skill/SKILL.md", _TEMPLATE_SKILL)
        zf.writestr(
            "daybreak-deck-skill/README.md",
            "# Daybreak Deck Skill 模板\n\n"
            "把整个 daybreak-deck-skill/ 目录压缩为 zip（SKILL.md 在根目录或唯一子目录内），"
            "在 Agent 节点详情 → Skill → 管理 → 导入 zip 包。\n",
        )
    return buf.getvalue()
