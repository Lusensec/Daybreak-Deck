"""原生 WebView2 内嵌浏览器（v2.3.0，仅 Windows 窗口模式）。

为什么需要它：链接类工具原先用 `<iframe>` 承载，目标站点只要返回
`X-Frame-Options: SAMEORIGIN/DENY` 或 CSP `frame-ancestors`，WebView2 就会拒绝渲染
（Bing / Google 等主流站点均如此）。本模块在主窗口内创建一个无边框子窗体，子窗体里放
**独立的原生 WebView2 控件**——目标网页成为顶层文档，不再受「被嵌入」限制，Cookie 也是
第一方并可随 profile 持久化。

实现要点：
- 子窗体 `TopLevel=False` 挂到 pywebview 主窗体，坐标用物理像素（DPI 换算由后端完成）；
- 每个浏览器标签一个子窗体 + WebView2，切换标签只显隐、不销毁，保留页面状态；
- 所有 WinForms 操作经 `form.Invoke` 切到 UI 线程；
- 调试：通用设置「允许调试内置浏览器网页」（browser_devtools）开启时，AreDevToolsEnabled
  为 True，且每次右键在默认菜单追加「调试页面…」→ 打开独立 DevTools 窗口；默认关闭。
- 任何环境问题（非 Windows / 窗口未就绪 / WebView2 初始化失败）都抛 NativeBrowserError，
  由前端回退到 iframe 方案。
"""

from __future__ import annotations

import os
import sys
import threading
from pathlib import Path
from typing import Optional

_LOCK = threading.RLock()
_HOSTS: dict[str, "_Host"] = {}
_SUSPENDED = False
# UI 线程调度超时：Invoke 本身没有超时，UI 线程不抽消息时会永久阻塞调用线程
_UI_TIMEOUT = 30.0
# 当前主题背景色（RGB 0-255 三元组）与色域，由 browser.set_theme RPC 同步
# 默认深色：与 AppShell 的 --bg 初始值一致
_THEME_BG: tuple[int, int, int] = (0x1E, 0x1F, 0x24)
_THEME_SCHEME: str = "dark"


class NativeBrowserError(Exception):
    """原生浏览器不可用/操作失败；main.py 会转成 BridgeError 返回前端。"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def available() -> bool:
    """当前进程是否具备原生嵌入条件（仅判断平台，真正成功与否以 attach 为准）。"""
    return sys.platform == "win32"


def _winforms():
    from webview.platforms import winforms as wf

    return wf


def _edge():
    from webview.platforms import edgechromium as ec

    return ec


def _active_form():
    """pywebview 主窗体（native）；未创建/服务模式 → None。"""
    try:
        import webview

        w = webview.windows[0] if webview.windows else None
        return getattr(w, "native", None) if w is not None else None
    except Exception:
        return None


def _ui(form, fn, timeout: float | None = _UI_TIMEOUT):
    """在主窗体 UI 线程同步执行 fn（RPC 在 asyncio 线程里跑）。

    `form.Invoke` 没有超时：UI 线程一旦不再抽消息（窗口最小化到托盘、
    WebView2 合成暂停或同步 UI 操作卡住），调用线程会永久阻塞。这里改用
    BeginInvoke + Event 等待，超时抛 BROWSER_UI_TIMEOUT，让上层按普通浏览器
    错误结束节点，而不是把工作流线程挂死。
    """
    from System import Action

    if not form.InvokeRequired:
        fn()
        return

    done = threading.Event()
    holder: dict = {}

    def _run() -> None:
        try:
            fn()
        except Exception as e:  # noqa: BLE001 —— 回传给调用线程统一处理
            holder["error"] = e
        finally:
            done.set()

    try:
        form.BeginInvoke(Action(_run))
    except Exception as e:
        raise NativeBrowserError(
            "BROWSER_UI_INVOKE_FAILED", f"浏览器 UI 调度失败：{e}") from e
    if timeout is None:
        done.wait()
    elif not done.wait(float(timeout)):
        raise NativeBrowserError(
            "BROWSER_UI_TIMEOUT", f"浏览器 UI 线程无响应（{float(timeout):g}s）")
    error = holder.get("error")
    if error is not None:
        if isinstance(error, BaseException):
            raise error
        raise NativeBrowserError("BROWSER_UI_CALLBACK_FAILED", str(error))


def _dpi_scale(form) -> float:
    try:
        import ctypes

        h = form.Handle
        hwnd = h.ToInt32() if hasattr(h, "ToInt32") else int(h)
        dpi = ctypes.windll.user32.GetDpiForWindow(hwnd)
        return (dpi / 96.0) if dpi else 1.0
    except Exception:
        return 1.0


def _profile_dir() -> str:
    """浏览器专用 WebView2 profile：与主界面 profile 分开，避免互相清理（shared 默认）。"""
    return _profile_dir_for_tab("")


def _profile_dir_for_tab(tab_id: str) -> str:
    """按 tab_id 尾部 ·<profile_id> 后缀解析 profile 目录。

    后缀规则（中点 U+00B7）：
      - 无后缀 / 后缀为 shared → data/browser-webview2
      - 后缀为有效 profile_id → data/browser-profiles/<profile_id>
    目录不存在时自动创建。
    """
    # 解析 tab_id 尾部 ·<profile_id> 后缀
    profile_id = ""
    if "·" in tab_id:
        profile_id = tab_id.rsplit("·", 1)[-1].strip()

    # shared 或空 → 默认目录
    if not profile_id or profile_id == "shared":
        if getattr(sys, "frozen", False):
            base = Path(sys.executable).resolve().parent / "data"
        else:
            from .menu_service import project_root as _pr
            base = Path(_pr()) / "data"
        target = base / "browser-webview2"
        target.mkdir(parents=True, exist_ok=True)
        return str(target)

    # 验证 profile 是否存在（延迟导入避免循环引用）
    try:
        from . import browser_profile_service
        if not browser_profile_service.validate_profile_id(profile_id):
            print(f"[bridge] profile {profile_id!r} 不存在，降级为 shared（tab={tab_id}）")
            return _profile_dir()
    except Exception:
        return _profile_dir()

    # 取 profile 目录
    try:
        from . import browser_profile_service
        return browser_profile_service.profile_dir_for(profile_id)
    except Exception:
        return _profile_dir()


def _devtools_enabled() -> bool:
    """通用设置「允许调试内置浏览器网页」当前值（默认关；读失败按关处理）。"""
    try:
        from . import settings_service

        return bool(settings_service.get_all().get("browser_devtools", False))
    except Exception:
        return False


# 隐藏会话（工作流 / Agent）后台运行：Chromium 默认会对隐藏/被遮挡页面降频，定时器与
# 渲染回调被节流后，等待元素、轮询页面状态很容易误超时。这里关闭相关节流开关。
#
# 注意：WebView2 要求同一 user data folder 下的环境参数一致（见 _acquire_env），
# 无法按标签分别传参；因此交互标签改用「隐藏即挂起」（hide() → _Host.suspend）停止
# 后台执行，实际只有 wf:: / ag:: 后台会话在隐藏态保持免节流运行。
_EXTRA_BROWSER_ARGS = (
    "--disable-features=ElasticOverscroll "
    "--disable-background-timer-throttling "
    "--disable-renderer-backgrounding "
    "--disable-backgrounding-occluded-windows"
)


def _is_automation_tab(tab_id: str) -> bool:
    """工作流/Agent 后台会话（隐藏态也要保持页面活跃，不参与交互标签的挂起策略）。

    wf::<workflow_id> 为工作流浏览器会话；浏览器::Agent-<aid8> 为全局 Agent 专属标签；
    ag:: 为历史/兼容前缀。
    """
    return str(tab_id).startswith(("wf::", "ag::", "浏览器::Agent-"))


def _pac_url() -> str:
    """内置浏览器的 PAC 地址（--proxy-pac-url 用）。

    未配置代理时返回空串（不加启动参数，浏览器保持默认/system 代理行为）。
    bridge 端口是动态的（48765..48769，network_share 重启后也会变），故运行时
    懒导入 main 读取，避免模块顶层循环依赖。"""
    try:
        from . import settings_service

        if not settings_service.proxy_spec():
            return ""
    except Exception:
        return ""
    try:
        from . import main as _main

        port = _main._current_port or _main._ACTIVE_PORT
    except Exception:
        return ""
    return f"http://127.0.0.1:{int(port)}/proxy.pac"


def _browser_args() -> str:
    """Chromium 启动参数：节流开关 +（已配置代理时）PAC 脚本地址。

    代理走进程级 --proxy-pac-url（可靠），由 PAC 按「走代理的域名」分流：
    仅命中 domains 的站点走代理，其余（含国内站点）直连。
    CDP Network.setProxy 对 WebView2 无效，已弃用。

    注意：结果必须对同一配置保持稳定——WebView2 要求同 user data folder 下
    各环境参数一致（见 _acquire_env）；多次配置变更由环境缓存的重建时机兜底，
    PAC 响应带 Cache-Control: no-store，新浏览器进程每次都会重新拉取脚本。"""
    args = _EXTRA_BROWSER_ARGS
    pac = _pac_url()
    if pac:
        args += f" --proxy-pac-url={pac}"
    return args


# ---- v3.2.21：按 profile 目录共享 WebView2 环境（修复多标签空白页）----
# WebView2 同进程内同一 user data folder 只允许一套一致的 AdditionalBrowserArguments：
# 第二个 WebView2 控件若用不同参数新建环境，CreateCoreWebView2ControllerAsync 会抛
# 0x8007139F（ERROR_INVALID_STATE），初始化失败、页面一片空白。
# 旧实现每个宿主各自建环境，而 --proxy-pac-url 曾带 per-host 时间戳 → 配置代理后
# 同目录只有第一个标签能初始化成功。现改为同目录共享一个环境实例，宿主引用计数归零
# 时丢弃缓存（关闭全部标签后再次打开会按最新设置重建环境与浏览器进程）。

class _EnvRef:
    """一个共享 WebView2 环境及当前使用它的宿主数量。"""

    __slots__ = ("env", "hosts")

    def __init__(self, env) -> None:
        self.env = env
        self.hosts = 0


_ENVS: dict[str, _EnvRef] = {}


def _env_key(profile_dir: str) -> str:
    """环境缓存键：规范化后的 profile 目录（Windows 下大小写不敏感）。"""
    try:
        return os.path.normcase(os.path.abspath(str(profile_dir)))
    except Exception:
        return str(profile_dir)


def _acquire_env(profile_dir: str) -> _EnvRef:
    """取（必要时创建）profile 目录共享的 CoreWebView2Environment（必须在 UI 线程调用）。"""
    key = _env_key(profile_dir)
    ref = _ENVS.get(key)
    if ref is not None:
        ref.hosts += 1
        return ref
    try:
        from Microsoft.Web.WebView2.Core import (
            CoreWebView2Environment,
            CoreWebView2EnvironmentOptions,
        )
    except Exception as e:
        raise NativeBrowserError(
            "BROWSER_ENV_UNAVAILABLE", f"WebView2 环境不可用：{e}") from e
    opts = CoreWebView2EnvironmentOptions()
    opts.AdditionalBrowserArguments = _browser_args()
    # 允许运行时注入扩展（_Host._load_extensions 用 Profile.AddBrowserExtensionAsync）；
    # 不调用添加扩展时该开关本身无副作用
    try:
        opts.AreBrowserExtensionsEnabled = True
    except Exception:
        pass
    try:
        task = CoreWebView2Environment.CreateAsync(None, profile_dir, opts)
        if not task.Wait(20000):
            raise NativeBrowserError("BROWSER_ENV_TIMEOUT", "WebView2 环境初始化超时")
        env = task.Result
    except NativeBrowserError:
        raise
    except Exception as e:
        raise NativeBrowserError(
            "BROWSER_ENV_FAILED", f"WebView2 环境创建失败：{e}") from e
    ref = _EnvRef(env)
    ref.hosts = 1
    _ENVS[key] = ref
    return ref


def _release_env(key: str, ref: _EnvRef) -> None:
    """宿主释放时归还环境引用；最后一个宿主释放后丢弃缓存。"""
    try:
        ref.hosts -= 1
        if ref.hosts <= 0 and _ENVS.get(key) is ref:
            _ENVS.pop(key, None)
    except Exception:
        pass


def _norm_rect(rect: dict) -> tuple[float, float, float, float]:
    try:
        x = float(rect.get("x", 0))
        y = float(rect.get("y", 0))
        w = float(rect.get("width", 0))
        h = float(rect.get("height", 0))
    except Exception:
        raise NativeBrowserError("BROWSER_BAD_RECT", "浏览器区域参数无效")
    if w <= 1 or h <= 1:
        raise NativeBrowserError("BROWSER_BAD_RECT", "浏览器区域尺寸无效")
    return x, y, w, h


class _Host:
    """单个标签的宿主子窗体 + WebView2。"""

    def __init__(self, form, tab_id: str, profile_dir: str) -> None:
        wf = _winforms()
        ec = _edge()
        self.tab_id = tab_id
        self.form = form  # v2.3.2：记住宿主窗体（主窗口或某个浮动子窗口）
        self.url = ""
        self.ready = False
        self.visible = False
        self._suspended = False
        self._suspend_task = None
        self._pending_url = ""
        self._zoom = 1.0
        self._menu_refs = ()  # 右键菜单自定义项引用（防 pythonnet 提前回收）

        self.container = wf.WinForms.Form()
        # .NET 枚举成员名 None 与 Python 关键字冲突，只能 getattr
        self.container.FormBorderStyle = getattr(wf.WinForms.FormBorderStyle, "None")
        self.container.TopLevel = False
        self.container.AutoScaleMode = getattr(wf.WinForms.AutoScaleMode, "None")
        self.container.BackColor = wf.Color.FromArgb(*_THEME_BG)
        self.container.Visible = False
        form.Controls.Add(self.container)

        self.view = ec.WebView2()
        self.container.Controls.Add(self.view)
        self.view.Dock = ec.WinForms.DockStyle.Fill
        # 先 Show 再隐藏：WebView2 需要控件已有窗口句柄才能完成异步初始化
        self.container.Show()
        self.container.Visible = False
        self.view.CoreWebView2InitializationCompleted += self._on_ready
        # 扩展加载（Chrome/Edge 兼容 unpacked/CRX）：按 tab_id 路由到「全局启用 ∩
        # profile 白名单」，Agent 专属标签恒不加载（工具选择器稳定性，见
        # browser_extension_service）；实际注入在 _on_ready 里经 Profile API 完成
        self._ext_dirs: list = []
        try:
            from . import browser_extension_service
            self._ext_dirs = browser_extension_service.extension_dirs_for_tab(tab_id) or []
        except Exception as e:
            print(f"[bridge] 扩展目录解析失败 tab={tab_id}：{e}")
        # v3.2.21：所有宿主复用按 profile 目录共享的同一个 CoreWebView2Environment，
        # 避免「同 UDF 不同参数的第二套环境」初始化失败（0x8007139F → 空白页）
        self._env_key = _env_key(profile_dir)
        self._env_ref = None
        ref = _acquire_env(profile_dir)
        self._env_ref = ref
        try:
            self.view.EnsureCoreWebView2Async(ref.env, None)
        except Exception:
            self.dispose()
            raise

    # ---- WebView2 生命周期 ----
    def _apply_ua_override(self) -> None:
        """若该标签绑定的 profile 配了 user_agent，通过 CDP 覆盖 WebView2 默认 UA。

        在 _on_ready 完成初始化后及每次导航（NavigationStarting）时调用；
        未配 user_agent 的 profile 不做覆盖，保持 WebView2 默认 UA。
        """
        try:
            # 从 tab_id 解析 profile_id（与 _profile_dir_for_tab 相同的规则）
            profile_id = ""
            if "·" in self.tab_id:
                profile_id = self.tab_id.rsplit("·", 1)[-1].strip()
            if not profile_id or profile_id == "shared":
                return
            from . import browser_profile_service
            profile = browser_profile_service.get_profile(profile_id)
            if not profile:
                return
            ua = str(profile.get("user_agent", "")).strip()
            if not ua:
                return
            core = self.view.CoreWebView2
            if core is None:
                return
            import json as _json
            params = _json.dumps({"userAgent": ua})
            core.CallDevToolsProtocolMethodAsync("Network.setUserAgentOverride", params)
        except Exception as e:
            print(f"[bridge] UA 覆盖失败 tab={self.tab_id}: {e}")

    def _load_extensions(self) -> None:
        """把该标签绑定的扩展注入当前 profile（WebView2 BrowserExtension API）。

        旧实现引用的 CoreWebView2EnvironmentOptions.LoadExtensionPath /
        CreateCoreWebView2EnvironmentWithOptions 在当前 WebView2 SDK（1.0.3856）里
        并不存在，配置扩展后反而会让宿主创建直接抛错；这里改为运行时
        Profile.AddBrowserExtensionAsync（需环境开启 AreBrowserExtensionsEnabled）。
        扩展按 profile 持久化（同目录标签共享可见）。
        """
        if not self._ext_dirs:
            return
        try:
            profile = self.view.CoreWebView2.Profile
        except Exception as e:
            print(f"[bridge] 扩展加载跳过 tab={self.tab_id}：{e}")
            return
        for d in self._ext_dirs:
            try:
                task = profile.AddBrowserExtensionAsync(d)
                if not task.Wait(10000):
                    print(f"[bridge] 扩展加载超时 tab={self.tab_id} path={d}")
                    continue
                print(f"[bridge] 扩展已加载 tab={self.tab_id} path={d}")
            except Exception as e:
                print(f"[bridge] 扩展加载失败 tab={self.tab_id} path={d}：{e}")

    def _on_ready(self, _sender, args) -> None:
        try:
            if not args.IsSuccess:
                print(f"[bridge] 原生浏览器初始化失败 tab={self.tab_id}: {args.InitializationException}")
                return
            self.ready = True
            core = self.view.CoreWebView2
            try:
                core.NewWindowRequested += self._on_new_window
                # 「允许调试内置浏览器网页」开关：关时不暴露 DevTools，也不在右键菜单加项
                core.ContextMenuRequested += self._on_context_menu
                # WebView2 的 zoom 按 origin 持久化，导航后可能被重置为 1.0；
                # 导航前后都重新应用，保证工作流视口始终固定。
                core.NavigationStarting += self._on_navigation_zoom
                core.NavigationCompleted += self._on_navigation_zoom
                settings = core.Settings
                settings.AreDefaultContextMenusEnabled = True
                settings.AreDevToolsEnabled = _devtools_enabled()
                settings.IsStatusBarEnabled = False
                settings.IsSwipeNavigationEnabled = False
            except Exception as e:
                print(f"[bridge] 原生浏览器设置项应用失败（忽略）：{e}")
            try:
                self.view.ZoomFactor = self._zoom
            except Exception as e:
                print(f"[bridge] 恢复浏览器缩放失败 tab={self.tab_id}: {e}")
            # 设置 WebView2 渲染表面默认背景色（加载/空白/错误态与主题同色，不再白闪）
            try:
                controller = self.view.Controller
                if controller is not None:
                    controller.DefaultBackgroundColor = wf.Color.FromArgb(255, *_THEME_BG)
            except Exception as e:
                print(f"[bridge] 设置浏览器默认背景色失败 tab={self.tab_id}: {e}")
            try:
                # 隐藏网页默认滚动条轨道（保留滚动能力）+ 注入 color-scheme 让 Chromium
                # 内部控件（表单/滚动条/默认背景）跟随主题色域
                scheme = _THEME_SCHEME
                script = (
                    "(() => { const s = document.createElement('style'); "
                    f"s.textContent = ':root{{scrollbar-width:none;-ms-overflow-style:none;"
                    f"color-scheme:{scheme}}}"
                    "::-webkit-scrollbar{width:0;height:0;display:none}'; "
                    "document.documentElement.appendChild(s); })();"
                )
                core.AddScriptToExecuteOnDocumentCreated(script)
            except Exception as e:
                print(f"[bridge] 浏览器样式注入失败（忽略）：{e}")
            # 扩展注入（必须在 profile 就绪后；失败只记录，不影响页面）
            self._load_extensions()
            # 应用 profile 的 UA 覆盖（在 pending_url 导航前生效）
            self._apply_ua_override()
            if self._pending_url:
                core.Navigate(self._pending_url)
                self._pending_url = ""
            print(f"[bridge] 原生浏览器初始化完成 tab={self.tab_id} url={self.url}")
        except Exception as e:
            print(f"[bridge] 原生浏览器 ready 回调异常 tab={self.tab_id}: {e}")

    def _on_navigation_zoom(self, _sender, _args) -> None:
        try:
            self.view.ZoomFactor = self._zoom
        except Exception:
            pass
        # 每次导航后重新应用 UA 覆盖（NavigationCompleted 钩子；
        # NavigationStarting 里 ZoomFactor 尚未就绪但 CDP 可用，
        # 统一在此处调用，两次触发时第二次幂等）
        self._apply_ua_override()

    def _on_context_menu(self, _sender, args) -> None:
        """右键菜单：开关开启时在默认菜单末尾追加「分隔线 + 调试页面…」。

        每次右键都重新读设置 → 切换开关后无需重建宿主，下次右键立即生效。"""
        try:
            if not _devtools_enabled():
                return
            from Microsoft.Web.WebView2.Core import CoreWebView2ContextMenuItemKind

            core = self.view.CoreWebView2
            env = core.Environment
            sep = env.CreateContextMenuItem("", None, CoreWebView2ContextMenuItemKind.Separator)
            item = env.CreateContextMenuItem("调试页面…", None, CoreWebView2ContextMenuItemKind.Command)
            item.CustomItemSelected += self._on_devtools_selected
            args.MenuItems.Add(sep)
            args.MenuItems.Add(item)
            # 持有引用直到下次右键（避免 pythonnet 提前回收导致点击回调丢失）
            self._menu_refs = (sep, item)
        except Exception as e:
            print(f"[bridge] 浏览器右键菜单追加调试项失败（忽略）：{e}")

    def _on_devtools_selected(self, _sender, _args) -> None:
        """点击「调试页面…」：打开当前页面 DevTools（独立窗口，可重复打开聚焦）。"""
        try:
            core = self.view.CoreWebView2
            core.Settings.AreDevToolsEnabled = True
            core.OpenDevToolsWindow()
            print(f"[bridge] 已打开内置浏览器 DevTools tab={self.tab_id} url={self.url}")
        except Exception as e:
            print(f"[bridge] 打开 DevTools 失败 tab={self.tab_id}: {e}")

    def _on_new_window(self, _sender, args) -> None:
        """target=_blank / window.open：在当前标签内跳转，避免弹出无壳窗口。"""
        try:
            uri = args.Uri
            args.Handled = True
            if uri and self.ready:
                self.view.CoreWebView2.Navigate(uri)
        except Exception as e:
            print(f"[bridge] 原生浏览器新窗口处理失败（忽略）：{e}")

    def navigate(self, url: str) -> None:
        self.url = url
        if self.ready:
            # 挂起态下导航前先恢复（挂起页面不处理导航；恢复后 set_visible(True) 幂等）
            self.resume()
            self.view.CoreWebView2.Navigate(url)
        else:
            self._pending_url = url

    def reload(self) -> None:
        if self.ready:
            self.view.CoreWebView2.Reload()

    def set_rect(self, x: float, y: float, w: float, h: float, scale: float,
                 zoom: float | None = None) -> None:
        wf = _winforms()
        px = int(round(x * scale))
        py = int(round(y * scale))
        pw = max(1, int(round(w * scale)))
        ph = max(1, int(round(h * scale)))
        self.container.Location = wf.Point(px, py)
        self.container.Size = wf.Size(pw, ph)
        if zoom is not None:
            try:
                # WebView2 的 CSS 视口 = 控件尺寸 / ZoomFactor。
                # 预览层传入等比缩放后的矩形与 zoom，使逻辑视口始终固定。
                self._zoom = max(0.25, min(5.0, float(zoom)))
                self.view.ZoomFactor = self._zoom
            except Exception as e:
                print(f"[bridge] 设置浏览器缩放失败 tab={self.tab_id}: {e}")

    def reparent(self, new_form) -> None:
        """把宿主容器移到另一个顶层窗体（主窗口 ↔ 浮动子窗口）。

        复用同一个 WebView2 控件与页面状态，避免「脱离后新建一份页面」造成双份内存。
        必须在目标窗体的 UI 线程上调用（pywebview 的窗体共用同一消息循环）。
        """
        old = self.form
        if old is new_form:
            return
        try:
            self.container.Visible = False
        except Exception:
            pass
        if old is not None:
            try:
                old.Controls.Remove(self.container)
            except Exception as e:
                print(f"[bridge] 浏览器宿主移除旧窗体失败（忽略）：{e}")
        self.form = new_form
        self.container.TopLevel = False
        new_form.Controls.Add(self.container)
        self.container.Visible = False

    def set_visible(self, visible: bool) -> None:
        # v2.3.5：仅在「隐藏 → 显示」的瞬间抢占焦点。
        # 之前每次 attach/activate 都 Focus，会把用户正在地址栏输入的键盘焦点抢进网页。
        was_visible = self.visible
        self.visible = bool(visible)
        if visible:
            # 隐藏期间被挂起的页面在重新显示前恢复执行（未挂起时为空操作）
            self.resume()
            self.container.Show()
        self.container.Visible = bool(visible)
        if visible:
            self.container.BringToFront()
            if not was_visible:
                try:
                    self.view.Focus()
                except Exception:
                    pass
        elif not _is_automation_tab(self.tab_id):
            # 交互标签隐藏即挂起（切标签 / 离开浏览器页 / 弹层遮挡）：
            # 停止后台 JS、定时器与渲染，重新显示时 resume；页面状态保持不变。
            self.suspend()

    def suspend(self) -> None:
        """挂起隐藏态 WebView2：停止页面 JS/定时器/渲染，保留文档与页面状态。

        WebView2 要求控件不可见时才能挂起；TrySuspendAsync 异步完成，不阻塞 UI 线程。
        """
        if self._suspended:
            return
        try:
            core = self.view.CoreWebView2
            if core is None:
                return
            self._suspend_task = core.TrySuspendAsync()
            self._suspended = True
        except Exception as e:
            print(f"[bridge] 挂起浏览器页面失败 tab={self.tab_id}（忽略）：{e}")

    def resume(self) -> None:
        """恢复被挂起的 WebView2（重新显示前调用；未挂起时为空操作）。"""
        if not self._suspended:
            return
        try:
            core = self.view.CoreWebView2
            if core is not None and core.IsSuspended:
                core.Resume()
        except Exception as e:
            print(f"[bridge] 恢复浏览器页面失败 tab={self.tab_id}（忽略）：{e}")
        finally:
            self._suspended = False
            self._suspend_task = None

    def dispose(self) -> None:
        try:
            self.container.Visible = False
        except Exception:
            pass
        try:
            self.container.Controls.Remove(self.view)
        except Exception:
            pass
        try:
            self.view.Dispose()
        except Exception:
            pass
        try:
            self.container.Dispose()
        except Exception:
            pass
        ref = getattr(self, "_env_ref", None)
        if ref is not None:
            self._env_ref = None
            _release_env(getattr(self, "_env_key", ""), ref)


def _form_hosts(form) -> list["_Host"]:
    """只返回挂在指定窗体上的宿主：主窗口切标签不能误伤浮动子窗口里的浏览器，反之亦然。"""
    return [h for h in _HOSTS.values() if h.form is form]


def _require_form():
    if not available():
        raise NativeBrowserError("BROWSER_UNSUPPORTED", "当前平台不支持原生内嵌浏览器")
    form = _active_form()
    if form is None:
        raise NativeBrowserError("BROWSER_NO_WINDOW", "主窗口尚未就绪，无法创建原生浏览器")
    return form


def _get_host(tab_id: str) -> "_Host":
    """按标签标识取宿主；未 Windows / 标签不存在时抛错（工作流会话内部接口）。"""
    if not available():
        raise NativeBrowserError("BROWSER_UNSUPPORTED", "当前平台不支持原生内嵌浏览器")
    if not tab_id:
        raise NativeBrowserError("BROWSER_BAD_TAB", "缺少浏览器标签标识")
    with _LOCK:
        host = _HOSTS.get(tab_id)
    if host is None:
        raise NativeBrowserError("BROWSER_NO_TAB", f"浏览器会话不存在: {tab_id}")
    return host


def has_session(tab_id: str) -> bool:
    """标签会话是否已创建（不触发 UI 线程调用，可在任意线程安全使用）。"""
    if not available():
        return False
    with _LOCK:
        return bool(tab_id) and str(tab_id) in _HOSTS


def active_tab_id() -> str:
    """当前可见的内置浏览器标签；没有可见标签时返回空串（调用方退回隐藏会话）。"""
    if not available():
        return ""
    with _LOCK:
        hosts = list(_HOSTS.values())
    for host in hosts:
        if getattr(host, "visible", False):
            return host.tab_id
    return ""


def list_sessions() -> "list[dict]":
    """列出全部内置浏览器会话（tab_id / url / visible / ready）。"""
    if not available():
        return []
    with _LOCK:
        hosts = list(_HOSTS.values())
    out = []
    for host in hosts:
        try:
            url = host.url or ""
        except Exception:  # noqa: BLE001
            url = ""
        out.append({
            "tab_id": host.tab_id,
            "url": url,
            "visible": bool(getattr(host, "visible", False)),
            "ready": bool(getattr(host, "ready", False)),
        })
    return out


def core_for(tab_id: str):
    """取标签对应的 CoreWebView2（在宿主自己的 UI 线程上读取）；未就绪按 NO_TAB 处理。"""
    host = _get_host(tab_id)
    holder: dict = {}

    def _do():
        holder["core"] = host.view.CoreWebView2

    _ui(host.form, _do)
    core = holder.get("core")
    if core is None:
        raise NativeBrowserError("BROWSER_NO_TAB", f"浏览器会话尚未就绪: {tab_id}")
    return core


def attach(tab_id: str, url: str, rect: dict, show: bool = True,
           zoom: float | None = None) -> dict:
    """创建/更新标签宿主并（可选）激活显示。"""
    if not tab_id:
        raise NativeBrowserError("BROWSER_BAD_TAB", "缺少浏览器标签标识")
    if not url:
        raise NativeBrowserError("BROWSER_BAD_URL", "链接地址为空")
    x, y, w, h = _norm_rect(rect)
    form = _require_form()

    global _SUSPENDED
    with _LOCK:
        def _do():
            global _SUSPENDED
            host = _HOSTS.get(tab_id)
            if host is None:
                host = _Host(form, tab_id, _profile_dir_for_tab(tab_id))
                _HOSTS[tab_id] = host
            else:
                # 从浮动子窗口收回时复用同一个 WebView2（不销毁重建）
                host.reparent(form)
            scale = _dpi_scale(form)
            host.set_rect(x, y, w, h, scale, zoom=zoom)
            # 若页面已经自行跳转到该 URL（链接点击 / 站内跳转），不要再 Navigate，
            # 否则地址栏同步会触发一次多余的重载，丢失页面状态
            current = ""
            try:
                core = host.view.CoreWebView2
                current = (core.Source or "") if core is not None else ""
            except Exception:
                current = ""
            if host.url != url and current != url:
                host.navigate(url)
            if show:
                _SUSPENDED = False
                for other in _form_hosts(form):
                    other.set_visible(other.tab_id == tab_id)
            else:
                host.set_visible(False)

        _ui(form, _do)
    return {"ok": True}


def set_rect(rect: dict) -> dict:
    x, y, w, h = _norm_rect(rect)
    form = _require_form()
    with _LOCK:
        def _do():
            # 浮层挂起期（hide() 置 _SUSPENDED）跳过矩形同步：宿主本就隐藏，
            # 前端 ResizeObserver 的持续推送既无效还可能先于浮层关闭后的 attach 抢跑
            if _SUSPENDED:
                return
            scale = _dpi_scale(form)
            for host in _form_hosts(form):
                host.set_rect(x, y, w, h, scale)

        _ui(form, _do)
    return {"ok": True}


def activate(tab_id: str) -> dict:
    form = _require_form()
    global _SUSPENDED
    with _LOCK:
        def _do():
            global _SUSPENDED
            _SUSPENDED = False
            for host in _form_hosts(form):
                host.set_visible(host.tab_id == tab_id)

        _ui(form, _do)
    return {"ok": True}


def hide() -> dict:
    form = _require_form()
    global _SUSPENDED
    with _LOCK:
        def _do():
            global _SUSPENDED
            _SUSPENDED = True
            for host in _form_hosts(form):
                host.set_visible(False)  # 交互标签在 set_visible(False) 内自动挂起

        _ui(form, _do)
    return {"ok": True}


def reload(tab_id: str) -> dict:
    form = _require_form()
    with _LOCK:
        host = _HOSTS.get(tab_id)
        if host is None:
            raise NativeBrowserError("BROWSER_NO_TAB", "浏览器标签不存在")

    _ui(form, host.reload)
    return {"ok": True}


def navigate(tab_id: str, url: str) -> dict:
    if not url:
        raise NativeBrowserError("BROWSER_BAD_URL", "链接地址为空")
    form = _require_form()
    with _LOCK:
        host = _HOSTS.get(tab_id)
        if host is None:
            raise NativeBrowserError("BROWSER_NO_TAB", "浏览器标签不存在")

    _ui(form, lambda: host.navigate(url))
    return {"ok": True}


def _history_move(tab_id: str, back: bool) -> dict:
    """WebView2 自身的会话前进/后退（能覆盖网页内链接点击产生的历史）。"""
    form = _require_form()
    with _LOCK:
        host = _HOSTS.get(tab_id)
        if host is None:
            raise NativeBrowserError("BROWSER_NO_TAB", "浏览器标签不存在")

    def _do():
        try:
            core = host.view.CoreWebView2
            if core is None:
                return
            if back and core.CanGoBack:
                core.GoBack()
            elif not back and core.CanGoForward:
                core.GoForward()
        except Exception:
            pass

    _ui(form, _do)
    return {"ok": True}


def back(tab_id: str) -> dict:
    return _history_move(tab_id, back=True)


def forward(tab_id: str) -> dict:
    return _history_move(tab_id, back=False)


def state(tab_id: str) -> dict:
    """当前地址与前进/后退可用性（供地址栏同步与按钮置灰）。"""
    form = _require_form()
    with _LOCK:
        host = _HOSTS.get(tab_id)
    out = {"url": "", "can_back": False, "can_forward": False, "is_loading": False}
    if host is None:
        return out

    def _do():
        try:
            core = host.view.CoreWebView2
            if core is None:
                return
            out["url"] = core.Source or ""
            out["can_back"] = bool(core.CanGoBack)
            out["can_forward"] = bool(core.CanGoForward)
            out["is_loading"] = bool(core.IsLoading)
        except Exception:
            pass

    _ui(form, _do)
    return out


def list_tabs() -> list:
    """快照本进程已知的所有浏览器标签宿主（tab_id → 最后已知 URL）。

    供浮窗（?float=1 独立 JS 实例）挂载时一次性同步主窗口已开的标签——
    前端标签 store 不跨窗口共享，没有这个快照 RPC 浮窗内就「看不到」
    主窗口 Agent 专属标签（浏览器::Agent-xxx）等会话。
    URL 取 Python 侧登记的最后值（不逐宿主走 UI 线程，避免阻塞）；
    新鲜 URL 由前端 browser.state 轮询补齐。
    """
    with _LOCK:
        items = list(_HOSTS.items())
    out = []
    for tab_id, host in items:
        try:
            url = str(getattr(host, "url", "") or "") or str(getattr(host, "_pending_url", "") or "")
        except Exception:
            url = ""
        out.append({"id": tab_id, "url": url})
    return out


def close(tab_id: str) -> dict:
    with _LOCK:
        host = _HOSTS.pop(tab_id, None)
    if host is not None:
        try:
            _ui(host.form, host.dispose)
        except Exception as e:
            print(f"[bridge] 原生浏览器释放失败 tab={tab_id}: {e}")
    return {"ok": True}


def close_all(timeout: float = _UI_TIMEOUT) -> None:
    """应用退出时释放全部原生控件（best-effort）。

    timeout：每个宿主等待 UI 线程的上限；退出路径传短值，避免窗体已销毁时拖慢退出。
    """
    with _LOCK:
        hosts = list(_HOSTS.values())
        _HOSTS.clear()
    for host in hosts:
        try:
            _ui(host.form, host.dispose, timeout=timeout)
        except Exception:
            pass


def apply_settings() -> None:
    """通用设置变更后同步到所有存活宿主（目前仅 AreDevToolsEnabled 需要即时应用）。"""
    if not available():
        return
    enabled = _devtools_enabled()
    with _LOCK:
        hosts = list(_HOSTS.values())
    for host in hosts:
        def _do(h=host):
            try:
                core = h.view.CoreWebView2
                if core is not None:
                    core.Settings.AreDevToolsEnabled = enabled
            except Exception:
                pass

        try:
            _ui(host.form, _do)
        except Exception:
            pass


# ---- 主题同步：前端切换明暗主题时更新所有 WebView2 宿主的背景色与 color-scheme ----

def set_theme_color(r: int, g: int, b: int, scheme: str = "dark") -> dict:
    """同步主题背景色到所有原生浏览器实例（宿主容器 + WebView2 渲染表面 + color-scheme）。"""
    global _THEME_BG, _THEME_SCHEME
    _THEME_BG = (max(0, min(255, r)), max(0, min(255, g)), max(0, min(255, b)))
    _THEME_SCHEME = scheme if scheme in ("dark", "light") else "dark"

    if not available():
        return {"ok": True, "updated": 0}

    wf = _winforms()
    color = wf.Color.FromArgb(*_THEME_BG)
    color_alpha = wf.Color.FromArgb(255, *_THEME_BG)
    script = f"document.documentElement.style.colorScheme='{_THEME_SCHEME}'"

    with _LOCK:
        hosts = list(_HOSTS.values())

    count = 0
    for host in hosts:
        def _do(h=host, _color=color, _color_alpha=color_alpha, _script=script):
            # 更新宿主容器背景
            try:
                h.container.BackColor = _color
            except Exception:
                pass
            # 更新 WebView2 渲染表面默认背景色
            try:
                controller = h.view.Controller
                if controller is not None:
                    controller.DefaultBackgroundColor = _color_alpha
            except Exception:
                pass
            # 对已加载页面即时切换 color-scheme（新页面走 AddScriptToExecuteOnDocumentCreated）
            try:
                if h.ready:
                    core = h.view.CoreWebView2
                    if core is not None:
                        core.ExecuteScriptAsync(_script)
            except Exception:
                pass

        try:
            _ui(host.form, _do, timeout=5.0)
            count += 1
        except Exception:
            pass

    return {"ok": True, "updated": count}


# ---- v2.3.2：把原生 WebView2 嵌入任意 pywebview 窗体（浮动子窗口里的浏览器标签） ----

def attach_to(form, tab_id: str, url: str, rect: dict, show: bool = True) -> dict:
    """在指定窗体上创建/更新一个独立浏览器宿主（不参与主窗口的标签互斥）。"""
    if not tab_id:
        raise NativeBrowserError("BROWSER_BAD_TAB", "缺少浏览器标签标识")
    if not url:
        raise NativeBrowserError("BROWSER_BAD_URL", "链接地址为空")
    x, y, w, h = _norm_rect(rect)
    if form is None:
        raise NativeBrowserError("BROWSER_NO_WINDOW", "目标窗口尚未就绪")

    with _LOCK:
        def _do():
            host = _HOSTS.get(tab_id)
            if host is None:
                host = _Host(form, tab_id, _profile_dir_for_tab(tab_id))
                _HOSTS[tab_id] = host
            else:
                # 主窗口 ↔ 浮窗：重挂同一控件，保留页面状态（不再 dispose 后重建）
                host.reparent(form)
            host.set_rect(x, y, w, h, _dpi_scale(form))
            if host.url != url:
                host.navigate(url)
            host.set_visible(bool(show))

        _ui(form, _do)
    return {"ok": True}


def reattach_to_main(tab_id: str) -> dict:
    """把浮动子窗口里的浏览器宿主重新挂回主窗口并隐藏（保留同一个 WebView2 页面）。

    浮动窗口关闭（用户点 × / 点击「已脱离」占位还原）时调用：控件回到主窗体但不显示，
    等主窗口的 BrowserPage 再次 attach 时直接复用并显示，全程只有一份页面。
    """
    with _LOCK:
        host = _HOSTS.get(tab_id)
    if host is None:
        return {"ok": True}
    main = _active_form()
    if main is None:
        try:
            _ui(host.form, lambda: host.set_visible(False))
        except Exception as e:
            print(f"[bridge] 浏览器宿主隐藏失败 tab={tab_id}：{e}")
        return {"ok": True}

    def _do():
        # 已经被主窗口的 attach 抢先收回 → 保持其显示状态，避免又隐藏成空白
        if host.form is main:
            return
        global _SUSPENDED
        host.reparent(main)
        host.set_visible(False)
        # 宿主回到主窗口（隐藏态）：清掉过期的挂起标志，
        # 否则 hide() 遗留的 _SUSPENDED=True 会让后续 set_rect 一直空转
        _SUSPENDED = False

    try:
        _ui(main, _do)
    except Exception as e:
        print(f"[bridge] 浏览器宿主重挂回主窗口失败 tab={tab_id}：{e}")
    return {"ok": True}


def set_rect_for(tab_id: str, rect: dict, zoom: float | None = None) -> dict:
    x, y, w, h = _norm_rect(rect)
    with _LOCK:
        host = _HOSTS.get(tab_id)
    if host is None:
        raise NativeBrowserError("BROWSER_NO_TAB", "浏览器标签不存在")

    def _do():
        # 仅主窗口宿主受 _SUSPENDED 约束（hide() 只隐藏主窗口标签）；
        # 浮动子窗口宿主不受影响
        main = _active_form()
        if _SUSPENDED and host.form is main:
            return
        host.set_rect(x, y, w, h, _dpi_scale(host.form), zoom=zoom)

    _ui(host.form, _do)
    return {"ok": True}


def hide_for(tab_id: str) -> dict:
    with _LOCK:
        host = _HOSTS.get(tab_id)
    if host is not None:
        # v2.3.28：宿主已被还原逻辑重挂回主窗口 → 不再隐藏，避免浮窗卸载时的
        # hide_float 把刚还原的页面又清空（多个脱离标签时表现为「还原错了/空白」）
        main = _active_form()
        if host.form is main:
            return {"ok": True}
        try:
            _ui(host.form, lambda: host.set_visible(False))
        except Exception as e:
            print(f"[bridge] 浮动浏览器隐藏失败 tab={tab_id}: {e}")
    return {"ok": True}


# ---- 工作流浏览器会话：独立隐藏宿主，显示/隐藏只作用于自身，不参与标签互斥 ----

def create_hidden_session(tab_id: str, url: str = "about:blank") -> dict:
    """在主窗口 UI 线程创建（或复用）一个隐藏宿主，供工作流后台操作。

    与 attach 的区别：不隐藏其它标签、不抢占焦点，默认不可见；
    真正显示由 show_session 单独设置矩形后触发。
    """
    if not available():
        raise NativeBrowserError("BROWSER_UNSUPPORTED", "当前平台不支持原生内嵌浏览器")
    if not tab_id:
        raise NativeBrowserError("BROWSER_BAD_TAB", "缺少浏览器标签标识")
    form = _require_form()

    with _LOCK:
        def _do():
            host = _HOSTS.get(tab_id)
            created = host is None
            if host is None:
                host = _Host(form, tab_id, _profile_dir_for_tab(tab_id))
                _HOSTS[tab_id] = host
            else:
                # 复用同一宿主与页面，保留登录态；不在隐藏时会话时重置页面
                if host.form is not form:
                    host.reparent(form)
            if created:
                # 固定桌面逻辑视口：1280×800（zoom=1）。
                # 即使预览未打开，工作流浏览器节点的截图也保持桌面布局。
                host.set_rect(0, 0, 1280, 800, _dpi_scale(form), zoom=1.0)
                host.set_visible(False)
                if url:
                    host.navigate(url)

        _ui(form, _do)
    return {"ok": True, "tab_id": tab_id}


def show_session(tab_id: str, rect: dict) -> dict:
    """只显示指定会话：设置矩形并可见，不影响其它标签的显隐。"""
    host = _get_host(tab_id)
    x, y, w, h = _norm_rect(rect)
    form = host.form or _require_form()

    def _do():
        host.set_rect(x, y, w, h, _dpi_scale(form))
        host.set_visible(True)

    _ui(form, _do)
    return {"ok": True}


def hide_session(tab_id: str) -> dict:
    """只隐藏指定会话。"""
    host = _get_host(tab_id)
    _ui(host.form, lambda: host.set_visible(False))
    return {"ok": True}


def release_session(tab_id: str) -> dict:
    """释放会话（best-effort，复用 close 语义，失败只记录日志）。"""
    if not available():
        raise NativeBrowserError("BROWSER_UNSUPPORTED", "当前平台不支持原生内嵌浏览器")
    try:
        close(tab_id)
    except Exception as e:
        print(f"[bridge] 浏览器会话释放失败 tab={tab_id}: {e}")
    return {"ok": True}
