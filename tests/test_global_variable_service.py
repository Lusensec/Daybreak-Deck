"""tests/test_global_variable_service.py：全局变量配置读写与校验（tmp_path 隔离）。

覆盖：
  - 文件缺失返回空列表、损坏文件返回空列表
  - 保存/读取、同名更新、删除（整体保存时省略）
  - 非法名称（空/含点/含空白/超长）、重名
  - object/array 非法 JSON 被拒绝
  - 原子写后无临时文件残留

运行：python -m pytest tests/test_global_variable_service.py -q
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import global_variable_service as gvs  # noqa: E402

_REPO_ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture
def iso_root(tmp_path):
    """隔离项目根：全局变量写入临时目录，teardown 恢复仓库根。"""
    gvs.set_root(tmp_path)
    yield tmp_path
    gvs.set_root(_REPO_ROOT)


def _var(name="api_base", vtype="string", value="https://api.example.com",
         description="") -> dict:
    return {"name": name, "type": vtype, "value": value, "description": description}


def _config_file(root: Path) -> Path:
    return root / "config" / "global_variables.json"


# ---- 读取 ----
def test_missing_file_returns_empty(iso_root):
    assert gvs.list_variables() == []


def test_corrupted_file_returns_empty(iso_root):
    path = _config_file(iso_root)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{ not json", encoding="utf-8")
    assert gvs.list_variables() == []


def test_invalid_items_are_skipped(iso_root):
    path = _config_file(iso_root)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"version": 1, "variables": [
        _var(),
        {"name": "bad.name", "type": "string", "value": "x"},
        {"name": "no_type", "value": "x"},
        "not-a-dict",
    ]}, ensure_ascii=False), encoding="utf-8")
    assert [v["name"] for v in gvs.list_variables()] == ["api_base"]


# ---- 保存 ----
def test_save_and_list(iso_root):
    items = gvs.save_variables([_var(description="接口根地址")])
    assert items == [_var(description="接口根地址")]

    data = json.loads(_config_file(iso_root).read_text(encoding="utf-8"))
    assert data["version"] == 1
    assert data["variables"] == items
    assert gvs.list_variables() == items


def test_save_same_name_updates(iso_root):
    gvs.save_variables([_var(value="old")])
    gvs.save_variables([_var(value="new")])
    items = gvs.list_variables()
    assert len(items) == 1
    assert items[0]["value"] == "new"


def test_delete_by_omitting_on_save(iso_root):
    gvs.save_variables([_var("a"), _var("b")])
    gvs.save_variables([_var("b")])
    assert [v["name"] for v in gvs.list_variables()] == ["b"]


def test_value_stored_as_string(iso_root):
    gvs.save_variables([_var("count", "integer", 3)])
    assert gvs.list_variables()[0]["value"] == "3"


def test_atomic_write_no_temp_left(iso_root):
    gvs.save_variables([_var()])
    files = list((iso_root / "config").iterdir())
    assert [p.name for p in files] == ["global_variables.json"]


# ---- 校验 ----
@pytest.mark.parametrize("bad", ["", "bad.name", "bad name", "x" * 65])
def test_invalid_name_rejected(iso_root, bad):
    with pytest.raises(gvs.GlobalVariableError) as e:
        gvs.save_variables([_var(name=bad)])
    assert e.value.code == "GLOBAL_VARIABLE_INVALID"


def test_missing_type_rejected(iso_root):
    with pytest.raises(gvs.GlobalVariableError) as e:
        gvs.save_variables([_var("a", "")])
    assert e.value.code == "GLOBAL_VARIABLE_INVALID"


def test_duplicate_name_rejected(iso_root):
    with pytest.raises(gvs.GlobalVariableError) as e:
        gvs.save_variables([_var("dup"), _var("dup")])
    assert e.value.code == "GLOBAL_VARIABLE_INVALID"


@pytest.mark.parametrize("item", [
    {"name": "o", "type": "object", "value": "[1]"},
    {"name": "o", "type": "object", "value": "not json"},
    {"name": "a", "type": "array", "value": '{"x": 1}'},
    {"name": "a", "type": "array<string>", "value": "nope"},
])
def test_object_array_invalid_json_rejected(iso_root, item):
    with pytest.raises(gvs.GlobalVariableError) as e:
        gvs.save_variables([item])
    assert e.value.code == "GLOBAL_VARIABLE_INVALID"


def test_failed_save_keeps_previous_file(iso_root):
    gvs.save_variables([_var("keep")])
    with pytest.raises(gvs.GlobalVariableError):
        gvs.save_variables([_var("bad.name")])
    assert [v["name"] for v in gvs.list_variables()] == ["keep"]
