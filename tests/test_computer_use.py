"""tests/test_computer_use.py：桌面 Computer Use 纯函数与门控单元测试。

覆盖：
  - normalized_to_logical / logical_to_sendinput 纯函数边界（单屏、负偏移多屏、clamp）
  - _HARD_BLOCKED_KEYS 危险组合键拦截（shift+ctrl+delete 顺序无关；非黑名单放行 mock）
  - 非 win32 平台守卫（mock sys.platform → COMPUTER_USE_UNAVAILABLE）
  - _build_tools computer: 分支门控（默认禁用跳过 + warning；启用时 schema 结构完整）
  - _filter_tools 只读模式过滤 5 个 computer 写 token、保留 screenshot token

坐标映射用例均为纯函数，不触碰任何系统 API。
危险键「放行」分支通过 monkeypatch computer_use._send_inputs 拦截，
避免真实键入/点击（docstring 已注明）。
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import agent_chat_service  # noqa: E402
from bridge import agent_service  # noqa: E402
from bridge import computer_use  # noqa: E402
from bridge import settings_service  # noqa: E402


# ============================================================
# 1. 坐标映射：normalized_to_logical / logical_to_sendinput
# ============================================================

def test_normalized_to_logical_single_screen_corners():
    """单屏 (0,0,W,H)：(0,0)→(0,0)、(999,999)→(W-1,H-1)。"""
    geom = (0, 0, 1920, 1080)
    assert computer_use.normalized_to_logical(0, 0, geom) == (0, 0)
    assert computer_use.normalized_to_logical(999, 999, geom) == (1919, 1079)


def test_normalized_to_logical_single_screen_center():
    """单屏 (0,0,1920,1080)：(500,500) → int(500*1920/999), int(500*1080/999)。"""
    geom = (0, 0, 1920, 1080)
    lx, ly = computer_use.normalized_to_logical(500, 500, geom)
    assert lx == int(500 * 1920 / 999.0)
    assert ly == int(500 * 1080 / 999.0)


def test_normalized_to_logical_negative_offset_monscreen():
    """负偏移多屏 (-1920, 0, 3840, 1080)：(0,0)→(-1920,0)、几何中心 x=500 → int(-1920+500*3840/999.0)=1。"""
    geom = (-1920, 0, 3840, 1080)
    # x=0 → int(-1920 + 0*3840/999) = -1920
    assert computer_use.normalized_to_logical(0, 0, geom) == (-1920, 0)
    # 几何中心 x=500：int(-1920 + 500*3840/999.0) = int(1.92...) = 1
    assert computer_use.normalized_to_logical(500, 500, geom) == (1, int(500 * 1080 / 999.0))


def test_normalized_to_logical_out_of_range_raises():
    with pytest.raises(computer_use.ComputerUseError) as exc:
        computer_use.normalized_to_logical(-1, 0, (0, 0, 1920, 1080))
    assert exc.value.code == "COMPUTER_USE_BLOCKED"
    with pytest.raises(computer_use.ComputerUseError) as exc:
        computer_use.normalized_to_logical(1000, 0, (0, 0, 1920, 1080))
    assert exc.value.code == "COMPUTER_USE_BLOCKED"


def test_normalized_to_logical_bad_geom_raises():
    with pytest.raises(computer_use.ComputerUseError) as exc:
        computer_use.normalized_to_logical(0, 0, (0, 0, 0, 1080))
    assert exc.value.code == "COMPUTER_USE_UNAVAILABLE"


def test_logical_to_sendinput_single_screen_boundaries():
    """单屏 (0,0,1920,1080)：logical(0,0)→(0,0)、logical(1919,1079)→(65534,65534 附近)。"""
    geom = (0, 0, 1920, 1080)
    assert computer_use.logical_to_sendinput(0, 0, geom) == (0, 0)
    # 右下角：int(1919*65535/1920) = 65533（向零截断）
    dx, dy = computer_use.logical_to_sendinput(1919, 1079, geom)
    assert dx == int(1919 * 65535 / 1920)
    assert dy == int(1079 * 65535 / 1080)


def test_logical_to_sendinput_negative_offset_monscreen():
    """负偏移多屏 (-1920,0,3840,1080)：logical(-1920,0)→(0,0)。"""
    geom = (-1920, 0, 3840, 1080)
    assert computer_use.logical_to_sendinput(-1920, 0, geom) == (0, 0)
    # 几何中心 logical(0,0)：dx=int(1920*65535/3840)=32767，dy=int(0*65535/1080)=0
    assert computer_use.logical_to_sendinput(0, 0, geom) == (32767, 0)


def test_logical_to_sendinput_clamps_to_0_65535():
    """超出几何范围的 logical 值被 clamp 到 [0, 65535]。"""
    geom = (0, 0, 1920, 1080)
    # 超大 logical → 65535
    assert computer_use.logical_to_sendinput(99999, 99999, geom) == (65535, 65535)
    # 负 logical → 0
    assert computer_use.logical_to_sendinput(-99999, -99999, geom) == (0, 0)


def test_logical_to_sendinput_bad_geom_raises():
    with pytest.raises(computer_use.ComputerUseError) as exc:
        computer_use.logical_to_sendinput(0, 0, (0, 0, 0, 1080))
    assert exc.value.code == "COMPUTER_USE_UNAVAILABLE"


# ============================================================
# 2. 危险键拦截
# ============================================================

def test_hard_blocked_keys_contains_ctrl_shift_delete():
    """frozenset 命中：任意顺序、大小写均拦截。"""
    # 实现用 frozenset({"ctrl","shift","delete"})，顺序无关
    # key("ctrl+shift+delete") 必须抛 COMPUTER_USE_BLOCKED
    with pytest.raises(computer_use.ComputerUseError) as exc:
        computer_use.key("ctrl+shift+delete")
    assert exc.value.code == "COMPUTER_USE_BLOCKED"


def test_hard_blocked_keys_ctrl_shift_delete_order_independent():
    """shift+ctrl+delete（不同顺序）同样命中 frozenset，必须拦截。"""
    with pytest.raises(computer_use.ComputerUseError) as exc:
        computer_use.key("shift+ctrl+delete")
    assert exc.value.code == "COMPUTER_USE_BLOCKED"


def test_hard_blocked_keys_ctrl_alt_delete():
    with pytest.raises(computer_use.ComputerUseError) as exc:
        computer_use.key("ctrl+alt+delete")
    assert exc.value.code == "COMPUTER_USE_BLOCKED"


def test_hard_blocked_keys_alt_f4():
    with pytest.raises(computer_use.ComputerUseError) as exc:
        computer_use.key("alt+f4")
    assert exc.value.code == "COMPUTER_USE_BLOCKED"


def test_non_blocked_combo_ctrl_s_allowed(monkeypatch):
    """ctrl+s 不在黑名单，应放行；mock _send_inputs 避免真实键入。

    docstring：本用例 monkeypatch computer_use._send_inputs 为记录调用，
    不真实发送任何 Windows 输入。
    """
    sent = []
    monkeypatch.setattr(
        computer_use, "_send_inputs",
        lambda inputs: sent.extend(inputs))
    result = computer_use.key("ctrl+s")
    assert result["ok"] is True
    assert result["detail"]["combo"] == "ctrl+s"
    # 4 个事件：ctrl down, s down, s up, ctrl up
    assert len(sent) == 4


def test_non_blocked_combo_ctrl_s_uppercase(monkeypatch):
    """CTRL+S（大写键名）同样放行，归一化为小写后命中 VK 表。"""
    sent = []
    monkeypatch.setattr(
        computer_use, "_send_inputs",
        lambda inputs: sent.extend(inputs))
    result = computer_use.key("CTRL+S")
    assert result["ok"] is True
    assert len(sent) == 4


def test_key_empty_combo_raises():
    with pytest.raises(computer_use.ComputerUseError) as exc:
        computer_use.key("")
    assert exc.value.code == "COMPUTER_USE_BLOCKED"


def test_key_unknown_main_key_raises(monkeypatch):
    monkeypatch.setattr(computer_use, "_send_inputs", lambda inputs: None)
    with pytest.raises(computer_use.ComputerUseError) as exc:
        computer_use.key("ctrl+nope")
    assert exc.value.code == "COMPUTER_USE_BLOCKED"


# ============================================================
# 3. 平台守卫：非 win32 → COMPUTER_USE_UNAVAILABLE
# ============================================================

def test_platform_guard_screenshot_non_win32(monkeypatch):
    """mock sys.platform='linux'，screenshot() 抛 COMPUTER_USE_UNAVAILABLE。"""
    monkeypatch.setattr(sys, "platform", "linux")
    with pytest.raises(computer_use.ComputerUseError) as exc:
        computer_use.screenshot()
    assert exc.value.code == "COMPUTER_USE_UNAVAILABLE"


def test_platform_guard_click_non_win32(monkeypatch):
    """mock sys.platform='linux'，click() 在 _virt_geom() 处抛 COMPUTER_USE_UNAVAILABLE。"""
    monkeypatch.setattr(sys, "platform", "linux")
    with pytest.raises(computer_use.ComputerUseError) as exc:
        computer_use.click(500, 500)
    assert exc.value.code == "COMPUTER_USE_UNAVAILABLE"


def test_platform_guard_move_non_win32(monkeypatch):
    monkeypatch.setattr(sys, "platform", "linux")
    with pytest.raises(computer_use.ComputerUseError) as exc:
        computer_use.move(500, 500)
    assert exc.value.code == "COMPUTER_USE_UNAVAILABLE"


def test_platform_guard_key_non_win32(monkeypatch):
    """非 win32 下 key('ctrl+s')（非黑名单）也抛 COMPUTER_USE_UNAVAILABLE（平台守卫）。"""
    monkeypatch.setattr(sys, "platform", "linux")
    with pytest.raises(computer_use.ComputerUseError) as exc:
        computer_use.key("ctrl+s")
    assert exc.value.code == "COMPUTER_USE_UNAVAILABLE"


def test_platform_guard_type_text_non_win32(monkeypatch):
    monkeypatch.setattr(sys, "platform", "linux")
    with pytest.raises(computer_use.ComputerUseError) as exc:
        computer_use.type_text("hi")
    assert exc.value.code == "COMPUTER_USE_UNAVAILABLE"


def test_platform_guard_scroll_non_win32(monkeypatch):
    monkeypatch.setattr(sys, "platform", "linux")
    with pytest.raises(computer_use.ComputerUseError) as exc:
        computer_use.scroll(500, 500, dx=0, dy=1)
    assert exc.value.code == "COMPUTER_USE_UNAVAILABLE"


# ============================================================
# 4. _build_tools computer: 分支门控
# ============================================================

def test_build_tools_computer_default_disabled(monkeypatch):
    """默认 computer_use_enabled=False：0 条目，warning 非空。"""
    # 模拟 settings_service.get_all 返回默认值
    monkeypatch.setattr(
        settings_service, "get_all",
        lambda: dict(settings_service._DEFAULTS))
    warnings: list[str] = []
    entries = agent_service._build_tools(
        ["computer:computer_click", "computer:computer_screenshot"],
        warnings=warnings)
    assert entries == []
    assert len(warnings) == 2
    assert all("computer_use_enabled" in w for w in warnings)


def test_build_tools_computer_enabled(monkeypatch):
    """computer_use_enabled=True：生成 2 条目，schema 结构完整（name/parameters 齐备）。"""
    fake_settings = dict(settings_service._DEFAULTS)
    fake_settings["computer_use_enabled"] = True
    monkeypatch.setattr(settings_service, "get_all", lambda: fake_settings)
    warnings: list[str] = []
    entries = agent_service._build_tools(
        ["computer:computer_click", "computer:computer_screenshot"],
        warnings=warnings)
    assert len(entries) == 2
    assert warnings == []
    by_kind = {e["computer"]: e for e in entries}
    assert "computer_click" in by_kind
    assert "computer_screenshot" in by_kind
    for e in entries:
        assert e["kind"] == "computer"
        assert e["schema"]["type"] == "function"
        fn = e["schema"]["function"]
        assert "name" in fn
        assert "parameters" in fn
        assert isinstance(fn["parameters"], dict)
        assert fn["parameters"]["type"] == "object"
    # computer_click 有 required 字段
    click_schema = by_kind["computer_click"]["schema"]["function"]["parameters"]
    assert "required" in click_schema
    assert set(click_schema["required"]) == {"x", "y"}
    # computer_screenshot 无参数
    shot_schema = by_kind["computer_screenshot"]["schema"]["function"]["parameters"]
    assert shot_schema["properties"] == {}


def test_build_tools_computer_unknown_name_raises():
    """computer:nope → NODE_AGENT_TOOL_INVALID。"""
    with pytest.raises(agent_service.AgentError) as exc:
        agent_service._build_tools(["computer:nope"])
    assert exc.value.code == "NODE_AGENT_TOOL_INVALID"


def test_build_tools_computer_disabled_with_builtin_still_works(monkeypatch):
    """禁用 computer_use 时 builtin 条目不受影响。"""
    monkeypatch.setattr(
        settings_service, "get_all",
        lambda: dict(settings_service._DEFAULTS))
    warnings: list[str] = []
    entries = agent_service._build_tools(
        ["builtin:read_file", "computer:computer_click"],
        warnings=warnings)
    # 只有 builtin 条目
    assert len(entries) == 1
    assert entries[0]["kind"] == "builtin"
    assert len(warnings) == 1


# ============================================================
# 5. _filter_tools 只读模式过滤
# ============================================================

_COMPUTER_WRITE_TOKENS = frozenset({
    "computer:computer_click",
    "computer:computer_move",
    "computer:computer_type",
    "computer:computer_key",
    "computer:computer_scroll",
})


def test_filter_tools_readonly_removes_computer_writes():
    """只读模式：5 个 computer 写 token 被滤除，screenshot 保留。"""
    tools = [
        "computer:computer_click",
        "computer:computer_screenshot",
        "computer:computer_move",
        "computer:computer_type",
        "computer:computer_key",
        "computer:computer_scroll",
        "builtin:read_file",
        "browser:browser_open",
    ]
    filtered = agent_chat_service._filter_tools(tools, readonly=True)
    for token in _COMPUTER_WRITE_TOKENS:
        assert token not in filtered, f"{token} 应被过滤"
    assert "computer:computer_screenshot" in filtered
    assert "builtin:read_file" in filtered
    assert "browser:browser_open" in filtered


def test_filter_tools_non_readonly_keeps_all():
    """非只读模式：所有 token 原样保留。"""
    tools = [
        "computer:computer_click",
        "computer:computer_screenshot",
        "builtin:run_command",
    ]
    filtered = agent_chat_service._filter_tools(tools, readonly=False)
    assert filtered == list(tools)


def test_readonly_blocked_tools_contains_all_computer_writes():
    """_READONLY_BLOCKED_TOOLS 确实包含 5 个 computer 写 token，不含 screenshot。"""
    for token in _COMPUTER_WRITE_TOKENS:
        assert token in agent_chat_service._READONLY_BLOCKED_TOOLS
    assert "computer:computer_screenshot" not in agent_chat_service._READONLY_BLOCKED_TOOLS
