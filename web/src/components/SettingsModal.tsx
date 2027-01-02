import { Fragment, useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useNavigate } from "react-router";
import { X, Plus, Trash2, Pencil, Maximize2, Minimize2, RefreshCw, FolderOpen, Wrench, Download, Star, Menu, List, Settings, Sun, Moon, Monitor, ImagePlus, Bot, Eye, EyeOff, Copy, Save, Activity, PlugZap, Sparkles, Package, Brain, ChevronRight, Globe, Archive } from "lucide-react";
import { sendCommand, subscribeEvent } from "../services/ws";
import { KnowledgeManagerModal, SkillLibraryModal, McpManagerModal, SubagentManagerModal, PluginLibraryModal } from "../features/workflow/managers";
import { MemoryManagerModal } from "../features/workflow/MemoryManager";
import { AboutDialog } from "./AboutDialog";
import { ToolIcon } from "./ToolIcon";
import { useToast } from "./toast";
import { useSettingsModal } from "../store/settingsModal";
import { useMenuStore } from "../features/menu/store";
import { BROWSER_HOME_URL } from "../features/browser/store";
import { ProfileManager } from "../features/browser/ProfileManager";
import { ExtensionManager } from "../features/browser/ExtensionManager";
import { confirmLeaveWorkflow } from "../features/workflow/store";
import { useTheme } from "../theme/ThemeProvider";
import type { ThemeChoice } from "../theme/ThemeProvider";
import { promptOpen, usePromptStore } from "./PromptDialog";
import { confirmOpen } from "./ConfirmDialog";
import { useDraggable } from "../hooks/useDraggable";
import { useResize } from "../hooks/useResize";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { SearchInput, IconButton } from "../ui";
import "./SettingsModal.css";

export type TabKey = "general" | "menus" | "navs" | "tools" | "llm" | "skills" | "mcps" | "knowledge" | "subagents" | "plugins" | "memory" | "browser" | "backup" | "update";

const FILL_TABS: ReadonlySet<TabKey> = new Set<TabKey>(["skills", "mcps", "knowledge", "subagents", "plugins", "memory", "tools", "browser", "backup", "update"]);

type LlmConfig = {
  provider: string;
  base_url: string;
  api_key: string;
  model: string;
  display_name?: string;
  model_display?: string;
  temperature: number;
  max_tokens: number;
  max_input_tokens?: number;
  reasoning_effort?: string;
  /** 该模型可选的思考档位（low / medium / high 等）；空列表表示不限制 */
  reasoning_efforts?: string[];
  protocol?: string;
  system_prompt: string;
  enabled: boolean;
};

type LlmVendor = {
  id: string;
  name: string;
  provider: string;
  protocol: string;
  base_url: string;
  api_key: string;
};

type LlmModelEntry = {
  id: string;
  name: string;
  provider: string;
  base_url: string;
  api_key: string;
  model: string;
  display_name?: string;
  /** 供应商名称（卡片大标题；留空回落模型名 name） */
  vendor_name?: string;
  /** 归属的供应商 ID（指向 vendors 集合；空 = 未归属，按 Base URL 兜底分组） */
  vendor_id?: string;
  temperature: number;
  max_tokens: number;
  max_input_tokens?: number;
  reasoning_effort?: string;
  /** 该模型可选的思考档位（low / medium / high 等）；空列表表示不限制 */
  reasoning_efforts?: string[];
  protocol?: string;
  /** 该模型支持图片输入（视觉理解）；勾选后 Agent 对话才能附加图片 */
  vision?: boolean;
  system_prompt: string;
};

type ModelEditDraft = Partial<Omit<LlmModelEntry, "max_tokens" | "max_input_tokens">> & {
  max_tokens?: number | "";
  max_input_tokens?: number | "";
};

type LlmListResult = {
  enabled: boolean;
  active_id: string;
  vendors: LlmVendor[];
  models: LlmModelEntry[];
};

/** 思考档位选项（与后端 llm_service._REASONING_EFFORTS 保持一致） */
const MODEL_REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 供应商分组：独立供应商实体出卡（可 0 模型）；未归属模型按归一化 Base URL 兜底分组 */
interface ProviderGroup {
  key: string;
  /** 归属的供应商 ID；"" = Base URL 兜底组 */
  vendorId: string;
  /** 供应商实体名称（实体组用；兜底组为空，回落组内 vendor_name / 主机名） */
  vendorName: string;
  provider: string;
  baseUrl: string;
  models: LlmModelEntry[];
}

/** 分组 key 归一化：去尾斜杠 + 小写，避免"仅尾斜杠 / 主机名大小写差异"被拆成两张卡片；
 *  空 base_url 仍按 provider 各自成组。卡片渲染 / editingGroupId 匹配均使用 g.key，保持一致。 */
function providerGroupKey(m: Pick<LlmModelEntry, "base_url" | "provider">): string {
  const raw = String(m.base_url ?? "").trim();
  if (!raw) return `__empty__${m.provider}`;
  return raw.replace(/\/+$/, "").toLowerCase();
}

/** 供应商实体 key */
function vendorGroupKey(vendorId: string): string {
  return `v:${vendorId}`;
}

/** 卡片列表 = 供应商实体卡（0 模型也出卡）+ 未归属模型的 Base URL 兜底组 */
function buildProviderGroups(models: LlmModelEntry[], vendors: LlmVendor[] = []): ProviderGroup[] {
  const groups = new Map<string, ProviderGroup>();
  const order: string[] = [];
  const ensure = (g: ProviderGroup) => {
    if (!groups.has(g.key)) {
      groups.set(g.key, g);
      order.push(g.key);
    }
    return g;
  };
  // 1) 供应商实体：即使 0 个模型也出卡片
  for (const v of vendors) {
    ensure({
      key: vendorGroupKey(String(v.id ?? "")),
      vendorId: String(v.id ?? ""),
      vendorName: String(v.name ?? "").trim(),
      provider: String(v.provider ?? "custom"),
      baseUrl: String(v.base_url ?? ""),
      models: [],
    });
  }
  // 2) 模型先挂到其归属供应商组（供应商不存在则落入兜底）
  const owned = new Set<string>();
  for (const m of models) {
    const vid = String(m.vendor_id ?? "").trim();
    if (vid && groups.has(vendorGroupKey(vid))) {
      ensure(groups.get(vendorGroupKey(vid))!).models.push(m);
      owned.add(m.id);
    }
  }
  // 3) 未归属模型回落 Base URL 分组
  for (const m of models) {
    if (owned.has(m.id)) continue;
    const key = providerGroupKey(m);
    ensure(
      groups.get(key) ?? {
        key,
        vendorId: "",
        vendorName: "",
        provider: String(m.provider ?? "custom"),
        baseUrl: String(m.base_url ?? "").trim(),
        models: [],
      },
    ).models.push(m);
  }
  return order.map((k) => groups.get(k)!);
}

/** 提取 Base URL 的主机名（先补协议再取 hostname；失败则回落到首段） */
function baseUrlHost(baseUrl: string): string {
  if (!baseUrl) return "";
  const full = /^https?:\/\//i.test(baseUrl) ? baseUrl : `http://${baseUrl}`;
  try {
    return new URL(full).hostname;
  } catch {
    return baseUrl.split("/")[0] ?? "";
  }
}

/** 组卡片标题：供应商实体名 → 组内任一非空 vendor_name → Base URL 主机名 → 未命名供应商 */
function groupVendorName(g: ProviderGroup): string {
  if (g.vendorId) {
    if (g.vendorName) return g.vendorName;
    const host = baseUrlHost(g.baseUrl);
    return host || "未命名供应商";
  }
  const vn = g.models.find((m) => String(m.vendor_name ?? "").trim());
  if (vn?.vendor_name) return String(vn.vendor_name).trim();
  const host = baseUrlHost(g.baseUrl);
  return host || "未命名供应商";
}

type McpInfo = { endpoint?: string; token?: string; tools?: string[]; tool_count?: number };

/** 默认浏览器首页 URL 归一化：补协议、兼容 // 与 localhost；空串回落默认首页 */
function normalizeHomeUrl(raw: string): string {
  const s = raw.trim();
  if (!s) return BROWSER_HOME_URL;
  if (/^(https?|file|about|data|mailto|ftp):/i.test(s)) return s;
  if (s.startsWith("//")) return `https:${s}`;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(s)) return `http://${s}`;
  return `https://${s}`;
}

/** 更新检查的固定 GitHub 仓库（「更新设置」已无仓库配置 UI；
 *  必须与 bridge/update_service.DEFAULT_REPO 保持一致 —— 后端回退链的最终兜底）。 */
// 更新源 → 仓库（GitHub 为主，Gitee 为镜像；与 bridge/update_service.py 默认值一致）
const UPDATE_REPOS = {
  github: "Lusensec/Daybreak-Deck",
  gitee: "lusensec/Daybreak-Deck",
} as const;
type UpdateSource = keyof typeof UPDATE_REPOS;
const UPDATE_REPO = UPDATE_REPOS.github;

interface MenuInfo {
  name: string;
  menu_path: string;
  menu_color: string;
  navigation_bar_name: string[];
  tool_count: number;
}

interface ToolInfo {
  工具名称: string;
  工具路径: string;
  启动方式: string;
  工具命令: string;
  /** 工具级图标文件名（空/缺失 = 默认箱子图标） */
  图标?: string;
  /** 所属导航栏名（新模型：结构即数据，list_tools 展平回带） */
  nav?: string;
}

// 工具管理提供的启动方式（按需求去掉「下载链接」；后端仍兼容历史数据）
const RUN_TYPES = ["直接打开", "命令行打开", "文件夹打开", "链接打开"];

/** 代理测试结果 → 人话（成功显示出口 IP；失败按 error_kind 归类） */
function proxyResultText(r: {
  ok: boolean; status?: number; ms?: number; exit_ip?: string | null;
  error?: string; error_kind?: string;
}): string {
  if (r.ok) {
    const ip = r.exit_ip ? ` · 出口 IP ${r.exit_ip}` : "";
    return `已连通 · HTTP ${r.status ?? "?"} · ${r.ms ?? "?"}ms${ip}`;
  }
  const kind = r.error_kind || "";
  const map: Record<string, string> = {
    refused: "连接被拒——代理可能未启动或端口不对",
    timeout: "连接超时——代理不通或目标不可达",
    dns: "DNS 解析失败",
    unreachable: "网络不可达",
    auth: "代理认证失败（407）",
    bad_input: "输入不完整",
    http_status: `HTTP ${r.status ?? "?"}`,
    error: r.error || "未知错误",
  };
  return `未连通：${map[kind] || r.error || "连接失败"}`;
}

/**
 * 工作台设置模态框（可拖拽/单向拉伸，右侧按钮 / 首页卡 点击打开）。
 * 标签页：
 *  通用设置（默认打开页） → 菜单栏管理 → 导航栏管理 → 工具管理 → 更新检查
 *  - 菜单栏管理页：菜单栏列表（行点击选中 / 改名 / 删除）+ 新增菜单栏行
 *  - 导航栏管理页：菜单栏下拉（选归属）+ 导航列表（行点击选中 / 改名 / 删除）+ 新增导航行
 *  - 工具管理页：菜单/导航 双下拉 + 新增表单 + 按导航过滤列表；改名删除亦可走顶栏右键菜单
 * 数据刷新：订阅 menu.changed 自动重载。
 * v2.1.3：AI 模型设置 / 翻译设置 / 终端设置 三个页签随对应功能面板一并移除。
 */
export function SettingsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [tab, setTab] = useState<TabKey>("general");
  /** 左侧分类导航的搜索词（仅按分类名称过滤，不改变当前页签） */
  const [tabQuery, setTabQuery] = useState("");
  const railRef = useRef<HTMLElement | null>(null);
  // 原生浮动子窗口内渲染（URL 恒带 ?float=1，float_service._build_url）：
  // 面板铺满窗口、顶行压到 --top-row-h，去掉「窗中弹窗」的遮罩/圆角/留白
  const [floatMode] = useState(() => new URLSearchParams(window.location.search).has("float"));
  const navigate = useNavigate();

  // 通用设置：主题（与顶栏主题循环按钮共用 ThemeProvider，立即生效 + 本地持久化）
  const { theme, set: setTheme } = useTheme();
  const THEME_CHOICES: { v: ThemeChoice; label: string; icon: React.ComponentType<{ size?: number | string }> }[] = [
    { v: "light", label: "浅色", icon: Sun },
    { v: "dark", label: "深色", icon: Moon },
    { v: "system", label: "跟随系统", icon: Monitor },
  ];
  // v2.0.15「关闭后进入最小化」：桥接侧共享偏好（config/settings.json），开启后
  // 顶栏 X / Alt+F4 → 最小化驻留托盘（托盘菜单唤回），而非退出进程；切换即时生效无需重启
  const [closeToTray, setCloseToTray] = useState<boolean | null>(null);
  // 「允许调试内置浏览器网页」：原生 WebView2 的 AreDevToolsEnabled + 右键「调试页面…」
  const [browserDevtools, setBrowserDevtools] = useState<boolean | null>(null);
  // 「运行结束后折叠 Agent 思考与运行过程」：agent_collapse_process 缺省按 true 处理
  const [agentCollapseProcess, setAgentCollapseProcessState] = useState<boolean | null>(null);
  // 「桌面操作（computer use）」总开关：computer_use_enabled 存桥接侧 config/settings.json，
  // 缺省 false；开启后 Agent 的 computer: 工具（桌面截图/鼠标键盘）才可用，写动作仍逐次确认
  const [computerUseEnabled, setComputerUseEnabled] = useState<boolean | null>(null);
  // 「默认浏览器首页」：内置浏览器固定「首页」标签打开的网址（browser_home_url）
  const [browserHomeUrl, setBrowserHomeUrl] = useState(BROWSER_HOME_URL);
  // 「窗口铺满屏幕」：开启时窗口铺满显示器工作区（不盖任务栏）+ 关闭 Win11 窗口圆角（window_fullscreen，默认开）
  const [windowFullscreen, setWindowFullscreen] = useState<boolean | null>(null);
  // v3.1.28「允许局域网设备访问」：开关 + 可访问地址（network.info）
  // v3.2.9：局域网访问口令（lan_access_code）——开启共享后局域网设备须先输口令换 token
  const [networkShare, setNetworkShare] = useState<boolean | null>(null);
  const [networkInfo, setNetworkInfo] = useState<{
    port?: number; ips?: string[]; lan_code?: string; lan_code_set?: boolean;
  } | null>(null);
  const [networkBusy, setNetworkBusy] = useState(false);
  const [netCopied, setNetCopied] = useState(false);
  const [lanCodeVisible, setLanCodeVisible] = useState(false);
  // 「命令搜索路径」：用户自定义的 PATH 目录列表，MCP / Agent 命令查找时追加搜索
  const [commandEnvPaths, setCommandEnvPaths] = useState<string[]>([]);
  // 「请求代理」：内置浏览器 PAC 分流 + Agent http_request 默认代理（proxy，存 config/settings.json）
  const [proxyCfg, setProxyCfg] = useState<{
    protocol: "http" | "socks5";
    host: string; port: number; username: string; password: string;
    // 仅指定域名走代理（domainsText），其余（含国内站点）一律直连
    domainsText: string;
  }>({ protocol: "http", host: "", port: 0, username: "", password: "",
       domainsText: "" });
  // 代理保存前测试：测试站点 + 测试中/测试结果（出口 IP 等）
  const [proxyTestUrl, setProxyTestUrl] = useState<string>("https://ifconfig.me/ip");
  const [proxyTesting, setProxyTesting] = useState(false);
  const [proxyTestResult, setProxyTestResult] = useState<{
    ok: boolean; status?: number; ms?: number; exit_ip?: string | null;
    error?: string; error_kind?: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  // ---- 模型管理（config/llm.json 多模型）与浏览器 MCP 连接信息 ----
  const [llmList, setLlmList] = useState<LlmListResult | null>(null);
  /** 正在编辑的供应商分组 key（null = 全部收起） */
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  /** 分组共享字段草稿：供应商名称 / 服务商 / 协议 / Base URL / API Key */
  const [sharedDraft, setSharedDraft] = useState<Partial<{
    vendor_name: string; provider: string; protocol: string; base_url: string; api_key: string;
  }>>({});
  /** 组内每个模型行的独立草稿（model / display_name / 高级字段） */
  const [rowDrafts, setRowDrafts] = useState<Record<string, Partial<ModelEditDraft>>>({});
  /** 组内哪一行展开了高级设置（同一时间只展开一行） */
  const [rowAdvancedOpen, setRowAdvancedOpen] = useState<string | null>(null);
  const [llmBusy, setLlmBusy] = useState(false);
  const [llmShowKey, setLlmShowKey] = useState(false);
  const [llmResult, setLlmResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [remoteModels, setRemoteModels] = useState<string[]>([]);
  const [remoteLoading, setRemoteLoading] = useState(false);
  /** 「选择模型」弹框：勾选多个上游模型后批量入库 */
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState("");
  const [pickerSel, setPickerSel] = useState<Set<string>>(new Set());
  const [pickerBusy, setPickerBusy] = useState(false);
  const [mcp, setMcp] = useState<McpInfo | null>(null);
  const [mcpCopied, setMcpCopied] = useState(false);
  // 打开定位参数（store 提供，打开后消费一次）：指定标签页 + 工具管理内预选 菜单栏/导航栏
  const openTab = useSettingsModal((s) => s.openTab);
  const focusMenu = useSettingsModal((s) => s.focusMenu);
  const focusNav = useSettingsModal((s) => s.focusNav);
  const consumeFocus = useSettingsModal((s) => s.consumeFocus);

  // 模态框可拖拽（项目约定：所有模态框统一走 useDraggable，把手 = 标题栏）
  const panelRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const { dragging, handleProps } = useDraggable(panelRef, headRef);

  // 焦点陷阱：打开时焦点进入面板，Tab 在面板内循环，关闭后归还原元素
  useFocusTrap(panelRef, open);

  // 模态框可拉伸（右下角把手；min/max 约束，max 自动钳制到视口；重开复位为默认 1120x720）
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const { onPointerDown: onResizeStart, resizing } = useResize({
    min: { w: 680, h: 420 },
    max: { w: 1600, h: 1000 },
    getStartSize: () => size ?? { w: 1120, h: 720 },
    onResize: (w, h) => setSize({ w, h }),
  });

  // 单向拉伸锚点：首次拖把手时捕获面板左上角（视口坐标）并切到 position:fixed 定位。
  // 居中模式下改 width/height 会被 flex 重新居中 → 四周对称扩张；钉住左上角后
  // 拉伸只向右下延伸（单侧），手势结束后保持钉住位置。
  const [pin, setPin] = useState<{ left: number; top: number } | null>(null);
  const onGripPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!pin && panelRef.current) {
      const r = panelRef.current.getBoundingClientRect();
      setPin({ left: r.left, top: r.top });
    }
    onResizeStart(e);
  };

  // 全屏开关（⛶ 按钮 / 标题栏双击，同子窗口）：面板铺满整个视口（100vw×100vh，随窗口 resize 自动跟随）；
  // 进出全屏不改 pin/size → 退出后自动回到全屏前的布局（居中/钉住/尺寸原样）
  const [fs, setFs] = useState(false);

  // 标题栏：双击 = 全屏/还原（替代原「双击复位」——退出全屏即回到全屏前布局）；
  // 全屏中禁拖（整窗即视口，无移动意义）
  const headProps = {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => { if (!fs) handleProps.onPointerDown(e); },
    onDoubleClick: () => setFs((v) => !v),
  };

  // ---- 工具管理状态（菜单栏/导航栏/工具 三合一）----
  const [menus, setMenus] = useState<MenuInfo[]>([]);
  const [menuName, setMenuName] = useState("");
  const [menuColor, setMenuColor] = useState("#2980b9");
  const [navName, setNavName] = useState("");
  const [tools, setTools] = useState<ToolInfo[]>([]);
  const [activeMenu, setActiveMenu] = useState("");
  const [activeNav, setActiveNav] = useState("");          // 当前工具归属的导航栏（工具使用 字段）
  // 最新所选菜单栏（ref 镜像）：menu.changed 订阅回调闭包会过期，刷新时读 ref 保住用户选择
  const activeMenuRef = useRef(activeMenu);
  useEffect(() => { activeMenuRef.current = activeMenu; }, [activeMenu]);
  const [tName, setTName] = useState("");
  const [tPath, setTPath] = useState("");
  const [tRun, setTRun] = useState(RUN_TYPES[0]);
  const [tCmd, setTCmd] = useState("");
  const [tRemark, setTRemark] = useState("");
  // 新增工具的可选图标：暂存用户选中的本地图片路径，点「添加工具」时随 add_tool 一起提交
  const [tIcon, setTIcon] = useState("");
  // 已选图标的文件名（展示在工具名称行下方提示）
  const tIconName = tIcon ? (tIcon.split(/[\\/]/).pop() ?? "") : "";
  const isLink = tRun === "链接打开" || tRun === "下载链接"; // 链接类：路径为 http(s)，不弹文件管理器
  // 当前菜单的导航栏名列表（② 段列表数据源）
  const activeNavs = menus.find((m) => m.name === activeMenu)?.navigation_bar_name ?? [];
  // ③ 段工具列表：按当前导航过滤（未选导航时显示全量并标注归属）
  const visibleTools = activeNav ? tools.filter((t) => (t.nav ?? "首页") === activeNav) : tools;

  /** 第 2 行右侧按钮：bridge 在本机弹原生文件管理器（选文件/选文件夹），结果回填路径输入框 */
  async function pickPath() {
    const isFolder = tRun === "文件夹打开";
    try {
      // 原生对话框由用户操作决定时长（可能停留数分钟）→ 传 10 分钟超时，避免选完文件才报 timeout
      const r = await sendCommand(isFolder ? "dialog.pick_folder" : "dialog.pick_file", {
        title: isFolder ? "选择工具文件夹" : "选择工具路径",
      }, 600000);
      const path = String(r.path ?? "");
      if (path) {
        setTPath(path);
        toast.ok("路径已回填");
      } else {
        toast.info("已取消选择（输入框保持不变）");
      }
    } catch (e) {
      toast.err(`文件选择失败：${e instanceof Error ? e.message : e}`);
    }
  }

  /** 选图标：原生文件对话框选图片；路径先暂存，添加工具时由后端复制进 data/tool-icons */
  async function pickIcon() {
    try {
      const r = await sendCommand("dialog.pick_file", {
        title: "选择工具图标（png/jpg/webp/gif/bmp/ico，≤2MB）",
      }, 600000);
      const path = String(r.path ?? "");
      if (path) {
        setTIcon(path);
        toast.ok("图标已选择（添加工具时生效）");
      } else {
        toast.info("已取消选择（图标保持不变）");
      }
    } catch (e) {
      toast.err(`图标选择失败：${e instanceof Error ? e.message : e}`);
    }
  }

  // ---- 工具管理三段化选中联动（①② 段下拉框切换；后端广播 menu.changed → refreshMenus 自动刷新）----

  /** 选中菜单（下拉）：②③ 段随之联动；ref 同步保证随后的 menu.changed 刷新保住选择 */
  function selectMenu(m: MenuInfo) {
    activeMenuRef.current = m.name;
    setActiveMenu(m.name);
    setActiveNav(m.navigation_bar_name[0] ?? "");
    void sendCommand("menu.list_tools", { menu: m.name })
      .then((r) => setTools((r.tools ?? []) as ToolInfo[]))
      .catch(() => setTools([]));
  }

  /** 选中导航（下拉/列表行点击）：③ 段工具列表按此过滤 */
  function selectNav(n: string) {
    setActiveNav(n);
  }

  /** 菜单栏行改名：全局重命名对话框 → menu.rename；改名前同步 ref（menu.changed 刷新保住对新名的选择） */
  async function renameMenuRow(name: string) {
    const nn = await promptOpen(`重命名菜单栏「${name}」`, name);
    if (nn === null) return;
    activeMenuRef.current = nn;
    try {
      await sendCommand("menu.rename", { name, new_name: nn });
      toast.ok(`菜单栏已改名为「${nn}」`);
    } catch (e) {
      toast.err(`改名失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** 菜单栏行删除：二次确认（含级联工具数）→ menu.remove（连同全部工具） */
  async function deleteMenuRow(name: string) {
    const cnt = menus.find((m) => m.name === name)?.tool_count ?? 0;
    const ok = await confirmOpen({
      title: `删除菜单栏「${name}」？`,
      message: `${cnt ? `其下 ${cnt} 个工具将同时移除。` : ""}此操作不可恢复。`,
      danger: true,
      confirmText: "确认删除",
    });
    if (!ok) return;
    if (activeMenu === name) activeMenuRef.current = "";
    try {
      await sendCommand("menu.remove", { name });
      toast.ok(`菜单栏「${name}」已删除`);
    } catch (e) {
      toast.err(`删除失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** 导航栏行改名：全局重命名对话框 → menu.rename_nav（参数名 new_name） */
  async function renameNavRow(nav: string) {
    if (!activeMenu) return;
    const nn = await promptOpen(`重命名导航栏「${nav}」（菜单「${activeMenu}」）`, nav);
    if (nn === null) return;
    try {
      await sendCommand("menu.rename_nav", { menu: activeMenu, nav, new_name: nn });
      setActiveNav(nn);
      toast.ok(`导航栏已改名为「${nn}」`);
    } catch (e) {
      toast.err(`改名失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** 导航栏行删除：二次确认（含该导航工具数）→ menu.remove_nav（级联删工具） */
  async function deleteNavRow(nav: string) {
    if (!activeMenu) return;
    const cnt = tools.filter((t) => (t.nav ?? "首页") === nav).length;
    const ok = await confirmOpen({
      title: `删除导航栏「${nav}」？`,
      message: `${cnt ? `其下 ${cnt} 个工具将同时移除。` : ""}此操作不可恢复。`,
      danger: true,
      confirmText: "确认删除",
    });
    if (!ok) return;
    try {
      await sendCommand("menu.remove_nav", { menu: activeMenu, nav });
      if (activeNav === nav) setActiveNav("");
      toast.ok(`导航栏「${nav}」已删除`);
    } catch (e) {
      toast.err(`删除失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** 导航行的工具数（当前菜单的 tools 按 nav 分组） */
  function navToolCount(n: string): number {
    return tools.filter((t) => (t.nav ?? "首页") === n).length;
  }

  // ---- 更新设置状态（检查更新结果；仓库不再可配置——固定检查 UPDATE_REPO，
  //      与 bridge/update_service.DEFAULT_REPO 同值，后端回退链兜底）----
  const [upChecking, setUpChecking] = useState(false);
  type UpAsset = { name: string; size: number; download_url: string };
  type UpResult =
    | { kind: "idle" }
    | { kind: "ok"; msg: string }
    | { kind: "update"; msg: string; url: string; asset: UpAsset | null; platform: string }
    | { kind: "err"; msg: string };
  const [upResult, setUpResult] = useState<UpResult>({ kind: "idle" });
  // v2.2.4：程序内下载安装（进度经 SSE update.progress 推送；下载完成后启动静默安装）
  const [upDownloading, setUpDownloading] = useState(false);
  const [upPercent, setUpPercent] = useState(0);
  const [upPath, setUpPath] = useState("");
  const [upInstalling, setUpInstalling] = useState(false);
  // 更新源：默认 GitHub；可在下方切换为 Gitee（镜像仓库，解决 GitHub 网络不可达）
  const [upSource, setUpSource] = useState<UpdateSource>("github");

  // ===== 备份管理（Gitee 仓库备份：配置 + 定时/手动备份） =====
  const [backupConfig, setBackupConfig] = useState({
    enabled: false, gitee_url: "", token: "", cron: "",
    scope: ["workflows", "agents", "knowledge", "mcp_servers"] as string[],
    include_secrets: false,
    last_backup_at: "", last_backup_status: "", last_error: "",
  });
  const [backupTestResult, setBackupTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [backupTesting, setBackupTesting] = useState(false);
  const [backupRunning, setBackupRunning] = useState(false);
  const [backupTokenVisible, setBackupTokenVisible] = useState(false);
  const [backupFileList, setBackupFileList] = useState<{path: string; last_modified: string}[]>([]);
  const [backupListLoading, setBackupListLoading] = useState(false);
  const [backupListError, setBackupListError] = useState("");
  const [restoreSelected, setRestoreSelected] = useState<string[]>([]);
  const [restoring, setRestoring] = useState(false);

  const BACKUP_SCOPE_LABELS: ReadonlyArray<readonly [string, string]> = [
    ["workflows", "工作流"],
    ["agents", "Agent 配置"],
    ["knowledge", "知识库"],
    ["mcp_servers", "MCP 服务"],
    ["llm", "LLM 密钥"],
    ["secrets", "敏感配置"],
  ];

  function toggleBackupScope(key: string) {
    setBackupConfig((prev) => ({
      ...prev,
      scope: prev.scope.includes(key) ? prev.scope.filter((s) => s !== key) : [...prev.scope, key],
    }));
  }

  /** 用 backup.get 响应回填（部分字段缺失时保留当前值） */
  function mergeBackupConfig(r: unknown) {
    const s = (r && typeof r === "object" ? r : {}) as Partial<typeof backupConfig>;
    setBackupConfig((prev) => ({ ...prev, ...s }));
  }

  async function backupTest() {
    setBackupTesting(true);
    setBackupTestResult(null);
    try {
      // 去首尾空白再发：从密码管理器复制的令牌常带末尾换行，Gitee 会当成「令牌不存在」回 401
      const url = backupConfig.gitee_url.trim();
      const token = backupConfig.token.trim();
      if (!url || !token) {
        setBackupTestResult({ ok: false, message: "请先填写 Gitee 仓库 URL 与访问令牌" });
        return;
      }
      const r = await sendCommand("backup.test", { url, token }) as { ok?: boolean; message?: string };
      setBackupTestResult({ ok: !!r.ok, message: r.message ?? (r.ok ? "连接成功" : "测试连接失败") });
    } catch (e) {
      setBackupTestResult({ ok: false, message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBackupTesting(false);
    }
  }

  async function backupRunNow() {
    setBackupRunning(true);
    try {
      await sendCommand("backup.run_now", {}, 300_000);
    } catch (e) {
      toast.err(`备份失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBackupRunning(false);
    }
    // 完成后刷新备份状态
    try {
      mergeBackupConfig(await sendCommand("backup.get", {}));
    } catch { /* 状态刷新失败忽略 */ }
  }

  async function backupSave() {
    try {
      await sendCommand("backup.set", backupConfig);
      toast.ok("备份配置已保存");
    } catch (e) {
      toast.err(`保存备份配置失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function backupListFiles() {
    setBackupListLoading(true);
    setBackupListError("");
    setBackupFileList([]);
    setRestoreSelected([]);
    try {
      const r = await sendCommand("backup.list", {}) as { ok?: boolean; files?: {path: string; last_modified: string}[]; message?: string };
      if (r.ok && r.files) {
        setBackupFileList(r.files);
      } else if (r.message) {
        setBackupListError(r.message);
      }
    } catch (e) {
      setBackupListError(e instanceof Error ? e.message : String(e));
    } finally {
      setBackupListLoading(false);
    }
  }

  async function backupRestore() {
    if (restoreSelected.length === 0) return;
    const n = restoreSelected.length;
    if (!window.confirm(`将还原 ${n} 个文件，已有同名文件将被覆盖，是否继续？`)) return;
    setRestoring(true);
    try {
      const r = await sendCommand("backup.restore", { paths: restoreSelected }, 120_000) as { ok?: boolean; restored?: number; message?: string };
      if (r.ok) {
        toast.ok(`成功还原 ${r.restored ?? n} 个文件`);
        setRestoreSelected([]);
        setBackupFileList([]);
      } else {
        toast.err(`还原失败：${r.message ?? "未知错误"}`);
      }
    } catch (e) {
      toast.err(`还原失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setRestoring(false);
    }
  }

  function toggleRestoreFile(path: string) {
    setRestoreSelected((prev) =>
      prev.includes(path) ? prev.filter((s) => s !== path) : [...prev, path]
    );
  }

  // 打开设置时读取已保存的更新源
  useEffect(() => {
    if (!open) return;
    void sendCommand("update.repo.get", {})
      .then((r) => {
        const s = String((r as { source?: string }).source ?? "");
        if (s === "github" || s === "gitee") setUpSource(s);
      })
      .catch(() => { /* 读取失败用默认 GitHub */ });
  }, [open]);

  async function changeSource(src: UpdateSource) {
    if (src === upSource) return;
    setUpSource(src);
    setUpResult({ kind: "idle" });
    setUpPath("");
    try {
      await sendCommand("update.source.save", { source: src });
    } catch (e) {
      toast.err(`保存更新源失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function checkUpdate() {
    setUpChecking(true);
    setUpPath("");
    setUpDownloading(false);
    setUpPercent(0);
    try {
      const r = await sendCommand("update.check", { source: upSource });
      if (r.has_update) {
        // 可自动安装的 Windows 安装包由 update.check 同一次响应直接给出（v3.1.48：
        // 不再二次调 update.pick_asset 重打 API —— Gitee 无 token 限流敏感，
        // 且取资产失败不再误报"当前平台暂不支持"）；仅取 platform 走 app.env
        let platform = "";
        try {
          const env = (await sendCommand("app.env", {})) as { platform?: string };
          platform = String(env.platform ?? "");
        } catch { /* 取平台失败按空串处理（非 win 分支兜底文案） */ }
        setUpResult({
          kind: "update",
          msg: `发现新版本 ${String(r.latest_version)}（当前 ${String(r.local_version)}）`,
          url: String(r.release_url ?? ""), asset: (r.installer_asset ?? null) as UpAsset | null, platform,
        });
      } else {
        const name = upSource === "gitee" ? "Gitee" : "GitHub";
        setUpResult({ kind: "ok", msg: `已是最新版本 ${String(r.local_version)}${r.latest_version ? `（${name} 最新 ${String(r.latest_version)}）` : ""}` });
      }
    } catch (e) {
      setUpResult({ kind: "err", msg: e instanceof Error ? e.message : String(e) });
    } finally {
      setUpChecking(false);
    }
  }

  /** 一键下载：update.download 内部走阻塞下载 + SSE 进度；完成后更新路径，展示「立即安装」。 */
  async function startDownload() {
    if (upResult.kind !== "update" || !upResult.asset) return;
    setUpDownloading(true);
    setUpPercent(0);
    try {
      // 后端下载走后台线程 + SSE 进度，本命令立即返回（不受默认 15s 超时限制）
      await sendCommand("update.download", { asset: upResult.asset });
    } catch (e) {
      setUpDownloading(false);
      toast.err(`下载失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** 立即安装：启动 Inno 静默安装后应用自动退出（让安装程序接管旧文件）。 */
  async function startInstall() {
    if (!upPath) return;
    setUpInstalling(true);
    try {
      const r = await sendCommand("update.install", { path: upPath }) as { message?: string };
      toast.ok(r.message ?? "安装程序已启动，应用即将退出以完成更新");
    } catch (e) {
      setUpInstalling(false);
      toast.err(`安装失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 订阅下载进度（模态打开期间）
  useEffect(() => {
    if (!open) return;
    const un = subscribeEvent("update.progress", (raw) => {
      const p = raw as { phase?: string; percent?: number; path?: string; message?: string };
      if (p.phase === "downloading") {
        setUpPercent(Math.max(0, Math.min(100, p.percent ?? 0)));
      } else if (p.phase === "downloaded") {
        setUpDownloading(false);
        setUpPercent(100);
        setUpPath(String(p.path ?? ""));
        toast.ok("安装包已下载完成，点「立即安装」完成更新");
      } else if (p.phase === "error") {
        setUpDownloading(false);
        toast.err(p.message ?? "下载失败");
      }
    });
    return un;
  }, [open]);

  // 备份管理：激活时加载配置，并订阅备份完成事件刷新状态
  useEffect(() => {
    if (tab !== "backup") return;
    // 重新进入页签恢复干净的初始态：清掉上一段会话的残留（测试连接结果 / 文件列表报错 /
    // 文件勾选 / 持久化的 last_error）；本次会话新失败的错误仍会随 backup.done 合并重新出现
    setBackupTestResult(null);
    setBackupListError("");
    setBackupFileList([]);
    setRestoreSelected([]);
    const un = subscribeEvent("backup.done", () => {
      void sendCommand("backup.get", {})
        .then((r) => mergeBackupConfig(r))
        .catch(() => { /* 状态刷新失败忽略 */ });
    });
    const unRestore = subscribeEvent("backup.restore_done", () => {
      // 还原完成后刷新备份文件列表
      void backupListFiles();
    });
    void sendCommand("backup.get", {})
      .then((r) => {
        mergeBackupConfig(r);
        // 打开页签时清掉上次会话持久化的错误文案（「上次备份」时间/状态行保留），
        // 本次会话新失败会由 backup.done 重新合并展示
        setBackupConfig((prev) => ({ ...prev, last_error: "" }));
      })
      .catch(() => { /* 读取失败保留默认值 */ });
    return () => { un(); unRestore(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  const refreshMenus = useCallback(async () => {
    try {
      const r = await sendCommand("menu.list", {});
      const list = (r.menus ?? []) as MenuInfo[];
      setMenus(list);
      // 读 ref（最新选择）：仍有效则保留，否则落到第一个 —— 增删工具不再重置用户选择
      const cur = activeMenuRef.current && list.some((m) => m.name === activeMenuRef.current)
        ? activeMenuRef.current : list[0]?.name ?? "";
      setActiveMenu(cur);
      if (cur) {
        const r2 = await sendCommand("menu.list_tools", { menu: cur });
        setTools((r2.tools ?? []) as ToolInfo[]);
        // 导航栏选择：当前值仍合法则保留，否则落到第一个
        const navs = list.find((m) => m.name === cur)?.navigation_bar_name ?? [];
        setActiveNav((prev) => (navs.includes(prev) ? prev : navs[0] ?? ""));
      } else {
        setTools([]);
        setActiveNav("");
      }
    } catch (e) {
      toast.err(`菜单列表加载失败：${e}`);
    }
  }, []);

  // 打开时拉数据 + 订阅变更事件自动刷新
  useEffect(() => {
    if (!open) return;
    // 打开定位：指定标签页（工具画布空态「＋」直达工具管理）+ 预选菜单栏/导航栏
    setTab(openTab);
    if (focusMenu) {
      activeMenuRef.current = focusMenu; // 先同步 ref，refreshMenus 才能保住该选择
      setActiveMenu(focusMenu);
      setActiveNav(focusNav ?? "");
    }
    consumeFocus();
    void refreshMenus();
    const unMenu = subscribeEvent("menu.changed", () => { void refreshMenus(); });
    return unMenu;
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // Esc 关闭（全局重命名对话框打开时由其独占 Esc，不连带关掉设置框）
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (usePromptStore.getState().resolve) return;
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  // 关闭时清掉单向拉伸锚点（pin 是视口坐标，跨次打开残留会漂到旧位置）
  useEffect(() => { if (!open) setPin(null); }, [open]);

  // v2.0.15：打开模态时加载「关闭后进入最小化」当前值（settings.get）
  useEffect(() => {
    if (!open) return;
    sendCommand("settings.get", {})
      .then((r) => {
        const cfg = r as { close_to_tray?: boolean; browser_devtools?: boolean; browser_home_url?: string; agent_collapse_process?: boolean; computer_use_enabled?: boolean; network_share?: boolean; command_env_paths?: string[]; window_fullscreen?: boolean; proxy?: { protocol?: string; host?: string; port?: number; username?: string; password?: string; domains?: string[] } };
        setCloseToTray(Boolean(cfg.close_to_tray));
        setBrowserDevtools(Boolean(cfg.browser_devtools));
        setAgentCollapseProcessState(Boolean(cfg.agent_collapse_process ?? true));
        setComputerUseEnabled(Boolean(cfg.computer_use_enabled));
        setWindowFullscreen(Boolean(cfg.window_fullscreen ?? true));
        setBrowserHomeUrl(
          typeof cfg.browser_home_url === "string" && cfg.browser_home_url.trim()
            ? cfg.browser_home_url
            : BROWSER_HOME_URL,
        );
        setNetworkShare(Boolean(cfg.network_share));
        setCommandEnvPaths(Array.isArray(cfg.command_env_paths) ? cfg.command_env_paths : []);
        const p = cfg.proxy;
        setProxyCfg({
          protocol: p?.protocol === "socks5" ? "socks5" : "http",
          host: String(p?.host ?? ""),
          port: Number(p?.port) || 0,
          username: String(p?.username ?? ""),
          password: String(p?.password ?? ""),
          domainsText: Array.isArray(p?.domains) ? p.domains.join("\n") : "",
        });
      })
      .catch(() => {
        setCloseToTray(false);
        setBrowserDevtools(false);
        setAgentCollapseProcessState(true);
        setComputerUseEnabled(false);
        setWindowFullscreen(true);
        setBrowserHomeUrl(BROWSER_HOME_URL);
        setNetworkShare(false);
        setCommandEnvPaths([]);
        setProxyCfg({ protocol: "http", host: "", port: 0, username: "", password: "",
                      domainsText: "" });
      });
  }, [open]);

  // 打开「模型管理」页时加载模型列表（hook 必须在早退之前）
  useEffect(() => {
    if (!open || tab !== "llm") return;
    let alive = true;
    void sendCommand("llm.list", {})
      .then((r) => {
        if (!alive) return;
        const list = (r && typeof r === "object" ? r : {}) as LlmListResult;
        if (list.models && Array.isArray(list.models)) {
          setLlmList({ ...list, vendors: Array.isArray(list.vendors) ? list.vendors : [] });
        } else {
          setLlmList({ enabled: false, active_id: "", vendors: [], models: [] });
        }
      })
      .catch((e) => {
        if (alive) toast.err(`读取模型列表失败：${e instanceof Error ? e.message : String(e)}`);
      });
    return () => { alive = false; };
  }, [open, tab, toast]);

  // 打开「通用设置」页时加载 MCP 连接信息
  useEffect(() => {
    if (!open || tab !== "general") return;
    let alive = true;
    void sendCommand("mcp.info", {})
      .then((r) => { if (alive) setMcp(r as McpInfo); })
      .catch(() => {});
    return () => { alive = false; };
  }, [open, tab]);

  // v3.1.28：打开「通用设置」页时加载网络共享信息（当前监听端口 + 本机 IP）
  useEffect(() => {
    if (!open || tab !== "general") return;
    let alive = true;
    void sendCommand("network.info", {})
      .then((r) => {
        if (alive) {
          setNetworkInfo(r as {
            port?: number; ips?: string[]; lan_code?: string; lan_code_set?: boolean;
          });
        }
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [open, tab]);

  if (!open) return null;

  async function run(fn: () => Promise<unknown>, okMsg: string): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    try {
      await fn();
      toast.ok(okMsg);
      return true;
    } catch (e) {
      toast.err(String(e instanceof Error ? e.message : e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  /** v2.2.4：关闭行为单选切换（close_to_tray 存桥接侧 config/settings.json，即时生效） */
  async function setCloseBehavior(next: boolean) {
    if (closeToTray === next) return;
    await run(async () => {
      await sendCommand("settings.set", { close_to_tray: next });
      setCloseToTray(next);
    }, next
      ? "已设为：关闭窗口时最小化到托盘（托盘菜单可唤回）"
      : "已设为：关闭窗口时退出程序");
  }

  /** 允许调试内置浏览器网页（browser_devtools 存桥接侧 config/settings.json，即时生效） */
  async function setDevtoolsEnabled(next: boolean) {
    if (browserDevtools === next) return;
    await run(async () => {
      await sendCommand("settings.set", { browser_devtools: next });
      setBrowserDevtools(next);
    }, next
      ? "已允许调试内置浏览器（网页右键菜单将出现「调试页面…」）"
      : "已关闭内置浏览器调试");
  }

  /** 窗口铺满屏幕（window_fullscreen 存桥接侧 config/settings.json，即时生效）：
   *  开启 → 窗口铺满显示器工作区（不盖任务栏）并关闭 Win11 窗口圆角；
   *  关闭 → 回退「工作区 80% 居中 + 系统圆角」。仅 Windows 窗口模式生效。 */
  async function saveWindowFullscreen(next: boolean) {
    if (windowFullscreen === next) return;
    await run(async () => {
      await sendCommand("settings.set", { window_fullscreen: next });
      setWindowFullscreen(next);
    }, next
      ? "已开启：窗口立即铺满工作区（不盖任务栏），并关闭系统窗口圆角"
      : "已关闭：窗口立即回退为工作区 80% 居中（保留系统圆角）");
  }

  /** 运行结束后折叠 Agent 思考与运行过程（agent_collapse_process 存桥接侧 config/settings.json，即时生效） */
  async function setAgentCollapseProcess(next: boolean) {
    if (agentCollapseProcess === next) return;
    await run(async () => {
      await sendCommand("settings.set", { agent_collapse_process: next });
      setAgentCollapseProcessState(next);
    }, next
      ? "已开启：Agent 运行结束后自动折叠思考与运行过程"
      : "已关闭：Agent 运行结束后不再自动折叠过程");
  }

  /** 桌面操作总开关（computer_use_enabled 存桥接侧 config/settings.json，即时生效：
   *  开启后 _build_tools 不再跳过 computer: 工具，Agent 勾选的桌面操作工具立即可用） */
  async function setComputerUse(next: boolean) {
    if (computerUseEnabled === next) return;
    await run(async () => {
      await sendCommand("settings.set", { computer_use_enabled: next });
      setComputerUseEnabled(next);
    }, next
      ? "已开启桌面操作：Agent 可使用桌面截图 / 鼠标键盘工具（写动作手动模式下逐次确认）"
      : "已关闭桌面操作：Agent 的桌面操作工具不可用");
  }

  /** 默认浏览器首页地址（browser_home_url 存桥接侧 config/settings.json，保存后首页标签立即切换） */
  async function saveBrowserHomeUrl() {
    const url = normalizeHomeUrl(browserHomeUrl);
    await run(async () => {
      await sendCommand("settings.set", { browser_home_url: url });
      setBrowserHomeUrl(url);
    }, `默认浏览器首页已设为：${url}`);
  }

  /** 命令搜索路径（command_env_paths 存桥接侧 config/settings.json，MCP 与 Agent 命令查找时追加到 PATH） */
  function saveCommandEnvPaths() {
    const cleaned = commandEnvPaths
      .map((p) => p.trim())
      .filter(Boolean);
    void run(async () => {
      await sendCommand("settings.set", { command_env_paths: cleaned });
      setCommandEnvPaths(cleaned);
    }, cleaned.length > 0
      ? `已保存 ${cleaned.length} 个命令搜索路径`
      : "已清空命令搜索路径");
  }

  function addCommandEnvPath() {
    const input = document.getElementById("cmd-env-path-input") as HTMLInputElement | null;
    if (!input) return;
    const val = input.value.trim();
    if (!val) return;
    if (commandEnvPaths.some((p) => p.toLowerCase() === val.toLowerCase())) {
      input.value = "";
      return;
    }
    const next = [...commandEnvPaths, val];
    setCommandEnvPaths(next);
    input.value = "";
  }

  function removeCommandEnvPath(index: number) {
    setCommandEnvPaths((prev) => prev.filter((_, i) => i !== index));
  }

  /** 请求代理（proxy 存桥接侧 config/settings.json；host 非空即生效） */
  async function saveProxyCfg() {
    const host = proxyCfg.host.trim();
    const port = Number(proxyCfg.port) || 0;
    if (host && (port < 1 || port > 65535)) {
      toast.err("填写代理主机需同时给出 1-65535 的端口");
      return;
    }
    // 域名：按换行 / 逗号 / 空格拆分，去空去重（留空 = 全部直连，允许保存）
    const domains = Array.from(new Set(
      proxyCfg.domainsText.split(/[\s,，;；]+/).map((s) => s.trim().toLowerCase()).filter(Boolean),
    ));
    await run(async () => {
      await sendCommand("settings.set", {
        proxy: {
          protocol: proxyCfg.protocol,
          host,
          port: host ? port : 0,
          username: host ? proxyCfg.username : "",
          password: host ? proxyCfg.password : "",
          domains,
        },
      });
    }, host
      ? "已保存请求代理（内置浏览器需重启应用后生效）"
      : "已清空请求代理");
  }

  /** 保存前测试：用表单当前代理值对测试站点发一次 http_request，显示连通性与出口 IP */
  async function testProxyLink() {
    const host = proxyCfg.host.trim();
    const port = Number(proxyCfg.port) || 0;
    if (!host) { toast.err("请先填写代理主机"); return; }
    if (port < 1 || port > 65535) { toast.err("请填写 1-65535 的代理端口"); return; }
    const target = proxyTestUrl.trim();
    if (!target) { toast.err("请填写测试站点"); return; }
    setProxyTesting(true);
    setProxyTestResult(null);
    try {
      const r = await sendCommand("proxy.test", {
        proxy: {
          protocol: proxyCfg.protocol,
          host, port,
          username: host ? proxyCfg.username : "",
          password: host ? proxyCfg.password : "",
        },
        target,
        timeout: 15,
      }) as { ok: boolean; status?: number; ms?: number; exit_ip?: string | null; error?: string; error_kind?: string };
      setProxyTestResult({ ok: r.ok, status: r.status, ms: r.ms,
                           exit_ip: r.exit_ip || null, error: r.error, error_kind: r.error_kind });
    } catch (err) {
      setProxyTestResult({ ok: false, error: err instanceof Error ? err.message : String(err),
                            error_kind: "error" });
    } finally {
      setProxyTesting(false);
    }
  }

  /** v3.1.28 允许局域网设备访问（network.share.set：重启 HTTP 服务到 0.0.0.0 / 127.0.0.1）
   *  v3.2.9：开启即对局域网开放，无口令时后端会自动生成一个并随响应返回 */
  async function toggleNetworkShare(next: boolean) {
    if (networkShare === next || networkBusy) return;
    setNetworkBusy(true);
    try {
      const r = await sendCommand("network.share.set", { enable: next }) as {
        ok?: boolean; port?: number; ips?: string[]; lan_code?: string;
      };
      setNetworkShare(next);
      if (next) {
        setNetworkInfo({
          port: r.port, ips: r.ips, lan_code: r.lan_code, lan_code_set: !!r.lan_code,
        });
        setLanCodeVisible(true);
        toast.ok(`已开启局域网共享（端口 ${r.port}）`);
      } else {
        setNetworkInfo((p) => ({ ...(p ?? {}), lan_code: "", lan_code_set: false }));
        setLanCodeVisible(false);
        toast.ok("已关闭局域网共享（仅本机可访问）");
      }
    } catch (e) {
      toast.err(`切换失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setNetworkBusy(false);
    }
  }

  /** 复制局域网可访问地址（含口令，登录页会自动填入）到剪贴板 */
  async function copyNetAddr() {
    const port = networkInfo?.port;
    const ip = networkInfo?.ips?.[0];
    if (!port) return;
    const code = networkInfo?.lan_code ?? "";
    const addr = `http://${ip || "127.0.0.1"}:${port}/`
      + (code ? `?lan_code=${encodeURIComponent(code)}` : "");
    try {
      await navigator.clipboard.writeText(addr);
      setNetCopied(true);
      setTimeout(() => setNetCopied(false), 1500);
    } catch {
      toast.err("复制失败");
    }
  }

  /** 重新生成局域网访问口令（旧口令立即失效，已分享的旧链接/旧口令作废） */
  async function regenerateLanCode() {
    if (networkBusy) return;
    setNetworkBusy(true);
    try {
      const r = await sendCommand("network.lan_code.regenerate", {}) as { lan_code?: string };
      const code = String(r.lan_code ?? "");
      setNetworkInfo((p) => ({ ...(p ?? {}), lan_code: code, lan_code_set: !!code }));
      setLanCodeVisible(true);
      toast.ok("已重新生成局域网访问口令，旧口令立即失效");
    } catch (e) {
      toast.err(`重新生成失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setNetworkBusy(false);
    }
  }

  /** 只复制口令本身（不含地址），便于单独发给对方 */
  async function copyLanCode() {
    const code = networkInfo?.lan_code ?? "";
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setNetCopied(true);
      setTimeout(() => setNetCopied(false), 1500);
    } catch {
      toast.err("复制失败");
    }
  }

  /** 切换编辑某个供应商分组 */
  function toggleEditGroup(g: ProviderGroup) {
    if (editingGroupId === g.key) {
      setEditingGroupId(null);
      setSharedDraft({});
      setRowDrafts({});
      setRowAdvancedOpen(null);
      setLlmResult(null);
      setRemoteModels([]);
      return;
    }
    const first = g.models[0];
    // 供应商实体组：共享字段取自 vendors 集合；兜底组：取组内第一个模型
    const vendorEnt = g.vendorId
      ? (llmList?.vendors ?? []).find((v) => v.id === g.vendorId)
      : undefined;
    setSharedDraft({
      vendor_name: vendorEnt
        ? String(vendorEnt.name ?? "")
        : String(first?.vendor_name ?? ""),
      provider: vendorEnt
        ? String(vendorEnt.provider ?? "custom")
        : String(first?.provider ?? "custom"),
      protocol: vendorEnt
        ? String(vendorEnt.protocol ?? "chat_completions")
        : String(first?.protocol ?? "chat_completions"),
      base_url: vendorEnt ? String(vendorEnt.base_url ?? "") : String(first?.base_url ?? ""),
      api_key: vendorEnt ? String(vendorEnt.api_key ?? "") : String(first?.api_key ?? ""),
    });
    setRowDrafts({});
    setRowAdvancedOpen(null);
    setLlmResult(null);
    setRemoteModels([]);
    setEditingGroupId(g.key);
  }

  /** 合并组内某行模型的草稿字段 */
  function patchRow(id: string, fields: Partial<ModelEditDraft>) {
    setRowDrafts((prev) => ({ ...prev, [id]: { ...prev[id], ...fields } }));
  }

  /** 校验并收敛分组共享字段（供应商名称/服务商/协议/Base URL/API Key） */
  function buildGroupSharedPatch(): Record<string, unknown> | null {
    const baseUrl = String(sharedDraft.base_url ?? "").trim();
    if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
      toast.err("Base URL 必须以 http:// 或 https:// 开头");
      return null;
    }
    return {
      /** 供应商名称：实体组 → vendor.name；兜底组 → 回落为组内各模型 vendor_name */
      name: String(sharedDraft.vendor_name ?? "").trim(),
      provider: String(sharedDraft.provider ?? "custom"),
      base_url: baseUrl,
      api_key: String(sharedDraft.api_key ?? "").trim(),
      protocol: String(sharedDraft.protocol ?? "chat_completions"),
    };
  }

  /** 从当前组草稿的 Base URL / API Key 拉取上游模型，不要求先保存。 */
  async function fetchRemoteModels() {    if (remoteLoading || llmBusy) return;
    const baseUrl = String(sharedDraft.base_url ?? "").trim();
    const apiKey = String(sharedDraft.api_key ?? "").trim();
    if (!baseUrl) {
      toast.err("请先填写 Base URL");
      return;
    }
    if (!apiKey) {
      toast.err("请先填写 API Key");
      return;
    }
    setRemoteLoading(true);
    setLlmResult(null);
    try {
      const r = await sendCommand("llm.remote_models", {
        base_url: baseUrl,
        api_key: apiKey,
      }, 30000) as { models?: unknown; count?: unknown };
      const models = Array.isArray(r.models)
        ? r.models.filter((x): x is string => typeof x === "string" && Boolean(x.trim())).map((x) => x.trim())
        : [];
      setRemoteModels(models);
      if (models.length) {
        setLlmResult({ ok: true, text: `已获取 ${models.length} 个上游模型，请在弹框中勾选后批量添加。` });
        // 预勾选该 Base URL 下已存在的模型（避免重复入库）
        const base = baseUrl.replace(/\/+$/, "");
        const existing = new Set<string>();
        for (const m of llmList?.models ?? []) {
          if (String(m.base_url ?? "").replace(/\/+$/, "") === base) {
            const mid = String(m.model ?? "").trim();
            if (mid) existing.add(mid);
          }
        }
        setPickerQuery("");
        setPickerSel(new Set(models.filter((id) => existing.has(id))));
        setPickerOpen(true);
      } else {
        setLlmResult({ ok: true, text: "上游模型列表为空，可继续手动填写模型 ID。" });
      }
    } catch (e) {
      setRemoteModels([]);
      setLlmResult({ ok: false, text: `获取模型失败：${e instanceof Error ? e.message : String(e)}。仍可手动填写模型 ID。` });
    } finally {
      setRemoteLoading(false);
    }
  }

  /** 「选择模型」弹框：切换单个模型勾选 */
  function togglePickerModel(id: string, checked: boolean) {
    setPickerSel((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  /** 「选择模型」弹框：全选 / 全不选（作用于当前搜索结果） */
  function togglePickerAll() {
    setPickerSel((prev) => {
      const next = new Set(prev);
      if (pickerAllSelected) pickerFiltered.forEach((id) => next.delete(id));
      else pickerFiltered.forEach((id) => next.add(id));
      return next;
    });
  }

  /** 「选择模型」弹框：保存勾选的模型，批量入库（继承分组共享的 Base URL / API Key / 服务商 / 协议） */
  async function savePickerModels() {
    if (!pickerOpen || pickerBusy) return;
    const baseUrl = String(sharedDraft.base_url ?? "").trim();
    const apiKey = String(sharedDraft.api_key ?? "").trim();
    if (!baseUrl || !apiKey) {
      toast.err("请先填写 Base URL 与 API Key");
      return;
    }
    const provider = String(sharedDraft.provider ?? "custom");
    const protocol = String(sharedDraft.protocol ?? "chat_completions");
    const ids = Array.from(pickerSel).filter((id) => remoteModels.includes(id));
    if (ids.length === 0) {
      toast.err("请至少勾选一个模型");
      return;
    }
    setPickerBusy(true);
    try {
      // 弹框只能从某张卡片的编辑区打开：归属当前正在编辑的供应商实体（兜底组 = ""）
      const vendorId = editingGroupId?.startsWith("v:") ? editingGroupId.slice(2) : "";
      const entries = ids.map((id) => ({
        name: id,
        provider,
        base_url: baseUrl,
        api_key: apiKey,
        model: id,
        display_name: "",
        protocol,
        vendor_id: vendorId,
        // 其余字段（token 上限 / 视觉 / 思考档位）用默认值，各卡片可再单独调整
      }));
      const r = await sendCommand("llm.batch_add", { models: entries }) as (LlmListResult & { added?: number });
      setLlmList(r);
      const added = typeof r.added === "number" ? r.added : ids.length;
      const dup = ids.length - added;
      if (added > 0 && dup > 0) {
        toast.ok(`已添加 ${added} 个，${dup} 个已存在未重复添加`);
      } else if (added === 0 && dup > 0) {
        toast.ok(`所选 ${dup} 个均已存在，未重复添加`);
      } else {
        toast.ok(`已添加 ${added} 个模型`);
      }
      setPickerOpen(false);
    } catch (e) {
      toast.err(`添加失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setPickerBusy(false);
    }
  }

  /** 保存当前正在编辑的供应商分组（组共享字段 + 组内每个模型的行级字段） */
  async function saveEditGroup(g: ProviderGroup) {
    if (llmBusy || remoteLoading) return;
    const shared = buildGroupSharedPatch();
    if (!shared) return;
    // 先逐行校验 model 非空
    for (const m of g.models) {
      const model = String(rowDrafts[m.id]?.model ?? m.model ?? "").trim();
      if (!model) {
        toast.err("请填写每个模型的「上游模型 ID」，或先从上游获取模型");
        return;
      }
    }
    setLlmBusy(true);
    try {
      // 供应商实体组：先保存 vendor 字段（后端同步把连接字段下推到其下模型）
      if (g.vendorId) {
        const r = await sendCommand("llm.vendor_update", {
          vendor_id: g.vendorId,
          patch: {
            name: shared.name,
            provider: shared.provider,
            base_url: shared.base_url,
            api_key: shared.api_key,
            protocol: shared.protocol,
          },
        }) as LlmListResult;
        setLlmList(r);
      }
      for (const m of g.models) {
        const rowDraft = rowDrafts[m.id];
        const model = String(rowDraft?.model ?? m.model ?? "").trim();
        const displayName = String(rowDraft?.display_name ?? m.display_name ?? "").trim();
        const patch: Record<string, unknown> = { model, display_name: displayName };
        if (g.vendorId) {
          // 实体组：模型继承供应商共享连接字段 + 写明归属关系
          patch.vendor_id = g.vendorId;
          patch.provider = shared.provider;
          patch.base_url = shared.base_url;
          patch.api_key = shared.api_key;
          patch.protocol = shared.protocol;
        } else {
          // 兜底组：沿用旧行为，共享字段直接写在每个模型上
          patch.vendor_name = shared.name;
          patch.provider = shared.provider;
          patch.base_url = shared.base_url;
          patch.api_key = shared.api_key;
          patch.protocol = shared.protocol;
        }
        if (rowDraft && (rowDraft.max_tokens !== undefined || rowDraft.max_input_tokens !== undefined
            || rowDraft.vision !== undefined || rowDraft.reasoning_efforts !== undefined)) {
            // 草稿未覆盖的字段沿用已保存值，与输入框的显示规则保持一致
            const rawMaxTokens = rowDraft.max_tokens ?? m.max_tokens;
            if (rawMaxTokens === undefined || rawMaxTokens === "") {
              toast.err(`请填写「${model}」的最大输出 tokens`);
              setLlmBusy(false);
              return;
            }
            const maxTokens = Number(rawMaxTokens);
            if (!Number.isFinite(maxTokens) || maxTokens < 1) {
              toast.err(`「${model}」的最大输出 tokens 必须大于等于 1`);
              setLlmBusy(false);
              return;
            }
            patch.max_tokens = Math.trunc(maxTokens);
            const rawInput = rowDraft.max_input_tokens ?? m.max_input_tokens ?? 0;
            if (rawInput === "") {
              toast.err(`「${model}」的最大输入 tokens 请填 0 或具体数值（0 表示不发送）`);
              setLlmBusy(false);
              return;
            }
            const maxInput = Number(rawInput);
            if (!Number.isFinite(maxInput) || maxInput < 0) {
              toast.err(`「${model}」的最大输入 tokens 不能小于 0`);
              setLlmBusy(false);
              return;
            }
            patch.max_input_tokens = Math.trunc(maxInput);
            patch.vision = rowDraft.vision !== undefined ? rowDraft.vision === true : m.vision === true;
            patch.reasoning_efforts = Array.isArray(rowDraft.reasoning_efforts)
              ? rowDraft.reasoning_efforts
              : (Array.isArray(m.reasoning_efforts) ? m.reasoning_efforts : []);
        }
        const updated = await sendCommand("llm.update", { model_id: m.id, patch }) as LlmListResult;
        setLlmList(updated);
      }
      setEditingGroupId(null);
      setSharedDraft({});
      setRowDrafts({});
      setRowAdvancedOpen(null);
      setRemoteModels([]);
      toast.ok(g.models.length > 1 ? `已保存 ${g.models.length} 个模型的配置`
        : g.models.length === 1 ? "模型配置已保存" : "供应商配置已保存");
    } catch (e) {
      toast.err(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLlmBusy(false);
    }
  }

  /** 测试正在编辑的供应商分组（用第一行的模型配置） */
  async function testEditGroup(g: ProviderGroup) {
    if (llmBusy || remoteLoading) return;
    const shared = buildGroupSharedPatch();
    if (!shared) return;
    if (g.models.length === 0) {
      toast.err("请先添加至少一个模型，再测试连接");
      return;
    }
    const first = g.models[0];
    const firstRow = rowDrafts[first.id];
    const model = String(firstRow?.model ?? first.model ?? "").trim();
    if (!model) {
      toast.err("请填写第一个模型的「上游模型 ID」");
      return;
    }
    const cfg: LlmConfig = {
      provider: String(shared.provider ?? "custom"),
      base_url: String(shared.base_url ?? ""),
      api_key: String(shared.api_key ?? ""),
      model,
      display_name: String(firstRow?.display_name ?? first.display_name ?? "").trim(),
      temperature: 0.7,
      max_tokens: first.max_tokens,
      system_prompt: String(first.system_prompt ?? ""),
      enabled: true,
    };
    setLlmBusy(true);
    setLlmResult(null);
    try {
      const r = await sendCommand("llm.test", { config: cfg }, 30000) as {
        latency_ms?: number; model?: string; reply?: string;
      };
      const latency = Number(r.latency_ms ?? 0);
      const reply = String(r.reply ?? "").trim();
      toast.ok(`连接成功 · ${latency}ms · ${model}${reply ? ` · ${reply}` : ""}`);
    } catch (e) {
      toast.err(`连接失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLlmBusy(false);
    }
  }

  /** 删除模型 */
  async function removeModel(modelId: string) {
    if (llmBusy) return;
    setLlmBusy(true);
    try {
      const r = await sendCommand("llm.remove", { model_id: modelId }) as LlmListResult;
      setLlmList(r);
      // 若被删模型属于正在编辑的组：清该行草稿；
      // 兜底组删空后卡片消失（结束编辑）；供应商实体组 0 模型仍留在编辑态
      if (editingGroupId) {
        const g = buildProviderGroups(r.models ?? [], r.vendors ?? []).find((x) => x.key === editingGroupId);
        if (!g) {
          setEditingGroupId(null);
          setSharedDraft({});
          setRowDrafts({});
          setRowAdvancedOpen(null);
          setRemoteModels([]);
        } else {
          setRowDrafts((prev) => {
            const next = { ...prev };
            delete next[modelId];
            return next;
          });
          setRowAdvancedOpen((v) => (v === modelId ? null : v));
        }
      }
      toast.ok("模型已删除");
    } catch (e) {
      toast.err(`删除失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLlmBusy(false);
    }
  }

  /** 设为激活模型 */
  async function activateModel(modelId: string) {
    if (llmBusy) return;
    setLlmBusy(true);
    try {
      const r = await sendCommand("llm.activate", { model_id: modelId }) as LlmListResult;
      setLlmList(r);
      toast.ok(`已切换为激活模型：${r.models.find((m) => m.id === modelId)?.name ?? modelId}`);
    } catch (e) {
      toast.err(`切换失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLlmBusy(false);
    }
  }

  /** 底栏「添加模型提供商」：新建一张供应商卡片（可 0 个模型），并自动展开编辑态 */
  async function addNewVendor() {
    if (llmBusy) return;
    setLlmBusy(true);
    try {
      const prevIds = new Set((llmList?.vendors ?? []).map((v) => v.id));
      const r = await sendCommand("llm.vendor_add", { vendor: {} }) as LlmListResult;
      setLlmList(r);
      const fresh = (r.vendors ?? []).find((v) => !prevIds.has(v.id));
      if (fresh) {
        // 自动展开新卡片编辑区，提示用户填写 Base URL / API Key 等
        setEditingGroupId(`v:${fresh.id}`);
        setSharedDraft({ vendor_name: "", provider: "custom", protocol: "chat_completions", base_url: "", api_key: "" });
        setRowDrafts({});
        setRowAdvancedOpen(null);
        setLlmResult(null);
        setRemoteModels([]);
      }
      toast.ok("已添加供应商，请完善配置");
    } catch (e) {
      toast.err(`添加失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLlmBusy(false);
    }
  }

  /** 删除供应商卡片（其下模型保留，vendor_id 清空后回落 Base URL 兜底分组） */
  async function removeVendor(g: ProviderGroup) {
    if (!g.vendorId || llmBusy) return;
    const ok = await confirmOpen({
      title: "删除该模型提供商？",
      message: g.models.length > 0
        ? `其下 ${g.models.length} 个模型将保留，并回落至 Base URL 默认分组。`
        : "该供应商卡片将被删除。",
      danger: true,
      confirmText: "确认删除",
    });
    if (!ok) return;
    setLlmBusy(true);
    try {
      const r = await sendCommand("llm.vendor_remove", { vendor_id: g.vendorId }) as LlmListResult;
      setLlmList(r);
      if (editingGroupId === g.key) {
        setEditingGroupId(null);
        setSharedDraft({});
        setRowDrafts({});
        setRowAdvancedOpen(null);
        setRemoteModels([]);
      }
      toast.ok("供应商已删除");
    } catch (e) {
      toast.err(`删除失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLlmBusy(false);
    }
  }

  async function copyMcpConfig() {
    const endpoint = mcp?.endpoint || "http://127.0.0.1:48765/api/mcp";
    const token = mcp?.token || "";
    const text = JSON.stringify({
      mcpServers: {
        "daybreak-browser": {
          url: endpoint,
          headers: { "X-Bridge-Token": token },
        },
      },
    }, null, 2);
    try {
      await navigator.clipboard.writeText(text);
      setMcpCopied(true);
      window.setTimeout(() => setMcpCopied(false), 1800);
      toast.ok("MCP 配置已复制到剪贴板");
    } catch {
      toast.err("复制失败，请手动复制下方配置");
    }
  }

  const TABS: { key: TabKey; label: string; icon: React.ComponentType<{ size?: number | string }> }[] = [
    { key: "general", label: "通用设置", icon: Settings },
    { key: "menus", label: "菜单栏管理", icon: Menu },
    { key: "navs", label: "导航栏管理", icon: List },
    { key: "tools", label: "工具管理", icon: Wrench },
    { key: "llm", label: "模型管理", icon: Bot },
    { key: "skills", label: "Skill 库", icon: Sparkles },
    { key: "mcps", label: "MCP 服务器", icon: PlugZap },
    { key: "knowledge", label: "知识库", icon: FolderOpen },
    { key: "subagents", label: "子 Agent", icon: Bot },
    { key: "plugins", label: "插件库", icon: Package },
    { key: "memory", label: "Agent 记忆", icon: Brain },
    { key: "browser", label: "浏览器 Profile", icon: Globe },
    { key: "backup", label: "备份管理", icon: Archive },
    { key: "update", label: "更新检查", icon: Download },
  ];

  const RAIL_DIVIDERS: ReadonlySet<TabKey> = new Set<TabKey>(["general", "tools", "browser"]);

  /** 左侧分类导航：按分类名称过滤 + 上下键切换（搜索框内 ↓ 进入列表） */
  const railTabs = (() => {
    const q = tabQuery.trim().toLowerCase();
    return q ? TABS.filter((t) => t.label.toLowerCase().includes(q)) : TABS;
  })();
  const railTabNodes = () =>
    Array.from(railRef.current?.querySelectorAll<HTMLButtonElement>(".settings-tab") ?? []);
  function onRailKeyDown(e: ReactKeyboardEvent<HTMLElement>) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const nodes = railTabNodes();
    if (!nodes.length) return;
    e.preventDefault();
    const idx = nodes.indexOf(document.activeElement as HTMLButtonElement);
    const next = idx < 0
      ? (e.key === "ArrowDown" ? nodes[0] : nodes[nodes.length - 1])
      : nodes[(idx + (e.key === "ArrowDown" ? 1 : -1) + nodes.length) % nodes.length];
    next.focus();
  }

  // 「选择模型」弹框的派生值：按搜索词过滤 + 是否已全部选中（作用于过滤结果）
  const pickerFiltered = (() => {
    const q = pickerQuery.trim().toLowerCase();
    return q ? remoteModels.filter((id) => id.toLowerCase().includes(q)) : remoteModels;
  })();
  const pickerAllSelected = pickerFiltered.length > 0 && pickerFiltered.every((id) => pickerSel.has(id));

  return (
    <div
      className={"settings-mask" + (floatMode ? " is-float" : "")}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        className={"settings-modal" + (dragging ? " is-dragging" : "") + (resizing ? " is-resizing" : "") + (fs ? " is-fs" : "") + (floatMode ? " is-float" : "")}
        ref={panelRef}
        style={floatMode ? undefined
          : fs
            ? { position: "fixed", left: 0, top: 0, width: "100vw", height: "100vh" }
            : pin
              ? { position: "fixed", left: pin.left, top: pin.top, width: size?.w ?? 1120, height: size?.h ?? 720 }
              : size ? { width: size.w, height: size.h } : undefined}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
      >
        <header className="settings-modal__head" ref={headRef} {...headProps}
          title={fs ? "双击 退出全屏" : "按住拖拽 / 双击 全屏"}>
          <h2 className="settings-modal__title" id="settings-modal-title">Daybreak Deck 设置</h2>
          <span className="settings-modal__head-btns">
            <IconButton
              label={fs ? "退出全屏" : "全屏"}
              onClick={() => setFs((v) => !v)}
            >
              {fs ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </IconButton>
            <IconButton label="关闭 (Esc)" onClick={onClose}>
              <X size={16} />
            </IconButton>
          </span>
        </header>

        <div className="settings-modal__body">
          <nav className="settings-rail" ref={railRef} onKeyDown={onRailKeyDown} aria-label="设置分类">
            <div className="settings-rail__search">
              <SearchInput
                value={tabQuery}
                onValueChange={setTabQuery}
                placeholder="搜索设置"
                aria-label="搜索设置分类"
                onKeyDown={(e) => {
                  if (e.key !== "ArrowDown") return;
                  e.preventDefault();
                  railTabNodes()[0]?.focus();
                }}
              />
            </div>
            <div className="settings-rail__list">
              {railTabs.map((t) => {
                const Icon = t.icon;
                return (
                  <Fragment key={t.key}>
                    <button
                      className={tab === t.key ? "settings-tab active" : "settings-tab"}
                      aria-current={tab === t.key ? "page" : undefined}
                      onClick={() => setTab(t.key)}
                    >
                      <Icon size={16} /> {t.label}
                    </button>
                    {RAIL_DIVIDERS.has(t.key) ? (
                      <div className="settings-rail__divider" role="separator" />
                    ) : null}
                  </Fragment>
                );
              })}
              {railTabs.length === 0 ? (
                <div className="settings-rail__empty">没有匹配的设置分类</div>
              ) : null}
            </div>
          </nav>

          <div className={"settings-content" + (FILL_TABS.has(tab) ? " settings-content--fill" : "")}>


          {/* ================= 通用设置页（默认打开页；基础设置：当前 主题，后续逐步增加） ================= */}
          {tab === "general" ? (
            <div className="settings-display settings-general">
              <h3 className="settings-sub__title">通用设置 <span className="settings-sub__hint">（基础设置，后续将逐步增加更多项）</span></h3>

              <section className="settings-card">
                <div className="settings-card__title">外观主题</div>
                <div className="theme-cards">
                  {THEME_CHOICES.map((t) => {
                    const TIcon = t.icon;
                    return (
                      <button
                        key={t.v}
                        type="button"
                        className={"theme-card" + (theme === t.v ? " is-active" : "")}
                        title={theme === t.v ? "当前主题" : `切换为${t.label}`}
                        onClick={() => setTheme(t.v)}
                      >
                        <TIcon size={20} />
                        <span className="theme-card__label">{t.label}</span>
                        <span className="theme-card__state">{theme === t.v ? "当前" : ""}</span>
                      </button>
                    );
                  })}
                </div>
                <p className="settings-card__note">切换即时生效，选择保存在本地（刷新保持）。</p>
              </section>

              <section className="settings-card">
                <div className="settings-card__title">窗口行为</div>
                <div className="settings-row">
                  <div className="settings-row__main">
                    <div className="settings-row__label">关闭窗口时</div>
                    <div className="settings-row__desc">
                      选择「最小化到托盘」后，点顶栏「关闭（×）」或 Alt+F4 时窗口最小化并驻留托盘（托盘菜单「打开…」可重新唤回）；「退出 Daybreak Deck」为真正退出。切换即时生效。
                    </div>
                  </div>
                  <div className="settings-row__ctrl radio-group" role="radiogroup" aria-label="关闭窗口时的行为">
                    <label className={"radio-opt" + (closeToTray === false ? " is-active" : "")}>
                      <input
                        type="radio" name="close-behavior"
                        checked={closeToTray === false}
                        disabled={busy || closeToTray === null}
                        onChange={() => void setCloseBehavior(false)}
                      />
                      <X size={13} /> <span>关闭时退出程序</span>
                    </label>
                    <label className={"radio-opt" + (closeToTray === true ? " is-active" : "")}>
                      <input
                        type="radio" name="close-behavior"
                        checked={closeToTray === true}
                        disabled={busy || closeToTray === null}
                        onChange={() => void setCloseBehavior(true)}
                      />
                      <Minimize2 size={13} /> <span>关闭时最小化到托盘</span>
                    </label>
                  </div>
                </div>
                <div className="settings-row">
                  <div className="settings-row__main">
                    <div className="settings-row__label">窗口铺满屏幕</div>
                    <div className="settings-row__desc">
                      开启时窗口铺满显示器工作区（不盖任务栏）并关闭 Win11 窗口圆角（直角）；关闭时窗口居中于工作区并保留系统圆角。切换即时生效，仅 Windows 窗口模式生效。
                    </div>
                  </div>
                  <label className={"settings-switch" + (windowFullscreen === true ? " is-on" : "")} title="窗口铺满屏幕">
                    <input
                      type="checkbox"
                      checked={windowFullscreen === true}
                      disabled={busy || windowFullscreen === null}
                      onChange={(e) => void saveWindowFullscreen(e.target.checked)}
                    />
                    <span className="settings-switch__track"><span className="settings-switch__thumb" /></span>
                  </label>
                </div>
              </section>

              <section className="settings-card">
                <div className="settings-card__title">内置浏览器</div>
                <div className="settings-row">
                  <div className="settings-row__main">
                    <div className="settings-row__label">允许调试内置浏览器打开的网页</div>
                    <div className="settings-row__desc">
                      开启后，在内置浏览器页面的右键菜单中会出现「调试页面…」，点击即可打开 DevTools 调试目标站点；默认关闭。仅 Windows 窗口模式（原生 WebView2）生效，服务模式 / iframe 回退不适用。
                    </div>
                  </div>
                  <label className={"settings-switch" + (browserDevtools === true ? " is-on" : "")} title="允许调试内置浏览器网页">
                    <input
                      type="checkbox"
                      checked={browserDevtools === true}
                      disabled={busy || browserDevtools === null}
                      onChange={(e) => void setDevtoolsEnabled(e.target.checked)}
                    />
                    <span className="settings-switch__track"><span className="settings-switch__thumb" /></span>
                  </label>
                </div>
                <div className="settings-row">
                  <div className="settings-row__main">
                    <div className="settings-row__label">默认浏览器首页</div>
                    <div className="settings-row__desc">
                      设置浏览器标签行固定「首页」标签打开的网址；保存后立即生效，已打开的首页标签会切换到新地址。留空将恢复默认首页。
                    </div>
                  </div>
                  <div className="settings-row__ctrl settings-url">
                    <input
                      type="text"
                      value={browserHomeUrl}
                      placeholder={BROWSER_HOME_URL}
                      spellCheck={false}
                      autoComplete="off"
                      onChange={(e) => setBrowserHomeUrl(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          void saveBrowserHomeUrl();
                        }
                      }}
                      title="默认浏览器首页网址"
                    />
                    <button
                      className="form-btn primary"
                      disabled={busy}
                      onClick={() => void saveBrowserHomeUrl()}
                    >
                      保存
                    </button>
                  </div>
                </div>
              </section>

              <section className="settings-card">
                <div className="settings-card__title">请求代理</div>
                <div className="settings-row">
                  <div className="settings-row__main">
                    <div className="settings-row__label">代理服务器地址</div>
                    <div className="settings-row__desc">
                      填写后：内置浏览器经 PAC 分流、Agent 的 HTTP 请求同样按此规则（可用 per-call proxy 覆盖）。仅「走代理的域名」命中的站点走代理，其余（含国内站点）一律直连——域名留空则全部直连。支持 http（可同时代理 http / https 出站）与 socks5。LLM 暂不走代理；浏览器改动需重启应用或关闭全部浏览器标签后生效。
                    </div>
                  </div>
                </div>
                <div className="settings-proxy">
                  <div className="settings-proxy__fields">
                    <div className="settings-proxy__field settings-proxy__field--wide">
                      <span className="settings-proxy__label">协议</span>
                      <div className="settings-proxy__inline">
                        <select
                          value={proxyCfg.protocol}
                          disabled={busy}
                          onChange={(e) => setProxyCfg((p) => ({ ...p, protocol: e.target.value as "http" | "socks5" }))}
                        >
                          <option value="http">http</option>
                          <option value="socks5">socks5</option>
                        </select>
                        <span className="settings-proxy__hint">http 可同时代理 http / https 出站；socks5 需安装 PySocks</span>
                      </div>
                    </div>
                    <div className="settings-proxy__field">
                      <span className="settings-proxy__label">主机</span>
                      <input
                        type="text"
                        value={proxyCfg.host}
                        placeholder="127.0.0.1"
                        spellCheck={false}
                        autoComplete="off"
                        disabled={busy}
                        onChange={(e) => setProxyCfg((p) => ({ ...p, host: e.target.value }))}
                      />
                    </div>
                    <div className="settings-proxy__field">
                      <span className="settings-proxy__label">端口</span>
                      <input
                        type="number"
                        value={proxyCfg.port}
                        min={1}
                        max={65535}
                        placeholder="7890"
                        disabled={busy}
                        onChange={(e) => setProxyCfg((p) => ({ ...p, port: Number(e.target.value) || 0 }))}
                      />
                    </div>
                    <div className="settings-proxy__field">
                      <span className="settings-proxy__label">用户名（可选）</span>
                      <input
                        type="text"
                        value={proxyCfg.username}
                        spellCheck={false}
                        autoComplete="off"
                        disabled={busy}
                        onChange={(e) => setProxyCfg((p) => ({ ...p, username: e.target.value }))}
                      />
                    </div>
                    <div className="settings-proxy__field">
                      <span className="settings-proxy__label">密码（可选）</span>
                      <input
                        type="text"
                        value={proxyCfg.password}
                        spellCheck={false}
                        autoComplete="off"
                        disabled={busy}
                        onChange={(e) => setProxyCfg((p) => ({ ...p, password: e.target.value }))}
                      />
                    </div>
                    <div className="settings-proxy__field settings-proxy__field--wide">
                      <span className="settings-proxy__label">走代理的域名</span>
                      <textarea
                        rows={3}
                        value={proxyCfg.domainsText}
                        placeholder={"每行一个，支持通配，如：\n*.google.com\nopenai.com\nyoutube.com"}
                        spellCheck={false}
                        autoComplete="off"
                        disabled={busy}
                        onChange={(e) => setProxyCfg((p) => ({ ...p, domainsText: e.target.value }))}
                      />
                      <span className="settings-proxy__hint">
                        仅这些域名（含子域）走代理，其余（含国内站点）一律直连；留空 = 全部直连
                      </span>
                    </div>
                    <div className="settings-proxy__field settings-proxy__field--wide">
                      <span className="settings-proxy__label">测试站点</span>
                      <input
                        type="text"
                        value={proxyTestUrl}
                        placeholder="https://ifconfig.me/ip"
                        spellCheck={false}
                        autoComplete="off"
                        disabled={busy || proxyTesting}
                        onChange={(e) => setProxyTestUrl(e.target.value)}
                      />
                    </div>
                  </div>
                  {proxyTestResult && (
                    <div
                      className={"settings-proxy__result" + (proxyTestResult.ok ? " is-ok" : " is-err")}
                      role="status"
                    >
                      {proxyResultText(proxyTestResult)}
                    </div>
                  )}
                  <div className="settings-proxy__row">
                    <button
                      className="form-btn"
                      disabled={busy || proxyTesting}
                      onClick={() => void testProxyLink()}
                    >
                      {proxyTesting ? "测试中…" : "测试链接"}
                    </button>
                    <button
                      className="form-btn primary"
                      disabled={busy}
                      onClick={() => void saveProxyCfg()}
                    >
                      保存
                    </button>
                  </div>
                </div>
              </section>

              <section className="settings-card">
                <div className="settings-card__title">Agent</div>
                <div className="settings-row">
                  <div className="settings-row__main">
                    <div className="settings-row__label">运行结束后折叠思考与运行过程</div>
                    <div className="settings-row__desc">开启后，Agent 对话结束后自动折叠思考块与工具明细，只展示最终结果；可随时手动展开回看。</div>
                  </div>
                  <label className={"settings-switch" + (agentCollapseProcess === true ? " is-on" : "")} title="运行结束后折叠 Agent 思考与运行过程">
                    <input
                      type="checkbox"
                      checked={agentCollapseProcess === true}
                      disabled={busy || agentCollapseProcess === null}
                      onChange={(e) => void setAgentCollapseProcess(e.target.checked)}
                    />
                    <span className="settings-switch__track"><span className="settings-switch__thumb" /></span>
                  </label>
                </div>
              </section>

              <section className="settings-card">
                <div className="settings-card__title">桌面操作</div>
                <div className="settings-row">
                  <div className="settings-row__main">
                    <div className="settings-row__label">允许 Agent 操作桌面（computer use）</div>
                    <div className="settings-row__desc">
                      开启后，Agent 勾选的「桌面操作工具」（桌面截图 / 鼠标点击 / 键入文本 / 按键组合 / 滚动等）才真正可用；写动作在手动审批模式下仍逐次弹窗确认，破坏性组合键（如 Alt+F4）恒拦截。仅 Windows 桌面窗口形态生效，按需开启。
                    </div>
                  </div>
                  <label className={"settings-switch" + (computerUseEnabled === true ? " is-on" : "")} title="允许 Agent 操作桌面">
                    <input
                      type="checkbox"
                      checked={computerUseEnabled === true}
                      disabled={busy || computerUseEnabled === null}
                      onChange={(e) => void setComputerUse(e.target.checked)}
                    />
                    <span className="settings-switch__track"><span className="settings-switch__thumb" /></span>
                  </label>
                </div>
              </section>

              <section className="settings-card">
                <div className="settings-card__title">命令搜索路径</div>
                <div className="settings-row">
                  <div className="settings-row__main">
                    <div className="settings-row__label">自定义 PATH 目录</div>
                    <div className="settings-row__desc">
                      当 MCP 启动命令（如 npx）或 Agent 命令工具找不到可执行文件时，会在此列表中搜索。
                      默认从系统环境变量获取；若打包 exe 后 PATH 缺失，可手动添加 Python / Node.js 等目录。
                    </div>
                  </div>
                </div>
                <div className="cmd-env-paths">
                  {commandEnvPaths.length > 0 && (
                    <ul className="cmd-env-paths__list">
                      {commandEnvPaths.map((p, i) => (
                        <li key={i} className="cmd-env-paths__item">
                          <code>{p}</code>
                          <button
                            type="button"
                            className="cmd-env-paths__remove"
                            title="移除此路径"
                            onClick={() => removeCommandEnvPath(i)}
                          >
                            <Trash2 size={13} />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="cmd-env-paths__input">
                    <input
                      id="cmd-env-path-input"
                      type="text"
                      placeholder="如 C:\Program Files\nodejs 或 D:\Python311"
                      spellCheck={false}
                      autoComplete="off"
                      onKeyDown={(e) => {
                        if (e.key === "Enter") { e.preventDefault(); addCommandEnvPath(); }
                      }}
                    />
                    <button type="button" className="form-btn" onClick={addCommandEnvPath}>
                      <Plus size={14} /> 添加
                    </button>
                    <button type="button" className="form-btn primary" disabled={busy || commandEnvPaths.length === 0} onClick={() => saveCommandEnvPaths()}>
                      <Save size={14} /> 保存
                    </button>
                  </div>
                  <p className="settings-card__note">
                    保存后，MCP stdio 启动命令与 Agent 内置命令工具查找可执行文件时，这些目录会追加到 PATH 中。
                    打包 exe 后若 PATH 缺失 node / python 等工具，请添加对应安装目录。
                  </p>
                </div>
              </section>

              <section className="settings-card">
                <div className="settings-card__title">网络共享</div>
                <div className="settings-row">
                  <div className="settings-row__main">
                    <div className="settings-row__label">允许局域网设备访问</div>
                    <div className="settings-row__desc">
                      开启后内置服务监听全部网卡（0.0.0.0），同局域网其他设备可用浏览器访问本工作台；关闭后仅本机可访问。切换即时生效。
                      <strong>注意：局域网设备需先输入下方「局域网访问口令」才能进入；拿到口令的人可完全控制本工作台（包括在本机执行命令）。</strong>
                    </div>
                  </div>
                  <label className={"settings-switch" + (networkShare === true ? " is-on" : "")} title="允许局域网设备访问">
                    <input
                      type="checkbox"
                      checked={networkShare === true}
                      disabled={networkBusy || networkShare === null}
                      onChange={(e) => void toggleNetworkShare(e.target.checked)}
                    />
                    <span className="settings-switch__track"><span className="settings-switch__thumb" /></span>
                  </label>
                </div>
                {networkShare === true && (
                  <div className="settings-row">
                    <div className="settings-row__main">
                      <div className="settings-row__label">可访问地址</div>
                      <div className="settings-row__desc">
                        在局域网其他设备的浏览器中打开以下地址，输入口令即可使用（复制的地址已带口令，会自动填入）。
                      </div>
                    </div>
                    <div className="settings-row__ctrl settings-url">
                      <code className="net-addr">
                        http://{networkInfo?.ips?.[0] || "127.0.0.1"}:{networkInfo?.port ?? 48765}/
                      </code>
                      <button
                        className="form-btn"
                        disabled={networkBusy}
                        onClick={() => void copyNetAddr()}
                      >
                        {netCopied ? "已复制" : "复制地址+口令"}
                      </button>
                    </div>
                  </div>
                )}
                {networkShare === true && (
                  <div className="settings-row">
                    <div className="settings-row__main">
                      <div className="settings-row__label">局域网访问口令</div>
                      <div className="settings-row__desc">
                        局域网设备换取访问令牌的凭据；重新生成后旧口令与旧链接立即失效。
                      </div>
                    </div>
                    <div className="settings-row__ctrl settings-url">
                      <code className="net-addr">
                        {networkInfo?.lan_code
                          ? (lanCodeVisible ? networkInfo.lan_code : "•".repeat(Math.min(16, networkInfo.lan_code.length)))
                          : "（未设置）"}
                      </code>
                      {networkInfo?.lan_code ? (
                        <button
                          className="form-btn"
                          disabled={networkBusy}
                          onClick={() => setLanCodeVisible((v) => !v)}
                          title={lanCodeVisible ? "隐藏口令" : "显示口令"}
                        >
                          {lanCodeVisible ? <EyeOff size={13} /> : <Eye size={13} />}
                        </button>
                      ) : null}
                      <button
                        className="form-btn"
                        disabled={networkBusy}
                        onClick={() => void copyLanCode()}
                        title="只复制口令（不含地址）"
                      >
                        {netCopied ? "已复制" : "复制口令"}
                      </button>
                      <button
                        className="form-btn"
                        disabled={networkBusy}
                        onClick={() => void regenerateLanCode()}
                      >
                        <RefreshCw size={13} /> 重新生成
                      </button>
                    </div>
                  </div>
                )}
                {networkShare === true && networkInfo?.ips && networkInfo.ips.length > 0 && networkInfo.ips.length > 1 && (
                  <p className="settings-card__note">
                    检测到多个网卡 IP（{networkInfo.ips.join(" / ")}），请确保设备与本机处于同一局域网。
                  </p>
                )}
                {networkShare === true && (
                  <p className="settings-card__note">
                    口令等同于本机的完整控制权，请勿分享给不可信的人；怀疑泄露时点「重新生成」即可作废旧口令。
                  </p>
                )}
              </section>

              <section className="settings-card">
                <div className="settings-card__title"><PlugZap size={14} /> 浏览器控制 MCP</div>
                <p className="settings-card__note">
                  把工作台内置浏览器暴露给支持 HTTP MCP 的 AI 客户端。服务仅监听 127.0.0.1，请求需携带下方 token。
                </p>
                <div className="mcp-box">
                  <div><span>端点</span><code>{mcp?.endpoint || "http://127.0.0.1:48765/api/mcp"}</code></div>
                  <div><span>Token</span><code>{mcp?.token || "（连接桥接后显示）"}</code></div>
                  <div><span>工具</span><span>{mcp?.tool_count ?? mcp?.tools?.length ?? 0} 个浏览器工具</span></div>
                </div>
                <div className="llm-actions">
                  <span className="settings-card__note">mcpServers → daybreak-browser → url + X-Bridge-Token</span>
                  <span className="llm-actions__spacer" />
                  <button className="form-btn primary" onClick={() => void copyMcpConfig()}>
                    <Copy size={14} /> {mcpCopied ? "已复制" : "复制 MCP 配置"}
                  </button>
                </div>
              </section>
            </div>
          ) : null}
          {tab === "menus" ? (
            <div className="settings-tools">
              <h3 className="settings-sub__title">菜单栏管理 <span className="settings-sub__hint">（点行选中；✎ 改名 / 🗑 删除连同其下全部工具；保存即时生效）</span></h3>
              <div className="form-row form-row--indent">
                <input placeholder="新增菜单栏名称（勿用空格与特殊字符，将作为 菜单/导航 目录段）" value={menuName} onChange={(e) => setMenuName(e.target.value)} />
                <input type="color" value={menuColor} onChange={(e) => setMenuColor(e.target.value)} title="菜单栏颜色" />
                <button
                  className="form-btn primary"
                  disabled={busy || !menuName.trim()}
                  onClick={() => void run(
                    async () => {
                      const created = menuName.trim();
                      await sendCommand("menu.add", {
                        name: created,
                        menu_color: menuColor,
                        navigation: ["首页"],
                      });
                      setMenuName("");
                      // 立即选中新增菜单栏（menu.changed 触发的 refreshMenus 读 ref，需先同步）
                      activeMenuRef.current = created;
                      setActiveMenu(created);
                      setActiveNav("首页");
                      const r = await sendCommand("menu.list_tools", { menu: created });
                      setTools((r.tools ?? []) as ToolInfo[]);
                    },
                    "菜单栏已添加（无需指定工具文件夹）"
                  )}
                >
                  <Plus size={13} /> 添加菜单栏
                </button>
              </div>
              <div className="mgmt-table mgmt-table--menus">
                <div className="mgmt-table__head">
                  <span className="mgmt-table__cell" />
                  <span className="mgmt-table__cell">菜单栏</span>
                  <span className="mgmt-table__cell mgmt-table__cell--num">工具数</span>
                  <span className="mgmt-table__cell mgmt-table__cell--ops">操作</span>
                </div>
                {menus.length === 0 ? <div className="menu-list__empty">暂无菜单栏（在上方添加）</div> : null}
                {menus.map((m) => (
                  <div
                    key={m.name}
                    className={"mgmt-table__row" + (activeMenu === m.name ? " is-active" : "")}
                    title="点击选中该菜单栏（导航栏管理 / 工具管理页随之一同联动）"
                    onClick={() => selectMenu(m)}
                  >
                    <span className="mgmt-table__cell"><span className="mgmt-row__dot" style={{ background: m.menu_color }} /></span>
                    <span className="mgmt-table__cell mgmt-table__cell--name">{m.name}</span>
                    <span className="mgmt-table__cell mgmt-table__cell--num">{m.tool_count}</span>
                    <span className="mgmt-table__cell mgmt-table__cell--ops">
                      <button
                        className="mgmt-row__btn"
                        title="改名菜单栏"
                        disabled={busy}
                        onClick={(e) => { e.stopPropagation(); void renameMenuRow(m.name); }}
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        className="mgmt-row__btn"
                        title="删除菜单栏（连同其下全部工具）"
                        disabled={busy}
                        onClick={(e) => { e.stopPropagation(); void deleteMenuRow(m.name); }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {/* ================= 导航栏管理页（菜单栏下拉选归属 + 新增导航行（列表上方） + 导航列表：行点击选中 / 改名 / 删除） ================= */}
          {tab === "navs" ? (
            <div className="settings-tools">
              <h3 className="settings-sub__title">导航栏管理 <span className="settings-sub__hint">（选归属菜单栏后查看/管理该菜单的导航；点行选中，✎ 改名 / 🗑 删除连同其下工具）</span></h3>
              <div className="form-row">
                <label className="form-field form-field--inline">
                  <span className="form-field__label">菜单栏:</span>
                  <select
                    value={activeMenu}
                    onChange={(e) => {
                      const m = menus.find((x) => x.name === e.target.value);
                      if (m) selectMenu(m);
                    }}
                  >
                    <option value="" disabled>选择菜单栏…</option>
                    {menus.map((m) => <option key={m.name} value={m.name}>{m.name}（{m.tool_count}）</option>)}
                  </select>
                </label>
              </div>
              <div className="form-row form-row--indent">
                <input placeholder="新增导航栏名称（归属上方所选菜单栏；如 扫描 / 提权 / 后渗透）" value={navName} onChange={(e) => setNavName(e.target.value)} disabled={!activeMenu} />
                <button
                  className="form-btn primary"
                  disabled={busy || !activeMenu || !navName.trim()}
                  onClick={() => void run(
                    async () => {
                      const created = navName.trim();
                      await sendCommand("menu.add_nav", { menu: activeMenu, nav: created });
                      setNavName("");
                      setActiveNav(created);
                    },
                    "导航栏已添加"
                  )}
                >
                  <Plus size={13} /> 添加导航栏
                </button>
              </div>
              <div className="mgmt-table mgmt-table--navs">
                <div className="mgmt-table__head">
                  <span className="mgmt-table__cell">导航栏</span>
                  <span className="mgmt-table__cell mgmt-table__cell--num">工具数</span>
                  <span className="mgmt-table__cell mgmt-table__cell--ops">操作</span>
                </div>
                {!activeMenu
                  ? <div className="menu-list__empty">先在上方选择菜单栏</div>
                  : activeNavs.length === 0
                    ? <div className="menu-list__empty">该菜单下暂无导航栏（在上方添加）</div>
                    : null}
                {activeNavs.map((n) => (
                  <div
                    key={n}
                    className={"mgmt-table__row" + (activeNav === n ? " is-active" : "")}
                    title="点击选中该导航栏（工具管理页工具列表随之过滤）"
                    onClick={() => selectNav(n)}
                  >
                    <span className="mgmt-table__cell mgmt-table__cell--name">{n}</span>
                    <span className="mgmt-table__cell mgmt-table__cell--num">{navToolCount(n)}</span>
                    <span className="mgmt-table__cell mgmt-table__cell--ops">
                      <button
                        className="mgmt-row__btn"
                        title="改名导航栏"
                        disabled={busy}
                        onClick={(e) => { e.stopPropagation(); void renameNavRow(n); }}
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        className="mgmt-row__btn"
                        title="删除导航栏（连同其下工具）"
                        disabled={busy}
                        onClick={(e) => { e.stopPropagation(); void deleteNavRow(n); }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {/* ================= 工具管理页（菜单/导航 双下拉选归属 + 新增工具表单 + 按导航过滤工具列表） =================
              所有写操作后后端广播 menu.changed → 本标签订阅 refreshMenus 自动刷新（读 ref 保选择） */}
          {tab === "tools" ? (
            <div className="settings-tools">
              <div className="tools-subhead">
                <span className="settings-sub__title">工具管理</span>
                <span className="settings-sub__hint">归属：{activeMenu || "未选菜单"} / {activeNav || "首页"}（工具列表按当前导航过滤）</span>
              </div>
              <div className="form-row">
                <label className="form-field form-field--inline">
                  <span className="form-field__label">菜单栏:</span>
                  <select
                    value={activeMenu}
                    onChange={(e) => {
                      const m = menus.find((x) => x.name === e.target.value);
                      if (m) selectMenu(m);
                    }}
                  >
                    <option value="" disabled>选择菜单栏…</option>
                    {menus.map((m) => <option key={m.name} value={m.name}>{m.name}（{m.tool_count}）</option>)}
                  </select>
                </label>
                <label className="form-field form-field--inline">
                  <span className="form-field__label">导航栏:</span>
                  <select value={activeNav} disabled={!activeMenu} onChange={(e) => selectNav(e.target.value)}>
                    <option value="">{activeMenu ? "选择导航栏…" : "请先选择菜单栏"}</option>
                    {activeNavs.map((n) => (
                      <option key={n} value={n}>{n}</option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="form-row form-row--tool-name">
                <input placeholder="工具名称" value={tName} onChange={(e) => setTName(e.target.value)} />
                {/* 工具级图标（选填）：与工具名称同一行；未设置时卡片显示默认箱子图标 */}
                <button
                  className={"form-btn icon-pick" + (tIcon ? " is-set" : "")}
                  disabled={busy}
                  title={tIcon ? `已选图标：${tIconName}（点击更换）` : "选择图标（选填；未设置则显示默认箱子图标）"}
                  onClick={() => void pickIcon()}
                >
                  <ImagePlus size={14} />
                  <span>图标</span>
                </button>
                {tIcon ? (
                  <button className="form-btn" disabled={busy} title="清除已选图标" onClick={() => setTIcon("")}>
                    <X size={13} />
                  </button>
                ) : null}
              </div>
              {tIcon ? (
                <div className="settings-sub__hint settings-tool-icon-hint" title={tIcon}>
                  {tIconName}（添加后生效，仅支持 png/jpg/webp/gif/bmp/ico，≤2MB）
                </div>
              ) : null}
              <div className="form-row">
                {/* v2.3.13：备注（工具卡名称下方展示；留空即「无备注」） */}
                <input
                  placeholder="备注（选填，默认：无备注）"
                  value={tRemark}
                  onChange={(e) => setTRemark(e.target.value)}
                  maxLength={80}
                />
              </div>
              <div className="form-row">
                <input
                  placeholder={isLink ? "http(s) 链接" : "工具路径（相对路径基于「菜单/导航」目录，如 test/test.exe）"}
                  value={tPath}
                  onChange={(e) => setTPath(e.target.value)}
                />
                <button
                  className="form-btn"
                  disabled={busy || isLink}
                  title={
                    isLink
                      ? "链接类工具填 http(s) 链接，无需本地文件"
                      : tRun === "文件夹打开" ? "打开文件管理器选择工具文件夹" : "打开文件管理器选择工具路径"
                  }
                  onClick={() => void pickPath()}
                >
                  <FolderOpen size={13} />
                </button>
              </div>
              <div className="form-row">
                <select value={tRun} onChange={(e) => setTRun(e.target.value)} title="启动方式">
                  {RUN_TYPES.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
                {tRun === "命令行打开" ? (
                  <input placeholder="启动命令（需带 * 占位，如 python * -h）" value={tCmd} onChange={(e) => setTCmd(e.target.value)} />
                ) : null}
                <button
                  className="form-btn primary"
                  disabled={busy || !activeMenu || !tName.trim() || !tPath.trim() || (tRun === "命令行打开" && !tCmd.includes("*"))}
                  title={tRun === "命令行打开" && !tCmd.includes("*") ? "命令行打开需带 * 占位" : `添加到「${activeMenu || "菜单"} / ${activeNav || "首页"}」`}
                  onClick={() => void run(
                    async () => {
                      await sendCommand("menu.add_tool", {
                        name: tName.trim(), path: tPath.trim(), menu: activeMenu,
                        use: activeNav || "首页", run_type: tRun, command: tCmd.trim(),
                        remark: tRemark.trim(), icon_source: tIcon.trim(),
                      });
                      setTName(""); setTPath(""); setTCmd(""); setTRemark(""); setTIcon("");
                      // v2.2.0：主动拉一次全局菜单/工具数据（menu.changed 事件是异步的，
                      // 这里先刷新保证关闭弹框后顶栏/左侧栏已是新数据）
                      await useMenuStore.getState().refresh();
                      const r = await sendCommand("menu.list_tools", { menu: activeMenu });
                      setTools((r.tools ?? []) as ToolInfo[]);
                    },
                    `工具已添加到「${activeMenu} / ${activeNav || "首页"}」`
                  ).then(async (ok) => {
                    // v2.2.0：添加成功后收起设置弹框、把该菜单上架到顶栏并直接打开该导航画布
                    if (!ok) return;
                    // 添加工具会跳转到工具画布：若当前正停在未保存的工作流编辑页，先确认再离开
                    if (!(await confirmLeaveWorkflow())) return;
                    const menu = activeMenu, nav = activeNav || "首页";
                    const st = useMenuStore.getState();
                    st.pinMenu(menu);
                    st.openToolCanvas(menu, nav);
                    onClose();
                    navigate(`/tools/${encodeURIComponent(menu)}/${encodeURIComponent(nav)}`);
                  })}
                >
                  <Plus size={13} /> 添加工具
                </button>
              </div>
              {!isLink && tPath.trim() && !tPath.startsWith("http") ? (
                <div className="settings-sub__hint" style={{ marginTop: 4, paddingLeft: 2 }}>
                  相对路径将存于 工作台根/{activeMenu || "菜单"}/{activeNav || "首页"}/{tPath.trim()}（缺目录逐级创建）
                </div>
              ) : null}

              {/* 工具列表：按当前导航过滤（未选导航时全量），逐条标注归属导航，可删除 */}
              <div className="tool-list">
                {visibleTools.length === 0 ? (
                  <div className="menu-list__empty">{activeNav ? `「${activeNav}」下暂无工具（在上方添加，或用「导航栏:」下拉切换导航）` : "该菜单栏暂无工具（在上方添加）"}</div>
                ) : (
                  <>
                    <div className="settings-sub__hint" style={{ marginBottom: 6 }}>
                      {activeNav ? `当前显示「${activeNav}」的 ${visibleTools.length} 个工具（用「导航栏:」下拉可切换导航）` : `全部 ${visibleTools.length} 个工具`}
                    </div>
                    <div className="mgmt-table mgmt-table--tools">
                      <div className="mgmt-table__head">
                        <span className="mgmt-table__cell" />
                        <span className="mgmt-table__cell">名称</span>
                        <span className="mgmt-table__cell">路径 / 启动方式</span>
                        <span className="mgmt-table__cell">所属导航</span>
                        <span className="mgmt-table__cell mgmt-table__cell--ops">操作</span>
                      </div>
                      {visibleTools.map((t) => (
                        <div key={t.工具名称} className="mgmt-table__row">
                          <span className="mgmt-table__cell"><ToolIcon name={t.图标} /></span>
                          <span className="mgmt-table__cell mgmt-table__cell--name">{t.工具名称}</span>
                          <span className="mgmt-table__cell mgmt-table__cell--path">[{t.启动方式}] {t.工具路径}</span>
                          <span className="mgmt-table__cell mgmt-table__cell--use">{t.nav || "首页"}</span>
                          <span className="mgmt-table__cell mgmt-table__cell--ops">
                            <button
                              className="tool-item__del"
                              title="删除该工具"
                              disabled={busy}
                              onClick={() => {
                                void (async () => {
                                  const ok = await confirmOpen({
                                    title: `删除工具「${t.工具名称}」？`,
                                    message: "仅从菜单配置中移除，磁盘文件不会删除。",
                                    danger: true,
                                    confirmText: "确认删除",
                                  });
                                  if (!ok) return;
                                  await run(
                                    () => sendCommand("menu.remove_tool", { menu: activeMenu, name: t.工具名称 }),
                                    `工具「${t.工具名称}」已删除`,
                                  );
                                })();
                              }}
                            >
                              <Trash2 size={13} />
                            </button>
                          </span>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </div>
          ) : null}


          {/* ================= 模型管理（多模型列表；OpenAI 兼容接口；配置保存在 config/llm.json） ================= */}
          {tab === "llm" ? (
            <div className="settings-display settings-general">
              <h3 className="settings-sub__title">
                模型管理 <span className="settings-sub__hint">（OpenAI 兼容接口；配置保存在 config/llm.json）</span>
              </h3>

              <div className="model-list">
                {buildProviderGroups(llmList?.models ?? [], llmList?.vendors ?? []).map((g) => {
                  const isEditing = editingGroupId === g.key;
                  const groupActive = g.models.some((m) => llmList?.active_id === m.id);
                  // 供应商实体组：API Key 状态以 vendors 集合为准；兜底组：看组内模型
                  const vendorEnt = g.vendorId
                    ? (llmList?.vendors ?? []).find((v) => v.id === g.vendorId)
                    : undefined;
                  const statusOk = vendorEnt
                    ? Boolean(String(vendorEnt.api_key ?? "").trim())
                    : g.models.every((m) => Boolean(String(m.api_key ?? "").trim()));
                  const vendorTitle = groupVendorName(g);
                  return (
                    <div key={g.key} className={"model-card" + (isEditing ? " is-editing" : "") + (groupActive ? " is-active" : "")}>
                      <div className="model-card__header">
                        <div className="model-card__info">
                          <span className="model-card__title">
                            <span className="model-card__name" title={vendorTitle}>{vendorTitle}</span>
                            {g.baseUrl ? (
                              <code className="model-card__model-id" title={g.baseUrl}>
                                {g.baseUrl.replace(/^https?:\/\//i, "")}
                              </code>
                            ) : null}
                          </span>
                          {g.models.length !== 1 ? <span className="model-card__count">{g.models.length} 个模型</span> : null}
                          {g.provider === "custom" ? <span className="model-card__badge">自定义</span> : null}
                          {groupActive ? <span className="model-card__badge model-card__badge--active">默认</span> : null}
                          <span className={"model-card__dot " + (statusOk ? "is-ok" : "is-err")} title={statusOk ? "已配置 API Key" : "未配置 API Key"} />
                        </div>
                        <div className="model-card__actions">
                          <button className="model-card__btn" disabled={llmBusy} onClick={() => toggleEditGroup(g)}>
                            <Pencil size={13} /> {isEditing ? "收起" : "编辑"}
                          </button>
                          {g.vendorId ? (
                            <button
                              className="model-card__btn model-card__btn--danger"
                              disabled={llmBusy}
                              title="删除该供应商卡片（其下模型保留，回落 Base URL 分组）"
                              onClick={() => void removeVendor(g)}
                            >
                              删除
                            </button>
                          ) : null}
                        </div>
                      </div>

                      {/* 折叠态：组内每个模型一行；0 模型供应商显示空提示 */}
                      {!isEditing ? (
                        <div className="model-card__rows">
                          {g.models.length === 0 ? (
                            <div className="model-card__row model-card__row--empty">
                              <div className="model-card__row-info">
                                <span className="model-card__row-name">暂无模型</span>
                              </div>
                              <div className="model-card__row-actions">
                                <span className="llm-field__hint">点「编辑」添加模型</span>
                              </div>
                            </div>
                          ) : g.models.map((m) => {
                            const isActive = llmList?.active_id === m.id;
                            const modelName = String(m.display_name || m.model || m.name).trim();
                            const realModel = String(m.model || "").trim();
                            const showModelId = Boolean(realModel && realModel !== modelName);
                            const keyOk = Boolean((m.api_key ?? "").trim());
                            return (
                              <div className="model-card__row" key={m.id}>
                                <div className="model-card__row-info">
                                  <span className="model-card__row-name" title={modelName}>{modelName}</span>
                                  {showModelId ? <code className="model-card__model-id" title={`上游模型 ID：${realModel}`}>{realModel}</code> : null}
                                  <span className={"model-card__dot " + (keyOk ? "is-ok" : "is-err")} />
                                </div>
                                <div className="model-card__row-actions">
                                  {isActive ? <span className="model-card__badge model-card__badge--active">默认</span> : (
                                    <button className="model-card__btn" disabled={llmBusy} onClick={() => void activateModel(m.id)}>设为默认</button>
                                  )}
                                  <button className="model-card__btn model-card__btn--danger" disabled={llmBusy} onClick={() => void removeModel(m.id)}><Trash2 size={13} /></button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      ) : null}

                      {/* 编辑态：供应商名称 + 共享字段 + 获取模型 + 组内模型行（各带高级设置）+ 测试/保存 */}
                      {isEditing ? (
                        <div className="model-card__form">
                          {/* 供应商名称（组级共享） */}
                          <div className="llm-field llm-field--wide">
                            <span>供应商名称</span>
                            <input
                              value={sharedDraft.vendor_name ?? ""}
                              placeholder="如：自研网关 / 公司代理（留空则显示 Base URL 主机名）"
                              maxLength={80}
                              spellCheck={false}
                              title="卡片头部大标题；留空则回落 Base URL 主机名"
                              onChange={(e) => setSharedDraft((d) => ({ ...d, vendor_name: e.target.value }))}
                            />
                          </div>

                          {/* 共享字段 */}
                          <div className="llm-grid llm-grid--model">
                            <label className="llm-field">
                              <span>服务商</span>
                              <select value={sharedDraft.provider ?? "custom"} onChange={(e) => setSharedDraft((d) => ({ ...d, provider: e.target.value }))}>
                                <option value="deepseek">DeepSeek</option>
                                <option value="openai">OpenAI</option>
                                <option value="custom">自定义</option>
                              </select>
                            </label>
                            <label className="llm-field">
                              <span>API 协议</span>
                              <select
                                value={sharedDraft.protocol ?? "chat_completions"}
                                title="API 协议：OpenAI 兼容 = Chat Completions 通用接口；Responses = OpenAI 新协议"
                                onChange={(e) => setSharedDraft((d) => ({ ...d, protocol: e.target.value }))}
                              >
                                <option value="chat_completions">OpenAI 兼容（通用）</option>
                                <option value="responses">OpenAI Responses（新）</option>
                              </select>
                            </label>
                            <label className="llm-field llm-field--wide">
                              <span>Base URL</span>
                              <input
                                value={sharedDraft.base_url ?? ""}
                                spellCheck={false}
                                placeholder="https://api.deepseek.com/v1"
                                onChange={(e) => setSharedDraft((d) => ({ ...d, base_url: e.target.value }))}
                              />
                            </label>
                            <label className="llm-field llm-field--wide">
                              <span>API Key</span>
                              <div className="llm-key">
                                <input
                                  type={llmShowKey ? "text" : "password"}
                                  value={sharedDraft.api_key ?? ""}
                                  spellCheck={false}
                                  autoComplete="off"
                                  placeholder="sk-..."
                                  onChange={(e) => setSharedDraft((d) => ({ ...d, api_key: e.target.value }))}
                                />
                                <button
                                  type="button"
                                  className="llm-key__eye"
                                  title={llmShowKey ? "隐藏 API Key" : "显示 API Key"}
                                  onClick={() => setLlmShowKey((v) => !v)}
                                >
                                  {llmShowKey ? <EyeOff size={14} /> : <Eye size={14} />}
                                </button>
                              </div>
                            </label>
                            <div className="llm-field llm-field--wide">
                              <div className="llm-fetch-bar">
                                <span>上游模型列表</span>
                                <button
                                  type="button"
                                  className="form-btn model-fetch-btn"
                                  disabled={llmBusy || remoteLoading}
                                  title="从当前 Base URL 的 /models 获取可用模型，无需先保存"
                                  onClick={() => void fetchRemoteModels()}
                                >
                                  <RefreshCw size={14} className={remoteLoading ? "is-spinning" : undefined} />
                                  {remoteLoading ? "获取中…" : "获取模型"}
                                </button>
                              </div>
                              {remoteModels.length > 0 ? (
                                <div className="llm-remote-summary">
                                  <small className="llm-field__hint">已获取 {remoteModels.length} 个上游模型，可勾选后批量添加</small>
                                  <button
                                    type="button"
                                    className="form-btn llm-remote-open"
                                    disabled={llmBusy || pickerBusy}
                                    title="再次打开「选择模型」弹框（使用已获取的列表，不重新请求上游）"
                                    onClick={() => setPickerOpen(true)}
                                  >
                                    选择模型{pickerSel.size > 0 ? `（已选 ${pickerSel.size}）` : ""}
                                  </button>
                                </div>
                              ) : (
                                <small className="llm-field__hint">填写 Base URL 与 API Key 后，点「获取模型」可拉取上游可用模型并批量选择</small>
                              )}
                            </div>
                          </div>

                          {/* 模型目录：组内每个模型各一行（上游模型 ID + 别名 + 展开高级设置 + 删除） */}
                          {g.models.map((m) => {
                            const rd: Partial<ModelEditDraft> = rowDrafts[m.id] ?? {};
                            const merged = { ...m, ...rd };
                            const advOpen = rowAdvancedOpen === m.id;
                            const efforts = Array.isArray(rd.reasoning_efforts) ? rd.reasoning_efforts : [];
                            return (
                              <div className="llm-field llm-field--wide" key={m.id}>
                                <div className="llm-model-row">
                                  <div className="llm-model-row__head">
                                    <input
                                      className="llm-model-row__id"
                                      value={String(rd.model ?? m.model ?? "")}
                                      spellCheck={false}
                                      placeholder="上游模型 ID"
                                      title="上游模型 ID（实际请求使用）"
                                      onChange={(e) => patchRow(m.id, { model: e.target.value })}
                                    />
                                    <input
                                      className="llm-model-row__alias"
                                      value={String(rd.display_name ?? m.display_name ?? "")}
                                      spellCheck={false}
                                      maxLength={80}
                                      placeholder="留空则显示模型名称或 ID"
                                      title="显示名称 / 别名"
                                      onChange={(e) => patchRow(m.id, { display_name: e.target.value })}
                                    />
                                    <button
                                      type="button"
                                      className="llm-model-row__toggle"
                                      title={advOpen ? "收起模型设置" : "展开模型设置"}
                                      onClick={() => setRowAdvancedOpen((v) => (v === m.id ? null : m.id))}
                                    >
                                      <ChevronRight
                                        size={14}
                                        className={"llm-model-row__chevron" + (advOpen ? " is-open" : "")}
                                      />
                                    </button>
                                    <button
                                      type="button"
                                      className="llm-model-row__delete"
                                      title="从当前服务商中删除该模型"
                                      disabled={llmBusy}
                                      onClick={() => void removeModel(m.id)}
                                    >
                                      <Trash2 size={13} />
                                    </button>
                                  </div>
                                  {advOpen ? (
                                    <div className="llm-model-row__body llm-grid llm-grid--model">
                                      <div className="llm-field llm-field--wide">
                                        <span>输入类型</span>
                                        <div className="llm-input-types">
                                          <label className="llm-vision-check" title="文本输入为默认能力，始终可用">
                                            <input type="checkbox" checked disabled />
                                            <span>文本</span>
                                          </label>
                                          <label className="llm-vision-check" title="勾选后，使用该模型的 Agent 对话可以附加图片（视觉理解）；不勾选时图片附件会被拒绝">
                                            <input
                                              type="checkbox"
                                              checked={merged.vision === true}
                                              onChange={(e) => patchRow(m.id, { vision: e.target.checked })}
                                            />
                                            <span>图片</span>
                                          </label>
                                        </div>
                                        <small className="llm-field__hint">不勾选「图片」时，Agent 对话中的图片附件会被拒绝</small>
                                      </div>
                                      <label className="llm-field">
                                        <span>上下文窗口（最大输入 tokens）</span>
                                        <input
                                          type="number"
                                          min={0}
                                          step={1024}
                                          placeholder="0 = 不发送"
                                          value={Number(rd.max_input_tokens ?? m.max_input_tokens ?? 0)}
                                          onChange={(e) => patchRow(m.id, {
                                            max_input_tokens: e.target.value === "" ? "" : Number(e.target.value),
                                          })}
                                        />
                                        <small className="llm-field__hint">
                                          {String(sharedDraft.protocol ?? "chat_completions") === "responses"
                                            ? "Responses 无标准输入上限字段：此值仅保存，不会随请求发送"
                                            : "0 表示不发送；填写后作为 max_input_tokens 发送，上游不支持时请保持 0"}
                                        </small>
                                      </label>
                                      <label className="llm-field">
                                        <span>最大输出 token 数</span>
                                        <input
                                          type="number"
                                          min={1}
                                          step={128}
                                          value={rd.max_tokens === undefined ? Number(m.max_tokens ?? 4096) : rd.max_tokens}
                                          onChange={(e) => patchRow(m.id, {
                                            max_tokens: e.target.value === "" ? "" : Number(e.target.value),
                                          })}
                                        />
                                        <small className="llm-field__hint">对应 Chat 的 max_tokens / Responses 的 max_output_tokens</small>
                                      </label>
                                      <div className="llm-field llm-field--wide">
                                        <div className="llm-effort-head">
                                          <span>推理等级</span>
                                          <label
                                            className={"settings-switch" + (efforts.length > 0 ? " is-on" : "")}
                                            title="开启后可配置该模型支持的思考档位"
                                          >
                                            <input
                                              type="checkbox"
                                              checked={efforts.length > 0}
                                              onChange={(e) => patchRow(m.id, {
                                                reasoning_efforts: e.target.checked
                                                  ? (efforts.length > 0 ? efforts : ["low", "medium", "high"])
                                                  : [],
                                              })}
                                            />
                                            <span className="settings-switch__track"><span className="settings-switch__thumb" /></span>
                                          </label>
                                        </div>
                                        {efforts.length > 0 ? (
                                          <div className="llm-effort-table">
                                            <div className="llm-effort-table__head">
                                              <span>档位</span>
                                              <span>API 参数值</span>
                                              <span />
                                            </div>
                                            {efforts.map((level, idx) => (
                                              <div className="llm-effort-row" key={`${level}-${idx}`}>
                                                <select
                                                  value={level}
                                                  onChange={(e) => {
                                                    const next = efforts.map((v, i) => (i === idx ? e.target.value : v));
                                                    patchRow(m.id, { reasoning_efforts: next.filter((v, i) => next.indexOf(v) === i) });
                                                  }}
                                                >
                                                  {MODEL_REASONING_EFFORTS.map((v) => (
                                                    <option key={v} value={v}>{v === "none" ? "默认（关闭思考）" : v}</option>
                                                  ))}
                                                </select>
                                                <input
                                                  className="llm-effort-value"
                                                  value={level}
                                                  readOnly
                                                  tabIndex={-1}
                                                  title="该档位随请求发送的 reasoning_effort 参数值"
                                                />
                                                <button
                                                  type="button"
                                                  className="llm-effort-remove"
                                                  title="删除该档位"
                                                  onClick={() => patchRow(m.id, {
                                                    reasoning_efforts: efforts.filter((_, i) => i !== idx),
                                                  })}
                                                >
                                                  <Trash2 size={13} />
                                                </button>
                                              </div>
                                            ))}
                                            <button
                                              type="button"
                                              className="form-btn llm-effort-add"
                                              onClick={() => {
                                                const next = MODEL_REASONING_EFFORTS.find((v) => !efforts.includes(v));
                                                patchRow(m.id, { reasoning_efforts: next ? [...efforts, next] : efforts });
                                              }}
                                            >
                                              <Plus size={13} /> 添加档位
                                            </button>
                                          </div>
                                        ) : (
                                          <small className="llm-field__hint">未开启：对话时不限制该模型的思考档位</small>
                                        )}
                                      </div>
                                    </div>
                                  ) : null}
                                </div>
                              </div>
                            );
                          })}

                          <div className="llm-actions">
                            <span className="llm-actions__spacer" />
                            <button className="form-btn" disabled={llmBusy || remoteLoading} onClick={() => void testEditGroup(g)}>
                              <Activity size={14} /> 测试连接
                            </button>
                            <button className="form-btn primary" disabled={llmBusy || remoteLoading} onClick={() => void saveEditGroup(g)}>
                              <Save size={14} /> 保存配置
                            </button>
                          </div>
                          {llmResult ? (
                            <div className={"llm-result" + (llmResult.ok ? " is-ok" : " is-err")}>{llmResult.text}</div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>

              {/* 添加模型提供商：新建供应商卡片（可 0 模型），自动展开编辑态 */}
              <div className="model-list__add">
                <button
                  className="model-list__add-vendor"
                  disabled={llmBusy}
                  title="添加一张新的供应商卡片；先建卡再填 Base URL / API Key 并往里添加模型"
                  onClick={() => void addNewVendor()}
                >
                  <Plus size={14} /> 添加模型提供商
                </button>
              </div>
            </div>
          ) : null}

          {/* ================= 资源页签：直接嵌入管理面板（不带遮罩，由面板自己滚动） ================= */}
          {tab === "skills" ? <SkillLibraryModal embedded /> : null}
          {tab === "mcps" ? <McpManagerModal embedded onClose={() => {}} /> : null}
          {tab === "knowledge" ? <KnowledgeManagerModal embedded /> : null}
          {tab === "subagents" ? <SubagentManagerModal embedded onClose={() => {}} /> : null}
          {/* 插件库：本地导入 + 已安装管理（设置内嵌模式无「使用」按钮，导入/删除/配置默认参数） */}
          {tab === "plugins" ? <PluginLibraryModal embedded /> : null}

          {/* ================= Agent 记忆（全局共享 + 单 Agent 专属，可在此编辑/AI 整理） ================= */}
          {tab === "memory" ? <MemoryManagerModal embedded /> : null}

          {/* ================= 浏览器 Profile（内嵌 ProfileManager 管理列表） ================= */}
          {tab === "browser" ? <ProfileManager embedded /> : null}
          {/* ================= 浏览器扩展（内嵌 ExtensionManager 管理列表） ================= */}
          {tab === "browser" ? <ExtensionManager embedded /> : null}

          {/* ================= 备份管理（Gitee 仓库：配置 + 定时/立即备份） ================= */}
          {tab === "backup" ? (
            <div className="settings-update">
              <header className="update-head">
                <h3 className="settings-sub__title">备份管理</h3>
                <p className="update-head__desc">
                  将工作台数据备份到 Gitee 仓库；应用存活期间每 10 秒检测一次定时规则，命中即自动备份。
                </p>
              </header>

              {/* Gitee 仓库 */}
              <section className="update-card">
                <div className="update-source">
                  <div className="update-source__info">
                    <span className="update-source__label">Gitee 仓库</span>
                  </div>
                </div>
                <div className="form-row">
                  <input
                    type="text"
                    placeholder="https://gitee.com/用户名/仓库名"
                    value={backupConfig.gitee_url}
                    onChange={(e) => setBackupConfig((p) => ({ ...p, gitee_url: e.target.value }))}
                  />
                </div>
                <div className="form-row">
                  <input
                    type={backupTokenVisible ? "text" : "password"}
                    placeholder="Gitee 访问令牌（Gitee 个人设置 → 访问令牌）"
                    value={backupConfig.token}
                    onChange={(e) => setBackupConfig((p) => ({ ...p, token: e.target.value }))}
                  />
                  <button
                    type="button"
                    className="form-btn icon-pick"
                    title={backupTokenVisible ? "隐藏令牌" : "显示令牌"}
                    onClick={() => setBackupTokenVisible((v) => !v)}
                  >
                    {backupTokenVisible ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
                <div className="update-actions">
                  <button
                    className="form-btn"
                    disabled={backupTesting || !backupConfig.gitee_url}
                    title="测试 Gitee 仓库 URL 与访问令牌是否可用"
                    onClick={() => void backupTest()}
                  >
                    {backupTesting ? <RefreshCw size={13} className="spin" /> : <Archive size={13} />} 测试连接
                  </button>
                  {backupTestResult ? (
                    <div className={`up-status up-status--${backupTestResult.ok ? "ok" : "err"}`}>
                      <span>{backupTestResult.ok ? "✓ 连接成功" : `✗ ${backupTestResult.message}`}</span>
                    </div>
                  ) : (
                    <span className="update-actions__tip">填写仓库 URL 与令牌后点「测试连接」验证可用性。</span>
                  )}
                </div>
              </section>

              {/* 定时备份 */}
              <section className="update-card">
                <div className="update-source">
                  <div className="update-source__info">
                    <span className="update-source__label">定时备份</span>
                  </div>
                </div>
                <div className="settings-row">
                  <div className="settings-row__main">
                    <div className="settings-row__label">启用定时备份</div>
                    <div className="settings-row__desc">应用存活期间每 10 秒检测一次，命中定时规则即自动执行备份。</div>
                  </div>
                  <div className="settings-row__ctrl">
                    <label className={"settings-switch" + (backupConfig.enabled ? " is-on" : "")} title="启用定时备份">
                      <input
                        type="checkbox"
                        checked={backupConfig.enabled}
                        onChange={(e) => setBackupConfig((p) => ({ ...p, enabled: e.target.checked }))}
                      />
                      <span className="settings-switch__track"><span className="settings-switch__thumb" /></span>
                    </label>
                  </div>
                </div>
                <div className="form-row">
                  <input
                    type="text"
                    placeholder="0 3 * * *"
                    title="定时规则（Cron：分 时 日 月 周）"
                    value={backupConfig.cron}
                    onChange={(e) => setBackupConfig((p) => ({ ...p, cron: e.target.value }))}
                  />
                </div>
              </section>

              {/* 备份范围 */}
              <section className="update-card">
                <div className="update-source">
                  <div className="update-source__info">
                    <span className="update-source__label">备份范围</span>
                  </div>
                </div>
                <div className="form-row">
                  {BACKUP_SCOPE_LABELS.map(([key, label]) => (
                    <label key={key} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <input
                        type="checkbox"
                        checked={backupConfig.scope.includes(key)}
                        onChange={() => toggleBackupScope(key)}
                      />
                      {label}
                    </label>
                  ))}
                </div>
              </section>

              {/* 备份状态 + 操作 */}
              <section className="update-card">
                <div className="update-source">
                  <div className="update-source__info">
                    <span className="update-source__label">备份状态</span>
                  </div>
                </div>
                {backupConfig.last_backup_at ? (
                  <div className="up-status up-status--ok">
                    <span>上次备份：{backupConfig.last_backup_at}{backupConfig.last_backup_status ? `  ${backupConfig.last_backup_status}` : "  ✓ 成功"}</span>
                  </div>
                ) : (
                  <span className="update-actions__tip">尚未执行过备份。</span>
                )}
                {backupConfig.last_error ? (
                  <div className="up-status up-status--err">
                    <span>错误：{backupConfig.last_error}</span>
                  </div>
                ) : null}
                <div className="update-actions">
                  <button
                    className="form-btn primary"
                    disabled={backupRunning || !backupConfig.gitee_url}
                    title="立即执行一次备份"
                    onClick={() => void backupRunNow()}
                  >
                    {backupRunning ? <RefreshCw size={13} className="spin" /> : <Archive size={13} />} 立即备份
                  </button>
                  <button
                    className="form-btn"
                    title="保存备份配置（仓库 / 令牌 / 定时规则 / 备份范围）"
                    onClick={() => void backupSave()}
                  >
                    <Save size={13} /> 保存配置
                  </button>
                </div>
              </section>

              {/* 还原备份 */}
              <section className="update-card">
                <div className="update-source">
                  <div className="update-source__info">
                    <span className="update-source__label">还原备份</span>
                  </div>
                </div>
                <div className="update-actions">
                  <button
                    className="form-btn"
                    disabled={backupListLoading || !backupConfig.gitee_url}
                    onClick={() => void backupListFiles()}
                  >
                    {backupListLoading ? <RefreshCw size={13} className="spin" /> : <Archive size={13} />} 查看备份文件
                  </button>
                </div>

                {backupListError ? (
                  <div className="up-status up-status--err">
                    <span>{backupListError}</span>
                  </div>
                ) : null}

                {backupFileList.length > 0 ? (
                  <>
                    <div style={{ maxHeight: 260, overflowY: "auto", margin: "8px 0" }}>
                      {backupFileList.map((f) => (
                        <label
                          key={f.path}
                          style={{
                            display: "flex", alignItems: "center", gap: 8,
                            padding: "4px 8px", cursor: "pointer",
                            borderBottom: "1px solid var(--border, #333)",
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={restoreSelected.includes(f.path)}
                            onChange={() => toggleRestoreFile(f.path)}
                          />
                          <span style={{
                            flex: 1, overflow: "hidden", textOverflow: "ellipsis",
                            whiteSpace: "nowrap", fontSize: "0.9em",
                          }} title={f.path}>
                            {f.path}
                          </span>
                          {f.last_modified ? (
                            <span style={{ color: "var(--text-muted, #888)", fontSize: "0.8em", flexShrink: 0 }}>
                              {f.last_modified.slice(0, 16).replace("T", " ")}
                            </span>
                          ) : null}
                        </label>
                      ))}
                    </div>
                    <div className="update-actions">
                      <button
                        className="form-btn primary"
                        disabled={restoring || restoreSelected.length === 0}
                        onClick={() => void backupRestore()}
                      >
                        {restoring ? <RefreshCw size={13} className="spin" /> : null}
                        还原选中（{restoreSelected.length}）
                      </button>
                    </div>
                  </>
                ) : (!backupListLoading && !backupListError) ? (
                  <span className="update-actions__tip">暂无备份记录，请先执行一次备份。</span>
                ) : null}
              </section>
            </div>
          ) : null}

          {/* ================= 更新设置（GitHub 检查更新 + 工作台介绍/点赞 + 版本更新记录） =================
              检查更新：update.check 对比本地版本与内置仓库（UPDATE_REPO）latest Release；无仓库配置 UI */}
          {tab === "update" ? (
            <div className="settings-update">
              <header className="update-head">
                <h3 className="settings-sub__title">检查更新</h3>
                <p className="update-head__desc">
                  默认从 GitHub 检查，网络受限时可切换 Gitee 镜像；检查结果会与本地版本对比，有新版可直接下载安装。
                </p>
              </header>

              <section className="update-card">
                <div className="update-source">
                  <div className="update-source__info">
                    <span className="update-source__label">更新源</span>
                    <code className="update-source__repo">{UPDATE_REPOS[upSource]}</code>
                  </div>
                  <div className="up-source__seg">
                    {(["github", "gitee"] as const).map((src) => (
                      <button
                        key={src}
                        type="button"
                        className={"up-source__btn" + (upSource === src ? " is-active" : "")}
                        onClick={() => void changeSource(src)}
                        title={src === "gitee" ? "使用 Gitee 镜像仓库检查（适合无法访问 GitHub 的网络）" : "使用 GitHub 官方仓库检查"}
                      >
                        {src === "gitee" ? "Gitee" : "GitHub"}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="update-actions">
                  <button
                    className="form-btn primary"
                    disabled={upChecking}
                    title={`检查 ${upSource === "gitee" ? "Gitee" : "GitHub"} 是否有新版本`}
                    onClick={() => void checkUpdate()}
                  >
                    {upChecking ? <RefreshCw size={13} className="spin" /> : <Download size={13} />} 检查更新
                  </button>
                  {upResult.kind !== "idle" ? (
                    <div className={`up-status up-status--${upResult.kind}`}>
                      {upResult.kind === "update" ? (
                        <>
                          <span>{upResult.msg}</span>
                          {upResult.url ? (
                            <a className="up-status__link" href={upResult.url} target="_blank" rel="noreferrer">查看更新内容 →</a>
                          ) : null}
                        </>
                      ) : (
                        <span>{upResult.msg}</span>
                      )}
                    </div>
                  ) : (
                    <span className="update-actions__tip">尚未检查，点击「检查更新」获取最新版本信息。</span>
                  )}
                </div>

                {/* v2.2.4：程序内一键下载安装。仅 Windows 且 Release 含 win-setup.exe 时可用；
                    其它平台提示前往 GitHub 手动下载。 */}
                {upResult.kind === "update" ? (
                  <div className="up-install">
                    {upResult.platform.includes("win") && upResult.asset ? (
                      <>
                        <div className="form-row">
                          {!upPath ? (
                            <button
                              className="form-btn primary"
                              disabled={upDownloading}
                              title="从当前更新源下载安装包到应用 updates/ 目录"
                              onClick={() => void startDownload()}
                            >
                              {upDownloading ? <RefreshCw size={13} className="spin" /> : <Download size={13} />}
                              {upDownloading ? `下载中 ${upPercent}%` : "下载并安装"}
                            </button>
                          ) : (
                            <button
                              className="form-btn primary"
                              disabled={upInstalling}
                              title="启动静默安装，应用将自动退出以完成更新"
                              onClick={() => void startInstall()}
                            >
                              {upInstalling ? <RefreshCw size={13} className="spin" /> : <Download size={13} />}
                              {upInstalling ? "正在安装…" : "立即安装"}
                            </button>
                          )}
                          <span className="settings-sub__hint">
                            {upPath ? `已下载：${upResult.asset.name}` : `安装包：${upResult.asset.name}（${(upResult.asset.size / 1048576).toFixed(1)} MB）`}
                          </span>
                        </div>
                        {upDownloading ? (
                          <div className="up-progress">
                            <div className="up-progress__bar" style={{ width: `${upPercent}%` }} />
                          </div>
                        ) : null}
                        <p className="up-install__note">
                          点「立即安装」后将启动静默安装并自动退出应用；安装完成后会自动重新启动新版本。若安装失败可到上方「查看更新内容」手动下载。
                        </p>
                      </>
                    ) : (
                      /* v3.1.48：区分两种情况——Windows 但该 Release 没有 win-setup.exe 安装包（去手动下载）；
                          非 Windows 平台才提示"暂不支持程序内自动安装" */
                      upResult.platform.includes("win") ? (
                        <p className="up-install__note">
                          该 Release 未提供可自动安装的安装包（*-win-setup.exe），请点上方「查看更新内容」前往 {upSource === "gitee" ? "Gitee" : "GitHub"} 手动下载。
                        </p>
                      ) : (
                        <p className="up-install__note">
                          当前平台暂不支持程序内自动安装，请点上方「查看更新内容」前往 {upSource === "gitee" ? "Gitee" : "GitHub"} 手动下载。
                        </p>
                      )
                    )}
                  </div>
                ) : null}
              </section>

              {/* 工作台介绍 + GitHub 点赞推荐 */}
              <section className="update-card update-card--intro">
                <div className="update-intro">
                  <div className="update-intro__badge">Daybreak Deck</div>
                  <p className="update-intro__text">
                    Daybreak Deck 是一款面向 Windows 的桌面工作台：菜单栏、导航栏与工具全可配置，
                    支持全局快捷键启动本机工具，并用工作流与 Agent 把多个工具串起来；本地运行、数据不出机器。
                    若觉得好用，欢迎去 GitHub 点个 Star 支持持续更新！
                  </p>
                </div>
                <a
                  className="update-star"
                  href={`https://github.com/${UPDATE_REPO}`}
                  target="_blank"
                  rel="noreferrer"
                  title="在新标签页打开仓库并点赞（Star）"
                >
                  <Star size={15} /> 去 GitHub 点赞
                </a>
              </section>

              {/* 版本更新记录（历史静态数据） */}
              <section className="update-card update-card--log">
                <AboutDialog />
              </section>
            </div>
          ) : null}
          </div>
        </div>
        {/* 右下角拉伸把手（min 680x420 / max 1600x1000，且不超过视口；首次拖动锚定左上角 → 单向拉伸；全屏时隐藏） */}
        {!fs ? (
          <div
            className={"resize-grip" + (resizing ? " is-resizing" : "")}
            onPointerDown={onGripPointerDown}
            title="拖动拉伸（最小 680x420）"
          />
        ) : null}

        {/* 「选择模型」弹框：勾选多个上游模型后批量入库（覆盖在模型管理页之上） */}
        {pickerOpen && remoteModels.length > 0 ? (
          <div className="model-picker" role="dialog" aria-modal="true">
            <div className="model-picker__panel">
              <div className="model-picker__head">
                <h4 className="model-picker__title">选择模型</h4>
                <button type="button" className="model-picker__close" title="关闭" onClick={() => setPickerOpen(false)}>
                  <X size={16} />
                </button>
              </div>
              <p className="model-picker__desc">以下是模型提供商的可用模型，勾选的模型即为模型列表。</p>
              <div className="model-picker__search">
                <input
                  type="text"
                  value={pickerQuery}
                  placeholder="搜索模型"
                  spellCheck={false}
                  onChange={(e) => setPickerQuery(e.target.value)}
                />
                <button
                  type="button"
                  className="model-picker__select-all"
                  title={pickerAllSelected ? "取消选中当前列表全部模型" : "选中当前列表全部模型"}
                  onClick={() => togglePickerAll()}
                >
                  {pickerAllSelected ? "全不选" : "全选"}
                </button>
              </div>
              <div className="model-picker__list">
                {pickerFiltered.length > 0 ? pickerFiltered.map((id) => (
                  <label key={id} className={"model-picker__item" + (pickerSel.has(id) ? " is-on" : "")}>
                    <input
                      type="checkbox"
                      checked={pickerSel.has(id)}
                      onChange={(e) => togglePickerModel(id, e.target.checked)}
                    />
                    <span className="model-picker__name" title={id}>{id}</span>
                  </label>
                )) : (
                  <div className="model-picker__empty">无匹配的模型</div>
                )}
              </div>
              <div className="model-picker__foot">
                <span className="model-picker__count">已选 {pickerSel.size} / {remoteModels.length}</span>
                <button type="button" className="form-btn" disabled={pickerBusy} onClick={() => setPickerOpen(false)}>
                  取消
                </button>
                <button
                  type="button"
                  className="form-btn primary"
                  disabled={pickerBusy || pickerSel.size === 0}
                  onClick={() => void savePickerModels()}
                >
                  <Save size={14} /> 保存
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
