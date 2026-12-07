"""tests/test_upload_service.py：画布 Agent 附件上传 service 回归。

覆盖：
  - 正常保存：文件落盘、位于 uploads_dir 内、展示名与扩展名正确
  - 路径穿越文件名（../../evil.png）只保留 basename，仍落在 uploads_dir
  - 扩展名白名单：.mp3 / .exe / 无扩展名一律 UPLOAD_TYPE_INVALID
  - 空内容与超限（monkeypatch 上限，避免真分配 24MB）
  - resolve_upload_path：接受上传文件，拒绝 uploads_dir 外文件与不存在的文件
  - cleanup_old：保存时清理 7 天前的旧文件
"""
from __future__ import annotations

import os
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import upload_service  # noqa: E402
from bridge import workflow_service  # noqa: E402


@pytest.fixture
def iso_root(tmp_path):
    # 用临时目录做项目根，避免污染真实 data/uploads
    workflow_service.set_root(tmp_path)
    yield tmp_path


def test_save_upload_ok(iso_root):
    data = b"\x89PNG\r\n\x1a\nfake-image"
    saved = upload_service.save_agent_upload("季度报告.png", data, "image/png")

    path = Path(saved["path"])
    assert path.is_file()
    assert path.read_bytes() == data
    assert path.is_relative_to(upload_service.uploads_dir().resolve())
    assert path.suffix == ".png"
    assert saved["name"] == "季度报告.png"
    assert saved["size"] == len(data)
    assert saved["mime"] == "image/png"
    assert saved["id"] and saved["id"] in path.name


def test_save_upload_guesses_mime(iso_root):
    saved = upload_service.save_agent_upload("notes.txt", b"hi")
    assert saved["mime"] == "text/plain"


def test_save_upload_strips_traversal(iso_root):
    saved = upload_service.save_agent_upload("../../evil.png", b"x")
    path = Path(saved["path"])

    assert saved["name"] == "evil.png"
    assert path.parent == upload_service.uploads_dir().resolve()
    assert path.is_file()
    # 真实项目根下不应出现穿越产物
    assert not (iso_root.parent / "evil.png").exists()


@pytest.mark.parametrize("name", ["a.mp3", "a.exe", "README", "clip.mp4"])
def test_save_upload_rejects_bad_type(iso_root, name):
    with pytest.raises(upload_service.UploadError) as ei:
        upload_service.save_agent_upload(name, b"x")
    assert ei.value.code == "UPLOAD_TYPE_INVALID"


def test_save_upload_rejects_empty(iso_root):
    with pytest.raises(upload_service.UploadError) as ei:
        upload_service.save_agent_upload("a.txt", b"")
    assert ei.value.code == "UPLOAD_EMPTY"


def test_save_upload_rejects_too_large(iso_root, monkeypatch):
    monkeypatch.setattr(upload_service, "MAX_UPLOAD_BYTES", 8)
    with pytest.raises(upload_service.UploadError) as ei:
        upload_service.save_agent_upload("a.txt", b"x" * 9)
    assert ei.value.code == "UPLOAD_TOO_LARGE"
    # 超限不应留下任何文件
    root = upload_service.uploads_dir()
    assert not root.exists() or not any(root.iterdir())


def test_resolve_upload_path(iso_root):
    saved = upload_service.save_agent_upload("a.txt", b"hello")
    resolved = upload_service.resolve_upload_path(saved["path"])
    assert resolved == Path(saved["path"]).resolve()


def test_resolve_rejects_outside(iso_root):
    outside = iso_root / "outside.txt"
    outside.write_bytes(b"nope")
    with pytest.raises(upload_service.UploadError) as ei:
        upload_service.resolve_upload_path(str(outside))
    assert ei.value.code == "UPLOAD_PATH_INVALID"


def test_resolve_rejects_missing(iso_root):
    with pytest.raises(upload_service.UploadError) as ei:
        upload_service.resolve_upload_path(str(upload_service.uploads_dir() / "missing.txt"))
    assert ei.value.code == "UPLOAD_PATH_INVALID"


def test_cleanup_old_removes_expired(iso_root):
    root = upload_service.uploads_dir()
    root.mkdir(parents=True, exist_ok=True)
    old = root / "old.txt"
    fresh = root / "fresh.txt"
    old.write_bytes(b"old")
    fresh.write_bytes(b"fresh")
    stale = time.time() - 8 * 24 * 60 * 60
    os.utime(old, (stale, stale))

    upload_service.save_agent_upload("new.txt", b"new")

    assert not old.exists()
    assert fresh.exists()
