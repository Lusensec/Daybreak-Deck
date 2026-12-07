"""画布 Agent 附件上传 service：data/uploads/agent/ 的落盘、清洗与路径校验。

存储约定：
  - 根目录取 workflow_service.project_root()（测试可用 set_root 覆写，避免污染真实 data/）
  - 每个附件存为 <uuid4 hex>_<清洗后的 stem><小写扩展名>，uuid 前缀避免同名覆盖
  - 原子写入：tempfile.mkstemp + os.replace，与 workflow_service 的落盘约定一致
  - 每次保存后顺带清理 7 天前的旧文件，失败静默（清理不是主流程）

错误码：
  UPLOAD_EMPTY / UPLOAD_TOO_LARGE / UPLOAD_TYPE_INVALID / UPLOAD_PATH_INVALID

安全边界：
  - 展示名只保留 basename，存储 stem 只保留 [A-Za-z0-9_-]，中文/特殊字符退化为 file
  - 扩展名白名单：图片 / 文本 / pdf / Office；音频、视频、可执行文件与未知类型一律拒绝
  - resolve_upload_path 只接受位于 uploads_dir 内的已存在文件，防任意路径读取
"""
from __future__ import annotations

import mimetypes
import os
import re
import tempfile
import time
import uuid
from pathlib import Path

from .workflow_service import project_root

# 前端单聊天附件限制 20MB，服务端留 4MB 余量
MAX_UPLOAD_BYTES = 24 * 1024 * 1024

# 附件保留天数：超期文件在下次保存时清理
_RETENTION_S = 7 * 24 * 60 * 60

# 扩展名白名单（小写，含点）
_ALLOWED_EXTS = frozenset({
    # 图片
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp",
    # 文本
    ".txt", ".md", ".json", ".csv", ".yaml", ".yml", ".log",
    # 文档
    ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
})

# 存储 stem 白名单：只保留 ASCII 安全字符
_STEM_RE = re.compile(r"[^A-Za-z0-9_-]")
_STEM_MAX = 48


class UploadError(Exception):
    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


def uploads_dir() -> Path:
    """附件目录：<项目根>/data/uploads/agent。"""
    return project_root() / "data" / "uploads" / "agent"


def _split_name(name) -> "tuple[str, str, str]":
    """拆出 (展示名, 存储 stem, 小写扩展名)，展示名只保留 basename。"""
    base = Path(str(name or "").replace("\\", "/")).name
    if not base:
        base = "file"
    suffix = Path(base).suffix.lower()
    stem = _STEM_RE.sub("", Path(base).stem)[:_STEM_MAX]
    if not stem:
        stem = "file"
    return base, stem, suffix


def cleanup_old() -> None:
    """删除 uploads_dir 下 mtime 超过 7 天的文件；任何异常都忽略。"""
    try:
        root = uploads_dir()
        if not root.is_dir():
            return
        cutoff = time.time() - _RETENTION_S
        for item in root.iterdir():
            try:
                if item.is_file() and item.stat().st_mtime < cutoff:
                    item.unlink()
            except OSError:
                continue
    except OSError:
        return


def save_agent_upload(name, data, mime: str = "") -> dict:
    """保存一个附件并返回 {id, name, path, size, mime}。

    name 为原始展示名（可以是带路径的字符串，存储前只取 basename）；
    data 为原始字节；mime 为空时按存储文件名猜测。
    """
    if not isinstance(data, (bytes, bytearray)) or not data:
        raise UploadError("UPLOAD_EMPTY", "附件内容为空")
    size = len(data)
    if size > MAX_UPLOAD_BYTES:
        raise UploadError("UPLOAD_TOO_LARGE", f"附件超过 {MAX_UPLOAD_BYTES} 字节上限")

    display_name, stem, suffix = _split_name(name)
    if suffix not in _ALLOWED_EXTS:
        raise UploadError("UPLOAD_TYPE_INVALID", f"不支持的附件类型：{suffix or '无扩展名'}")

    uid = uuid.uuid4().hex
    root = uploads_dir()
    target = root / f"{uid}_{stem}{suffix}"
    root.mkdir(parents=True, exist_ok=True)

    # 原子写：同目录临时文件 → os.replace，失败清理临时文件
    fd, tmp = tempfile.mkstemp(dir=str(root), prefix=".upload_")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(tmp, target)
    except Exception:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
        raise

    resolved = target.resolve()
    cleanup_old()
    return {
        "id": uid,
        "name": display_name,
        "path": str(resolved),
        "size": size,
        "mime": mime or mimetypes.guess_type(str(target))[0] or "application/octet-stream",
    }


def resolve_upload_path(value) -> Path:
    """把前端回传的路径解析为 uploads_dir 内的真实文件，否则抛 UPLOAD_PATH_INVALID。"""
    try:
        target = Path(str(value or "")).resolve()
    except (OSError, ValueError):
        raise UploadError("UPLOAD_PATH_INVALID", f"无效的附件路径：{value}") from None
    root = uploads_dir().resolve()
    if not target.is_relative_to(root) or not target.is_file():
        raise UploadError("UPLOAD_PATH_INVALID", f"附件路径不在上传目录内：{value}")
    return target
