"""更新 service：版本更新记录（原 fun.py get_update_record_content，纯数据已迁出）
+ GitHub 检查更新（本地版本 vs 仓库 latest Release）+ 仓库地址配置（config/update.json）。

旧版 tkinter 代码拆除后，Web「更新记录」标签页由本模块提供数据（update.record 命令）。
新版本发布时在此 dict 追加一条（版本号为 key，内容为多行说明）。
"""
import json
import os
import re
import subprocess
import threading
import urllib.error
import urllib.parse
import urllib.request

#: 应用当前版本（检查更新时与 Release latest 对比）
APP_VERSION = "3.2.103"

#: 默认更新源（GitHub）；用户可在「工作台设置 → 更新设置」切换为 Gitee
DEFAULT_SOURCE = "github"
_SOURCES = ("github", "gitee")

#: 内置默认仓库（检查更新回退值）。未配置仓库时按更新源检查对应仓库。
DEFAULT_REPO = "Lusensec/Daybreak-Deck"          # GitHub
GITEE_REPO = "lusensec/Daybreak-Deck"            # Gitee（镜像仓库）

import sys as _sys


def _frozen_root() -> str:
    """PyInstaller 打包：可写状态目录 = exe 所在目录；开发态 = 项目根。"""
    if getattr(_sys, "frozen", False):
        return os.path.dirname(os.path.abspath(_sys.executable))
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


_ROOT = _frozen_root()
_UPDATE_FILE = os.path.join(_ROOT, "config", "update.json")
_REPO_RE = re.compile(r"^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$")  # GitHub owner/repo 仅 ASCII；\w 会误放行中文


class UpdateError(Exception):
    """code: UPDATE_REPO_INVALID / UPDATE_CONFIG_CORRUPT / UPDATE_NO_REPO / UPDATE_FETCH_FAILED"""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def set_root(root: str) -> None:
    """测试用：把 config/update.json 换到隔离目录。"""
    global _UPDATE_FILE
    _UPDATE_FILE = os.path.join(root, "config", "update.json")


# ---------------------------------------------------------------- 仓库配置

def _read_cfg() -> dict:
    """读 config/update.json（repo / source）；缺失→空表，损坏→抛错。"""
    try:
        with open(_UPDATE_FILE, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except FileNotFoundError:
        return {}
    except (json.JSONDecodeError, OSError):
        raise UpdateError("UPDATE_CONFIG_CORRUPT", "更新配置损坏（config/update.json）")


def _write_cfg(cfg: dict) -> None:
    os.makedirs(os.path.dirname(_UPDATE_FILE), exist_ok=True)
    tmp = _UPDATE_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
    os.replace(tmp, _UPDATE_FILE)


def get_source() -> str:
    """当前更新源：github（默认）/ gitee。"""
    src = str(_read_cfg().get("source") or "").strip().lower()
    return src if src in _SOURCES else DEFAULT_SOURCE


def save_source(source: str) -> str:
    """保存更新源（github / gitee）。"""
    src = (source or "").strip().lower()
    if src not in _SOURCES:
        raise UpdateError("UPDATE_SOURCE_INVALID", "更新源仅支持 github / gitee")
    cfg = _read_cfg()
    cfg["source"] = src
    _write_cfg(cfg)
    return src


def default_repo(source: str) -> str:
    return GITEE_REPO if source == "gitee" else DEFAULT_REPO


def get_repo() -> str:
    """已配置的仓库（owner/repo）；未配置返回空串。"""
    return str(_read_cfg().get("repo") or "")


def save_repo(repo: str) -> str:
    """保存仓库地址（owner/repo；空串 = 清空配置），保留更新源设置。"""
    repo = (repo or "").strip()
    if repo and not _REPO_RE.match(repo):
        raise UpdateError("UPDATE_REPO_INVALID", "仓库地址须为 owner/repo 形式（如 myuser/daybreak-deck）")
    cfg = _read_cfg()
    cfg["repo"] = repo
    _write_cfg(cfg)
    return repo


# ---------------------------------------------------------------- 检查更新

def _http_get_json(url: str, source: str = "github", timeout: int = 15) -> dict:
    """GET JSON（GitHub / Gitee OpenAPI）。抽出来便于测试 monkeypatch。"""
    headers = {"User-Agent": "daybreak-deck-update-check"}
    if source == "github":
        headers["Accept"] = "application/vnd.github+json"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def _parse_version(v) -> tuple | None:
    """'v1.2.1' / 1.3 → (1,2,1)；解析不出数字返回 None。"""
    nums = re.findall(r"\d+", str(v or ""))
    return tuple(int(n) for n in nums) if nums else None


def check_update(repo: str = "", source: str = "") -> dict:
    """对比本地 APP_VERSION 与所选更新源的 latest Release（阻塞调用，main 里走 to_thread）。

    仓库回退链：入参 repo → 已存配置（config/update.json）→ 对应内置仓库。
    更新源回退链：入参 source → 已存配置 → 默认 github。"""
    src = (source or "").strip().lower()
    if src not in _SOURCES:
        src = get_source()
    repo = (repo or "").strip() or get_repo().strip() or default_repo(src)
    platform = "Gitee" if src == "gitee" else "GitHub"
    api = (f"https://gitee.com/api/v5/repos/{repo}/releases/latest" if src == "gitee"
           else f"https://api.github.com/repos/{repo}/releases/latest")
    try:
        data = _http_get_json(api, src)
    except urllib.error.HTTPError as e:
        body = ""
        try:
            body = e.read().decode("utf-8", "replace").lower()
        except Exception:
            pass
        if e.code == 404:
            raise UpdateError("UPDATE_FETCH_FAILED",
                              f"{platform} 仓库不存在 / 私有 / 尚无 Release（请先发布一个 Release 后重试）")
        if e.code == 403 and "rate limit" in body:
            raise UpdateError("UPDATE_FETCH_FAILED", f"{platform} API 限流，稍后再试")
        raise UpdateError("UPDATE_FETCH_FAILED", f"{platform} API 请求失败（HTTP {e.code}）")
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise UpdateError("UPDATE_FETCH_FAILED", f"无法连接 {platform}：{e}")

    tag = str(data.get("tag_name") or data.get("name") or "").strip()
    lv, gv = _parse_version(APP_VERSION), _parse_version(tag)
    if lv is not None and gv is not None:
        has_update = gv > lv
    else:  # 版本号不可解析：不做判断，UI 展示两侧版本由用户自行比较
        has_update = False
    site = "gitee.com" if src == "gitee" else "github.com"
    rel_url = str(data.get("html_url") or "").strip() or f"https://{site}/{repo}/releases/tag/{tag}"
    # v3.1.48：资产清单与可自动安装的安装包同一次响应给出（pick_installer_asset 为纯函数），
    # 前端不再二次调 update.pick_asset 重打 API（Gitee 无 token 限流敏感）
    assets_list = [
        {
            "name": str(a.get("name") or ""),
            "size": int(a.get("size") or 0),
            "download_url": str(a.get("browser_download_url") or ""),
        }
        for a in (data.get("assets") or [])
        if isinstance(a, dict) and a.get("browser_download_url")
    ]
    return {
        "ok": True,
        "source": src,
        "local_version": APP_VERSION,
        "repo": repo,
        "latest_version": tag,
        "release_name": data.get("name"),
        "release_url": rel_url,
        "published_at": data.get("published_at") or data.get("released_at") or data.get("created_at"),
        "has_update": has_update,
        "repo_url": f"https://{site}/{repo}",
        # v2.2.4：Release 资产清单（供程序内一键下载安装；仅暴露必要字段）
        "assets": assets_list,
        "installer_asset": pick_installer_asset(assets_list),
    }


# ---------------------------------------------------------------- 程序内下载安装（v2.2.4）

#: 可自动下载的 Release 资产后缀（win 安装包优先；其余平台暂只提供链接，不自动安装）
_INSTALLER_SUFFIX = "-win-setup.exe"


def pick_installer_asset(assets) -> dict | None:
    """从 check_update 返回的 assets 里挑出可自动安装的 Windows 安装包（纯函数，可单测）。

    按「<前缀>-vX.Y.Z-win-setup.exe」的后缀通配匹配（release.yml 的命名约定），
    不写死品牌前缀——历史 Lumen 时期产物（Lumen-v3.2.7-win-setup.exe）与现名
    Daybreak-Deck-* 均天然兼容，避免误下 zip / 其它平台包 / 山寨名字。"""
    for a in assets or []:
        name = str(a.get("name") or "")
        if name.lower().endswith(_INSTALLER_SUFFIX) and str(a.get("download_url") or "").startswith("https://"):
            return a
    return None


def installer_dest(asset_name: str) -> str:
    """安装包下载目标路径（应用根目录下的 updates/，PyInstaller 冻结态 = exe 同级，可写）。"""
    folder = os.path.join(_frozen_root(), "updates")
    return os.path.join(folder, os.path.basename(asset_name))


def _http_download_file(url: str, dest: str, progress) -> str:
    """流式 GET → dest；progress(downloaded, total) 回调（阻塞调用，main 里走 to_thread）。

    只接受 https + GitHub / Gitee 官方下载域名，防止 Release 资产 URL 被篡改后下载任意文件执行。"""
    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or "").lower()
    allowed = host == "github.com" or host.endswith(".githubusercontent.com") \
        or host == "gitee.com" or host.endswith(".gitee.com")
    if parsed.scheme != "https" or not allowed:
        raise UpdateError("UPDATE_URL_INVALID", "下载链接不是 GitHub / Gitee 官方地址，已拒绝")
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    tmp = dest + ".part"
    req = urllib.request.Request(url, headers={"User-Agent": "daybreak-deck-updater"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            total = int(r.headers.get("Content-Length") or 0)
            got = 0
            with open(tmp, "wb") as f:
                while True:
                    chunk = r.read(1024 * 128)
                    if not chunk:
                        break
                    f.write(chunk)
                    got += len(chunk)
                    progress(got, total)
        os.replace(tmp, dest)
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise UpdateError("UPDATE_DOWNLOAD_FAILED", f"下载失败：{e}")
    finally:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except OSError:
            pass
    return dest


def download_installer(asset: dict, progress=None) -> str:
    """下载安装包到 updates/ 并返回本地路径。progress(downloaded, total) 可选。"""
    url = str(asset.get("download_url") or "")
    name = str(asset.get("name") or "")
    if not name.lower().endswith(_INSTALLER_SUFFIX):
        raise UpdateError("UPDATE_ASSET_INVALID", "该资产不是 Windows 安装包")
    return _http_download_file(url, installer_dest(name), progress or (lambda _g, _t: None))


def start_install(path: str) -> None:
    """启动 Inno Setup 安装包（静默 / 关闭占用进程 / 装完自动重启应用），随即返回。

    调用方（main）负责在启动后延迟退出自身，避免旧 exe 占用安装目录文件。
    Inno Setup 静默参数：/VERYSILENT 无界面；/CLOSEAPPLICATIONS 关闭占用文件的进程；
    /NORESTART 不强制重启系统（应用自身的重启由 setup.iss 的 [Run] 负责，不再 skipifsilent）；
    /MERGETASKS=desktopicon 让更新后重新登记桌面快捷方式（开始菜单项/卸载项每次安装都会刷新）。"""
    if not os.path.isfile(path):
        raise UpdateError("UPDATE_FILE_MISSING", "安装包文件不存在，请重新下载")
    if not path.lower().endswith(_INSTALLER_SUFFIX):
        raise UpdateError("UPDATE_ASSET_INVALID", "拒绝执行非安装包文件")
    try:
        # DETACHED_PROCESS：父进程退出后安装程序仍继续；CREATE_NEW_PROCESS_GROUP 隔离信号
        flags = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        subprocess.Popen([path, "/VERYSILENT", "/CLOSEAPPLICATIONS", "/NORESTART",
                          "/MERGETASKS=desktopicon"],
                         creationflags=flags if os.name == "nt" else 0,
                         close_fds=True)
    except OSError as e:
        raise UpdateError("UPDATE_INSTALL_FAILED", f"启动安装程序失败：{e}")


_VERSIONS = {
    "v3.2.103":
"""
知识库新建文件 + 备份页签状态重置 + 备份/更新面板滚动修复：
1、知识库支持新建文本文件：新增 knowledge.create_file RPC（复用 agent_write_file 校验，仅本地库、防越界，子目录自动创建）；文件浏览左树右键菜单新增「新建文件」（支持带子目录路径如 notes/想法.md，无扩展名默认 .md），创建后自动刷新
2、设置页备份页签进入时重置上一会话残留状态（测试连接结果 / 文件列表报错 / 文件勾选 / 持久化的 last_error）；本次会话新失败仍随 backup.done 事件重新合并展示
3、备份管理 / 更新检查设置面板布局修复：铺满剩余高度并支持整体垂直滚动（还原备份等下方区域不再被裁切，含自定义滚动条样式）；工具管理保持内部表格滚动
""",
    "v3.2.102":
"""
Agent 四阶段状态机 + 工作流并行扇出 + 运行暂停/恢复 + OpenTelemetry 全链路追踪：
1、Agent 运行重构为四阶段状态机：新增零依赖状态机内核 agent_state_machine.py（声明式节点、条件边、reducer 归约、END 终止出口、循环保护、轻量 trace），run_agent 按 thinking → tool → observe → terminated 图驱动；AgentPhase / AgentRunState 显式化运行状态，新增 _NotifyingList 实时通知与断点续跑消息尾修复；补状态机单测
2、工作流新增「并行扇出」节点（fanout）：按 items 动态并发调度子 Agent / 浏览器自动化 / 子流程，支持 concurrency、timeout、allow_partial；子任务状态与结果按 index 聚合，逐项注入 ${fanout.index/item/length/key}；前后端校验、节点配置 UI、画布渲染与运行 store 同步落地
3、工作流运行支持暂停/恢复与持久化：新增 workflow.pause / workflow.resume RPC（不占串行锁，节点边界与暂停闸门生效）；运行状态落盘（runs_state_dir）并提供操作日志与摘要列表；前端新增暂停/恢复按钮、运行状态层与操作日志
4、Agent 任意步骤暂停：新增 builtin:interrupt 工具与 agent.chat.interrupt.resolve RPC；新增 agent.chat.resume 断点续跑；前端新增暂停确认卡（继续/放弃）与已解决折叠行，运行终结时自动清理 pending
5、OpenTelemetry 全链路追踪（可选依赖，缺失自动 No-op 降级）：新增 otel_tracing（SpanScope、摘要脱敏、显式 configure_tracing）与 otel_trace_validator（V1–V15 完整性校验 + span 树诊断）；llm_service 非流式/流式补全接入 span；requirements.txt 增补 opentelemetry-api/sdk；新增三组追踪与校验单测
6、MCP 浏览器工具目标会话安全：省略 tab_id 时一律使用专属隐藏会话 mcp::default，不再回退当前可见标签（防外部调用接管用户手动浏览的页面）；工具描述同步更新
7、窗口「铺满屏幕」改为铺满显示器工作区（rcWork，不盖任务栏），最大化目标恒为工作区；设置页文案同步；窗口几何单测更新
8、其他：Gitee 备份 Contents 响应解析兼容（_parse_contents）+ 备份服务单测；知识库文件浏览空态文案；Agent 阶段事件经 liveRun 聚合到前端时间线
""",
    "v3.2.101":
"""
局域网访问口令前端链路 + 服务端细节加固：
1、新增局域网登录页 LanLogin：非回环来源打开时先渲染口令登录页（支持地址 ?lan_code= 预填，不自动提交），口令换 token 成功后才挂载应用；token 失效或口令被重置（401）自动退回登录页
2、设置页「网络共享」新增局域网访问口令管理：口令掩码展示（可显示/隐藏、单独复制）、复制「地址+口令」链接（登录页自动填入）、重新生成口令（旧口令与旧链接立即失效）；开启共享时无口令自动生成，启动时兜底补生成
3、局域网重连校验改用 RPC ping（/api/ping 不鉴权验不出 token 有效性），token 无效直接回登录页；设置页补充安全提示（口令等同本机完整控制权，怀疑泄露可重新生成）
4、服务端细节加固：/api/lan/login 触发 429 节流时先排空请求体，避免 keep-alive 连接串包；_restart_http_server 两条回退路径补传 lan_code_check（修复切换监听后重启服务丢失口令校验）
5、回归测试：回环来源判定（含 IPv4-mapped IPv6）、非回环 /api/token 401、口令换 token、错误口令拒绝、失败节流 429、CORS 放行清单、/api/mcp 需鉴权；口令持久化与重生成单测
""",
    "v3.2.100":
"""
局域网访问安全 + browser_close 浏览器工具 + Gitee 备份连接诊断：
1、局域网访问安全：config/bridge_secrets.json 新增 lan_access_code（可自动生成 16 位十六进制口令、重新生成）；非回环来源不得直接调用 /api/token，必须先经 /api/lan/login 用口令换 token；口令错误按来源 IP 节流（300s 内最多 8 次，防爆破），常量时间比较
2、CORS 收敛：不再无条件 Access-Control-Allow-Origin:*，仅放行桥接自身源与 Vite 开发源（localhost/127.0.0.1/::1:5173），并带 Vary: Origin，防止任意网页跨源调用本机桥接
3、Agent 浏览器新增 browser_close 工具：关闭当前页面并释放 WebView2 宿主回收内存，不清除 profile 登录态（Cookie）；前端浏览器标签在 tool_end 后同步收起，browser_close 的 tool_start 不再把浏览器面板拉到前台；补 browser_close 白名单与无参工具单测
4、Gitee 备份连接测试：前后端对仓库 URL 与 token 去首尾空白（修复密码管理器复制带换行导致的 401）；401/403/404 错误信息区分令牌无效、令牌无权、仓库不存在/无权限，并透传 Gitee 原始 message
""",
    "v3.2.99":
"""
Windows 窗口铺满屏幕（默认开启）：
1、初始窗口默认使用主屏全屏矩形（rcMonitor，含任务栏区域），不再固定为工作区 80% 居中；设置页新增「窗口铺满屏幕」开关，切换即时生效并广播 settings.changed
2、开启时通过 DwmSetWindowAttribute 关闭 Win11 窗口圆角（DWMWA_WINDOW_CORNER_PREFERENCE=33，直角）；关闭时恢复系统圆角，窗口回退为主屏工作区 80% 居中
3、最大化判定与 toggle_maximize 目标随模式切换：铺满模式使用当前显示器全屏矩形，副屏读取失败回退工作区；还原回到最大化前缓存几何；补充默认值、高 DPI、副屏目标、还原行为等单测
""",
    "v3.2.98":
"""
知识库 Markdown 大纲支持源码模式：
1、markdownOutline 为每个标题记录 0 起行号与行首字符偏移；源码态按标题定位 textarea：行号 × 行高滚动到视口上方约 25%，并 setSelectionRange 到对应偏移
2、源码 textarea 绑定滚动事件：100ms 防抖计算当前起视行，高亮最后一个行号不超过当前行的标题；大纲列在 Markdown 源码 / WYSIWYG 两种模式均显示（txt / html 不显示）
3、大纲列去掉 drop shadow（AgentsPage.css box-shadow:none）
""",
    "v3.2.97":
"""
Agent IDE 工作区 tab 管理重构 + 大纲导轨简化：
1、AgentIdeWorkspace 明确 tab 状态模型：已打开文件 tab（按打开顺序）+ 浏览器 / 工作流 tab（图标栏按钮②③控制、渲染固定在左端）；新增 ideCloseMany 批量关闭文件 tab（右键菜单），仅作用于文件 tab，激活回退链：原位下一个/上一个剩余文件 → 浏览器 → 工作流 → 空态
2、大纲导轨（outlineRail）简化：收起态整列不渲染（内容区全宽、无 16px 竖条占位），展开由宿主底栏「大纲」键触发（宿主直接持有状态）；移除上一版折叠竖条，managers / WorkflowPage.css 同步瘦身
3、AgentsPage 配套批量关闭 tab 交互与样式
""",
    "v3.2.96":
"""
LLM 瞬态重试 + 断点续接 + 大纲导轨增强：
1、agent_service / llm_service：LLM 瞬态错误（网络断连 / 流挂起 / 限流 429 / 上游 5xx）指数退避自动重试（最多 3 次，等待 1/2/4s，剩余预算 < 30s 直接失败）；非瞬态（401 / 400 / 404 / 配置错）立即失败避免空转；本轮已流出正文增量后不再重试，避免内容重复
2、agent_chat 新增 model_retry 事件（attempt / wait_s / reason）+ 报错轮把 error_code / error_message 落盘：前端把转圈换成「连接中断，正在重试（第 N 次）」，报错轮显示「继续」恢复入口（断点续接）
3、知识库大纲导轨：新增折叠态（16px 竖条 + 竖排「大纲」，点击展开）+ 展开列宽拖拽持久化；大纲标签剥 markdown 转义反斜杠（避免 9\~10 月 之类误显）
""",
    "v3.2.95":
"""
画布 Agent 退役，全局 Agent 工作区接管画布操作（绑定方向反转）：
1、删除工作流画布内嵌 Agent 面板（前端 AgentChatPanel / 工具栏 Agent 按钮）与画布聊天后端（workflow.agent.chat/cancel/config RPC、workflow_agent_service 双 LLM 聊天循环）；LLM 执行统一收敛到 agent.chat 单一引擎
2、Agent 档案新增 workflow_id 单绑定（agent.save 校验工作流存在性，缺失报 AGENT_WORKFLOW_NOT_FOUND）；Agent 详情页设置区新增「工作流绑定」两层选择器（工作流分组 → 组内工作流）
3、canvas 工具授予收紧：档案勾选 canvas: 工具 且 绑定工作流同时满足才授予（删除无 canvas 条目回退全量兜底）；画布语境注入 3 行纪律 preamble + 画布实时上下文（节点 schema / 画布快照 / 最近运行 / 浏览器状态）
4、agent.chat 新增 canvas_mode（read / manual / auto，缺省 manual）：read 剥画布写工具；auto 校验通过自动应用（快照可撤销）；manual 出建议卡；新增 workflow.agent.draft RPC 查询当前建议单与撤销可用性
5、Agent IDE 工作区新增「工作流」视图（默认开启，图标栏按钮③）：只读渲染绑定工作流画布（workflow.changed 实时刷新），manual 模式展示建议卡（应用 / 撤销），auto 模式自动应用提示；未绑定显示空态引导；普通模式右侧「工作区」侧边栏同步新增「工作流」页签（文件 / 工作流 / 浏览器），两种模式共用同一视图组件
6、预置「画布助手」定位为示例 Agent（不绑工作流，绑定由用户自选），seed 幂等并对存量档案做一次性字段对齐
""",
    "v3.2.94":
"""
画布 Agent 可绑定全局 Agent，画布能力透明化：
1、新增 canvas: 工具族（12 个画布操作工具）：绑定画布时按档案白名单授予，未勾 canvas: 条目的存量档案回退全量授予；read 模式剥写工具；shell/桌面类危险工具不并入
2、workflow.agent.chat 支持 agent_id：模型/参数/提示词/技能/知识/记忆全部由绑定 Agent 的 profile 驱动，经通用执行循环 run_agent 执行，事件映射回 workflow.agent.*（前端画布时间线结构不变）；不绑定走原内置循环，行为不变
3、启动幂等 seed 能力资产：预置 Agent「画布助手」（canvas_assistant，auto_memory 开）+ 技能「画布操作手册」（canvas_manual，用户可编辑）+ 知识条目「画布节点选型导读」（canvas_knowledge）；用户删除后不复活
4、画布会话落盘到绑定 Agent 的 sessions/（sid=canvas_wf_<工作流id>），消息带 source=workflow_canvas 来源标记；轮末记忆自动沉淀跟随档案 auto_memory 开关
5、画布 Agent 面板新增绑定选择器（默认「画布助手」，两层分组菜单，可换任意 Agent / 不绑定）；绑定态透出技能/知识 chips 与模型名 badge，隐藏面板级技能/知识勾选器；工具时间线补齐 save_memory / skill_load / knowledge_search 中文标签
6、全局 Agent 详情页工具白名单新增「画布工具」可勾选分组（排序：内置 → 浏览器 → 桌面 → 画布 → 插件），勾选后绑定画布时仅授予这些 canvas 工具，画布面板/绑定 Agent 能力透明可见
""",
    "v3.2.93":
"""
Agent 档案持久化支持 full 执行档：
1、agent_profile_service._VALID_MODES 新增 full：Agent 档案保存的 mode 现接受 manual / auto / full（与 agent_chat 运行时档一致），非法值仍回退 manual；此前档案层只放行 manual / auto，full（完全自主）无法落盘
2、补 test_agent_profile_service 用例：保存 mode=full 后 resolve 重读仍为 full
""",
    "v3.2.92":
"""
知识库 Markdown 大纲导轨 + Agent 状态全量版：
1、知识库 md 预览新增大纲导轨（Outline Rail）：markdownOutline.extractHeadings 提取 ATX 标题（h1-h6，跳过围栏代码块 / HTML 注释，顺序与渲染 DOM 一致）；outlineRail.MarkdownOutline 组件在预览区右缘竖轨按层级内缩圆点 + 章节标签面板，点圆点/标签跳转（jumpToHeading）；KnowledgeFileViewer 接入——右缘 hover 触发显隐、滚动联动 activeHeading，样式在 WorkflowPage.css .wf-kbview__toc* 组
2、agentStatus 新增 useAgentStatusAll() 全量版：Agent 列表页 running 含工作流触发的 Agent 运行（不过滤 source=workflow，仅剔除占位 wf-node / 空 id）；顶栏 tab 仍用过滤版 useAgentStatus() 避免重复亮灯
""",
    "v3.2.91":
"""
Agent 聊天发送队列（多槽 FIFO）：
1、运行中再按发送不再阻塞，而是入队（会话级、不落盘，上限 5 条 _MAX_QUEUED）；本轮结束自动逐条发送剩余队列消息
2、每条入队快照 内容 + 附件 + 技能 + 文件；队列满时本条不入队并 toast 提示（内容保留在输入区不丢失）；restoreQueued 把队列项写回输入区（末尾换行追加 + 恢复附件/技能/文件后聚焦编辑器）
3、输入层（运行中走入队、空闲交 doSend）与执行层 doSend（无条件发 RPC）分离；queuedMsgsRef 镜像 state 避免 finally 收尾分流读到过期闭包；配套 chip 列表样式（AgentsPage.css）
""",
    "v3.2.90":
"""
Agent 聊天新增「完全自主（full）」执行档：
1、agent_chat_service 的 mode 归一化新增 full 档：该档与无人值守 unattended 一致，不暴露 ask_user 反问工具（避免阻塞等待用户），并追加系统提示「不反问、遇不确定自主判断继续、最终答复说明所做假设与未验证项」；manual / auto 行为不变，full 单独注入不反问指引
2、Agent 页前端同步新增 full 档入口与样式（AgentsPage.tsx / .css），配套单测覆盖 full 档工具注入与提示注入
""",
    "v3.2.89":
"""
工作流 / Agent 列表页三色状态点：
1、Agent 列表页卡片与分组名新增三色状态点（黄=运行中 / 绿=完成未查看 / 红=失败未查看），数据来自 useAgentStatus store；分组名按 running > err > ok 优先级聚合
2、工作流列表页同步引入三色状态点：useWorkflowStatus 新增 running / unviewed 暴露，卡片与分组名（同优先级聚合）实时显示运行 / 完成 / 失败状态
""",
    "v3.2.88":
"""
Agent 知识库写入 + 浮动窗口支持知识库 + 侧栏精简：
1、Agent 新增 knowledge_write 工具：挂载本地可写知识库时自动暴露（外部引用库只读），支持新建/覆盖文件（单文件 ≤1MB，文本格式）；knowledge_service 新增 writable_bases 查询与 _resolve_in_base 写入模式
2、浮动窗口支持 kind=knowledge：直接打开 /knowledge/:id 路由（ID 仅格式校验，存在性由前端空态处理）；float_service 增加 target 正则校验与路由映射
3、侧栏固定入口体系精简：移除 fixedTabs.ts 独立模块，固定入口逻辑内聚至 SideNav / DynamicMenuNav；KnowledgeTabBar 标签管理优化
""",
    "v3.2.87":
"""
画布保存操作简化 + 固定入口与标签右键关闭菜单：
1、移除底部工具栏「保存工作流」按钮与「未保存」提示：保存完全由自动保存接管（防抖 + 5 秒轮询 + 失败静默重试 + 运行前强制落盘），手动保存无增量价值
2、工具栏仅保留「保存失败」红点指示器（自动保存持续失败时可见错误详情），冲突覆盖仍经 handleOverwriteConflict 通道
3、侧栏固定入口体系（fixedTabs）：首页 / 工作流 / Agent / 知识库 / 浏览器 5 个固定入口（不参与菜单排序、不可拖出），打开状态 localStorage 持久化刷新可恢复；「工作流」为首页锚点永远不可关闭；右键关闭类菜单（关闭 / 关闭左侧 / 关闭其他 / 关闭右侧 / 全部关闭），锚点相关项置灰，关闭后入口灰显点击即重开，关闭时若当前路由即该页则跳回 /workflows
4、工作流 / Agent 标签栏与详情页同步支持标签右键关闭菜单：各 tab store 新增 closeOthers / closeLeft / closeRight / closeAll（持久化、激活态回退到剩余标签）
""",
    "v3.2.86":
"""
md 分栏编辑滚动同步 + 知识库浏览区精修：
1、Markdown 分栏编辑（左源码 / 右实时渲染）新增「滚动同步」开关：左右两栏按滚动比例（scrollTop/(scrollHeight-clientHeight)）互相同步（Typora 式边看边改），默认开启，按钮位于模式按钮同排（左侧分隔线视觉分组、亮起=开）；syncLock + requestAnimationFrame 防止 A→B→A 反馈环，开启时按左栏位置立即对齐一次右栏
2、移除知识库内容浏览顶部「内容浏览 / N 个文本文件」头行及其 CSS（信息已由详情页页头覆盖，并顺带清理已废弃的 truncated 状态与样式）
3、知识库详情页嵌入内容浏览区顶部间距微调（padding-top 8px、无分隔线）
""",
    "v3.2.85":
"""
画布顶栏清理 + Gitee 备份还原 + 知识库文件右键菜单：
1、移除画布上方 ctxbar 上下文条（返回/工作流名/节点连线计数/保存状态/运行徽章，其中返回与名称与标签栏重复，运行状态由标签页三色点覆盖）与常驻操作提示条，画布可视区净增约 70px
2、保存状态并入底部工具栏紧凑指示器：未保存=琥珀点、保存失败=红点（悬停显示失败详情），正常态隐藏；保存中仍由保存按钮转圈表达
3、Gitee 备份增强：设置页「备份」区新增「查看备份文件 / 还原备份」——backup.list 经 Gitee contents API BFS 列目录（404 空列表 / 401 令牌无效 / 网络不可达分级提示），backup.restore 按勾选路径还原（同名覆盖前二次确认，120s 超时），还原完成经 backup.restore_done 事件自动刷新列表；两命令与 backup.run_now 同入 UNTETHERED（耗时数十秒不占全局串行锁）
4、知识库内容浏览（KnowledgeFileViewer）左侧文件列表支持右键菜单：空白处→库级操作（刷新/重命名/上传），文件行→文件级操作（复制内容/路径），复用 CtxMenu；详情页布局同步精简
""",
    "v3.2.84":
"""
Gitee 备份功能（关键配置 / 数据同步到 Gitee 仓库）：
1、新增 Gitee 备份 service（bridge/backup_service.py）：把关键配置 / 数据文件同步到 Gitee 私有仓库 backups/daybreak-deck/ 前缀下（与本地相对路径一一对应，原子写）；备份配置存 config/backup.json（缺失 / 损坏回退默认值不抛错）；支持 5 段 Cron 定时备份（复用 schedule_service 解析、应用内 daemon 线程）与手动触发
2、设置页新增「备份」标签页（SettingsModal）：仓库地址 / token（显隐切换）/ 备份范围开关、测试连接、立即备份（300s 超时 + 加载态防连点）、上次备份时间 / 状态 / 错误展示
3、命令层 backup.get / backup.set / backup.test / backup.run_now（经 backup.changed 广播联动）；server UNTETHERED 增加 backup.run_now（上传可能耗时数十秒，不占全局串行锁）
""",
    "v3.2.83":
"""
知识库详情页 / 标签页 + 知识库分组管理：
1、新增知识库详情页（/knowledge/:id，侧栏 / 卡片点击进入）：标签栏（KnowledgeTabBar，标签可跨页保持、ensure 幂等登记）+ 页头（刷新 / 重命名 / 导入文件 / 导入文件夹 / 关闭），左侧文件树 + 右侧编辑器复用工作流 KnowledgeFileViewer（导入成功后重挂载刷新，按钮分类型加载态防连点）
2、知识库分组管理：分组增 / 删 / 改名 / 换色 / 拖拽排序（config/knowledge_groups.json 持久化，经 knowledge.group.* 命令 + knowledge.group.changed 广播），新建知识库支持创建即入组（create_base 带 folder_id），知识库可移入 / 移出分组（knowledge.move，删除分组时清空成员库的 folder_id）
3、知识库列表页接入分组区块与详情入口（KnowledgePage 576 行增量），store 增 group CRUD / reorder / moveBase 动作与乐观更新回滚（web/src/features/workflow/knowledge.ts +109）
""",
    "v3.2.82":
"""
品牌统一为 Daybreak Deck（弃用「曦枢 Lumen」）：
1、界面 / 窗口 / 托盘 / 设置 / 关于 / 安装向导全面统一 Daybreak Deck 命名：前端品牌区、设置弹窗、关于弹窗、index.html 标题、logo 注释、主窗口标题与查找窗口句柄、托盘菜单 tooltip 与退出文案、画布 Agent 系统提示词、插件 / 技能模板文案同步
2、打包产物更名：Lumen.spec → DaybreakDeck.spec（name DaybreakDeck）、lumen.ico → daybreak-deck.ico；安装包 AppName / 卸载项为 Daybreak Deck，exe 为 DaybreakDeck.exe，产物 Daybreak-Deck-vX.Y.Z-win-setup.exe / Daybreak-Deck-vX.Y.Z-win-x64.zip，onedir 目录 dist/DaybreakDeck
3、安装目录全新 %LOCALAPPDATA%\\DaybreakDeck（新 AppId）：不做旧品牌目录数据迁移，升级安装不覆盖用户 config/
4、程序内检查更新 / 下载安装包按「-win-setup.exe」后缀通配识别资产，Daybreak-Deck-* 与历史 Lumen-* 旧包名双前缀天然兼容（补 legacy 前缀回归单测）
""",
    "v3.2.81":
"""
知识库独立页 + 管理面板增强 + 创建即分组：
1、新增「知识库」独立页（/knowledge，侧栏固定入口 / 命令面板 / 首页卡片同步接入），与 工作台设置 → 知识库 共用同一套管理面板（headless 嵌入、页头新建按钮经 requestCreate 联动）；侧栏「已配置」列表加名称搜索，列表 / 文件浏览两处分栏可拖拽调宽（localStorage 持久化、窗口缩放自动钳制、双击恢复默认），未选文件时空态提示
2、创建即分组：工作流快速新建（标签栏）与「新建」弹窗、Agent 新建弹窗均可直接选目标分组，创建成功后自动移入（工作流经 moveWorkflowToGroup、Agent 经 agent.save 写 folder_id），移入失败不影响创建本身并提示
3、全局 Agent 列表页分组支持拖拽排序：Agent 页（AgentsPage）分组区块顶行拖动改序，与工作流列表页 v3.2.72 机制一致（拖动源半透明、插入目标虚线框），复用 agent.group.reorder 通道持久化（乐观更新，失败回滚并提示）；「未分组」区块固定末尾不参与排序，搜索过滤态禁用拖拽
4、补 agent_profile_service.reorder_groups 回归单测（全量 / 部分 / 空列表）
""",
    "v3.2.80":
"""
Agent / 工作流标签栏支持栏内拖拽重排：
1、DetachableTab 新增 reorderable / onReorder 能力：标签可抓取光标（grab / grabbing），在栏内松手到其他标签上即按「插缝」语义把源标签插到目标位置（目标右移，自身 / 不存在 no-op），与动态菜单导航同款；拖出脱离等既有行为不变
2、Agent 标签栏与工作流标签栏接入重排，顺序经各 store 的 moveTab 持久化；标签条默认仍不可重排（opt-in，保持各调用方现状）
""",
    "v3.2.79":
"""
Agent 配置页布局调整 + 工具白名单分组可折叠：
1、工具白名单四个分组（内置工具 / 浏览器工具 / 桌面操作工具 / 插件工具）标题行可点击折叠 / 展开（chevron 指示），折叠状态记忆到 localStorage（agents.toolGroupsClosed），长工具清单可按需收起
2、Skill 区独立成节（wf-ai-section）：AgentSkillPicker 挂载 / 卸载 +「管理」入口（Skill 库新增 / 编辑 / 删除），已挂载技能以 chips 展示（未登记 / 已失效灰显提示）；子 Agent 区同步调整布局，说明选中技能注入系统提示词概要、Agent 经 skill_load 按需读取正文
""",
    "v3.2.78":
"""
子 Agent 库支持绑定全局 Agent（ref_agent）：
1、子 Agent 库条目可绑定已有全局 Agent（ref_agent 字段）：绑定条目是引用壳，执行时走该全局 Agent 的独立会话 / 工作区 / 档案（提示词、模型、工具、知识库），对话记录进入其历史会话、超时按其档案，全自动执行（不弹审批 / 反问）；绑定目标不存在时跳过并提示
2、「新增子 Agent」入口先展示全局 Agent 绑定面板（agent.list 候选，选中自动生成 agentref_<id> 绑定配置保存），也可空白新建轻量配置；绑定条目列表显示「全局 Agent · ……」标记，subagent.patch 支持 ref_agent 字段
3、新增 scripts/dev_port_run.py 开发测试启动器：把 bridge 服务端口钉到 5xxxx（默认 55555），共享现有 data/ 与 config/，不影响 48765 的正式实例
""",
    "v3.2.77":
"""
全局 Agent 引用（agentref:）——把已有全局 Agent 作为子 Agent：
1、Agent 节点工具新增 agentref:<id> 工具 token：勾选后主 Agent 可把任务委派给任意全局 Agent，以该 Agent 的独立会话与工作区执行（对话记录进入其历史会话、超时按其档案），全自动无人值守模式（不弹审批、不提供 ask_user 反问工具）；保留嵌套深度上限与循环调用防护，父运行取消事件联动子运行（父点「停止」同时终止 agentref 子执行）
2、Agent 配置页「子 Agent」选择区新增「全局 Agent 引用」分组（agent.list 候选、排除自身、加载失败降级显示 id），选中项以 chips 展示并可单独移除；子 Agent 库与全局引用分列展示、共用搜索
""",
    "v3.2.76":
"""
Agent 绑定选择器改为两层嵌套 flyout：
1、工作流页 AgentBindingPicker 改为与「上游节点参数」同款的 wf-gemenu 两层列表：一层为分组行（色块 + 名称 + 数量），悬停/点击分组行在一层左侧弹出嵌套二层层（flyout，顶边对齐当前行、视口夹紧，列表滚动后自动重对齐）列组内 Agent，点击即绑定；移除搜索框与扁平过滤
2、「不绑定（使用节点自己的配置）」为一级直选行；组内已绑定的 Agent 带「已绑定」标记，已失效的 Agent 置灰提示重选；一层左侧为二层层预留宽度，控件贴近屏幕左缘时二层层不被裁切
""",
    "v3.2.75":
"""
画布分组背景按主题区分（浅色可读性修正）：
1、浅色主题下画布分组容器背景改用中性灰（neutral-400）12% 半透明：原 surface（白色）半透明在浅色下与 #f5f5f5 画布几乎同色、视觉上等同透明，改由中性灰调出层次；深色主题保持 24% surface 半透明（#292929 抬升面板）
""",
    "v3.2.74":
"""
Agent 绑定选择器升级 + 画布分组背景区分主题：
1、工作流页 Agent 绑定选择器（AgentBindingPicker）：改为与「上游节点参数」同款的 wf-gemenu 两层列表——一层为 agent.group.list 注册分组（色块 + 名称 + 数量 + >），悬停/点击分组行在一层左侧弹出嵌套二层层（flyout，顶边对齐悬停行、视口夹紧）列组内 Agent，「未分组」兜底；点击组内 Agent 即绑定，「不绑定（使用节点自己的配置）」一级直选，已失效的 Agent 置灰提示重选
2、画布分组容器背景按主题区分：浅色主题改用中性灰 12% 半透明（原 surface 半透明在浅色下是白色，与 #f5f5f5 画布几乎同色、视觉上等同透明）；深色主题保持 24% surface 半透明不变
""",
    "v3.2.73":
"""
Agent 详情接入 IDE 式工作区：
1、新增 AgentIdeWorkspace（图标栏 | 文件树 | 展示区 | 对话区）：文件树列支持过滤与拖宽，展示区为多文件 tab + 末尾「浏览器」tab；文件预览支持文本 / Markdown 渲染·源文切换 / 沙箱 iframe HTML / 图片，Agent 正在写入的文件带「正在写入…」标记并在写入完成后自动重读，绑定私有浏览器 profile 的 Agent 走专属浏览器会话
2、AgentBrowserView（Agent 专属浏览器：地址栏 + 原生 WebView2 / iframe 双形态）从 AgentSidebar 抽出复用；workspaceFiles 沉淀文件树构建、类型判断与字节格式化等共享逻辑，AgentSidebar 瘦身 470+ 行
3、AgentsPage 按 Agent 记忆 IDE 模式与列宽偏好（agents.idePrefs / localStorage），支持文件 tab 管理、空态回退与根目录外部打开
""",
    "v3.2.72":
"""
工作流列表页分组支持拖拽排序：
1、分组顶行可直接拖动调整先后顺序（移动并插入到目标原位置），松手后经 workflow.group.reorder 持久化；「未分组」固定末尾不可拖动，搜索过滤时禁用拖拽
2、拖拽中源行半透明、悬停目标行虚线高亮，松手不误触发分组折叠
""",
    "v3.2.71":
"""
撤销死循环硬检测，交给模型自主判断：
1、移除「无进展死循环检测」（同工具同参同结果重复 6 次即中止）与「浏览器读取类工具连续无有效结果上限」：browser_js / browser_click 等的重复调用多为模型合法探索（页面变化后重试、再次点击），不应被硬切；重复/无效调用的判断交还给模型自身
2、子 Agent 移除「失败后禁止重复调用」：同一子 Agent 超时/失败后模型可自主决定换策略重试，不再抛硬错误拦截
3、保留总步数上限、单次工具超时、总超时与 LLM 流式空闲超时作为失控兜底
""",
    "v3.2.70":
"""
Agent 会话热缓存——再次进入 Agent 秒显：
1、新增模块级内存缓存 sessionCache（key 为 agentId::sessionId，LRU 上限 16 条）：再次进入某 Agent 时先秒显上次已加载的历史窗口（stale-while-revalidate），后台再拉取增量补齐；写入方已过滤 streaming 占位消息，运行中对话仍走 liveRun 快照续接
2、主窗口与浮窗是各自独立的 JS 实例（独立内存），本缓存不跨窗口共享；跨窗传递仍走 float.create → 后端暂存 → float.handoff 一条链
""",
    "v3.2.69":
"""
LLM 流式空闲超时——挂起的流不再无限卡死：
1、流式响应加「空闲超时」：连续 300s 没有收到有效内容增量（正文/思考/工具调用分片）即判定上游挂起并中止；SSE 心跳（注释行/空行/event 行）不算进度，无法为挂起续命；可用环境变量 DAYBREAK_LLM_STREAM_IDLE_TIMEOUT 覆盖，实际生效值不超过本次调用总超时
2、实现：后台线程读 socket + 主线程队列轮询（_StreamLines），cancel_event 置位后 0.2s 内响应取消；新增 LLM_STREAM_IDLE_TIMEOUT 错误类型，调用方可据此感知「挂起中止」而非普通超时
""",
    "v3.2.68":
"""
修复连线悬空时幽灵虚线不显示：
xyflow v13 会静默丢弃指向 1px 声明 handle 的幽灵目标边（幽灵节点在、边被丢），导致从输出圆点悬空拖出后看不到虚线；改为用 ViewportPortal 在画布内自绘一条「源输出锚点 → 落点」虚线，随缩放/平移自动变换，不再依赖边创建
""",
    "v3.2.67":
"""
browser_wait 结果附带页面状态 + 死循环检测豁免：
1、browser_wait 等待成功时附带页面状态（url / title / readyState），Agent 据以判断是否可执行下一步操作，无需重复 wait 或再查页面；诊断获取失败静默降级不阻断循环
2、browser_wait 属幂等探测工具，合法高频轮询不应触发无进展死循环中止，检测器对其豁免（同名同参同果重复 6 次的判定不再计入该工具）
""",
    "v3.2.66":
"""
连线悬空弹出「添加节点」菜单时避让幽灵虚线：
从输出圆点拖出连线、落在空白处松手弹出的添加节点菜单，改放到源锚点的异侧（源在右→菜单开在松手点左侧、源在左→开在右侧），避免 310px 宽的面板盖住从源输出锚点伸向松手点的幽灵虚线
""",
    "v3.2.65":
"""
运行参数弹窗支持回车开跑：
开始节点运行参数弹窗在输入框内按 Enter 即与点「运行」按钮等价（含必填校验）——焦点在输入框按回车提交/启动运行，焦点在按钮上不误触发
""",
    "v3.2.64":
"""
展开运行详情框的节点自动置顶，避免被下方节点遮挡：
1、节点「运行详情」框展开状态提升到 store（openRunPanels），展开时该节点落到独立最高 z 层（RUN_PANEL_Z），详情框不再被空间上位于其下方的节点盖住
2、收起详情框后节点回到常规 auto 叠层；展开状态下点击该节点不被降级；重新打开/切换工作流时详情框全部收起
""",
    "v3.2.63":
"""
节点详情框收起时机细化：
1、拖拽平移画布时收起右侧节点详情框（鼠标按住平移才触发，滚轮缩放不收起、节点拖拽不影响）
2、右键节点不再联动弹出节点详情框（仅保留选中高亮与右键菜单；详情框只在左键点击节点时打开）
""",
    "v3.2.62":
"""
分组背景自适应：box 跟随组内节点从左上原点向右/下扩缩，不再写死 520×360 固定尺寸
1、打组 / 拖动子节点 / 复制 / 删除 / 解组 / 打开工作流后，box 宽高按组内子节点包围盒 + 留白实时重算
2、移除子节点 extent:"parent" 钳制（保留 parentId 的整组拖动跟随与级联删除），box 才能向外扩套住被拖出的节点
""",
    "v3.2.61":
"""
多选选区工具条跟随显示在选区包围盒上沿：
1、选中多个节点时工具条显示在选区包围盒顶边上方 8px、水平居中对齐选区，随画布平移/缩放/节点拖动实时跟随
2、工具条位置在画布内夹取不溢出；组内子节点不单独参与定位（以父组为准），选组时不会出现错位
""",
    "v3.2.60":
"""
工作流画布多选工具条与分组容器节点：
1、选中多个节点时在选区上方显示悬浮工具条：水平排列、垂直排列、宫格排列、复制副本、打组、解组、删除
2、新增「分组」容器节点：拖动虚线框整组移动，复制副本递归复制整组，删除与键盘 Delete 级联删除组内全部节点与连线；支持解组还原
3、分组节点不参与执行与拓扑排序、不可连线、不可进入 loop/batch/async 子画布；保存时子节点坐标归一化为绝对坐标，重新打开自动还原分组
""",
    "v3.2.59":
"""
工作流调用内联复用根画布浏览器会话：
1、工作流节点同步调用子流程时视作内联展开，子流程内 browser_* 节点复用根画布（调用方）自己的浏览器会话（wf::<根画布id>），不再每次调用新建/释放临时隐藏会话
2、loop/batch/async 子画布仍保持各自独立会话键与释放行为，嵌套调用（A→B→C）同样归到最顶层根画布
""",
    "v3.2.58":
"""
变量菜单二级展开层位置修复：
1、变量选择菜单（节点参数输入框 / 属性面板）的二级展开层不再固定贴菜单顶部，改为跟随悬停的行对齐展开，并做视口顶/底 8px 夹紧，列表滚动后自动重新对齐
2、菜单贴近左边缘时二级层不会被裁：「{}」按钮菜单左侧预留展开层宽度；小视口下二级层高度自动收缩不溢出屏幕
""",
    "v3.2.57":
"""
Agent 死循环误判与消息长度上限优化：
1、无进展死循环检测从「同名同参」升级为「同名同参且同结果指纹」：翻页等场景下 browser_js 同参但结果在变化时不再误判中止，只有参数与结果完全一致重复 6 次才判死循环；浏览器连续无有效结果检测保持不变
2、Agent 单条消息长度上限不再写死 8000 字符：全局 Agent 与画布 Agent 均按模型 max_input_tokens 动态推导（max(8000, 50% 上下文)），如 456704 tokens 模型上限 228352 字符；未配置时仍回退 8000
""",
    "v3.2.56":
"""
工作流标签三色点（与全局 Agent 三色点同机制）：
1、未激活的工作流标签在运行中（黄）/完成未查看（绿）/失败未查看（红）时用三色点顶替 × 关闭按钮，防误关、只能点击查看；点击打开进入编辑页后自动清除「完成未查看」标记并恢复 ×
2、运行事件全局感知（即使没打开该工作流也能感知后台/定时运行），完成/失败时右上角 toast 提示并可一键跳转该工作流；主窗/浮窗经 localStorage + storage 事件互清
3、新增只读 RPC workflow.running.list（暴露 _runs 注册表在途工作流快照），窗口重载/桥接连后回灌「运行中」黄点
""",
    "v3.2.55":
"""
便利贴节点编辑与尺寸优化：
1、编辑态改为自动高度文本域，按内容全展开、无内部滚动条，与只读态一致不再收缩到三行
2、宽高可拖拽拉伸：右下角手柄调整（宽 160–640、高 80–480，按画布缩放换算），尺寸落盘节点 data；未设高度时随内容自动展开，显式设过高度后内容超出内部滚动
""",
    "v3.2.54":
"""
修复便利贴节点只读态无法拖拽正文的问题：正文区误挂 nodrag 标记导致抓文字不能移动节点，现只读态移除该标记（编辑态 textarea 保留），抓文字/边框任意位置均可拖动便利贴
""",
    "v3.2.53":
"""
全局 Agent 状态三色点迁移到标签栏：
1、移除左侧栏 Agent 入口右侧、动态菜单 Agent 字样的聚合点，以及 Agent 菜单导航行单点与浮动菜单导航行点
2、未激活的 Agent 标签在对应 Agent 运行中（黄）/完成未查看（绿）/失败未查看（红）时，用状态点顶替右侧 × 关闭按钮，防误关、只能点击查看；点击打开后恢复 × 可关闭
""",
    "v3.2.52":
"""
工作流画布新增便利贴（note）注释节点：可自由摆放、双击就地编辑（失焦/Ctrl+Enter 保存、Esc 还原）、五档预设配色（默认紫）；便利贴不连线、不执行、不参与自动布局，子画布禁用；画布 Agent 可添加/修改便利贴留痕
""",
    "v3.2.51":
"""
画布 Agent 新增 get_canvas_page 只读工具（outline/text/html/elements 四视图 + selector 定点提取）与画布浏览器页面状态注入，配置 browser_click / browser_extract 节点参数时可直接在画布浏览器当前页面查找选择器
""",
    "v3.2.50":
"""
IF 回跳链：同目标串联任意 N 个 IF 回跳同一节点（do-while 多级出口门）：
1、校验规则从「区域恰一条回跳边」放宽为「同目标串联链」：任意多个 IF 依次串联（IF1→IF2→…→IFk、非回跳分支前向连接）、全部回跳同一目标 T 即合法；不同目标（嵌套循环）、平行/交叉 IF、目标为 IF 节点 → 各报明确文案
2、回跳边方向分类：触发边（IF→T 回跳口）与链连接器（IF→下一 IF）区分——拓扑序/区域闭包只剔触发边，连接器保留参与顺序约束与 IF 分支门控（修复 3.2.49 双 IF 场景的拓扑失序与区域重跑缺中间节点两个隐患）
3、执行语义：链上任一 IF 命中回跳 → 重跑「T…该 IF」全链区域，各 IF 的 max_retries 独立计数（数自身命中次数），运行级回跳总上限不变
4、画布上只给触发边上虚线警示样式，IF→IF 串联边保持普通线
""",
    "v3.2.49":
"""
IF 回跳边（do-while 回跳）：IF 的「是/否」口可以连回上游节点，形成「条件不满足就再跑一段」的重试循环（主画布内直接画，无需搬进循环节点子画布）：
1、回跳边（IF 分支口 → 上游节点）成为唯一合法环：运行前校验剔除回跳边后检 DAG，并校验回跳区域合法（区域内恰一条回跳边、不含循环/批处理/异步容器节点）；非 IF 源成的环维持原「工作流存在环」拒绝
2、执行引擎 do-while：IF 命中带回跳边的分支时，按拓扑序重跑「回跳目标 … IF」区域（节点输出覆写运行变量，IF 条件自动重评），每轮在节点日志记「区域重跑第 k/N 轮」
3、IF 节点新增「最大重试次数」字段（默认 5，可配 1-50）：重试用尽后强制按对偶分支继续下游并记「已达最大重试 N 次」；另设运行级回跳总上限防失控（超限该 IF 记 NODE_LOOP_LIMIT 失败）
4、画布上回跳边以虚线 + 警示色渲染，一眼识别"这条线会形成循环"；子画布（循环/批处理/异步 body）维持禁止成环
（版本号 3.2.42-48 属其它开发线，未包含在本仓库；本版接续为 3.2.49）
""",
    "v3.2.41":
"""
「连线选节点」幽灵虚线真正渲染（根因定位：最小复现定位，非猜测）：
1、根因：React Flow v13 创建边要求**目标节点存在可解析的 target handle**，幽灵终点节点此前没有任何 handle → 控制台告警 "Couldn't create edge for target handle id: null" 并**静默跳过**该边，所以虚线一直不出现（仅补 measured 尺寸不够，那是必要条件之一）
2、修复（按 6 组对照复现的最小可行组合）：幽灵节点加 声明式 handle 布局（handles: [{id:"in", type:"target", position:"left"}]，不渲染任何 DOM 圆点）+ 显式 measured {1,1} + 幽灵边加 targetHandle:"in" 三者齐备，v13 即可创建并渲染该边
3、复现与验证：在 web/repro-ghost-edge 用同款受控模式搭 6 组对照（基线/仅measured/DOM Handle/声明式 Handle 等），DOM 断言确认「声明式 handles + measured + targetHandle」组合 path 有效后清理复现目录；tsc/build 通过，全量 pytest 913 passed
""",
    "v3.2.40":
"""
工作流画布两个交互缺陷修复（根因定位 + 最小修复）：
1、幽灵虚线不渲染：React Flow v13 的边路径计算依赖节点 measured 尺寸，幽灵终点节点的变化被 onNodesChange 过滤（设计如此：不写回状态），导致其永远测不出尺寸、指向它的幽灵边被静默跳过；现给幽灵节点显式 measured: {width:1, height:1}，RF 直接采用无需测量回传，「连线选节点」菜单打开期间虚线正常常驻
2、连线锚点悬停"先偏移再放大"：React Flow v13 改用 CSS 类的 transform: translate(±50%) 定位锚点（v12 是 inline top/left），3.2.38 的 hover 写 transform: scale(1.35) 顶掉了定位 translate → 悬停瞬间圆点先跳位；现改为 hover 扩尺寸 9px→12px（定位是百分比 translate 居中，盒子变大时圆心恒贴节点边缘，原地长大），transform 完全不动
（注：本版的幽灵虚线修复不完整——仅补 measured 尺寸不足以让 v13 创建"目标无 handle"的边，v3.2.41 已按最小复现定位的根因修复）
""",
    "v3.2.39":
"""
「连线选节点」菜单打开时保留幽灵虚线（源输出锚点 → 松手位置）：
1、此前从输出圆点拖出连线、松手落在空白弹出节点列表时，React Flow 的拖拽虚线随松手瞬间销毁——源端上下文（这条线从哪个输出出来的、要接到哪）彻底丢失；现在菜单显示期间渲染一条常驻幽灵虚线（与拖拽中连线同款虚线语言、强调色、65% 透明），选中新节点建边时随菜单关闭同帧消失，取消（点空白）则线随之移除
2、实现：1px 透明占位节点（松手位置）+ 派生边，仅进渲染数组、绝不写回 nodes/edges 状态 → 不影响保存/撤销/多窗口同步；占位节点在小地图与选择/拖拽/删除交互中全部禁用
""",
    "v3.2.38":
"""
工作流连线锚点「接近自动放大」：鼠标进入 27px 命中范围（3.2.37 的固定外环）即原地平滑放大 1.35× 并点亮，靠近即可感知"可点"，无需精确落点；移出按同曲线 200ms 缩回。放大仅作用于视觉本体（transform 不动 ::before 外环），触发/缩回边界稳定，无滞回闪烁——Figma 式连线端点交互
""",
    "v3.2.37":
"""
工作流画布连线锚点「悬停漂移打不中」修复：
1、连线锚点命中区与视觉分离（方案 1）：锚点 ::before 外扩 9px 不可见命中区（伪元素事件仍派发到锚点本体，连线/点击体验不变），悬停反馈改为纯色填充——去掉原 scale(1.25) 放大（放大随鼠标方位偏移产生滞回闪烁，是"圆点跟着鼠标跑、打不中"的主因）
2、节点 hover 去掉整卡上移 1px（方案 2）：圆点是节点子元素，整卡位移会让两侧圆点跟着漂移；hover 反馈仅保留阴影加深
""",
    "v3.2.36":
"""
导航行 Agent 状态点「映射不到/缓存空」根治（点不显示的剩余原因全部修掉）：
1、agent.list 名称缓存失败自动延迟重试（1.5s/3s 各一次）：窗口挂载早于桥接连接时不再"一次失败缓存永久为空"——此前该场景下所有按名称映射的状态点（导航行单点/菜单下拉行点）永不显示，而不依赖名称的侧栏聚合点照常亮，与"聚合点有、单点无"现象完全吻合
2、AppShell 桥接「未连接→已连接」跳变时补拉 agent.list + agent.running.list：重连后名称映射与在途黄点种子即时恢复，无需重启窗口
""",
    "v3.2.35":
"""
顶部导航行 Agent 状态点补全（导航按钮名称前精准定位单个 Agent）：
1、导航行（顶栏导航按钮 / 浮窗菜单导航按钮）的 Agent 状态点移到**名称前**渲染（原在名称后）——与该 Agent 的任务状态一一对应，扫视导航行即可精准定位"哪个 Agent 在跑/有未查看结果"；无状态时不显示（保持稀疏信号语义）
2、导航名 → Agent 映射加三级容错（agent.list 缓存）：① 全名精确 → ② 双向 trim → ③ 互为前缀宽松匹配（导航名「客服助理-客服」仍可命中 Agent「客服助理」，多候选取名称最长避免挂错）——修复"导航名与 Agent 名不完全一致时状态点永不显示"
""",
    "v3.2.34":
"""
Agent 状态指示点：其他 Agent 在跑/完成但没提醒你（运行中黄点、完成未查看绿点、失败红点 + 右上角提示）：
1、新增 agentStatus store（localStorage 持久化 completed 标记 + 内存 seededRunning 在途集合）；liveRun 快照加 active 字段（run 起始 true、done/error/cancelled 置 false）
2、状态语义：某 Agent 的**最后一个**在途任务终态才打标（done=绿、error=红；用户主动停止 cancelled 不打标，工作流节点不计入）；**进入该 Agent 详情才清除**（展开菜单/点其他行不清除，其他 Agent 的点不受影响）
3、顶部导航：「Agent」菜单按钮聚合点（运行中黄点脉冲优先，否则未查看绿/红点）+ Agent 菜单下拉每个 Agent 行右侧单点（label→agent_id 经 agent.list 缓存映射，映射不到不显示）；浮窗导航行同款
4、右上角提示：任务完成/失败且当前不在该 Agent 详情时弹 toast（toast 扩展 action 按钮「查看」→ 跳详情并清除标记；正在看则不打扰）
5、重载重同步：新增只读 RPC `agent.running.list`（暴露 agent_chat_service 既有 _inflight 在途登记的读锁快照，加入 UNTETHERED_COMMANDS 免全局写锁），AppShell 挂载时回灌黄点；浮窗/主窗经 storage 事件 + focus 重读互清
6、状态点 6px 圆点走 --warn/--success/--danger token，黄点脉冲 1.2s、prefers-reduced-motion 静止；新增 2 条单测（在途空/非空 + 取消路径无残留），全量 913 passed
""",
    "v3.2.33":
"""
移动端 UI 兼容优化：
1、iOS Safari 地址栏伸缩时面板高度漂移修复：全链路 100vh → 100dvh（WorkflowPage.css 6 处 / SettingsModal.css 2 处 / PromptOptimizeDialog.css / ProfileManager.css / ExtensionManager.css / ui.css 各 1 处，共 12 处）；桌面端 100dvh 与 100vh 等同，零侵入
2、Agent 对话区 composer 按钮群触屏目标 <44px 修复（<768px 生效、桌面零侵入）：「+」按钮 26→44px 方、执行策略胶囊 26→44px 高、AI 优化 26→44px 高、附件圆钮 30→44px 圆、发送圆钮 32→44px 圆，按钮组间距 6→8px 避免粘连；图标与圆角保持视觉不变，仅扩大点击热区
""",
    "v3.2.32":
"""
Agent 对话区选中 Skill 后立即打拼音，第一个拼音字符被吞成英文（拼不对）修复：
1、不抢焦点：「+」按钮与「+」菜单行（技能/知识/MCP 等）onMouseDown preventDefault（mention 菜单此前已有同类守卫）——点击菜单不再把焦点与 IME 会话从输入框偷走，组合态天然不断
2、插入操作拆帧：RichComposer 的 insertSkill / insertSkillAtCaret / insertText 改为「当前帧 focus、下一帧（rAF）才做光标安置 + DOM 插入 + emit」——避免聚焦/选区重写/DOM 突变同 tick 三连击，WebView2 IME 输入上下文（异步挂接）有整帧缓冲，紧随的第一键不再绕过输入法
3、胶囊边界缓冲：技能胶囊后落点由单个空格改为「U+200B 零宽空格 + 空格」——用户删掉空格后光标落在零宽空格（可编辑缓冲）上，不再顶死 contenteditable=false 胶囊边界（Chromium/WebView2 在不可编辑元素边界的 composition 挂接缺陷）；序列化与偏移算法（serialize / offsetAtPoint / pointAtOffset）同步适配 U+200B 不计长度、不进消息正文
""",
    "v3.2.31":
"""
Agent 反问（ask_user）：模型可在执行中暂停并向用户反问，给出选项供点选或自由输入：
1、新增内置工具 builtin:ask_user（prompt/options/multi/allow_input，JSON schema 与既有工具同构）；全局 Agent 对话非 readonly 恒可用、不进审批列表（反问本身即用户交互），工作流节点等非交互上下文不挂载（兜底 observation 提示"当前上下文无法与用户交互"）
2、反问阻塞通道：before_tool 钩子拦截（新增 tool_result 键支持自定义 observation、跳过正常执行）→ 发 agent.chat.ask_user_request → 阻塞等待（上限 600s，_ASK_USER_TIMEOUT 可测注入）→ 用户作答以 {"answered": true, ...} 回填，循环自然续跑；超时/取消自动 resolve 注入"用户未作答/运行已停止"，run 退出统一清理 _pending_user_inputs，防死循环挂起
3、新增 RPC agent.ask_user.resolve（pending_id/answer/chosen_option；不存在或已解决返回 AGENT_ASK_INPUT_NOT_FOUND），注册进 UNTETHERED_COMMANDS 免全局写锁排队
4、work.detail 新增 kind="question" 明细（问题/选项/状态/答案/耗时），历史回看过程块渲染问答折叠块（QuestionBlock，默认折叠）
5、前端：liveRun 加 questions 聚合（ask_user_request/resolved 事件 + AppShell 订阅），AgentDetailPage 输入框上方聚合行渲染反问卡片（单选 chip 点选即提交、多选勾选+提交、自由输入追加末行、已解决折叠、运行结束清空），浮窗经全局 SSE + liveRun 聚合可作答
6、新增 11 条单测（挂载/作答/超时/取消清理/readonly 排除/detail 回填/RPC not-found/兜底 observation），全量 911 passed
""",
    "v3.2.30":
"""
工作流列表页统计信息同行右置（对齐 Agent 列表页版式）：
1、把「共 N 个工作流 · M 个分组」从标题下方独占一行的 description 折叠为标题「工作流」右侧的小字注记（复用 Agent 列表页同款 .wf-list__stat 样式，无新增 CSS），主行高度收窄
2、与 v3.2.25 对 Agent 列表页的调整（当时有意未动工作流页）对齐，两列表页版式统一
""",
    "v3.2.29":
"""
Agent 详情页载入骨架居中 + 浮窗「重新加载对话 / 加载中拖不动」修复：
1、Agent 详情页对话区「正在载入对话…」骨架占位改为对话区内垂直+水平居中（与欢迎空态同观感），提示行水平居中
2、浮窗脱离全路径附加干净 handoff（此前标签栏拖出 Agent 标签不带快照，浮窗必然冷加载对话）：AgentDetailPage 空闲时写会话快照缓存（features/agent/sessionSnapshot.ts，出现流式即清），标签栏拖出 Agent 时查缓存附加 handoff + session；流式中只透传 session（冷加载 + liveRun 续接，不搬半成品）
3、浮窗跟随主窗口活跃会话：float.create 经 ?session= 透传主窗口当前会话（float_service._build_url + main.py），浮窗 AgentDetailPage 的 sessionId 按此初始化——非 main 会话不再静默丢弃 handoff 快照（旧逻辑会冷加载且显示成 main 会话），两窗对话天然一致
4、浮窗 handoff 快照取数与 agent.get / agent.usage 并行发起（A3），命中时提前结束骨架，新浮窗「正在载入对话」观感趋近于零
5、浮窗加载中也可拖动子窗口：server.py 下发 ?float=1 的 index.html 时注入内联「拖动 bootstrap」脚本（不依赖 React）：顶部 38px 热区经原生 fetch（/api/token + /api/rpc）发 float.drag_begin / float.move（与 FloatShell 拖动同源：同步兜底偏移首帧即动、后台校准），.float-shell__head 渲染完成后自动移除交还既有前端拖动；附 float session 透传与 bootstrap 注入单测
""",
    "v3.2.28":
"""
工具画布页（/tools/:menu[:/nav]）搜索框位置对齐 Agent / 工作流列表页：
1、把「搜索工具名称或备注」从标题下方独立的 Toolbar 行搬进 PageHeader 的 center 槽（标题右侧、刷新/添加工具 按钮左侧、靠右对齐），与 Agent / 工作流列表页的搜索框位置一致
2、过滤中的「N / M 个工具」计数标签随搜索框一起放进 center 槽（对应列表页的「匹配 N 个」）
3、去掉独立 Toolbar 行 → 顶部少一行高度；移除 ToolCanvas 对 Toolbar 组件的引用
""",
    "v3.2.27":
"""
Agent / 工作流列表页顶部留白收窄：
1、.wf-list__head 顶部 padding 由 space-7(20px) 降到 space-4(8px)，标签栏到标题区之间空隙由约 32px 降到约 16px
2、.wf-page--list 的块间 gap 由 space-5(12px) 降到 space-4(8px)（标签栏↔头、头↔卡片两处各收窄 4px）
3、两页共用同一套列表版式，Agent 列表页与工作流列表页一并收紧；未动全局 PageHeader，首页 / 工具画布等其它页面不受影响
""",
    "v3.2.26":
"""
侧边栏收缩态底部「工作台设置」齿轮图标未居中（偏左约 12px）修复：
1、根因：收缩态下底部设置按钮（.side-nav__item，块级 foot 内的 display:flex 按钮）不像中间列表项（flex 列的子项）那样撑满 39px 内容宽度，而是收缩成 16px（图标宽）并左对齐，齿轮中心落在 x≈12、比 48px 栏中心（24px）偏左 12px（已用无头 Chromium 实测确认）
2、修复：收缩态把 .side-nav__foot 显式改为 flex 居中行（display:flex + justify-content:center），按钮按自身 flex:1 1 auto 填满 39px、再由 justify-content:center 居中图标，齿轮中心回到 x≈23.5，与中间图标列、顶部按钮严格对齐
""",
    "v3.2.25":
"""
Agent 列表页顶部收窄、统计信息同行右置：
1、把「共 N 个 Agent · M 个分组」从标题下方独占一行的 description 折叠为标题「Agent」右侧的小字注记（新增 .wf-list__stat 样式：覆盖 h1 继承的大字号/粗体，用小字 + 次要色 + 基线对齐），主行高度由约 50px 降到约 32px，顶部整体更紧凑
2、仅改 Agent 列表页（页内 title 节点 + 共享 CSS 新增一条规则），不动全局 PageHeader 组件，首页 / 工作流等其它页面版式不受影响
""",
    "v3.2.24":
"""
侧边栏收缩态两处体验问题修复：
1、顶部「展开导航栏」按钮与底部「工作台设置」按钮水平未对齐（一个偏右、一个偏左）：根因是收缩态只把 .side-nav__head 设成 justify-content:center，却没复位基类 .side-nav__head-actions 的 margin-left:auto（该规则本是展开态把按钮顶到右缘用的），auto margin 优先级更高，把顶部按钮顶到右缘；现已在收缩态下将其复位为 0，使 head / 图标列 / foot 三行统一居中
2、收缩态点击「我的菜单」下的菜单栏要点两次才生效：根因是 onMenuClick 把点击当成对 expanded 的纯 toggle，而收缩态下导航子树不可见、纯 toggle 变空操作，首次点击被吞掉；现已让收缩态始终直接打开菜单（展开+跳转），展开态保留原有展开/收起 toggle 行为
""",
    "v3.2.23":
"""
修复手动审批时确认卡片（执行命令）一个接一个、已处理的滞留满屏不消失的问题：
1、根因：审批状态有两套记账——本地 state 做了「点允许后 2.6s 自动移除单卡」，而应用级 liveRun 快照把整轮审批全量累积；每个 live 事件都会用快照整体覆盖本地 state，导致刚移除的「已允许」卡片被反复复活并永久滞留
2、方案 1：去掉单卡 2.6s 自动移除，本地 approvals 与快照保持一致（已处理项不再单独消失）；运行结束（agent.chat.done/error/cancelled）与切换 Agent 时统一清空
3、方案 2：把「已处理」审批折叠为输入框上方单行聚合（✓ 已处理 N 条命令（允许 X，拒绝 Y）+ 最近一条，点击展开逐条查看），只有「待确认」保持全尺寸带按钮、按到达顺序排列
""",
    "v3.2.22":
"""
Agent 输入框体验优化：
1、修复 / 技能菜单里技能名称被超长描述挤压截断（只剩「Skill…」）的问题：名称不再参与收缩，描述只占剩余宽度并截断
2、修复 @ 引用文件一直提示「没有匹配的文件 / 文件夹」：打开 @ 菜单时改为每次重新拉取工作区条目（旧实现只拉一次永久缓存，新建文件或切换工作文件夹后不更新；切换工作文件夹还会清掉旧目录残留条目）
3、重做左下角 + 面板：顶部新增搜索框（按名称/描述搜索功能、已挂载技能、MCP 服务、知识库），功能项改两列宫格排版；新增已挂载技能列表（点击在光标处插入技能胶囊）、MCP 服务列表（勾选即启用/停用）、知识库列表（勾选即挂载/取消挂载），各分区带已选数量与空态提示
""",
    "v3.2.21":
"""
修复内置浏览器多标签空白页（配置代理后除第一个标签外，其余标签包括国内站点都打不开）：
1、根因：WebView2 同进程内同一 user data folder 只允许一套一致的浏览器启动参数；旧实现每个标签各自新建 WebView2 环境，且 --proxy-pac-url 带随标签变化的 ?v= 时间戳，导致同目录从第二个标签起 CreateCoreWebView2ControllerAsync 抛 0x8007139F（ERROR_INVALID_STATE）初始化失败、页面纯白无错误页
2、改为按 profile 目录共享一个 CoreWebView2Environment（宿主引用计数，最后一个标签关闭后丢弃缓存，之后按最新设置重建），同目录任意多标签复用同一环境；启动参数去掉 ?v= 时间戳，同配置保持稳定
3、扩展加载改为 WebView2 运行时 Profile.AddBrowserExtensionAsync（旧代码引用的 LoadExtensionPath / CreateCoreWebView2EnvironmentWithOptions 在当前 SDK 中不存在，配置扩展反而导致宿主创建报错）
""",
    "v3.2.20":
"""
工作台设置新增「桌面操作」卡片（补 v3.2.19 总开关的 UI 入口）：
1、新增「允许 Agent 操作桌面（computer use）」开关（对应桥接侧 computer_use_enabled，默认关闭）：开启后 Agent 勾选的「桌面操作工具」（桌面截图/鼠标点击/键入文本/按键组合/滚动等）即时可用，写动作在手动审批模式下仍逐次弹窗确认，破坏性组合键恒拦截
2、此前该开关只能直接改 config/settings.json 生效，现可在「工作台设置」里一键切换（即时保存，无需重启）
""",
    "v3.2.19":
"""
新增桌面 Computer Use 工具组（一期最小闭环，默认关闭）：
1、Agent 可操作外部应用与系统桌面（截图→模型决策→执行动作→回传新截图）：6 个工具 computer_screenshot / computer_click / computer_move / computer_type / computer_key / computer_scroll，坐标采用 0–999 归一化（Mariner 式），基于全虚拟桌面几何，多屏/负偏移屏可用（SendInput + MOUSEEVENTF_VIRTUALDESK）
2、安全门控：写动作默认逐次手动审批；危险组合键（alt+f4、ctrl+shift+delete、ctrl+alt+del）在任何模式下硬拦截；归一化坐标越界、未知键名直接拒绝；只读模式保留截图、过滤 5 个写动作
3、工作台设置新增「桌面操作」开关（computer_use_enabled，默认关闭）；Agent 工具配置页新增「桌面操作工具」勾选组与工具中文标签
4、新增 29 个单元测试（坐标映射纯函数、危险键拦截、非 Windows 平台守卫、工具门控与只读过滤）
""",
    "v3.2.18":
"""
请求代理生效范围简化为「仅指定域名」：
1、去除 生效范围 的选择（原「自动：国内直连/其余走代理」与「仅指定域名」二选一），统一为：只有配置了「走代理的域名」命中的站点才走代理，其余（含国内站点）一律直连；域名列表留空 = 全部直连
2、SettingsModal 代理卡片：移除 生效范围 单选行，「走代理的域名」输入框始终可编辑（不再依赖范围开关），保存不再拦截空域名
3、后端 proxy 配置移除 scope 字段（旧配置的 scope 键自动忽略，向下兼容）；PAC 脚本与 http_request 路由统一按 domains 命中判定
""",
    "v3.2.17":
"""
Agent/工作流分组支持重命名：
1、Agent 列表页与 Workflow 页的分组头新增「重命名」按钮（铅笔图标，删除按钮旁），复用既有的新建/重命名分组弹窗与 agent.group.rename / workflow.group.rename 通道（此前这两条重命名通道前端无入口，只能删掉重建）
""",
    "v3.2.16":
"""
修复 Agent 操作内置浏览器时随机崩溃退出（0xc0000374 堆损坏）：
1、根因：browser_set_clipboard 写系统剪贴板的 _win_write_clipboard 把 GlobalAlloc(GMEM_MOVEABLE) 返回的内存句柄当成可写指针直接 memmove 写入，破坏堆元数据；随后 SetClipboardData 失败，并在之后的堆操作中触发堆校验失败（STATUS_HEAP_CORRUPTION）导致整个进程直接退出
2、修复：改为 GlobalLock 取数据指针 → memmove → GlobalUnlock → SetClipboardData，并为 GlobalLock/GlobalUnlock/GlobalFree/RegisterClipboardFormatW 等补齐 argtypes/restype（此前 GlobalFree 缺 64 位参数声明会抛 OverflowError: int too long to convert）
3、移除 v3.2.15 的临时崩溃取证插桩（CDP 心跳日志、托管异常钩子、DAYBREAK_NO_WNDHOOK 开关）
""",
    "v3.2.15":
"""
崩溃诊断 + 顶栏拖移修复：
1、[debug] CDP 心跳日志（browser_automation.call_cdp）：每 tab 每 5s 最多打一行，崩溃后据此比对"最后一笔 CDP 调用"与崩溃时间的距离
2、[debug] 托管异常钩子（bridge/main.py）：注册 Application.ThreadException + AppDomain.UnhandledException，崩溃前留完整 .NET 堆栈到控制台/日志
3、[debug] DAYBREAK_NO_WNDHOOK=1 诊断开关：跳过 WNDPROC/Closing 钩子做对照实验（验证 H1）
4、修复顶栏拖移热区：排除范围从 .app-topbar__center/.app-topbar__trail 整块收窄为仅 .app-topbar__search（搜索按钮本身），恢复按钮两侧空白及右侧控件间隙的拖移/双击最大化热区
""",
    "v3.2.14":
"""
修复 PAC 脚本语法错误导致代理不生效：
local 条件串（本机/内网直连判定）末尾多出一对括号（...)) ||），PAC 有语法错误时
Chromium 会静默回落 DIRECT，浏览器实际不走代理。现去掉 local 外层括号，由 f-string
模板统一包围（if ({local} || ...)），新增 2 个测试用例校验生成脚本的括号平衡。
""",
    "v3.2.13":
"""
请求代理新增「生效范围」与域名白名单：
1、代理设置新增 scope 字段：auto（默认，国内域名/内网直连、其余走代理）| list（仅 domains 命中项走代理，其余直连）
2、新增 domains 列表（支持 *. 通配与裸域名匹配其子域，如 ["*.google.com", "openai.com"]）；PAC 脚本与 http_request 均按同一判定逻辑路由
3、SettingsModal 代理卡片：生效范围切换（自动/域名列表）+ 域名输入（每行一条），保存时校验域名格式
""",
    "v3.2.12":
"""
代理方案升级为全局 PAC 脚本：
1、内置浏览器代理改为进程级 --proxy-pac-url（Chromium 原生支持，比 CDP Network.setProxy 对 WebView2 可靠得多）；PAC 脚本由后端 /proxy.pac 端点动态生成：国内域名/内网直连、其余走代理，末尾 DIRECT 兜底防白屏
2、移除 Agent 级 builtin:proxy 勾选开关（旧 CDP 热切方案对 WebView2 无效）；代理改为全局——填写「通用设置 → 请求代理」host 后，内置浏览器与所有 Agent 的 http_request 均经代理，无需逐项勾选
3、http_request 代理来源简化为：per-call proxy 参数 > 通用设置 proxy_spec > 直连；旧版 Agent 勾选项自动忽略（兼容旧配置）
4、/proxy.pac 免 token、仅允许 127.0.0.1 取用（network_share 时不向局域网暴露）；Cache-Control: no-store 确保改代理地址后浏览器重取立即生效
5、favicon-light.png 小幅更新
""",
    "v3.2.11":
"""
内置浏览器代理改走 PAC + SOCKS5 数据流修复：
1、修复 SOCKS5 代理数据不通：本地 getaddrinfo 会优先选中目标站点的 IPv6 地址，而 Clash 等代理只走 IPv4，导致隧道建立成功但 TLS 数据流 EOF/连接被断开。改为 rdns=True（远端 DNS 解析，由代理侧选 A 记录），兼容 PySocks 新旧两种 set_proxy 签名
2、内置浏览器代理改走 PAC 脚本（--proxy-pac-url）：国内域名 / 内网直连，其余走代理，末尾 DIRECT 兜底；不再使用对 WebView2 无效的 CDP Network.setProxy
3、新增 /proxy.pac 路由（仅本机可读、no-store）：按通用设置实时生成脚本，改代理地址无需重建浏览器标签
4、请求代理新增「生效范围」：自动（国内域名/内网直连、其余走代理）或「仅指定域名」（只代理所填域名，支持 *. 通配），同一份规则同时用于内置浏览器与 http_request
5、移除 Agent 内置工具中的 builtin:proxy 伪项：浏览器代理为进程级（PAC 全局分流），http_request 按生效范围判定（per-call proxy 仍可覆盖 / 传空直连）
""",
    "v3.2.10":
"""
请求代理诊断测试：
1、通用设置「请求代理」卡片新增「测试」按钮：保存前对当前填写的代理地址发一次出站请求，显示出口 IP、HTTP 状态码与响应耗时；连接失败时自动分类（DNS 解析失败 / 连接拒绝 / 超时 / 认证 407 / 不可达）
2、后端新增 proxy.test 命令（agent_service.test_proxy_request）：支持 http CONNECT 与 socks5（PySocks）两种协议，对目标 URL 发 GET 请求，解析 ifconfig.co / 直连 IP 作为出口 IP
3、SettingsModal 代理卡片：测试按钮 + 结果行（✓/✗ + 状态码 + 耗时 + 出口 IP / 错误原因），样式同步
""",
    "v3.2.9":
"""
Agent 级代理（Proxy）支持：
1、Agent 内置工具新增 builtin:proxy 环境开关（非可调用工具，勾选后该 Agent 的 http_request 与内置浏览器经代理访问境外站点）
2、通用设置 → 请求代理：新增 proxy 嵌套项（protocol: http / socks5，host / port / username / password；填写 host 须带 1-65535 端口，未填 host 视为未配置）
3、http_request 新增 per-call proxy 参数：socks5:// 走 PySocks 临时挂载；http:// 走 HTTP CONNECT；传 "" 强制直连
4、内置浏览器（Agent tab）支持 CDP Network.setProxy 热切代理（set_proxy / clear_proxy）
5、LLM 出站统一出口 _llm_open（为测试 mock 预留接缝）
6、SettingsModal 新增「请求代理」配置面板；AgentsPage 内置工具列表同步显示 proxy 项
""",
    "v3.2.8":
"""
工作流画布层叠与复制修复：
1、复制节点落点改为尺寸感知（原节点右侧 +24px，不再与原节点大面积重叠）且复制节点自动提至最上层
2、画布启用 zIndexMode="auto" + 节点显式 zIndex（点击 / 拖拽结束 / 右键 / 复制时提层），最近操作的节点恒在最上层，节点运行结果框展开不再被相邻节点遮盖
3、子画布（循环 / 批处理容器）同步修复
""",
    "v3.2.7":
"""
品牌重命名为「曦枢 Lumen」：
1、应用名称 / 窗口标题 / 托盘文案 / 安装程序 / 页面 title / 关于弹窗 统一更名为「曦枢 Lumen」
2、Inno 安装程序：安装目录改为 %LOCALAPPDATA%\\Lumen，产物更名 Lumen-<版本>-win-setup.exe，图标换 lumen.ico
3、前端品牌图换新（favicon / logo 明暗两套 + 新增 SVG 矢量版 logo.svg / logo-dark.svg）
4、发行附件随之更名为 Lumen-v3.2.7-win-setup.exe / Lumen-v3.2.7-win-x64.zip；程序内检查更新对新旧包名均兼容
""",
    "v3.2.6":
"""
新增 browser_set_clipboard 剪贴板注入工具 + 调试会话归一：
1、Agent 浏览器工具新增 browser_set_clipboard：经 Win32 剪贴板 API（CF_UNICODETEXT 纯文本 + CF_HTML 富文本格式块）写入系统剪贴板，再模拟 Ctrl+V 粘贴到目标元素——通用覆盖富文本编辑器 / contenteditable 等「无法直接赋值」的输入场景，不依赖特定编辑器
2、参数：text（纯文本）/ html（富文本片段，可缺省）/ focus_selector（粘贴前聚焦，contenteditable 需先聚焦）/ paste（默认 true；false 则仅写剪贴板不粘贴）/ timeout（默认 30s，上限 120s）
3、Agent 调试上下文归一：节点调试 / 直接聊天 / 工作流节点运行共用同一 main 会话（不再单开 debug-* 会话）；context 仅用于注入「当前在调试某工作流/节点」的系统提示词
4、前端节点 schema（nodeSchema.generated.ts）与 Agent 页工具展示同步更新
""",
    "v3.2.5":
"""
PageHeader 新增 center 中间插槽，列表页搜索并入标题行：
1、web/ui PageHeader 新增 center 属性（标题块与动作组之间的空隙，flex 居中、内容靠右与操作按钮组成工具条组）；ui.css 同步 .ui-page-header__center 样式
2、工作流 / Agent 列表页：搜索框与「匹配 N 个」计数从独立 Toolbar 行移入 PageHeader 标题行中间槽，移除独立 Toolbar 行，顶栏更紧凑
3、本版在修复 React 多实例的环境上重建并通过无头冒烟（0 JS 异常、React 单实例）
""",
    "v3.2.4":
"""
修复打包版首屏「页面出错了」渲染崩溃（React 多实例）：
1、根因：构建环境 node_modules 虚拟库布局残留多份物理 React 副本，rolldown 生产构建未去重 → bundle 内多份 React 运行时，hooks 与渲染器 dispatcher 不共享 → 首帧 useState 即崩（Cannot read properties of null reading 'useState'）
2、重建 web/node_modules（符号链接布局）后重新构建，产物 React 单实例；无头 Chrome CDP 冒烟：0 JS 异常、壳层正常渲染、不再出现「页面出错了」兜底页
3、本版重新发布 Windows 安装包与便携 zip，替换 v3.2.2 / v3.2.3 的发行附件
""",
    "v3.2.3":
"""
构建链路新增 UI 核对页（同源）生成：
1、npm build 增加 postbuild 步骤 web/scripts/write-ui-shot.mjs（vite build 之后执行）：扫描 dist/assets 下全部 CSS 并以相对路径链接，生成 dist/_ui-shot.html 供 headless Chrome/CDP 截图核对浅/深色与 hover 态
2、?c=confirm|confirm-danger|prompt|about|toast|float|shell 切换弹层区块、?theme=dark 切主题；每次重新构建自动跟随最新 chunk 名，替代 %TEMP% 里手工维护的 file:// 临时 harness
3、_ui-shot.html 属纯验证用途，不参与路由，保留在分发中不影响功能（安装前可删除）
""",
    "v3.2.2":
"""
工作流 / Agent 列表页与原语组件全面统一：
1、列表页换用 web/ui 原语：PageHeader（面包屑 + 标题 + 统计副文案）+ Toolbar 搜索框——纯前端过滤，命中名称或所属分组名（分组名命中整组保留），显示匹配数量
2、加载态改 Skeleton 骨架屏；空态 / 错误态改 EmptyState（带「新建」/「重试」行动按钮）；分组折叠保留
3、画布连线箭头修复：重新打开画布后连线仍带箭头（markerEnd 渲染层补齐、保存时剔除）
4、弹层体系统一：新增 --color-scrim 遮罩令牌（浅色 55% / 深色 60%）；Confirm / Prompt / PromptOptimize / 设置弹窗、toast、浮动子窗口样式对齐设计令牌；设置弹窗头部按钮改 IconButton
5、Agent 聊天面板附件按钮加图标变体样式
""",
    "v3.2.1":
"""
工作流页样式对齐 v3.2.0 设计系统：
1、WorkflowPage.css 整体迁移到语义令牌（--color-accent / --color-muted / --shadow-2/8 / --focus-ring-* 等），弃用旧硬编码色值——顶栏/按钮/卡片/选择器/分组栏视觉与新版全站一致
2、补 focus-visible 焦点环（搜索框/新建输入框）、统一字号与圆角阶梯（12/8/6px）
""",
    "v3.2.0":
"""
UI 大改版（设计系统重建 + 组件库 + 命令面板）：
1、设计令牌体系重建：tokens.css 改语义令牌（浅色 Fluent 风格中性灰 + 品牌蓝 #0f6cbd，深色同套），tokens.ts 同步镜像；全站配色收敛到单一来源
2、新增 web/src/ui 组件库（controls/display/navigation/overlay 四组原语：Button/Input/Select/Switch/Card/Badge/EmptyState/…）+ ui.css；各页面弹窗与表单逐步换用统一原语
3、新增 CommandPalette 全局命令面板（Ctrl+K：搜索并直达 页面/菜单栏/导航栏/工具），挂 AppShell
4、新增 useFocusTrap（弹窗焦点圈定）；弹窗系（Confirm/Prompt/Settings）与 ErrorBoundary/DynamicMenuNav 同步适配
5、UiPreviewPage 开发态原语预览页（/__ui 仅 DEV 注册，检查浅/深色、禁用态与焦点态）
6、首页/工具画布/设置/侧栏/浏览器扩展管理等大幅重排样式；README 三张截图更新
""",
    "v3.1.118":
"""
Agent / 工作流分组（方案 B：注册表文件）+ 沙箱预览工具：
1、agent_profile_service 分组（_groups.json 注册表 + Agent doc.folder_id）：分组 CRUD（create/rename/color/reorder/delete）+ 全部 Agent 列表带 folder_id；workflow_service 同构分组 API；main 新增 agent.group.* / workflow.group.* 路由 + SSE 变更广播
2、前端 AgentsPage 分组管理（新建/改名/换色/拖拽排序/删除）+ 按分栏渲染；WorkflowPage 分组栏
3、bridge/sandbox.py 沙箱预览启动器：把全部服务数据根切到独立 .sandbox/（生产 config/ 只读拷贝、演示 Agent/分组只写沙箱），复用完整 bootstrap 快速验证 UI 效果
""",
    "v3.1.117":
"""
浏览器自动化点击与元素枚举精度增强（browser_click / browser_pick）：
1、click 在 mousePressed/mouseReleased 前先 dispatch 一次 mouseMoved（xy 直点与选择器定位两条路径都有）——部分前端框架依赖 mousemove 更新内部指针状态，缺了它点击会被当成「无移入」而忽略
2、选择器定位的滚动改为 scrollIntoView behavior:'instant'（关掉平滑滚动动画，坐标取即时生效，避免取到动画中途的旧坐标）
3、pick_elements 枚举新增 elementFromPoint 最顶层遮挡判定：中心点被其他元素盖住（且非其子元素）的跳过，不再把「看不见的元素」当成可点击候选
""",
    "v3.1.116":
"""
浏览器文件上传两级容错（browser_upload_file 兼容不支持 CDP DOM 域的 WebView2 运行时）：
1、upload_file 首选 CDP DOM.setFileInputFiles（传路径不传字节，大文件友好）；DOM 域被拒（E_INVALIDARG 等）时自动降级 eval_js + DataTransfer/File 注入（不依赖 DOM 域，但脚本内嵌 base64，超 1MB 上限报 UPLOAD_JS_TOO_LARGE）
2、两条路径均失败时汇总各自原因（UPLOAD_JS_FAILED / UPLOAD_SELECTOR_NOT_FOUND）；新增 CDP 失败降级 JS、双路径失败等回归测试
""",
    "v3.1.115":
"""
两处小修：定位文件含空格路径 + 提示弹窗窄屏排版
1、execute_service.open_tool_folder：explorer /select 定位文件时路径含空格会失败（Explorer 自行解析命令行，标准 argv 传参无效），改为 shell=True + 引号包裹路径
2、PromptDialog 弹窗：hint 文字超长时省略号截断（不再挤压换行），操作按钮 flex-shrink:0 + nowrap（min-width 76→88），窄容器下按钮不再被压窄换行
""",
    "v3.1.114":
"""
浏览器文件上传工具（browser_upload_file，CDP 官方文件注入 API）：
1、browser_automation.upload_file：DOM.setFileInputFiles 直接把本地文件塞进 <input type=file>（可隐藏、不依赖上传按钮）并自动派发 change，通用覆盖拖拽/隐藏上传组件；选择器未命中 / 文件不存在 / 无文档根节点均给出明确错误码
2、Agent 浏览器工具新增 browser_upload_file（selector + path + timeout，_run_browser_tool 分支透传注入结果与排错提示）；工作流 agent 节点可用工具与前端 nodeSchema 同步登记；AgentsPage 工具说明列表补一行
""",
    "v3.1.113":
"""
浮窗会话状态透传（脱离 Agent 浮窗快路径）+ 文件选择对话框 STA 修复 + 浮窗交互修复：
1、float_service 快照 handoff：主窗口脱离新建独立浮窗时把已加载的 Agent 会话快照交给后端暂存（TTL 60s，float.handoff 取出即失效，浮窗关闭清理）；AgentDetailPage 仅在对话空闲（非发送/非流式）时透传干净快照，流式中浮窗走常规加载 + liveRun 续接；浮窗首帧命中则复用快照，跳过冗余 agent.session 拉取
2、dialog_service.pick_file 弹框前把调用线程 COM 初始化为 STA（to_thread 的 MTA worker 线程上 IFileOpenDialog 无法完成选择，点「打开」无反应）
3、浮窗拖动首帧不再阻塞：同步兜底偏移立即移动，float.drag_begin 后台校准覆盖；浮窗补 ConfirmDialogHost（独立 JS 实例缺确认宿主，删除/移除确认弹窗无反应）
""",
    "v3.1.112":
"""
原生浏览器主题同步（WebView2 背景色与 color-scheme 跟随应用明暗主题）：
1、native_browser.set_theme_color：把主题背景色同步到全部 WebView2 宿主实例（宿主容器 BackColor + Controller.DefaultBackgroundColor + 已加载页面注入 color-scheme），新宿主创建时同样生效——加载/空白/错误态与主题同色，不再白闪
2、新增 browser.set_theme RPC（bridge/main.py，经 UI 线程调度）；AppShell 明暗主题切换与 window.set_background 并发调用，非原生模式静默忽略
""",
    "v3.1.111":
"""
Agent 会话历史分页首屏空页修复：
1、agent_chat_service.get_session 首屏（before=0）原切片 msgs[0:0] 导致首屏永远返回空页；现 before=0 时返回最近 limit 条，before>0 时仍返回更早一窗，total 语义不变
2、新增回归测试（首屏最近 N 条 / 翻页窗口 / 消息不足 limit 全量返回 / 不带 limit 全量旧行为）
""",
    "v3.1.110":
"""
浏览器页管理弹窗不被原生浏览器窗口遮挡：
1、NATIVE_BROWSER_OVERLAY_SELECTOR 补入 .ext-mgr__mask / .profile-mgr__mask（扩展管理 / Profile 管理弹窗经 portal 挂 body，未登记会被原生 WebView2 窗口盖住），挂起原生窗口时一并隐藏
""",
    "v3.1.109":
"""
Agent 会话历史改服务端分页（首屏传输量收敛）+ 骨架占位：
1、agent_chat_service.get_session 新增 limit/before 分页（before = 客户端已取「最近端」条数，返回更早一窗 + total 总数；不带 limit 全量兼容旧行为）；agent.session 路由透传
2、AgentDetailPage 由 v3.1.107 的前端本地分页（后端仍传全量 ~800KB）改为逐批向后端要更早 10 条（传输量随可视量增长，首帧不被大 JSON 阻塞）；全局下标 key 保证跨批次不碰撞；目录跳转目标未取回时挂起、批次加载后自动重试
3、首屏批次返回前显示骨架占位（头像/消息条脉动 + 「正在载入对话…」），替代「空白 → 内容弹出」跳变观感
""",
    "v3.1.108":
"""
内置浏览器扩展管理（Chrome/Edge 兼容 unpacked / CRX，WebView2 LoadExtensionPath）：
1、新增 browser_extension_service（config/browser_extensions.json 注册表，原子写 / 损坏即 seed）：unpacked 目录原地引用、.crx 自动解包到 data/extensions/（16B 头 + zip）；启用开关 + 按 profile 白名单（null = 全部启用项，[] = 全关）；Agent 专属标签（浏览器::Agent-*）恒不加载，保证工具选择器稳定性
2、native_browser 创建宿主时解析「全局启用 ∩ profile 白名单」扩展目录，经 CoreWebView2EnvironmentOptions.LoadExtensionPath 传入（仅新建宿主生效，扩展配置变更需关闭宿主重建；无扩展时走原 CreationProperties 路径零变化）
3、新增 browser.extension.list/add/remove/toggle/assign/reload 六路由 + browser.extension.changed SSE 广播；前端 ExtensionManager 管理面板（设置页浏览器标签内嵌 + 浏览器页 Puzzle 入口下拉）
""",
    "v3.1.107":
"""
live 快照聚合器下沉共享（浮窗实时渲染跨窗口对话）+ Agent 历史分页渲染：
1、useLiveRunBootstrap 从 AppShell 双 useEffect 下沉为共享 hook，AppShell 与 FloatShell 各挂一份（SSE 每窗口一条流、事件广播到所有实例，各自聚合互不影响）；agent.chat.start 携带 user_message，跨窗口/工作流发起（本实例无发送入口）的 run 按需建快照并还原用户提问
2、Agent 对话历史分页渲染：初始只渲染最近 10 条普通消息（摘要块恒置顶），滚到顶部 80px 内加载上一批，useLayoutEffect 恢复滚动锚定；目录跳转目标不在当前批次时延迟定位；新会话/载入会话从最小批次开始
""",
    "v3.1.106":
"""
Agent 会话增量落盘（崩溃收窄）+ 思考块滚轮边界转交：
1、agent_chat_service 轮开始即落盘 user 消息；轮中 _persist_partial 按 2s 节流把 assistant 半成品（incomplete 占位 + work 摘要）写盘（轮边界 / tool_start 强制落盘），进程中途被杀/崩溃最多丢最后一个间隔内增量，不再整轮丢失；轮末完整消息原地替换占位；加载时丢弃「无正文的 incomplete 占位」（崩溃恢复不出现空消息气泡）
2、AgentsPage 思考块 / 历史摘要块内层滚动器（max-height 180px）滚到顶/底边界时把手动滚轮剩余量转交外层对话区，修复思考内容长时滑到底「卡在输出框底部」无法继续往下看
""",
    "v3.1.105":
"""
浮窗内同步主窗口已开浏览器标签 + Agent 专属标签跟随绑定 profile：
1、新增 browser.tabs.list RPC（native_browser.list_tabs 快照 tab_id → 最后已知 URL）；FloatShell 挂载时 syncBrowserTabs → browser store importTabs 补建/回写主窗口已开标签（含 Agent 专属 浏览器::Agent-xxx），修复浮窗内工作区浏览器看不到主窗会话、回退 about:blank 错位
2、Agent 绑定私有 profile 时专属标签会话键追加 ·<profile> 后缀（AgentSidebar / AgentsPage / 工具事件 ensureTab 全链路一致），与 native 宿主 user data folder 隔离对齐
3、Agent 子窗口（?float=1）不再渲染 AgentTabBar 标签栏（专属窗口内切标签 = 再开窗口，纯干扰）
""",
    "v3.1.104":
"""
浏览器 Profile 切换即时生效（登录态真正隔离）+ 档案存储路径可见：
1、ProfileManager 下拉切换 profile 时当前标签随之重建：新增 browser store switchTabProfile（同 menu/name/url 以目标 profile 后缀身份重建并激活，旧标签销毁、原生宿主释放，attach 副作用按新 tab_id 创建指向新 user data folder 的宿主）；已脱离标签跳过重建仅更新记忆
2、BrowserPage activeTab 解析优先取 store 激活态（同 menu/name 多份后缀副本时不再误命中旧宿主），重建期间 1.5s 地址栏回写保护
3、browser.profile.list 新增 dir_abs 字段（档案数据目录绝对路径），ProfileManager 条目下方等宽小字展示（hover 全路径）
""",
    "v3.1.103":
"""
浏览器页 Profile 下拉菜单不被原生浏览器窗口遮挡：
1、NATIVE_BROWSER_OVERLAY_SELECTOR 补入 .browser-page__profile-menu（菜单经 createPortal 挂 body，portal 定位可落在原生 WebView2 视口上方区域），挂起原生窗口时一并隐藏
""",
    "v3.1.102":
"""
Agent 页横幅 UI 精简（列表页 / 详情页）：
1、AgentListPage 子窗口（?float=1）不再渲染「只读子窗口」横幅，统一渲染 AgentTabBar；AgentDetailPage 移除「活跃子窗口」横幅与 detach 让位的「收回主窗口」提示条（closeFloat 入口保留于菜单导航）
2、AgentsPage.css 清理 .agents-float-banner / .agents-gate* / .agents-detached-bar 三组废弃样式（共 -115 行）；isFloatWindow / isDetachedHost 布局门控逻辑不变
""",
    "v3.1.101":
"""
Agent detach 让位模型升级（主窗口保留工作区全铺）：
1、AgentDetailGate 门控占位卡片下沉至 AgentDetailPage 内部（isDetachedHost = 主窗口 && 已 detach）：让位时不渲染设置列/分隔条/对话列（子窗口独占档案编辑与对话，避免双写），工作区全铺并保留原生浏览器，顶部提示条提供「收回主窗口」；子窗口内不受影响仍全量渲染；Gate 回归纯路由包装
""",
    "v3.1.100":
"""
Agent 详情页死代码清理（-1468 行）：
1、AgentDetailPage 中 agents-detail__config 配置面板 JSX 在 v3.1.98 浮动模式改造时被意外复制出一份遗留副本（与对话侧边栏接线的正式副本并存）；移除遗留死代码块（约 1470 行），保留接线的正式副本，行为不变
""",
    "v3.1.99":
"""
Agent 悬浮面板重构为原生 detach 子窗口（替换 v3.1.98 页内浮动面板）：
1、悬浮按钮改走既有 detach 链路：detachToFloat({kind:"agent", target:id}) 弹出原生子窗口（默认 640x480），位置/大小由 detachStore（detached["agent::id"]）记忆；页内 500+ 行浮动面板逻辑（floatMode/floatRect/八向拉伸/几何 clamp）与 256 行配套 CSS 全部移除
2、已 detach 的 Agent 悬浮按钮状态联动（detached 键存在时高亮）
""",
    "v3.1.98":
"""
Agent 页「浮动模式」：设置+对话合成悬浮面板：
1、新增浮动模式开关（Layers 图标，设置区 / 对话区双入口）：开启后工作区铺满底层，设置+对话列合成 absolute 悬浮面板（默认右上停靠，高度撑满），头部行即拖拽把手，八向拉伸（4 边 7px 命中区 + 4 角 12px，光标/高亮跟随）
2、几何 clamp：面板不越出容器（4px 安全边距），宽度随设置列展开/折叠联动（展开=列宽+320，折叠保底 320）；拖拽/调宽中挂起原生 WebView2 防抢占
3、持久化：agents.floatMode / agents.floatRect 存 localStorage（隐私模式 catch 回退默认值），双击把手复位停靠位
""",
    "v3.1.97":
"""
浏览器页 Profile 下拉菜单可见性修复：
1、菜单被 .browser-page__bar 的 overflow:hidden 裁剪导致点击后不可见；改为 createPortal 挂 body + fixed 定位（按按钮视口位置计算，右缘对齐、防出屏），点击外部 / Escape / 窗口缩放时收起
""",
    "v3.1.96":
"""
浏览器多 Profile 体系（独立 cookie/UA/数据目录）+ 知识库查看器 md/html 预览：
1、新增 browser_profile_service：config/browser_profiles.json 档案注册表（shared 默认档 + 用户档，id 校验/原子写/磁盘用量 5s 超时统计）；native_browser 按 profile 切 WebView2 user data folder，cookie 互不串扰；新增 browser.profile.list/create/rename/delete/touch 五路由
2、Agent / 工作流可绑定浏览器档案：agent.save_browser_profile 单字段增量保存；会话键追加 ·<profile_id> 后缀隔离，绑定失效自动降级 shared；AgentsPage 绑定入口 + 浏览器页 ProfileManager 管理面板
3、知识库文件查看器：md 走 chat Markdown 渲染器（marked + sanitize-html）、html 走 iframe sandbox（仅 allow-scripts）预览，md/html 默认预览态可切编辑；dev 桥接固定 48766（.env.development + scripts/dev_bridge.py）
""",
    "v3.1.95":
"""
设置页体验精修（填充式全屏 + LLM 模型卡片白底统一）：
1、FILL_TABS 扩展 tools / update：工具管理与更新检查页在填充模式下撑满全屏（mgmt-table 内部滚动、嵌入记忆面板同步拉伸），消除下方固定留白
2、LLM 模型卡片 / 模型选择器统一白底深字（.model-card、.model-picker 去 CSS 变量改固定配色，卡片内 input/select/textarea 同步白底），嵌入模式下视觉一致
3、记忆面板嵌入模式：.mem-mgr__sec / .mem-mgr__text flex 拉伸、textarea 禁手动 resize 随容器；插件库侧栏「已配置」列表紧凑左对齐
""",
    "v3.1.94":
"""
知识库「追加导入 + 文件写回 + 目录树浏览」与浏览器工具超时分级：
1、知识库追加导入：knowledge.import 重构为 knowledge.import_into（往已存在的本地库追加 文件/文件夹/zip，合并语义、同名覆盖；引用型外部库只读不接受导入），新增 knowledge.save_file 把编辑内容写回知识库内文本文件（仅本地库、防越界）；save_base 对本地副本库保留 local 标记；修正 frozen 态项目根定位（PyInstaller 下取 exe 所在目录）
2、前端知识库面板升级：目录树浏览（扁平文件列表本地组树，文件夹可展开）+ 文件编辑写回
3、浏览器工具超时分级：重操作（browser_open 首屏 / browser_screenshot）固定 300s 上限；轻量探测类（wait/click/input/extract/js/pick）默认 30s、上限 120s，新增 timeout 入参支持模型显式加大
""",
    "v3.1.93":
"""
LLM 测试连接 enabled 字段误读修复与固定端口桥接启动脚本：
1、test_connection 的 override 处理忽略 enabled 字段（全局开关不属于模型字段），修复「测试连接」把全局启用态带进模型配置导致的误判；LLM 设置页同步精简（SettingsModal −95 行冗余状态与样式）
2、新增 scripts/start_bridge_48766.py：固定端口 48766 拉起桥接服务（手动 / 分离方式调试用）
""",
    "v3.1.92":
"""
LLM 配置升级为「供应商实体」模型（vendors 顶层集合 + 下推连接字段）：
1、配置结构升级：新增顶层 vendors 供应商集合（可 0 个模型独立存在），模型条目挂 vendor_id；旧扁平格式自动迁移（只迁移实际使用的模型条目，不再注入默认内置卡片，原内置 deepseek / openai 条目与内置卡片删除保护一并移除）
2、新增 llm.vendor_add / vendor_update / vendor_remove RPC 与 service 层实现：供应商卡片增改删；vendor_update 的连接字段（Base URL / API Key / 服务商 / 协议）同步下推给其下模型；vendor_remove 删卡片保留模型，vendor_id 清空后回落 Base URL 兜底分组；llm.set_enabled 随结构简化移除
3、前端 LLM 设置页按供应商实体出卡（独立供应商卡片 + 未归属模型按归一化 Base URL 兜底分组），供应商字段编辑直接作用于实体卡片
""",
    "v3.1.91":
"""
LLM 模型批量入库与 Agent 自动执行模式；发布构建种子文件入库：
1、批量添加 LLM 模型：新增 llm.batch_add RPC 与 add_models_batch（多条目原子写一次落盘）；「选择模型」弹框勾选多个上游模型批量入库，继承分组共享的 Base URL / API Key / 服务商 / 协议；模型列表按服务商（provider + Base URL 主机）分组建模
2、Agent 对话自动执行模式：切换到自动执行首次确认（说明免审批语义），确认后 localStorage 记住标记不再提示；历史弹层 / 富输入框细节修正
3、新增 packaging/windows/config-seed/（config.json 默认导航结构 + update.json 更新源仓库）作为发布构建种子文件，CI 环境无需本地 config/ 也能产出安装包
""",
    "v3.1.90":
"""
Agent 详情页「迁移模型」排他门控（AgentDetailGate）与对话目录（大纲）：
1、新增 AgentDetailGate：该 Agent 已拖出为原生子窗口时，主窗口详情页渲染「已脱离」占位而非完整页，避免双实例双写档案与对话（档案编辑 / 对话在子窗口正常生效，点占位可回主窗定位）；按 id 加 key 的详情页路由改走该门控
2、左侧对话目录（大纲）：每条用户提问一个刻度，悬停展开摘要浮层、点击跳转定位；随滚动 rAF 节流更新当前激活项，悬停延迟关闭
3、liveRun 快照新增 attachment_paths：流式期间附件图片据此渲染缩略图（与落盘历史 attach_paths 语义一致）
""",
    "v3.1.89":
"""
Agent 档案默认预算放宽（max_steps 20→50 / timeout 60s→600s）与内置工具清单注册表化：
1、新建 Agent 档案默认 max_steps 20→50、默认 timeout 60s→600s（旧档案已存值不受影响；前端 normalizeDoc / rpcTimeoutMs 兜底同步为 50 / 600，档案内仍可单独调小）
2、node_schema 内置工具清单注册表化：_BUILTIN_DEFAULT_TOOLS（读取/查询与通用执行 5 件默认勾选）与 _BUILTIN_OPTIONAL_TOOLS（save_memory 走 auto_memory 自动沉淀且手动审批下逐次弹窗、pick_file 为交互型工具，均有意默认不勾）拆分命名，与 agent_service._BUILTIN_TOOLS 注册表对账单测——新增工具漏登记即测试红
""",
    "v3.1.88":
"""
跨窗口跳转 window.navigate 与 Agent 子窗口体验完善（只读横幅 / AI 结果内联预览）：
1、新增 window.navigate RPC（子窗口「主窗口打开」入口）：后端把主窗提回前台（SW_RESTORE + SetForegroundWindow，最小化 / 驻留托盘态也能找回）并广播 SSE 事件，主窗前端订阅后走 confirmLeaveWorkflow 守卫导航到目标路由（主窗正在编辑工作流画布时先确认）；仅接受 / 开头应用内路由
2、Agent 列表 / 详情页在原生子窗口（?float=1）下不渲染 AgentTabBar（主窗口多 Agent 切换件），改挂「只读子窗口」横幅 + 「主窗口打开」按钮（定位主窗并打开当前 / 该 Agent 页）
3、子窗口内 AI 优化 / 生成描述与系统提示词不再禁用：结果仅内联预览（标注「仅预览，未保存」），支持一键复制，写回档案须回主窗口手动应用；AgentsPage.css 新增横幅与预览区样式
""",
    "v3.1.87":
"""
Agent 详情页输入区附件 / 选文件残留修复（转移点前移）：
1、附件（sentAttachments）与选文件（sentFiles）的清空时点从「任务完成后」前移到「点击发送时」：内容已先行捕获进用户气泡，发送后立即清空输入区，避免执行期内 chip 残留诱导重复发送（上一轮 c1eb757 的 SettingsModal 浮动窗口适配亦随本版进入发行版）
""",
    "v3.1.86":
"""
Agent 内置工具 pick_file（原生文件选择 + 按类型内容分流）与浮动窗口最小化：
1、新增 pick_file 工具：弹原生「打开文件」对话框由用户亲选本地文件（不受工作区围栏限制，用户亲选视为可信输入；支持 title / filter 类型过滤 / initial_dir 定位，仅接受绝对目录否则回退工作区）；Agent 页工具标签 / 审批摘要 / 内置工具清单同步补充
2、选中的文件按扩展名分流：图片类在视觉模型下以压缩图像回传（直接可看）、文本类读内容（超 64KB 截断）、未知类型魔数嗅探（前 4KB 含 NUL 判二进制只回路径）；用户取消返回 selected=false 引导重新选择
3、dialog_service.pick_file 新增 filter 参数（「显示名|模式」单段，FILEOPENFILENAME 双重 NUL 结尾用带长度 unicode_buffer 保证）
4、新增 float.minimize RPC：浮动窗口最小化到任务栏（区别于 close，_FLOATS 记录与主窗口脱离占位保持不变，点占位标签照常收回销毁）；加入无锁命令集；前端 FloatShell 标题栏新增 – 按钮，附新单测
""",
    "v3.1.85":
"""
Agent 侧栏工作区文件预览增强（应用内图片预览 + Markdown 双视图）：
1、新增 workspace.image RPC 与 read_workspace_image：按扩展名白名单（png/jpg/jpeg/gif/webp/bmp，svg 走文本通道不放行）整文件读取图片返回 base64 + MIME；路径围栏与 workspace.read 同源（root 内 + 符号链接归一）；默认 4MB、上限 8MB，超限抛 WORKSPACE_TOO_LARGE 由前端回退「用系统程序打开」
2、Agent 侧栏预览区支持图片在应用内查看（object-fit contain 小图居中、大图滚动兜底，不拉伸变形）；其余图片类型与超限文件仍走系统打开
3、Markdown 文件预览支持「渲染 / 源文」双视图切换（渲染视图复用 .chat-md 元素样式，侧栏按 12px 密度收紧）；markdown 加入可预览扩展名白名单
4、预览区分割线拖拽时禁用滚动锚定（overflow-anchor: none），修复拖动时列表内容跳动
5、附新单测（图片白名单 / 超限 / 路径围栏 / 非文件）与 FloatingWindow.css 小样式修正
""",
    "v3.1.84":
"""
浏览器 Agent 感知-行动闭环（选择器诊断 / 坐标点击 / iframe 提取 / 截图视觉回传 / 元素选取）：
1、browser_wait 超时报错附带页面诊断（加载状态 / iframe 数 / 按关键类名宽松匹配的 top-3 候选节点（标签・类名 / 尺寸 / 是否视口内）/「已找到但不可见」单独定性）——模型不需要截图也能"看见"选择器为什么没命中，据此换策略
2、browser_click 支持 x/y 视口坐标点击（CDP 真实鼠标事件，绕过可能不可靠的选择器）；browser_extract 返回值新增包围盒 rect（视口 CSS 像素，可直接作为 browser_click 的 x/y），并支持 in_iframes=true 在同源 iframe 内回退查找（跨源自动跳过）
3、新增 browser_pick 工具：枚举当前视口内可点击元素（编号 + 文本/alt/类名 + 中心坐标 x/y），query 关键词过滤——选择器写不出来（动态列表、hash 类名）时按编号定位、按坐标点击；Agent 设置页 / 子 Agent 管理器工具选择器同步收录
4、截图视觉回传：模型条目勾选 vision 的全局 Agent 对话中，browser_screenshot 结果附带压缩图像（宽 ≤1024、JPEG 质量逐级降档、≤256KB）进 tool observation，让模型真正"看见"页面状态（登录墙 / 未渲染 / 对话框）；非视觉模型保持纯路径语义；图像压缩失败自动回退不影响截图本身
5、附新单测（选择器诊断段 / 坐标点击 / iframe 提取 / 元素选取 / 截图压缩 / 视觉门控）与 JS 片段语法校验
""",
    "v3.1.83":
"""
v3.1.82 补充改动随版（browser_wait 默认 10s 快探测语义首次进入发行版）：
1、v3.1.82 发行版构建之后追加的 browser_wait 默认等待时长 10s（快探测）改动在本版首次包含进安装包 / 便携包；默认 / 上限 120s 与钳位逻辑不变
2、版本号与更新记录同步（本版本无其它功能变更）
""",
    "v3.1.82":
"""
browser_wait 工具支持模型指定等待时长（默认 10s / 上限 120s，快速失败引导换策略）：
1、工具 schema 新增可选 timeout 参数（默认 10s，上限 120s，超上限按 120 计；非法值回落默认），再按 Agent 剩余预算钳位；替代原先一律钳到 300s 的写法——默认取短值做「探测」：选择器失配 / 登录墙等高频故障 10s 内即失败，避免空转烧掉 Agent 剩余预算
2、工具描述与 ELEMENT_TIMEOUT 报错文案增强：失败后提示勿原样重试，先 browser_screenshot 观察页面实际状态（登录墙 / 加载中 / 列表未渲染），再更换选择器、调整 timeout（慢加载页面显式加大到 30~120）或调整操作路径；返回体附带实际生效的 timeout
3、附新单测覆盖默认 / 显式 / 超上限 / 非法值 / 剩余预算钳位五种分支
""",
    "v3.1.81":
"""
原生浏览器控件与全局浮层的挂起/恢复统一（新增 useNativeBrowserSuspend hook）：
1、浮层统一监视：MutationObserver 按 mask 类名检测「工作台设置 / 确认框 / 提示词弹层 / 选择器」等任意 HTML 遮罩——出现即 browser.hide 隐藏原生控件、消失即恢复（主窗口 activate / Agent 侧栏 attach）；替代原先逐弹窗枚举 store 状态的写法（新增浮层只要复用 mask 类名即自动生效，不再漏挂）
2、挂起期停止矩形推送：浮层挂起期间 ResizeObserver / set_rect 推送一律跳过（主窗口宿主受 _SUSPENDED 约束，浮窗宿主不受影响），reattach_to_main 收回时清掉过期挂起标志，避免后续 set_rect 持续空转
3、浏览器页标签切换、Agent 侧栏浏览器标签联动挂起态；Markdown.css / AgentsPage.css 小样式修正
""",
    "v3.1.80":
"""
Agent 对话报错轮落盘（报错/超时的聊天记录不再切换菜单后丢失）：
1、非取消类异常（超时 / 模型失败等）改为先走统一会话落盘路径保存本轮（用户消息 + 已流出正文 + 错误标记），再按原语义冒泡错误码；不进入记忆沉淀与 done 事件；报错轮收尾与取消轮对齐（已流出的正文保留，避免丢已生成的部分回复）；附新单测 test_chat_error_persists_round
""",
    "v3.1.79":
"""
Agent 默认超时下调（300s → 60s，档案内仍可按 Agent 自行调大）：
1、Agent 默认总超时 300s → 60s（对话 / 档案默认 / run_agent 总预算 / 工作流 agent 节点四处一致）；桥接层 3600s 兜底与前端等待预算机制不变，长任务仍可在 Agent 档案里调大 timeout
2、前端 normalizeDoc 缺省与 rpcTimeoutMs 兜底同步为 60s
""",
    "v3.1.78":
"""
Agent 聊天错误条清理与去重：
1、切换会话（sessionId 变化）时清除旧会话残留的错误条，避免跨会话误显；运行结束后一并清掉 chatError
2、工作流运行卡片自带错误展示时，不再重复渲染全局错误条（同一错误两处显示）
""",
    "v3.1.77":
"""
Agent 详情页切换串态修复（发送/停止/审批状态不再串到另一个 Agent）：
1、Agent 详情路由改为按 id 加 key（AgentDetailRoute）：切换 Agent 时重建页面组件，sending / 停止态 / 审批卡片 / 输入草稿等页面级状态随旧 Agent 一并销毁
2、运行快照对不上时（当前 Agent 无进行中任务）主动清掉残留的 sending / stopping / approvals，不再误显示「正在调用工具并生成回复…」
""",
    "v3.1.76":
"""
Agent 对话超时/中止全链路修复 + 截图归档隔离（+72 行新单测）：
1、桥接层（server.py）：agent.chat / workflow.agent.chat 兜底超时单独放宽到 3600s（原来 600s 会先于前端预算切掉进行中的对话）；超时改为 COMMAND_TIMEOUT 可读错误码，并通过新增的 set_timeout_hook 机制通知业务侧真正中止后台任务（agent_chat_service.cancel / workflow_agent_service.cancel，避免界面已结束、后台仍在操作浏览器）；修复 Python 3.10 下 concurrent.futures.TimeoutError 漏捕导致的空消息 INTERNAL（同时记 warning traceback，空异常回类名兜底）
2、browser_screenshot 归档隔离：全局 Agent 聊天截图改按 agent_id + request_id 存 data/agents/screenshots/（不再塞进工作流截图树），工作流路径优先、无身份兜底 unknown；删除 Agent 时一并清理其截图目录
3、前端：Agent 对话「停止」请求发出后发送按钮进入 is-stopping 态（转圈 + 半透明）；Skill 库导航项悬停显示名称与分类/来源
""",
    "v3.1.75":
"""
首页「加入首页」引用卡片排序误报修复 + 富输入框多行粘贴行序颠倒修复：
1、菜单工具排序（reorder_tools）：「首页」网格合并了其它导航「加入首页」的引用工具，前端拖拽发送整格顺序时误报「排序列表与当前工具集合不一致」——现按本导航自身工具过滤（他导航名字视为合法 pin 引用跳过，未知幽灵名仍报错，纯 pin 首页可保存）；画布引用卡片只读不可拖（.tool-btn--pin-ref + 提示去原导航排序），附 24 行新单测
2、富输入框 insertPlainText 改为 DocumentFragment 一次性插入：修复多行文本逐行 insertNode 被顶到 range 起点导致的行序整体颠倒
""",
    "v3.1.74":
"""
Agent 输入框输入法预编辑文本与占位符重叠修复：
1、RichComposer 新增 isComposing 渲染态：中文输入法组合输入（拼音预编辑）期间隐藏占位提示，避免占位文字与输入区预编辑文本叠在一起；组合结束自动恢复
""",
    "v3.1.73":
"""
知识库本地副本：新建 + 导入（基于 3.1.66，版本号跳过已回滚的 68–72 发行记录）：
1、新建空知识库：管理弹窗「新建知识库」在 data/knowledge 下建本地副本目录并登记条目（knowledge.create RPC + create_base，重名自动加序号；后续往目录放文本即可检索；删除带 purge 同清副本）；附 34 行新单测
2、本地副本导入简化为「文本文件 / 文件夹」两种（knowledge.import RPC + import_base：仅复制可检索文本，源文件可删；导入名称默认取目录/文件名；zip 导入与名称输入框移除）；store 新增 create / importFrom 两个动作
3、内置工具超时抬升：run_command / http_request 默认与上限 30/60s → 300s（慢 API / 长命令不再中途掐断）
""",
    "v3.1.66":
"""
已挂载技能的安装目录纳入 Agent 内置工具可访问范围：
1、修复「技能已挂载但 Agent 只知道 zip 源路径、找不到技能安装目录导致无法运行技能脚本/写 .env」：run_agent 收集已挂载技能的安装目录（skill_service 新增 skill_path）作为额外根路径，read_file / write_file / list_files / run_command（cwd）的越界校验放行工作区 + 技能目录
2、系统提示词「已启用技能」块每条技能下方给出安装目录绝对路径，并说明可直接读写/执行其中脚本资源（相对路径以技能目录为基准）；skill_load 返回值新增 dir 字段
3、内置 4 个文件/命令工具的 description 同步更新（范围从「仅工作区」改为「工作区或已启用技能目录」）
""",
    "v3.1.65":
"""
Agent 对话消息里的技能引用渲染为胶囊：
1、Markdown 组件新增 skillChips 开关：把正文里的「【技能：名称】」标记渲染为与输入框一致的内联胶囊（图标 + 名称；用户蓝底气泡自动改半透明白保持对比度）；替换发生在 marked 解析前并先做 HTML 转义（经 sanitize 白名单放行），代码块与行内代码内的标记不替换
2、Agent 对话 4 处消息渲染位（用户气泡 / 助手正文 / 流式块 / 过程块）启用 skillChips——历史消息与流式输出中的技能引用统一以胶囊呈现，不再显示原始方括号文本
""",
    "v3.1.64":
"""
Agent 对话前端等待上限自适应 + 超时僵尸任务中止：
1、agent.chat 前端等待上限由固定 600 秒改为动态覆盖后端最坏耗时（Agent 总超时 + 审批等待 600s + 收尾余量，最低 600s）——此前后端慢任务时客户端先放弃，误报「cmd agent.chat timeout」且后台任务仍在跑
2、等待超时时前端主动发 agent.chat.cancel 中止本轮后台线程，提示「已请求中止本轮任务」，消除界面已结束、后台仍在跑的僵尸任务
""",
    "v3.1.63":
"""
AI 优化技能胶囊所见即所得还原 + 发送消息去重：
1、提示词 AI 优化回填后技能标记「【技能：名称】」自动还原为可点击胶囊（RichComposer 新增 setRichText + resolveSkill：已挂载技能映射回 id 重建胶囊，未挂载/已删除/改名的标记保留为纯文本避免静默丢内容）；优化器系统提示词新增约束——任务提示词里的技能标记必须原样保留，不改写、翻译、拆分或移动；回填同时恢复待发送技能集合
2、修复发送消息出现两条相同气泡：useLiveRun.start 同步通知的 applyRun 已按同一 id 插入用户气泡与占位助手消息，发送路径改按 id 去重后再追加
""",
    "v3.1.62":
"""
Agent 输入框升级为富文本编辑（技能胶囊）+ 换行/输入法修正：
1、新增 RichComposer 富文本输入组件替代原 textarea：「/ 选技能」结果以可点击的技能胶囊嵌入输入框（序列化仍为「【技能：名称】」，随消息进入对话；发送时按胶囊集合走请求级 skills 通道）；粘贴图片、附件校验链路不变；AI 优化回填时同步清空待发送技能
2、换行与输入法修正：Enter 在输入法组合态（isComposing）不再误触发发送；Shift + Enter 插入换行
3、技能候选列表改按已嵌入胶囊集合（pickedSkillIds）过滤，避免重复插入
""",
    "v3.1.61":
"""
Agent 技能引用内嵌化 + Agent 浏览器标签后台化（修复浮窗白屏与激活态抢占）：
1、Agent 对话「/ 技能」菜单改为原地插入「【技能：名称】」标记嵌入输入文本（替代旧的选中集 + 芯片条）：发送时解析标记映射回技能 id 走请求级 skills 通道（后端并入挂载集仅本轮生效），同一技能多次引用自动去重；候选列表按输入中已嵌入的标记过滤，避免重复插入
2、浏览器 store 新增 ensureTab（后台确保标签存在，不改变全局激活标签）：Agent 专属标签的创建/URL 同步全部改走 ensureTab，用户返回「浏览器」时仍停留在自己原本正在看的页面
3、修复浮窗白屏回归：侧边栏「浏览器」子页签不再回退到全局激活标签（此前会把用户正拖出为子窗口的页面 reparent 回主窗口）；专属标签已拖出为子窗口时侧边栏显示「该标签已在子窗口中打开」占位，不重复 attach
""",
    "v3.1.60":
"""
提示词优化截断修复 + Agent 侧边栏专属浏览器标签 + 浮动子窗口拉伸热区修正：
1、修复提示词优化 max_tokens 估算：非描述类优化改为按「原文 + 上下文」长度 ×1.5 + 512 估算并抬升下限至 2048（封顶 4096）——优化器依据上下文扩写时，短原文也可能产出上千字，旧算法落到 512 下限导致输出被截断
2、Agent 详情页「浏览器」子页签只显示该 Agent 专属标签（键 浏览器::Agent-<agentId 前 8 位>，与后端 native 会话键一致）：切入页签时自动激活/创建该标签，不再跟随全局激活标签（用户在内置浏览器正看的页面不会被带进侧边栏）
3、浮动子窗口浏览器修正：原生控件（独立子窗体，z 序高于 SPA DOM）向内收缩 10px（让出左/右/下边缘的 .float-edge 拉伸手柄热区），修复浏览器浮动子窗口无法从这三侧拉伸的问题
""",
    "v3.1.59":
"""
MCP 连接测试支持按未保存表单配置直测 + Agent 页 MCP 工具管理优化：
1、MCP 管理器「测试」按钮改为按当前表单配置直测（新增 mcp.test RPC：按表单参数临时测试不落盘；test_config 对 HTTP 401/403 追加鉴权失败提示，修复填了 Authorization 仍误判 401 的问题）；保存与测试共用 draftToServer 构造服务配置，避免两处漂移
2、Agent 页 MCP 工具列表默认折叠可展开；新增服务级「移除该服务全部工具」按钮（清理 mcp:sid:* 残留 token）；发送互斥锁防 Enter 双击 / 输入法组合态重复发送
3、附 mcp_client 新增 23 行单测
""",
    "v3.1.58":
"""
MCP 本地页无配置时引导去社区市场：
1、MCP 管理「本地」页签在无服务时始终展示表单区（此前未选中的本地页整块不渲染）；空态文案按是否已有服务区分——无任何 MCP 配置时提示「请在社区市场中安装」，有服务未选中时提示选择或新增
""",
    "v3.1.57":
"""
MCP 管理新增「社区市场」：
1、MCP 管理弹窗新增市场 Tab：代理 mcpmarket.cn 公开 API（分类精选/最火/托管/新上、搜索、详情），后端统一出口 + 300 秒缓存；「托管」类条目一键添加为 http 服务（经安全闸后直接写入 config/mcp_servers.json，无需本机 Node/uvx），来源信息记在服务 description 尾部（[mcpmarket: 条目ID]）便于溯源；市场为第三方私有接口，任一环节失败只降级为市场卡片报错，不影响本地 MCP 与 Agent
2、新增 5 个 mcp.market.* RPC（categories / list / search / item / add）+ mcp.changed 广播；强制 TLS 1.2 兼容老环境；附市场模块单测
""",
    "v3.1.56":
"""
设置新增「命令搜索路径」（自定义 PATH 目录）+ 对话滚动跟随修正：
1、工作台设置新增「命令搜索路径」卡片：可添加/删除/保存自定义命令目录列表（存 config/settings.json 的 command_env_paths，字符串列表校验、去首尾空白）；MCP stdio 启动命令与 Agent 内置 run_command 查找可执行文件时，这些目录会追加到 PATH 优先搜索（查找顺序：进程 PATH → 用户配置路径 → 注册表新鲜 PATH + 常见安装位置），解决打包 exe 后 PATH 缺失 node / python 等工具的问题
2、Agent 对话区滚动跟随修正：内容收缩（如思考块折叠）导致的 scrollTop 被浏览器 clamp 不再误判为用户上滚而取消贴底跟随，仅真正上滚才显示「跳到底部」；跳转按钮去掉「最新」文字
3、附 settings_service 新键 14 行单测
""",
    "v3.1.55":
"""
MCP stdio 命令解析 PATH 兜底 + 启动失败提示优化：
1、修复应用启动早于 Node.js 安装 / PATH 更新后，stdio MCP 服务（npx 等）因进程环境 PATH 过期而误判「命令不存在」：找不到时用 Windows 注册表（机器 + 用户 PATH）+ 常见安装位置（Program Files\\nodejs、%LOCALAPPDATA%\\Programs\\npm、%APPDATA%\\npm 等）现读现拼再查一次
2、stdio 服务启动失败报 WinError 2 / ENOENT 时，错误信息追加提示「请安装 Node.js（含 npx）或改用命令的绝对路径」；附 2 组新单测；config/mcp_servers.json 加入 .gitignore（内含服务 env 明文凭证，严禁随仓库分发）
""",
    "v3.1.54":
"""
MCP 管理支持 JSON 导入 / 导出（兼容 Claude Desktop 的 mcpServers 格式）：
1、MCP 管理弹窗新增「粘贴 JSON 配置」区：支持 mcpServers 整体配置（{"mcpServers": {"名称": {command/args/env} 或 {url/headers}}}）与单服务配置；自动识别 stdio / http 传输并填入表单（args/env/headers 列表转行编辑），多服务时取第一个并提示逐个粘贴
2、新增「复制当前 JSON」：把当前表单导出为 mcpServers 风格 JSON 到剪贴板，便于粘贴到 Claude Desktop 等外部工具
""",
    "v3.1.53":
"""
修复模型「支持图片输入」勾选不即时生效 + 模型配置表单美化：
1、模型配置 5 个 RPC（llm.add / llm.update / llm.remove / llm.activate / llm.set_enabled）成功后广播 llm.changed 事件；Agent 详情页模型下拉订阅该事件重新拉取 llm.list——此前页面视觉（vision）门禁只取首次加载的模型列表，勾选支持图片输入或切换激活模型后必须重进页面才生效
2、模型编辑表单美化：「支持图片输入」改为 上标签 / 下勾选 结构（说明另起一行，与其他字段一致）；下拉选中值过长省略号截断不换行；API 协议选项文案精简（OpenAI 兼容 / OpenAI Responses）
""",
    "v3.1.52":
"""
Agent 对话「停止」与图片附件（视觉模型）：
1、全局 Agent 与画布 Agent 对话均可中途停止：agent.chat.cancel / workflow.agent.cancel 置位取消事件，run_agent 轮间与工具执行中轮询退出、模型流式逐行检查（LLM_CANCELLED）；已输出正文以「（已停止）」落盘收尾并广播 agent.chat.cancelled / workflow.agent.cancelled；等待审批中停止时同步拒绝该审批，不再卡到超时；前端发送按钮运行中切换为「停止」，未完成的工具行标记「已停止」
2、模型条目新增「支持图片输入」（vision）选项（设置→AI 模型设置）：Agent 对话附加图片时按 请求级模型 > 档案覆盖 > 全局默认 判断视觉能力，未勾选拒收图片，后端再校验一次（AGENT_CHAT_MODEL_NO_VISION）；支持纯图片消息（可不带文字），历史消息图片附件显示缩略图，剪贴板图片可直接粘贴（通用名自动补时间戳文件名）
3、Agent 对话区「跳到底部」：非底部状态显示悬浮按钮，平滑滚回并恢复流式贴底跟随
4、附 agent_chat / workflow_agent 新增 112 + 51 行单测
""",
    "v3.1.51":
"""
Agent 长期记忆 + 对话历史压缩 + 会话命名与用量统计：
1、新增全局 Agent 两级文本记忆（memory_service，config/agent_memory.json 原子写，空种子随包分发）：全局共享 + 单 Agent 专属，compose_block 注入系统提示词（每级超 8000 字截断）；写路径有三——设置「Agent 记忆」页签编辑（memory.get/save RPC + memory.changed 事件）、Agent 调 builtin:save_memory 工具整体覆盖（手动模式走审批、只读模式停用）、轮末自动沉淀（auto_extract，档案 auto_memory 开关缺省开，模型判定无价值静默跳过）；删除 Agent 时连带清理其专属记忆
2、新增对话历史压缩（history_service）：会话历史总字符超 12000 且条数够多时，保留最近 8 条原文，更早消息连同旧摘要交主模型单轮压成新摘要（≤4000 字）注入「# 早期对话摘要」段；压缩失败回退普通截断，绝不影响主对话；前端可收到 history_compressed 事件
3、会话命名：历史弹窗支持手动改名（≤48 字，agent.session.rename）与 AI 自动命名（agent.session.autoname，跟随该 Agent 对话模型，失败回退首条消息截断），列表展示命名优先
4、Agent 用量统计：agent.usage.stats 聚合全部会话的 token 用量（prompt/completion/total、轮次、会话数），Agent 详情页新增用量弹窗（AgentUsagePopover）
5、附 2 个新测试文件（test_history_service / test_memory_service）+ agent_chat 单测 +278 行
""",
    "v3.1.50":
"""
Agent 详情页 Skill / 知识库挂载列表可视化：
1、Agent 详情页新增已挂载 Skill 与知识库的可视化列表（名称/描述或路径 + 移除按钮，空态提示），引用已失效的 Skill / 知识库以「已失效」红色标记并提示重新挂载或移除
2、知识库挂载计数只统计正式的知识库条目，旧版本地知识源路径（legacy knowledge 字段）不再计入，并在提示区说明其不参与检索、可在后端档案中清理
""",
    "v3.1.49":
"""
知识库管理新增"内容浏览"，知识库条目保存幂等，选择器浮层重构为共享 Hook：
1、知识库管理弹窗新增内容浏览 Tab：knowledge.files 列库内文本文件、knowledge.read_file 读单文件全文（路径越界/非文本/超 1MB 拒绝，超 100K 字符截断）；附默认配置 config/knowledge_bases.json 与 54 行新单测
2、知识库条目 upsert 幂等：同名已存在时复用旧条目，重复保存不再产生多条同名记录
3、Agent 知识/Skill 选择器浮层逻辑抽取为 useAnchoredPicker 共享 Hook，两选择器各减 37 行重复代码
""",
    "v3.1.48":
"""
更新检查：修复"暂不支持程序内自动安装"误报，减少 Gitee API 二次调用：
1、check_update 响应直接携带 installer_asset（可自动安装的 win-setup.exe），前端不再二次调 update.pick_asset 重打 API——此前一次"检查更新"对 Gitee 无 token API 打两次，限流时取资产失败
2、前端提示文案区分两种情况：Windows 平台但 Release 没有安装包 → "该 Release 未提供可自动安装的安装包，请手动下载"；仅非 Windows 平台才提示"暂不支持程序内自动安装"；附 2 组新单测
""",
    "v3.1.47":
"""
画布节点失败态去重与 Agent 技能菜单收敛：
1、节点运行面板：节点失败但已带输出（stdout/stderr 等）时不再重复渲染红色错误框（错误信息已包含在输出中），仅"出错且无输出"时保留红框兜底
2、Agent 详情页"/"技能菜单只展示该 Agent 已挂载的 Skill（与上方 Skill 区勾选保持一致，避免未挂载技能被请求级临时引用）；未挂载时菜单空态提示"请到上方 Skill 区添加"；请求级 skills 通道保留，与后端挂载集合并去重后语义不变
""",
    "v3.1.46":
"""
工作流画布 Agent 对话实时流式；桥接默认端口改为 48765：
1、画布 Agent 对话过程实时可见：agent_chat 改走流式补全（chat_completion_stream），执行进度（round_start/正文增量/思考增量/工具调用开始与结束）经 event_sink 转发为 workflow.agent.* 事件（带 request_id/workflow_id），前端 AgentChatPanel / Agent 详情页实时渲染执行时间线；工具参数与结果做 JSON 摘要截断（避免整份画布进 SSE 帧）
2、桥接默认端口 8765 → 48765（探测 48765..48770）：五端口段避开常见 8xxx 服务段，降低与本机/局域网程序冲突概率；dev 桥接地址、文档与冒烟测试同步更新
3、画布 UI 偏好抽取独立模块（features/workflow/uiPrefs.ts）：工具栏位置、缩略图、网格吸附、节点详情框与 Agent 面板宽度的 localStorage 存取与钳制统一收口
""",
    "v3.1.45":
"""
应用级对话快照支持工作流驱动的 Agent 运行：
1、快照增加 source（page 页面内发起 / workflow 工作流节点驱动）与 session_id 字段；AppShell 订阅新增 agent.chat.start 事件
2、工作流驱动的运行没有页面发送入口：收到 wf- 前缀事件时按需建快照，跨路由/卸载持续聚合（如工作流 Agent 节点运行）；同一 Agent 重新发起工作流运行时丢弃旧 wf- 快照，不累积
3、byAgent 只返回页面内发起的运行；新增 wfByAgent 查工作流驱动的最新快照；agent_end 步骤事件置位"运行结束"状态；Agent 详情页区分两类来源的接回与渲染
""",
    "v3.1.44":
"""
工作流新增"异常分支"节点（error）与失败恢复语义：
1、异常分支节点：与 IF 选择器同构——直接上游有失败节点则走 error 出口（捕获失败信息随输出传给下游兜底链路），无失败走 ok 出口，节点自身恒为成功
2、恢复语义：含异常分支节点的工作流中节点失败不再硬停（fail-fast 仅保留给无异常分支的工作流）；若所有失败节点都被 error 出口捕获，run 视为成功并标记 recovered
3、命令节点失败/超时时携带结构化输出（stdout/stderr/exit_code）随 run 记录落盘，前端失败态可展示；WorkflowError 增加可选 output 字段
4、边门控放宽：异常分支节点的上游允许"已结束（success/failed）"推进流程；选择器/异常分支按命中分支门控下游（if 默认 true，error 默认 ok）；附新单测
""",
    "v3.1.43":
"""
工作流定时运行弹窗新增运行日志，「立即运行」过程可见：
1、定时运行弹窗新增"运行日志"区（内存态，上限 200 条）：记录"定时触发"与"立即运行"两类运行，实时订阅 workflow.node.updated / workflow.run.finished 事件，展示节点终态（✔/✘）统计、运行状态与错误信息；打开弹窗时拉取后端最近一次运行快照兜底
2、后端新增 workflow.run_now 内置命令：「立即运行」与定时触发走同一事件广播通道，前端日志弹窗可订阅到完整运行过程（原 workflow.schedule.run_now 保留兼容）
""",
    "v3.1.42":
"""
资源管理面板抽取共享，设置弹窗新增四个资源标签页：
1、把知识库 / Skill 库 / MCP 服务器 / 子 Agent 四个管理面板（含相关选择器与默认值弹窗）从 WorkflowPage 抽取到共享模块（web/src/features/workflow/managers.tsx），WorkflowPage 瘦身约 4800 行，工作流页与 Agent 页复用同一套面板；面板支持 embedded 模式（页内嵌入、自带滚动）
2、设置弹窗新增「Skill 库」「MCP 服务器」「知识库」「子 Agent」四个标签页：直接嵌入管理面板（不带遮罩），资源管理可在设置中集中完成
""",
    "v3.1.41":
"""
白屏兜底：渲染错误不再导致整应用挂掉：
1、新增 ErrorBoundary 组件（web/src/components/ErrorBoundary.tsx）：接住子树未捕获渲染错误（含 React.lazy chunk 加载失败）；配 retryableLazy——chunk 失败后重建 lazy 重新 import，可局部重试而无需整页刷新
2、main.tsx 全局兜底：整棵应用因渲染错误被卸载时展示全屏兜底页（"页面出错了" + 重新加载按钮），不再白屏；AppShell / FloatShell 的懒加载组件改用 retryableLazy 包裹
3、桥接静态服务器：缺失的带扩展名资源（懒加载 chunk 等）直接返回 404，仅无扩展名的 SPA 前端路由才回落 index.html——避免 import() 拿到 text/html 解析失败白屏；附新单测
""",
    "v3.1.40":
"""
工作流 / Agent 标签可拖出为原生子浮动窗口；提示词优化新增"Agent 职责说明"类型：
1、新增可拖拽标签组件（features/floating/DetachableTab）：工作流 / Agent 顶部标签按住拖出标签栏松手即创建原生子浮动窗口，点击仍是切换标签；已脱离的标签显示虚线 +「已脱离」
2、浮动窗口后端支持 kind=workflow|agent 与 target 参数（float_service）：子窗口 URL 直接落到 /workflows/{id}、/agents/{id} 路由，FloatShell 用嵌套路由复用主应用页面（懒加载，Agent 子窗口只读）；原生子窗口不可用时这两类标签不再回退 HTML 浮层
3、工作流单实例编辑保持：把当前工作流标签拖出后主窗口离开该编辑页（有未保存修改则保留并提示）
4、提示词优化新增 agent_description（Agent 职责说明）类型：优化成不超过 200 字的平实中文职责简述，附 3 组新单测
""",
    "v3.1.39":
"""
应用级对话快照：Agent 页切走后流式过程不再丢失：
1、新增应用级快照模块（features/agent/liveRun，zustand）：AppShell 常驻订阅 agent.chat.*（delta/reasoning/step/approval_request/approval_resolved/error/done），把正文、思考与工具时间线、审批状态持续聚合进快照；Agent 页卸载期间事件不丢失
2、回到 Agent 详情页时直接读快照还原"离开期间流过"的完整内容（历史 + 实时消息一起渲染），并订阅后续变化；任务结束时后端已落盘，重载正式会话后清除快照
3、发起对话时同时在快照中开一条运行；页面仍在时结束即移除快照，已离开则保留供下次接回；工具 browser_open 在离开期间也会同步工作区浏览器面板
""",
    "v3.1.38":
"""
完善"进行中对话接回"的消息覆盖与占位逻辑：
1、Agent 详情页载入历史会话时，若该 Agent 有进行中对话（应用级 in-flight）则跳过覆盖，保留"接回"的实时消息；运行结束（done）时 in-flight 已清除，再次载入含本轮的完整会话
2、接回重新订阅时新增 agent.chat.step 事件处理：工具调用/轮次阶段（无正文增量）也确保流式占位消息存在
3、agent.chat.delta 增量处理改为"缺失则新建、存在则追加"，兜底 loadAgent 跳过覆盖后占位消息丢失的场景
""",
    "v3.1.37":
"""
Agent 进行中的对话离开页面后可接回：
1、新增应用级 in-flight 跟踪（features/agent/liveAgentRun，zustand 模块级 store，跨路由/组件卸载存活）：Agent 详情页发起对话时登记 request_id，任务结束（成功/异常）即清除
2、从其他菜单返回 Agent 详情页时自动接回进行中的对话：按登记的 request_id 重新订阅 agent.chat.*（SSE 应用级单例，切走期间仍在发事件），重建流式占位消息；done 时重载完整会话，error 时标记失败
3、AppShell 跨路由常驻兜底：订阅 agent.chat.done / agent.chat.error，任务在页面卸载期间结束时清除 in-flight 标记，避免"已结束"被误判为"仍在运行"而错误接回
""",
    "v3.1.36":
"""
工作流驱动 Agent 的回复实时流式进详情页聊天区：
1、agent_chat_service 运行结束事件补充 user_message 字段（用户输入原文），随 done 事件广播
2、Agent 详情页新增常驻订阅：工作流驱动（request_id 以 wf- 开头）时，助手回复经 agent.chat.delta 实时流式进聊天区（临时占位消息），运行结束后刷新主会话载入落盘的完整对话（用户输入 + 回复 + 工作记录）
""",
    "v3.1.35":
"""
Agent 档案级执行策略持久化（替代全局 localStorage 记忆）：
1、Agent 档案新增 mode 字段（manual 手动审批 / auto 自动执行），按 Agent 分别持久化到档案 JSON，重启与切换 Agent 后可恢复；旧档案无该字段时 resolve 自动补默认 manual
2、Agent 详情页执行策略切换直接写回档案（patch mode），不再写 localStorage；加载档案时从 doc.mode 初始化
3、非法 mode 值服务端校验回退 manual；新增默认值/校验/旧档案迁移三组单测
""",
    "v3.1.34":
"""
工作流驱动 Agent 的运行过程在 Agent 详情页实时可见：
1、工作流 Agent 节点提交到全局 Agent 主会话时，agent.chat.* 事件经 event_sink 转发到工作流 bus（request_id 以 wf- 前缀标识），跨进程广播
2、Agent 详情页新增「工作流驱动的 Agent 运行」实时卡片：常驻订阅 agent.chat.step/error，展示轮次状态与工具明细（运行中/完成/失败），无需本地 send 即可旁观
3、Agent 浏览器跟随增强：工作流驱动浏览期间自动激活该 Agent 专属标签并轮询同步页面 URL（页内跳转/重定向可见），标签非激活时停止轮询
""",
    "v3.1.33":
"""
局域网非安全源 UUID 兜底，修复 http://<IP> 访问时 RPC 请求 id 生成崩溃：
1、新增 ws.ts genId() 安全源兜底 ID 生成函数：优先用 crypto.randomUUID，不可用时退 crypto.getRandomValues 拼 v4 UUID，再退时间戳+随机数
2、sendCommand、工作流自动保存、Agent 对话请求 id、运行日志 id、节点 newId 等全部改用 genId()，消除非安全源下 "crypto.randomUUID is not a function" 崩溃
""",
    "v3.1.32":
"""
局域网共享访问、Agent 档案级模型覆盖与 UI 布局优化：
1、新增「允许局域网设备访问」设置：开启后内置 HTTP 服务绑定 0.0.0.0，局域网设备可通过浏览器直接访问 http://<本机IP>:端口/ 使用同一套前端与后端；鉴权机制不变，切换即时生效（重启 HTTP 服务）
2、Agent 档案新增 model_override 字段：指定该 Agent 使用某模型条目的连接配置，思考等级等参数跟随所选模型而非全局激活模型；未指定时沿用全局默认
3、工作台 UI 布局优化：通用设置页新增网络共享卡片（开关+可访问地址一键复制）、Agent 卡片侧栏/对话页/工作流页布局微调、AgentChatPanel 模型显示改进
4、Agent 档案字段校验与前端表单同步更新
""",
    "v3.1.31":
"""
工作流 Agent 节点绑定全局 Agent 时接入其主会话真·接续对话：
1、Agent 节点绑定全局 Agent 且 prompt 非空时，改为把节点输入提交给该 Agent 的主会话（agent_chat_service.chat，mode=auto，无人值守），继承该 Agent 的浏览器会话（浏览器::Agent-<aid8>）从而能读到聊天中打开的页面
2、绑定但 prompt 为空时沿用定义配置跑一次性任务（原行为不变）
3、未绑定（无 agent_id）时仍走 run_agent，不提交到全局 Agent 会话；新增三档行为单测覆盖
""",
    "v3.1.30":
"""
Agent 浏览器标签按 Agent 隔离，避免并发浏览互相串扰：
1、全局 Agent 的浏览器标签改为「浏览器::Agent-<aid前8位>」按 Agent 隔离，各 Agent 独立页面与宿主，消除两个 Agent 并发浏览同一标签时的导航竞态与读操作打错页问题
2、前端 AgentDetailPage 在 browser_open 事件时按同一 agentId 前 8 位开同名标签并同步地址栏，保持与后端会话键一致
3、新增 agent_browser_tab(agent_id) 单一来源函数与对应单测，锚定隔离规则
""",
    "v3.1.29":
"""
Agent 浏览并入工作区「浏览器」面板、用户气泡宽度与链接可读性优化：
1、全局 Agent 的浏览器会话并入全局浏览器标签「浏览器::Agent」，Agent 打开/访问页面时工作区「浏览器」面板实时同步显示，用户可直观看到 Agent 的浏览过程，跨轮次保留页面状态
2、删除 Agent 时不再释放专属隐藏会话（改为并入共享全局标签）
3、用户消息气泡改为内容自适应宽度、最长占整行 60%；用户气泡内的链接改为白色下划线，蓝底可读
4、AgentDetailPage 在 browser_open 工具事件时调用 useBrowserStore 打开/同步「浏览器::Agent」标签并更新地址栏
""",
    "v3.1.28":
"""
Agent 专属浏览器会话、HTTP HTML 抽取与用户气泡宽度修复：
1、全局 Agent 惰性创建专属浏览器会话（ag::<agent_id>），跨轮次保留页面状态；删除 Agent 时自动释放会话避免 WebView2 泄漏
2、HTTP 工具响应 text/html 正文自动抽取为可读纯文本（跳过 script/style，保留段落结构），结果标记 body_format=html_text
3、用户消息气泡占整行 60% 宽，避免短消息塌成窄条
4、工作区列表错误处理改为 BridgeError 透传，前端可正确展示错误信息
""",
    "v3.1.27":
"""
AI 多模型管理、Agent 审批与过程折叠、Markdown 渲染：
1、AI 模型配置升级为多模型管理：llm_service 支持 models 列表 + active_id 切换，旧单模型格式自动迁移；新增 llm.remote_models RPC 拉取上游 /models（UNTETHERED，不阻塞全局锁）
2、Agent 审批机制：新增 agent.chat.approve RPC，Agent 对话中的敏感操作暂停等待用户确认，审批期间不占全局串行锁
3、Agent 过程折叠：新增 agent_collapse_process 设置（默认开启），运行结束后折叠助手消息时间线中的思考块与工具明细行，只留最终正文
4、Agent 对话 Markdown 渲染：新增 web/src/features/chat/Markdown.tsx（marked + sanitize-html），GFM 表格/代码块/链接渲染，清洗模型输出的原始 HTML 与事件处理器
5、Agent 侧栏与详情对话页增强（AgentSidebar / AgentsPage）
""",
    "v3.1.26":
"""
全局 Agent 工作区与画布 Agent 对话面板：
1、新增「Agent」菜单工作区：/agents 列表 + /agents/:id 详情对话，数据落在 data/agents/（agent_profile_service 负责定义 CRUD 与运行时解析，agent_chat_service 负责跨重启的持久会话 main / debug-<wf>-<node>）
2、画布 Agent 对话面板：workflow_agent_service 生成结构化修改建议（只改会话草稿不写盘），前端展示差异由用户确认后 apply；workflow_chat_service 负责把画布、节点 schema 与最近运行结果压缩成模型上下文
3、节点 schema 单一来源：bridge/node_schema.py 生成 web/src/features/workflow/nodeSchema.generated.ts，后端校验、Agent 工具与前端节点面板共享同一份定义，避免三处各写默认参数后漂移
4、附件上传：upload_service 把画布 Agent 附件存到 data/uploads/agent/，uuid 前缀 + 文件名清洗 + 路径校验
""",
    "v3.1.25":
"""
Agent 死循环防护与浏览器错误页识别：
1、子 Agent 单次执行超时钳制到 600 秒上限，避免一次调用占满父级全部预算
2、无进展死循环检测：同名同参工具最近 12 步内重复 6 次、浏览器读取类工具连续 10 次无有效结果均判定为死循环并中止（AGENT_LOOP_DETECTED / AGENT_NO_PROGRESS）
3、已超时/失败的子 Agent 加入本次运行黑名单，禁止静默重复调用
4、browser_js 自动包裹含顶层 return 的脚本为 IIFE（WebView2 脚本求值下顶层 return 是语法错误，模型常误判为成功）
5、navigate 完成后内容级识别 HTTP 错误页（4xx/5xx、必应请求头过长、Chromium err_* 等），命中即抛 NAV_HTTP_ERROR 让 Agent 立即感知失败
6、原生浏览器预览在节点属性面板（.wf-props）打开时自动隐藏，避免 WinForms 子窗口盖住属性面板
""",
    "v3.1.24":
"""
浏览器工具单步超时与选择器校验：
1、Agent 浏览器工具（open/wait/click/input/extract/js/screenshot）单步超时统一钳到 30 秒，不再占用 Agent 全部剩余时间
2、browser_extract 等待元素出现设 10 秒上限，避免非匹配选择器在 Agent 剩余时间内空轮询挂起
3、新增 CSS 选择器校验：长度上限 200、括号配平、拒绝反斜杠转义引号，命中即抛 BAD_SELECTOR 让 Agent 明确重构造
4、补全对应单元测试
""",
    "v3.1.23":
"""
工作流节点失效提示优化：
1、变量引用失效的节点不再显示「变量失效」文字标签，改为节点标题旁的小圆点
2、hover 圆点显示说明（引用的上游节点已删除，展开运行面板查看标红的变量），减少画布干扰
3、插件/引用失效仍保留文字标签，两类提示互不影响
""",
    "v3.1.22":
"""
HTTP 请求工具与工作流变量引用校验：
1、Agent 新增内置 http_request 工具，支持常用请求方法与自定义请求头、请求体
2、请求默认拒绝本机、内网与云元数据地址，重定向逐跳校验，超时与响应大小受限
3、响应超过 1MB 自动截断，二进制内容保存到工作区并返回路径
4、工作流新增变量引用校验：保存与运行时提示缺失或指向未知节点的 ${变量}
5、编辑器标记失效的变量引用，删除节点时检测被引用情况并二次确认
""",
    "v3.1.21":
"""
品牌更名收尾（移除旧名称）：
1、安装包启用全新 AppId 与默认安装目录 %LOCALAPPDATA%\\DaybreakDeck，全新安装，不再沿用旧品牌目录
2、移除安装脚本中清理旧版可执行文件与旧快捷方式的逻辑，以及 .gitignore 中的旧品牌产物规则
3、README、打包说明、托盘文案与内置历史更新记录中的旧名称统一改为「工作台 / DaybreakDeck」
""",
    "v3.1.20":
"""
子 Agent 默认参数与上限调整：
1、最大步数默认值由 12 提升到 20，超时默认值由 120 秒提升到 300 秒
2、取消最大步数 100 与超时 1800 秒的硬上限，仅保留不小于 1 的下限
3、节点参数覆盖与子 Agent 管理界面的默认值提示同步更新
""",
    "v3.1.19":
"""
提示词优化结果与变量校验修正：
1、收紧变量占位符识别：仅识别包含字母、数字、下划线或中文的 ${变量}，不再把说明文字里的 ${...} 当成新增变量
2、修复优化结果中因字面量 ${...} 被误判为新增变量而无法应用的问题
3、系统提示词增加约束：不得把优化规则、元说明或示例占位符写进输出，只返回可直接使用的提示词正文
4、前端预览的变量差异检测与后端校验逻辑同步修正，并补充对应单元测试
""",
    "v3.1.18":
"""
提示词一键优化：
1、Agent 节点的任务提示词与系统提示词新增优化按钮，使用设置页全局 AI 模型一键润色补全
2、子 Agent 管理中的说明、系统提示词与任务前缀提示词同样支持优化
3、新增优化预览弹窗：并排展示原文与优化结果，结果可直接编辑，并支持重新优化
4、请求携带节点/子 Agent 的名称、模型、工具、知识库与技能等上下文，输入为空时可按上下文生成
5、严格校验 ${变量} 占位符：缺失或多出时禁止应用；优化为单次模型调用，不进入 Agent 循环、不调用工具
""",
    "v3.1.17":
"""
内置浏览器地址与导航稳定性优化：
1、统一地址规范化：链接工具与新建标签页输入的地址自动补全协议（localhost/127.0.0.1 默认 http，其余默认 https，兼容 // 与已有协议）
2、浏览器状态新增 is_loading：加载中、about:blank 与浏览器错误页不再回写地址栏与标签 URL，修复地址栏被旧地址覆盖
3、轮询增加请求序号校验，丢弃过期响应；切换或新开标签时短暂保留地址，避免首次加载期间地址被重置
4、已打开标签停留在 about:blank 时，再次用工具打开会按配置地址自动恢复
5、重写 README 中英文档并补充首页、工作台、工作流与 Agent 等界面截图
""",
    "v3.1.16":
"""
Agent 工具路径与运行耗时优化：
1、Agent 内置文件工具统一返回绝对路径 path，并额外保留工作区相对路径 relative_path（读取、写入、目录列表）
2、命令工具返回值新增绝对工作目录 cwd；浏览器截图返回绝对路径并提示可直接使用，避免重复全盘搜索文件
3、知识库检索结果同样附带绝对路径，Agent 系统提示同步说明可直接使用工具返回的绝对路径
4、工作流「浏览器截图」节点输出同时提供绝对路径 path 与 relative_path，兼容原有引用
5、节点运行面板在运行中每 500 毫秒刷新一次，实时反映节点耗时
""",
    "v3.1.15":
"""
Agent 节点运行日志：
1、Agent 节点执行时自动写入独立运行日志（data/logs/agent/<工作流>/<运行>/<节点>.log），逐行记录模型调用、工具调用、耗时与错误详情
2、节点运行面板新增「打开日志」按钮，运行记录快照同步保存日志路径，可直接定位到对应日志文件
3、日志覆盖 Agent 启动/结束、每轮模型开始与结束、工具开始/结束、模型错误、取消与超时等关键事件
4、工具参数写入日志前自动脱敏，内容过长时截断；写日志失败不影响节点正常执行
5、子 Agent 复用父 Agent 日志并标注来源，便于串联排查完整调用链
""",
    "v3.1.14":
"""
工作流变量与子工作流调用：
1、新增全局变量：集中维护跨工作流共享的变量（名称、类型、值、说明），保存前校验名称唯一与 JSON 类型合法性，运行时通过 ${global.变量名} 引用
2、新增画布局部变量：每个工作流可单独维护变量，通过 ${local.变量名} 引用；循环/批处理等子画布继承父级局部变量
3、新增变量选择菜单：节点参数、条件比较、工作流输入映射等位置可快速插入全局、局部与上游节点变量
4、新增「调用工作流」节点：可选择目标工作流、映射其开始节点输入、读取结束节点输出，支持对象与数组类型透传
5、调用保护：自调用、循环调用、深度超限、必填输入缺失、目标不存在等情况在保存与运行前校验，并支持超时与取消传播
6、节点详情面板宽度支持拖拽调整并记忆；插件节点展示输入字段类型
7、浏览器自动化增加 UI 线程调度超时与取消检查，窗口无响应时节点可正常结束，避免工作流线程挂死
""",
    "v3.1.13":
"""
内置浏览器首页与工作流错误提示优化：
1、顶栏「浏览器」入口改为常驻：没有已打开标签时也能进入，自动打开固定「首页」标签
2、「首页」标签固定在标签行首位，不可关闭、不可拖出为独立子窗口，地址栏可正常导航
3、通用设置新增「默认浏览器首页」：可自定义首页网址（自动补全协议），保存后首页标签立即切换，留空恢复默认
4、工作流校验、保存、运行及列表操作失败统一改为右上角 Toast 展示完整错误详情，支持多条逐行展示与长内容滚动
5、移除画布与列表顶部的红色错误面板，减少画布空间占用
""",
    "v3.1.12":
"""
Agent 子智能体与工作流自动保存：
1、Agent 节点支持调用子 Agent：可在全局管理中配置子智能体，并作为工具交给主 Agent 按需调用，支持模型、提示词、工具白名单、插件参数、MCP、Skill、知识库与工作区独立配置，节点可覆盖模型等参数
2、子 Agent 配置界面与主 Agent 对齐，补齐工具白名单、MCP、Skill、知识库等区块；移除无效的上游变量入口，知识库操作精简为选择与管理
3、工作流改为 1 秒防抖自动保存：切换、运行、离开前强制落盘，关闭页面时兜底提交；保存失败静默重试，运行前仍严格校验
4、底部工具栏位置、缩略图与网格吸附状态持久化到本地，刷新后自动恢复
5、移除标签页未保存黄点与保存状态文字提示
""",
    "v3.1.11":
"""
工作流浏览器预览视口优化：
1、工作流浏览器固定为 1280×800 桌面逻辑视口，预览框任意缩放都保持桌面布局，多余区域留黑边
2、Agent 截图与页面交互始终使用桌面视口，不再随预览框变成方形
3、拖拽/缩放预览框时改用轻量同步通道，网页内容跟随更及时
""",
    "v3.1.10":
"""
工作流画布交互优化：
1、框选多个节点后右键可弹出多节点操作菜单，支持批量取消链接、批量删除
2、浏览器预览窗口支持拖动移动，并可通过四边与四角拖拽缩放，内嵌浏览器区域同步跟随
""",
    "v3.1.9":
"""
工作流定时执行体验优化：
1、定时执行弹框点击保存后会先保存当前工作流，再写入定时配置，保存成功后自动关闭弹框
2、全部工作流列表新增「定时设置」入口，可直接为任意工作流配置定时执行
3、工作流列表行内展示定时表达式、启用状态与上次触发时间，保存或删除后自动刷新
""",
    "v3.1.8":
"""
节点交互与校验体验优化：
1、节点右键菜单新增「取消链接」，可一键断开该节点与画布中所有其它节点的连线（支持多选与容器子画布）
2、运行前必填校验只针对从开始节点可达的节点，未接入主流程的孤立节点不再因必填项缺失阻断运行
3、校验失败与运行启动失败的具体错误现在会同步在右上角 Toast 提示
""",
    "v3.1.7":
"""
插件/代码/MCP 子进程黑框修复：
1、修复 Python 插件节点在打包版运行时弹出空白 python.exe 控制台黑框的问题
2、修复工作流代码节点（Python / Node）执行时同样弹出控制台黑框的问题
3、修复 stdio 模式 MCP 服务启动时弹出控制台黑框的问题
4、以上子进程统一在 Windows 下使用 CREATE_NO_WINDOW 隐藏控制台，命令节点等主动启动外部程序的入口保持不变
""",
    "v3.1.6":
"""
未保存工作流离开提示修复与仓库清理：
1、修复从有未保存修改的工作流画布离开时，部分入口（设置中新增工具后自动跳转、顶栏导航行、菜单/导航重命名、移回左侧栏）不弹保存提示、直接丢失修改的问题
2、以上入口统一接入「继续编辑 / 放弃修改 / 保存跳转」三选一确认，保存跳转使用画布最新节点与连线
3、清理旧品牌时期的过期构建产物、历史安装包、未被引用的截图与脚手架文档，精简仓库体积
""",
    "v3.1.5":
"""
品牌升级为破晓工作台（Daybreak Deck）：
1、应用名称、窗口标题、托盘、安装程序与发行包统一更名为「破晓工作台 / Daybreak Deck」
2、GitHub 与 Gitee 仓库更名为 Daybreak-Deck，内置更新源同步切换到新仓库
3、安装包与绿色包资产更名为 Daybreak-Deck-*-win-setup.exe / Daybreak-Deck-*-win-x64.zip，程序内更新继续兼容
4、新增英文 README，完善中英文项目入口
5、升级安装时自动清理旧版可执行文件与旧快捷方式，保留原有配置与安装目录
""",
    "v3.1.4":
"""
Skill 社区与模板：
1、Skill 库新增「社区」页：接入 SkillHub 榜单（热门 / 趋势 / 精选 / 最新）与关键词搜索，详情展示作者、安装量、星标和主页
2、支持社区 Skill 一键安装、覆盖安装与更新；已安装项显示「社区」来源与「已安装 / 可更新」状态
3、社区 Skill 需要 API Key 时给出明确提示，安装记录来源、命名空间与版本，便于后续更新
4、新增 Skill 模板下载，快速生成包含 SKILL.md 的标准包
5、社区安装复用本地 Skill 的安全解压、路径校验与体积限制，并由后端代理请求以规避浏览器跨域限制
""",
    "v3.1.3":
"""
Agent 节点与扩展能力：
1、新增 Agent 节点：支持多轮工具调用与最大步数、超时控制，输出 content / steps / usage / truncated / warnings
2、新增本地插件库：支持 zip 包与文件夹导入，按 plugin.json 声明工具，提供 Python / HTTP 运行时与节点级参数
3、新增 MCP 服务管理：支持 stdio 与 Streamable HTTP，连接后可加载工具并挂载到 Agent
4、新增本地知识库：可挂载文件夹或文件作为只读检索来源，Agent 自动获得 knowledge_search，返回片段、路径与行号
5、新增 Skill 库：支持导入、新建、编辑与删除 SKILL.md，Agent 按需加载技能说明（不执行脚本）
6、工作流运行记录支持 Agent 步骤详情、敏感字段脱敏与产物归档；节点运行结果可「重跑节点」并直接打开产物目录
7、Agent 可自定义工作区，内置文件工具限制在工作区内，命令工具需在工具白名单中显式开启
8、浏览器节点超时预算与错误处理优化，导航、等待、点击、输入在取消或会话失效时更快结束
""",
    "v3.1.2":
"""
工作流定时执行与多媒体增强：
1、新增工作流定时执行：底部工具栏「定时」可按 Cron 表达式（分 时 日 月 周）定时运行，支持预设、未来 5 次预览、开始节点运行参数、启用开关与立即运行
2、定时任务仅在应用运行期间生效；同一分钟只触发一次，到点时若上次运行尚未结束则自动跳过，错过的触发点不补跑
3、AI 对话节点支持添加图片、文本、PDF / Office、wav / mp3 等附件，可引用本地路径、URL 或上游变量，支持仅附件无文本输入
4、工作流运行结果面板支持图片缩略图、视频 / 音频内嵌播放与点击放大，视频 / 音频支持进度拖动（HTTP Range）
5、变量类型选择改为 Coze 风格二级悬停菜单；变量表格统一为单行对齐；变量选择菜单跟随子画布窗口移动
6、底部工具栏支持三横线拖拽并限制在画布范围内；「添加节点」中的「AI 模型」分类更名为「模型节点」
7、工作流使用说明补充图片 / 视频 / 音频的渲染规则、支持格式与回退行为
""",
    "v3.1.1":
"""
AI 工作流节点配置独立：
1、工作流中的 AI 对话 / 图片 / 视频 / 音频节点不再读取工作台「设置 → AI 模型」中的任何配置
2、每个 AI 节点只使用自身填写的模型、接口地址与 API Key，节点之间互不影响
3、节点面板将模型、接口地址、API Key 标记为必填；缺失时节点会直接给出明确错误提示
""",
    "v3.1.0":
"""
AI 模型节点与循环子画布升级：
1、新增「AI 模型」节点分类：AI 对话、图片模型、视频模型、音频模型，支持在节点内单独覆盖模型、接口地址与 API Key
2、AI 节点右侧面板改为「输入 / 输出」表格：输入参数支持插入上游变量，输出字段可直接被下游引用
3、循环子画布支持开始 / 结束节点：子画布可读取循环上下文，结束节点结果可通过 results / last 带回主画布
4、循环节点支持数组、指定次数、无限循环三种执行模式
5、工作流画布体验优化：Ctrl+框选改为相交即选中、连线拖到节点体自动吸附输入锚点、子画布支持拖拽/右键复制删除/双击断开连线
6、AI 设置中的 max_tokens 不再限制上限，仅要求大于等于 1
7、工作流未保存离开提示，以及「工作流」入口记忆上次打开的页面
""",
    "v3.0.3":
"""
工作流画布体验升级：
1、工作流顶部标签栏改为与主应用顶部导航一致的胶囊样式
2、画布配置操作统一收进底部悬浮工具栏：缩放、缩略图、整理画布、添加节点、校验、保存、运行日志与运行/停止
3、节点信息改为右侧抽屉：点击节点后展开，未选中时完全隐藏；支持一键收起
4、节点连线增加箭头指向，画布点阵背景更清晰
5、节点间变量传递可视化：属性面板文本参数可一键插入上游节点的 ${节点id.字段} 变量
6、「添加节点」改为底部工具栏按钮，弹出居中可搜索的节点/工具面板
""",
    "v3.0.2":
"""
修复：
1、修复安装包启动时出现黑色控制台窗口的问题（改用无控制台窗口构建）
2、修复升级安装覆盖用户配置导致菜单/工具丢失的问题：安装包不再覆盖已有 config，仅首次安装写入默认配置
3、清理项目根目录历史安装包、构建缓存与临时文件
""",
    "v3.0.1":
"""
工作流体验升级与 AI 接入：
1、画布视觉全面美化：新增浏览器式工作流标签栏，可随时切换/关闭已打开工作流，未保存状态有圆点提示
2、移除左侧节点列表，改为画布空白处右键搜索添加节点或现有工具；节点右键支持复制、删除，Ctrl+左键多选
3、新增「设置 → AI 模型」：配置 DeepSeek / OpenAI / 自定义接口的 Base URL、API Key、模型、温度与系统提示词，支持连接测试
4、新增浏览器控制 MCP：把内置浏览器以 browser_open / click / input / extract / js / screenshot 等 9 个工具暴露给支持 HTTP MCP 的 AI 客户端，设置页可一键复制配置
5、所有确认/提示弹框改为项目自绘样式，移除 WebView 默认 alert / confirm
""",
    "v3.0.0":
"""
工作流画布（全新）：
1、新增独立「工作流」入口，与原有「菜单 → 导航 → 工具」画布并存；节点画布支持拖拽、连线、缩放平移与保存
2、节点类型：开始/结束、工具触发、命令执行（捕获 stdout/stderr）、HTTP 请求、延时，以及内置浏览器节点（打开网页、等待元素、点击、输入、提取、执行 JS、截图）
3、工作流后台执行，节点状态与日志实时推送，支持停止运行；变量 ${节点.字段} 可在节点间传递
4、浏览器会话独立复用登录态，可在画布内预览；浏览器节点仅 Windows 支持
""",
    "v2.3.30":
"""
导航栏拖拽：
1、拖动导航栏排序时，跟手提示只显示导航栏名称，不再拼接「菜单栏 · 导航栏」导致变长
2、拖出为子窗口时，子窗口标题仍保留「菜单栏 · 导航栏」以区分归属
""",
    "v2.3.29":
"""
首页星标：
1、工具已加入首页时，工具卡左上角图标右侧显示五角星，便于快速识别
2、加入/移除首页后星标自动同步刷新
""",
    "v2.3.28":
"""
已脱离浏览器标签（二）：
1、切到已脱离的浏览器标签时，主窗口隐藏其它标签的原生页面，正确显示「已脱离」占位（不再出现导航是 A、内容却是 B）
2、多个脱离标签分别还原时按各自标签的页面还原；浮窗卸载不再误隐藏刚还原的页面
""",
    "v2.3.27":
"""
已脱离浏览器标签：
1、点击顶部「已脱离」的浏览器标签只切换到该标签页（主窗口显示「已脱离」占位），不再收回子窗口
2、只有关闭脱离的子窗口，或在原页面占位中点击「还原」，才会把同一个页面收回主窗口
""",
    "v2.3.26":
"""
工具右键与删除确认：
1、工具右键「修改所属导航栏」调整到「复制备注」下方，便于快速调整归属
2、删除工具统一弹出红色确认框（链接工具 / 本地工具一致），明确提示仅移除工作台配置、不删除源文件，确认后才执行删除
""",
    "v2.3.25":
"""
设置体验与浏览器单实例：
1、工作台设置默认打开「通用设置」页；通用设置按「外观主题 / 窗口行为 / 内置浏览器」分组卡片重新排版
2、菜单栏 / 导航栏 / 工具管理列表改为连续的表格样式（外框 + 表头 + 行分隔线，去掉行间空隙）
3、顶栏切换菜单后恢复该菜单上次访问的导航页，不再总是回到第一个「首页」
4、浏览器标签拖出为子窗口时复用同一个页面：原位置显示「已脱离，点击还原」，点击即收回主窗口，不再产生第二份页面
""",
    "v2.3.24":
"""
浮动子窗口：
1、拖出的子窗口支持四角 + 左/右/下三条边拉伸，尺寸限制 420×300 ~ 1400×900，拉伸时对侧边保持固定
2、修复拖出后窗口顶边高于鼠标的问题：新窗口顶边与松手光标保持同一水平
3、右下角原有拉伸与双击全屏行为保持不变
""",
    "v2.3.23":
"""
内置浏览器调试开关：
1、通用设置新增「内置浏览器」分组，可开关「允许调试内置浏览器打开的网页」（默认关闭）
2、开启后，内置浏览器页面右键菜单出现「调试页面…」，点击即打开 DevTools 调试目标站点；切换即时生效，无需重启
3、仅 Windows 窗口模式（原生 WebView2）生效；服务模式 / iframe 回退不适用
""",
    "v2.3.22":
"""
工具图标与更新记录：
1、工具支持自定义图标：工具管理添加工具、或工具右键「修改图标」选择本地图片（png/jpg/webp/gif/bmp/ico，≤2MB），卡片左上角以 14px 展示；未设置时保持默认箱子图标
2、图标图片复制到 data/tool-icons 目录，源图移动/删除不影响显示；删除工具/导航/菜单时自动清理
3、工具管理「添加工具」表单布局优化：图标按钮与工具名称同一行，已选图标文件名在下方提示
4、修复更新记录版本排序错误（v2.3.9 曾排在 v2.3.21 之前，导致看起来「一直没更新」）
""",
    "v2.3.21":
"""
首页与工具属性：
1、首页「破晓工作台」标题右侧展示当前版本号
2、工具属性弹窗支持按住标题栏拖动位置（打开时回到默认位置）
""",
    "v2.3.20":
"""
空白处右键入口：
1、修复导航栏右键菜单误显示「添加菜单栏」，现为「添加导航栏」
2、左侧导航栏空白处右键：增加菜单栏 / 增加导航栏 / 增加工具
3、顶部菜单栏空白处右键增加菜单栏；顶部导航栏空白处右键增加导航栏
4、工具界面空白处右键增加工具
""",
    "v2.3.19":
"""
侧栏与内置浏览器：
1、左侧导航栏展开态标题右侧展示当前版本号（随更新自动变化）
2、收缩态品牌字由「破」改为「晓」
3、修复深色主题下内置浏览器页右侧刺眼白条：原生 WebView2 宿主底色改为深色、网页滚动条轨道隐藏（滚动能力保留），iframe 回退底色同步改为深色
""",
    "v2.3.18":
"""
侧栏拖拽热区：
1、取消鼠标悬停/拖动时 12px 热区的整块浅蓝高亮，边条视觉粗细始终与静止一致，仅保留 col-resize 光标提示
""",
    "v2.3.17":
"""
设置窗口：
1、去掉左侧当前页签左边那条窄的浅蓝高亮条，仅保留深蓝底色高亮
""",
    "v2.3.16":
"""
工具右键：
1、「打开所在文件夹」下方新增「复制备注」，一键复制该工具备注（无备注时复制「无备注」）
""",
    "v2.3.15":
"""
工具右键与更新注册：
1、工具右键新增「修改备注」，属性的弹窗中也展示备注内容
2、应用内更新安装时显式重新登记桌面快捷方式（开始菜单项、卸载项随安装自动刷新）
3、左侧导航栏收缩后，底部按钮图标由「+」改为与展开态一致的扳手
""",
    "v2.3.14":
"""
应用内更新修复：
1、修复「立即安装」静默安装完成后不自动重启的问题：安装包 [Run] 不再 skipifsilent，装完自动拉起新版本
2、更新页安装提示同步为「安装完成后会自动重新启动新版本」
""",
    "v2.3.13":
"""
工具卡与首页调整：
1、「加入首页」改为加入工具所在菜单栏的「首页」导航栏（不再进入固定首页菜单；首页导航中的工具不再重复显示该操作）
2、工具卡的启动方式移到卡片右上角，名称下方改为显示备注
3、添加工具时新增「备注」输入框，留空默认「无备注」，并在工具卡上展示
""",
    "v2.3.12":
"""
设置页调整：
1、移除「快捷键设置」页签及其相关展示与配置界面（已配置的全局快捷键仍按原表生效）
2、更新检查页重新排版：检查更新、更新源、检查结果收进独立卡片，介绍与点赞并排，版本记录单独成卡并可滚动
""",
    "v2.3.11":
"""
快捷键唤回空白修复（定位到 WebView2 控制器可见性）：
1、根因：窗口最小化后 CoreWebView2Controller.IsVisible 停在 false，页面脚本 / DOM 都正常，但浏览器不再向窗口合成像素
2、唤回时让 WebView2 控件重新走一次 Visible=false→true，把控制器可见性恢复，再整窗重绘并伪造 WM_SIZE
3、不再用 location.reload()（渲染进程正常时它救不了这种空白），也不再反复重载页面
4、冷却 2 秒，避免热键连按反复触发
""",
    "v2.3.10":
"""
工具与导航优化：
1、修复添加工具时「选择工具文件 / 文件夹」偶发超时的问题（原生对话框等待时长放宽到 10 分钟）
2、左侧菜单导航栏顶部新增搜索框：可搜索菜单栏与导航栏名称，回车打开首条结果，Esc 清空
3、搜索行高度与右侧顶部导航行齐平，并用横向实线与下方菜单列表分隔
4、折叠菜单栏时自动隐藏搜索框，保持图标条布局
""",
    "v2.3.9":
"""
白屏修复：
1、修复通过桌面/开始菜单快捷键再次启动时，唤回已运行窗口后主页仍为白板的问题（首个实例收到唤回消息后自动重载界面）
2、从托盘 / 全局热键还原窗口时同样执行界面重载，彻底恢复 WebView2 渲染
3、重载保留当前地址与路由，不丢失版本号与更新源配置
""",
    "v2.3.8":
"""
更新与稳定性优化：
1、新增 Gitee 公开镜像仓库（https://gitee.com/lusensec/Daybreak-Deck），后续版本同步推送 GitHub / Gitee
2、更新设置新增「更新源」切换（GitHub / Gitee，默认 GitHub），适合无法直连 GitHub 的网络环境
3、检查更新、程序内下载安装、Release 链接均跟随所选更新源
4、修复最小化到托盘后用全局快捷键唤回主窗口偶发白屏的问题（强制重绘 WebView2）
5、工具页「添加工具」入口与导航栏滚轮横向滚动等 v2.3.7 优化一并纳入
""",
    "v2.3.7":
"""
工具页与交互优化：
1、工具页面右上角新增「添加工具」按钮，直达工作台设置 → 工具管理，并预选当前菜单/导航
2、修复顶部导航栏无法用鼠标滚轮横向滑动的问题（垂直滚轮转为横向滚动，路由切换后仍有效）
3、移除工作台设置中的「菜单栏展示」页面，所有菜单栏常显
4、修复设置窗口双击全屏后偏到左半屏/右半屏的问题
5、美化工作台设置窗口与各设置页（标题栏、左侧标签、分组标题、卡片与表单控件）
6、浏览器工具栏新增后退/前进/刷新/新标签页打开/外部浏览器打开，地址栏随网页跳转实时同步
7、修复最大化（全屏）状态下拖拽顶栏时窗口瞬间跳到屏幕左侧的问题
""",
    "v2.3.6":
"""
界面与快捷键优化：
1、内置浏览器地址栏改为连体边框（输入框与刷新/外部打开按钮共享一条外边框）并压缩行高，网页可视区域更高
2、浏览器标签行去掉无实际意义的「浏览器」文字标签，只保留标签页
3、快捷键支持任意非修饰键（方向键、符号、小键盘、F13-F24、媒体键等均可录制）
4、新增系统级全局热键：带 Ctrl/Alt/Shift 的组合在应用未聚焦 / 最小化到托盘时也生效；单键仍仅应用内生效
5、改键期间全局热键临时注销，避免录制时被旧热键拦截；注册失败自动回退应用内监听
6、主界面右侧内容区改为 1px 细边框 + 圆角容器，顶部导航栏下方与界面底部均为圆角收口
7、左侧菜单导航栏、顶部菜单栏、顶部导航行统一为同一种背景色
8、浏览器页地址栏与网页铺满内容区（取消四周留白），浏览区域更大
9、内置浏览器工具栏改为浏览器风格：后退 / 前进 / 刷新 / 新标签页打开 / 外部浏览器打开
10、浏览器工具栏背景改为灰白色，与网页纯白背景区分
11、修复最大化（全屏）状态下拖拽顶栏时窗口瞬间跳到屏幕左侧的问题
12、修复浏览器后退 / 前进按钮始终不可点击的问题（改用 WebView2 原生会话历史）
13、地址栏随网页实际跳转实时更新（含网页内链接点击与重定向）
14、修复网页内跳转后地址栏回车无法打开新链接的问题
15、移除工作台设置中的「菜单栏展示」页面，所有菜单栏常显
16、修复设置窗口双击全屏后偏到左半屏/右半屏的问题
17、美化工作台设置窗口与各设置页（标题栏、左侧标签、分组卡片与表单控件）
""",
    "v2.3.5":
"""
稳定性修复：
1、内置浏览器地址栏输入不再被网页抢焦点（useToast 稳定引用 + WebView2 仅在显示瞬间聚焦）
2、关闭主窗口 / 驻留托盘时正确收起所有浮动子窗口，避免主窗关闭后进程残留、无法退出
3、浮动子窗口内恢复「＋添加工具」、右键重命名、操作提示（补齐 Toast/提示框/设置弹窗宿主）
4、主窗口重载后自动同步已脱离的浮窗状态；浮窗标题色点随菜单颜色更新
5、原生浏览器挂载失败时先隐藏原生控件，避免盖住 iframe 回退界面
6、关闭已拖出的浏览器标签 / 删除或改名菜单、导航时，同步收起对应的浮动子窗口（不再残留孤儿窗口）
7、修复重复拖出同一菜单时可能卡死（销毁旧窗口改到锁外执行，避免与关闭回调互相等待）
8、浮窗内发生页面跳转后仍保留浮窗标识，刷新后不会变回主界面
""",
    "v2.3.4":
"""
浮动子窗口行为修复：
1、双击子窗口标题栏可在「原尺寸 / 当前显示器工作区」之间切换全屏
2、全屏状态下拖动标题栏会先还原尺寸，并让窗口跟随鼠标移动（不再跳到屏幕另一侧）
3、浮动子窗口恢复普通顶层窗口层级：点击主窗口时主窗口前置，子窗口不再始终置顶
""",
    "v2.3.3":
"""
浮动子窗口体验修正：
1、导航栏拖出的子窗口只保留工具内容，不再重复显示导航行
2、浏览器的标签栏也支持拖出为子窗口：窗口内用独立原生 WebView2 显示网页（不受 X-Frame-Options 限制），
   原生不可用时自动回退 iframe
""",
    "v2.3.2":
"""
原生浮动子窗口 + 导航栏拖出 + 浏览器遮挡修复：
1、顶栏菜单拖出后改为真正的独立窗口（可拖出主窗口、可拖到任意位置），关闭按钮/重开状态与主界面同步
2、导航栏按钮同样支持拖出为独立子窗口，且栏内拖动仍可排序
3、独立子窗口不再被内置浏览器（原生 WebView2）遮挡：浏览器子窗体只能覆盖主窗口，盖不住另一个顶层窗口
4、子窗口标题栏可直接拖动，右下角可拉伸（最小 420×300）
""",
    "v2.3.1":
"""
浏览器地址栏可编辑 + 左侧导航右键菜单：
1、浏览器地址栏改为可编辑输入框：输入网址后回车访问新页面（自动补 https://，localhost/127.0.0.1 自动用 http），
   Esc 还原当前地址；标签、刷新、外部打开保持不变
2、左侧菜单栏与导航栏支持右键菜单：重命名 / 添加菜单栏 / 删除；导航项额外支持删除导航栏
3、右键菜单复用顶栏同一套动作，菜单栏右键不再显示无关的「移到左侧栏」
""",
    "v2.3.0":
"""
链接工具改为原生内嵌浏览器 + 顶栏与品牌优化：
1、「链接打开」工具不再调用系统默认浏览器：Windows 窗口模式下在内容区嵌入原生 WebView2，
   目标网页作为顶层文档加载，不再受 X-Frame-Options / CSP 的内嵌限制（Bing、Google 等可直接访问）
2、浏览器的多标签、地址栏、刷新、外部打开兜底全部保留；原生控件不可用或服务模式下自动回退 iframe
3、新增浏览器专用 WebView2 profile（data/browser-webview2），登录 Cookie 跨重启保留
4、左侧导航栏收缩后顶部保留「破」字，点击即可展开侧栏
5、顶部菜单行高度统一为 38px（与「破晓工作台」品牌行等高），导航行保持 32px
""",
    "v2.2.5":
"""
工具卡交互升级 —— 右键菜单 / 首页置顶 / 拖拽排序：
1、修复工具卡 hover 时蓝色描边被相邻卡片吞没：工具网格外层加负 margin + 内 padding，让 hover 描边完整露出
2、工具卡右键菜单（分组 8 项）：加入首页 / 移除首页、打开所在文件夹、改名称、改路径、改运行方式、改启动命令、删除工具、查看属性；置灰（不可用）工具也能弹出菜单
3、首页新增「置顶工具」区：右键「加入首页」的工具出现在首页，点击直接启动，hover 出现 × 可移除；已删工具自动剪枝
4、工具卡支持拖拽调整网格内顺序（按住卡片拖动到目标位置松手，顺序即时持久化；双向互换均生效）
""",
    "v2.2.4":
"""
界面布局重构 + 程序内更新安装 + 关闭行为单选：
1、整个界面切分为左右两列：左侧为整列通高的菜单导航栏，右侧为「顶栏 + 导航栏 + 内容区」；
   顶栏原品牌区（logo / 版本号 / 已连接状态）移除，「破晓工作台」文字并入左侧导航栏顶部（取代「我的菜单」）
2、更新检查支持程序内一键下载安装：检测到新版本后自动筛选 GitHub Release 的 Windows 安装包，
   下载到应用 updates/ 目录（SSE 实时进度），点「立即安装」启动 Inno 静默安装并自动退出应用完成更新；
   非 Windows 平台仍提供手动下载链接
3、通用设置「关闭后进入最小化」改为单选组：关闭时退出程序 / 关闭时最小化到托盘（互斥，即时生效）
""",
    "v2.2.3":
"""
侧栏、窗口与双屏体验修正：
1、左侧菜单栏移除小型下拉箭头：整行菜单按钮即展开/收缩开关——点击展开其下导航栏并上架到顶栏，再次点击即收缩（不跳页）
2、最大化状态下按住顶栏空白区拖动：先还原到全屏前尺寸再跟随鼠标移动（光标横向位置保持不变），单击不会误还原
3、修复双屏最大化跑屏：目标显示器由 MonitorFromWindow 直接读取窗口当前所在屏工作区，副屏最大化留在副屏
4、app.env / window.get_rect 附带几何驱动的最大化状态，页面重载后顶栏图标与拖拽行为仍准确
5、README 补充工具管理「启动方式下拉」实景截图并同步交互说明
6、Windows 安装包排除运行时生成的 WebView2 缓存 data\\ 与 daybreak.log，避免把验证机状态打进发行包
""",
    "v2.2.2":
"""
顶栏与侧栏交互优化：
1、顶栏菜单栏按钮悬停时在右侧浮现「×」，点击即把该菜单栏移回左侧导航栏（等价于右键「移到左侧栏」，不必再右键）
2、左侧菜单导航栏与右侧内容区的滚动条滑块全部隐藏 —— 滚轮 / 触控板滚动照常，不再有多余的竖条占位
3、顶栏展开后的导航栏行下沉到内容区顶部（左侧导航栏右侧），不再横跨整窗压住侧栏上方；同时压缩高度（40px → 32px），按钮间距同步收紧
""",
    "v2.2.1":
"""
窗口交互与清理优化：
1、顶栏中部空白区（菜单按钮右侧 → 窗口控件之间）新增拖动垫片，按住即可拖动窗口；菜单按钮之间的缝隙仍不可拖，避免误拖
2、左侧菜单导航栏右边缘可左右拖动拉伸宽度（180~480px，宽度持久化保存）
3、窗口恢复 Windows 原生式缩放：左/右/下三条边 + 四个角均可拖动拉伸，保留最小尺寸 960×600（不再拉成固定大小）
4、取消右上角「工作台设置」按钮 —— 左下角侧栏「管理菜单」已是同一入口，顶栏只留原生窗口控件
5、清理旧版本打包产物与构建缓存，释放约 1.2GB 磁盘占用
""",
    "v2.2.0":
"""
界面结构改版：左侧导航栏 + 顶栏按需上架（顶栏回归清爽）：
1、新增左侧导航栏：全部自定义菜单栏常驻左侧（文件夹式），点箭头可展开/收缩该菜单下的导航栏列表；整栏可一键收起为图标条（状态本地保存，刷新保持）
2、顶栏默认只保留「首页」——用户菜单默认不再挤在顶栏，需要时从左侧点一下"上架"
3、点左侧的菜单栏或任一导航栏 → 该菜单自动回归到顶栏并展开其导航行，同时打开对应工具画布；顶栏按钮上加图钉标记表示已上架，右键可「移到左侧栏」收回
4、工具管理里添加工具成功后自动收起设置弹框、刷新左侧/顶栏导航，并直接跳到该「菜单 / 导航」的工具画布（不用再手动点一遍）
5、左侧栏底部「管理菜单」直达工作台设置的菜单栏管理页
""",
    "v2.1.4":
"""
拖拽根因修复 + 桥接服务架构瘦身（去掉整套 Web 框架，安装包再小一圈）：
1、修复「在界面任意位置按住鼠标滑动就把整个窗口带走」的真正根因：无边框窗口下 pywebview 默认开启 easy_drag，会向页面注入一段全局 mousedown 拖窗脚本——任何位置按下都是拖窗口，且它的 mousemove 监听在 mouseup 丢失时会残留。现已关闭（easy_drag=False），窗口只由顶栏拖动；顺带恢复内容区文本可选中（此前 pywebview 默关注入全局 user-select:none，输入框外一律无法框选）
2、桥接服务从 FastAPI + uvicorn + WebSocket 换成标准库实现（ThreadingHTTPServer + SSE）：命令走 POST /api/rpc，事件（菜单/设置/快捷键变更）走 GET /api/events，协议信封不变，前端调用点零改动
3、随之移除 fastapi / starlette / uvicorn / websockets 及其传递依赖（pydantic、pydantic-core、anyio、sniffio、watchfiles、httptools、h11、click、uvloop）——服务端第三方依赖归零，冷启动少一段 uvicorn 初始化
4、端口、token 鉴权、静态托管 + SPA 兜底行为保持不变；新增 /api/ping 轻量健康检查供托盘与冒烟脚本使用
""",
    "v2.1.3":
"""
功能瘦身：移除系统固定菜单栏及其全部内置面板，工作台回归「可配置菜单 + 一键启动本机工具」：
1、删除五个固定功能面板：AI 对话 / 终端管理 / 编解码 / 汉英翻译 / 临时笔记（页面、路由、子窗口内容、首页与托盘入口一并移除），顶栏固定菜单只剩「首页」
2、工作台设置同步精简：移除 AI模型设置 / 翻译设置 / 终端设置 三个页签
3、后端删除 ai_service / ai_config / translate_service / codec_service / shell_service / ssh_service 及 fanyi.py / encryption.py，WebSocket 命令 66 → 39 条
4、依赖收敛：移除 openai / requests / beautifulsoup4 / zhipuai / paramiko，安装包进一步变小
5、快捷键槽位去掉「固定菜单栏」分组（回到面板 / 动态菜单 / 导航 / 工具 不受影响）
""",
    "v2.1.2":
"""
顶栏拖拽修复 + 安装包瘦身（体积 67.6MB → 54.6MB，约 −19%）：
1、修复「在主内容区（如临时笔记）滑动鼠标就把整个窗口带走」：顶栏拖拽的全局监听器此前只在 mouseup 里拆除，一旦 mouseup 丢失（窗口外松手 / pointercancel / 失焦 / 切后台）就会永久残留，之后在笔记区任何滑动都被算作「继续拖窗口」。现在拆除逻辑幂等化，并补 pointercancel / blur / visibilitychange 兜底，且移动时检测到左键已松开立即拆除
2、顶栏拖拽热区收窄：菜单按钮行与右侧控件行整块不再参与窗口拖动（此前按钮之间的 flex 间隙也放行，想点菜单常点进缝里变成拖窗口），仅品牌区与真空白可拖
3、安装包瘦身：移除 dashscope / chardet / pycryptodome 三个零引用依赖，排除 Pillow 用不到的 AVIF、FreeType、WebP 编解码插件（12.8MB → 2.8MB），logo 由 1024px 压到 128px（2.0MB → 55KB）
4、修复 SSH 终端在官方安装包中不可用：paramiko 此前从未进入依赖清单，打包后静默降级为「未安装」；已补入并验证打包完整
""",
    "v2.1.1":
"""
启动性能优化（双击到界面可用 5.0s → 约 3.0s，同机实测）：
1、打包方式 onefile → onedir：去掉每次启动把 394 个文件 / 63MB 解压到 %TEMP% 的开销（实测独占 3.0s，且每个文件都要过杀软实时扫描）；顺带不再残留 _MEI 临时目录、进程数减半（无 bootloader 父进程）
2、WebView2 改用持久化 profile（data/webview2-<版本>）：不再每次启动重建临时缓存目录（减少数百个缓存文件写入与扫描）；目录带版本后缀，升级自动换新，避免旧 index.html 缓存导致界面不更新。注：对启动耗时本身贡献很小（~0.03s，噪声级），剩余 1.2s 主要是 WebView2 环境/浏览器进程创建，非缓存可比
3、新增单实例守卫（命名互斥量）：重复双击不再起第二个完整实例（约 1.4s 内退出），而是唤回已有窗口并置前
4、安装包与 zip 分发包随产物改为目录结构：安装包递归安装 _internal/，zip 解压得到单一文件夹（README 在内）
""",
    "v2.1.0":
"""
窗口形态定版（合并 2.0.19 + 2.0.20 全部成果）：
1、窗口尺寸固定为主屏工作区的 80% 并居中，取消边缘/角落拖拽拉伸（resizable=False + 尺寸钳制双保险），仅保留 最大化/还原 与关闭；顶栏拖动移动、双击最大化保留
2、修复点击左上角品牌区黑屏/白屏（2.0.19 回归）：WM_SETREDRAW 挂起只作用于顶层窗体、单击（位移 < 3px）不发任何窗口命令、禁止 logo 图片原生拖拽（其会吞掉 mouseup 导致重绘永不恢复）
3、顶栏信息精简：移除底部「就绪 · 破晓工作台 / 已连接」整行，连接状态移到顶栏版本号右侧（在线/重连中/连接中/未连接 + 图标），主内容区多出 28px
4、版本号改为椭圆胶囊样式（强调色浅底 + 同色系文字）
5、Windows 边框拖拽闪烁根治：拖拽期间挂起重绘、收尾一次性刷新 + 3s 看门狗；打包版 SetWindowSubclass 失败自动走 SetWindowLongPtrW 兜底（关闭后最小化 / 背景色同步 / MinimumSize 归一化在 exe 真正生效）；钩子全失败时 SetClassLongPtrW 类画刷兜底露底色；前端几何按实测 RTT 自适应节流
""",
    "v2.0.20":
"""
窗口形态与顶栏信息精简：
1、窗口尺寸固定为主屏工作区的 80% 并居中，取消边缘/角落拖拽拉伸（后端 resizable=False + 尺寸钳制双保险），仅保留 最大化/还原 与关闭
2、修复点击左上角品牌区黑屏/白屏：v2.0.19 的 WM_SETREDRAW 挂起会冻死 WebView2 合成，现改为只挂起顶层窗体、单击（位移<3px）不发任何窗口命令，并禁止 logo 图片原生拖拽（其会吞掉 mouseup）
3、移除底部状态栏（「就绪 · 破晓工作台」/ 已连接），连接状态移到顶栏品牌区版本号右侧（在线/重连中/连接中/未连接 + 图标）
4、版本号改为椭圆胶囊样式（单一强调色浅底 + 同色系文字），品牌区两行结构：标题 / 版本号 + 连接状态
""",
    "v2.0.19":
"""
Windows 边框拖拽拉伸闪烁根治：
1、拖拽/拉伸开始时挂起窗口及 WebView2 子窗口重绘（WM_SETREDRAW），结束时补发最终几何再一次性整体刷新，消除「外框已变、内容未合成」的露底闪烁；附带 3s 看门狗，页面崩溃/WS 断线也不会让窗口永久冻结
2、frozen（打包 exe）下 Win32 消息钩子失败修复：SetWindowSubclass 静默失败时自动改走 SetWindowLongPtrW(GWLP_WNDPROC) 兜底，关闭后最小化 / 背景色同步 / MinimumSize 归一化在打包版真正生效
3、背景色兜底不依赖钩子：钩子两条路径都失败时改 SetClassLongPtrW(GCLP_HBRBACKGROUND) 设置窗口类画刷，露底条仍与主题同色（不再白闪）
4、前端拖拽按实测 RTT 自适应节流（RTT>16ms 降频给 WebView2 留合成时间），onMove/onUp 共用同一几何公式，收尾补发最终位置保证窗口精确停在光标处
""",
    "v2.0.18":
"""
窗口体验三项优化：
1、顶栏左上/右上角新增 14×14 斜向拉伸区（紧贴顶栏正下方；hover 斜纹提示，与下缘角落同构；仅窗口形态渲染角落手柄）
2、拖拽拉伸闪烁根因修复：显示器信息 30s 缓存（免每帧枚举）、几何不变帧 no-op 免 Win32 重入、MinimumSize 按窗口显示器缩放等比归一（消除 >100% 缩放回跳）、流式 SetWindowPos 去 SWP_SHOWWINDOW
3、顶栏品牌区展示版本号（单一来源 update_service.APP_VERSION 经 app.env 下发；不可用/旧桥接不渲染）
""",
    "v2.0.17":
"""
Windows 安装/卸载界面中文化 + 修复下边框拉伸闪烁晃动：
1、安装程序（win-setup.exe）向导与卸载对话框改为简体中文（Inno 官方中文语言文件入库，单一语言无选择页）
2、修复下边框上压缩时的窗口闪烁晃动：
  - 流式几何应用（顶栏拖拽/边缘拉伸）不再每帧 ShowWindow（消除 60fps 重绘闪动）
  - 窗体背景色随主题同步（拉伸时 WebView2 渲染间隙露出的条带与页面同色，白闪不可见）
  - 拖拽/拉伸流「至多一笔在途」背压（慢 RTT 下平滑合并而非成批追帧）
  - 已知限制：Alt+F4/任务栏X 的「关闭后进入最小化」拦截本版本未生效（frozen 环境 Win32 子类待攻关），
    此两条路径保持旧语义（关窗=退出）；顶栏 X 按钮的关闭后最小化正常
""",
    "v2.0.16":
"""
修复拖动主窗口延迟与左右晃动：
1、顶栏拖拽 / 边缘拉伸的窗口几何应用不再串行等待 120ms 落定（旧版每笔 move/resize 等 120ms → 拖动被限速到 ~8Hz 明显滞后；滞后引发的补偿振荡即「左右晃动」；同时拖拽流堵满命令队列导致其他命令如 tool.grid 排队超时（界面「加载失败: cmd tool.grid timeout」））
2、直接 Win32 SetWindowPos 为同步调用，连发安全无吞包，拖拽恢复 60fps 跟手；120ms 落定仅保留给 最大化/还原 等一次性状态变更
""",
    "v2.0.15":
"""
新增「关闭后进入最小化」通用设置：
1、工作台设置 → 通用设置 → 窗口：新增「关闭后进入最小化」开关（config/settings.json 持久化，切换即时生效无需重启）
2、开启后：顶栏关闭（×）/ Alt+F4 → 窗口最小化并驻留托盘（进程不退出），可经托盘菜单「打开…」唤回；托盘「退出破晓工作台」始终为真正退出
3、托盘「打开…」菜单项优先唤回已有窗口（最小化驻留态），无窗口时回退浏览器打开（旧行为）
4、X 按钮提示随设置动态显示（关闭=退出 / 最小化到托盘）
""",
    "v2.0.14":
"""
性能与多屏优化：
1、混合 DPI 多屏修复：窗口移动/最大化/边缘拉伸改 per-monitor scale 精确坐标模型（主屏基准虚拟桌面），不同缩放比例的双屏之间拖窗口不再漂移（v2.0.10 已知限制的根治）；move/resize 一并改原子 SetWindowPos
2、托盘启动全后台化：pystray/Pillow 导入与图标渲染不再占主线程，窗口启动提速 0.2–0.5s
3、启动计时：各阶段耗时（bootstrap/uvicorn/窗口）打 [perf] 行进日志，为后续启动优化建立数据基线
4、CI 增加测试门禁：全量 pytest + 前端构建先行，5 个平台构建 job 依赖其通过
""",
    "v2.0.13":
"""
全面清理：移除已退役的旧版功能痕迹
1、删除过时的《React_TS_UI 重构方案》设计文档（描述的旧 tkinter 架构与 C2 协议已随 v2.0.0 架构重构退役）
2、更新记录面板移除 v1.x 旧版条目（ tkinter 单体时期的发布记录），现仅保留 v2.0.x 及以后
3、.gitignore 清除旧运行时产物规则残留
（功能本身早已在 v2.0.0 架构重构中移除，本版清理的是文档/记录残留）
""",
    "v2.0.12":
"""
轻量优化与稳健性修复（行为不变）：
1、临时笔记行号槽改增量更新（旧版每次击键全量重建全部行号 DOM，长笔记卡顿）—— 行数/主题/字号变化才重建，光标移动仅 O(1) 交换高亮
2、下载链接改 1MB 分块流式写盘（旧版整文件读入内存再写，几百 MB 工具顶等量内存峰值）；失败自动清理残留部分文件
3、AI 会话键上限 50（LRU 淘汰）—— 托盘常驻数天内存有界
4、桥接 10s 未就绪时窗口模式不再开空白窗口（降级浏览器 + 明确日志）；服务模式补告警
""",
    "v2.0.11":
"""
轻量优化（内存/CPU/磁盘卫生，行为不变）：
1、daybreak.log 改滚动日志（单文件 ≤5MB、留 2 份备份，磁盘占用封顶 ~15MB）——托盘常驻跑数天不再无限增长；stdout/stderr 统一经 logging 落轮转文件
2、WS 总线每连接待处理命令设上限（512，超出拒收回 WS_QUEUE_FULL）——异常客户端/慢命令堆积时内存有界
3、WS 帧上限校验快路径（普通小帧免 utf-8 编码分配，降 CPU 微开销）
""",
    "v2.0.10":
"""
1、最大化/还原改为几何驱动（幂等自愈）：不再依赖状态标志——页面重载、任务栏最小化往返、最大化中手动改大小后，按钮依旧可靠（v2.0.9 起第二次点击失效的根因）
2、最小化按钮图标修正为「—」（原斜箭图标易误认为放大）；最大化=⤢、还原=叠方
3、窗口边缘全向拉伸：左/右/下边缘任意位置 + 左下/右下角均可拖动调整大小（原仅右下角）；最大化中拖边缘自动还原后拉伸；最小 960×600 双保险钳制
""",
    "v2.0.9":
"""
1、Windows 安装程序（Inno Setup）：Release 新增 win-setup.exe 资产，安装时可自选路径（默认安装到当前用户目录，免管理员），含 开始菜单/桌面快捷方式、卸载项、装后可选立即运行；原 zip 绿色版保留
2、顶栏右侧新增 最小化 按钮（-），窗口控件序 最小化/最大化·还原/关闭
3、修复 v2.0.8 最大化卡死 bug：第二/三次点击最大化无效果（显示器枚举回调参数错位致工作区计算恒失败 + 原生/手动状态失步）；现最大化走原生状态转换 + 工作区钳制、还原走原生 restore，多次切换稳定
4、移除顶栏主题切换按钮：主题统一在「工作台设置 → 通用设置 → 外观」配置，顶栏 Logo 自动跟随深浅色
""",
    "v2.0.8":
"""
1、无边框窗口形态：移除 exe 原生标题栏（全平台窗口形态统一），窗口观感回归 web 自定义顶栏
2、顶栏右侧（主题切换右边）新增 最大化/还原 + 关闭 X 按钮：X 关闭整个应用（与托盘「退出破晓工作台」同义）
3、顶栏品牌区/栏间隙 按住拖动可移动窗口、双击最大化（模拟原生标题栏行为）；右下角小三角可拉伸缩放窗口（最小 960×600）
4、新增 WS 命令：app.env（窗口形态探测）/ app.quit（退出进程）/ window.get_rect / window.move / window.resize / window.maximize（Windows 手动工作区版最大化，避开无边框盖任务栏）
5、浏览器 / 服务形态顶栏保持原样（不渲染窗口控件）
""",
    "v2.0.7":
"""
1、移除悬浮球功能：原生 Win32 置顶球、ball.get_state / ball.set_topmost / ball.set_hidden 命令与 ball.state 事件、设置页「悬浮球」开关（置顶/隐藏）、全局快捷键 ball:show（显隐切换）、托盘「显示悬浮球」项、config/ball_pos.json 位置持久化全部移除
2、快捷键旧数据自动迁移：旧版本 config/shortcuts.json 中的 ball:show / ball:hide 条目在读取时静默丢弃，无需手工清理
3、设置「其他设置」标签页（仅含悬浮球）一并移除；界面与托盘回归纯工作台形态
""",
    "v2.0.6":
"""
1、悬浮球统一为「全局球」：屏幕上的悬浮球只保留 bridge 进程运行的原生置顶球一颗（可拖动到屏幕任意位置、位置记忆、跟随系统深浅色主题、左键聚焦主应用窗口）
2、球外观换回用户选定的「完整 Logo 徽标」（深色系统用藏青徽标、浅色系统用米白徽标；v2.0.5 的简化球图标降为兜底）
3、移除页内 web 悬浮球及其快捷面板（页面/工具快启/子窗口）：应用窗口内不再有第二颗球，避免双球混淆
4、左键聚焦增强：球窗口加 WS_EX_NOACTIVATE 不再抢占焦点，点球即把主窗口拉到前台（前台锁下多次重试 + 最小化/还原破锁），焦点不会停在球上
5、设置页「悬浮球」开关与全局快捷键 ball:show 语义收敛为控制这一颗全局球
""",
    "v2.0.5":
"""
1、悬浮球改造：全新简化球图标（藏青 / 米白双主题，大号交叉工具、无小齿轮）；球体自动跟随 Windows 系统深浅色主题切换
2、悬浮球左键：窗口形态下改为聚焦 / 还原主应用窗口（服务形态仍开浏览器），不再多开浏览器界面
3、修复悬浮球右键菜单闪烁 / 状态错乱：多条触发路径统一收敛为单一 400ms 去抖 toggle
4、修复悬浮球拖拽卡顿：改为直接移动 + 表面重提交（不再逐次重建窗口），抓取区扩大（点球边缘也能抓起）
5、修复悬浮球拖到右下角越屏 + 重启后位置弹回默认位：拖拽钳制按窗口全宽修正，启动越界钳制改为保留用户位置，拖拽中周期落盘
6、说明：v2.0.4 起 exe 已内置「破晓」图标（已验证嵌入）；若资源管理器中仍显示旧的默认图标，为 Windows 图标缓存所致——换一个新文件夹解压（或清理图标缓存 / 重启资源管理器）即可显示新图标
""",
    "v2.0.4":
"""
1、Windows 图标修复：exe 文件图标 / 窗口标题栏 / 任务栏 / 资源管理器均换成「破晓」系统 Logo（此前为 Python 打包默认图像）
2、浅色模式 Logo 统一：顶栏左上角 Logo 与浏览器标签 favicon 在浅色主题下改用浅色 Logo（深色主题沿用深色 Logo，与悬浮球一致）
3、修复打包版悬浮球 / 托盘在 zip 目录运行时显示手绘兜底图标的问题：改为读取内置真 Logo
""",
    "v2.0.3":
"""
1、新增窗口形态（Windows 打包默认）：双击 exe 直接弹出原生应用窗口（WebView2 渲染，与浏览器界面同款），关闭窗口即退出；托盘 / 悬浮球与窗口共存
2、--service 参数（或窗口引擎不可用时）回退旧形态：常驻服务 + 自动打开默认浏览器，行为同 v2.0.2
3、Windows 包内置 pywebview / pythonnet / WebView2 interop DLL；macOS / Linux 包窗口引擎缺失时自动降级浏览器形态
""",
    "v2.0.2":
"""
1、修复打包版启动后不自动打开浏览器：exe 启动约 1 秒后自动用默认浏览器打开界面地址（开发态不受影响；失败时日志打印手动地址）
2、修复原生悬浮球不可见：位置越界（旧配置 / 换屏 / 默认值越界）时自动钳制到主屏工作区右下角；仓库默认位置改为 (1860, 940)
3、Windows 包内置 pywin32（悬浮球渲染走 win32gui 快速路径）；win32gui 缺失提示只打一次，不再逐帧刷日志
""",
    "v2.0.1":
"""
1、工作台设置左侧导航拆分：新增「通用设置」（默认打开，深色/浅色/跟随系统主题切换），菜单栏管理、导航栏管理、工具管理各自独立成页（新增行置顶 + 列表管理），工具画布移除「← 返回」
2、子窗口体验：双击标题栏 / ⛶ 按钮全屏（工作台设置同），修复子窗口被设置弹窗遮挡的层级问题
3、悬浮球新增「页面」组：一键打开 6 个系统页子窗口（首页/AI 对话/终端管理/编解码/汉英翻译/临时笔记）；修复窗口缩小时球坐标越界
4、快捷键支持任意键（可不带 Ctrl，如 K / F5 / 空格或修饰键组合）；悬浮球显示/隐藏合并为单一 toggle 键
5、重命名美化：菜单栏/导航栏重命名改用全局模态对话框（Enter 确定 / Esc 取消），替换原生 prompt；菜单与导航右键新增「添加菜单栏」直达设置
6、终端管理：点击输出区不再抢占输入框焦点，复制结果更顺手
7、性能：页面级懒加载拆分主包（~305KB），移除未使用的 react-markdown 依赖
8、「更新设置」菜单项更名「更新检查」
""",
    "v2.0.0":
"""
1、架构重构：React + TypeScript + Vite 前端 + FastAPI/uvicorn WebSocket 桥（单进程 127.0.0.1:8765），替代旧版 tkinter 单体
2、新增原生悬浮球：圆形 logo 球 + 透明边缘、右键展开/收起菜单、拖拽移动自动保存位置、置顶/隐藏、托盘快捷唤起
3、AI 对话支持多模型管理（OpenAI 兼容 / 智谱 / Ollama / 自定义模型），改配置即时生效无需重启；本地 LLM 路由（Free LLM API）超时加固与错误诊断提示
4、新增 GitHub 更新检查：对比本地版本与仓库 latest Release；更新记录面板
5、新增跨平台打包：Windows 单文件可执行程序；macOS / Linux 由 GitHub Actions 构建并附到 Release
""",
}


def get_update_record_content() -> dict:
    """返回 {版本号: 说明文本}（Web 更新记录标签页数据源）。"""
    return _VERSIONS
