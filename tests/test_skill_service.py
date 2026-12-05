"""tests/test_skill_service.py：本地 Skill 保存、导入、解析与删除。"""
from __future__ import annotations

import sys
import zipfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import skill_service as ss  # noqa: E402
from bridge import workflow_service as ws  # noqa: E402

_REPO_ROOT = Path(__file__).resolve().parent.parent

SKILL_MD = """---
id: code-review
name: 代码审查规范
description: 适用于 MR/PR 评审
version: 1.0.0
category: 开发
author: tester
---

# 代码审查

检查边界条件。
"""


@pytest.fixture
def iso_root(tmp_path):
    ws.set_root(tmp_path)
    yield tmp_path
    ws.set_root(_REPO_ROOT)


def _write_skill(base: Path, skill_id="code-review", text=SKILL_MD) -> Path:
    folder = base / skill_id
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "SKILL.md").write_text(text, encoding="utf-8")
    return folder


def test_save_list_get_delete(iso_root):
    saved = ss.save_skill({
        "id": "writing-style",
        "name": "写作规范",
        "description": "统一文案风格",
        "category": "写作",
        "version": "1.0.0",
        "author": "tester",
        "body": "# 写作规范\n\n使用短句。",
        "create": True,
    })
    assert saved["id"] == "writing-style"
    assert saved["content"].startswith("# 写作规范")

    listed = ss.list_skills()
    assert [s["id"] for s in listed] == ["writing-style"]
    detail = ss.get_skill("writing-style")
    assert detail["description"] == "统一文案风格"

    ss.delete_skill("writing-style")
    assert ss.list_skills() == []


def test_save_rejects_duplicate_create(iso_root):
    ss.save_skill({"id": "dup", "name": "重复", "body": "x", "create": True})
    with pytest.raises(ss.SkillError) as exc:
        ss.save_skill({"id": "dup", "name": "重复", "body": "x", "create": True})
    assert exc.value.code == "SKILL_EXISTS"


def test_import_folder(iso_root):
    src = _write_skill(iso_root / "src")
    result = ss.import_skill(str(src))
    assert result["skill"]["id"] == "code-review"
    assert result["skill"]["name"] == "代码审查规范"
    assert (iso_root / "data" / "skills" / "code-review" / "SKILL.md").is_file()


def test_import_zip_with_single_root(iso_root):
    zip_path = iso_root / "skill.zip"
    with zipfile.ZipFile(zip_path, "w") as zf:
        zf.writestr("code-review/SKILL.md", SKILL_MD)
        zf.writestr("code-review/assets/check.md", "# 检查项")
    result = ss.import_skill(str(zip_path))
    assert result["skill"]["file_count"] == 1
    assert result["skill"]["files"] == ["assets/check.md"]


def test_read_skill_file_limits_to_skill_dir(iso_root):
    src = _write_skill(iso_root / "src")
    (src / "assets").mkdir()
    (src / "assets" / "check.md").write_text("# 检查项", encoding="utf-8")
    ss.import_skill(str(src))

    result = ss.read_skill_file("code-review", "assets/check.md")
    assert result["content"] == "# 检查项"

    with pytest.raises(ss.SkillError) as exc:
        ss.read_skill_file("code-review", "../escape.txt")
    assert exc.value.code == "SKILL_BAD_PATH"
    with pytest.raises(ss.SkillError) as missing:
        ss.read_skill_file("code-review", "assets/none.md")
    assert missing.value.code == "SKILL_FILE_NOT_FOUND"


def test_import_rejects_missing_skill_md(iso_root):
    src = iso_root / "empty"
    src.mkdir()
    with pytest.raises(ss.SkillError) as exc:
        ss.import_skill(str(src))
    assert exc.value.code == "SKILL_INVALID"


def test_import_rejects_multiple_skills(iso_root):
    src = iso_root / "multi"
    (src / "a").mkdir(parents=True)
    (src / "b").mkdir(parents=True)
    (src / "a" / "SKILL.md").write_text(SKILL_MD, encoding="utf-8")
    (src / "b" / "SKILL.md").write_text(SKILL_MD, encoding="utf-8")
    with pytest.raises(ss.SkillError) as exc:
        ss.import_skill(str(src))
    assert exc.value.code == "SKILL_INVALID"


def test_frontmatter_block_and_plain_body():
    meta, body = ss._parse_frontmatter(
        "---\nname: demo\ndescription: |\n  第一行\n  第二行\n---\n\n正文")
    assert meta["name"] == "demo"
    assert meta["description"] == "第一行\n第二行"
    assert body.strip() == "正文"
