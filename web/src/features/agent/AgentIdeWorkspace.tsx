import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronDown, ChevronRight, Code, Ellipsis, Eye, ExternalLink, FileText, Folder, FolderOpen, FolderTree, Globe,
  Loader2, RefreshCw, Workflow as WorkflowIcon, X,
} from "lucide-react";
import { sendCommand } from "../../services/ws";
import { useToast } from "../../components/toast";
import { CtxMenu, type CtxItem } from "../../components/DynamicMenuNav";
import { Markdown } from "../chat/Markdown";
import { AgentBrowserView } from "./AgentBrowserView";
import { AgentWorkflowView, type CanvasMode } from "./AgentWorkflowView";
import {
  buildTree, errText, formatBytes, isHtmlFile, isImageFile, isMarkdownFile, isTextFile,
  useWorkspaceFiles, type TreeNode, type WorkspaceEntry,
} from "./workspaceFiles";
import "./AgentSidebar.css";
import "./AgentIdeWorkspace.css";

export interface AgentIdeWorkspaceProps {
  agentId: string;
  /** Agent 自定义工作区；为空时回退到默认目录 */
  workspace: string;
  /** Agent 绑定的私有浏览器 profile id（空/"shared" = 共享） */
  browserProfileId?: string;
  /** 文件树列显隐（图标栏按钮①） */
  treeOpen: boolean;
  treeWidth: number;
  onTreeWidthChange: (width: number) => void;
  onTreeResizeStart: () => void;
  onTreeResizeEnd: () => void;
  /** 展示区「浏览器」tab 是否存在（图标栏按钮②） */
  browserOpen: boolean;
  /** 展示区「工作流」tab 是否存在（图标栏按钮③） */
  workflowOpen: boolean;
  /** Agent 档案绑定的工作流 id（"" = 未绑定，工作流视图显示空态） */
  workflowId: string;
  /** 画布模式（存 idePrefs.canvasMode）：read 剥写工具 / manual 建议单 / auto 自动应用 */
  canvasMode: CanvasMode;
  onToggleTree: () => void;
  onToggleBrowser: () => void;
  onToggleWorkflow: () => void;
  onCanvasModeChange: (mode: CanvasMode) => void;
  /** 工作流视图空态「去绑定」：展开左侧设置区并提示 */
  onWorkflowBindClick: () => void;
  /** 已打开文件 tab（工作区相对路径，按打开顺序） */
  files: string[];
  /** 激活 tab："browser" | "workflow" | 文件相对路径 | ""（空态） */
  activeTab: string;
  onSelectTab: (tab: string) => void;
  onOpenFile: (path: string) => void;
  onCloseFile: (path: string) => void;
  /** 批量关闭文件 tab（右键菜单「关闭左侧/其他/右侧/全部关闭」；浏览器/工作流 tab 不参与） */
  onCloseMany: (paths: string[]) => void;
  /** 正在被 Agent 写入的相对路径（"" = 无） */
  writingPath: string;
  /** 写入完成等触发预览重新读取的计数器 */
  reloadTick: number;
  /** 历史/用量浮层或列宽拖拽期间挂起原生浏览器 */
  suspended: boolean;
  onRootAbsChange?: (rootAbs: string) => void;
}

function baseName(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? path : path.slice(i + 1);
}

interface PreviewData {
  content: string;
  truncated: boolean;
  mime?: string;
  data?: string;
  error?: string;
}

interface FilePreviewPaneProps {
  rootAbs: string;
  path: string;
  writing: boolean;
  reloadTick: number;
  onOpenSystem: (path: string) => void;
}

function FilePreviewPane({ rootAbs, path, writing, reloadTick, onOpenSystem }: FilePreviewPaneProps) {
  const [preview, setPreview] = useState<PreviewData | null>(null);
  const [viewMode, setViewMode] = useState<"rendered" | "source">("rendered");
  const seqRef = useRef(0);

  // 组件按文件路径 key 挂载：切换文件即重建，viewMode 自然回落到渲染态。
  // 刷新（reloadTick）时保留旧内容直到新结果返回，避免闪烁。
  useEffect(() => {
    if (!rootAbs) return;
    let alive = true;
    const seq = ++seqRef.current;
    void (async () => {
      try {
        if (isImageFile(path)) {
          const r = await sendCommand("workspace.image", {
            path: rootAbs,
            file: path,
            max_bytes: 4 * 1024 * 1024,
          });
          if (!alive || seq !== seqRef.current) return;
          setPreview({
            content: "",
            truncated: false,
            mime: String(r.mime ?? ""),
            data: String(r.data ?? ""),
          });
        } else {
          const r = await sendCommand("workspace.read", {
            path: rootAbs,
            file: path,
            max_bytes: 65536,
          });
          if (!alive || seq !== seqRef.current) return;
          if (r.binary === true) {
            setPreview({ content: "", truncated: false, error: "二进制文件无法预览（可改用系统程序查看）" });
          } else {
            setPreview({ content: String(r.content ?? ""), truncated: r.truncated === true });
          }
        }
      } catch (e) {
        if (!alive || seq !== seqRef.current) return;
        setPreview({ content: "", truncated: false, error: `${errText(e)}（可改用系统程序查看）` });
      }
    })();
    return () => { alive = false; };
  }, [rootAbs, path, reloadTick]);

  const isMd = isMarkdownFile(path);
  const isHtml = isHtmlFile(path);
  const canToggle = isMd || isHtml;

  return (
    <div className="agents-ide__preview">
      <div className="agents-ide__preview-head">
        <FileText size={13} />
        <span className="agents-ide__preview-path" title={path}>{path}</span>
        {writing ? <span className="agents-ide__writing">正在写入…</span> : null}
        {canToggle ? (
          <button
            type="button"
            className="agent-sidebar__icon-btn"
            onClick={() => setViewMode((cur) => (cur === "rendered" ? "source" : "rendered"))}
            title={viewMode === "rendered" ? "查看源文" : "查看渲染预览"}
          >
            {viewMode === "rendered" ? <Code size={13} /> : <Eye size={13} />}
          </button>
        ) : null}
        <button
          type="button"
          className="agent-sidebar__icon-btn"
          onClick={() => onOpenSystem(path)}
          title="用系统程序打开"
        >
          <ExternalLink size={13} />
        </button>
      </div>

      {!preview ? (
        <div className="agents-ide__state">
          <Loader2 size={14} className="spin" />
          <span>{`正在读取 ${path}…`}</span>
        </div>
      ) : preview.error ? (
        <div className="agents-ide__state agents-ide__state--error">
          <div>{preview.error}</div>
          <button type="button" className="agent-sidebar__retry" onClick={() => onOpenSystem(path)}>
            用系统程序打开
          </button>
        </div>
      ) : (
        <>
          {preview.truncated ? (
            <div className="agent-sidebar__hint">内容超过 64KB，已截断</div>
          ) : null}
          {preview.mime ? (
            <div className="agents-ide__preview-img">
              <img
                className="agents-ide__preview-img-el"
                src={`data:${preview.mime};base64,${preview.data ?? ""}`}
                alt={path}
              />
            </div>
          ) : isMd && viewMode === "rendered" ? (
            <div className="agents-ide__preview-md">
              <Markdown>{preview.content}</Markdown>
            </div>
          ) : isHtml && viewMode === "rendered" ? (
            <div className="agents-ide__preview-html">
              <iframe
                className="agents-ide__preview-html-el"
                sandbox="allow-scripts"
                srcDoc={preview.content}
                title={path}
              />
            </div>
          ) : (
            <pre className="agents-ide__preview-text">{preview.content}</pre>
          )}
        </>
      )}
    </div>
  );
}

/**
 * IDE 模式工作区：`[ 图标栏 | 文件树 | 展示区 ]`。
 * 展示区顶部为「浏览器」（图标栏按钮②）与「工作流」（图标栏按钮③）tab 固定在左端 +
 * 文件 tab（按打开顺序排在其后），
 * 主体按激活 tab 渲染：浏览器（AgentBrowserView，原生 WebView2 / iframe）、
 * 工作流只读画布（AgentWorkflowView，Agent 绑定的工作流）或文件预览（文本/Markdown/HTML/图片）。
 */
export function AgentIdeWorkspace({
  agentId, workspace, browserProfileId,
  treeOpen, treeWidth, onTreeWidthChange, onTreeResizeStart, onTreeResizeEnd,
  browserOpen, workflowOpen, workflowId, canvasMode,
  onToggleTree, onToggleBrowser, onToggleWorkflow, onCanvasModeChange, onWorkflowBindClick,
  files, activeTab, onSelectTab, onOpenFile, onCloseFile, onCloseMany,
  writingPath, reloadTick, suspended, onRootAbsChange,
}: AgentIdeWorkspaceProps) {
  const toast = useToast();
  const { rootAbs, entries, truncated, loading, error, missing, reload } = useWorkspaceFiles(agentId, workspace, true);
  /** 文件 tab 右键菜单（关闭/关闭左侧/关闭其他/关闭右侧/全部关闭）：记录坐标 + 目标文件路径 */
  const [tabCtx, setTabCtx] = useState<{ x: number; y: number; target: string } | null>(null);

  useEffect(() => {
    onRootAbsChange?.(rootAbs);
  }, [rootAbs, onRootAbsChange]);

  const [filter, setFilter] = useState("");
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set());
  const tree = useMemo(() => buildTree(entries), [entries]);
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

  async function openRootFolder() {
    if (!rootAbs) return;
    try {
      await sendCommand("shell.open_folder", { path: rootAbs });
    } catch (e) {
      toast.err(`打开文件夹失败：${errText(e)}`);
    }
  }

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

  function handleFileClick(path: string) {
    if (isTextFile(path) || isImageFile(path)) {
      onOpenFile(path);
    } else {
      void openInSystem(path);
    }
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
        className={"agent-sidebar__entry" + (activeTab === node.path ? " is-active" : "")}
        style={{ paddingLeft: pad }}
        onClick={() => handleFileClick(node.path)}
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

  // ---- 文件树列宽拖拽（拖动时挂起原生浏览器，避免原生控件吞指针事件）----
  const [treeResizing, setTreeResizing] = useState(false);

  function startTreeResize(e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = treeWidth;
    setTreeResizing(true);
    onTreeResizeStart();
    document.body.classList.add("agents-resizing");
    const onMove = (ev: PointerEvent) => {
      const next = Math.max(180, Math.min(420, startWidth + (ev.clientX - startX)));
      onTreeWidthChange(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.classList.remove("agents-resizing");
      setTreeResizing(false);
      onTreeResizeEnd();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  // ---- 展示区 tab 条溢出菜单 ----
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const tabScrollRef = useRef<HTMLDivElement | null>(null);
  const [overflow, setOverflow] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  const measureOverflow = useCallback(() => {
    const el = tabScrollRef.current;
    if (!el) {
      setOverflow(false);
      setMenuOpen(false);
      return;
    }
    const next = el.scrollWidth > el.clientWidth + 1;
    setOverflow(next);
    if (!next) setMenuOpen(false);
  }, [setMenuOpen]);

  useEffect(() => {
    measureOverflow();
  }, [measureOverflow, files, browserOpen, workflowOpen, writingPath]);

  useEffect(() => {
    const el = tabScrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(measureOverflow);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measureOverflow]);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (tabsRef.current && tabsRef.current.contains(e.target as Node)) return;
      setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const showBrowser = activeTab === "browser" && browserOpen;
  const showWorkflow = activeTab === "workflow" && workflowOpen;
  const activeFile = activeTab && activeTab !== "browser" && activeTab !== "workflow" && files.includes(activeTab) ? activeTab : "";

  /** 文件 tab 右键菜单项（方案 A：只作用于文件 tab，浏览器/工作流开关 tab 不参与；
   *  左端「关闭左侧」/ 右端「关闭右侧」/ 仅剩一个文件「关闭其他」置灰） */
  function tabCtxItems(target: string): CtxItem[] {
    const idx = files.indexOf(target);
    const left = idx > 0 ? files.slice(0, idx) : [];
    const right = idx >= 0 && idx < files.length - 1 ? files.slice(idx + 1) : [];
    const others = files.filter((p) => p !== target);
    return [
      { label: "关闭", icon: "trash", run: () => { onCloseFile(target); } },
      { label: "", sep: true },
      { label: "关闭左侧", icon: "panel-left", disabled: left.length === 0, run: () => { if (left.length) onCloseMany(left); } },
      { label: "关闭其他", icon: "trash", disabled: others.length === 0, run: () => { if (others.length) onCloseMany(others); } },
      { label: "关闭右侧", icon: "panel-left", disabled: right.length === 0, run: () => { if (right.length) onCloseMany(right); } },
      { label: "全部关闭", icon: "trash", run: () => { if (files.length) onCloseMany(files); } },
    ];
  }

  return (
    <div className="agents-ide">
      {/* 最左侧图标栏：① 文件树开关 ② 浏览器开关（= 展示区「浏览器」tab 的唯一开关）③ 工作流开关（= 展示区「工作流」tab 的唯一开关） */}
      <div className="agents-ide__rail">
        <button
          type="button"
          className={"agents-ide__rail-btn" + (treeOpen ? " is-active" : "")}
          onClick={onToggleTree}
          title={treeOpen ? "隐藏文件树" : "显示文件树"}
          aria-pressed={treeOpen}
        >
          <FolderTree size={15} />
        </button>
        <button
          type="button"
          className={"agents-ide__rail-btn" + (browserOpen ? " is-active" : "")}
          onClick={onToggleBrowser}
          title={browserOpen ? "隐藏浏览器" : "显示浏览器"}
          aria-pressed={browserOpen}
        >
          <Globe size={15} />
        </button>
        <button
          type="button"
          className={"agents-ide__rail-btn" + (workflowOpen ? " is-active" : "")}
          onClick={onToggleWorkflow}
          title={workflowOpen ? "隐藏工作流" : "显示工作流"}
          aria-pressed={workflowOpen}
        >
          <WorkflowIcon size={15} />
        </button>
      </div>

      {treeOpen ? (
        <>
          <div className="agents-ide__tree" style={{ width: treeWidth }}>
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
                onClick={() => reload()}
                disabled={loading}
                title="刷新"
              >
                <RefreshCw size={13} className={loading ? "spin" : ""} />
              </button>
            </div>

            {truncated ? (
              <div className="agent-sidebar__hint">文件过多，仅显示前 500 项</div>
            ) : null}

            <div className="agent-sidebar__list">
              {loading ? (
                <div className="agent-sidebar__state">
                  <Loader2 size={13} className="spin" /> 加载中…
                </div>
              ) : missing ? (
                <div className="agent-sidebar__state">目录尚未创建，Agent 运行后自动生成</div>
              ) : error ? (
                <div className="agent-sidebar__state agent-sidebar__state--error">
                  <div>{error}</div>
                  <button type="button" className="agent-sidebar__retry" onClick={() => reload()}>
                    重试
                  </button>
                </div>
              ) : filter.trim() !== "" ? (
                filteredEntries.length === 0 ? (
                  <div className="agent-sidebar__state">没有匹配的文件</div>
                ) : (
                  filteredEntries.map((entry: WorkspaceEntry) => (
                    <button
                      type="button"
                      key={entry.path}
                      className={"agent-sidebar__entry"
                        + (entry.type === "dir" ? " is-dir" : "")
                        + (activeTab === entry.path ? " is-active" : "")}
                      onClick={() => {
                        if (entry.type === "file") handleFileClick(entry.path);
                      }}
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
            </div>
          </div>
          <div
            className="agents-detail__divider"
            role="separator"
            aria-orientation="vertical"
            title="拖拽调整文件树宽度"
            onPointerDown={startTreeResize}
          >
            <span className="agents-detail__divider-grip" />
          </div>
        </>
      ) : null}

      <div className="agents-ide__display">
        <div className="agents-ide__tabs" ref={tabsRef}>
          <div className="agents-ide__tab-scroll" ref={tabScrollRef}>
            {browserOpen ? (
              <button
                type="button"
                className={"agents-ide__tab agents-ide__tab--browser" + (activeTab === "browser" ? " is-active" : "")}
                onClick={() => onSelectTab("browser")}
                title="浏览器"
              >
                <Globe size={12} />
                <span className="agents-ide__tab-name">浏览器</span>
              </button>
            ) : null}
            {workflowOpen ? (
              <button
                type="button"
                className={"agents-ide__tab agents-ide__tab--workflow" + (activeTab === "workflow" ? " is-active" : "")}
                onClick={() => onSelectTab("workflow")}
                title="工作流"
              >
                <WorkflowIcon size={12} />
                <span className="agents-ide__tab-name">工作流</span>
              </button>
            ) : null}
            {files.map((p) => {
              const active = activeTab === p;
              return (
                <div
                  key={p}
                  className={"agents-ide__tab" + (active ? " is-active" : "")}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setTabCtx({ x: e.clientX, y: e.clientY, target: p });
                  }}
                >
                  <button
                    type="button"
                    className="agents-ide__tab-main"
                    onClick={() => onSelectTab(p)}
                    title={p}
                  >
                    <FileText size={12} />
                    <span className="agents-ide__tab-name">{baseName(p)}</span>
                    {writingPath === p ? <span className="agents-ide__tab-writing">正在写入…</span> : null}
                  </button>
                  <button
                    type="button"
                    className="agents-ide__tab-close"
                    onClick={() => onCloseFile(p)}
                    title="关闭"
                  >
                    <X size={11} />
                  </button>
                </div>
              );
            })}
          </div>
          {overflow ? (
            <div className="agents-ide__tab-overflow">
              <button
                type="button"
                className="agents-ide__tab-more"
                onClick={() => setMenuOpen((cur) => !cur)}
                title="所有标签页"
                aria-pressed={menuOpen}
              >
                <Ellipsis size={14} />
              </button>
              {overflow && menuOpen ? (
                <div className="agents-ide__tab-menu" role="menu">
                  {browserOpen ? (
                    <button
                      type="button"
                      role="menuitem"
                      className={"agents-ide__tab-menu-item" + (activeTab === "browser" ? " is-active" : "")}
                      onClick={() => { onSelectTab("browser"); setMenuOpen(false); }}
                    >
                      <Globe size={12} />
                      <span className="agents-ide__tab-menu-name">浏览器</span>
                    </button>
                  ) : null}
                  {workflowOpen ? (
                    <button
                      type="button"
                      role="menuitem"
                      className={"agents-ide__tab-menu-item" + (activeTab === "workflow" ? " is-active" : "")}
                      onClick={() => { onSelectTab("workflow"); setMenuOpen(false); }}
                    >
                      <WorkflowIcon size={12} />
                      <span className="agents-ide__tab-menu-name">工作流</span>
                    </button>
                  ) : null}
                  {files.map((p) => (
                    <button
                      key={p}
                      type="button"
                      role="menuitem"
                      className={"agents-ide__tab-menu-item" + (activeTab === p ? " is-active" : "")}
                      onClick={() => { onSelectTab(p); setMenuOpen(false); }}
                      title={p}
                    >
                      <FileText size={12} />
                      <span className="agents-ide__tab-menu-name">{p}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="agents-ide__body">
          {showBrowser ? (
            <AgentBrowserView
              agentId={agentId}
              browserProfileId={browserProfileId}
              suspended={suspended || treeResizing}
            />
          ) : showWorkflow ? (
            <AgentWorkflowView
              agentId={agentId}
              workflowId={workflowId}
              canvasMode={canvasMode}
              onCanvasModeChange={onCanvasModeChange}
              onBindClick={onWorkflowBindClick}
            />
          ) : activeFile ? (
            <FilePreviewPane
              key={activeFile}
              rootAbs={rootAbs}
              path={activeFile}
              writing={writingPath === activeFile}
              reloadTick={reloadTick}
              onOpenSystem={(p) => void openInSystem(p)}
            />
          ) : (
            <div className="agents-ide__empty">
              <Globe size={22} />
              <div>打开左侧文件，或点击图标栏的浏览器按钮开始</div>
            </div>
          )}
        </div>

        {tabCtx ? createPortal(
          <CtxMenu
            state={{ x: tabCtx.x, y: tabCtx.y, target: { kind: "tab", name: tabCtx.target } }}
            items={tabCtxItems(tabCtx.target)}
            onClose={() => setTabCtx(null)}
          />,
          document.body,
        ) : null}
      </div>
    </div>
  );
}
