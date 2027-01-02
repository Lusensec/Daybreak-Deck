"""tests/test_backup_service.py：Gitee 备份 service 单测。

重点覆盖 v3.2.9 类型不匹配修复：Gitee contents API 的 200 响应体可能是
dict（单个文件）或 list（目录 / **路径不存在 → 200 + []**），run_backup /
restore_files 必须先归一化（_parse_contents）再取字段，不能直接对 list 调 .get()。
"""
from __future__ import annotations

import base64
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import backup_service as bs  # noqa: E402

_CFG = {
    "gitee_url": "https://gitee.com/o/r",
    "token": "t",
    "scope": ["workflows"],
    "include_secrets": False,
}


@pytest.fixture()
def iso_root(tmp_path, monkeypatch):
    """把备份配置与项目根指到临时目录，避免污染真实 config/ 与 data/。"""
    monkeypatch.setattr(bs, "_BACKUP_CONFIG_PATH", tmp_path / "config" / "backup.json")
    monkeypatch.setattr(bs, "_PROJECT_ROOT", tmp_path)
    (tmp_path / "data" / "workflows").mkdir(parents=True)
    (tmp_path / "data" / "workflows" / "a.json").write_text('{"a":1}', encoding="utf-8")
    return tmp_path


# ---- _parse_contents 归一化（dict / list / 不存在 / 异常形态）----

def test_parse_contents_dict_file():
    kind, payload = bs._parse_contents({"sha": "abc", "type": "file"})
    assert kind == "file" and payload["sha"] == "abc"


def test_parse_contents_empty_list_is_none():
    """Gitee 对不存在路径返回 200+[] → 归一化为 none（不存在），不是错误。"""
    kind, payload = bs._parse_contents([])
    assert kind == "none" and payload is None


def test_parse_contents_nonempty_list_is_dir():
    kind, payload = bs._parse_contents([{"type": "file", "path": "x"}])
    assert kind == "dir" and payload is None


def test_parse_contents_list_with_file_entries_is_dir():
    """对"具体文件路径"的查询，非空 list（哪怕元素是 file）即目录，不是单文件。"""
    kind, payload = bs._parse_contents([{"type": "file", "sha": "s1"}])
    assert kind == "dir" and payload is None


def test_parse_contents_bad_type():
    kind, payload = bs._parse_contents("string")
    assert kind == "bad" and payload is None


# ---- run_backup：Gitee contents 200 响应体类型归一化 ----

def test_run_backup_missing_file_200_empty_list_creates(monkeypatch, iso_root):
    """不存在文件 → Gitee 200+[]：应视为不存在→创建（sha 空），不能对 list 调 .get 崩溃。"""
    monkeypatch.setattr(bs, "load_config", lambda: dict(_CFG))
    calls: list = []

    def fake_get(path, token, owner, repo):
        calls.append(("get", path))
        return 200, []  # Gitee：路径不存在 → 200 + []

    def fake_put(owner, repo, path, b64, msg, token, sha=""):
        calls.append(("put", path, sha))
        return 201, {}

    monkeypatch.setattr(bs, "_gitee_get", fake_get)
    monkeypatch.setattr(bs, "_gitee_put_content", fake_put)
    r = bs.run_backup(None)
    assert r["ok"] is True
    puts = [c for c in calls if c[0] == "put"]
    assert puts and puts[0][2] == ""  # sha 空 → 创建


def test_run_backup_existing_file_sends_sha(monkeypatch, iso_root):
    """已存在文件 → Gitee 200 dict：带 sha 更新。"""
    monkeypatch.setattr(bs, "load_config", lambda: dict(_CFG))
    calls: list = []

    def fake_get(path, token, owner, repo):
        return 200, {"sha": "sha-exists", "type": "file"}

    def fake_put(owner, repo, path, b64, msg, token, sha=""):
        calls.append(sha)
        return 200, {}

    monkeypatch.setattr(bs, "_gitee_get", fake_get)
    monkeypatch.setattr(bs, "_gitee_put_content", fake_put)
    r = bs.run_backup(None)
    assert r["ok"] is True
    assert calls == ["sha-exists"]


def test_run_backup_directory_target_graceful(monkeypatch, iso_root):
    """目标路径是目录（200 非空 list）：优雅失败，不抛 AttributeError。"""
    monkeypatch.setattr(bs, "load_config", lambda: dict(_CFG))
    monkeypatch.setattr(bs, "_gitee_get", lambda *a, **k: (200, [{"type": "file", "path": "x"}]))
    r = bs.run_backup(None)
    assert r["ok"] is False and "目录" in r["message"]


def test_run_backup_bad_200_shape_graceful(monkeypatch, iso_root):
    """200 但响应体既非 dict 也非 list：优雅失败，不抛 AttributeError。"""
    monkeypatch.setattr(bs, "load_config", lambda: dict(_CFG))
    monkeypatch.setattr(bs, "_gitee_get", lambda *a, **k: (200, "weird"))
    r = bs.run_backup(None)
    assert r["ok"] is False and "形态异常" in r["message"]


# ---- restore_files：同类归一化 ----

def test_restore_missing_file_200_empty_list_graceful(monkeypatch, iso_root):
    """还原一个仓库中不存在的文件（Gitee 200+[]）：优雅失败，不抛 AttributeError。"""
    monkeypatch.setattr(bs, "load_config", lambda: {"gitee_url": _CFG["gitee_url"], "token": _CFG["token"]})
    monkeypatch.setattr(bs, "_gitee_get", lambda *a, **k: (200, []))
    r = bs.restore_files(["backups/daybreak-deck/data/workflows/a.json"], None)
    assert r["ok"] is False and "不存在" in r["message"]


def test_restore_writes_file(monkeypatch, iso_root):
    """正常还原：200 dict 带 content → base64 解码写回本地。"""
    payload = base64.b64encode(b'{"a":2}').decode()
    monkeypatch.setattr(bs, "load_config", lambda: {"gitee_url": _CFG["gitee_url"], "token": _CFG["token"]})
    monkeypatch.setattr(bs, "_gitee_get", lambda *a, **k: (200, {"content": payload, "type": "file"}))
    r = bs.restore_files(["backups/daybreak-deck/data/workflows/a.json"], None)
    assert r["ok"] is True and r["restored"] == 1
    assert (iso_root / "data" / "workflows" / "a.json").read_text(encoding="utf-8") == '{"a":2}'
