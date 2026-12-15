import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import {
  ArrowLeft, ArrowRight, ChevronDown, ChevronRight, Code, Eye, ExternalLink, FileText, Folder, FolderOpen, Globe,
  Loader2, RefreshCw, X,
} from "lucide-react";
import { BridgeCommandError, sendCommand } from "../../services/ws";
import { normalizeUrl, useBrowserStore } from "../browser/store";
import { useNativeBrowserSuspend } from "../browser/useNativeBrowserSuspend";
import { useDetachStore } from "../floating/detachStore";
import { useToast } from "../../components/toast";
import { Markdown } from "../chat/Markdown";
import "./AgentSidebar.css";

/** 可直接预览的文本类扩展名（其余文件交给系统打开） */
const TEXT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "json", "csv", "yaml", "yml", "log", "js", "ts", "tsx", "jsx",
  "py", "css", "html", "htm", "xml", "sh", "cmd", "ini", "toml",
]);

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function isTextFile(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return TEXT_EXTENSIONS.has(ext);
}

/** Markdown 文件：预览支持「渲染 / 源文」双视图切换 */
function isMarkdownFile(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return ext === "md" || ext === "markdown";
}

/** HTML 文件：预览支持「渲染 / 源码」双视图切换（渲染走沙箱 iframe） */
function isHtmlFile(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return ext === "html" || ext === "htm";
}

interface TreeNode {
  name: string;
  path: string;
  type: "dir" | "file";
  size: number;
  children: TreeNode[];
}

function buildTree(entries: WorkspaceEntry[]): TreeNode[] {
  const nodeMap = new Map<string, TreeNode>();
  const root: TreeNode[] = [];

  for (const entry of entries) {
    nodeMap.set(entry.path, {
      name: entry.path.split("/").pop() || entry.path,
      path: entry.path,
      type: entry.type,
      size: entry.size,
      children: [],
    });
  }

  for (const entry of entries) {
    const node = nodeMap.get(entry.path)!;
    const lastSlash = entry.path.lastIndexOf("/");
    const parentPath = lastSlash === -1 ? "" : entry.path.slice(0, lastSlash);
    if (parentPath === "") {
      root.push(node);
    } else {
      const parent = nodeMap.get(parentPath);
      if (parent && parent.type === "dir") {
        parent.children.push(node);
      } else {
        root.push(node);
      }
    }
  }

  const sortRec = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, "en");
    });
    for (const n of nodes) sortRec(n.children);
  };
  sortRec(root);
  return root;
}

/** workspace.list 返回的单个条目（后端按「目录优先 + 路径」排序） */
interface WorkspaceEntry {
  path: string;
  type: "dir" | "file";
  size: number;
}

/** 应用内可预览的图片扩展名（后端 workspace.image 白名单同源；svg 有脚本注入面，走文本通道不放行） */
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp"]);

function isImageFile(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXTENSIONS.has(ext);
}

interface PreviewState {
  path: string;
  content: string;
  truncated: boolean;
  /** 图片预览：image MIME；无 = 文本/md */
  mime?: string;
  /** 图片预览：base64 数据 */
  data?: string;
  /** 预览不可用（超过大小上限 / 读取失败）：显示空态 + 系统打开入口 */
  error?: string;
}

interface AgentSidebarProps {
  agentId: string;
  /** 侧边栏宽度（px），由父级拖拽控制 */
  width: number;
  /** Agent 自定义工作区；为空时回退到默认目录 */
  workspace: string;
  /** 历史浮层/确认弹窗/拖拽调宽时为 true，原生浏览器需暂时隐藏 */
  suspended: boolean;
  /** Agent 绑定的私有浏览器 profile id（空/"shared" = 共享）；影响专属标签会话键的 ·<profile> 后缀 */
  browserProfileId?: string;
  onClose: () => void;
}

/**
 * 全局 Agent 详情页右侧边栏：只读文件列表 + 内置浏览器。
 * 浏览器复用 useBrowserStore 与 BrowserPage 的原生/iframe 双模式策略；
 * 「浏览器」子页签默认只显示该 Agent 的专属标签（与后端 native 会话键
 * 浏览器::Agent-<agentId 前 8 位> 一致），不跟随全局激活标签。
 */
export function AgentSidebar({ agentId, width, workspace, suspended, browserProfileId, onClose }: AgentSidebarProps) {
  const toast = useToast();
  const navigate = useNavigate();
  const [tab, setTab] = useState<"files" | "browser">("files");

  /** ============================ 文件页签 ============================ */
  // 相对路径由后端按项目根解析；为空时使用 Agent 默认工作区
  const root = workspace.trim() || `data/workspaces/agents/${agentId}`;
  const [rootAbs, setRootAbs] = useState("");
  const [entries, setEntries] = useState<WorkspaceEntry[]>([]);
  const [truncated, setTruncated] = useState(false);
  // 首次挂载先展示加载态：列表请求带 250ms 防抖，避免闪一下「目录为空」
  const [filesLoading, setFilesLoading] = useState(true);
  const [filesError, setFilesError] = useState("");
  // 目录不存在单独处理：Agent 还没运行过属于正常空状态，不弹错误
  const [filesMissing, setFilesMissing] = useState(false);
  const [filter, setFilter] = useState("");
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [previewLoading, setPreviewLoading] = useState("");
  // 文本预览高度（px）：null = 尚未拖过分隔线，走 CSS 默认 45%；拖过后存像素值精确跟手
  const [previewPx, setPreviewPx] = useState<number | null>(null);
  // md 双视图：默认渲染态；换文件时重置（不跨文件记忆用户选择）
  // md/html 双视图：默认渲染态；换文件时重置（不跨文件记忆用户选择）
  const [viewMode, setViewMode] = useState<"rendered" | "source">("rendered");
  const paneRef = useRef<HTMLDivElement | null>(null);
  const resizingRef = useRef(false);
  const listSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set());
  const tree = useMemo(() => buildTree(entries), [entries]);

  const loadFiles = useCallback(async () => {
    const seq = ++listSeqRef.current;
    setFilesLoading(true);
    setFilesError("");
    setFilesMissing(false);
    try {
      const r = await sendCommand("workspace.list", { path: root });
      if (seq !== listSeqRef.current) return;
      setRootAbs(String(r.path ?? "") || root);
      const list = Array.isArray(r.entries) ? r.entries : [];
      const nextEntries = list
        .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object")
        .map((item) => ({
          path: String(item.path ?? ""),
          type: item.type === "dir" ? "dir" as const : "file" as const,
          size: Number(item.size) || 0,
        }))
        .filter((item) => item.path);
      setEntries(nextEntries);
      // 切换工作区/文件被删后，旧预览不再属于当前目录，直接收起
      setPreview((cur) => (cur && !nextEntries.some((item) => item.path === cur.path) ? null : cur));
      setTruncated(r.truncated === true);
    } catch (e) {
      if (seq !== listSeqRef.current) return;
      setEntries([]);
      setTruncated(false);
      // 根路径未知时不再保留上一次的绝对路径，避免打开错误目录
      setRootAbs("");
      const code = e instanceof BridgeCommandError ? e.code : "";
      // WORKSPACE_INVALID 且提示不存在：视为「目录尚未创建」的空状态
      if (code === "WORKSPACE_INVALID" && errText(e).includes("不存在")) {
        setFilesMissing(true);
      } else {
        setFilesError(errText(e));
      }
    } finally {
      if (seq === listSeqRef.current) setFilesLoading(false);
    }
  }, [root]);

  useEffect(() => {
    if (tab !== "files") return;
    // 配置栏编辑工作区会连续触发，做短防抖避免每个按键都发一次 list
    const timer = window.setTimeout(() => { void loadFiles(); }, 250);
    return () => window.clearTimeout(timer);
  }, [tab, loadFiles]);

  const filteredEntries = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((entry) => entry.path.toLowerCase().includes(q));
  }, [entries, filter]);

  const toggleDir = useCallback((path: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  /** 拖动「列表 ↔ 文本预览」分割线：像素高度 + rAF 合帧 + 可用区全行程钳位。
   *  旧实现三处问题：① 按 pane 全高做 15/80% 钳位，把手只能活动在中段 65% 区间，
   *  越界即「瞬移/不跟手」；② 每个 mousemove 都 setState 且按 1% 量化，与鼠标不同步；
   *  ③ 列表高度每帧被挤压，滚动锚定把文本区内容顶动。修正后：行程按「可用高度」
   *  （pane − 工具条 − 把手行）计算，mousemove 只记最新坐标、每帧 rAF 结算一次，
   *  松手补最后一帧；列表禁用滚动锚定（.agent-sidebar__list 的 overflow-anchor:none）。 */
  function startPreviewResize(e: React.MouseEvent) {
    e.preventDefault();
    const pane = paneRef.current;
    if (!pane) return;
    resizingRef.current = true;

    const handleEl = e.currentTarget;
    const paneH = pane.clientHeight;
    const toolbarH = (pane.querySelector(".agent-sidebar__toolbar") as HTMLElement | null)?.clientHeight ?? 0;
    const available = Math.max(40, paneH - toolbarH - 6); // 6px = 分割线行高
    const minH = 48; // 至少保留预览标题行
    const maxH = Math.round(available * 0.95); // 给列表留一线空间，避免压成 0
    // 起点 = 当前实际渲染的预览高度（首次为 CSS 默认 45%，之后是上次拖拽结果）
    const measured = (handleEl.nextElementSibling as HTMLElement | null)?.getBoundingClientRect().height ?? 0;
    const startH = Math.min(maxH, Math.max(minH, measured || Math.round(available * 0.45)));
    const startY = e.clientY;
    let raf = 0;
    let latestY = startY;

    const apply = () => {
      raf = 0;
      // 鼠标上移 → 预览变高：next = 起点 + (按下时 Y − 当前 Y)
      setPreviewPx(Math.min(maxH, Math.max(minH, startH + (startY - latestY))));
    };
    const onMove = (me: MouseEvent) => {
      if (!resizingRef.current) return;
      latestY = me.clientY;
      if (!raf) raf = requestAnimationFrame(apply); // 至多每帧结算一次，中间事件只覆盖坐标
    };
    const onUp = () => {
      resizingRef.current = false;
      if (raf) { cancelAnimationFrame(raf); apply(); } // 补最后一帧，停在松手位置
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };

    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }

  function renderTreeNode(node: TreeNode, depth: number) {
    const pad = 7 + depth * 16;
    if (node.type === "dir") {
      const expanded = expandedDirs.has(node.path);
      return (
        <div key={node.path}>
          <button
            type="button"
            className={"agent-sidebar__entry is-dir" + (expanded ? " is-expanded" : "")}
            style={{ paddingLeft: pad }}
            onClick={() => toggleDir(node.path)}
            title={node.path}
          >
            {expanded ? (
              <ChevronDown size={12} className="agent-sidebar__chevron" />
            ) : (
              <ChevronRight size={12} className="agent-sidebar__chevron" />
            )}
            <Folder size={13} />
            <span className="agent-sidebar__entry-path">{node.name}</span>
          </button>
          {expanded && node.children.length > 0 ? (
            node.children.map((child) => renderTreeNode(child, depth + 1))
          ) : null}
        </div>
      );
    }
    return (
      <button
        key={node.path}
        type="button"
        className={"agent-sidebar__entry" + (preview?.path === node.path ? " is-active" : "")}
        style={{ paddingLeft: pad }}
        onClick={() => void openEntry({ path: node.path, type: "file", size: node.size })}
        title={node.path}
      >
        <span className="agent-sidebar__chevron" style={{ visibility: "hidden" }}>
          <ChevronRight size={12} />
        </span>
        <FileText size={13} />
        <span className="agent-sidebar__entry-path">{node.name}</span>
        {formatBytes(node.size) ? (
          <span className="agent-sidebar__entry-size">{formatBytes(node.size)}</span>
        ) : null}
      </button>
    );
  }

  async function openRootFolder() {
    if (!rootAbs) return;
    try {
      await sendCommand("shell.open_folder", { path: rootAbs });
    } catch (e) {
      toast.err(`打开文件夹失败：${errText(e)}`);
    }
  }

  /** 交给系统默认程序打开（shell.open_folder 对文件路径在 Windows 上走 startfile） */
  async function openInSystem(relPath?: string) {
    if (!rootAbs) return;
    const target = relPath
      ? `${rootAbs.replace(/[\\/]+$/, "")}/${relPath}`
      : rootAbs;
    try {
      await sendCommand("shell.open_folder", { path: target });
    } catch (e) {
      toast.err(`打开文件失败：${errText(e)}`);
    }
  }

  /** 点击条目：文本/md 内联预览，图片走 workspace.image 应用内预览，其余交给系统打开 */
  async function openEntry(entry: WorkspaceEntry) {
    if (entry.type !== "file" || !rootAbs) return;
    if (isImageFile(entry.path)) {
      const seq = ++previewSeqRef.current;
      setPreviewLoading(entry.path);
      try {
        const r = await sendCommand("workspace.image", {
          path: rootAbs,
          file: entry.path,
          max_bytes: 4 * 1024 * 1024,
        });
        if (seq !== previewSeqRef.current) return;
        setPreview({
          path: entry.path,
          content: "",
          truncated: false,
          mime: String(r.mime ?? ""),
          data: String(r.data ?? ""),
        });
      } catch (e) {
        // 超限/格式不支持：预览空态保留路径，给「用系统程序打开」兜底入口
        if (seq === previewSeqRef.current) {
          setPreview({
            path: entry.path,
            content: "",
            truncated: false,
            error: `${errText(e)}（可改用系统程序查看）`,
          });
        }
      } finally {
        if (seq === previewSeqRef.current) setPreviewLoading("");
      }
      return;
    }
    if (!isTextFile(entry.path)) {
      void openInSystem(entry.path);
      return;
    }
    const seq = ++previewSeqRef.current;
    setPreviewLoading(entry.path);
    try {
      const r = await sendCommand("workspace.read", {
        path: rootAbs,
        file: entry.path,
        max_bytes: 65536,
      });
      if (seq !== previewSeqRef.current) return;
      if (r.binary === true) {
        // 扩展名像文本但内容是二进制：仍交给系统打开
        setPreview(null);
        void openInSystem(entry.path);
        return;
      }
      setPreview({
        path: entry.path,
        content: String(r.content ?? ""),
        truncated: r.truncated === true,
      });
      setViewMode("rendered"); // 新文件统一从渲染视图开始
    } catch (e) {
      if (seq === previewSeqRef.current) toast.err(`读取文件失败：${errText(e)}`);
    } finally {
      if (seq === previewSeqRef.current) setPreviewLoading("");
    }
  }

  /** ============================ 浏览器页签 ============================ */
  const tabs = useBrowserStore((s) => s.tabs);
  const activeId = useBrowserStore((s) => s.activeId);
  // 该 Agent 专属浏览器标签（与后端 native 会话键一致；绑定私有 profile 时带 ·<profile> 后缀）
  const agentTabName = `Agent-${agentId.slice(0, 8)}`;
  const agentProfileSuffix = browserProfileId && browserProfileId !== "shared" ? browserProfileId : "";
  const agentTabId = agentProfileSuffix
    ? `浏览器::${agentTabName}·${agentProfileSuffix}`
    : `浏览器::${agentTabName}`;
  const agentTab = tabs.find((t) => t.id === agentTabId);
  // 注意：不能回退到全局激活标签。首次切到「浏览器」时专属标签尚未创建，
  // 若此时把全局标签（如用户正拖出为子窗口的 B 站）当作 activeTab，
  // 下面的 browser.attach 会把它从浮窗 reparent 到主窗口，导致浮窗白屏。
  const activeTab = tab === "browser" ? agentTab : tabs.find((t) => t.id === activeId);
  const activeTabId = activeTab?.id ?? "";
  const activeTabUrl = activeTab?.url ?? "";
  // 专属标签已拖出为子窗口时不要在侧边栏再 attach（否则会把页面从浮窗抢回来）
  const detachedKey = agentTabId ? `browser::${agentTabId}` : "";
  const agentDetached = useDetachStore((s) => (detachedKey ? detachedKey in s.detached : false));
  const [nativeEnv, setNativeEnv] = useState<"unknown" | "yes" | "no">("unknown");
  const [nativeFailed, setNativeFailed] = useState(false);
  const nativeMode = nativeEnv === "yes" && !nativeFailed;
  const nativeModeRef = useRef(false);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [nonce, setNonce] = useState(0);
  const [address, setAddress] = useState("");
  const addressFocused = useRef(false);

  useEffect(() => {
    nativeModeRef.current = nativeMode;
  }, [nativeMode]);

  // 询问运行形态：非窗口模式/非 Windows 时退回 iframe
  useEffect(() => {
    let alive = true;
    void sendCommand("app.env", {})
      .then((r) => {
        if (alive) setNativeEnv(r.native_browser === true ? "yes" : "no");
      })
      .catch(() => {
        if (alive) setNativeEnv("no");
      });
    return () => { alive = false; };
  }, []);

  // 切到「浏览器」子页签时确保该 Agent 专属标签存在（不存在则创建为 about:blank），
  // 但**不改变全局 activeId** —— 否则用户返回「浏览器」时会默认落到 Agent 标签，
  // 而不是他原本正在看的页面（如 B 站）。
  useEffect(() => {
    if (tab !== "browser") return;
    const st = useBrowserStore.getState();
    const existing = st.tabs.find((t) => t.id === agentTabId);
    const url = existing && existing.url !== "about:blank" ? existing.url : "about:blank";
    st.ensureTab("浏览器", agentTabName, url, agentProfileSuffix || undefined);
  }, [tab, agentTabId, agentTabName, agentProfileSuffix]);

  // 切换标签或页面 URL 变化时同步地址栏（正在输入时不覆盖）
  useEffect(() => {
    if (addressFocused.current) return;
    setAddress(activeTabUrl);
  }, [activeTabId, activeTabUrl]);

  const readRect = useCallback(() => {
    const el = frameRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return null;
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  }, []);

  // 全局浮层（工作台设置/确认框/提示词弹层等，均为 HTML 遮罩）出现 → 隐藏原生控件；
  // 消失 → 按当前标签重新 attach 恢复。不依赖各弹窗 store 状态，新浮层复用 mask 类名即生效
  const overlayOpen = useNativeBrowserSuspend(
    tab === "browser" && nativeMode && !!activeTab && !agentDetached,
    () => { void sendCommand("browser.hide", {}).catch(() => {}); },
    () => {
      if (!activeTab) return;
      const rect = readRect();
      if (!rect) return;
      void sendCommand("browser.attach", {
        tab_id: activeTab.id,
        url: activeTab.url,
        rect,
        show: true,
      }).catch(() => {});
    },
  );

  // 原生模式：激活当前标签并让 WebView2 子窗体覆盖占位区
  useEffect(() => {
    if (tab !== "browser" || !nativeMode || !activeTab || suspended || agentDetached) return;
    const rect = readRect();
    if (!rect) return;
    let cancelled = false;
    void sendCommand("browser.attach", {
      tab_id: activeTab.id,
      url: activeTab.url,
      rect,
      show: true,
    }).catch((e) => {
      if (cancelled) return;
      // 先隐藏可能已创建的原生控件，避免盖住随后回退的 iframe
      void sendCommand("browser.hide", {}).catch(() => {});
      setNativeFailed(true);
      toast.err(`原生浏览器不可用，已回退 iframe：${errText(e)}`);
    });
    return () => { cancelled = true; };
  }, [tab, nativeMode, activeTab, activeTabId, activeTabUrl, suspended, agentDetached, readRect, toast]);

  // 布局变化时同步原生控件矩形（CSS 像素，DPI 由后端换算）；浮层挂起/隐藏期停止推送
  useEffect(() => {
    if (tab !== "browser" || !nativeMode || !activeTab || suspended || agentDetached || overlayOpen) return;
    const el = frameRef.current;
    if (!el) return;
    const sync = () => {
      const rect = readRect();
      if (rect) void sendCommand("browser.set_rect", { rect }).catch(() => {});
    };
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    window.addEventListener("resize", sync);
    sync();
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", sync);
    };
  }, [tab, nativeMode, activeTab, activeTabId, suspended, agentDetached, overlayOpen, readRect]);

  // 切到文件页签或浮层打开时隐藏原生控件；条件解除后由 attach 副作用重新显示
  useEffect(() => {
    if (!nativeMode) return;
    if (tab === "browser" && !suspended && activeTab) return;
    void sendCommand("browser.hide", {}).catch(() => {});
  }, [tab, nativeMode, suspended, activeTab]);

  // 组件卸载：原生模式下释放控件，避免覆盖其它页面
  useEffect(() => {
    if (!nativeMode) return;
    return () => {
      if (nativeModeRef.current) void sendCommand("browser.hide", {}).catch(() => {});
    };
  }, [nativeMode]);

  function goHistory(delta: number) {
    if (!activeTab) return;
    if (nativeMode) {
      void sendCommand(delta < 0 ? "browser.back" : "browser.forward", { tab_id: activeTab.id })
        .catch((e) => toast.err(`导航失败：${errText(e)}`));
      return;
    }
    useBrowserStore.getState().goHistory(activeTab.id, delta);
  }

  function refresh() {
    if (!activeTab) return;
    if (nativeMode) {
      void sendCommand("browser.reload", { tab_id: activeTab.id })
        .catch((e) => toast.err(`刷新失败：${errText(e)}`));
      return;
    }
    setNonce((n) => n + 1);
  }

  /** 地址栏回车：原生走 navigate（同址）或写回 store 触发重新 attach；iframe 改 store / 重建 */
  function submitAddress() {
    if (!activeTab) return;
    const url = normalizeUrl(address);
    if (!url) {
      setAddress(activeTab.url);
      return;
    }
    setAddress(url);
    const st = useBrowserStore.getState();
    if (nativeMode) {
      if (url !== activeTab.url) {
        st.updateTabUrl(activeTab.id, url);
      } else {
        void sendCommand("browser.navigate", { tab_id: activeTab.id, url })
          .catch((e) => toast.err(`打开失败：${errText(e)}`));
      }
    } else if (url !== activeTab.url) {
      st.updateTabUrl(activeTab.id, url);
    } else {
      // iframe 同址回车 = 重新加载
      setNonce((n) => n + 1);
    }
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  }

  function openInBrowser() {
    if (!activeTab) return;
    navigate(`/browser/${encodeURIComponent(activeTab.menu)}/${encodeURIComponent(activeTab.name)}`);
  }

  const canBack = nativeMode || (!!activeTab && activeTab.hIndex > 0);
  const canForward = nativeMode
    || (!!activeTab && activeTab.hIndex < activeTab.history.length - 1);

  /** ============================ 渲染 ============================ */
  return (
    <aside className="agent-sidebar" style={{ width }}>
      <div className="agent-sidebar__head">
        <span className="agent-sidebar__title">工作区</span>
        <button type="button" className="agent-sidebar__icon-btn" onClick={onClose} title="关闭侧边栏">
          <X size={14} />
        </button>
      </div>

      <div className="agent-sidebar__tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "files"}
          className={"agent-sidebar__tab" + (tab === "files" ? " is-active" : "")}
          onClick={() => setTab("files")}
        >
          <Folder size={13} /> 文件
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "browser"}
          className={"agent-sidebar__tab" + (tab === "browser" ? " is-active" : "")}
          onClick={() => setTab("browser")}
        >
          <Globe size={13} /> 浏览器
        </button>
      </div>

      <div className="agent-sidebar__body">
        {tab === "files" ? (
          <div className="agent-sidebar__pane" ref={paneRef}>
            <div className="agent-sidebar__toolbar">
              <input
                className="agent-sidebar__filter"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="过滤文件路径"
                spellCheck={false}
                autoComplete="off"
              />
              <button
                type="button"
                className="agent-sidebar__icon-btn"
                onClick={() => void openRootFolder()}
                disabled={!rootAbs}
                title="在文件夹中打开"
              >
                <FolderOpen size={14} />
              </button>
              <button
                type="button"
                className="agent-sidebar__icon-btn"
                onClick={() => void loadFiles()}
                disabled={filesLoading}
                title="刷新"
              >
                <RefreshCw size={13} className={filesLoading ? "spin" : ""} />
              </button>
            </div>

            {truncated ? (
              <div className="agent-sidebar__hint">文件过多，仅显示前 500 项</div>
            ) : null}

            <div className="agent-sidebar__list">
              {filesLoading ? (
                <div className="agent-sidebar__state">
                  <Loader2 size={13} className="spin" /> 加载中…
                </div>
              ) : filesMissing ? (
                <div className="agent-sidebar__state">目录尚未创建，Agent 运行后自动生成</div>
              ) : filesError ? (
                <div className="agent-sidebar__state agent-sidebar__state--error">
                  <div>{filesError}</div>
                  <button type="button" className="agent-sidebar__retry" onClick={() => void loadFiles()}>
                    重试
                  </button>
                </div>
              ) : filter.trim() !== "" ? (
                filteredEntries.length === 0 ? (
                  <div className="agent-sidebar__state">没有匹配的文件</div>
                ) : (
                  filteredEntries.map((entry) => (
                    <button
                      type="button"
                      key={entry.path}
                      className={"agent-sidebar__entry"
                        + (entry.type === "dir" ? " is-dir" : "")
                        + (preview?.path === entry.path ? " is-active" : "")}
                      onClick={() => void openEntry(entry)}
                      disabled={entry.type === "dir"}
                      title={entry.path}
                    >
                      {entry.type === "dir" ? <Folder size={13} /> : <FileText size={13} />}
                      <span className="agent-sidebar__entry-path">{entry.path}</span>
                      {entry.type === "file" && formatBytes(entry.size) ? (
                        <span className="agent-sidebar__entry-size">{formatBytes(entry.size)}</span>
                      ) : null}
                    </button>
                  ))
                )
              ) : (
                tree.length === 0 ? (
                  <div className="agent-sidebar__state">目录为空</div>
                ) : (
                  tree.map((node) => renderTreeNode(node, 0))
                )
              )}
              {previewLoading ? (
                <div className="agent-sidebar__state">
                  <Loader2 size={13} className="spin" /> 读取 {previewLoading}…
                </div>
              ) : null}
            </div>

            {preview ? (
              <>
                <div
                  className="agent-sidebar__preview-resize"
                  onMouseDown={startPreviewResize}
                  title="拖动调整预览高度"
                />
                <div
                  className="agent-sidebar__preview"
                  style={previewPx != null ? { height: previewPx } : undefined}
                >
                  <div className="agent-sidebar__preview-head">
                    <FileText size={12} />
                    <span className="agent-sidebar__preview-name" title={preview.path}>
                      {preview.path}
                    </span>
                    {(isMarkdownFile(preview.path) || isHtmlFile(preview.path)) ? (
                      <button
                        type="button"
                        className="agent-sidebar__icon-btn"
                        onClick={() => setViewMode((cur) => (cur === "rendered" ? "source" : "rendered"))}
                        title={viewMode === "rendered" ? "查看源文" : "查看渲染预览"}
                      >
                        {viewMode === "rendered" ? <Code size={12} /> : <Eye size={12} />}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="agent-sidebar__icon-btn"
                      onClick={() => setPreview(null)}
                      title="关闭预览"
                    >
                      <X size={12} />
                    </button>
                  </div>
                  {preview.error ? (
                    // 图片超限 / 读取失败：空态 + 系统打开兜底
                    <div className="agent-sidebar__state agent-sidebar__state--error">
                      <div>{preview.error}</div>
                      <button type="button" className="agent-sidebar__retry" onClick={() => void openInSystem(preview.path)}>
                        用系统程序打开
                      </button>
                    </div>
                  ) : preview.mime ? (
                    // 图片预览：data URI 内联渲染（base64 由后端 workspace.image 提供）
                    <div className="agent-sidebar__preview-img">
                      <img
                        className="agent-sidebar__preview-img-el"
                        src={`data:${preview.mime};base64,${preview.data ?? ""}`}
                        alt={preview.path}
                      />
                    </div>
                  ) : (
                    <>
                      {preview.truncated ? (
                        <div className="agent-sidebar__hint">内容超过 64KB，已截断</div>
                      ) : null}
                      {isMarkdownFile(preview.path) && viewMode === "rendered" ? (
                        // 渲染视图：共享 Markdown（marked GFM + sanitize-html 清洗），容器样式见 .agent-sidebar__preview-md
                        <div className="agent-sidebar__preview-md">
                          <Markdown>{preview.content}</Markdown>
                        </div>
                      ) : isHtmlFile(preview.path) && viewMode === "rendered" ? (
                        // HTML 渲染视图：沙箱 iframe（仅 allow-scripts，不含 allow-same-origin）——
                        // origin 不透明，页面脚本够不到 bridge token / SSE 通道，只影响自身
                        <div className="agent-sidebar__preview-html">
                          <iframe
                            className="agent-sidebar__preview-html-el"
                            sandbox="allow-scripts"
                            srcDoc={preview.content}
                            title={preview.path}
                          />
                        </div>
                      ) : (
                        <pre className="agent-sidebar__preview-text">{preview.content}</pre>
                      )}
                    </>
                  )}
                </div>
              </>
            ) : null}
          </div>
        ) : !activeTab ? (
          <div className="agent-sidebar__empty">
            <Globe size={20} />
            <div>正在准备该 Agent 的浏览器…</div>
          </div>
        ) : (
          <div className="agent-sidebar__pane">
            <div className="agent-sidebar__browser-bar">
              <button
                type="button"
                className="agent-sidebar__icon-btn"
                onClick={() => goHistory(-1)}
                disabled={!canBack}
                title="后退"
              >
                <ArrowLeft size={14} />
              </button>
              <button
                type="button"
                className="agent-sidebar__icon-btn"
                onClick={() => goHistory(1)}
                disabled={!canForward}
                title="前进"
              >
                <ArrowRight size={14} />
              </button>
              <button
                type="button"
                className="agent-sidebar__icon-btn"
                onClick={refresh}
                title="刷新"
              >
                <RefreshCw size={13} />
              </button>
              <input
                className="agent-sidebar__url"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                onFocus={(e) => {
                  addressFocused.current = true;
                  e.currentTarget.select();
                }}
                onBlur={() => {
                  addressFocused.current = false;
                  const t = useBrowserStore.getState().tabs.find((x) => x.id === activeTabId);
                  setAddress(t?.url ?? "");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    submitAddress();
                  } else if (e.key === "Escape") {
                    setAddress(activeTab.url);
                    e.currentTarget.blur();
                  }
                }}
                spellCheck={false}
                autoComplete="off"
                placeholder="输入网址后按回车"
                title="输入网址后按回车"
              />
              <button
                type="button"
                className="agent-sidebar__icon-btn"
                onClick={openInBrowser}
                title="在内置浏览器中打开"
              >
                <ExternalLink size={13} />
              </button>
            </div>

            <div className="agent-sidebar__browser-view">
              {agentDetached ? (
                <div className="agent-sidebar__preparing">该标签已在子窗口中打开</div>
              ) : nativeMode ? (
                // 原生 WebView2 由 Python 覆盖在此矩形上；占位仅用于测量与兜底背景
                <div className="agent-sidebar__native" ref={frameRef}>
                  <span className="agent-sidebar__native-hint">正在加载页面…</span>
                </div>
              ) : nativeEnv === "unknown" ? (
                <div className="agent-sidebar__preparing">正在准备浏览器…</div>
              ) : (
                <iframe
                  key={`${activeTab.id}:${activeTab.url}:${nonce}`}
                  src={activeTab.url}
                  title={activeTab.name}
                  referrerPolicy="no-referrer"
                />
              )}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
