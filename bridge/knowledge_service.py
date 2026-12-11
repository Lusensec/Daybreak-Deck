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
import tempfile
import uuid
from pathlib import Path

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


def list_bases() -> list:
    """返回知识库列表（按名称排序）。"""
    return sorted(_load_config(), key=lambda item: str(item.get("name") or ""))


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
    entry = {
        "id": base_id,
        "name": name,
        "path": target.as_posix(),
        "type": "folder" if target.is_dir() else "file",
        "description": str(item.get("description") or "").strip(),
    }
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


def import_base(name, source, description: str = "") -> dict:
    """导入知识库（文件 / 文件夹 / zip）：仅复制可检索的文本文件到 data/knowledge/<id>。

    复制完成后检索与源文件解耦；源文件删除不影响使用。
    同名知识库重复导入 = 原子覆盖升级。
    """
    name = str(name or "").strip()
    if not name:
        raise KnowledgeError("KNOWLEDGE_BASE_INVALID", "知识库名称不能为空")
    src = Path(str(source or "")).expanduser()
    if not src.exists():
        raise KnowledgeError("KNOWLEDGE_IMPORT_FAILED", f"源路径不存在：{source}")

    root = knowledge_dir()
    root.mkdir(parents=True, exist_ok=True)

    # 同名幂等：复用已有条目 ID（升级覆盖），否则新建
    items = _load_config()
    base_id = ""
    for old in items:
        if str(old.get("name") or "") == name:
            base_id = str(old.get("id") or "")
            break
    if not base_id:
        base_id = f"kb_{secrets.token_hex(6)}"
        while any(str(x.get("id") or "") == base_id for x in items):
            base_id = f"kb_{secrets.token_hex(6)}"

    target = root / base_id
    staging = root / f".import-{uuid.uuid4().hex}"
    staging.mkdir(parents=True, exist_ok=True)
    work = staging / "content"
    try:
        work.mkdir(parents=True, exist_ok=True)
        if src.is_dir():
            count = _copy_text_files(src, work)
        elif src.suffix.lower() == ".zip":
            from . import skill_service
            raw = staging / "raw"
            raw.mkdir(parents=True, exist_ok=True)
            try:
                skill_service._extract_zip(src, raw)
            except skill_service.SkillError as e:
                raise KnowledgeError("KNOWLEDGE_IMPORT_FAILED",
                                     f"zip 包无效：{e.message}") from None
            count = _copy_text_files(raw, work)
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
                shutil.copy2(src, work / src.name)
                count = 1
            else:
                raise KnowledgeError("KNOWLEDGE_IMPORT_FAILED",
                                     "仅支持文件、文件夹或 .zip 知识库包")
        if count == 0:
            raise KnowledgeError("KNOWLEDGE_IMPORT_FAILED",
                                 "源内没有可检索的文本文件"
                                 f"（后缀见 _TEXT_EXTENSIONS，单文件 ≤{_MAX_FILE_BYTES // 1024 // 1024}MB）")

        backup = None
        if target.exists():
            backup = root / f".old-{base_id}-{uuid.uuid4().hex}"
            os.replace(target, backup)
        try:
            os.replace(work, target)
        except OSError as e:
            if backup is not None and backup.exists() and not target.exists():
                os.replace(backup, target)
            raise KnowledgeError("KNOWLEDGE_IMPORT_FAILED", f"导入失败：{e}") from None
        if backup is not None and backup.exists():
            shutil.rmtree(backup, ignore_errors=True)

        entry = {
            "id": base_id,
            "name": name,
            "path": target.as_posix(),
            "type": "folder",
            "description": str(description or "").strip(),
            "local": True,
        }
        replaced = False
        for index, old in enumerate(items):
            if str(old.get("id") or "") == base_id:
                items[index] = entry
                replaced = True
                break
        if not replaced:
            items.append(entry)
        _save_config(items)
        return {"ok": True, "base": entry, "files": count}
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def create_base(name: str, description: str = "") -> dict:
    """新建空知识库：在 data/knowledge/<id>/ 建本地副本目录并登记条目。

    与导入一致（local=True），后续往该目录放文本文件即可被检索；
    删除时带 purge 会一并清除本地副本。
    """
    name = str(name or "").strip()
    if not name:
        raise KnowledgeError("KNOWLEDGE_BASE_INVALID", "知识库名称不能为空")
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


def _resolve_in_base(base: dict, rel: str) -> Path:
    """把请求路径解析到知识库根目录内，拒绝越界与非文本文件。"""
    root = _resolve(str(base.get("path") or ""))
    rel_text = str(rel or "").strip()
    if not rel_text:
        raise KnowledgeError("KNOWLEDGE_FILE_INVALID", "缺少文件路径")
    target = (root / rel_text).resolve()
    if not target.is_file():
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
