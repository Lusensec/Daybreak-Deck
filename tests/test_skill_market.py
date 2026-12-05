"""tests/test_skill_market.py：SkillHub 社区字段归一化与社区 Skill 安装。"""
from __future__ import annotations

import io
import json
import sys
import zipfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import skill_market as sm  # noqa: E402
from bridge import skill_service as ss  # noqa: E402
from bridge import workflow_service as ws  # noqa: E402

_REPO_ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture
def iso_root(tmp_path):
    ws.set_root(tmp_path)
    sm._CACHE.clear()
    yield tmp_path
    ws.set_root(_REPO_ROOT)
    sm._CACHE.clear()


def _zip_bytes(version="1.0.0") -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "SKILL.md",
            "---\n"
            "slug: writer\n"
            "name: writer\n"
            "displayName: 写作助手\n"
            "summary: 帮你写\n"
            f"version: {version}\n"
            "category: 写作\n"
            "---\n\n# 写作\n",
        )
        zf.writestr("_meta.json", json.dumps({"slug": "writer", "version": version}))
        zf.writestr("references/tips.md", "# 技巧")
    return buf.getvalue()


def test_normalize_skill_prefers_display_fields():
    item = {
        "slug": "writer",
        "displayName": "写作助手",
        "name": "writer",
        "summary": "帮你写",
        "version": "1.2.0",
        "category": "写作",
        "owner_name": "alice",
        "namespace": {"handle": "team", "canonicalName": "团队/写作"},
        "installs": 1234,
        "stars": 56,
        "icon_url": "https://example.com/icon.png",
        "source": "official",
        "labels": {"requires_api_key": True},
        "homepage": "https://example.com/skill",
    }
    out = sm._normalize_skill(item)
    assert out["id"] == "writer"
    assert out["name"] == "写作助手"
    assert out["description"] == "帮你写"
    assert out["namespace"] == "team"
    assert out["namespace_label"] == "团队/写作"
    assert out["author"] == "alice"
    assert out["installs"] == 1234
    assert out["requires_api_key"] is True


def test_market_id_sanitizes_slug():
    assert sm._market_id("My Skill!!") == "my-skill"
    assert ss._ID_RE.match(sm._market_id("中文"))
    assert sm._market_id("").startswith("skill_")


def test_install_writes_market_meta(iso_root, monkeypatch):
    monkeypatch.setattr(sm, "_download_zip",
                        lambda slug, namespace, version, dest: Path(dest).write_bytes(_zip_bytes()))

    result = sm.install_market(
        "writer", "team", "1.2.0",
        display_name="写作助手", summary="帮你写",
        author="alice", homepage="https://example.com/skill",
        requires_api_key=True,
    )
    skill = result["skill"]
    assert skill["id"] == "writer"
    assert skill["name"] == "写作助手"
    assert skill["description"] == "帮你写"
    assert skill["author"] == "alice"
    assert skill["version"] == "1.2.0"
    assert skill["file_count"] == 1
    assert skill["market"]["slug"] == "writer"
    assert skill["market"]["requires_api_key"] is True

    folder = iso_root / "data" / "skills" / "writer"
    assert (folder / "_market.json").is_file()
    assert (folder / "SKILL.md").is_file()
    assert (folder / "references" / "tips.md").is_file()


def test_install_requires_force_to_overwrite(iso_root, monkeypatch):
    monkeypatch.setattr(sm, "_download_zip",
                        lambda slug, namespace, version, dest:
                        Path(dest).write_bytes(_zip_bytes(version or "1.0.0")))

    sm.install_market("writer", "team", "1.2.0")
    with pytest.raises(ss.SkillError) as exc:
        sm.install_market("writer", "team", "1.3.0")
    assert exc.value.code == "SKILL_EXISTS"

    result = sm.install_market("writer", "team", "1.3.0", force=True)
    assert result["skill"]["version"] == "1.3.0"
