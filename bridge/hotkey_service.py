"""系统级全局热键（v2.3.6）：Win32 RegisterHotKey，应用未聚焦 / 最小化到托盘时也能触发。

设计：
  - 只注册「含 Ctrl/Alt/Shift 修饰键」的组合；单键（如 K / F5）仍由前端应用内的
    keydown 监听处理，避免把全系统的单键吞掉（输入体验优先）。
  - RegisterHotKey 必须由最终接收 WM_HOTKEY 的线程调用：本模块的 apply() 只由
    main._install_closing_hook 的窗口回调（UI 线程）执行，WM_HOTKEY 也由同一回调
    转给 on_hotkey()。
  - 注册表：hotkey id(1..N) → slot；apply() 先注销旧表再按序注册新表。
  - 失败（被其它程序占用 / 不支持的键 / 缺修饰键）只记录日志并返回，不阻塞前端；
    前端仍保留应用内 keydown 作为回退。
        热键表由前端按「当前生效的槽位组合」整表下发（shortcut.global_apply）。
"""
from __future__ import annotations

import ctypes
import sys
import threading
from ctypes import wintypes

MOD_ALT = 0x0001
MOD_CONTROL = 0x0002
MOD_SHIFT = 0x0004
MOD_NOREPEAT = 0x4000
WM_HOTKEY = 0x0312

# KeyboardEvent.code / 短名 → Windows 虚拟键码（VK）
_VK = {
    "Space": 0x20, "Tab": 0x09, "Enter": 0x0D, "Escape": 0x1B,
    "Backspace": 0x08, "CapsLock": 0x14, "NumLock": 0x90, "ScrollLock": 0x91,
    "Pause": 0x13, "PrintScreen": 0x2C,
    "PageUp": 0x21, "PageDown": 0x22, "End": 0x23, "Home": 0x24,
    "ArrowLeft": 0x25, "ArrowUp": 0x26, "ArrowRight": 0x27, "ArrowDown": 0x28,
    "Insert": 0x2D, "Delete": 0x2E,
    "Minus": 0xBD, "Equal": 0xBB, "BracketLeft": 0xDB, "BracketRight": 0xDD,
    "Backslash": 0xDC, "Semicolon": 0xBA, "Quote": 0xDE,
    "Comma": 0xBC, "Period": 0xBE, "Slash": 0xBF, "Backquote": 0xC0,
    "NumpadMultiply": 0x6A, "NumpadAdd": 0x6B, "NumpadSubtract": 0x6D,
    "NumpadDecimal": 0x6E, "NumpadDivide": 0x6F,
    "MediaPlayPause": 0xB3, "MediaStop": 0xB2,
    "MediaTrackNext": 0xB0, "MediaTrackPrevious": 0xB1,
    "VolumeMute": 0xAD, "VolumeDown": 0xAE, "VolumeUp": 0xAF,
}
_VK.update({f"F{i}": 0x6F + i for i in range(1, 25)})          # F1=0x70 … F24=0x87
_VK.update({chr(ord("A") + i): 0x41 + i for i in range(26)})   # A-Z
_VK.update({str(i): 0x30 + i for i in range(10)})              # 0-9
_VK.update({f"Numpad{i}": 0x60 + i for i in range(10)})        # Numpad0-9

_MODIFIER_KEYS = {
    "Ctrl", "Control", "Alt", "Shift", "Meta", "Win", "Super",
    "ControlLeft", "ControlRight", "AltLeft", "AltRight",
    "ShiftLeft", "ShiftRight", "MetaLeft", "MetaRight",
}

_lock = threading.Lock()
_id_to_slot: dict[int, str] = {}
_registered_hwnd = 0


def parse_combo(combo: str):
    """组合串 → (mods, vk)；不含修饰键 / 键位不支持 → None（不注册为全局）。"""
    parts = [p for p in str(combo or "").split("+") if p]
    if not parts:
        return None
    key = parts[-1]
    if key in _MODIFIER_KEYS:
        return None
    vk = _VK.get(key)
    if vk is None:
        return None
    mods = 0
    for m in parts[:-1]:
        if m == "Ctrl":
            mods |= MOD_CONTROL
        elif m == "Alt":
            mods |= MOD_ALT
        elif m == "Shift":
            mods |= MOD_SHIFT
        else:
            return None
    return (mods, vk) if mods else None


def _unregister_all_locked() -> None:
    global _id_to_slot
    if not _id_to_slot:
        return
    if sys.platform == "win32" and _registered_hwnd:
        user32 = ctypes.windll.user32
        for hid in _id_to_slot:
            try:
                user32.UnregisterHotKey(wintypes.HWND(_registered_hwnd), hid)
            except Exception:
                pass
    _id_to_slot = {}


def apply(items, hwnd: int) -> dict:
    """（UI 线程调用）整表生效：注销旧热键 → 按序注册新表。

    items: [{"slot": str, "combo": str}]（只处理带修饰键且键位可映射的组合）。
    返回 {"registered": [slot...], "failed": [slot...]}（供日志/前端排查）。"""
    global _registered_hwnd
    if sys.platform != "win32":
        return {"registered": [], "failed": []}
    user32 = ctypes.windll.user32
    registered: list[str] = []
    failed: list[str] = []
    items = [it for it in (items or []) if isinstance(it, dict)]
    with _lock:
        _unregister_all_locked()
        _registered_hwnd = int(hwnd or 0)
        if not _registered_hwnd:
            return {"registered": [], "failed": [str(it.get("slot") or "") for it in items]}
        next_id = 1
        for it in items:
            slot = str(it.get("slot") or "")
            combo = str(it.get("combo") or "")
            parsed = parse_combo(combo)
            if not slot:
                continue
            if parsed is None:
                # 单键 / 不支持的键：由前端应用内监听负责，不算失败
                continue
            mods, vk = parsed
            if user32.RegisterHotKey(wintypes.HWND(_registered_hwnd), next_id,
                                     mods | MOD_NOREPEAT, vk):
                _id_to_slot[next_id] = slot
                registered.append(slot)
                next_id += 1
            else:
                failed.append(slot)
    print(f"[bridge] 全局热键已注册 {len(registered)} 个"
          + (f"，失败 {len(failed)} 个：{', '.join(failed)}" if failed else ""))
    return {"registered": registered, "failed": failed}


def on_hotkey(hotkey_id: int) -> None:
    """（UI 线程回调）WM_HOTKEY → 后台线程派发，避免阻塞窗口消息循环。"""
    with _lock:
        slot = _id_to_slot.get(int(hotkey_id))
    if not slot:
        return
    threading.Thread(target=_dispatch, args=(slot,), daemon=True).start()


def _dispatch(slot: str) -> None:
    """恢复主窗口（工具槽位不抢焦点）并广播 shortcut.trigger，交由前端统一执行动作。"""
    try:
        from . import main as _main
        if not slot.startswith("tool:"):
            _ensure_visible(_main)
        _main._bus.emit("shortcut.trigger", {"slot": slot})
    except Exception as ex:
        print(f"[bridge] 全局热键派发失败（忽略）：{ex}")


def _ensure_visible(main_mod) -> None:
    """最小化 / 隐藏（驻留托盘）→ 还原并前置；已可见仅前置。
    注意不能无脑 SW_RESTORE：对已最大化的可见窗口会把窗口还原成普通尺寸。"""
    w = main_mod._active_window()
    if w is None:
        return
    if sys.platform != "win32":
        try:
            w.show()
        except Exception:
            pass
        return
    try:
        user32 = ctypes.windll.user32
        h = wintypes.HWND(main_mod._handle_int(w))
        if user32.IsIconic(h) or not user32.IsWindowVisible(h):
            main_mod._restore_window()  # SW_RESTORE + SetForegroundWindow
        else:
            user32.SetForegroundWindow(h)  # 已显示：只前置，保持最大化状态
            # 已显示但可能仍是白板（上次恢复失败的残留）→ 重启 WebView2 渲染表面
            main_mod._reload_ui_soon()
        try:
            main_mod._repaint_window(h)  # 热键唤回后强制重绘，避免 WebView2 白屏
        except Exception:
            pass
    except Exception:
        pass
