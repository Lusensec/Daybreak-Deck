/**
 * 工作流 / Agent / 设置页共享的管理模态框与选择器：
 * 知识库、Skill 库、插件库、MCP 服务、子 Agent，以及 Agent 属性面板用的
 * 插件 / MCP / 子 Agent 选择器。
 *
 * 这些组件原先是 WorkflowPage.tsx 内的模块级局部函数，抽出到本模块后
 * WorkflowPage、AgentsPage 与设置页均可导入。行为与 JSX 与原先完全一致
 * （纯搬移），本模块自行导入 WorkflowPage.css，单独加载时样式同样生效。
 */
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import {
  Bot, Braces, Check, ChevronDown, ChevronRight, Code2, Columns2, Copy, Download, FileArchive, FileText, Folder, FolderOpen,
  List, Loader2, MoreHorizontal, MoveVertical, Package, Plus, Puzzle, Search, Settings, Sparkles, Trash2, Wrench, X,
} from "lucide-react";
import { useToast } from "../../components/toast";
import { confirmOpen } from "../../components/ConfirmDialog";
import { PromptOptimizeDialog, type PromptOptimizeKind } from "../../components/PromptOptimizeDialog";
import { useDraggable } from "../../hooks/useDraggable";
import { useAnchoredPicker } from "../../hooks/useAnchoredPicker";
import { sendCommand, apiUrl, bridgeToken, BridgeCommandError } from "../../services/ws";
import { useKnowledgeStore, type KnowledgeBase } from "./knowledge";
import {
  installSkillMarket, listSkillMarket, searchSkillMarket, useSkillStore,
  type MarketSkill, type MarketTab, type SkillDetail, type SkillMeta,
} from "./skills";
import { usePluginStore, savedDefaultsOf, type PluginMeta, type PluginTool } from "./plugins";
import {
  addMcpMarket, getMcpMarketItem, listMcpMarket, searchMcpMarket,
  useMcpStore, MCP_MARKET_TABS,
  type McpServer, type McpMarketItem,
} from "./mcp";
import { useSubagentStore, type SubagentConfig } from "./subagents";
import { useSettingsModal } from "../../store/settingsModal";
import { EmptyState, SearchInput } from "../../ui";
import { Markdown } from "../chat/Markdown";
import { MarkdownOutline } from "../knowledge/outlineRail";
import { KbMdEditor, KB_MD_WYSIWYG_MAX } from "../knowledge/KbMdEditor";
import { extractHeadings } from "../knowledge/markdownOutline";
import { CtxMenu, type CtxItem } from "../../components/DynamicMenuNav";
import { AgentSkillPicker } from "./agent/pickers/AgentSkillPicker";
import { AgentKnowledgePicker } from "./agent/pickers/AgentKnowledgePicker";
import "../../pages/WorkflowPage.css";

/** 字符串兜底：非字符串一律转字符串，空值取默认 d */
const str = (v: unknown, d = ""): string =>
  typeof v === "string" ? v : v == null ? d : String(v);

/** 统一错误文案 */
function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 社区榜单 Tab */
const MARKET_TABS: Array<[MarketTab, string]> = [
  ["hot", "热门"], ["trending", "趋势"], ["featured", "精选"], ["newest", "最新"],
];

/** 安装量 / 星标数格式化 */
function formatCount(value: number): string {
  if (!value) return "0";
  if (value >= 10000) return `${(value / 10000).toFixed(1)}万`;
  return String(value);
}

/** 时间格式化 */
function formatTime(iso: string): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", { hour12: false });
}

/** 插件图标 URL */
function pluginIconUrl(path: string): string {
  return apiUrl(`/api/local-file?path=${encodeURIComponent(path)}&token=${encodeURIComponent(bridgeToken())}`);
}

/** 浮层通用关闭：点击外部 / Esc */
function useDismiss(
  ref: React.RefObject<HTMLElement | null>,
  onClose: () => void,
  extraRef?: React.RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target)) return;
      if (extraRef?.current?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [ref, extraRef, onClose]);
}

/** 字节数格式化（知识库文件列表用） */
function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

interface KbFileItem {
  path: string;
  name: string;
  size: number;
  suffix: string;
}

/** 知识库目录树节点：文件夹可展开，文件点开查看 */
interface KbTreeNode {
  name: string;
  key: string;          // 相对路径（文件夹=目录路径；文件=文件路径）
  isDir: boolean;
  file?: KbFileItem;
  children: KbTreeNode[];
}

/** 把扁平的相对路径文件列表组织成目录树（前端本地组树，不改后端）。 */
function buildKbTree(files: KbFileItem[]): KbTreeNode {
  const root: KbTreeNode = { name: "", key: "", isDir: true, children: [] };
  for (const f of files) {
    const rel = f.path === "." ? f.name : f.path;   // 根单文件库 path="."
    const segs = rel.split("/").filter(Boolean);
    if (segs.length === 0) continue;
    let cur = root;
    let acc = "";
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      acc = acc ? `${acc}/${seg}` : seg;
      const isLast = i === segs.length - 1;
      if (isLast) {
        cur.children.push({ name: seg, key: acc, isDir: false, file: f, children: [] });
      } else {
        let dir = cur.children.find((c) => c.isDir && c.name === seg);
        if (!dir) {
          dir = { name: seg, key: acc, isDir: true, children: [] };
          cur.children.push(dir);
        }
        cur = dir;
      }
    }
  }
  const byName = (a: KbTreeNode, b: KbTreeNode) =>
    a.isDir === b.isDir ? a.name.localeCompare(b.name, "zh") : a.isDir ? -1 : 1;
  (function sort(n: KbTreeNode) { n.children.sort(byName); n.children.forEach(sort); })(root);
  return root;
}

/** 递归渲染目录树（类 Windows 资源管理器：文件夹可展开，文件仅列出）。 */
function KbDirTree({ node, expanded, onToggle, openPath, onOpen, onContext, depth = 0 }: {
  node: KbTreeNode;
  expanded: Set<string>;
  onToggle: (key: string) => void;
  openPath: string | null;
  onOpen: (f: KbFileItem) => void;
  /** 文件行右键（不传则无文件右键菜单） */
  onContext?: (e: React.MouseEvent, f: KbFileItem) => void;
  depth?: number;
}) {
  const pad = 4 + depth * 14;
  return (
    <div className="wf-kbtree__branch">
      {node.children.map((c) => c.isDir ? (
        <div key={c.key}>
          <button type="button" className="wf-kbtree__dir" style={{ paddingLeft: pad }} onClick={() => onToggle(c.key)}>
            {expanded.has(c.key) ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <Folder size={13} className="wf-kbtree__dir-icon" />
            <span className="wf-kbtree__name">{c.name}</span>
            <em>{c.children.length}</em>
          </button>
          {expanded.has(c.key) ? (
            <KbDirTree node={c} expanded={expanded} onToggle={onToggle} openPath={openPath} onOpen={onOpen} onContext={onContext} depth={depth + 1} />
          ) : null}
        </div>
      ) : c.file ? (
        <button
          key={c.key}
          type="button"
          className={"wf-kbtree__file" + (openPath === c.file.path ? " is-active" : "")}
          style={{ paddingLeft: pad + 14 }}
          onClick={() => onOpen(c.file!)}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onContext?.(e, c.file!);
          }}
        >
          <FileText size={12} className="wf-kbtree__file-icon" />
          <span className="wf-kbtree__name">{c.name}</span>
          <em>{formatBytes(c.file.size)}</em>
        </button>
      ) : null)}
    </div>
  );
}

/** 可拖拽分栏宽度：localStorage 持久化；容器宽度变化时自动钳制，保证另一侧不被挤没。 */
function useSplitWidth(opts: {
  storageKey: string;
  initial: number;
  min: number;
  minOther: number;
  divider: number;
}) {
  const { storageKey, initial, min, minOther, divider } = opts;
  const [width, setWidth] = useState<number>(() => {
    try {
      const n = Number(window.localStorage.getItem(storageKey));
      if (Number.isFinite(n) && n >= min) return n;
    } catch { /* 隐私模式忽略 */ }
    return initial;
  });
  const [dragging, setDragging] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  // 容器宽度变化（窗口缩放等）时收敛当前宽度，避免另一侧被挤没
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const fit = () => {
      const total = el.clientWidth;
      if (total <= 0) return;
      const max = Math.max(min, total - divider - minOther);
      setWidth((w) => Math.max(min, Math.min(max, Math.round(w))));
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [min, minOther, divider]);

  useEffect(() => {
    try { window.localStorage.setItem(storageKey, String(Math.round(width))); } catch { /* 忽略 */ }
  }, [storageKey, width]);

  useEffect(() => () => { document.body.classList.remove("kb-resizing"); }, []);

  const startDrag = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    const el = containerRef.current;
    if (!el) return;
    const total = el.clientWidth;
    const startX = e.clientX;
    const startW = width;
    const max = Math.max(min, total - divider - minOther);
    const grip = e.currentTarget;
    try { grip.setPointerCapture(e.pointerId); } catch { /* 旧浏览器 */ }
    setDragging(true);
    document.body.classList.add("kb-resizing");
    const onMove = (ev: PointerEvent) => {
      setWidth(Math.max(min, Math.min(max, Math.round(startW + (ev.clientX - startX)))));
    };
    const onUp = () => {
      grip.removeEventListener("pointermove", onMove);
      grip.removeEventListener("pointerup", onUp);
      grip.removeEventListener("pointercancel", onUp);
      try { grip.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }
      setDragging(false);
      document.body.classList.remove("kb-resizing");
    };
    grip.addEventListener("pointermove", onMove);
    grip.addEventListener("pointerup", onUp);
    grip.addEventListener("pointercancel", onUp);
  };

  /** 双击分隔条：恢复默认宽度（同样受容器可用宽度约束） */
  const reset = () => {
    const el = containerRef.current;
    if (!el) { setWidth(initial); return; }
    const max = Math.max(min, el.clientWidth - divider - minOther);
    setWidth(Math.max(min, Math.min(max, initial)));
  };

  return { width, containerRef, startDrag, dragging, reset };
}

/** 知识库内容浏览：左目录树 + 右编辑器（点开文本文件可查看并修改保存）。
 *  左侧文件列表支持右键菜单：空白处→库级操作（刷新/重命名/上传），文件行→文件级操作（复制内容/路径）。 */
export function KnowledgeFileViewer({
  baseId, onRefresh, onRename, onImportFile, onImportFolder, canImport = false, embedded = false,
}: {
  baseId: string;
  /** 库级操作回调（由详情页注入；不传则对应右键项不显示） */
  onRefresh?: () => void;
  onRename?: () => void;
  onImportFile?: () => void;
  onImportFolder?: () => void;
  /** 是否本地副本（外部引用库只读，不显示上传项） */
  canImport?: boolean;
  /** 内嵌于窄面板（设置弹窗）：大纲列首访默认折叠，不挤占内容区 */
  embedded?: boolean;
}) {
  const [files, setFiles] = useState<KbFileItem[]>([]);
  const [filesLoading, setFilesLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [query, setQuery] = useState("");
  // 目录树：已展开的文件夹 key 集合（搜索时忽略，退化为扁平过滤）
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  // 打开的文件 + 编辑草稿（dirty = 草稿与原文不同）
  const [openPath, setOpenPath] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [orig, setOrig] = useState("");
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [overLimit, setOverLimit] = useState(false);
  const [saveNote, setSaveNote] = useState("");
  const [readError, setReadError] = useState("");
  // md 默认 WYSIWYG 编辑（Crepe）；html 默认 iframe 预览；其余文本只有源码态
  const [viewMode, setViewMode] = useState<"wysiwyg" | "split" | "source">("wysiwyg");
  // 左侧文件列表右键菜单：file=null 为空白处（库级操作），否则为文件级操作
  const [ctx, setCtx] = useState<{ x: number; y: number; file: KbFileItem | null } | null>(null);
  const toast = useToast();

  /** 库级右键项：刷新 / 重命名 / 上传文件 / 上传文件夹（按回调与 canImport 过滤） */
  const baseCtxItems = useMemo<CtxItem[]>(() => {
    const items: CtxItem[] = [];
    if (onRefresh) items.push({ label: "刷新", icon: "refresh", run: () => { onRefresh(); } });
    if (onRename) items.push({ label: "重命名知识库", icon: "pencil", run: () => { onRename(); } });
    if (canImport && onImportFile) items.push({ label: "上传文件", icon: "plus", run: () => { onImportFile(); } });
    if (canImport && onImportFolder) items.push({ label: "上传文件夹", icon: "folder", run: () => { onImportFolder(); } });
    return items;
  }, [onRefresh, onRename, onImportFile, onImportFolder, canImport]);

  /** 文件级右键项：复制文件内容（按需读取）/ 复制文件路径 / 保存修改（仅未保存时） */
  function fileCtxItems(f: KbFileItem): CtxItem[] {
    const items: CtxItem[] = [];
    items.push({
      label: "复制文件内容", icon: "copy",
      run: async () => {
        let content = f.path === openPath ? draft : "";
        if (f.path !== openPath) {
          try {
            const r = await sendCommand("knowledge.read_file", { id: baseId, path: f.path });
            content = String(r.content ?? "");
          } catch (e) { toast.err(`读取失败：${errText(e)}`); return; }
        }
        try {
          await navigator.clipboard.writeText(content);
          toast.ok("已复制文件内容");
        } catch { toast.err("复制失败（浏览器权限或剪贴板不可用）"); }
      },
    });
    items.push({
      label: "复制文件路径", icon: "copy",
      run: async () => {
        try { await navigator.clipboard.writeText(f.path); toast.ok("已复制文件路径"); }
        catch { toast.err("复制失败（浏览器权限或剪贴板不可用）"); }
      },
    });
    if (f.path === openPath && dirty) {
      items.push({ label: "保存修改", icon: "info", run: () => { void doSave(); } });
    }
    return items;
  }

  /** 空白处右键→库级菜单（行级右键已在行上 stopPropagation） */
  function onFilesBlankContext(e: React.MouseEvent) {
    if (baseCtxItems.length === 0) return;
    e.preventDefault();
    setCtx({ x: e.clientX, y: e.clientY, file: null });
  }
  /** 文件行右键→文件级菜单 */
  function onFileContext(e: React.MouseEvent, f: KbFileItem) {
    e.preventDefault();
    e.stopPropagation();
    setCtx({ x: e.clientX, y: e.clientY, file: f });
  }

  // 分栏编辑滚动同步：左右两栏按滚动比例（scrollTop/(scrollHeight-clientHeight)）互相同步；
  // 开关默认开，右上角「滚动同步」按钮可关；syncLock 防止 A→B→A 反馈环
  const splitLeftRef = useRef<HTMLTextAreaElement | null>(null);
  const splitRightRef = useRef<HTMLDivElement | null>(null);
  const splitSyncLock = useRef(false);
  const [splitScrollSync, setSplitScrollSync] = useState(true);
  // md 大纲列：WYSIWYG 态/分栏态的滚动容器 ref、当前节索引（0 起）、滚动高亮防抖计时器
  const wysiwygPaneRef = useRef<HTMLDivElement | null>(null);
  const [activeHeading, setActiveHeading] = useState(0);
  // 大纲列显隐：布局内常驻第三列（折叠为 16px 竖条）；embedded（设置弹窗内嵌）首访默认折叠；
  // 展开/折叠状态持久化到 localStorage
  const [tocCollapsed, setTocCollapsed] = useState(() => embedded
    ? true
    : localStorage.getItem("daybreak.knowledge.tocCollapsed") === "1");
  function toggleTocCollapsed(next: boolean) {
    setTocCollapsed(next);
    localStorage.setItem("daybreak.knowledge.tocCollapsed", next ? "1" : "0");
  }
  const tocScrollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (tocScrollTimer.current) clearTimeout(tocScrollTimer.current);
  }, []);

  function syncSplitScroll(src?: HTMLElement | null, dst?: HTMLElement | null, force = false) {
    // force=true：切换「滚动同步」为开启时立即对齐一次——此时 state 还是旧值（闭包），需绕过检查
    if ((!splitScrollSync && !force) || !src || !dst) return;
    if (splitSyncLock.current) { splitSyncLock.current = false; return; }
    const maxSrc = src.scrollHeight - src.clientHeight;
    const ratio = maxSrc > 0 ? src.scrollTop / maxSrc : 0;
    const target = ratio * (dst.scrollHeight - dst.clientHeight);
    if (Math.abs(dst.scrollTop - target) < 1) return;
    splitSyncLock.current = true;
    dst.scrollTop = target;
    window.requestAnimationFrame(() => { splitSyncLock.current = false; });
  }
  // 文件列表 / 编辑区之间可拖拽分隔（宽度持久化）
  const {
    width: filesWidth,
    containerRef: filesSplitRef,
    startDrag: startFilesDrag,
    dragging: filesDragging,
    reset: resetFilesWidth,
  } = useSplitWidth({
    storageKey: "daybreak.knowledge.filesWidth",
    initial: 250,
    min: 140,
    minOther: 200,
    divider: 7,
  });
  // 大纲列 / 编辑区之间可拖拽分隔（宽度持久化；容器复用 filesSplitRef 所在的 .wf-kbview__split）
  const {
    width: tocWidth,
    containerRef: tocSplitRef,
    startDrag: startTocDrag,
    dragging: tocDragging,
    reset: resetTocWidth,
  } = useSplitWidth({
    storageKey: "daybreak.knowledge.tocWidth",
    initial: 180,
    min: 140,
    minOther: 360,
    divider: 7,
  });

  /** 当前打开文件类型（决定可用预览形式） */
  const ext = openPath ? (openPath.match(/\.[^.]+$/) ?? [""])[0].toLowerCase() : "";
  const isMd = ext === ".md" || ext === ".markdown";
  const isHtml = ext === ".html" || ext === ".htm";
  const canPreview = isMd || isHtml;

  // 大纲仅 md 文件由源文本驱动（编辑时实时跟随；未读取 / 非 md 时 draft 为空 → 空大纲不渲染）
  const headings = useMemo(
    () => (isMd ? extractHeadings(draft) : []),
    [isMd, draft],
  );

  // 大文件护栏：md 超 50 万字符不挂载 WYSIWYG 编辑器，自动降级为分栏模式（状态栏提示）；
  // 渲染/跳转/大纲一律按派生 effMode 走（渲染期派生，不走 effect setState）
  const largeMd = isMd && draft.length > KB_MD_WYSIWYG_MAX;
  const effMode: "wysiwyg" | "split" | "source" = largeMd && viewMode === "wysiwyg" ? "split" : viewMode;

  /** 大纲跳转：取当前模式的滚动容器（WYSIWYG 态 wysiwygPaneRef / 分栏态 splitRightRef；
   *  大文件降级态视同分栏），平滑滚动到第 i 个渲染标题（源标题序 === DOM 序，容器内直接取第 i 个） */
  function jumpToHeading(i: number) {
    const pane = effMode === "split" ? splitRightRef.current
      : effMode === "wysiwyg" ? wysiwygPaneRef.current
      : null;
    pane?.querySelectorAll("h1,h2,h3,h4,h5,h6")[i]
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  /** 滚动 → 高亮当前节（100ms 防抖）：取「offsetTop <= pane.scrollTop + 40」的最后一个标题 */
  function scheduleActiveHeading(pane: HTMLElement | null) {
    if (tocScrollTimer.current) clearTimeout(tocScrollTimer.current);
    tocScrollTimer.current = setTimeout(() => {
      tocScrollTimer.current = null;
      if (!pane) return;
      const hs = pane.querySelectorAll("h1,h2,h3,h4,h5,h6");
      const top = pane.scrollTop + 40;
      let idx = 0;
      for (let k = 0; k < hs.length; k++) {
        const el = hs[k] as HTMLElement;
        if (el.offsetTop <= top) idx = k; else break;
      }
      setActiveHeading(idx);
    }, 100);
  }

  useEffect(() => {
    let alive = true;
    setFiles([]);
    setFilesLoading(true);
    setListError("");
    setQuery("");
    setOpenPath(null);
    setDraft("");
    setOrig("");
    setOverLimit(false);
    setSaveNote("");
    setReadError("");
    void sendCommand("knowledge.files", { id: baseId })
      .then((r) => {
        if (!alive) return;
        setFiles(Array.isArray(r.files) ? (r.files as KbFileItem[]) : []);
      })
      .catch((e) => { if (alive) setListError(errText(e)); })
      .finally(() => { if (alive) setFilesLoading(false); });
    return () => { alive = false; };
  }, [baseId]);

  const q = query.trim().toLowerCase();
  // 单文件型知识库的相对路径是 "."，过滤与展示都改用文件名
  const shownName = (f: KbFileItem) => (f.path === "." ? f.name : f.path);
  const shown = (q ? files.filter((f) => shownName(f).toLowerCase().includes(q)) : files).slice(0, 300);
  // 目录树（搜索为空时按层级浏览；文件列表变化时重建）
  const tree = useMemo(() => buildKbTree(files), [files]);
  const toggleDir = (key: string) => setExpanded((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const dirty = openPath !== null && draft !== orig;

  async function openFile(item: KbFileItem) {
    const rel = item.path;
    setOpenPath(rel);
    setReading(true); setReadError(""); setSaveNote("");
    setDraft(""); setOrig(""); setOverLimit(false);
    setActiveHeading(0);
    // md 默认 WYSIWYG 编辑；html 默认 iframe 预览；其余默认源码
    const extOf = (rel.match(/\.[^.]+$/) ?? [""])[0].toLowerCase();
    setViewMode(extOf === ".md" || extOf === ".markdown" || extOf === ".html" || extOf === ".htm" ? "wysiwyg" : "source");
    try {
      const r = await sendCommand("knowledge.read_file", { id: baseId, path: rel });
      const text = String(r.content ?? "");
      setDraft(text); setOrig(text); setOverLimit(Boolean(r.truncated));
    } catch (e) { setReadError(errText(e)); }
    finally { setReading(false); }
  }

  async function doSave() {
    if (!openPath || !dirty || saving) return;
    setSaving(true); setSaveNote("");
    try {
      const r = await sendCommand("knowledge.save_file", { id: baseId, path: openPath, content: draft });
      if (r.ok !== true) throw new Error("保存失败");
      setOrig(draft);
      setSaveNote("已保存");
    } catch (e) { setSaveNote(errText(e)); }
    finally { setSaving(false); }
  }

  // 大纲列可见性（md 的 WYSIWYG/分栏态（含大文件降级）且有标题）：大纲列、大纲分隔条与底栏「大纲」键共用
  const tocVisible = isMd && (effMode === "wysiwyg" || effMode === "split") && headings.length > 0;

  return (
    <div className="wf-kbview">
      <div
        className="wf-kbview__split"
        ref={(el) => { filesSplitRef.current = el; tocSplitRef.current = el; }}
      >
        <div
          className="wf-kbview__files"
          style={{ width: filesWidth }}
          onContextMenu={(e) => {
            // 仅当点中的不是文件行/目录行时才弹库级菜单（行级右键已自行 stopPropagation）
            if ((e.target as HTMLElement).closest(".wf-kbview__file, .wf-kbtree__file, .wf-kbtree__dir")) return;
            onFilesBlankContext(e);
          }}
        >
          <input
            className="wf-input wf-input--sm"
            value={query}
            placeholder="过滤文件…"
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="wf-kbview__list">
            {listError ? (
              <div className="wf-kbview__state is-err">{listError}</div>
            ) : filesLoading ? null : (
              q ? (
                shown.length === 0 ? (
                  <div className="wf-kbview__state">没有匹配的文件</div>
                ) : shown.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    className={"wf-kbview__file" + (openPath === f.path ? " is-active" : "")}
                    title={shownName(f)}
                    onClick={() => void openFile(f)}
                    onContextMenu={(e) => onFileContext(e, f)}
                  >
                    <FileText size={12} className="wf-kbview__file-icon" />
                    <span className="wf-kbview__file-name">{shownName(f)}</span>
                    <em>{formatBytes(f.size)}</em>
                  </button>
                ))
              ) : files.length === 0 ? (
                <div className="wf-kbview__state">没有可浏览的文本文件</div>
              ) : (
                <KbDirTree node={tree} expanded={expanded} onToggle={toggleDir}
                  openPath={openPath} onOpen={(f) => void openFile(f)}
                  onContext={(e, f) => onFileContext(e, f)} />
              )
            )}
          </div>
        </div>
        <div
          className={"wf-kb-splitter" + (filesDragging ? " is-dragging" : "")}
          role="separator"
          aria-orientation="vertical"
          aria-label="调整文件列表宽度"
          title="拖动调整文件列表宽度（双击恢复默认）"
          onPointerDown={startFilesDrag}
          onDoubleClick={resetFilesWidth}
        >
          <span className="wf-kb-splitter__grip" />
        </div>
        {/* 大纲第三列（文件树 | 大纲 | 编辑器）：仅 md 的 WYSIWYG/分栏态（含大文件降级）且有标题时渲染；
            源码 / txt / html iframe 态不渲染，内容区恢复全宽。
            展开态列宽可拖拽（列与编辑区之间的分隔条，宽度持久化 daybreak.knowledge.tocWidth） */}
        {tocVisible ? (
          <MarkdownOutline
            items={headings}
            activeIndex={activeHeading}
            collapsed={tocCollapsed}
            width={tocWidth}
            onToggleCollapse={toggleTocCollapsed}
            onJump={jumpToHeading}
          />
        ) : null}
        {tocVisible && !tocCollapsed ? (
          <div
            className={"wf-kb-splitter" + (tocDragging ? " is-dragging" : "")}
            role="separator"
            aria-orientation="vertical"
            aria-label="调整大纲列宽度"
            title="拖动调整大纲列宽度（双击恢复默认）"
            onPointerDown={startTocDrag}
            onDoubleClick={resetTocWidth}
          >
            <span className="wf-kb-splitter__grip" />
          </div>
        ) : null}
        <div className="wf-kbview__editor">
          {openPath ? (
            <>
              <div className="wf-kbview__editor-head">
                <span className="wf-kbview__editor-title" title={openPath}>{openPath}</span>
                <div className="wf-kbview__editor-ops">
                <button
                  type="button" className="wf-btn wf-btn--sm primary"
                  disabled={overLimit || !dirty || saving || reading}
                  onClick={() => void doSave()}
                >
                  {saving ? <Loader2 size={12} className="spin" /> : null} 保存
                </button>
                </div>
              </div>
              {reading ? (
                <div className="wf-kbview__state"><Loader2 size={13} className="spin" /> 正在读取…</div>
              ) : readError ? (
                <div className="wf-kbview__state is-err">{readError}</div>
              ) : isMd && effMode === "split" ? (
                <div className="wf-kbview__splitedit">
                  <textarea
                    ref={splitLeftRef}
                    className="wf-kbview__textarea"
                    value={draft}
                    spellCheck={false}
                    readOnly={overLimit}
                    placeholder="（空文件）"
                    onChange={(e) => setDraft(e.target.value)}
                    onScroll={() => syncSplitScroll(splitLeftRef.current, splitRightRef.current)}
                  />
                  <div
                    ref={splitRightRef}
                    className="wf-kbview__preview"
                    onScroll={() => {
                      // 既有滚动同步 + 大纲当前节高亮，合并在同一 onScroll
                      syncSplitScroll(splitRightRef.current, splitLeftRef.current);
                      scheduleActiveHeading(splitRightRef.current);
                    }}
                  >
                    <Markdown>{draft}</Markdown>
                  </div>
                </div>
              ) : isMd && effMode === "wysiwyg" ? (
                <KbMdEditor
                  key={openPath}
                  className="wf-kbview__mdedit"
                  initialMd={draft}
                  onChange={setDraft}
                  onContainer={(el) => { wysiwygPaneRef.current = el; }}
                  onScroll={() => scheduleActiveHeading(wysiwygPaneRef.current)}
                />
              ) : isHtml && viewMode === "wysiwyg" ? (
                <div className="wf-kbview__preview wf-kbview__preview--html">
                  <iframe
                    title="HTML 预览"
                    className="wf-kbview__html"
                    sandbox="allow-scripts"
                    srcDoc={draft}
                  />
                </div>
              ) : (
                <textarea
                  className="wf-kbview__textarea"
                  value={draft}
                  spellCheck={false}
                  readOnly={overLimit}
                  placeholder="（空文件）"
                  onChange={(e) => setDraft(e.target.value)}
                />
              )}
              <div className="wf-kbview__editor-foot">
                {/* 状态栏左侧图标键组（模式切换统一入口；原头栏「编辑/分栏/源码」三键已并入此处，图标 + tooltip）：
                    大纲（md，与 16px 竖条互斥联动）｜ 分栏/退出分栏（md）｜
                    滚动同步（md 分栏态，亮起=开）｜ 查看源码/退出源码（md/html，wysiwyg↔source） */}
                {tocVisible ? (
                  <button
                    type="button"
                    className="wf-btn wf-btn--sm wf-btn--icon"
                    title={tocCollapsed ? "展开大纲" : "收起大纲"}
                    aria-label={tocCollapsed ? "展开大纲" : "收起大纲"}
                    onClick={() => toggleTocCollapsed(!tocCollapsed)}
                  >
                    <List size={14} />
                  </button>
                ) : null}
                {isMd ? (
                  <button
                    type="button"
                    className="wf-btn wf-btn--sm wf-btn--icon"
                    title={viewMode === "split" ? "退出分栏" : "分栏（源码 + 实时预览双栏）"}
                    aria-label={viewMode === "split" ? "退出分栏" : "分栏"}
                    onClick={() => setViewMode(viewMode === "split" ? "wysiwyg" : "split")}
                  >
                    <Columns2 size={14} />
                  </button>
                ) : null}
                {isMd && effMode === "split" ? (
                  <button
                    type="button"
                    className={"wf-btn wf-btn--sm wf-btn--icon" + (splitScrollSync ? " is-active" : "")}
                    aria-pressed={splitScrollSync}
                    title={splitScrollSync ? "分栏滚动同步已开启（点击关闭）" : "分栏滚动同步已关闭（点击开启）"}
                    onClick={() => {
                      const next = !splitScrollSync;
                      setSplitScrollSync(next);
                      // 开启时立即按左栏位置对齐一次右栏（force 绕过旧 state 闭包）
                      if (next) syncSplitScroll(splitLeftRef.current, splitRightRef.current, true);
                    }}
                  >
                    <MoveVertical size={14} />
                  </button>
                ) : null}
                {(isMd || canPreview) && !largeMd ? (
                  <button
                    type="button"
                    className="wf-btn wf-btn--sm wf-btn--icon"
                    title={viewMode === "source" ? "退出源码" : "查看源码"}
                    aria-label={viewMode === "source" ? "退出源码" : "查看源码"}
                    onClick={() => setViewMode(viewMode === "source" ? "wysiwyg" : "source")}
                  >
                    <Code2 size={14} />
                  </button>
                ) : null}
                {saveNote ? (
                  <span className={saveNote === "已保存" ? "is-ok" : "is-err"}>{saveNote}</span>
                ) : overLimit ? (
                  <span className="is-err">文件超过 10 万字符，仅可预览，不可编辑保存</span>
                ) : largeMd ? (
                  <span className="is-err">大文件已自动降级为分栏模式</span>
                ) : dirty ? (
                  <span className="is-dirty">有未保存的修改</span>
                ) : (
                  <span>已保存</span>
                )}
              </div>
            </>
          ) : (
            <EmptyState
              className="wf-list__empty"
              icon={<FileText size={22} />}
              title="选择一个文件查看内容"
              description="从左侧目录树点开文本文件可查看与编辑"
            />
          )}
        </div>
      </div>
      {ctx ? (
        <CtxMenu
          state={{ x: ctx.x, y: ctx.y, target: { kind: "menu", name: ctx.file ? ctx.file.path : "" } }}
          items={ctx.file ? fileCtxItems(ctx.file) : baseCtxItems}
          onClose={() => setCtx(null)}
        />
      ) : null}
    </div>
  );
}

export function KnowledgeManagerModal({
  onClose, embedded, headless, requestCreate,
}: {
  onClose?: () => void; embedded?: boolean;
  headless?: boolean; requestCreate?: number;
}) {
  const toast = useToast();
  const bases = useKnowledgeStore((s) => s.bases);
  const loading = useKnowledgeStore((s) => s.loading);
  const load = useKnowledgeStore((s) => s.load);
  // 左侧「已配置」列表名称过滤（纯前端）
  const [kbQuery, setKbQuery] = useState("");
  const shown = bases.filter((b) => b.name.toLowerCase().includes(kbQuery.trim().toLowerCase()));

  type Draft = { id: string; name: string; path: string; description: string; local?: boolean };
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const createLocal = useKnowledgeStore((s) => s.create);
  // 本地副本导入（文本文件 / 文件夹）：仅复制可检索文本文件到 data/knowledge
  const [importing, setImporting] = useState<null | "folder" | "file">(null);
  // 设置弹窗（新建 / 编辑共用）：平时右侧只显示内容浏览，设置时临时弹出
  const [editorOpen, setEditorOpen] = useState(false);
  // 左侧知识库项「…」下拉菜单当前打开的库 id（重命名 / 删除）
  const [menuFor, setMenuFor] = useState<string | null>(null);
  // 导入 / 保存成功后自增，强制 KnowledgeFileViewer 重挂载以刷新文件列表
  const [fileRev, setFileRev] = useState(0);
  // 同步防重入：busy 是状态（渲染后才生效），快速连点会在同帧多次进入 save
  const savingRef = useRef(false);
  // 左侧「已配置」列表 / 右侧内容之间可拖拽分隔（宽度持久化）
  const {
    width: sideWidth,
    containerRef: sideSplitRef,
    startDrag: startSideDrag,
    dragging: sideDragging,
    reset: resetSideWidth,
  } = useSplitWidth({
    storageKey: "daybreak.knowledge.sideWidth",
    initial: 200,
    min: 140,
    minOther: 320,
    divider: 7,
  });

  // 模态框可拖拽：标题栏作为把手（项目统一使用 useDraggable）
  const panelRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  const { handleProps } = useDraggable(panelRef, headRef);

  useEffect(() => { void load(true); }, [load]);

  // 页头「新建知识库」（requestCreate 自增）：值增大时自动打开新建弹窗；初始挂载（值 0）不触发
  const lastCreateRef = useRef(0);
  useEffect(() => {
    const tick = requestCreate ?? 0;
    if (tick > lastCreateRef.current) {
      lastCreateRef.current = tick;
      openNew();
    }
  }, [requestCreate]);

  // 「…」菜单：点击菜单 / 「…」按钮之外任意处时收起
  useEffect(() => {
    if (!menuFor) return;
    function onDown(e: MouseEvent) {
      const t = e.target as HTMLElement | null;
      if (t && (t.closest(".wf-kbmenu") || t.closest(".wf-kbnav__more"))) return;
      setMenuFor(null);
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [menuFor]);

  function selectBase(base: KnowledgeBase) {
    setDraft({
      id: base.id,
      name: base.name,
      path: base.path,
      description: base.description || "",
      local: base.local === true,
    });
    setEditing(true);
    setMenuFor(null);
  }

  const patch = (value: Partial<Draft>) => setDraft((cur) => (cur ? { ...cur, ...value } : cur));

  async function pickPath(kind: "folder" | "file") {
    try {
      // 原生对话框停留时长由用户决定 → 10 分钟超时，避免选完才报 timeout
      const picked = await sendCommand(
        kind === "folder" ? "dialog.pick_folder" : "dialog.pick_file",
        { title: kind === "folder" ? "选择知识库文件夹" : "选择知识库文件" }, 600000);
      const path = str(picked.path);
      if (path) patch({ path });
    } catch (e) {
      toast.err(`选择路径失败：${errText(e)}`);
    }
  }

  async function save() {
    if (!draft || savingRef.current) return;
    if (!draft.name.trim()) { toast.err("请填写知识库名称"); return; }
    if (!draft.path.trim()) { toast.err("请选择知识库路径"); return; }
    savingRef.current = true;
    setBusy(true);
    try {
      const r = await sendCommand("knowledge.save", {
        base: {
          id: draft.id,
          name: draft.name.trim(),
          path: draft.path.trim(),
          description: draft.description.trim(),
        },
      });
      const saved = (r.base && typeof r.base === "object") ? r.base as KnowledgeBase : null;
      toast.ok(`已保存知识库：${saved?.name || draft.name}`);
      await load(true);
      if (saved) {
        setDraft({
          id: saved.id, name: saved.name,
          path: saved.path, description: saved.description || "",
          local: saved.local === true,
        });
        setEditing(true);
      }
      setEditorOpen(false);
    } catch (e) {
      toast.err(`保存知识库失败：${errText(e)}`);
    } finally {
      savingRef.current = false;
      setBusy(false);
    }
  }

  /** 新建：弹出设置弹窗（名称 + 说明），保存后在本地建副本目录并选中 */
  function openNew() {
    setDraft({ id: "", name: "", path: "", description: "", local: true });
    setEditing(false);
    setEditorOpen(true);
  }

  /** 编辑已选中库：弹出设置弹窗（预填名称 / 说明 / 路径） */
  function openEdit() {
    if (!draft || !draft.id) return;
    setEditorOpen(true);
  }

  /** 弹窗「保存」：新建走 create（本地副本）；编辑走 save（改元数据） */
  function editorSave() {
    if (!draft || busy) return;
    if (!draft.name.trim()) { toast.err("请填写知识库名称"); return; }
    if (!draft.id) void createNewLocal();
    else void save();
  }

  async function createNewLocal() {
    if (!draft) return;
    setBusy(true);
    try {
      const base = await createLocal(draft.name.trim(), draft.description.trim());
      if (!base) { toast.err("新建知识库失败"); return; }
      toast.ok(`已创建知识库「${base.name}」，可在左侧导入内容`);
      await load(true);
      selectBase(base);
      setEditorOpen(false);
      setFileRev((n) => n + 1);
    } catch (e) {
      toast.err(`新建知识库失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function doImport(kind: "folder" | "file") {
    if (!draft) { toast.err("请先新建或选择一个知识库，再导入内容"); return; }
    if (draft.local !== true) { toast.err("外部引用型知识库为只读，无法导入内容"); return; }
    setImporting(kind);
    try {
      // 原生对话框停留时长由用户决定 → 10 分钟超时，避免选完才报 timeout
      const picked = await sendCommand(
        kind === "folder" ? "dialog.pick_folder" : "dialog.pick_file",
        { title: kind === "file" ? "选择知识库文本文件" : "选择知识库文件夹" }, 600000);
      const source = str(picked.path);
      if (!source) return;
      const r = await sendCommand("knowledge.import_into", { id: draft.id, source });
      toast.ok(`已导入「${draft.name}」：${Number(r.files) || 0} 个文本文件已合并到本地知识库`);
      await load(true);
      setFileRev((n) => n + 1);
    } catch (e) {
      toast.err(`导入知识库失败：${errText(e)}`);
    } finally {
      setImporting(null);
    }
  }

  async function remove() {
    if (!draft?.id || !editing) return;
    const isLocal = draft.local === true;
    const ok = await confirmOpen({
      title: "删除知识库？",
      message: isLocal
        ? `将删除「${draft.name || draft.id}」及其本地副本（data/knowledge），引用它的 Agent 节点会失效。`
        : `将删除「${draft.name || draft.id}」，引用它的 Agent 节点会失效。`,
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    setBusy(true);
    try {
      await sendCommand("knowledge.delete", { id: draft.id, purge: isLocal });
      toast.ok("已删除知识库");
      setDraft(null);
      setEditing(false);
      await load(true);
    } catch (e) {
      toast.err(`删除知识库失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  const panel = (
    <div ref={panelRef} className={`wf-pluginlib wf-mcplib wf-kbmanager${embedded ? " is-embedded" : ""}`} role="dialog" aria-modal="true">
      <div
        ref={headRef}
        className="wf-pluginlib__head"
        style={headless ? { display: "none" } : undefined}
        {...(embedded ? {} : handleProps)}
      >
        <div className="wf-pluginlib__heading"><FileText size={16} /> 知识库管理</div>
        {embedded ? null : (
          <button className="prompt-dialog__close" title="关闭" onClick={() => onClose?.()}><X size={14} /></button>
        )}
      </div>
        <div className="wf-pluginlib__body" ref={sideSplitRef}>
          <aside className="wf-pluginlib__side" style={{ width: sideWidth }}>
            <SearchInput
              value={kbQuery}
              onValueChange={setKbQuery}
              placeholder="搜索知识库名称"
              aria-label="搜索知识库"
            />
            <button className="wf-pluginlib__import" disabled={busy || importing !== null} onClick={() => openNew()}>
              <Plus size={13} /> 新建知识库
            </button>
            <div className="wf-pluginlib__navtitle">已配置</div>
            {bases.length === 0 ? (
              <div className="wf-pluginlib__empty">
                {loading ? <><Loader2 size={14} className="spin" /> 读取中…</> : "暂无知识库"}
              </div>
            ) : shown.length === 0 ? (
              <div className="wf-pluginlib__empty">没有匹配的知识库</div>
            ) : shown.map((base) => (
              <div key={base.id} className="wf-kbnav">
                <button
                  type="button"
                  className={`wf-pluginlib__nav${editing && draft?.id === base.id ? " is-active" : ""}`}
                  onClick={() => selectBase(base)}
                >
                  <span className="wf-kbnav__name">{base.name}</span>
                </button>
                <button
                  type="button"
                  className="wf-kbnav__more"
                  title="重命名 / 删除"
                  onClick={(e) => { e.stopPropagation(); selectBase(base); setMenuFor(base.id); }}
                >
                  <MoreHorizontal size={13} />
                </button>
                {menuFor === base.id ? (
                  <div className="wf-kbmenu" onClick={(e) => e.stopPropagation()}>
                    <button type="button" onClick={() => { setMenuFor(null); openEdit(); }}>重命名</button>
                    <button type="button" className="is-danger" onClick={() => { setMenuFor(null); void remove(); }}>
                      <Trash2 size={12} /> 删除
                    </button>
                  </div>
                ) : null}
              </div>
            ))}
          </aside>
          <div
            className={"wf-kb-splitter" + (sideDragging ? " is-dragging" : "")}
            role="separator"
            aria-orientation="vertical"
            aria-label="调整知识库列表宽度"
            title="拖动调整知识库列表宽度（双击恢复默认）"
            onPointerDown={startSideDrag}
            onDoubleClick={resetSideWidth}
          >
            <span className="wf-kb-splitter__grip" />
          </div>
          <section className="wf-pluginlib__main">
            {!draft ? (
              <div className="wf-pluginlib__empty">先「新建知识库」，或在左侧选择一个知识库。</div>
            ) : (
              <div className="wf-kbmain">
                <div className="wf-kbbar">
                  <div className="wf-kbbar__meta">
                    <strong>{draft.name}</strong>
                    {draft.description ? <span>{draft.description}</span> : <span className="wf-kbbar__none">暂无说明</span>}
                  </div>
                  <div className="wf-kbbar__ops">
                    {draft.local === true ? (
                      <>
                        <button
                          type="button" className="wf-btn wf-btn--sm"
                          disabled={busy || importing !== null}
                          onClick={() => void doImport("file")}
                        >
                          {importing === "file" ? <Loader2 size={13} className="spin" /> : <FileText size={13} />} 上传文件
                        </button>
                        <button
                          type="button" className="wf-btn wf-btn--sm"
                          disabled={busy || importing !== null}
                          onClick={() => void doImport("folder")}
                        >
                          {importing === "folder" ? <Loader2 size={13} className="spin" /> : <FolderOpen size={13} />} 上传文件夹
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>
                {draft.id ? <KnowledgeFileViewer key={`${draft.id}:${fileRev}`} baseId={draft.id} embedded={embedded} /> : null}
              </div>
            )}
            {editorOpen ? (
              <div
                className="prompt-mask"
                style={{ background: "rgba(12,18,28,0.4)", backdropFilter: "none" }}
                onMouseDown={(e) => { if (e.target === e.currentTarget) setEditorOpen(false); }}
              >
                <div className="prompt-dialog" role="dialog" aria-modal="true">
                  <div className="prompt-dialog__title">
                    {draft?.id ? "编辑知识库" : "新建知识库"}
                    <button type="button" className="prompt-dialog__close" onClick={() => setEditorOpen(false)}><X size={14} /></button>
                  </div>
                  <label className="wf-mcpform__full">
                    <span>名称</span>
                    <input
                      className="wf-input wf-input--sm"
                      value={draft?.name ?? ""}
                      placeholder="例如 产品文档"
                      onChange={(e) => patch({ name: e.target.value })}
                    />
                  </label>
                  <label className="wf-mcpform__full">
                    <span>说明（可选）</span>
                    <input
                      className="wf-input wf-input--sm"
                      value={draft?.description ?? ""}
                      onChange={(e) => patch({ description: e.target.value })}
                    />
                  </label>
                  {draft?.local !== true ? (
                    <label className="wf-mcpform__full">
                      <span>路径</span>
                      <div className="wf-agent-knowledge__pick">
                        <input
                          className="wf-input wf-input--sm"
                          value={draft?.path ?? ""}
                          spellCheck={false}
                          placeholder="选择文件夹或文件"
                          onChange={(e) => patch({ path: e.target.value })}
                        />
                        <button type="button" className="wf-btn wf-btn--sm" disabled={busy} onClick={() => void pickPath("folder")}><FolderOpen size={13} /> 文件夹</button>
                        <button type="button" className="wf-btn wf-btn--sm" disabled={busy} onClick={() => void pickPath("file")}><FileText size={13} /> 文件</button>
                      </div>
                    </label>
                  ) : null}
                  <div className="prompt-dialog__row">
                    <span className="prompt-dialog__hint">
                      {draft?.local !== true ? "外部引用目录：指向本地路径" : "保存后在本地生成副本目录"}
                    </span>
                    <div className="prompt-dialog__btns">
                      <button type="button" className="prompt-dialog__btn primary" disabled={busy} onClick={() => void editorSave()}>保存</button>
                      <button type="button" className="prompt-dialog__btn" onClick={() => setEditorOpen(false)}>取消</button>
                    </div>
                  </div>
                </div>
              </div>
            ) : null}
          </section>
        </div>
      </div>
  );

  if (embedded) return panel;

  return (
    <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
      {panel}
    </div>
  );
}

export function SkillLibraryModal({
  onClose, embedded,
}: { onClose?: () => void; embedded?: boolean }) {
  const toast = useToast();
  const skills = useSkillStore((s) => s.skills);
  const loading = useSkillStore((s) => s.loading);
  const load = useSkillStore((s) => s.load);

  type Draft = {
    id: string; name: string; description: string;
    category: string; version: string; author: string; body: string; create: boolean;
  };
  const emptyDraft = (): Draft => ({
    id: "", name: "", description: "", category: "未分类",
    version: "1.0.0", author: "本地用户", body: "", create: true,
  });
  const toDraft = (detail: SkillDetail): Draft => ({
    id: detail.id,
    name: detail.name,
    description: detail.description || "",
    category: detail.category || "未分类",
    version: detail.version || "1.0.0",
    author: detail.author || "本地用户",
    body: detail.content || "",
    create: false,
  });

  const [view, setView] = useState<"local" | "market">("local");
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState<"zip" | "folder" | null>(null);

  const [marketTab, setMarketTab] = useState<MarketTab>("hot");
  const [marketQuery, setMarketQuery] = useState("");
  const [marketSkills, setMarketSkills] = useState<MarketSkill[]>([]);
  const [marketLoading, setMarketLoading] = useState(false);
  const [marketError, setMarketError] = useState("");
  const [marketSelected, setMarketSelected] = useState<MarketSkill | null>(null);
  const [installing, setInstalling] = useState(false);

  const panelRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  const { handleProps } = useDraggable(panelRef, headRef);

  useEffect(() => { void load(true); }, [load]);

  useEffect(() => {
    if (view !== "market") return;
    let cancelled = false;
    const keyword = marketQuery.trim();
    const run = async () => {
      setMarketLoading(true);
      setMarketError("");
      try {
        const list = keyword
          ? await searchSkillMarket(keyword, 40)
          : await listSkillMarket(marketTab);
        if (cancelled) return;
        setMarketSkills(list);
        setMarketSelected((cur) => {
          if (!cur) return list[0] ?? null;
          return list.find((s) => s.slug === cur.slug && s.namespace === cur.namespace)
            ?? list[0] ?? null;
        });
      } catch (e) {
        if (cancelled) return;
        setMarketSkills([]);
        setMarketSelected(null);
        setMarketError(`加载社区失败：${errText(e)}`);
      } finally {
        if (!cancelled) setMarketLoading(false);
      }
    };
    const timer = setTimeout(() => void run(), keyword ? 300 : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [view, marketTab, marketQuery]);

  const patch = (value: Partial<Draft>) => setDraft((cur) => (cur ? { ...cur, ...value } : cur));

  const keyword = query.trim().toLowerCase();
  const visible = skills.filter((skill) => {
    if (!keyword) return true;
    return [skill.name, skill.id, skill.description, skill.category, skill.author]
      .filter(Boolean).join(" ").toLowerCase().includes(keyword);
  });

  async function selectSkill(skill: SkillMeta) {
    setBusy(true);
    try {
      const r = await sendCommand("skill.get", { id: skill.id });
      setDraft(toDraft(r.skill as SkillDetail));
    } catch (e) {
      toast.err(`读取 Skill 失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function doImport(kind: "zip" | "folder") {
    setImporting(kind);
    try {
      const picked = await sendCommand(
        kind === "zip" ? "dialog.pick_file" : "dialog.pick_folder",
        { title: kind === "zip" ? "选择 Skill zip 包" : "选择 Skill 文件夹" }, 600000);
      const path = str(picked.path);
      if (!path) return;
      const result = await sendCommand("skill.import", { path });
      const detail = result.skill as SkillDetail | undefined;
      toast.ok(`已导入 Skill：${detail?.name || path}`);
      await load(true);
      if (detail) setDraft(toDraft(detail));
    } catch (e) {
      toast.err(`导入 Skill 失败：${errText(e)}`);
    } finally {
      setImporting(null);
    }
  }

  async function save() {
    if (!draft) return;
    if (!draft.name.trim()) { toast.err("请填写 Skill 名称"); return; }
    if (!draft.id.trim()) { toast.err("请填写 Skill ID"); return; }
    if (!draft.body.trim()) { toast.err("请填写 Skill 指令正文"); return; }
    setBusy(true);
    try {
      const r = await sendCommand("skill.save", {
        skill: {
          id: draft.id.trim(),
          name: draft.name.trim(),
          description: draft.description.trim(),
          category: draft.category.trim(),
          version: draft.version.trim(),
          author: draft.author.trim(),
          body: draft.body,
          create: draft.create,
        },
      });
      const detail = r.skill as SkillDetail | undefined;
      toast.ok(`已保存 Skill：${detail?.name || draft.name}`);
      await load(true);
      if (detail) setDraft(toDraft(detail));
    } catch (e) {
      toast.err(`保存 Skill 失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!draft || draft.create) return;
    const ok = await confirmOpen({
      title: "删除 Skill？",
      message: `将删除「${draft.name || draft.id}」，引用它的 Agent 节点会失效。`,
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    setBusy(true);
    try {
      await sendCommand("skill.delete", { id: draft.id });
      toast.ok("已删除 Skill");
      setDraft(null);
      await load(true);
    } catch (e) {
      toast.err(`删除 Skill 失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function installFromMarket(item: MarketSkill) {
    const existing = skills.find((s) => s.id === item.id);
    if (existing) {
      const updating = existing.version !== item.version;
      const ok = await confirmOpen({
        title: updating ? "更新 Skill？" : "重新安装 Skill？",
        message: `本地已存在「${existing.name}」v${existing.version}，将下载 v${item.version || "-"} 并覆盖。`,
        confirmText: updating ? "更新" : "覆盖安装",
      });
      if (!ok) return;
    }
    setInstalling(true);
    try {
      const detail = await installSkillMarket({
        slug: item.slug,
        namespace: item.namespace,
        version: item.version,
        force: Boolean(existing),
        name: item.name,
        summary: item.description,
        author: item.author,
        homepage: item.homepage,
        requires_api_key: item.requires_api_key,
      });
      toast.ok(`已安装：${detail?.name || item.name}`);
      await load(true);
    } catch (e) {
      toast.err(`安装 Skill 失败：${errText(e)}`);
    } finally {
      setInstalling(false);
    }
  }

  const installedEntry = marketSelected
    ? skills.find((s) => s.id === marketSelected.id)
    : undefined;

  const panel = (
    <div ref={panelRef} className={`wf-pluginlib wf-mcplib${embedded ? " is-embedded" : ""}`} role="dialog" aria-modal="true">
      <div ref={headRef} className="wf-pluginlib__head" {...(embedded ? {} : handleProps)}>
        <div className="wf-pluginlib__heading"><Sparkles size={16} /> Skill 库</div>
          <div className="wf-pluginlib__headtabs">
            <button className={`wf-pluginlib__headtab${view === "local" ? " is-active" : ""}`}
              onClick={() => setView("local")}>已配置</button>
            <button className={`wf-pluginlib__headtab${view === "market" ? " is-active" : ""}`}
              onClick={() => setView("market")}>社区</button>
          </div>
          {embedded ? null : (
            <button className="prompt-dialog__close" title="关闭" onClick={() => onClose?.()}><X size={14} /></button>
          )}
        </div>
        <div className="wf-pluginlib__body">
          {view === "local" ? (
            <>
              <aside className="wf-pluginlib__side">
                <div className="wf-pluginlib__search">
                  <Search size={13} />
                  <input value={query} placeholder="搜索 Skill…" spellCheck={false}
                    onChange={(e) => setQuery(e.target.value)} />
                </div>
                <button className="wf-pluginlib__import" disabled={busy} onClick={() => setDraft(emptyDraft())}>
                  <Plus size={13} /> 新建 Skill
                </button>
                <button className="wf-pluginlib__import" disabled={importing !== null} onClick={() => void doImport("zip")}>
                  {importing === "zip" ? <Loader2 size={13} className="spin" /> : <FileArchive size={13} />} 导入 zip 包
                </button>
                <button className="wf-pluginlib__import" disabled={importing !== null} onClick={() => void doImport("folder")}>
                  {importing === "folder" ? <Loader2 size={13} className="spin" /> : <FolderOpen size={13} />} 导入文件夹
                </button>
                <a className="wf-pluginlib__import" href={apiUrl("/api/skill-template.zip")}
                  download="daybreak-deck-skill-template.zip" title="下载包含 SKILL.md 的 Skill 模板">
                  <Download size={13} /> 下载模板
                </a>
                <div className="wf-pluginlib__navtitle">已配置</div>
                {visible.length === 0 ? (
                  <div className="wf-pluginlib__empty">
                    {loading ? <><Loader2 size={14} className="spin" /> 读取中…</> : (skills.length === 0 ? "暂无 Skill" : "没有匹配的 Skill")}
                  </div>
                ) : visible.map((skill) => (
                  <button
                    key={skill.id}
                    className={`wf-pluginlib__nav${!draft?.create && draft?.id === skill.id ? " is-active" : ""}`}
                    title={`${skill.name}${skill.market ? "（社区）" : skill.category ? `（${skill.category}）` : ""}`}
                    onClick={() => void selectSkill(skill)}
                  >
                    <span>{skill.name}</span>
                    <em>{skill.market ? "社区" : skill.category}</em>
                  </button>
                ))}
              </aside>
              <section className="wf-pluginlib__main">
                {!draft ? (
                  <div className="wf-pluginlib__empty">选择左侧 Skill 进行编辑，或点击「新建 Skill」。</div>
                ) : (
                  <div className="wf-mcpform">
                    <div className="wf-mcpform__grid">
                      <label>
                        <span>名称</span>
                        <input className="wf-input wf-input--sm" value={draft.name}
                          placeholder="例如 代码审查规范"
                          onChange={(e) => patch({ name: e.target.value })} />
                      </label>
                      <label>
                        <span>ID</span>
                        <input className="wf-input wf-input--sm" value={draft.id} spellCheck={false}
                          placeholder="例如 code-review" disabled={!draft.create}
                          onChange={(e) => patch({ id: e.target.value })} />
                      </label>
                    </div>
                    <div className="wf-mcpform__grid">
                      <label>
                        <span>分类</span>
                        <input className="wf-input wf-input--sm" value={draft.category}
                          onChange={(e) => patch({ category: e.target.value })} />
                      </label>
                      <label>
                        <span>版本</span>
                        <input className="wf-input wf-input--sm" value={draft.version}
                          onChange={(e) => patch({ version: e.target.value })} />
                      </label>
                    </div>
                    <label className="wf-mcpform__full">
                      <span>描述</span>
                      <input className="wf-input wf-input--sm" value={draft.description}
                        placeholder="说明该 Skill 适用的场景与触发条件"
                        onChange={(e) => patch({ description: e.target.value })} />
                    </label>
                    <label className="wf-mcpform__full">
                      <span>作者</span>
                      <input className="wf-input wf-input--sm" value={draft.author}
                        onChange={(e) => patch({ author: e.target.value })} />
                    </label>
                    <label className="wf-mcpform__full">
                      <span>指令正文（Markdown）</span>
                      <textarea className="wf-input" rows={14} value={draft.body} spellCheck={false}
                        placeholder="写下给 Agent 的领域知识、操作规程或输出要求"
                        onChange={(e) => patch({ body: e.target.value })} />
                    </label>
                    <div className="wf-mcpform__actions">
                      <button className="wf-btn primary" disabled={busy} onClick={() => void save()}>
                        保存
                      </button>
                      {!draft.create ? (
                        <button className="wf-btn danger" disabled={busy} onClick={() => void remove()}>
                          删除
                        </button>
                      ) : null}
                    </div>
                    <div className="wf-pluginlib__hint">
                      Skill 仅作为提示词注入 Agent，不会执行目录中的脚本；ZIP 包根目录需包含 SKILL.md。
                      {draft && !draft.create && skills.find((s) => s.id === draft.id)?.market ? " 该 Skill 来自 SkillHub 社区。" : ""}
                    </div>
                  </div>
                )}
              </section>
            </>
          ) : (
            <>
              <aside className="wf-pluginlib__side wf-pluginlib__side--market">
                <div className="wf-pluginlib__search">
                  <Search size={13} />
                  <input value={marketQuery} placeholder="搜索社区 Skill…" spellCheck={false}
                    onChange={(e) => setMarketQuery(e.target.value)} />
                </div>
                <div className="wf-pluginlib__navtitle">榜单</div>
                <div className="wf-market-tabs">
                  {MARKET_TABS.map(([key, label]) => (
                    <button
                      key={key}
                      className={`wf-market-tab${!marketQuery.trim() && marketTab === key ? " is-active" : ""}`}
                      onClick={() => { setMarketQuery(""); setMarketTab(key); }}
                    >{label}</button>
                  ))}
                </div>
                <div className="wf-pluginlib__navtitle">
                  {marketQuery.trim() ? "搜索结果" : "推荐"}
                </div>
                {marketLoading ? (
                  <div className="wf-pluginlib__empty"><Loader2 size={14} className="spin" /> 加载中…</div>
                ) : marketError ? (
                  <div className="wf-pluginlib__empty">{marketError}</div>
                ) : marketSkills.length === 0 ? (
                  <div className="wf-pluginlib__empty">暂无 Skill</div>
                ) : marketSkills.map((item) => {
                  const installed = skills.find((s) => s.id === item.id);
                  const active = marketSelected?.slug === item.slug
                    && marketSelected?.namespace === item.namespace;
                  return (
                    <button
                      key={`${item.namespace}/${item.slug}`}
                      className={`wf-market-card${active ? " is-active" : ""}`}
                      onClick={() => setMarketSelected(item)}
                    >
                      <div className="wf-market-card__top">
                        <span className="wf-market-card__name">{item.name}</span>
                        {installed ? (
                          <span className="wf-market-badge wf-market-badge--tag">
                            {installed.version === item.version ? "已安装" : "可更新"}
                          </span>
                        ) : null}
                      </div>
                      <div className="wf-market-card__desc">{item.description || "暂无简介"}</div>
                      <div className="wf-market-card__meta">
                        <span>{item.author || "未知作者"}</span>
                        <span>{formatCount(item.installs)} 安装</span>
                        <span>v{item.version || "-"}</span>
                      </div>
                    </button>
                  );
                })}
              </aside>
              <section className="wf-pluginlib__main">
                {!marketSelected ? (
                  <div className="wf-pluginlib__empty">选择左侧社区 Skill 查看详情。</div>
                ) : (
                  <div className="wf-market-detail">
                    <div className="wf-market-detail__top">
                      <div className="wf-market-detail__icon">
                        {marketSelected.icon ? (
                          <img src={marketSelected.icon} alt=""
                            onError={(e) => { e.currentTarget.style.display = "none"; }} />
                        ) : <Sparkles size={22} />}
                      </div>
                      <div>
                        <div className="wf-market-detail__title">{marketSelected.name}</div>
                        <div className="wf-market-detail__sub">
                          <span>{marketSelected.namespace_label || marketSelected.namespace || "SkillHub"}</span>
                          <span>v{marketSelected.version || "-"}</span>
                          {marketSelected.category ? (
                            <span className="wf-market-badge">{marketSelected.category}</span>
                          ) : null}
                          {marketSelected.requires_api_key ? (
                            <span className="wf-market-badge wf-market-badge--warn">需 API Key</span>
                          ) : null}
                          {marketSelected.source ? (
                            <span className="wf-market-badge">{marketSelected.source}</span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                    <div className="wf-market-detail__stats">
                      <span>{marketSelected.author || "未知作者"}</span>
                      <span>{formatCount(marketSelected.installs)} 次安装</span>
                      <span>{formatCount(marketSelected.stars)} 星</span>
                    </div>
                    <div className="wf-market-detail__desc">
                      {marketSelected.description || "暂无简介"}
                    </div>
                    {marketSelected.homepage ? (
                      <a className="wf-market-detail__link" href={marketSelected.homepage}
                        target="_blank" rel="noreferrer">查看主页</a>
                    ) : null}
                    <div className="wf-market-detail__actions">
                      <button className="wf-btn primary" disabled={installing}
                        onClick={() => void installFromMarket(marketSelected)}>
                        {installing ? "安装中…" : (installedEntry
                          ? (installedEntry.version === marketSelected.version
                            ? "重新安装" : `更新到 v${marketSelected.version || "-"}`)
                          : "安装")}
                      </button>
                      {installedEntry ? (
                        <span className="wf-market-badge wf-market-badge--tag">
                          已安装 v{installedEntry.version}
                        </span>
                      ) : null}
                    </div>
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </div>
  );

  if (embedded) return panel;

  return (
    <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
      {panel}
    </div>
  );
}

/** ============ 工作流 / Agent / 设置页共享的管理模态框与选择器 ============ */

/** Agent 可调用的内置浏览器工具（中文短标签） */
export const AGENT_BUILTIN_TOOLS: { name: string; label: string; desc: string }[] = [
  { name: "run_command", label: "执行命令", desc: "在工作区执行 shell 命令" },
  { name: "read_file", label: "读取文件", desc: "读取工作区内的文本文件" },
  { name: "write_file", label: "写入文件", desc: "写入或追加工作区文本文件" },
  { name: "list_files", label: "列出目录", desc: "浏览工作区目录结构" },
  { name: "http_request", label: "HTTP 请求", desc: "发起 HTTP/HTTPS 请求（限制本机与内网地址）" },
];

export const AGENT_BROWSER_TOOLS: { name: string; label: string }[] = [
  { name: "browser_open", label: "打开网页" },
  { name: "browser_wait", label: "等待元素" },
  { name: "browser_click", label: "点击元素" },
  { name: "browser_input", label: "输入文本" },
  { name: "browser_extract", label: "提取内容" },
  { name: "browser_js", label: "执行 JS" },
  { name: "browser_screenshot", label: "页面截图" },
  { name: "browser_pick", label: "选取元素" },
];

/** 插件工具选择器：搜索 + 按插件分组的可多选弹层，避免把所有插件铺在表单里 */
export function AgentPluginToolPicker({ plugins, selected, loading, onToggle }: {
  plugins: PluginMeta[];
  selected: Set<string>;
  loading: boolean;
  onToggle: (value: string, checked: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useDismiss(wrapRef, () => setOpen(false), menuRef);

  const keyword = query.trim().toLowerCase();
  const groups = plugins
    .map((plugin) => ({
      plugin,
      tools: plugin.tools.filter((tool) => {
        if (!keyword) return true;
        return [plugin.name, plugin.id, tool.name, tool.label, tool.description]
          .filter(Boolean).join(" ").toLowerCase().includes(keyword);
      }),
    }))
    .filter((g) => g.tools.length > 0);
  // 估算高度仅作首帧兜底（hook 内 ResizeObserver 实测接管）
  const rows = groups.reduce((n, g) => n + 1 + g.tools.length, 0);
  const estH = 46 + Math.min(Math.max(rows, 1) * 42, 300);
  const pos = useAnchoredPicker(open, btnRef, menuRef, 320, estH);

  return (
    <div className="wf-agent-tools__pickerwrap" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className="wf-agent-tools__add"
        onClick={() => setOpen((v) => !v)}
        title="添加插件"
      >
        <Plus size={12} />
        添加插件
      </button>
      {open ? createPortal(
        <div ref={menuRef} className="wf-agent-picker" style={{ left: pos.left, top: pos.top }}>
          <div className="wf-agent-picker__head">
            <Search size={12} />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索插件或工具"
              spellCheck={false}
            />
          </div>
          <div className="wf-agent-picker__list">
            {loading ? (
              <div className="wf-agent-tools__empty">正在读取插件…</div>
            ) : groups.length === 0 ? (
              <div className="wf-agent-tools__empty">
                {plugins.length === 0 ? "暂无插件，可在插件库导入" : "没有匹配的插件工具"}
              </div>
            ) : groups.map(({ plugin, tools }) => (
              <div className="wf-agent-picker__group" key={plugin.id}>
                <div className="wf-agent-picker__plugin" title={plugin.name}>{plugin.name}</div>
                {tools.map((tool) => {
                  const value = `plugin:${plugin.id}:${tool.name}`;
                  const active = selected.has(value);
                  return (
                    <button
                      key={value}
                      type="button"
                      className={"wf-agent-picker__tool" + (active ? " is-selected" : "")}
                      title={tool.description || tool.name}
                      onClick={() => onToggle(value, !active)}
                    >
                      <span className="wf-agent-picker__check">
                        {active ? <Check size={11} /> : null}
                      </span>
                      <span className="wf-agent-picker__name">{tool.label || tool.name}</span>
                      <span className="wf-agent-picker__desc">{tool.description || tool.name}</span>
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>,
        document.body,
      ) : null}
    </div>
  );
}

/** MCP 服务选择器：只展示已配置的服务，支持搜索与多选（勾选即启用该服务的全部工具） */
export function AgentMcpPicker({ servers, selected, loading, toolsLoading, onToggle }: {
  servers: McpServer[];
  selected: Set<string>;
  loading: boolean;
  toolsLoading: Record<string, boolean>;
  onToggle: (server: McpServer, checked: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useDismiss(wrapRef, () => setOpen(false), menuRef);

  const keyword = query.trim().toLowerCase();
  const list = servers.filter((server) => {
    if (!keyword) return true;
    return [server.name, server.id, server.description, server.transport]
      .filter(Boolean).join(" ").toLowerCase().includes(keyword);
  });
  // 估算高度仅作首帧兜底（hook 内 ResizeObserver 实测接管）
  const estH = 46 + Math.min(Math.max(list.length, 1) * 42, 300);
  const pos = useAnchoredPicker(open, btnRef, menuRef, 320, estH);

  return (
    <div className="wf-agent-tools__pickerwrap" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className="wf-agent-tools__add"
        onClick={() => setOpen((v) => !v)}
        title="添加 MCP"
      >
        <Plus size={12} />
        添加 MCP
      </button>
      {open ? createPortal(
        <div ref={menuRef} className="wf-agent-picker wf-agent-picker--kb" style={{ left: pos.left, top: pos.top }}>
          <div className="wf-agent-picker__head">
            <Search size={12} />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索 MCP 服务"
              spellCheck={false}
            />
          </div>
          <div className="wf-agent-picker__list">
            {loading ? (
              <div className="wf-agent-tools__empty">正在读取 MCP 服务…</div>
            ) : list.length === 0 ? (
              <div className="wf-agent-tools__empty">
                {servers.length === 0 ? "暂无 MCP 服务，请先点击「管理」添加" : "没有匹配的 MCP 服务"}
              </div>
            ) : list.map((server) => {
              const active = selected.has(server.id);
              const busy = Boolean(toolsLoading[server.id]);
              return (
                <button
                  key={server.id}
                  type="button"
                  className={"wf-agent-picker__tool" + (active ? " is-selected" : "")}
                  title={server.description || server.name}
                  onClick={() => onToggle(server, !active)}
                >
                  <span className="wf-agent-picker__check">
                    {active ? <Check size={11} /> : null}
                  </span>
                  <span className="wf-agent-picker__name">{server.name}</span>
                  <span className="wf-agent-picker__desc">
                    {busy ? "连接中…" : (server.description || server.transport)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>,
        document.body,
      ) : null}
    </div>
  );
}

/** 全局 Agent 引用条目（agentref: 选择器用） */
export type AgentRefEntry = { id: string; name?: string; description?: string };

/** 子 Agent 选择器：从全局子 Agent 库多选；传入 agents 时同时提供全局 Agent 引用分组 */
export function AgentSubagentPicker({ subagents, selected, loading, onToggle,
  agents, selectedAgents, onToggleAgent, excludeAgentId }: {
  subagents: SubagentConfig[];
  selected: Set<string>;
  loading: boolean;
  onToggle: (id: string, checked: boolean) => void;
  agents?: AgentRefEntry[];
  selectedAgents?: Set<string>;
  onToggleAgent?: (id: string, checked: boolean) => void;
  excludeAgentId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useDismiss(wrapRef, () => setOpen(false), menuRef);

  const globalOn = agents !== undefined;
  const keyword = query.trim().toLowerCase();
  const match = (name: string, id: string, description: string) =>
    !keyword || [name, id, description].filter(Boolean)
      .join(" ").toLowerCase().includes(keyword);
  const list = subagents.filter((item) => match(item.name, item.id, item.description));
  const globalList = globalOn
    ? (agents as AgentRefEntry[]).filter(
      (item) => item.id !== excludeAgentId
        && match(item.name || "", item.id, item.description || ""))
    : [];
  // 估算高度仅作首帧兜底（hook 内 ResizeObserver 实测接管）
  const estH = 46 + Math.min(
    Math.max(list.length + (globalOn ? globalList.length + 4 : 0), 1) * 42,
    340,
  );
  const pos = useAnchoredPicker(open, btnRef, menuRef, 320, estH);

  const agentRow = (
    key: string, name: string, description: string, active: boolean,
    onClick: () => void, title: string,
  ) => (
    <button
      key={key}
      type="button"
      className={"wf-agent-picker__tool" + (active ? " is-selected" : "")}
      title={title}
      onClick={onClick}
    >
      <span className="wf-agent-picker__check">
        {active ? <Check size={11} /> : null}
      </span>
      <span className="wf-agent-picker__name">{name}</span>
      <span className="wf-agent-picker__desc">{description}</span>
    </button>
  );

  return (
    <div className="wf-agent-tools__pickerwrap" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className="wf-agent-tools__add"
        onClick={() => setOpen((v) => !v)}
        title="添加子 Agent"
      >
        <Plus size={12} />
        添加子 Agent
      </button>
      {open ? createPortal(
        <div ref={menuRef} className="wf-agent-picker wf-agent-picker--kb" style={{ left: pos.left, top: pos.top }}>
          <div className="wf-agent-picker__head">
            <Search size={12} />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={globalOn ? "搜索子 Agent / 全局 Agent" : "搜索子 Agent"}
              spellCheck={false}
            />
          </div>
          <div className="wf-agent-picker__list">
            {loading ? (
              <div className="wf-agent-tools__empty">正在读取子 Agent…</div>
            ) : (
              <>
                {globalOn ? <div className="wf-agent-picker__group">子 Agent 库</div> : null}
                {list.length === 0 ? (
                  <div className="wf-agent-tools__empty">
                    {subagents.length === 0
                      ? "暂无子 Agent，请先点击「管理」添加"
                      : "没有匹配的子 Agent"}
                  </div>
                ) : list.map((item) => agentRow(
                  `subagent-${item.id}`, item.name,
                  item.description || item.model || item.id,
                  selected.has(item.id),
                  () => onToggle(item.id, !selected.has(item.id)),
                  item.description || item.name,
                ))}
                {globalOn ? <div className="wf-agent-picker__group">全局 Agent（独立会话/工作区）</div> : null}
                {globalOn && globalList.length === 0 ? (
                  <div className="wf-agent-tools__empty">
                    {keyword ? "没有匹配的全局 Agent" : "暂无可选全局 Agent"}
                  </div>
                ) : null}
                {globalOn ? globalList.map((item) => agentRow(
                  `agentref-${item.id}`, item.name || item.id,
                  item.description || "全局 Agent · 独立会话与工作区",
                  (selectedAgents as Set<string>).has(item.id),
                  () => onToggleAgent?.(item.id, !(selectedAgents as Set<string>).has(item.id)),
                  item.description || item.name || item.id,
                )) : null}
              </>
            )}
          </div>
        </div>,
        document.body,
      ) : null}
    </div>
  );
}

/** MCP 工具默认参数：按工具的 JSON Schema 生成表单 */
export function McpDefaultsModal({ server, onClose }: {
  server: McpServer;
  onClose: () => void;
}) {
  const toast = useToast();
  const loadServers = useMcpStore((s) => s.load);
  const toolsMap = useMcpStore((s) => s.tools);
  const loadingMap = useMcpStore((s) => s.toolsLoading);
  const errorsMap = useMcpStore((s) => s.toolErrors);
  const loadTools = useMcpStore((s) => s.loadTools);
  const tools = toolsMap[server.id] ?? [];
  const [selected, setSelected] = useState("");
  const [values, setValues] = useState<Record<string, Record<string, unknown>>>(() => {
    const out: Record<string, Record<string, unknown>> = {};
    for (const [tool, raw] of Object.entries(server.tool_defaults ?? {})) {
      out[tool] = { ...raw };
    }
    return out;
  });
  const [busy, setBusy] = useState(false);

  useEffect(() => { void loadTools(server.id); }, [server.id, loadTools]);
  useEffect(() => {
    if (!selected && tools.length > 0) setSelected(tools[0].name);
  }, [tools, selected]);

  const tool = tools.find((t) => t.name === selected);
  const props = ((tool?.input_schema?.properties ?? {}) as Record<string, Record<string, unknown>>);
  const required = new Set(
    Array.isArray(tool?.input_schema?.required)
      ? (tool!.input_schema!.required as unknown[]).map(String) : [],
  );

  function setValue(field: string, value: unknown) {
    setValues((cur) => ({
      ...cur,
      [selected]: { ...(cur[selected] ?? {}), [field]: value },
    }));
  }

  function control(field: string, spec: Record<string, unknown>) {
    const raw = values[selected]?.[field];
    const type = str(spec.type);
    if (type === "boolean") {
      const current = raw === true || raw === "true" ? "true"
        : raw === false || raw === "false" ? "false" : "";
      return (
        <select className="wf-input wf-input--sm" value={current}
          onChange={(e) => setValue(field,
            e.target.value === "" ? "" : e.target.value === "true")}>
          <option value="">未设置</option>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      );
    }
    if (Array.isArray(spec.enum)) {
      return (
        <select className="wf-input wf-input--sm" value={str(raw)}
          onChange={(e) => setValue(field, e.target.value)}>
          <option value="">未设置</option>
          {spec.enum.map((o) => <option key={String(o)} value={String(o)}>{String(o)}</option>)}
        </select>
      );
    }
    if (type === "integer" || type === "number") {
      return (
        <input className="wf-input wf-input--sm" type="number"
          value={raw == null ? "" : String(raw)}
          placeholder="未设置"
          onChange={(e) => setValue(field,
            e.target.value === "" ? "" : Number(e.target.value))} />
      );
    }
    if (type === "object" || type === "array") {
      const text = raw == null ? ""
        : typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
      return (
        <textarea className="wf-input wf-input--sm" rows={3} spellCheck={false}
          value={text}
          placeholder={type === "array" ? '["a", "b"]' : '{"key": "value"}'}
          onChange={(e) => setValue(field, e.target.value)} />
      );
    }
    return (
      <input className="wf-input wf-input--sm"
        value={raw == null ? "" : String(raw)}
        placeholder={str(spec.description) || "未设置"}
        onChange={(e) => setValue(field, e.target.value)} />
    );
  }

  async function save() {
    if (!selected) return;
    const payload: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(values[selected] ?? {})) {
      if (value === "" || value == null) continue;
      const type = str(props[key]?.type);
      if ((type === "object" || type === "array") && typeof value === "string") {
        try {
          payload[key] = JSON.parse(value);
        } catch {
          toast.err(`参数 ${key} 不是合法 JSON`);
          return;
        }
      } else {
        payload[key] = value;
      }
    }
    setBusy(true);
    try {
      await sendCommand("mcp.defaults.set", { id: server.id, tool: selected, values: payload });
      await loadServers(true);
      toast.ok(`已保存 ${selected} 的默认参数`);
      onClose();
    } catch (e) {
      toast.err(`保存默认参数失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="wf-defaults" role="dialog" aria-modal="true">
        <div className="wf-defaults__head">
          <div className="wf-defaults__title">工具默认参数 · {server.name}</div>
          <button className="prompt-dialog__close" title="关闭" onClick={onClose}><X size={14} /></button>
        </div>
        <div className="wf-field__hint">
          留空表示不预设；Agent 调用对应工具时会自动补充空缺参数。
        </div>
        <div className="wf-defaults__body">
          {loadingMap[server.id] ? (
            <div className="wf-pluginlib__empty"><Loader2 size={14} className="spin" /> 读取工具列表…</div>
          ) : errorsMap[server.id] ? (
            <div className="wf-pluginlib__empty">读取工具失败：{errorsMap[server.id]}</div>
          ) : tools.length === 0 ? (
            <div className="wf-pluginlib__empty">该服务没有可用工具。</div>
          ) : (
            <>
              <label className="wf-field">
                <span className="wf-field__label">工具</span>
                <select className="wf-input wf-input--sm" value={selected}
                  onChange={(e) => setSelected(e.target.value)}>
                  {tools.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}
                </select>
              </label>
              {tool?.description ? <div className="wf-field__hint">{tool.description}</div> : null}
              {Object.entries(props).length === 0 ? (
                <div className="wf-pluginlib__empty">该工具没有输入参数，无需配置。</div>
              ) : Object.entries(props).map(([field, spec]) => (
                <div className="wf-defaults__row" key={field}>
                  <span className="wf-defaults__label">
                    {field}{required.has(field) ? " *" : ""}
                  </span>
                  {control(field, spec)}
                  {spec.description ? <em>{String(spec.description)}</em> : null}
                </div>
              ))}
            </>
          )}
        </div>
        <div className="wf-defaults__actions">
          <button className="wf-btn" disabled={busy || !selected}
            onClick={() => setValues((cur) => ({ ...cur, [selected]: {} }))}>清空</button>
          <button className="wf-btn primary" disabled={busy || !selected} onClick={() => void save()}>
            {busy ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** MCP 服务管理：配置 stdio / http 服务并测试工具列表 */
export function McpManagerModal({
  onClose, initialAdd, embedded,
}: { onClose?: () => void; initialAdd?: boolean; embedded?: boolean }) {
  const toast = useToast();
  const servers = useMcpStore((s) => s.servers);
  const loading = useMcpStore((s) => s.loading);
  const load = useMcpStore((s) => s.load);

  type Draft = {
    id: string; name: string; transport: "stdio" | "http"; description: string;
    timeout: number; command: string; argsText: string; envText: string;
    url: string; headersText: string;
    toolDefaults: Record<string, Record<string, unknown>>;
  };
  const emptyDraft = (): Draft => ({
    id: "", name: "", transport: "stdio", description: "", timeout: 60,
    command: "", argsText: "", envText: "", url: "", headersText: "",
    toolDefaults: {},
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testMsg, setTestMsg] = useState("");
  const [testTools, setTestTools] = useState<string[]>([]);
  const [defaultsTarget, setDefaultsTarget] = useState<McpServer | null>(null);
  // 粘贴 JSON 配置（Claude Desktop 的 mcpServers 风格）快速填入表单
  const [jsonText, setJsonText] = useState("");
  const [jsonErr, setJsonErr] = useState("");

  // ---- 社区市场（mcpmarket.cn，经后端 mcp.market.* 代理）----
  const [view, setView] = useState<"local" | "market">("local");
  const [marketTab, setMarketTab] = useState("最火");
  const [marketQuery, setMarketQuery] = useState("");
  const [marketItems, setMarketItems] = useState<McpMarketItem[]>([]);
  const [marketLoading, setMarketLoading] = useState(false);
  const [marketError, setMarketError] = useState("");
  const [marketSelectedId, setMarketSelectedId] = useState("");
  const [marketDetail, setMarketDetail] = useState<McpMarketItem | null>(null);
  const [marketAdding, setMarketAdding] = useState(false);

  // 模态框可拖拽：标题栏作为把手（项目统一使用 useDraggable）
  const panelRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  const { handleProps } = useDraggable(panelRef, headRef);

  useEffect(() => {
    void load(true);
    if (initialAdd) startNew();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  // 社区市场：tab / 关键词变化时拉列表（搜索 300ms 防抖）
  useEffect(() => {
    if (view !== "market") return;
    let cancelled = false;
    const keyword = marketQuery.trim();
    const run = async () => {
      setMarketLoading(true);
      setMarketError("");
      try {
        const list = keyword
          ? await searchMcpMarket(keyword, 40)
          : await listMcpMarket(marketTab);
        if (cancelled) return;
        setMarketItems(list);
        setMarketSelectedId((cur) => (cur && list.some((x) => x.id === cur) ? cur : list[0]?.id ?? ""));
      } catch (e) {
        if (cancelled) return;
        setMarketItems([]);
        setMarketError(`加载市场失败：${errText(e)}`);
      } finally {
        if (!cancelled) setMarketLoading(false);
      }
    };
    const timer = setTimeout(() => void run(), keyword ? 300 : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [view, marketTab, marketQuery]);

  // 社区市场：选中条目拉详情（可添加性 / 工具清单 / 已添加状态）
  useEffect(() => {
    if (view !== "market" || !marketSelectedId) {
      setMarketDetail(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const item = await getMcpMarketItem(marketSelectedId);
        if (!cancelled) setMarketDetail(item);
      } catch {
        if (!cancelled) setMarketDetail(null);
      }
    })();
    return () => { cancelled = true; };
  }, [view, marketSelectedId]);

  /** 社区市场添加：MCP_EXISTS 时弹确认覆盖后带 force 重试 */
  async function addFromMarket(force = false) {
    if (!marketSelectedId || marketAdding) return;
    setMarketAdding(true);
    try {
      await addMcpMarket(marketSelectedId, force);
      toast.ok(`已添加 MCP 服务：${marketDetail?.name || marketSelectedId}`);
      await load(true);
      const item = await getMcpMarketItem(marketSelectedId);
      setMarketDetail(item);
    } catch (e) {
      if (e instanceof BridgeCommandError && e.code === "MCP_EXISTS" && !force) {
        const ok = await confirmOpen({
          title: "覆盖已有的 MCP 服务？",
          message: `「${marketDetail?.name || marketSelectedId}」已在市场中添加过，将用最新市场地址覆盖本地配置。`,
          confirmText: "覆盖",
        });
        if (ok) await addFromMarket(true);
        return;
      }
      toast.err(`添加 MCP 服务失败：${errText(e)}`);
    } finally {
      setMarketAdding(false);
    }
  }

  function serverToDraft(server: McpServer): Draft {
    return {
      id: server.id,
      name: server.name,
      transport: server.transport === "http" ? "http" : "stdio",
      description: server.description || "",
      timeout: Number(server.timeout || 60),
      command: server.command || "",
      argsText: (server.args || []).join("\n"),
      envText: Object.entries(server.env || {}).map(([k, v]) => `${k}=${v}`).join("\n"),
      url: server.url || "",
      headersText: Object.entries(server.headers || {}).map(([k, v]) => `${k}=${v}`).join("\n"),
      toolDefaults: { ...(server.tool_defaults || {}) },
    };
  }

  function parseLines(text: string): string[] {
    return text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }

  function parseMap(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of parseLines(text)) {
      const at = line.indexOf("=");
      if (at > 0) out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
    return out;
  }

  function startNew() {
    setDraft(emptyDraft());
    setEditing(false);
    setTestMsg("");
    setTestTools([]);
  }

  function selectServer(server: McpServer) {
    setDraft(serverToDraft(server));
    setEditing(true);
    setTestMsg("");
    setTestTools([]);
  }

  const patch = (value: Partial<Draft>) => setDraft((cur) => (cur ? { ...cur, ...value } : cur));

  /** 解析粘贴的 JSON：兼容 {mcpServers: {名称: 配置}}（Claude Desktop 风格）、
      单服务配置 {command/args/env}、{url/headers}；多个服务时取第一个并提示 */
  function fillFromJson() {
    if (!draft) return;
    setJsonErr("");
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText || "");
    } catch (e) {
      setJsonErr(`JSON 解析失败：${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    let root = parsed;
    let pickedKey = "";
    if (root && typeof root === "object" && !Array.isArray(root) && (root as { mcpServers?: unknown }).mcpServers) {
      root = (root as { mcpServers: unknown }).mcpServers;
    }
    if (!root || typeof root !== "object" || Array.isArray(root)) {
      setJsonErr('请粘贴 {"mcpServers": {"名称": {command/args/env 或 url/headers}}} 或单个服务配置 JSON');
      return;
    }
    const entries = Object.entries(root as Record<string, unknown>);
    if (!entries.length) {
      setJsonErr("JSON 中没有任何服务配置");
      return;
    }
    pickedKey = entries[0][0];
    const cfg = entries[0][1];
    if (!cfg || typeof cfg !== "object") {
      setJsonErr(`服务「${pickedKey}」的配置必须是对象`);
      return;
    }
    const c = cfg as Record<string, unknown>;
    const transport: Draft["transport"] =
      (c.transport === "http" || c.type === "http" || c.type === "sse" || c.type === "streamable_http" || c.url != null)
        ? "http" : "stdio";
    const args = Array.isArray(c.args)
      ? c.args.map((x) => String(x)).join("\n")
      : typeof c.args === "string" ? c.args : "";
    const envLines = c.env && typeof c.env === "object" && !Array.isArray(c.env)
      ? Object.entries(c.env as Record<string, unknown>).map(([k, v]) => `${k}=${String(v)}`).join("\n")
      : "";
    const headLines = c.headers && typeof c.headers === "object" && !Array.isArray(c.headers)
      ? Object.entries(c.headers as Record<string, unknown>).map(([k, v]) => `${k}=${String(v)}`).join("\n")
      : "";
    const name = (typeof c.name === "string" && c.name.trim()) ? c.name.trim() : pickedKey;
    patch({
      id: !editing
        ? (String(c.id ?? pickedKey).trim().replace(/\s+/g, "-").toLowerCase())
        : draft.id,
      name,
      transport,
      description: typeof c.description === "string" ? c.description : draft.description,
      command: typeof c.command === "string" ? c.command : "",
      argsText: args,
      envText: envLines,
      url: typeof c.url === "string" ? c.url : "",
      headersText: headLines,
    });
    setJsonErr(entries.length > 1 ? `已填入第一个服务「${pickedKey}」（共 ${entries.length} 个，请逐个复制粘贴）` : `已填入服务「${pickedKey}」，核对后点「保存」`);
  }

  /** 当前表单导出为 Claude Desktop 风格 JSON，便于复制到外部工具 */
  async function copyJson() {
    if (!draft) return;
    const cfg: Record<string, unknown> = draft.transport === "stdio"
      ? { command: draft.command.trim(), args: parseLines(draft.argsText), ...(draft.envText.trim() ? { env: parseMap(draft.envText) } : {}) }
      : { url: draft.url.trim(), ...(draft.headersText.trim() ? { headers: parseMap(draft.headersText) } : {}) };
    const json = JSON.stringify({ mcpServers: { [draft.id.trim() || draft.name.trim() || "server"]: cfg } }, null, 2);
    try {
      await navigator.clipboard.writeText(json);
      setJsonErr("");
      toast.ok("已复制当前配置的 JSON（mcpServers 格式）");
    } catch {
      setJsonErr("复制失败，请手动选择文本复制");
    }
  }

  /** 表单 → 服务配置（保存与测试共用，保证测试的正是当前表单内容） */
  function draftToServer(): McpServer | null {
    if (!draft) return null;
    const id = draft.id.trim();
    if (!id) return null;
    return {
      id,
      name: draft.name.trim() || id,
      transport: draft.transport,
      description: draft.description.trim(),
      timeout: Math.max(1, Math.trunc(Number(draft.timeout) || 60)),
      // 默认参数可能刚在子弹窗中更新，优先使用最新配置，避免旧 draft 覆盖
      tool_defaults: servers.find((s) => s.id === draft.id)?.tool_defaults ?? draft.toolDefaults,
      ...(draft.transport === "stdio"
        ? { command: draft.command.trim(), args: parseLines(draft.argsText), env: parseMap(draft.envText) }
        : { url: draft.url.trim(), headers: parseMap(draft.headersText) }),
    };
  }

  async function save() {
    if (!draft) return;
    const server = draftToServer();
    if (!server) { toast.err("请填写服务 ID"); return; }
    setBusy(true);
    try {
      await sendCommand("mcp.save", { server });
      toast.ok(`已保存 MCP 服务：${server.name}`);
      await load(true);
      setDraft(serverToDraft(server));
      setEditing(true);
    } catch (e) {
      toast.err(`保存 MCP 服务失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!draft?.id || !editing) return;
    const ok = await confirmOpen({
      title: "删除 MCP 服务？",
      message: `将删除「${draft.name || draft.id}」的配置，引用它的 Agent 节点会失效。`,
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    try {
      await sendCommand("mcp.delete", { id: draft.id });
      toast.ok("已删除 MCP 服务");
      setDraft(null);
      setEditing(false);
      setTestMsg("");
      setTestTools([]);
      await load(true);
    } catch (e) {
      toast.err(`删除 MCP 服务失败：${errText(e)}`);
    }
  }

  async function test() {
    // 用当前表单（含未保存的请求头）直接测试，避免误用落盘旧配置
    const server = draftToServer();
    if (!server) { toast.err("请填写服务 ID 再测试"); return; }
    if (server.transport === "http" && !server.url) { toast.err("请填写服务地址"); return; }
    setBusy(true);
    setTestMsg("");
    setTestTools([]);
    try {
      const wait = Math.min(620000, (Number(server.timeout) || 60) * 1000 + 10000);
      const r = await sendCommand("mcp.test", { server, timeout: server.timeout }, wait);
      const tools = Array.isArray(r.tools) ? r.tools as { name?: string }[] : [];
      setTestMsg(`连接成功，共 ${Number(r.count) || tools.length} 个工具`);
      setTestTools(tools.map((t) => String(t.name || "")).filter(Boolean));
    } catch (e) {
      setTestMsg(`连接失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  const panel = (
    <div ref={panelRef} className={`wf-pluginlib wf-mcplib${embedded ? " is-embedded" : ""}`} role="dialog" aria-modal="true">
      <div ref={headRef} className="wf-pluginlib__head" {...(embedded ? {} : handleProps)}>
        <div className="wf-pluginlib__heading"><Wrench size={16} /> MCP 服务</div>
        <div className="wf-pluginlib__headtabs">
          <button className={`wf-pluginlib__headtab${view === "local" ? " is-active" : ""}`}
            onClick={() => setView("local")}>已配置</button>
          <button className={`wf-pluginlib__headtab${view === "market" ? " is-active" : ""}`}
            onClick={() => setView("market")}>社区市场</button>
        </div>
        {embedded ? null : (
          <button className="prompt-dialog__close" title="关闭" onClick={() => onClose?.()}><X size={14} /></button>
        )}
      </div>
        <div className="wf-pluginlib__body">
          {view === "market" ? (
            <>
              <aside className="wf-pluginlib__side wf-pluginlib__side--market">
                <div className="wf-pluginlib__search">
                  <Search size={13} />
                  <input value={marketQuery} placeholder="搜索 MCP 市场…" spellCheck={false}
                    onChange={(e) => setMarketQuery(e.target.value)} />
                </div>
                <div className="wf-pluginlib__navtitle">榜单</div>
                <div className="wf-market-tabs">
                  {MCP_MARKET_TABS.map(([key, label]) => (
                    <button
                      key={key}
                      className={`wf-market-tab${!marketQuery.trim() && marketTab === key ? " is-active" : ""}`}
                      onClick={() => { setMarketQuery(""); setMarketTab(key); }}
                    >{label}</button>
                  ))}
                </div>
                <div className="wf-pluginlib__navtitle">
                  {marketQuery.trim() ? "搜索结果" : "推荐"}
                </div>
                {marketLoading ? (
                  <div className="wf-pluginlib__empty"><Loader2 size={14} className="spin" /> 加载中…</div>
                ) : marketError ? (
                  <div className="wf-pluginlib__empty">{marketError}</div>
                ) : marketItems.length === 0 ? (
                  <div className="wf-pluginlib__empty">暂无结果</div>
                ) : marketItems.map((item) => {
                  const active = marketSelectedId === item.id;
                  return (
                    <button
                      key={item.id}
                      className={`wf-market-card${active ? " is-active" : ""}`}
                      onClick={() => setMarketSelectedId(item.id)}
                    >
                      <div className="wf-market-card__top">
                        <span className="wf-market-card__name">{item.name || item.alias}</span>
                        {item.hosted ? (
                          <span className="wf-market-badge wf-market-badge--tag">托管</span>
                        ) : null}
                      </div>
                      <div className="wf-market-card__desc">{item.description || "暂无简介"}</div>
                      <div className="wf-market-card__meta">
                        <span>{item.by || "未知提供方"}</span>
                        <span>{formatCount(item.stars)} 星</span>
                        {item.stars_trend > 0 ? <span>↑{formatCount(item.stars_trend)}</span> : null}
                      </div>
                    </button>
                  );
                })}
              </aside>
              <section className="wf-pluginlib__main">
                {!marketSelectedId ? (
                  <div className="wf-pluginlib__empty">选择左侧 MCP 服务查看详情。</div>
                ) : !marketDetail ? (
                  <div className="wf-pluginlib__empty"><Loader2 size={14} className="spin" /> 读取详情…</div>
                ) : (
                  <div className="wf-market-detail">
                    <div className="wf-market-detail__top">
                      <div className="wf-market-detail__icon">
                        {marketDetail.logo ? (
                          <img src={marketDetail.logo} alt=""
                            onError={(e) => { e.currentTarget.style.display = "none"; }} />
                        ) : <Wrench size={22} />}
                      </div>
                      <div>
                        <div className="wf-market-detail__title">{marketDetail.name || marketDetail.alias}</div>
                        <div className="wf-market-detail__sub">
                          <span>{marketDetail.by || "未知提供方"}</span>
                          {marketDetail.categories.map((c) => (
                            <span key={c} className="wf-market-badge">{c}</span>
                          ))}
                          {marketDetail.hosted ? (
                            <span className="wf-market-badge wf-market-badge--tag">托管</span>
                          ) : null}
                          {marketDetail.addable ? (
                            <span className="wf-market-badge wf-market-badge--tag">可一键添加</span>
                          ) : null}
                          {marketDetail.auth_type && marketDetail.auth_type !== "none" ? (
                            <span className="wf-market-badge wf-market-badge--warn">需鉴权</span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                    <div className="wf-market-detail__stats">
                      <span>{formatCount(marketDetail.stars)} 星</span>
                      {marketDetail.stars_trend > 0 ? <span>近 7 天 ↑{formatCount(marketDetail.stars_trend)}</span> : null}
                      {marketDetail.created_at ? <span>收录 {String(marketDetail.created_at).slice(0, 10)}</span> : null}
                    </div>
                    <div className="wf-market-detail__desc">
                      {marketDetail.description || "暂无简介"}
                    </div>
                    {Array.isArray(marketDetail.tools) && marketDetail.tools.length > 0 ? (
                      <div>
                        <div className="wf-pluginlib__navtitle">工具（{marketDetail.tools.length}）</div>
                        <div className="wf-mcpmarket-tools">
                          {marketDetail.tools.slice(0, 20).map((t) => (
                            <span key={t.name} className="wf-market-badge" title={t.description || ""}>
                              {t.name}
                            </span>
                          ))}
                          {marketDetail.tools.length > 20 ? (
                            <span className="wf-market-badge">+{marketDetail.tools.length - 20}</span>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                    {marketDetail.github_url ? (
                      <a className="wf-market-detail__link" href={marketDetail.github_url}
                        target="_blank" rel="noreferrer">查看上游仓库</a>
                    ) : null}
                    <div className="wf-market-detail__actions">
                      {marketDetail.addable ? (
                        <>
                          <button className="wf-btn primary" disabled={marketAdding}
                            onClick={() => void addFromMarket(false)}>
                            {marketAdding ? "添加中…" : (marketDetail.installed ? "重新添加" : "一键添加")}
                          </button>
                          {marketDetail.installed ? (
                            <span className="wf-market-badge wf-market-badge--tag">已添加为 {marketDetail.installed}</span>
                          ) : null}
                        </>
                      ) : (
                        <span className="wf-pluginlib__hint">
                          该条目没有可直接接入的地址，请打开上游仓库按说明手动配置。
                        </span>
                      )}
                    </div>
                    <div className="wf-pluginlib__hint">
                      市场来源：mcpmarket.cn；「一键添加」仅写入本地 MCP 配置，连接测试请切回「已配置」页。
                      托管地址若测试连接失败，可能是该服务需要 API Key 或已下线。
                    </div>
                  </div>
                )}
              </section>
            </>
          ) : view === "local" ? (
            <>
              <aside className="wf-pluginlib__side">
                <button className="wf-pluginlib__import" disabled={busy} onClick={startNew}>
                  <Plus size={13} /> 新增服务
                </button>
            <div className="wf-pluginlib__navtitle">已配置</div>
            {servers.length === 0 ? (
              <div className="wf-pluginlib__empty">
                {loading ? <><Loader2 size={14} className="spin" /> 读取中…</> : "暂无服务"}
              </div>
            ) : servers.map((server) => (
              <button
                key={server.id}
                className={`wf-pluginlib__nav${editing && draft?.id === server.id ? " is-active" : ""}`}
                onClick={() => selectServer(server)}
              >
                <span>{server.name}</span>
                <em>{server.transport === "http" ? "HTTP" : "stdio"}</em>
              </button>
            ))}
          </aside>
          <section className="wf-pluginlib__main">
            {!draft ? (
              <div className="wf-pluginlib__empty">选择左侧服务进行编辑，或点击「新增服务」。</div>
            ) : (
              <div className="wf-mcpform">
                <div className="wf-mcpform__json">
                  <div className="wf-mcpform__json-head">
                    <Braces size={13} />
                    <span>粘贴 JSON 配置（支持 Claude Desktop 的 mcpServers 格式，自动填入下方表单）</span>
                    <button className="wf-mcpform__json-copy" type="button" title="把当前表单导出为 mcpServers 风格 JSON 并复制"
                      onClick={() => { void copyJson(); }}>
                      <Copy size={12} /> 复制当前 JSON
                    </button>
                  </div>
                  <textarea className="wf-input" rows={4} spellCheck={false} value={jsonText}
                    placeholder='{"mcpServers": {"notion": {"command": "npx", "args": ["-y", "@notionhq/mcp-server-notion"], "env": {"NOTION_TOKEN": "..."}}}}'
                    onChange={(e) => { setJsonText(e.target.value); setJsonErr(""); }} />
                  <div className="wf-mcpform__actions">
                    <button className="wf-btn" onClick={() => fillFromJson()}>填入表单</button>
                  </div>
                  {jsonErr ? <div className={"wf-mcpform__result" + (jsonErr.startsWith("已") ? "" : " is-err")}>{jsonErr}</div> : null}
                </div>
                <div className="wf-mcpform__grid">
                  <label>
                    <span>服务 ID</span>
                    <input className="wf-input wf-input--sm" value={draft.id} spellCheck={false}
                      disabled={editing}
                      placeholder="字母/数字/下划线/短横线"
                      onChange={(e) => patch({ id: e.target.value })} />
                  </label>
                  <label>
                    <span>名称</span>
                    <input className="wf-input wf-input--sm" value={draft.name}
                      placeholder="显示名称"
                      onChange={(e) => patch({ name: e.target.value })} />
                  </label>
                  <label>
                    <span>传输方式</span>
                    <select className="wf-input wf-input--sm" value={draft.transport}
                      onChange={(e) => patch({ transport: e.target.value === "http" ? "http" : "stdio" })}>
                      <option value="stdio">stdio（本地进程）</option>
                      <option value="http">HTTP（Streamable）</option>
                    </select>
                  </label>
                  <label>
                    <span>超时（秒）</span>
                    <input className="wf-input wf-input--sm" type="number" min={1} max={600}
                      value={draft.timeout}
                      onChange={(e) => patch({ timeout: Number(e.target.value) })} />
                  </label>
                </div>
                {draft.transport === "stdio" ? (
                  <>
                    <label className="wf-mcpform__full">
                      <span>启动命令</span>
                      <input className="wf-input wf-input--sm" value={draft.command} spellCheck={false}
                        placeholder="例如 npx / uvx / python"
                        onChange={(e) => patch({ command: e.target.value })} />
                    </label>
                    <label className="wf-mcpform__full">
                      <span>启动参数（每行一个）</span>
                      <textarea className="wf-input wf-input--sm" rows={3} value={draft.argsText}
                        spellCheck={false}
                        placeholder={"-y\n@modelcontextprotocol/server-filesystem\nD:/docs"}
                        onChange={(e) => patch({ argsText: e.target.value })} />
                    </label>
                    <label className="wf-mcpform__full">
                      <span>环境变量（每行 KEY=VALUE）</span>
                      <textarea className="wf-input wf-input--sm" rows={2} value={draft.envText}
                        spellCheck={false}
                        onChange={(e) => patch({ envText: e.target.value })} />
                    </label>
                  </>
                ) : (
                  <>
                    <label className="wf-mcpform__full">
                      <span>服务地址</span>
                      <input className="wf-input wf-input--sm" value={draft.url} spellCheck={false}
                        placeholder="https://example.com/mcp"
                        onChange={(e) => patch({ url: e.target.value })} />
                    </label>
                    <label className="wf-mcpform__full">
                      <span>请求头（每行 KEY=VALUE）</span>
                      <textarea className="wf-input wf-input--sm" rows={2} value={draft.headersText}
                        spellCheck={false}
                        placeholder="Authorization=Bearer ..."
                        onChange={(e) => patch({ headersText: e.target.value })} />
                    </label>
                  </>
                )}
                <label className="wf-mcpform__full">
                  <span>说明（可选）</span>
                  <input className="wf-input wf-input--sm" value={draft.description}
                    onChange={(e) => patch({ description: e.target.value })} />
                </label>
                <div className="wf-mcpform__actions">
                  <button className="wf-btn primary" disabled={busy} onClick={() => void save()}>
                    保存
                  </button>
                  <button className="wf-btn" disabled={busy || !editing} onClick={() => void test()}>
                    {busy ? "处理中…" : "测试连接"}
                  </button>
                  {editing ? (
                    <button className="wf-btn" disabled={busy} onClick={() => {
                      const target = servers.find((s) => s.id === draft.id);
                      if (!target) {
                        toast.err("请先保存服务再配置默认参数");
                        return;
                      }
                      setDefaultsTarget(target);
                    }}>
                      参数默认值
                    </button>
                  ) : null}
                  {editing ? (
                    <button className="wf-btn danger" disabled={busy} onClick={() => void remove()}>
                      删除
                    </button>
                  ) : null}
                </div>
                {testMsg ? <div className="wf-mcpform__result">{testMsg}</div> : null}
                {testTools.length ? (
                  <div className="wf-mcpform__tools">
                    {testTools.map((name) => <span key={name}>{name}</span>)}
                  </div>
                ) : null}
                <div className="wf-pluginlib__hint">
                  stdio 服务会以当前用户权限启动本地进程，请只配置可信来源。
                </div>
              </div>
            )}
              </section>
            </>
          ) : (
            <div className="wf-pluginlib__empty">
              {servers.length === 0
                ? "暂无 MCP 配置，请在「社区市场」中安装。"
                : "选择左侧服务进行编辑，或点击「新增服务」。"}
            </div>
          )}
        </div>
      </div>
  );

  const defaultsDialog = defaultsTarget ? (
    <McpDefaultsModal server={defaultsTarget} onClose={() => setDefaultsTarget(null)} />
  ) : null;

  if (embedded) return <>{defaultsDialog}{panel}</>;

  return (
    <>
      <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
        {panel}
      </div>
      {defaultsDialog}
    </>
  );
}

/** 子 Agent 管理：全局配置（config/subagents.json），Agent 节点只保存 ID 引用 */
export function SubagentManagerModal({
  onClose, embedded,
}: { onClose?: () => void; embedded?: boolean }) {
  const toast = useToast();
  const subagents = useSubagentStore((s) => s.subagents);
  const loading = useSubagentStore((s) => s.loading);
  const load = useSubagentStore((s) => s.load);

  // 与主 Agent 属性面板共用同一套数据源与选择器
  const plugins = usePluginStore((s) => s.plugins);
  const pluginsLoading = usePluginStore((s) => s.loading);
  const pluginsLoaded = usePluginStore((s) => s.loaded);
  const loadPlugins = usePluginStore((s) => s.load);
  const mcpServers = useMcpStore((s) => s.servers);
  const mcpServersLoading = useMcpStore((s) => s.loading);
  const mcpTools = useMcpStore((s) => s.tools);
  const mcpToolErrors = useMcpStore((s) => s.toolErrors);
  const mcpToolsLoading = useMcpStore((s) => s.toolsLoading);
  const loadMcp = useMcpStore((s) => s.load);
  const loadMcpTools = useMcpStore((s) => s.loadTools);
  const kbBases = useKnowledgeStore((s) => s.bases);
  const kbLoading = useKnowledgeStore((s) => s.loading);
  const kbLoaded = useKnowledgeStore((s) => s.loaded);
  const loadKb = useKnowledgeStore((s) => s.load);
  const skills = useSkillStore((s) => s.skills);
  const skillsLoading = useSkillStore((s) => s.loading);
  const skillsLoaded = useSkillStore((s) => s.loaded);
  const loadSkills = useSkillStore((s) => s.load);

  type Draft = {
    id: string; name: string; description: string;
    system_prompt: string; prompt: string;
    model: string; base_url: string; api_key: string;
    temperature: string; max_input_tokens: string; max_tokens: string;
    reasoning_effort: string; max_steps: string; timeout: string;
    tools_mode: "inherit" | "custom";
    tools: string[]; toolParams: Record<string, Record<string, unknown>>;
    knowledge: string[]; knowledgeBases: string[]; skills: string[];
    workspace: string; ref_agent: string;
  };
  const emptyDraft = (): Draft => ({
    id: "", name: "", description: "", system_prompt: "", prompt: "",
    model: "", base_url: "", api_key: "",
    temperature: "", max_input_tokens: "", max_tokens: "",
    reasoning_effort: "", max_steps: "", timeout: "",
    tools_mode: "inherit", tools: [], toolParams: {},
    knowledge: [], knowledgeBases: [], skills: [], workspace: "",
    ref_agent: "",
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState(false);
  const [optimize, setOptimize] = useState<{
    kind: PromptOptimizeKind; title: string; text: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [paramOpen, setParamOpen] = useState<Record<string, boolean>>({});
  const [mcpOpen, setMcpOpen] = useState(false);
  const [kbOpen, setKbOpen] = useState(false);
  const [pluginLibOpen, setPluginLibOpen] = useState(false);
  const [skillLibOpen, setSkillLibOpen] = useState(false);
  // 「新增子 Agent」：先选绑定已有全局 Agent（独立会话/工作区执行），或空白新建轻量配置
  const [adding, setAdding] = useState(false);
  const [globalAgents, setGlobalAgents] = useState<Array<{ id: string; name?: string; description?: string }>>([]);
  const [globalAgentsLoading, setGlobalAgentsLoading] = useState(false);

  // 模态框可拖拽：标题栏作为把手
  const panelRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  const { handleProps } = useDraggable(panelRef, headRef);

  useEffect(() => { void load(true); }, [load]);
  useEffect(() => { void loadPlugins(); }, [loadPlugins]);
  useEffect(() => { void loadMcp(); }, [loadMcp]);
  useEffect(() => { void loadKb(); }, [loadKb]);
  useEffect(() => { void loadSkills(); }, [loadSkills]);
  // 全局 Agent 候选列表（新增时绑定用）；失败静默，降级显示 id
  useEffect(() => {
    let alive = true;
    setGlobalAgentsLoading(true);
    sendCommand("agent.list", {})
      .then((r) => {
        if (!alive) return;
        const list = Array.isArray(r.agents) ? r.agents : [];
        const agents: Array<{ id: string; name?: string; description?: string }> = [];
        for (const raw of list) {
          const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
          const id = String(item.id ?? "");
          if (!id) continue;
          agents.push({ id, name: String(item.name ?? ""), description: String(item.description ?? "") });
        }
        setGlobalAgents(agents);
      })
      .catch(() => { /* 静默：候选列表为空 */ })
      .finally(() => { if (alive) setGlobalAgentsLoading(false); });
    return () => { alive = false; };
  }, []);

  // 已选 MCP 工具所在服务：打开配置时自动加载工具列表
  const draftTools = draft?.tools ?? [];
  const mcpServerIds = [...new Set(draftTools
    .filter((t) => t.startsWith("mcp:"))
    .map((t) => t.split(":")[1])
    .filter(Boolean))].join(",");
  useEffect(() => {
    for (const id of mcpServerIds.split(",").filter(Boolean)) {
      if (!mcpTools[id]) void loadMcpTools(id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mcpServerIds]);

  function toDraft(item: SubagentConfig): Draft {
    return {
      id: item.id,
      name: item.name || "",
      description: item.description || "",
      system_prompt: item.system_prompt || "",
      prompt: item.prompt || "",
      model: item.model || "",
      base_url: item.base_url || "",
      api_key: item.api_key || "",
      temperature: item.temperature == null ? "" : String(item.temperature),
      max_input_tokens: item.max_input_tokens == null ? "" : String(item.max_input_tokens),
      max_tokens: item.max_tokens == null ? "" : String(item.max_tokens),
      reasoning_effort: item.reasoning_effort || "",
      max_steps: item.max_steps == null ? "" : String(item.max_steps),
      timeout: item.timeout == null ? "" : String(item.timeout),
      tools_mode: item.tools_mode === "custom" ? "custom" : "inherit",
      tools: [...(item.tools || [])],
      toolParams: { ...(item.tool_params || {}) },
      knowledge: [...(item.knowledge || [])],
      knowledgeBases: [...(item.knowledge_bases || [])],
      skills: [...(item.skills || [])],
      workspace: item.workspace || "",
      ref_agent: item.ref_agent || "",
    };
  }

  const patch = (value: Partial<Draft>) =>
    setDraft((cur) => (cur ? { ...cur, ...value } : cur));

  // 「新增」入口：弹出全局 Agent 绑定面板（也可空白新建轻量配置）
  function startNew() {
    setOptimize(null);
    setAdding(true);
    setDraft(emptyDraft());
    setEditing(false);
  }

  function startBlank() {
    setAdding(false);
    setDraft(emptyDraft());
    setEditing(false);
  }

  async function bindGlobalAgent(agent: { id: string; name?: string; description?: string }) {
    // 生成不冲突的绑定配置 ID
    const taken = new Set(subagents.map((s) => s.id));
    let id = `agentref_${agent.id}`;
    let seq = 2;
    while (taken.has(id)) { id = `agentref_${agent.id}_${seq}`; seq += 1; }
    setBusy(true);
    try {
      const refName = agent.name || agent.id;
      const payload = {
        id,
        name: `全局 Agent · ${refName}`,
        description: agent.description || "",
        ref_agent: agent.id,
        tools_mode: "inherit",
      };
      const r = await sendCommand("subagent.save", { subagent: payload });
      toast.ok(`已绑定全局 Agent：${refName}`);
      await load(true);
      const saved = (r as { subagent?: SubagentConfig }).subagent;
      setAdding(false);
      if (saved) {
        setDraft(toDraft(saved));
        setEditing(true);
      }
    } catch (e) {
      toast.err(`绑定全局 Agent 失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  function selectItem(item: SubagentConfig) {
    setOptimize(null);
    setDraft(toDraft(item));
    setEditing(true);
  }

  async function save() {
    if (!draft) return;
    const id = draft.id.trim();
    if (!id) { toast.err("请填写子 Agent ID"); return; }
    const payload = {
      id,
      name: draft.name.trim() || id,
      description: draft.description.trim(),
      system_prompt: draft.system_prompt,
      prompt: draft.prompt,
      model: draft.model.trim(),
      base_url: draft.base_url.trim(),
      api_key: draft.api_key.trim(),
      temperature: draft.temperature === "" ? null : Number(draft.temperature),
      max_input_tokens: draft.max_input_tokens === ""
        ? null : Math.max(0, Math.trunc(Number(draft.max_input_tokens) || 0)),
      max_tokens: draft.max_tokens === ""
        ? null : Math.max(1, Math.trunc(Number(draft.max_tokens) || 1)),
      reasoning_effort: draft.reasoning_effort,
      max_steps: draft.max_steps === ""
        ? 20 : Math.max(1, Math.trunc(Number(draft.max_steps) || 1)),
      timeout: draft.timeout === ""
        ? 300 : Math.max(1, Math.trunc(Number(draft.timeout) || 1)),
      tools_mode: draft.tools_mode,
      // 继承模式下后端会忽略 tools，但保留自定义选择，方便切回时恢复
      tools: draft.tools,
      tool_params: draft.toolParams,
      knowledge: draft.knowledge,
      knowledge_bases: draft.knowledgeBases,
      skills: draft.skills,
      workspace: draft.workspace.trim(),
      // 绑定全局 Agent（agentref）：空串表示普通子 Agent 配置
      ref_agent: draft.ref_agent.trim(),
    };
    setBusy(true);
    try {
      const r = await sendCommand("subagent.save", { subagent: payload });
      toast.ok(`已保存子 Agent：${payload.name}`);
      await load(true);
      const saved = (r as { subagent?: SubagentConfig }).subagent;
      if (saved) setDraft(toDraft(saved));
      setEditing(true);
    } catch (e) {
      toast.err(`保存子 Agent 失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!draft?.id || !editing) return;
    const ok = await confirmOpen({
      title: "删除子 Agent？",
      message: `将删除「${draft.name || draft.id}」的配置，引用它的 Agent 节点会失效。`,
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    try {
      await sendCommand("subagent.delete", { id: draft.id });
      toast.ok("已删除子 Agent");
      setDraft(null);
      setEditing(false);
      await load(true);
    } catch (e) {
      toast.err(`删除子 Agent 失败：${errText(e)}`);
    }
  }

  async function pickWorkspace() {
    try {
      const r = await sendCommand(
        "dialog.pick_folder", { title: "选择子 Agent 工作区" }, 600000);
      const path = str(r.path);
      if (path) patch({ workspace: path });
    } catch (e) {
      toast.err(`选择工作区失败：${errText(e)}`);
    }
  }

  function toggleTool(value: string, checked: boolean) {
    if (!draft) return;
    const next = new Set(draft.tools);
    if (checked) next.add(value); else next.delete(value);
    const nextPatch: Partial<Draft> = { tools: [...next] };
    if (!checked && draft.toolParams[value]) {
      const rest = { ...draft.toolParams };
      delete rest[value];
      nextPatch.toolParams = rest;
    }
    patch(nextPatch);
  }

  function setToolParam(token: string, field: string, value: unknown) {
    if (!draft) return;
    patch({
      toolParams: {
        ...draft.toolParams,
        [token]: { ...(draft.toolParams[token] ?? {}), [field]: value },
      },
    });
  }

  function resetToolParams(token: string) {
    if (!draft) return;
    const rest = { ...draft.toolParams };
    delete rest[token];
    patch({ toolParams: rest });
  }

  async function toggleMcpServer(server: McpServer, checked: boolean) {
    if (!draft) return;
    const prefix = `mcp:${server.id}:`;
    if (!checked) {
      patch({ tools: draft.tools.filter((t) => !t.startsWith(prefix)) });
      return;
    }
    const list = mcpTools[server.id] ?? await loadMcpTools(server.id);
    if (list.length === 0) return;
    const next = new Set(draft.tools);
    for (const tool of list) next.add(`${prefix}${tool.name}`);
    patch({ tools: [...next] });
  }

  function addPluginToolFromLibrary(plugin: PluginMeta, tool: PluginTool) {
    if (!draft) return;
    const token = `plugin:${plugin.id}:${tool.name}`;
    patch({ tools: [...new Set([...draft.tools, token])] });
    setPluginLibOpen(false);
  }

  function toggleKb(id: string, checked: boolean) {
    if (!draft) return;
    const next = new Set(draft.knowledgeBases);
    if (checked) next.add(id); else next.delete(id);
    patch({ knowledgeBases: [...next] });
  }

  function toggleSkill(id: string, checked: boolean) {
    if (!draft) return;
    const next = new Set(draft.skills);
    if (checked) next.add(id); else next.delete(id);
    patch({ skills: [...next] });
  }

  function removeKnowledgePath(path: string) {
    if (!draft) return;
    patch({ knowledge: draft.knowledge.filter((p) => p !== path) });
  }

  const selectedTools = new Set(draftTools);
  const selectedPluginTools = draftTools
    .filter((t) => t.startsWith("plugin:"))
    .map((token) => {
      const parts = token.split(":");
      const pluginId = parts[1] || "";
      const toolName = parts.slice(2).join(":");
      const plugin = plugins.find((p) => p.id === pluginId);
      const tool = plugin?.tools.find((t) => t.name === toolName);
      return { token, pluginId, toolName, plugin, tool };
    });
  const selectedMcpServerIds = new Set(
    mcpServers
      .filter((server) => draftTools.some((t) => t.startsWith(`mcp:${server.id}:`)))
      .map((server) => server.id),
  );
  const selectedMcpServers = mcpServers.filter((server) => selectedMcpServerIds.has(server.id));
  const selectedKbIds = new Set(draft?.knowledgeBases ?? []);
  const selectedSkillIds = new Set(draft?.skills ?? []);

  const secondary = (
    <>
      {mcpOpen ? createPortal(
        <McpManagerModal onClose={() => setMcpOpen(false)} />,
        document.body,
      ) : null}
      {kbOpen ? createPortal(
        <KnowledgeManagerModal onClose={() => setKbOpen(false)} />,
        document.body,
      ) : null}
      {pluginLibOpen ? createPortal(
        <PluginLibraryModal onUse={addPluginToolFromLibrary}
          onClose={() => setPluginLibOpen(false)} />,
        document.body,
      ) : null}
      {skillLibOpen ? createPortal(
        <SkillLibraryModal onClose={() => setSkillLibOpen(false)} />,
        document.body,
      ) : null}
    </>
  );

  const panel = (
    <div ref={panelRef} className={`wf-pluginlib wf-mcplib${embedded ? " is-embedded" : ""}`} role="dialog" aria-modal="true">
      <div ref={headRef} className="wf-pluginlib__head" {...(embedded ? {} : handleProps)}>
        <div className="wf-pluginlib__heading"><Sparkles size={16} /> 子 Agent</div>
        {embedded ? null : (
          <button className="prompt-dialog__close" title="关闭" onClick={() => onClose?.()}><X size={14} /></button>
        )}
      </div>
        <div className="wf-pluginlib__body">
          <aside className="wf-pluginlib__side">
            <button className="wf-pluginlib__import" disabled={busy} onClick={startNew}>
              <Plus size={13} /> 新增子 Agent
            </button>
            <div className="wf-pluginlib__navtitle">已配置</div>
            {subagents.length === 0 ? (
              <div className="wf-pluginlib__empty">
                {loading ? <><Loader2 size={14} className="spin" /> 读取中…</> : "暂无子 Agent"}
              </div>
            ) : subagents.map((item) => (
              <button
                key={item.id}
                className={`wf-pluginlib__nav${editing && draft?.id === item.id ? " is-active" : ""}`}
                onClick={() => selectItem(item)}
              >
                <span>{item.name}</span>
                <em>{item.ref_agent
                  ? `全局 Agent · ${item.ref_agent}`
                  : (item.tools_mode === "custom" ? "自定义工具" : "继承工具")}</em>
              </button>
            ))}
          </aside>
          <section className="wf-pluginlib__main">
            {adding ? (
              <div className="wf-ai wf-subagent-form">
                {/* 绑定全局 Agent */}
                <section className="wf-ai-section">
                  <div className="wf-ai-section__head">绑定已有全局 Agent</div>
                  <div className="wf-field__hint">
                    选择后将生成一条子 Agent 绑定配置：执行时以该全局 Agent 的独立会话、工作区与档案配置（提示词 / 模型 / 工具 / 知识库）运行，对话记录进入其历史会话，超时按其档案 timeout，全自动执行（不弹审批 / 反问）。
                  </div>
                  {globalAgentsLoading ? (
                    <div className="wf-pluginlib__empty">正在读取全局 Agent…</div>
                  ) : globalAgents.length === 0 ? (
                    <div className="wf-pluginlib__empty">暂无全局 Agent，可先创建全局 Agent 或下方新建轻量配置</div>
                  ) : (
                    <div className="wf-subagent-bindlist">
                      {globalAgents.map((agent) => (
                        <button
                          key={agent.id}
                          type="button"
                          className="wf-subagent-bindlist__item"
                          disabled={busy}
                          onClick={() => { void bindGlobalAgent(agent); }}
                        >
                          <Bot size={13} />
                          <span className="wf-subagent-bindlist__name">{agent.name || agent.id}</span>
                          <span className="wf-subagent-bindlist__desc">
                            {agent.description || agent.id}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="wf-agent-tools__headactions">
                    <button
                      type="button"
                      className="wf-btn wf-btn--sm"
                      onClick={startBlank}
                    >
                      或新建轻量子 Agent 配置
                    </button>
                  </div>
                </section>
              </div>
            ) : !draft ? (
              <div className="wf-pluginlib__empty">选择左侧子 Agent 进行编辑，或点击「新增子 Agent」。</div>
            ) : (
              <div className="wf-ai wf-subagent-form">
                {/* 基础 */}
                <section className="wf-ai-section">
                  <div className="wf-ai-section__head">基础</div>
                  <div className="wf-ai-colhead"><span>参数</span><span>类型</span><span>值</span></div>
                  <div className="wf-ai-rows">
                    <AiRow name="id" label="ID" type="string" required>
                      <input className="wf-input wf-input--sm" value={draft.id} spellCheck={false}
                        disabled={editing}
                        placeholder="字母/数字/下划线/短横线"
                        onChange={(e) => patch({ id: e.target.value })} />
                    </AiRow>
                    <AiRow name="name" label="名称" type="string">
                      <ValueInput value={draft.name} placeholder="显示名称" showVars={false}
                        onChange={(v) => patch({ name: v })} />
                    </AiRow>
                    {draft.ref_agent ? (
                      <AiRow name="ref_agent" label="绑定全局 Agent" type="string" required>
                        <input className="wf-input wf-input--sm" value={draft.ref_agent}
                          disabled spellCheck={false} />
                      </AiRow>
                    ) : (
                      <>
                        <AiRow name="description" label="描述" type="string">
                          <AiTextArea value={draft.description} showVars={false}
                            placeholder="描述该子 Agent 擅长什么（会展示给主 Agent）"
                            rows={3}
                            onOptimize={() => setOptimize({
                              kind: "subagent_description", title: "描述",
                              text: draft.description,
                            })}
                            onChange={(v) => patch({ description: v })} />
                        </AiRow>
                        <AiRow name="tools_mode" label="工具来源" type="string">
                          <select className="wf-input wf-input--sm" value={draft.tools_mode}
                            onChange={(e) => patch({ tools_mode: e.target.value === "custom" ? "custom" : "inherit" })}>
                            <option value="inherit">继承主 Agent（不含子 Agent）</option>
                            <option value="custom">自定义白名单</option>
                          </select>
                        </AiRow>
                      </>
                    )}
                  </div>
                  <div className="wf-field__hint">
                    {draft.ref_agent
                      ? "ID 保存后不可修改；本页仅维护条目名称与绑定关系。"
                      : "ID 保存后不可修改；描述会作为工具用途说明暴露给主 Agent。"}
                  </div>
                </section>

                {/* 绑定全局 Agent 条目：模型 / 任务 / 工具 / 知识 / 技能 / 工作区等执行参数
                    全部取被绑定 Agent 的档案，本表单不渲染这些失效分区，改到其详情页 */}
                {draft.ref_agent ? (
                  <section className="wf-ai-section">
                    <div className="wf-ai-section__head">执行配置 · 取自被绑定 Agent</div>
                    <div className="wf-field__hint">
                      模型 / 接口与密钥 / 系统提示词 / 工具白名单 / 知识库 / 技能 / 工作区 / 超时
                      全部按全局 Agent「{globalAgents.find((a) => a.id === draft.ref_agent)?.name || draft.ref_agent}」
                      的档案执行，独立会话与工作区，全自动运行（不弹审批 / 反问）；这些参数在此页不生效。
                    </div>
                    <div className="wf-subagent-bindlist__jump">
                      <button
                        type="button"
                        className="wf-btn wf-btn--sm"
                        onClick={() => {
                          // 先关「工作台设置」弹框（子 Agent 标签页所在弹框）与独立形态的子弹框，再切路由
                          useSettingsModal.getState().closeModal();
                          onClose?.();
                          window.history.pushState({}, "", `/agents/${draft.ref_agent}`);
                          window.dispatchEvent(new PopStateEvent("popstate"));
                        }}
                      >
                        <Settings size={13} /> 到全局 Agent「{globalAgents.find((a) => a.id === draft.ref_agent)?.name || draft.ref_agent}」的设置页修改
                      </button>
                    </div>
                  </section>
                ) : (
                  <>
                {/* 模型 */}
                <section className="wf-ai-section">
                  <div className="wf-ai-section__head">模型</div>
                  <div className="wf-ai-colhead"><span>参数</span><span>类型</span><span>值</span></div>
                  <div className="wf-ai-rows">
                    <AiRow name="model" label="模型" type="string">
                      <ValueInput value={draft.model} placeholder="留空继承主 Agent" showVars={false}
                        onChange={(v) => patch({ model: v })} />
                    </AiRow>
                    <AiRow name="base_url" label="接口地址" type="string">
                      <ValueInput value={draft.base_url} placeholder="留空继承主 Agent" showVars={false}
                        onChange={(v) => patch({ base_url: v })} />
                    </AiRow>
                    <AiRow name="api_key" label="API Key" type="string">
                      <ValueInput value={draft.api_key} placeholder="留空继承主 Agent" showVars={false}
                        onChange={(v) => patch({ api_key: v })} />
                    </AiRow>
                    <AiRow name="temperature" label="温度" type="number">
                      <input className="wf-input wf-input--sm" type="number" min={0} max={2} step={0.1}
                        value={draft.temperature}
                        placeholder="留空继承"
                        onChange={(e) => patch({ temperature: e.target.value })} />
                    </AiRow>
                    <AiRow name="max_input_tokens" label="最大输入" type="integer">
                      <input className="wf-input wf-input--sm" type="number" min={0} step={1024}
                        value={draft.max_input_tokens}
                        placeholder="0 = 不限制；留空继承"
                        onChange={(e) => patch({ max_input_tokens: e.target.value })} />
                    </AiRow>
                    <AiRow name="max_tokens" label="最大输出" type="integer">
                      <input className="wf-input wf-input--sm" type="number" min={1} step={128}
                        value={draft.max_tokens}
                        placeholder="留空继承"
                        onChange={(e) => patch({ max_tokens: e.target.value })} />
                    </AiRow>
                    <AiRow name="reasoning_effort" label="思考等级" type="string">
                      <select className="wf-input wf-input--sm" value={draft.reasoning_effort}
                        onChange={(e) => patch({ reasoning_effort: e.target.value })}>
                        <option value="none">默认（关闭思考）</option>
                        <option value="minimal">minimal（最少量）</option>
                        <option value="low">low（低）</option>
                        <option value="medium">medium（中）</option>
                        <option value="high">high（高）</option>
                        <option value="xhigh">xhigh（极高）</option>
                        <option value="max">max（最大）</option>
                      </select>
                    </AiRow>
                    <AiRow name="max_steps" label="最大步数" type="integer">
                      <input className="wf-input wf-input--sm" type="number" min={1} step={1}
                        value={draft.max_steps}
                        placeholder="20"
                        onChange={(e) => patch({ max_steps: e.target.value })} />
                    </AiRow>
                    <AiRow name="timeout" label="超时（秒）" type="number">
                      <input className="wf-input wf-input--sm" type="number" min={1} step={10}
                        value={draft.timeout}
                        placeholder="300"
                        onChange={(e) => patch({ timeout: e.target.value })} />
                    </AiRow>
                  </div>
                  <div className="wf-field__hint">模型相关参数留空时继承主 Agent；最大输入为 0 表示不限制。</div>
                </section>

                {/* 任务 */}
                <section className="wf-ai-section">
                  <div className="wf-ai-section__head">任务</div>
                  <div className="wf-ai-rows">
                    <AiRow name="system_prompt" label="系统提示词" type="string">
                      <AiTextArea value={draft.system_prompt}
                        placeholder="可选，约束子 Agent 的角色与输出"
                        rows={2}
                        showVars={false}
                        onOptimize={() => setOptimize({
                          kind: "subagent_system", title: "系统提示词",
                          text: draft.system_prompt,
                        })}
                        onChange={(v) => patch({ system_prompt: v })} />
                    </AiRow>
                    <AiRow name="prompt" label="任务前缀提示词" type="string">
                      <AiTextArea value={draft.prompt}
                        placeholder="每次调用时固定前置在任务之前"
                        rows={2}
                        showVars={false}
                        onOptimize={() => setOptimize({
                          kind: "subagent_prefix", title: "任务前缀提示词",
                          text: draft.prompt,
                        })}
                        onChange={(v) => patch({ prompt: v })} />
                    </AiRow>
                  </div>
                </section>

                {optimize ? (
                  <PromptOptimizeDialog
                    kind={optimize.kind}
                    title={optimize.title}
                    original={optimize.text}
                    context={{
                      name: draft.name || draft.id || "子 Agent",
                      model: draft.model,
                      tools: draft.tools.slice(0, 40),
                      knowledge: draft.knowledge.length ? "已配置" : "",
                      skills: draft.skills,
                      ...(optimize.kind === "subagent_description"
                        ? {
                            paired_system_prompt: draft.system_prompt,
                            paired_task_prompt: draft.prompt,
                          }
                        : optimize.kind === "subagent_system"
                          ? { paired_task_prompt: draft.prompt }
                          : { paired_system_prompt: draft.system_prompt }),
                    }}
                    onClose={() => setOptimize(null)}
                    onApply={(text) => {
                      if (optimize.kind === "subagent_description") {
                        patch({ description: text });
                      } else if (optimize.kind === "subagent_system") {
                        patch({ system_prompt: text });
                      } else {
                        patch({ prompt: text });
                      }
                    }}
                  />
                ) : null}

                {/* 工作区 */}
                <section className="wf-ai-section">
                  <div className="wf-ai-section__head">工作区</div>
                  <div className="wf-ai-rows">
                    <AiRow name="workspace" label="目录" type="string">
                      <div className="wf-agent-knowledge__pick">
                        <ValueInput value={draft.workspace} showVars={false}
                          placeholder="留空共享主 Agent 工作区"
                          onChange={(v) => patch({ workspace: v })} />
                        <button type="button" className="wf-btn wf-btn--sm" disabled={busy}
                          onClick={() => void pickWorkspace()}>
                          <FolderOpen size={13} /> 选择
                        </button>
                      </div>
                    </AiRow>
                  </div>
                  <div className="wf-field__hint">留空时共享主 Agent 的工作区。</div>
                </section>

                {/* 工具白名单 */}
                <section className="wf-ai-section">
                  <div className="wf-agent-tools__head">
                    <div className="wf-ai-section__head">工具白名单 · 已选 {draft.tools.length}</div>
                  </div>
                  {draft.tools_mode === "inherit" ? (
                    <div className="wf-field__hint">
                      当前继承主 Agent 的工具（自动排除其他子 Agent）。切换「工具来源」为自定义后可单独配置。
                    </div>
                  ) : (
                    <>
                      <div className="wf-field__hint">勾选后子 Agent 才能在任务中调用对应工具；内置文件工具限制在工作区内。</div>
                      <div className="wf-agent-tools">
                        <div className="wf-agent-tools__group">
                          <div className="wf-agent-tools__title">内置工具</div>
                          {AGENT_BUILTIN_TOOLS.map((tool) => {
                            const value = `builtin:${tool.name}`;
                            return (
                              <label className="wf-agent-tool" key={value} title={tool.desc}>
                                <input type="checkbox" checked={selectedTools.has(value)}
                                  onChange={(e) => toggleTool(value, e.target.checked)} />
                                <span className="wf-agent-tool__name">{tool.label}</span>
                                <span className="wf-agent-tool__desc">{tool.desc}</span>
                              </label>
                            );
                          })}
                        </div>
                        <div className="wf-agent-tools__group">
                          <div className="wf-agent-tools__title">浏览器工具</div>
                          {AGENT_BROWSER_TOOLS.map((tool) => {
                            const value = `browser:${tool.name}`;
                            return (
                              <label className="wf-agent-tool" key={value} title={tool.name}>
                                <input type="checkbox" checked={selectedTools.has(value)}
                                  onChange={(e) => toggleTool(value, e.target.checked)} />
                                <span className="wf-agent-tool__name">{tool.label}</span>
                                <span className="wf-agent-tool__desc">{tool.name}</span>
                              </label>
                            );
                          })}
                        </div>
                        <div className="wf-agent-tools__group">
                          <div className="wf-agent-tools__head">
                            <span className="wf-agent-tools__title">插件工具</span>
                            <div className="wf-agent-tools__headactions">
                              <AgentPluginToolPicker plugins={plugins} selected={selectedTools}
                                loading={pluginsLoading} onToggle={toggleTool} />
                              <button type="button" className="wf-btn wf-btn--sm"
                                onClick={() => setPluginLibOpen(true)}>
                                <Settings size={13} /> 管理
                              </button>
                            </div>
                          </div>
                          {selectedPluginTools.length === 0 ? (
                            <div className="wf-agent-tools__empty">
                              {pluginsLoading ? "正在读取插件…" : "尚未添加插件工具"}
                            </div>
                          ) : selectedPluginTools.map(({ token, pluginId, toolName, plugin, tool }) => {
                            const missing = pluginsLoaded && (!plugin || !tool);
                            const fields = tool?.inputs ?? [];
                            const hasParams = !missing && fields.length > 0;
                            const defaults = savedDefaultsOf(plugin, tool);
                            const overrides = draft?.toolParams[token] ?? {};
                            const open = hasParams && Boolean(paramOpen[token]);
                            return (
                              <div className="wf-agent-pluginrow" key={token}>
                                <div className={"wf-agent-tool wf-agent-tool--selected" + (missing ? " is-missing" : "")}
                                  title={token}>
                                  {hasParams ? (
                                    <button type="button" className="wf-agent-tool__expand"
                                      title={open ? "收起参数" : "填写参数"}
                                      onClick={() => setParamOpen((cur) => ({ ...cur, [token]: !cur[token] }))}>
                                      {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                    </button>
                                  ) : <span />}
                                  <span className="wf-agent-tool__name">
                                    {plugin ? plugin.name : pluginId} · {tool ? (tool.label || tool.name) : toolName}
                                  </span>
                                  <span className="wf-agent-tool__desc">
                                    {missing ? "插件或工具已失效" : (tool?.description || toolName)}
                                  </span>
                                  <button type="button" className="wf-agent-tool__del" title="移除"
                                    onClick={() => toggleTool(token, false)}>
                                    <X size={12} />
                                  </button>
                                </div>
                                {open ? (
                                  <div className="wf-agent-tool__params">
                                    <div className="wf-varlist wf-varlist--plugin">
                                      <div className="wf-varlist__headers">
                                        <span>字段</span><span>类型</span><span>取值</span>
                                      </div>
                                      {fields.map((field) => {
                                        const hasOverride = Object.prototype.hasOwnProperty.call(overrides, field.name);
                                        const raw = hasOverride ? overrides[field.name]
                                          : Object.prototype.hasOwnProperty.call(defaults, field.name)
                                            ? defaults[field.name] : field.default;
                                        let control;
                                        if (field.type === "boolean") {
                                          const current = raw === true || raw === "true" ? "true"
                                            : raw === false || raw === "false" ? "false" : "";
                                          control = (
                                            <select className="wf-input wf-input--sm" value={current}
                                              onChange={(e) => setToolParam(token, field.name,
                                                e.target.value === "" ? "" : e.target.value === "true")}>
                                              <option value="">未设置</option>
                                              <option value="true">true</option>
                                              <option value="false">false</option>
                                            </select>
                                          );
                                        } else if (field.type === "enum" && Array.isArray(field.options)) {
                                          control = (
                                            <select className="wf-input wf-input--sm" value={str(raw)}
                                              onChange={(e) => setToolParam(token, field.name, e.target.value)}>
                                              <option value="">未设置</option>
                                              {field.options.map((o) => (
                                                <option key={String(o)} value={String(o)}>{String(o)}</option>
                                              ))}
                                            </select>
                                          );
                                        } else {
                                          control = (
                                            <ValueInput value={raw == null ? "" : String(raw)} showVars={false}
                                              placeholder={field.description || `请输入 ${field.label || field.name}`}
                                              onChange={(v) => setToolParam(token, field.name, v)} />
                                          );
                                        }
                                        return (
                                          <div className="wf-varrow" key={field.name}>
                                            <div className="wf-plugin-fieldname"
                                              title={[field.name, field.description].filter(Boolean).join(" · ")}>
                                              <span>{field.label || field.name}</span>
                                              {field.required ? <span className="wf-req">必填</span> : null}
                                            </div>
                                            <span className="wf-plugin-type" title={field.type}>
                                              {field.type || "string"}
                                            </span>
                                            {control}
                                          </div>
                                        );
                                      })}
                                    </div>
                                    <div className="wf-agent-tool__paramactions">
                                      <span>仅当前子 Agent 生效</span>
                                      <button type="button" className="wf-btn wf-btn--sm"
                                        onClick={() => resetToolParams(token)}>
                                        恢复默认
                                      </button>
                                    </div>
                                  </div>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </>
                  )}
                </section>

                {/* MCP 服务 */}
                <section className="wf-ai-section">
                  <div className="wf-agent-tools__head">
                    <div className="wf-ai-section__head">
                      MCP 服务 · 已选 {draft.tools.filter((t) => t.startsWith("mcp:")).length}
                    </div>
                    {draft.tools_mode === "custom" ? (
                      <div className="wf-agent-tools__headactions">
                        <AgentMcpPicker servers={mcpServers} selected={selectedMcpServerIds}
                          loading={mcpServersLoading} toolsLoading={mcpToolsLoading}
                          onToggle={(server, checked) => void toggleMcpServer(server, checked)} />
                        <button type="button" className="wf-btn wf-btn--sm" onClick={() => setMcpOpen(true)}>
                          <Settings size={13} /> 管理
                        </button>
                      </div>
                    ) : null}
                  </div>
                  {draft.tools_mode === "inherit" ? (
                    <div className="wf-field__hint">
                      当前继承主 Agent 的 MCP 工具；切换「工具来源」为自定义后可单独配置。
                    </div>
                  ) : (
                    <>
                      <div className="wf-field__hint">
                        选择要启用的 MCP 服务；勾选服务会启用其全部工具，可再按需取消单个工具。
                      </div>
                      <div className="wf-agent-tools">
                      {mcpServers.length === 0 ? (
                        <div className="wf-agent-tools__empty">暂无 MCP 服务，点击「管理」添加</div>
                      ) : selectedMcpServers.length === 0 ? (
                        <div className="wf-agent-tools__empty">尚未添加 MCP 服务</div>
                      ) : selectedMcpServers.map((server) => {
                        const list = mcpTools[server.id];
                        const err = mcpToolErrors[server.id];
                        return (
                          <div className="wf-agent-tools__plugin" key={server.id}>
                            <div className="wf-agent-tools__plugin-name" title={server.description || server.name}>
                              {server.name}
                              <span className="wf-agent-tools__transport">{server.transport}</span>
                              <button type="button" className="wf-agent-tools__load"
                                onClick={() => void loadMcpTools(server.id, Boolean(list))}>
                                {mcpToolsLoading[server.id] ? "连接中…" : list ? "刷新工具" : "加载工具"}
                              </button>
                            </div>
                            {err ? <div className="wf-agent-tools__empty">{err}</div> : null}
                            {list && list.length === 0 && !err ? (
                              <div className="wf-agent-tools__empty">该服务没有可用工具</div>
                            ) : null}
                            {(list ?? []).map((tool) => {
                              const value = `mcp:${server.id}:${tool.name}`;
                              return (
                                <label className="wf-agent-tool" key={value} title={tool.description || tool.name}>
                                  <input type="checkbox" checked={selectedTools.has(value)}
                                    onChange={(e) => toggleTool(value, e.target.checked)} />
                                  <span className="wf-agent-tool__name">{tool.name}</span>
                                  <span className="wf-agent-tool__desc">{tool.description || ""}</span>
                                </label>
                              );
                            })}
                          </div>
                        );
                      })}
                      </div>
                    </>
                  )}
                </section>

                {/* Skill */}
                <section className="wf-ai-section">
                  <div className="wf-agent-tools__head">
                    <div className="wf-ai-section__head">Skill · 已挂载 {draft.skills.length}</div>
                    <div className="wf-agent-tools__headactions">
                      <AgentSkillPicker skills={skills} selected={selectedSkillIds}
                        loading={skillsLoading} onToggle={toggleSkill} />
                      <button type="button" className="wf-btn wf-btn--sm" onClick={() => setSkillLibOpen(true)}>
                        <Settings size={13} /> 管理
                      </button>
                    </div>
                  </div>
                  <div className="wf-field__hint">
                    为空时继承主 Agent 的 Skill；系统提示词只注入技能概要，正文由子 Agent 按需加载。
                  </div>
                  <div className="wf-agent-knowledge">
                    {draft.skills.length === 0 ? (
                      <div className="wf-agent-tools__empty">未挂载 Skill</div>
                    ) : draft.skills.map((id) => {
                      const skill = skills.find((s) => s.id === id);
                      const missing = skillsLoaded && !skill;
                      return (
                        <div className={"wf-agent-knowledge__row" + (missing ? " is-missing" : "")}
                          key={id} title={skill?.description || id}>
                          <span className="wf-agent-knowledge__path">
                            {skill ? skill.name : `Skill 已失效（${id}）`}
                            {skill ? <em className="wf-agent-knowledge__sub">{skill.description || skill.category}</em> : null}
                          </span>
                          <button type="button" className="wf-agent-knowledge__del" title="移除"
                            onClick={() => toggleSkill(id, false)}>
                            <X size={12} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </section>

                {/* 知识库 */}
                <section className="wf-ai-section">
                  <div className="wf-agent-tools__head">
                    <div className="wf-ai-section__head">
                      知识库 · 已挂载 {draft.knowledge.length + draft.knowledgeBases.length}
                    </div>
                    <div className="wf-agent-tools__headactions">
                      <AgentKnowledgePicker bases={kbBases} selected={selectedKbIds}
                        loading={kbLoading} onToggle={toggleKb} />
                      <button type="button" className="wf-btn wf-btn--sm" onClick={() => setKbOpen(true)}>
                        <Settings size={13} /> 管理
                      </button>
                    </div>
                  </div>
                  <div className="wf-field__hint">
                    为空时继承主 Agent 的知识库；子 Agent 会自动获得 knowledge_search 工具，只在这些范围内检索。
                  </div>
                  <div className="wf-agent-knowledge">
                    {draft.knowledgeBases.length === 0 && draft.knowledge.length === 0 ? (
                      <div className="wf-agent-tools__empty">未挂载知识库</div>
                    ) : (
                      <>
                        {draft.knowledgeBases.map((id) => {
                          const base = kbBases.find((b) => b.id === id);
                          const missing = kbLoaded && !base;
                          return (
                            <div className={"wf-agent-knowledge__row" + (missing ? " is-missing" : "")}
                              key={id} title={base?.path || id}>
                              <span className="wf-agent-knowledge__path">
                                {base ? base.name : `知识库已失效（${id}）`}
                                {base ? <em className="wf-agent-knowledge__sub">{base.path}</em> : null}
                              </span>
                              <button type="button" className="wf-agent-knowledge__del" title="移除"
                                onClick={() => toggleKb(id, false)}>
                                <X size={12} />
                              </button>
                            </div>
                          );
                        })}
                        {draft.knowledge.map((path) => (
                          <div className="wf-agent-knowledge__row" key={path} title={path}>
                            <span className="wf-agent-knowledge__path">
                              {path}
                              <em className="wf-agent-knowledge__sub">本地路径</em>
                            </span>
                            <button type="button" className="wf-agent-knowledge__del" title="移除"
                              onClick={() => removeKnowledgePath(path)}>
                              <X size={12} />
                            </button>
                          </div>
                        ))}
                      </>
                    )}
                  </div>
                </section>
                  </>
                )}

                {/* 输出 */}
                <section className="wf-ai-section">
                  <div className="wf-ai-section__head">输出</div>
                  <div className="wf-ai-outputs">
                    {[
                      { name: "content", type: "string" },
                      { name: "model", type: "string" },
                      { name: "steps_count", type: "integer" },
                      { name: "truncated", type: "boolean" },
                      { name: "warnings", type: "array<string>" },
                    ].map((o) => (
                      <div className="wf-ai-output" key={o.name}>
                        <span className="wf-ai-output__name">{o.name}</span>
                        <span className="wf-ai-output__type">{o.type}</span>
                      </div>
                    ))}
                  </div>
                  <div className="wf-field__hint">
                    主 Agent 调用子 Agent 后只会拿到上述摘要；子 Agent 的 usage 会合并到主 Agent。
                  </div>
                </section>

                <div className="wf-mcpform__actions">
                  <button className="wf-btn primary" disabled={busy} onClick={() => void save()}>
                    保存
                  </button>
                  {editing ? (
                    <button className="wf-btn danger" disabled={busy} onClick={() => void remove()}>
                      删除
                    </button>
                  ) : null}
                </div>
                <div className="wf-pluginlib__hint">
                  {draft.ref_agent
                    ? `子调用以全局 Agent「${globalAgents.find((a) => a.id === draft.ref_agent)?.name || draft.ref_agent}」的独立会话与工作区执行，对话记录进入其历史会话，超时按其档案 timeout，全自动执行。`
                    : "子 Agent 会以独立上下文运行并把摘要返回主 Agent；默认继承主 Agent 工具，但不会自动获得其他子 Agent，避免意外递归。"}
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
  );

  if (embedded) return <>{secondary}{panel}</>;

  return (
    <>
      {secondary}
      <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
        {panel}
      </div>
    </>
  );
}

/** 插件默认参数：插件节点与 Agent 调用时自动补充空缺参数 */
export function PluginDefaultsModal({ plugin, onClose }: {
  plugin: PluginMeta;
  onClose: () => void;
}) {
  const toast = useToast();
  const load = usePluginStore((s) => s.load);
  const tools = plugin.tools.filter((t) => (t.inputs?.length ?? 0) > 0);
  const [values, setValues] = useState<Record<string, Record<string, unknown>>>(() => {
    const out: Record<string, Record<string, unknown>> = {};
    for (const tool of plugin.tools) {
      out[tool.name] = { ...(plugin.defaults?.[tool.name] ?? {}) };
    }
    return out;
  });
  const [busy, setBusy] = useState(false);

  function setValue(toolName: string, field: string, value: unknown) {
    setValues((cur) => ({
      ...cur,
      [toolName]: { ...(cur[toolName] ?? {}), [field]: value },
    }));
  }

  function control(toolName: string, field: NonNullable<PluginTool["inputs"]>[number]) {
    const raw = values[toolName]?.[field.name];
    if (field.type === "boolean") {
      const current = raw === true || raw === "true" ? "true"
        : raw === false || raw === "false" ? "false" : "";
      return (
        <select className="wf-input wf-input--sm" value={current}
          onChange={(e) => setValue(toolName, field.name,
            e.target.value === "" ? "" : e.target.value === "true")}>
          <option value="">未设置</option>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      );
    }
    if (field.type === "enum" && Array.isArray(field.options)) {
      return (
        <select className="wf-input wf-input--sm" value={str(raw)}
          onChange={(e) => setValue(toolName, field.name, e.target.value)}>
          <option value="">未设置</option>
          {field.options.map((o) => <option key={String(o)} value={String(o)}>{String(o)}</option>)}
        </select>
      );
    }
    if (field.type === "integer" || field.type === "number") {
      return (
        <input className="wf-input wf-input--sm" type="number"
          value={raw == null ? "" : String(raw)}
          placeholder="未设置"
          onChange={(e) => setValue(toolName, field.name,
            e.target.value === "" ? "" : Number(e.target.value))} />
      );
    }
    return (
      <input className="wf-input wf-input--sm"
        value={raw == null ? "" : String(raw)}
        placeholder={field.description || "未设置"}
        onChange={(e) => setValue(toolName, field.name, e.target.value)} />
    );
  }

  function useManifestDefaults() {
    const next: Record<string, Record<string, unknown>> = {};
    for (const tool of plugin.tools) {
      const vals: Record<string, unknown> = {};
      for (const field of tool.inputs ?? []) {
        if (field.default !== undefined && field.default !== "") vals[field.name] = field.default;
      }
      next[tool.name] = vals;
    }
    setValues(next);
  }

  async function save() {
    const payload: Record<string, Record<string, unknown>> = {};
    for (const tool of plugin.tools) {
      const vals: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(values[tool.name] ?? {})) {
        if (value === "" || value == null) continue;
        vals[key] = value;
      }
      payload[tool.name] = vals;
    }
    setBusy(true);
    try {
      await sendCommand("plugin.defaults.save", { id: plugin.id, defaults: payload });
      await load(true);
      toast.ok(`已保存「${plugin.name}」的默认参数`);
      onClose();
    } catch (e) {
      toast.err(`保存默认参数失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="wf-defaults" role="dialog" aria-modal="true">
        <div className="wf-defaults__head">
          <div className="wf-defaults__title">配置默认参数 · {plugin.name}</div>
          <button className="prompt-dialog__close" title="关闭" onClick={onClose}><X size={14} /></button>
        </div>
        <div className="wf-field__hint">
          留空表示不预设；插件节点新建时自动填入，Agent 调用时自动补充空缺参数。
        </div>
        <div className="wf-defaults__body">
          {tools.length === 0 ? (
            <div className="wf-pluginlib__empty">该插件的工具没有输入参数，无需配置。</div>
          ) : tools.map((tool) => (
            <section className="wf-defaults__tool" key={tool.name}>
              <div className="wf-defaults__toolhead">{tool.label || tool.name}</div>
              <div className="wf-varlist wf-varlist--plugin">
                <div className="wf-varlist__headers">
                  <span>字段</span>
                  <span>类型</span>
                  <span>取值</span>
                </div>
                {(tool.inputs ?? []).map((field) => (
                  <div className="wf-varrow" key={field.name}>
                    <div className="wf-plugin-fieldname"
                      title={[field.name, field.description].filter(Boolean).join(" · ")}>
                      <span>{field.label || field.name}</span>
                      {field.required ? <span className="wf-req">必填</span> : null}
                    </div>
                    <span className="wf-plugin-type" title={field.type}>
                      {field.type || "string"}
                    </span>
                    {control(tool.name, field)}
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
        <div className="wf-defaults__actions">
          <button className="wf-btn" disabled={busy} onClick={useManifestDefaults}>恢复插件默认</button>
          <button className="wf-btn" disabled={busy} onClick={() => setValues({})}>清空</button>
          <button className="wf-btn primary" disabled={busy} onClick={() => void save()}>
            {busy ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 插件库：本地导入 + 已安装插件 + 工具展开 + 使用 */
export function PluginLibraryModal({ onUse, onClose, embedded }: {
  onUse?: (plugin: PluginMeta, tool: PluginTool) => void;
  onClose?: () => void;
  embedded?: boolean;
}) {
  const toast = useToast();
  const plugins = usePluginStore((s) => s.plugins);
  const loading = usePluginStore((s) => s.loading);
  const load = usePluginStore((s) => s.load);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("__all__");
  const [sort, setSort] = useState<"updated" | "name">("updated");
  const [expanded, setExpanded] = useState("");
  const [configPlugin, setConfigPlugin] = useState<PluginMeta | null>(null);
  const [importing, setImporting] = useState<"zip" | "folder" | null>(null);
  const [drag, setDrag] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);

  useEffect(() => { void load(true); }, [load]);

  function startDrag(e: ReactPointerEvent<HTMLDivElement>) {
    if ((e.target as HTMLElement).closest("button,input,select")) return;
    dragRef.current = { sx: e.clientX, sy: e.clientY, ox: drag.x, oy: drag.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function moveDrag(e: ReactPointerEvent<HTMLDivElement>) {
    const d = dragRef.current;
    if (!d) return;
    setDrag({ x: d.ox + e.clientX - d.sx, y: d.oy + e.clientY - d.sy });
  }

  function endDrag(e: ReactPointerEvent<HTMLDivElement>) {
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }

  const categories = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of plugins) counts.set(p.category || "未分类", (counts.get(p.category || "未分类") ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0], "zh-CN"));
  }, [plugins]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = plugins.filter((p) => {
      if (category !== "__all__" && (p.category || "未分类") !== category) return false;
      if (!q) return true;
      return [p.name, p.description, p.author, ...p.tools.map((t) => t.label || t.name)]
        .some((s) => String(s || "").toLowerCase().includes(q));
    });
    return list.sort((a, b) => sort === "name"
      ? a.name.localeCompare(b.name, "zh-CN")
      : String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
  }, [plugins, category, query, sort]);

  async function doImport(kind: "zip" | "folder") {
    setImporting(kind);
    try {
      const picked = await sendCommand(
        kind === "zip" ? "dialog.pick_file" : "dialog.pick_folder",
        { title: kind === "zip" ? "选择插件 zip 包" : "选择插件文件夹" }, 600000);
      const path = str(picked.path);
      if (!path) return;
      const result = await sendCommand("plugin.import", { path });
      const name = str((result.plugin as Record<string, unknown> | undefined)?.name, path);
      toast.ok(`已导入插件：${name}`);
      await load(true);
    } catch (e) {
      toast.err(`导入插件失败：${errText(e)}`);
    } finally {
      setImporting(null);
    }
  }

  async function handleDelete(plugin: PluginMeta) {
    const ok = await confirmOpen({
      title: "删除插件？",
      message: `将删除本地插件「${plugin.name}」及其文件，引用该插件的节点会失效。`,
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    try {
      await sendCommand("plugin.delete", { id: plugin.id });
      toast.ok(`已删除插件：${plugin.name}`);
      await load(true);
    } catch (e) {
      toast.err(`删除插件失败：${errText(e)}`);
    }
  }

  function selectPlugin(plugin: PluginMeta) {
    if (!onUse) return;
    if (plugin.tools.length === 0) {
      toast.err("该插件没有可用工具");
      return;
    }
    if (plugin.tools.length === 1) {
      onUse(plugin, plugin.tools[0]);
      return;
    }
    setExpanded((cur) => (cur === plugin.id ? "" : plugin.id));
  }

  const panel = (
    <div className={`wf-pluginlib${embedded ? " is-embedded" : ""}`} role="dialog" aria-modal="true"
      style={embedded ? undefined : { transform: `translate(${drag.x}px, ${drag.y}px)` }}>
      <div className="wf-pluginlib__head"
        onPointerDown={embedded ? undefined : startDrag}
        onPointerMove={embedded ? undefined : moveDrag}
        onPointerUp={embedded ? undefined : endDrag}
        onPointerCancel={embedded ? undefined : endDrag}>
        <div className="wf-pluginlib__heading"><Package size={16} /> 插件库</div>
        {embedded ? null : (
          <button className="prompt-dialog__close" title="关闭" onClick={() => onClose?.()}><X size={14} /></button>
        )}
      </div>
        <div className="wf-pluginlib__body">
          <aside className="wf-pluginlib__side">
            <div className="wf-pluginlib__search">
              <Search size={13} />
              <input value={query} placeholder="搜索插件…" spellCheck={false}
                onChange={(e) => setQuery(e.target.value)} />
            </div>
            <button className="wf-pluginlib__import" disabled={importing !== null} onClick={() => void doImport("zip")}>
              {importing === "zip" ? <Loader2 size={13} className="spin" /> : <FileArchive size={13} />} 导入 zip 包
            </button>
            <button className="wf-pluginlib__import" disabled={importing !== null} onClick={() => void doImport("folder")}>
              {importing === "folder" ? <Loader2 size={13} className="spin" /> : <FolderOpen size={13} />} 导入文件夹
            </button>
            <a className="wf-pluginlib__import" href={apiUrl("/api/plugin-template.zip")}
              download="daybreak-deck-plugin-template.zip" title="下载包含 SKILL.md 的插件模板 Skill">
              <Download size={13} /> 下载模板Skill
            </a>
            <div className="wf-pluginlib__navtitle">分类</div>
            <button className={`wf-pluginlib__nav${category === "__all__" ? " is-active" : ""}`}
              onClick={() => setCategory("__all__")}>
              <span>全部</span><em>{plugins.length}</em>
            </button>
            {categories.map(([name, count]) => (
              <button key={name} className={`wf-pluginlib__nav${category === name ? " is-active" : ""}`}
                onClick={() => setCategory(name)}>
                <span>{name}</span><em>{count}</em>
              </button>
            ))}
          </aside>
          <section className="wf-pluginlib__main">
            <div className="wf-pluginlib__toolbar">
              <div className="wf-pluginlib__title">已安装插件 <span>{visible.length}</span></div>
              <select className="wf-input wf-input--sm" value={sort}
                onChange={(e) => setSort(e.target.value as "updated" | "name")}>
                <option value="updated">最近更新</option>
                <option value="name">名称</option>
              </select>
            </div>
            <div className="wf-pluginlib__list">
              {loading && plugins.length === 0 ? (
                <div className="wf-pluginlib__empty"><Loader2 size={14} className="spin" /> 读取插件中…</div>
              ) : visible.length === 0 ? (
                <div className="wf-pluginlib__empty">
                  {plugins.length === 0 ? "还没有插件，点击左侧导入 zip 包或插件文件夹。" : "没有匹配的插件。"}
                </div>
              ) : visible.map((plugin) => (
                <article className="wf-plugin-card" key={plugin.id}>
                  <div className="wf-plugin-card__main">
                    <div className="wf-plugin-card__icon">
                      <Puzzle size={17} />
                      {plugin.icon_path ? (
                        <img src={pluginIconUrl(plugin.icon_path)} alt=""
                          onError={(e) => { e.currentTarget.style.display = "none"; }} />
                      ) : null}
                    </div>
                    <div className="wf-plugin-card__info">
                      <div className="wf-plugin-card__name">
                        {plugin.name}
                        <span className="wf-plugin-card__ver">v{plugin.version}</span>
                        <span className="wf-plugin-card__runtime">
                          {plugin.runtime === "python" ? "Python" : "HTTP"}
                        </span>
                      </div>
                      <div className="wf-plugin-card__desc">{plugin.description || "暂无描述"}</div>
                      <div className="wf-plugin-card__meta">
                        {plugin.author || "本地用户"} · {plugin.tools.length} 个工具
                        {plugin.updated_at ? ` · ${formatTime(plugin.updated_at)}` : ""}
                      </div>
                    </div>
                    <div className="wf-plugin-card__actions">
                      {onUse ? (
                        <button className="wf-plugin-card__use" onClick={() => selectPlugin(plugin)}>
                          {plugin.tools.length > 1 && expanded === plugin.id ? "收起" : "使用"}
                        </button>
                      ) : null}
                      <button
                        className="wf-plugin-card__cfg"
                        title="配置工具默认参数"
                        disabled={!plugin.tools.some((t) => (t.inputs?.length ?? 0) > 0)}
                        onClick={() => setConfigPlugin(plugin)}
                      >
                        配置
                      </button>
                      <button className="wf-plugin-card__del" title="删除插件"
                        onClick={() => void handleDelete(plugin)}>
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                  {expanded === plugin.id && plugin.tools.length > 1 ? (
                    <div className="wf-plugin-card__tools">
                      {plugin.tools.map((tool) => (
                        <div className="wf-plugin-tool" key={tool.name}>
                          <div className="wf-plugin-tool__info">
                            <div className="wf-plugin-tool__name">{tool.label || tool.name}</div>
                            <div className="wf-plugin-tool__desc">
                              {tool.description || `${tool.inputs?.length ?? 0} 个输入 · ${tool.outputs?.length ?? 0} 个输出`}
                            </div>
                          </div>
                          <button className="wf-plugin-tool__add" onClick={() => onUse?.(plugin, tool)}>
                            添加
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </article>
              ))}
            </div>
            <div className="wf-pluginlib__hint">
              插件仅从本地导入；Python 插件需要本机安装 Python 3，并以当前用户权限运行。
            </div>
          </section>
        </div>
      </div>
  );

  const configDialog = configPlugin ? (
    <PluginDefaultsModal plugin={configPlugin} onClose={() => setConfigPlugin(null)} />
  ) : null;

  if (embedded) return <>{configDialog}{panel}</>;

  return (
    <>
      <div className="prompt-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
        {panel}
      </div>
      {configDialog}
    </>
  );
}

const VAR_TYPES: { value: string; label: string; icon: string; color: string; group: string; sub?: boolean }[] = [
  { value: "string",  label: "String",  icon: "str.",  color: "#4080ff", group: "基础类型" },
  { value: "integer", label: "Integer", icon: "int.",  color: "#36b37e", group: "基础类型" },
  { value: "number",  label: "Number",  icon: "num.",  color: "#ff7d00", group: "基础类型" },
  { value: "boolean", label: "Boolean", icon: "bool.", color: "#f04438", group: "基础类型" },
  { value: "time",    label: "Time",    icon: "time.", color: "#7c5cff", group: "基础类型" },
  { value: "object",  label: "Object",  icon: "{ }",   color: "#f5a623", group: "基础类型" },

  { value: "file",           label: "File",     icon: "file.", color: "#6b778c", group: "文件类型" },
  { value: "file:image",     label: "Image",    icon: "img.",  color: "#4080ff", group: "文件类型", sub: true },
  { value: "file:video",     label: "Video",    icon: "vid.",  color: "#7c5cff", group: "文件类型", sub: true },
  { value: "file:audio",     label: "Audio",    icon: "aud.",  color: "#36b37e", group: "文件类型", sub: true },
  { value: "file:document",  label: "Document", icon: "doc.",  color: "#ff7d00", group: "文件类型", sub: true },
  { value: "file:pdf",       label: "PDF",      icon: "pdf.",  color: "#f04438", group: "文件类型", sub: true },
  { value: "file:txt",       label: "TXT",      icon: "txt.",  color: "#6b778c", group: "文件类型", sub: true },
  { value: "file:excel",     label: "Excel",    icon: "xls.",  color: "#36b37e", group: "文件类型", sub: true },
  { value: "file:ppt",       label: "PPT",      icon: "ppt.",  color: "#ff7d00", group: "文件类型", sub: true },
  { value: "file:csv",       label: "CSV",      icon: "csv.",  color: "#6b778c", group: "文件类型", sub: true },
  { value: "file:json",      label: "JSON",     icon: "json.", color: "#f5a623", group: "文件类型", sub: true },

  { value: "array",                 label: "Array",           icon: "[..]", color: "#7c5cff", group: "数组类型" },
  { value: "array<string>",         label: "Array<String>",   icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<integer>",        label: "Array<Integer>",  icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<number>",         label: "Array<Number>",   icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<boolean>",        label: "Array<Boolean>",  icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<time>",           label: "Array<Time>",     icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<object>",         label: "Array<Object>",   icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<file>",           label: "Array<File>",     icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<file:image>",     label: "Array<Image>",    icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<file:video>",     label: "Array<Video>",    icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<file:audio>",     label: "Array<Audio>",    icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<file:document>",  label: "Array<Document>", icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
  { value: "array<file:pdf>",       label: "Array<PDF>",      icon: "[..]", color: "#7c5cff", group: "数组类型", sub: true },
];
const VAR_TYPE_ALIAS: Record<string, string> = {
  str: "string", text: "string",
  int: "integer",
  num: "number", float: "number",
  bool: "boolean",
};
function normalizeVarType(value: string | undefined): string {
  const raw = String(value || "string").trim();
  if (VAR_TYPE_ALIAS[raw]) return VAR_TYPE_ALIAS[raw];
  if (raw.startsWith("array<") && raw.endsWith(">")) {
    return `array<${normalizeVarType(raw.slice(6, -1))}>`;
  }
  if (raw.startsWith("file:")) return `file:${raw.slice(5).toLowerCase()}`;
  return raw || "string";
}
interface VarTypeMeta {
  value: string;
  label: string;
  icon: string;
  color: string;
  group?: string;
  sub?: boolean;
}
function varTypeMeta(value: string): VarTypeMeta {
  const normalized = normalizeVarType(value);
  const direct = VAR_TYPES.find(t => t.value === normalized);
  if (direct) return direct;
  if (normalized === "enum") return { value: "enum", label: "Enum", icon: "enum.", color: "#6b778c" };
  if (normalized.startsWith("array<") && normalized.endsWith(">")) {
    const inner: VarTypeMeta = varTypeMeta(normalized.slice(6, -1));
    return { value: normalized, label: `Array<${inner.label}>`, icon: "[..]", color: "#7c5cff" };
  }
  if (normalized.startsWith("file:")) {
    const sub = normalized.slice(5);
    return { value: normalized, label: sub.charAt(0).toUpperCase() + sub.slice(1), icon: "file.", color: "#6b778c" };
  }
  return { value: normalized, label: normalized, icon: "?", color: "#6b778c" };
}

function AiRow({ name, label, type, required, children }: {
  name: string;
  label?: string;
  type: string;
  required?: boolean;
  onTypeChange?: (v: string) => void;
  children: React.ReactNode;
}) {
  const meta = varTypeMeta(type);
  return (
    <div className="wf-ai-row">
      <div className="wf-ai-row__name">
        {label ?? name}
        {required ? <span className="wf-ai-req">*</span> : null}
      </div>
      <div className="wf-ai-row__type">
        <span className="wf-ai-type" title={meta.label}>{meta.label}</span>
      </div>
      <div className="wf-ai-row__value">{children}</div>
    </div>
  );
}

function AiTextArea({ value, placeholder, rows = 3, onChange, onOptimize }: {
  value: string;
  placeholder?: string;
  rows?: number;
  onChange: (v: string) => void;
  /** 子 Agent 等全局配置没有上游变量上下文，可关闭变量选择入口 */
  showVars?: boolean;
  /** 可选：打开提示词优化预览 */
  onOptimize?: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  return (
    <div className={"wf-ai-textarea" + (onOptimize ? " has-optimize" : "")}>
      <div className="wf-ai-textarea__box">
        <textarea
          ref={ref}
          className="wf-input wf-textarea"
          rows={rows}
          value={value}
          placeholder={placeholder}
          spellCheck={false}
          onChange={(e) => onChange(e.target.value)}
        />
        {/* 提示词优化按钮：悬浮在输入框右下角（对齐主流对话产品的生成按钮位置） */}
        {onOptimize ? (
          <button
            type="button"
            className="wf-ai-optimize"
            title={value.trim() ? "优化提示词" : "生成提示词"}
            onClick={onOptimize}
          >
            <Sparkles size={13} />
          </button>
        ) : null}
      </div>
    </div>
  );
}

function ValueInput({ value, placeholder, onChange }: {
  value: string;
  placeholder?: string;
  onChange: (v: string) => void;
  /** 子 Agent 等全局配置没有上游变量上下文，可关闭变量选择入口 */
  showVars?: boolean;
}) {
  const ref = useRef<HTMLInputElement | null>(null);
  return (
    <div className="wf-varrow__val">
      <input
        ref={ref}
        className="wf-input wf-input--sm"
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}