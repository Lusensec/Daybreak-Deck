"""hotkey_service 纯逻辑测试：组合串 → Win32 修饰键/虚拟键映射（不实际注册系统热键）。"""
from bridge import hotkey_service as hk


def test_parse_combo_modifiers_and_keys():
    assert hk.parse_combo("Ctrl+Space") == (hk.MOD_CONTROL, 0x20)
    assert hk.parse_combo("Ctrl+Alt+K") == (hk.MOD_CONTROL | hk.MOD_ALT, 0x4B)
    assert hk.parse_combo("Alt+Shift+ArrowUp") == (hk.MOD_ALT | hk.MOD_SHIFT, 0x26)
    assert hk.parse_combo("Ctrl+Numpad1") == (hk.MOD_CONTROL, 0x61)
    assert hk.parse_combo("Ctrl+F24") == (hk.MOD_CONTROL, 0x87)
    assert hk.parse_combo("Ctrl+Slash") == (hk.MOD_CONTROL, 0xBF)


def test_parse_combo_rejects_single_and_unsupported():
    assert hk.parse_combo("K") is None            # 单键不注册全局（仅应用内生效）
    assert hk.parse_combo("F5") is None
    assert hk.parse_combo("Ctrl") is None         # 纯修饰键
    assert hk.parse_combo("Ctrl+UnknownKey") is None
    assert hk.parse_combo("") is None


def test_apply_non_windows_noop(monkeypatch):
    monkeypatch.setattr(hk.sys, "platform", "linux")
    assert hk.apply([{"slot": "panel", "combo": "Ctrl+Space"}], 123) == {
        "registered": [], "failed": []}
