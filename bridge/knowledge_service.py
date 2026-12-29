"""本地知识检索 service：把配置的文件夹/文件作为只读知识来源。

首期范围（与 Agent Spec 第二期一致）：
  - 不做向量化、不做索引管理，直接扫描文本文件并按关键词打分；
  - 只读取节点配置的目录/文件，不越界读取其他路径；
  - 返回匹配片段、来源路径与行号，供 Agent 作为观察结果。

检索策略：
  - 英文/数字按词切分（长度 ≥ 2）；
  - 中文按二元组切分（词库无关，无需第三方依赖）；
  - 按词频加权打分，每个文件最多返回 2 个片段，避免单文件刷屏。

约束：
  - 单文件最大 1MB，最多扫描 2000 个文件，最多生成 5000 个片段；
  - 仅支持常见文本后缀，避免读取二进制文件；
  - 结果片段最长 700 字符。
"""
from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import sys
import tempfile
import uuid
from datetime import datetime
from pathlib import Path

# 项目根（bridge/knowledge_service.py → 上一级；frozen → exe 旁）
if getattr(sys, "frozen", False):
    _PROJECT_ROOT = Path(sys.executable).resolve().parent
else:
    _PROJECT_ROOT = Path(__file__).resolve().parent.parent

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

# 可检索的文本后缀（统一小写）
_TEXT_EXTENSIONS = {
    ".txt", ".md", ".markdown", ".rst",
    ".json", ".jsonl", ".csv", ".tsv",
    ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf",
    ".log", ".html", ".htm", ".xml",
    ".py", ".js", ".jsx", ".ts", ".tsx", ".css", ".scss", ".sql",
    ".sh", ".bat", ".ps1",
}

_SKIP_DIRS = {".git", ".svn", ".hg", "node_modules", "__pycache__", ".venv", "venv"}

_MAX_FILE_BYTES = 1024 * 1024
_MAX_FILES = 2000
_MAX_CHUNKS = 5000
_CHUNK_CHARS = 1200
_OVERLAP_LINES = 2
_SNIPPET_CHARS = 700
_DEFAULT_TOP_K = 5
_MAX_TOP_K = 10
_MAX_RESULTS_PER_FILE = 2
# 内容浏览（knowledge.read_file）单次返回上限：避免大文件卡死前端
_MAX_READ_CHARS = 100_000

_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_ASCII_WORD_RE = re.compile(r"[A-Za-z0-9_]+")


class KnowledgeError(Exception):
    """知识检索错误：code 供上层转成 AgentError / WorkflowError。"""

    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


def set_root(root) -> None:
    """覆写项目根（测试用临时目录）。"""
    global _PROJECT_ROOT
    _PROJECT_ROOT = Path(root)


# ============================ 路径与扫描 ============================

def _resolve(path_text: str) -> Path:
    """相对路径按项目根解析；不存在时抛出 KNOWLEDGE_PATH_NOT_FOUND。"""
    raw = str(path_text or "").strip()
    if not raw:
        raise KnowledgeError("KNOWLEDGE_PATH_INVALID", "知识来源路径不能为空")
    p = Path(raw).expanduser()
    if not p.is_absolute():
        p = _PROJECT_ROOT / p
    try:
        p = p.resolve()
    except OSError:
        raise KnowledgeError("KNOWLEDGE_PATH_INVALID", f"无法解析路径：{raw}") from None
    if not p.exists():
        raise KnowledgeError("KNOWLEDGE_PATH_NOT_FOUND", f"知识来源不存在：{raw}")
    return p


def _display_path(path: Path) -> str:
    """尽量输出相对项目根的路径，便于阅读与稳定引用。"""
    try:
        return path.relative_to(_PROJECT_ROOT).as_posix()
    except ValueError:
        return path.as_posix()


def _iter_files(paths: list) -> tuple[list, int]:
    """展开配置路径为文本文件列表；返回 (files, 是否因上限截断)。"""
    files: list = []
    seen: set = set()
    truncated = False
    for raw in paths:
        if not raw:
            continue
        target = _resolve(str(raw))
        if target.is_file():
            candidates = [target]
        else:
            candidates = []
            for p in target.rglob("*"):
                if len(files) + len(candidates) >= _MAX_FILES:
                    truncated = True
                    break
                if not p.is_file():
                    continue
                if any(part in _SKIP_DIRS for part in p.parts):
                    continue
                candidates.append(p)
        for p in candidates:
            key = str(p)
            if key in seen:
                continue
            seen.add(key)
            if p.suffix.lower() not in _TEXT_EXTENSIONS:
                continue
            try:
                if p.stat().st_size > _MAX_FILE_BYTES:
                    continue
            except OSError:
                continue
            files.append(p)
            if len(files) >= _MAX_FILES:
                truncated = True
                break
        if len(files) >= _MAX_FILES:
            break
    return files, truncated


def _read_text(path: Path) -> str:
    """按 UTF-8 读取，失败时回退 GB18030（兼容中文 Windows 文本）。"""
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    except UnicodeError:
        try:
            return path.read_text(encoding="gb18030", errors="replace")
        except (OSError, UnicodeError):
            return ""


def _split_chunks(text: str) -> list:
    """按行累积到约 1200 字符；相邻片段保留 2 行重叠。"""
    lines = text.splitlines()
    if not lines:
        return []
    out: list = []
    buffer: list = []
    start_line = 1
    size = 0
    for index, line in enumerate(lines, start=1):
        buffer.append(line)
        size += len(line) + 1
        if size >= _CHUNK_CHARS:
            out.append((start_line, index, "\n".join(buffer)))
            keep = buffer[-_OVERLAP_LINES:] if len(buffer) > _OVERLAP_LINES else []
            start_line = index - len(keep) + 1
            buffer = list(keep)
            size = sum(len(x) + 1 for x in buffer)
    if buffer:
        end_line = start_line + len(buffer) - 1
        out.append((start_line, end_line, "\n".join(buffer)))
    return out


# ============================ 打分与片段 ============================

def _query_terms(query: str) -> list:
    """查询词：ASCII 词 + 中文相邻二元组（去重保序）。"""
    text = str(query or "").strip()
    terms: list = []
    seen: set = set()

    def add(term: str, weight: float) -> None:
        if term not in seen:
            seen.add(term)
            terms.append((term, weight))

    for word in _ASCII_WORD_RE.findall(text):
        if len(word) >= 2:
            add(word.lower(), 2.0)
    cjk = "".join(_CJK_RE.findall(text))
    if len(cjk) == 1:
        add(cjk, 1.0)
    for i in range(len(cjk) - 1):
        add(cjk[i:i + 2], 1.0)
    return terms


def _score(text: str, terms: list, full_query: str) -> float:
    folded = text.casefold()
    score = 0.0
    for term, weight in terms:
        count = folded.count(term.casefold())
        if count:
            score += count * weight
    if full_query and len(full_query) >= 2:
        hits = folded.count(full_query.casefold())
        if hits:
            score += hits * 3.0
    return score


def _snippet(text: str, terms: list) -> str:
    """围绕首个命中词截取片段，避免只返回开头。"""
    folded = text.casefold()
    position = -1
    for term, _weight in terms:
        hit = folded.find(term.casefold())
        if hit >= 0 and (position < 0 or hit < position):
            position = hit
    if position < 0:
        position = 0
    half = _SNIPPET_CHARS // 2
    start = max(0, position - half)
    end = min(len(text), start + _SNIPPET_CHARS)
    start = max(0, end - _SNIPPET_CHARS)
    piece = text[start:end].strip()
    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(text) else ""
    return f"{prefix}{piece}{suffix}"


# ============================ 知识库注册表 ============================

def _config_path() -> Path:
    return _PROJECT_ROOT / "config" / "knowledge_bases.json"


def _load_config() -> list:
    try:
        data = json.loads(_config_path().read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return []
    if isinstance(data, dict):
        data = data.get("items")
    if not isinstance(data, list):
        return []
    return [item for item in data if isinstance(item, dict)]


def _save_config(items: list) -> None:
    path = _config_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".knowledge_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump({"items": items}, fh, ensure_ascii=False, indent=4)
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


# ---------------------------- 知识库分组注册表 ----------------------------

def _groups_path() -> Path:
    return _PROJECT_ROOT / "config" / "knowledge_groups.json"


def _load_groups() -> list:
    try:
        data = json.loads(_groups_path().read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return []
    if isinstance(data, dict):
        data = data.get("items")
    if not isinstance(data, list):
        return []
    out = []
    for g in data:
        if not isinstance(g, dict):
            continue
        gid = str(g.get("id") or "").strip()
        if not gid:
            continue
        order = g.get("order")
        out.append({
            "id": gid,
            "name": str(g.get("name") or "") or "未命名分组",
            "color": str(g.get("color") or ""),
            "order": int(order) if isinstance(order, int) else 0,
        })
    out.sort(key=lambda item: (item["order"], item["id"]))
    return out


def _save_groups(groups: list) -> None:
    path = _groups_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".knowledge_groups_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(groups, fh, ensure_ascii=False, indent=4)
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def _require_group(gid) -> str:
    """校验分组存在并返回归一 id；不存在抛 KNOWLEDGE_GROUP_NOT_FOUND。"""
    key = str(gid or "").strip()
    if not key or not any(g["id"] == key for g in _load_groups()):
        raise KnowledgeError("KNOWLEDGE_GROUP_NOT_FOUND", f"分组不存在：{gid}")
    return key


def list_groups() -> list:
    """返回知识库分组（按 order 升序），带出每组当前知识库数量。"""
    counts: dict = {}
    for item in _load_config():
        fid = str(item.get("folder_id") or "")
        if fid:
            counts[fid] = counts.get(fid, 0) + 1
    groups = _load_groups()
    for g in groups:
        g["count"] = counts.get(g["id"], 0)
    return groups


def create_group(name: str, color: str = "") -> dict:
    groups = _load_groups()
    gid = uuid.uuid4().hex
    order = max((g["order"] for g in groups), default=0) + 1
    group = {"id": gid, "name": str(name or "").strip() or "未命名分组",
             "color": str(color or ""), "order": order}
    groups.append(group)
    _save_groups(groups)
    group["count"] = 0
    return group


def _mutate_group(gid, **fields) -> dict:
    groups = _load_groups()
    key = str(gid or "").strip()
    for g in groups:
        if g["id"] == key:
            for k, v in fields.items():
                g[k] = v
            _save_groups(groups)
            return dict(g)
    raise KnowledgeError("KNOWLEDGE_GROUP_NOT_FOUND", f"分组不存在：{gid}")


def rename_group(gid, name: str) -> dict:
    return _mutate_group(gid, name=str(name or "").strip() or "未命名分组")


def set_group_color(gid, color: str = "") -> dict:
    return _mutate_group(gid, color=str(color or ""))


def reorder_groups(ordered_ids: list) -> list:
    """按给定 id 顺序重排；未列出的分组按原 order 追加在后。"""
    groups = _load_groups()
    id_order = [str(x) for x in (ordered_ids or [])]
    pos = {gid: i for i, gid in enumerate(id_order)}
    for i, g in enumerate(groups):
        p = pos.get(g["id"])
        g["order"] = p if p is not None else (len(id_order) + i)
    groups.sort(key=lambda item: item["order"])
    _save_groups(groups)
    return groups


def delete_group(gid) -> dict:
    """删除分组：从注册表移除，并把该组下所有知识库的 folder_id 置空（不删知识库）。"""
    target = _require_group(gid)
    _save_groups([g for g in _load_groups() if g["id"] != target])
    items = _load_config()
    cleared = 0
    for item in items:
        if str(item.get("folder_id") or "") == target:
            item["folder_id"] = ""
            cleared += 1
    if cleared:
        _save_config(items)
    return {"ok": True, "id": target, "cleared": cleared}


def move_base(base_id, folder_id) -> dict:
    """把知识库移入指定分组（folder_id 为空表示移出分组）。"""
    key = str(base_id or "").strip()
    folder = str(folder_id or "").strip()
    items = _load_config()
    target = next((x for x in items if str(x.get("id") or "") == key), None)
    if target is None:
        raise KnowledgeError("KNOWLEDGE_BASE_NOT_FOUND", f"知识库不存在：{key}")
    if folder:
        _require_group(folder)
    target["folder_id"] = folder
    _save_config(items)
    return target


# ---------------------------- 列表与统计 ----------------------------

def _base_stats(path_text: str) -> tuple:
    """统计知识库可检索文本文件数与最新修改时间（异常退化为 0 / ""）。"""
    try:
        files, _truncated = _iter_files([str(path_text or "")])
    except Exception:
        return 0, ""
    count = 0
    latest = 0.0
    for p in files:
        try:
            mtime = p.stat().st_mtime
        except OSError:
            continue
        count += 1
        if mtime > latest:
            latest = mtime
    if count == 0 or latest <= 0:
        return count, ""
    try:
        stamp = datetime.fromtimestamp(latest).isoformat(timespec="seconds")
    except (OSError, OverflowError, ValueError):
        stamp = ""
    return count, stamp


def list_bases() -> list:
    """返回知识库列表（按名称排序），补充分组、文件数与更新时间。"""
    out = []
    for item in _load_config():
        entry = dict(item)
        entry["folder_id"] = str(entry.get("folder_id") or "")
        file_count, updated_at = _base_stats(str(entry.get("path") or ""))
        entry["file_count"] = file_count
        entry["updated_at"] = updated_at
        out.append(entry)
    out.sort(key=lambda item: str(item.get("name") or ""))
    return out


def save_base(item) -> dict:
    """新增或更新知识库；路径必须真实存在。"""
    if not isinstance(item, dict):
        raise KnowledgeError("KNOWLEDGE_BASE_INVALID", "知识库数据必须是对象")
    name = str(item.get("name") or "").strip()
    raw_path = str(item.get("path") or "").strip()
    if not name:
        raise KnowledgeError("KNOWLEDGE_BASE_INVALID", "知识库名称不能为空")
    target = _resolve(raw_path)
    base_id = str(item.get("id") or "").strip()
    if base_id and not _ID_RE.match(base_id):
        raise KnowledgeError("KNOWLEDGE_BASE_INVALID", f"非法知识库 ID：{base_id!r}")
    items = _load_config()
    if not base_id:
        # 新增条目按名称幂等：同名已存在时复用旧条目（更新而非再建一条），
        # 避免前端重复提交/快速多点「保存」产生多条同名记录
        for old in items:
            if str(old.get("name") or "") == name:
                base_id = str(old.get("id") or "")
                break
    if not base_id:
        base_id = f"kb_{secrets.token_hex(6)}"
        while any(str(x.get("id") or "") == base_id for x in items):
            base_id = f"kb_{secrets.token_hex(6)}"
    old_entry = next((x for x in items if str(x.get("id") or "") == base_id), None)
    # 编辑元数据时未显式传 folder_id 则保留原分组，避免保存后丢分组
    if "folder_id" in item:
        folder = str(item.get("folder_id") or "").strip()
        if folder:
            _require_group(folder)
    else:
        folder = str((old_entry or {}).get("folder_id") or "")
    entry = {
        "id": base_id,
        "name": name,
        "path": target.as_posix(),
        "type": "folder" if target.is_dir() else "file",
        "description": str(item.get("description") or "").strip(),
        "folder_id": folder,
    }
    # 本地副本库（目录在 data/knowledge 内）保留 local 标记，编辑后删除/导入仍按本地库处理
    if is_local_copy(str(target)):
        entry["local"] = True
    replaced = False
    for index, old in enumerate(items):
        if str(old.get("id") or "") == base_id:
            items[index] = entry
            replaced = True
            break
    if not replaced:
        items.append(entry)
    _save_config(items)
    return entry


def delete_base(base_id, purge: bool = False) -> dict:
    base_id = str(base_id or "").strip()
    items = _load_config()
    entry = next((x for x in items if str(x.get("id") or "") == base_id), None)
    if entry is None:
        raise KnowledgeError("KNOWLEDGE_BASE_NOT_FOUND", f"知识库不存在：{base_id}")
    remaining = [x for x in items if str(x.get("id") or "") != base_id]
    _save_config(remaining)
    if purge:
        _purge_local_copy(entry)
    return {"ok": True, "id": base_id}


# ============================ 本地副本导入 ============================

def knowledge_dir() -> Path:
    """本地知识库副本目录（data/knowledge/）。"""
    return _PROJECT_ROOT / "data" / "knowledge"


def is_local_copy(path_text: str) -> bool:
    """判断知识库路径是否落在本地副本目录内。"""
    try:
        target = Path(str(path_text or "")).resolve()
    except OSError:
        return False
    try:
        target.relative_to(knowledge_dir().resolve())
    except ValueError:
        return False
    return target.exists()


def _purge_local_copy(entry: dict) -> None:
    """删除本地副本（仅当路径确实落在 data/knowledge 内，避免误删用户目录）。"""
    target = Path(str(entry.get("path") or ""))
    try:
        resolved = target.resolve()
        resolved.relative_to(knowledge_dir().resolve())
    except (OSError, ValueError):
        return
    if resolved.is_dir():
        shutil.rmtree(resolved, ignore_errors=True)


def _copy_text_files(src_dir: Path, dest_dir: Path) -> int:
    """只复制可检索的文本文件（跳过 _SKIP_DIRS 与二进制），保留相对目录结构。"""
    count = 0
    for item in src_dir.rglob("*"):
        if not item.is_file():
            continue
        if any(part in _SKIP_DIRS for part in item.parts):
            continue
        if item.suffix.lower() not in _TEXT_EXTENSIONS:
            continue
        try:
            if item.stat().st_size > _MAX_FILE_BYTES:
                continue
        except OSError:
            continue
        target = dest_dir / item.relative_to(src_dir)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(item, target)
        count += 1
    return count


def import_into(base_id, source) -> dict:
    """往已存在的本地知识库 <base_id> 追加导入 文件 / 文件夹 / zip。

    合并语义：同名文件被新内容覆盖，不同名与既有文件保留；
    仅复制可检索文本文件（跳过 _SKIP_DIRS 与二进制），源文件删除不影响使用。
    目标必须是本地库（目录落在 data/knowledge 内），引用型外部库只读、不接受导入。
    """
    base_id = str(base_id or "").strip()
    entry = _base_entry(base_id)
    target = _resolve(str(entry.get("path") or ""))
    # 仅允许向本地库追加（目录确在 data/knowledge 内），避免误写用户外部目录
    try:
        target.resolve().relative_to(knowledge_dir().resolve())
    except (OSError, ValueError):
        raise KnowledgeError("KNOWLEDGE_IMPORT_FAILED",
                             "只能向本地知识库导入（目录需在 data/knowledge 内）")
    target.mkdir(parents=True, exist_ok=True)

    src = Path(str(source or "")).expanduser()
    if not src.exists():
        raise KnowledgeError("KNOWLEDGE_IMPORT_FAILED", f"源路径不存在：{source}")

    if src.is_dir():
        count = _copy_text_files(src, target)
    elif src.suffix.lower() == ".zip":
        from . import skill_service
        raw = knowledge_dir() / f".zip-{uuid.uuid4().hex}"
        raw.mkdir(parents=True, exist_ok=True)
        try:
            try:
                skill_service._extract_zip(src, raw)
            except skill_service.SkillError as e:
                raise KnowledgeError("KNOWLEDGE_IMPORT_FAILED",
                                     f"zip 包无效：{e.message}") from None
            count = _copy_text_files(raw, target)
        finally:
            shutil.rmtree(raw, ignore_errors=True)
    else:
        if src.is_file():
            # 单文件导入：校验为可检索文本且不超过大小上限
            if src.suffix.lower() not in _TEXT_EXTENSIONS:
                raise KnowledgeError("KNOWLEDGE_IMPORT_FAILED",
                                     f"不支持的文本格式：{src.suffix}")
            try:
                if src.stat().st_size > _MAX_FILE_BYTES:
                    raise KnowledgeError("KNOWLEDGE_IMPORT_FAILED",
                                         f"文件超过 {_MAX_FILE_BYTES // 1024 // 1024}MB 上限，无法导入")
            except OSError:
                pass
            shutil.copy2(src, target / src.name)
            count = 1
        else:
            raise KnowledgeError("KNOWLEDGE_IMPORT_FAILED",
                                 "仅支持文件、文件夹或 .zip 知识库包")

    if count == 0:
        raise KnowledgeError("KNOWLEDGE_IMPORT_FAILED",
                             "源内没有可检索的文本文件"
                             f"（后缀见 _TEXT_EXTENSIONS，单文件 ≤{_MAX_FILE_BYTES // 1024 // 1024}MB）")

    # 追加后刷新条目（路径归一 + local 标记；名称/描述保持不变）
    items = _load_config()
    for index, old in enumerate(items):
        if str(old.get("id") or "") == base_id:
            items[index] = dict(old)
            items[index]["path"] = target.as_posix()
            items[index]["local"] = True
            break
    _save_config(items)
    return {"ok": True, "base": _base_entry(base_id), "files": count}


def create_base(name: str, description: str = "", folder_id: str = "") -> dict:
    """新建空知识库：在 data/knowledge/<id>/ 建本地副本目录并登记条目。

    与导入一致（local=True），后续往该目录放文本文件即可被检索；
    删除时带 purge 会一并清除本地副本。
    """
    name = str(name or "").strip()
    if not name:
        raise KnowledgeError("KNOWLEDGE_BASE_INVALID", "知识库名称不能为空")
    folder = str(folder_id or "").strip()
    if folder:
        _require_group(folder)
    items = _load_config()
    used = {str(x.get("name") or "") for x in items}
    final = name
    suffix = 2
    while final in used:
        final = f"{name} {suffix}"
        suffix += 1
    base_id = f"kb_{secrets.token_hex(6)}"
    while any(str(x.get("id") or "") == base_id for x in items):
        base_id = f"kb_{secrets.token_hex(6)}"

    target = knowledge_dir() / base_id
    target.mkdir(parents=True, exist_ok=True)
    entry = {
        "id": base_id,
        "name": final,
        "path": target.as_posix(),
        "type": "folder",
        "description": str(description or "").strip(),
        "local": True,
        "folder_id": folder,
    }
    items.append(entry)
    _save_config(items)
    return {"ok": True, "base": entry, "files": 0}


def base_paths(ids) -> list:
    """把知识库 ID 解析为路径；任一 ID 不存在时抛错，避免静默少挂载。"""
    if isinstance(ids, str):
        ids = [ids]
    if not isinstance(ids, list):
        return []
    by_id = {str(item.get("id") or ""): item for item in _load_config()}
    paths: list = []
    missing: list = []
    for raw in ids:
        key = str(raw or "").strip()
        if not key:
            continue
        item = by_id.get(key)
        if not item:
            missing.append(key)
            continue
        path = str(item.get("path") or "").strip()
        if path:
            paths.append(path)
    if missing:
        raise KnowledgeError("KNOWLEDGE_BASE_NOT_FOUND",
                             f"知识库不存在：{', '.join(missing)}")
    return paths


def _base_entry(base_id: str) -> dict:
    """按 ID 取知识库配置项，不存在即抛错（避免静默返回空）。"""
    key = str(base_id or "").strip()
    if not key:
        raise KnowledgeError("KNOWLEDGE_BASE_INVALID", "缺少知识库 ID")
    for item in _load_config():
        if str(item.get("id") or "") == key:
            return item
    raise KnowledgeError("KNOWLEDGE_BASE_NOT_FOUND", f"知识库不存在：{key}")


def _resolve_in_base(base: dict, rel: str, must_exist: bool = True) -> Path:
    """把请求路径解析到知识库根目录内，拒绝越界与非文本文件。"""
    root = _resolve(str(base.get("path") or ""))
    rel_text = str(rel or "").strip()
    if not rel_text:
        raise KnowledgeError("KNOWLEDGE_FILE_INVALID", "缺少文件路径")
    target = (root / rel_text).resolve()
    if must_exist and not target.is_file():
        raise KnowledgeError("KNOWLEDGE_FILE_NOT_FOUND",
                             f"文件不存在或不是文件：{rel_text}")
    try:
        target.relative_to(root)
    except ValueError:
        raise KnowledgeError("KNOWLEDGE_FILE_INVALID",
                             "文件路径超出知识库范围") from None
    if target.suffix.lower() not in _TEXT_EXTENSIONS:
        raise KnowledgeError("KNOWLEDGE_FILE_INVALID",
                             f"不支持的文本格式：{target.suffix}")
    if must_exist:
        try:
            if target.stat().st_size > _MAX_FILE_BYTES:
                raise KnowledgeError("KNOWLEDGE_FILE_TOO_LARGE",
                                     "文件超过 1MB 上限，无法浏览")
        except OSError:
            pass
    return target


def list_base_files(base_id: str) -> dict:
    """列知识库内的文本文件（管理弹窗内容浏览用，复用检索的展开/过滤规则）。"""
    base = _base_entry(base_id)
    files, truncated = _iter_files([str(base.get("path") or "")])
    root = _resolve(str(base.get("path") or ""))
    entries = []
    for p in files:
        try:
            rel = p.relative_to(root).as_posix()
        except ValueError:
            rel = p.name
        try:
            size = p.stat().st_size
        except OSError:
            size = 0
        entries.append({
            "path": rel,
            "name": p.name,
            "size": size,
            "suffix": p.suffix.lower().lstrip("."),
        })
    return {"files": entries, "count": len(entries), "truncated": truncated}


def read_base_file(base_id: str, rel_path: str) -> dict:
    """读知识库内单个文本文件的全文（超限截断，返回 truncated 标记）。"""
    base = _base_entry(base_id)
    target = _resolve_in_base(base, rel_path)
    text = _read_text(target)
    truncated = len(text) > _MAX_READ_CHARS
    return {
        "path": str(rel_path or "").strip(),
        "content": text[:_MAX_READ_CHARS],
        "chars": len(text),
        "truncated": truncated,
    }


def save_base_file(base_id: str, rel_path: str, content: str) -> dict:
    """把编辑后的内容写回知识库内的文本文件（仅本地库；路径防越界；限大小）。"""
    base = _base_entry(base_id)
    if base.get("local") is not True:
        raise KnowledgeError("KNOWLEDGE_FILE_INVALID", "只能修改本地知识库的文件")
    target = _resolve_in_base(base, rel_path)   # 校验落在库内、文本后缀、且是已存在文件
    text = str(content or "")
    if len(text.encode("utf-8")) > _MAX_FILE_BYTES:
        raise KnowledgeError("KNOWLEDGE_FILE_TOO_LARGE",
                             f"内容超过 {_MAX_FILE_BYTES // 1024 // 1024}MB，无法保存")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")
    return {"ok": True, "path": str(rel_path or "").strip(), "chars": len(text)}


def writable_bases(ids) -> list:
    """返回指定知识库 ID 中本地可写的库（外部引用库不含在内）；ID 不存在即抛错。

    返回 [{"id", "name"}]，供 Agent knowledge_write 工具挂载与枚举。
    """
    if isinstance(ids, str):
        ids = [ids]
    if not isinstance(ids, list):
        return []
    by_id = {str(item.get("id") or ""): item for item in _load_config()}
    out: list = []
    missing: list = []
    for raw in ids:
        key = str(raw or "").strip()
        if not key:
            continue
        item = by_id.get(key)
        if not item:
            missing.append(key)
            continue
        if item.get("local") is True:
            out.append({"id": key, "name": str(item.get("name") or key)})
    if missing:
        raise KnowledgeError("KNOWLEDGE_BASE_NOT_FOUND",
                             f"知识库不存在：{', '.join(missing)}")
    return out


def agent_write_file(base_id: str, rel_path: str, content: str) -> dict:
    """Agent knowledge_write 工具：向知识库写新建文件或覆盖已有文件。

    仅本地副本库可写（外部引用库只读）；路径防越界、文本后缀白名单、限 1MB，
    子目录自动创建。
    """
    base = _base_entry(base_id)
    if base.get("local") is not True:
        raise KnowledgeError("KNOWLEDGE_BASE_READ_ONLY",
                             "外部引用知识库为只读，无法写入")
    target = _resolve_in_base(base, rel_path, must_exist=False)
    text = str(content or "")
    if len(text.encode("utf-8")) > _MAX_FILE_BYTES:
        raise KnowledgeError("KNOWLEDGE_FILE_TOO_LARGE",
                             f"内容超过 {_MAX_FILE_BYTES // 1024 // 1024}MB，无法保存")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")
    root = _resolve(str(base.get("path") or ""))
    try:
        rel_out = target.relative_to(root).as_posix()
    except ValueError:
        rel_out = str(rel_path or "").strip()
    return {"ok": True, "base_id": str(base_id).strip(), "path": rel_out,
            "chars": len(text)}


# ============================ 对外 API ============================

def search(paths, query: str, top_k=5) -> dict:
    """在配置路径内检索关键词，返回按相关度排序的片段列表。"""
    if isinstance(paths, str):
        paths = [paths]
    if not isinstance(paths, list) or not [p for p in paths if str(p or "").strip()]:
        raise KnowledgeError("KNOWLEDGE_NO_SOURCE", "未配置知识来源目录")
    text = str(query or "").strip()
    if not text:
        raise KnowledgeError("KNOWLEDGE_QUERY_EMPTY", "检索关键词不能为空")
    try:
        limit = int(float(top_k))
    except (TypeError, ValueError):
        limit = _DEFAULT_TOP_K
    limit = max(1, min(_MAX_TOP_K, limit))

    terms = _query_terms(text)
    files, truncated = _iter_files(paths)
    candidates: list = []
    chunk_count = 0
    for file_path in files:
        content = _read_text(file_path)
        if not content:
            continue
        for start_line, end_line, chunk in _split_chunks(content):
            chunk_count += 1
            if chunk_count > _MAX_CHUNKS:
                truncated = True
                break
            score = _score(chunk, terms, text)
            if score <= 0:
                continue
            candidates.append({
                "path": _display_path(file_path),
                "start_line": start_line,
                "end_line": end_line,
                "score": round(score, 2),
                "snippet": _snippet(chunk, terms),
            })
        if chunk_count > _MAX_CHUNKS:
            break

    candidates.sort(key=lambda item: (-item["score"], item["path"], item["start_line"]))
    results: list = []
    per_file: dict = {}
    for item in candidates:
        used = per_file.get(item["path"], 0)
        if used >= _MAX_RESULTS_PER_FILE:
            continue
        per_file[item["path"]] = used + 1
        results.append(item)
        if len(results) >= limit:
            break
    return {
        "query": text,
        "results": results,
        "scanned_files": len(files),
        "truncated": truncated,
    }


def tool_schema() -> dict:
    """OpenAI function schema：知识检索工具。"""
    return {
        "type": "function",
        "function": {
            "name": "knowledge_search",
            "description": "在节点配置的本地知识目录中检索关键词，返回匹配片段与来源路径。",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "检索关键词或问题"},
                    "top_k": {
                        "type": "integer",
                        "description": "返回片段数量，默认 5，范围 1-10",
                        "default": _DEFAULT_TOP_K,
                    },
                },
                "required": ["query"],
            },
        },
    }
