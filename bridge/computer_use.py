"""桌面 computer use 动作模块（一期最小闭环）。

为全局 Agent 提供「截图 → 模型决策 → 执行动作 → 回传新截图」的桌面操作通道，
覆盖外部应用（文件管理器、系统设置、第三方程序）等内置浏览器触达不到的场景。

坐标系约定（Mariner 式归一化坐标）：
- 模型输出的坐标为 0–999 归一化值，相对**全虚拟桌面逻辑范围**
  （GetSystemMetrics 的 SM_XVIRTUALSCREEN / SM_YVIRTUALSCREEN /
   SM_CXVIRTUALSCREEN / SM_CYVIRTUALSCREEN 四个指标组成的矩形，多屏 / 负偏移屏均可）；
- 客户端在动作执行前把 0–999 映射为虚拟桌面逻辑像素，再换算为
  SendInput + MOUSEEVENTF_VIRTUALDESK 坐标系下的 0–65535 绝对坐标；
- 截图（PIL ImageGrab.all_screens）抓取全部显示器拼接后的完整画面，
  返回的 scale = 图像宽 / 虚拟桌面逻辑宽，供模型在 DPI 缩放下做坐标换算。

纯函数（坐标映射）不触碰任何系统 API，可直接在任意平台做单元测试；
所有需要 Win32 API 的函数都在内部惰性 import user32，非 win32 平台
不 import 也不崩溃，统一抛 COMPUTER_USE_UNAVAILABLE。

安全门控：
- 危险组合键（alt+f4 / ctrl+shift+delete / ctrl+alt+del）在 SendInput
  之前直接抛 COMPUTER_USE_BLOCKED，任何模式下都不发送。
- 归一化坐标越界（不在 0–999 内）抛 COMPUTER_USE_BLOCKED 并指明越界参数。
"""

from __future__ import annotations

import ctypes
import hashlib
import os
import sys
import tempfile
import time

# ctypes.Structure 基类（显式引用，避免与标准库 struct 模块名混淆）
_CStruct = ctypes.Structure


class ComputerUseError(Exception):
    """桌面 computer use 动作错误。

    属性：
    - code: COMPUTER_USE_UNAVAILABLE（非 win32 / 环境不可用）
             COMPUTER_USE_BLOCKED（坐标越界 / 危险组合键 / 不可映射字符）
             COMPUTER_USE_ERROR（截图、编码等执行失败）
    - message: 面向日志 / observation 的具体描述
    """

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


# ---------------------------------------------------------------- 纯坐标映射

def _check_virt_geom(virt_geom) -> tuple:
    """校验 virt_geom 四元组并返回 int 版本；cx/cy 必须为正。"""
    xs, ys, cx, cy = (int(v) for v in virt_geom)
    if cx <= 0 or cy <= 0:
        raise ComputerUseError(
            "COMPUTER_USE_UNAVAILABLE",
            f"虚拟桌面几何尺寸非法（cx/cy 必须为正）：{virt_geom}")
    return xs, ys, cx, cy


def normalized_to_logical(x: int, y: int, virt_geom: tuple) -> tuple:
    """归一化 0–999 → 虚拟桌面逻辑像素。

    virt_geom 为 (xs, ys, cx, cy) 逻辑值，对应 user32 GetSystemMetrics 的
    SM_XVIRTUALSCREEN / SM_YVIRTUALSCREEN / SM_CXVIRTUALSCREEN /
    SM_CYVIRTUALSCREEN，xs/ys 可为负（多屏左移/上移情形）。
    公式：logical = int(xs + x * cx / 999)（向零截断），
    结果 clamp 到 [xs, xs + cx - 1] 后返回 int。
    """
    if not (0 <= int(x) <= 999 and 0 <= int(y) <= 999):
        raise ComputerUseError(
            "COMPUTER_USE_BLOCKED",
            f"归一化坐标越界（要求 0–999）：x={x} y={y}")
    xs, ys, cx, cy = _check_virt_geom(virt_geom)
    lx = int(xs + int(x) * cx / 999.0)
    ly = int(ys + int(y) * cy / 999.0)
    lx = max(xs, min(xs + cx - 1, lx))
    ly = max(ys, min(ys + cy - 1, ly))
    return lx, ly


def logical_to_sendinput(lx, ly, virt_geom: tuple) -> tuple:
    """虚拟桌面逻辑像素 → SendInput（MOUSEEVENTF_VIRTUALDESK）dx/dy。

    VIRTUALDESK 坐标系以虚拟桌面左上角为 (0,0)、右下角为 (65535,65535)：
    dx = int((lx - xs) * 65535 / cx)（向零截断），
    dy = int((ly - ys) * 65535 / cy)（向零截断），
    clamp 到 [0, 65535] 后返回 int。
    """
    xs, ys, cx, cy = _check_virt_geom(virt_geom)
    dx = int((int(lx) - xs) * 65535 / cx)
    dy = int((int(ly) - ys) * 65535 / cy)
    dx = max(0, min(65535, dx))
    dy = max(0, min(65535, dy))
    return dx, dy


# ---------------------------------------------------------------- 平台守卫与惰性 Win32

def _win_user32():
    """惰性 import user32；非 win32 平台统一抛 COMPUTER_USE_UNAVAILABLE。"""
    if sys.platform != "win32":
        raise ComputerUseError(
            "COMPUTER_USE_UNAVAILABLE",
            f"computer_use 仅支持 Windows，当前平台：{sys.platform}")
    import ctypes as _ct
    if not hasattr(_ct, "windll"):
        raise ComputerUseError(
            "COMPUTER_USE_UNAVAILABLE", "ctypes.windll 不可用（非 Windows 环境）")
    return _ct.windll.user32


def _virt_geom() -> tuple:
    """取当前全虚拟桌面逻辑几何 (xs, ys, cx, cy)。"""
    user32 = _win_user32()
    # GetSystemMetrics 指标号（winuser.h）
    SM_XVIRTUALSCREEN = 76
    SM_YVIRTUALSCREEN = 77
    SM_CXVIRTUALSCREEN = 78
    SM_CYVIRTUALSCREEN = 79
    xs = user32.GetSystemMetrics(SM_XVIRTUALSCREEN)
    ys = user32.GetSystemMetrics(SM_YVIRTUALSCREEN)
    cx = user32.GetSystemMetrics(SM_CXVIRTUALSCREEN)
    cy = user32.GetSystemMetrics(SM_CYVIRTUALSCREEN)
    if cx <= 0 or cy <= 0:
        raise ComputerUseError(
            "COMPUTER_USE_ERROR",
            f"读取虚拟桌面几何失败：{xs},{ys},{cx},{cy}")
    return xs, ys, cx, cy


# ---------------------------------------------------------------- SendInput 结构体

class _MOUSEINPUT(_CStruct):
    _fields_ = [
        ("dx", ctypes.c_long),
        ("dy", ctypes.c_long),
        ("mouseData", ctypes.c_ulong),
        ("dwFlags", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("dwExtraInfo", ctypes.POINTER(ctypes.c_ulong)),
    ]


class _KEYBDINPUT(_CStruct):
    _fields_ = [
        ("wVk", ctypes.c_ushort),
        ("wScan", ctypes.c_ushort),
        ("dwFlags", ctypes.c_ulong),
        ("time", ctypes.c_ulong),
        ("dwExtraInfo", ctypes.POINTER(ctypes.c_ulong)),
    ]


class _INPUT(_CStruct):
    _fields_ = [
        ("type", ctypes.c_ulong),
        ("mi", _MOUSEINPUT),
        ("ki", _KEYBDINPUT),
    ]


# 常用 VK 码（winuser.h）
_VK_MAP = {
    "a": 0x41, "b": 0x42, "c": 0x43, "d": 0x44, "e": 0x45,
    "f": 0x46, "g": 0x47, "h": 0x48, "i": 0x49, "j": 0x4A,
    "k": 0x4B, "l": 0x4C, "m": 0x4D, "n": 0x4E, "o": 0x4F,
    "p": 0x50, "q": 0x51, "r": 0x52, "s": 0x53, "t": 0x54,
    "u": 0x55, "v": 0x56, "w": 0x57, "x": 0x58, "y": 0x59,
    "z": 0x5A,
    "0": 0x30, "1": 0x31, "2": 0x32, "3": 0x33, "4": 0x34,
    "5": 0x35, "6": 0x36, "7": 0x37, "8": 0x38, "9": 0x39,
    "enter": 0x0D, "tab": 0x09, "esc": 0x1B, "escape": 0x1B,
    "space": 0x20, "backspace": 0x08, "delete": 0x2E,
    "insert": 0x2D, "home": 0x24, "end": 0x23,
    "pageup": 0x21, "pagedown": 0x22,
    "up": 0x26, "down": 0x28, "left": 0x25, "right": 0x27,
    "ctrl": 0x11, "alt": 0x12, "shift": 0x10, "win": 0x5B,
    "pause": 0x13, "print": 0x2C, "scrolllock": 0x91,
    "numlock": 0x90, "capslock": 0x14,
    "f1": 0x70, "f2": 0x71, "f3": 0x72, "f4": 0x73, "f5": 0x74,
    "f6": 0x75, "f7": 0x76, "f8": 0x77, "f9": 0x78, "f10": 0x79,
    "f11": 0x7A, "f12": 0x7B, "f13": 0x7C, "f14": 0x7D, "f15": 0x7E,
    "f16": 0x7F, "f17": 0x80, "f18": 0x81, "f19": 0x82, "f20": 0x83,
    "f21": 0x84, "f22": 0x85, "f23": 0x86, "f24": 0x87,
}

# 危险组合键：解析后按「mod 集合 + 主键」归一化比较，任何顺序 / 大小写都拦截。
# 集合内元素为小写键名，如 {"ctrl","shift","delete"}。
_HARD_BLOCKED_KEYS = {
    frozenset({"alt", "f4"}),
    frozenset({"ctrl", "shift", "delete"}),
    frozenset({"ctrl", "alt", "delete"}),
}

_MOD_NAMES = {"ctrl", "alt", "shift", "win"}


def _parse_combo(combo: str) -> tuple:
    """解析组合键字符串 → (sorted_mods: list[str], main_key: str)。

    全部小写归一；mod（ctrl/alt/shift/win）任意位置、可多个，
    主键（非 mod）只能出现一次。返回 (sorted_mods, main_key)。
    """
    parts = [p.strip().lower() for p in combo.split("+") if p.strip()]
    if not parts:
        raise ComputerUseError("COMPUTER_USE_BLOCKED", "空组合键")
    main_parts = [p for p in parts if p not in _MOD_NAMES]
    mods = [p for p in parts if p in _MOD_NAMES]
    if not main_parts:
        raise ComputerUseError(
            "COMPUTER_USE_BLOCKED",
            f"组合键缺少主键（只有 modifier）：{combo!r}")
    if len(main_parts) > 1:
        raise ComputerUseError(
            "COMPUTER_USE_BLOCKED",
            f"组合键只能有一个主键：{combo!r}")
    return sorted(set(mods)), main_parts[0]


def _combo_norm_key(mods: list, main_key: str) -> frozenset:
    """组合键归一化键：所有部分（含主键）放入集合，mod 顺序无关。"""
    return frozenset(set(mods) | {main_key})


def _is_blocked_combo(combo: str) -> bool:
    """判断组合键是否命中危险键硬拦截。"""
    try:
        mods, main_key = _parse_combo(combo)
    except ComputerUseError:
        return False
    norm = _combo_norm_key(mods, main_key)
    return any(norm == blocked for blocked in _HARD_BLOCKED_KEYS)


def _vk_for(main_key: str) -> int:
    """主键名 → VK 码；未知键名抛 COMPUTER_USE_BLOCKED。"""
    vk = _VK_MAP.get(main_key)
    if vk is None:
        raise ComputerUseError(
            "COMPUTER_USE_BLOCKED",
            f"未知主键名：{main_key!r}（支持：小写字母 a-z、数字 0-9、"
            "f1-f24、enter/tab/esc/space/backspace/delete/insert/home/end/"
            "pageup/pagedown/上/下/左/右方向键）")
    return vk


def _send_inputs(inputs: list) -> None:
    """把 _INPUT 列表一次性发给 user32.SendInput；返回值非全量时抛错。"""
    user32 = _win_user32()
    if not inputs:
        return
    user32.SendInput.argtypes = [ctypes.c_ulong,
                                 ctypes.POINTER(_INPUT), ctypes.c_long]
    user32.SendInput.restype = ctypes.c_ulong
    arr = (ctypes.POINTER(_INPUT) * len(inputs))()
    for i, inp in enumerate(inputs):
        arr[i] = inp
    sent = user32.SendInput(len(arr), arr, ctypes.sizeof(_INPUT))
    if sent != len(arr):
        raise ComputerUseError(
            "COMPUTER_USE_ERROR",
            f"SendInput 仅发送 {sent}/{len(arr)} 个事件")


# ---------------------------------------------------------------- 鼠标事件构造

# Win32 鼠标事件标志（winuser.h）
_MOUSEEVENTF_MOVE = 0x0001
_MOUSEEVENTF_LEFTDOWN = 0x0002
_MOUSEEVENTF_LEFTUP = 0x0004
_MOUSEEVENTF_RIGHTDOWN = 0x0008
_MOUSEEVENTF_RIGHTUP = 0x0010
_MOUSEEVENTF_MIDDLEDOWN = 0x0020
_MOUSEEVENTF_MIDDLEUP = 0x0040
_MOUSEEVENTF_XDOWN = 0x0080
_MOUSEEVENTF_XUP = 0x0100
_MOUSEEVENTF_WHEEL = 0x0800
_MOUSEEVENTF_ABSOLUTE = 0x8000
_MOUSEEVENTF_VIRTUALDESK = 0x4000
_MOUSEEVENTF_HWHEEL = 0x1000

_BUTTON_FLAGS = {
    "left": (_MOUSEEVENTF_LEFTDOWN, _MOUSEEVENTF_LEFTUP),
    "right": (_MOUSEEVENTF_RIGHTDOWN, _MOUSEEVENTF_RIGHTUP),
    "middle": (_MOUSEEVENTF_MIDDLEDOWN, _MOUSEEVENTF_MIDDLEUP),
}


def _mouse_input(dx: int, dy: int, dw_flags: int,
                 mouse_data: int = 0) -> _INPUT:
    inp = _INPUT()
    inp.type = 0  # INPUT_MOUSE
    inp.mi.dx = dx
    inp.mi.dy = dy
    inp.mi.mouseData = mouse_data
    inp.mi.dwFlags = dw_flags
    inp.mi.time = 0
    inp.mi.dwExtraInfo = ctypes.cast(
        ctypes.create_string_buffer(0, 0), ctypes.POINTER(ctypes.c_ulong))
    return inp


def _key_input(vk_or_scan: int, up: bool,
               use_unicode: bool = False) -> _INPUT:
    """构造 KEYBDINPUT 事件。

    use_unicode=True 时 wScan 存放 Unicode 码点、dwFlags 含 KEYEVENTF_UNICODE；
    否则 wVk 存放 VK 码。
    """
    inp = _INPUT()
    inp.type = 1  # INPUT_KEYBOARD
    if use_unicode:
        inp.ki.wVk = 0
        inp.ki.wScan = vk_or_scan & 0xFFFF
        inp.ki.dwFlags = (0x04 if up else 0) | 0x08  # KEYEVENTF_UP | KEYEVENTF_UNICODE
    else:
        inp.ki.wVk = vk_or_scan
        inp.ki.wScan = 0
        inp.ki.dwFlags = 0x04 if up else 0
    inp.ki.time = 0
    inp.ki.dwExtraInfo = ctypes.cast(
        ctypes.create_string_buffer(0, 0), ctypes.POINTER(ctypes.c_ulong))
    return inp


# ---------------------------------------------------------------- 对外动作 API

def screenshot() -> dict:
    """抓全虚拟桌面，存 JPEG 临时文件，返回 {ok, path, width, height, scale, frame_id}。

    - Pillow 抓取失败 / 非 win32 → COMPUTER_USE_UNAVAILABLE 或 COMPUTER_USE_ERROR；
    - 文件宽 > 1600px 时等比缩放到 1600 宽、quality=70，否则原尺寸 quality=80；
    - scale = 图像宽 / 虚拟桌面逻辑宽（DPI 缩放因子），frame_id = 文件内容
      sha256 前 8 位（动作↔观察帧绑定）。
    """
    user32 = _win_user32()
    # 读虚拟桌面逻辑几何（用于 scale 计算）
    cx = user32.GetSystemMetrics(78)  # SM_CXVIRTUALSCREEN
    if cx <= 0:
        raise ComputerUseError(
            "COMPUTER_USE_ERROR", f"读取虚拟桌面宽度失败：{cx}")
    try:
        from PIL import Image, ImageGrab
    except Exception as e:
        raise ComputerUseError(
            "COMPUTER_USE_ERROR", f"Pillow 不可用：{e}") from None
    try:
        img = ImageGrab.grab(all_screens=True)
    except Exception as e:
        raise ComputerUseError(
            "COMPUTER_USE_ERROR", f"桌面截图失败：{e}") from None
    img = img.convert("RGB")
    # 压缩到目标宽度（> 1600px 时等比缩放）
    if img.width > 1600:
        ratio = 1600 / img.width
        img = img.resize((1600, max(1, int(img.height * ratio))),
                         Image.LANCZOS)
        quality = 70
    else:
        quality = 80
    ts = int(time.time() * 1000)
    fd, path = tempfile.mkstemp(prefix=f"cu_screenshot_{ts}_",
                                suffix=".jpg")
    os.close(fd)
    try:
        img.save(path, format="JPEG", quality=quality)
    except Exception as e:
        try:
            os.unlink(path)
        except OSError:
            pass
        raise ComputerUseError(
            "COMPUTER_USE_ERROR", f"保存截图失败：{e}") from None
    with open(path, "rb") as f:
        frame_id = hashlib.sha256(f.read()).hexdigest()[:8]
    return {"ok": True, "path": os.path.abspath(path),
            "width": img.width, "height": img.height,
            "scale": round(img.width / cx, 6), "frame_id": frame_id}


def click(x: int, y: int, button: str = "left", clicks: int = 1) -> dict:
    """在归一化坐标 (x,y) 点击；button ∈ left/right/middle，clicks 1–3（2=双击）。"""
    if button not in _BUTTON_FLAGS:
        raise ComputerUseError(
            "COMPUTER_USE_BLOCKED",
            f"非法 button：{button!r}（支持 left/right/middle）")
    clicks = int(clicks)
    if not (1 <= clicks <= 3):
        raise ComputerUseError(
            "COMPUTER_USE_BLOCKED", f"clicks 越界（要求 1–3）：{clicks}")
    virt = _virt_geom()
    lx, ly = normalized_to_logical(x, y, virt)
    dx, dy = logical_to_sendinput(lx, ly, virt)
    move_flags = (_MOUSEEVENTF_MOVE | _MOUSEEVENTF_ABSOLUTE |
                  _MOUSEEVENTF_VIRTUALDESK)
    down_flag, up_flag = _BUTTON_FLAGS[button]
    inputs = [_mouse_input(dx, dy, move_flags)]
    for _ in range(clicks):
        inputs.append(_mouse_input(0, 0, down_flag))
        inputs.append(_mouse_input(0, 0, up_flag))
    _send_inputs(inputs)
    return {"ok": True, "action": "click",
            "detail": {"button": button, "clicks": clicks,
                       "x": x, "y": y}}


def move(x: int, y: int) -> dict:
    """把光标移动到归一化坐标 (x,y)，不按下按键。"""
    virt = _virt_geom()
    lx, ly = normalized_to_logical(x, y, virt)
    dx, dy = logical_to_sendinput(lx, ly, virt)
    _send_inputs([_mouse_input(dx, dy,
                               _MOUSEEVENTF_MOVE | _MOUSEEVENTF_ABSOLUTE |
                               _MOUSEEVENTF_VIRTUALDESK)])
    return {"ok": True, "action": "move", "detail": {"x": x, "y": y}}


def type_text(text: str) -> dict:
    """逐字符键入 text（对中英文都可靠）。

    采用 KEYEVENTF_UNICODE 方案：每个字符以 Unicode 码点作为 wScan，
    dwFlags 含 KEYEVENTF_UNICODE，先发 keydown 再发 keyup，
    比 VkKeyScanW 逐字符映射 ASCII 更通用（无需查表、对非 Latin 字符也可靠）。
    无法映射的字符（如 surrogate 半区 \\uDC00–\\uDFFF）抛
    COMPUTER_USE_BLOCKED 并指明字符。
    """
    if not text:
        raise ComputerUseError("COMPUTER_USE_BLOCKED", "type_text 文本为空")
    _win_user32()  # 平台守卫（type 需要实际发键，非 win32 直接抛 UNAVAILABLE）
    inputs = []
    for ch in text:
        cp = ord(ch)
        # 校验可映射：BMP（0–0xFFFF）内的普通字符均可用 Unicode 键入；
        # surrogate 半区（0xDC00–0xDFFF）单独无法映射，明确拦截。
        if 0xDC00 <= cp <= 0xDFFF:
            raise ComputerUseError(
                "COMPUTER_USE_BLOCKED",
                f"字符 {ch!r}（U+{cp:04X}）为 surrogate 半区码点，无法键入")
        if cp > 0x10FFFF:
            raise ComputerUseError(
                "COMPUTER_USE_BLOCKED",
                f"字符 {ch!r}（U+{cp:04X}）超出 Unicode 合法范围")
        inputs.append(_key_input(cp, up=False, use_unicode=True))
        inputs.append(_key_input(cp, up=True, use_unicode=True))
    _send_inputs(inputs)
    return {"ok": True, "action": "type", "detail": {"chars": len(text)}}


def key(combo: str) -> dict:
    """发送组合键（如 "ctrl+s" / "ctrl+alt+delete"）。

    危险组合键（alt+f4 / ctrl+shift+delete / ctrl+alt+del，mod 顺序无关）
    在 SendInput 之前直接抛 COMPUTER_USE_BLOCKED，不发出任何输入。
    """
    if not combo or not isinstance(combo, str):
        raise ComputerUseError("COMPUTER_USE_BLOCKED", "空组合键")
    # 危险键硬拦截（在发任何 SendInput 之前）
    if _is_blocked_combo(combo):
        raise ComputerUseError(
            "COMPUTER_USE_BLOCKED",
            f"危险组合键 {combo!r} 被硬拦截，不执行")
    mods, main_key = _parse_combo(combo)
    # mod VK 码
    mod_vks = [_vk_for(m) for m in mods]
    main_vk = _vk_for(main_key)
    _win_user32()  # 平台守卫
    # 顺序：按下 mods → 按下主键 → 释放主键 → 释放 mods（倒序）
    inputs = [_key_input(v, up=False) for v in mod_vks]
    inputs.append(_key_input(main_vk, up=False))
    inputs.append(_key_input(main_vk, up=True))
    inputs.extend(_key_input(v, up=True) for v in reversed(mod_vks))
    _send_inputs(inputs)
    return {"ok": True, "action": "key", "detail": {"combo": combo}}


def scroll(x: int, y: int, dx: int = 0, dy: int = 0) -> dict:
    """在归一化坐标 (x,y) 处滚动；dx/dy 为滚轮刻度（±100 内），dy 垂直、dx 水平。

    先 move 定位，再发 WHEEL 事件：
    - 垂直滚轮：dwMouseWheel = dy * 120（WHEEL 默认单位）；
    - 水平滚轮：dwMouseWheel 低 16 位 = dx * 120、高 16 位 = 0
      （Win32 水平滚动约定：MOUSEEVENTF_WHEEL | MOUSEEVENTF_HWHEEL）。
    """
    dx, dy = int(dx), int(dy)
    for label, val in (("dx", dx), ("dy", dy)):
        if abs(val) > 100:
            raise ComputerUseError(
                "COMPUTER_USE_BLOCKED",
                f"scroll {label} 越界（要求 ±100 内）：{val}")
    virt = _virt_geom()
    lx, ly = normalized_to_logical(x, y, virt)
    dxs, dys = logical_to_sendinput(lx, ly, virt)
    move_flags = (_MOUSEEVENTF_MOVE | _MOUSEEVENTF_ABSOLUTE |
                  _MOUSEEVENTF_VIRTUALDESK)
    inputs = [_mouse_input(dxs, dys, move_flags)]
    if dy:
        # 垂直：dwMouseWheel = dy * 120（WHEEL 默认单位）
        wheel_data = (dy * 120) & 0xFFFFFFFF
        inputs.append(_mouse_input(0, 0, _MOUSEEVENTF_WHEEL, wheel_data))
    if dx:
        # 水平：dwMouseWheel 低 16 位 = dx * 120、高 16 位 = 0
        # 需同时带 MOUSEEVENTF_HWHEEL 标志
        h_data = (dx * 120) & 0xFFFF
        wheel_data = h_data  # 高 16 位保持 0
        inputs.append(_mouse_input(0, 0,
                                   _MOUSEEVENTF_WHEEL | _MOUSEEVENTF_HWHEEL,
                                   wheel_data))
    _send_inputs(inputs)
    return {"ok": True, "action": "scroll",
            "detail": {"x": x, "y": y, "dx": dx, "dy": dy}}
